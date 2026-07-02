'use strict'

const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')
const upstash = require('./store/upstash')

// === Backend selection ===
//
// Render free tier has an ephemeral filesystem — cache/ gets wiped on
// every deploy/restart, which means cross-user SRT cache (the network
// effect of multi-encode extraction) becomes worthless. Each push
// invalidated everyone's translations and forced a fresh 2-3 min
// extraction wait for the next viewer.
//
// Fix: when Upstash Redis is configured, store SRT bytes + metadata in
// Redis instead of the filesystem. Persistent across restarts/deploys.
// 256MB free tier ≈ 17k cached SRTs at ~15KB each — enough headroom
// for popular content + per-encode variants without paying for storage.
//
// Filesystem stays as the fallback for local dev (no Upstash configured).
// All public functions are async and route to whichever backend is active.
const USE_UPSTASH = upstash.isConfigured()
const CACHE_KEY_PREFIX = 'srtcache:'
const CACHE_TTL_SECONDS = 30 * 24 * 60 * 60  // 30 days sliding window
// Audit 2026-07-02 (finding B12): Upstash's free-tier REST API caps request
// bodies around 1MB (documented elsewhere in this codebase — see the
// /api/embed/ingest comment). A write past that limit throws inside
// writeToCache/writeToHashCache's try block and returns null with zero
// proactive signal — this threshold lets those functions log + bump a
// metric BEFORE attempting the write, so an oversized SRT (a very long
// film, a heavy dual-language overlay) is visible in /api/metrics instead
// of silently producing an endless "cache miss → full pipeline → write
// fails → still a miss" loop for one specific title.
const CACHE_SIZE_WARN_BYTES = 900 * 1024
if (USE_UPSTASH) {
  console.log(`[CACHE] backend=Upstash Redis (key prefix=${CACHE_KEY_PREFIX}, ttl=30d) — persistent across restarts`)
} else {
  console.log(`[CACHE] backend=filesystem (ephemeral on Render — set UPSTASH_REDIS_REST_URL/_TOKEN to persist)`)
}

// UTF-8 byte-order mark (BOM). MANDATORY prefix for all SRT files we
// serve to Stremio iOS / Omni — without it, Turkish characters (ç ş ğ
// etc.) and emojis render as garbage glitches or the subtitle player
// silently shows BLANK frames. Per Stremio iOS dev notes + verified
// real-user observation. The BOM also serves as a UTF-8 sniff hint for
// older Android Stremio builds. Cost: 3 bytes per file. Zero risk —
// every modern subtitle player ignores leading BOM by spec.
const UTF8_BOM = '﻿'

// Helper that prepends BOM iff the input doesn't already have one.
// Idempotent — if a caller already attached BOM (placeholder route,
// AI dispatcher etc.) we don't double it.
function ensureBom(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  return text.charCodeAt(0) === 0xFEFF ? text : UTF8_BOM + text
}

// See CACHE_SIZE_WARN_BYTES above (audit finding B12). Fire-and-forget —
// never blocks or throws.
function _warnIfOversized(key, bomSrt) {
  try {
    const bytes = Buffer.byteLength(bomSrt, 'utf8')
    if (bytes > CACHE_SIZE_WARN_BYTES) {
      console.error(`[CACHE] ${key} is ${(bytes / 1024).toFixed(0)}KB — likely to exceed Upstash's ~1MB REST body cap, write may silently fail`)
      require('./error-log').bump('cache_write_oversized')
    }
  } catch (_) {}
}

// Anchor cache directory to the project root (where this module lives)
// when no explicit override is set. Previously `./cache` resolved relative
// to process.cwd(), which broke when the server was spawned from a
// different working directory (translated SRT was written one place but
// the static handler tried to serve from another → 404).
const CACHE_DIR = path.resolve(
  process.env.CACHE_DIR || path.join(__dirname, '..', 'cache')
)

// Synchronous variant used only at module-init time; runtime hot-paths must
// use the async ensure() below to avoid blocking the event loop.
function ensureCacheDir() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true })
}

async function ensureCacheDirAsync() {
  try { await fsp.mkdir(CACHE_DIR, { recursive: true }) } catch (_) {}
}

// Stremio id forms:
//   movie:   "tt1234567"
//   series:  "tt1234567:2:5"
//   kitsu:   "kitsu:anime:12345:3"
// We slug the colons. Custom (non-imdb) ids with non-ASCII characters get
// SHA1-hashed to dodge collisions like "şakası" vs "sakasi".
function buildCacheKey(stremioId, targetLang, extra) {
  const raw = String(stremioId)
  const langCode = String(targetLang || 'tr').toLowerCase().replace(/[^a-z0-9]/g, '')
  // If the id is purely ASCII alphanum + a few separators, slug normally.
  // Otherwise hash so we don't lose information to character stripping.
  const isSafe = /^[a-zA-Z0-9_:.-]+$/.test(raw)
  let slug
  if (isSafe) {
    slug = raw.replace(/:/g, '_').replace(/[^a-zA-Z0-9_-]/g, '')
  } else {
    const crypto = require('crypto')
    slug = 'h_' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)
  }
  // `extra` (typically provider+model fingerprint) lets us version the
  // cache: when the user switches translation model, old translations are
  // ignored instead of being served stale.
  //
  // Audit 2026-07-02 (finding F6): plain-stripping non-alphanumerics is
  // LOSSY — "gpt-4.1" and "gpt-41" both collapse to "gpt41", so two
  // genuinely different model fingerprints share one cache entry (a model
  // upgrade wouldn't invalidate the old translation, defeating the exact
  // purpose of embedding the model in the tag). Encode each stripped
  // character as `_<hex>` instead of deleting it — collision-free, still
  // deterministic, and readable enough for a human skimming cache filenames.
  const tag = extra ? `__${String(extra).replace(/[^a-zA-Z0-9_-]/g, c => '_' + c.charCodeAt(0).toString(16))}` : ''
  return `${slug}_${langCode}${tag}.srt`
}

function getCachePath(stremioId, targetLang, extra) {
  return path.join(CACHE_DIR, buildCacheKey(stremioId, targetLang, extra))
}

// === Cross-user content-hash cache (for embedded MKV subs) ===
//
// MKV extraction is expensive (10s-2min download + parse + AI translate).
// But the SOURCE content for a given (infohash, fileIdx) is byte-identical
// across all users — RD/Premiumize/AllDebrid hand the same .mkv to whoever
// asks. So the EXTRACTED subtitle (before AI translation) is also identical.
//
// We cache the FINAL translated SRT keyed by (infohash, fileIdx, targetLang,
// translatorTag). First user pays the extraction+translation cost; every
// subsequent user with the same content gets the cached SRT for free —
// regardless of whose RD token they used to find the file.
//
// Cache key shape: h_<sha1(infohash:fileIdx)>_<lang>__<tag>.srt
// SHA1 prefix collapses the long infohash (40 hex chars) into a stable
// filesystem-safe slug while still being globally unique enough that two
// different torrents won't collide (sha1 birthday at 16 hex digits is
// ~16 billion entries — safe for our use).
//
// Movies vs series:
//   - Single-file movie torrents → fileIdx=null collapses to just infohash
//   - Multi-file series torrents → infohash:fileIdx differentiates episodes
function buildHashCacheKey(infoHash, fileIdx, targetLang, extra) {
  if (!infoHash || typeof infoHash !== 'string') return null
  const crypto = require('crypto')
  const idPart = fileIdx != null ? `${infoHash.toLowerCase()}:${fileIdx}` : infoHash.toLowerCase()
  const slug = 'mkv_' + crypto.createHash('sha1').update(idPart).digest('hex').slice(0, 20)
  const langCode = String(targetLang || 'tr').toLowerCase().replace(/[^a-z0-9]/g, '')
  const tag = extra ? `__${String(extra).replace(/[^a-zA-Z0-9_-]/g, '')}` : ''
  return `${slug}_${langCode}${tag}.srt`
}

function getHashCachePath(infoHash, fileIdx, targetLang, extra) {
  const key = buildHashCacheKey(infoHash, fileIdx, targetLang, extra)
  if (!key) return null
  return path.join(CACHE_DIR, key)
}

async function existsInHashCache(infoHash, fileIdx, targetLang, extra) {
  const key = buildHashCacheKey(infoHash, fileIdx, targetLang, extra)
  if (!key) return false
  if (USE_UPSTASH) {
    try { return (await upstash.exists(CACHE_KEY_PREFIX + key)) === 1 }
    catch (_) { return false }
  }
  const p = getHashCachePath(infoHash, fileIdx, targetLang, extra)
  if (!p) return false
  try { await fsp.access(p); return true }
  catch (_) { return false }
}

async function writeToHashCache(infoHash, fileIdx, targetLang, srtContent, extra, meta) {
  const key = buildHashCacheKey(infoHash, fileIdx, targetLang, extra)
  if (!key) return null
  const bomSrt = ensureBom(srtContent)
  if (USE_UPSTASH) {
    _warnIfOversized(key, bomSrt)
    try {
      await upstash.setRaw(CACHE_KEY_PREFIX + key, bomSrt, { ttlSeconds: CACHE_TTL_SECONDS })
      if (meta && typeof meta === 'object') {
        await upstash.set(CACHE_KEY_PREFIX + key + ':meta', { ...meta, writtenAt: Date.now() }, { ttlSeconds: CACHE_TTL_SECONDS })
      }
      return key
    } catch (err) {
      console.error(`[CACHE] Upstash hash-cache write failed for ${key}: ${err.message}`)
      return null
    }
  }
  const p = getHashCachePath(infoHash, fileIdx, targetLang, extra)
  if (!p) return null
  await ensureCacheDirAsync()
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`
  await fsp.writeFile(tmp, bomSrt, { encoding: 'utf8' })
  await fsp.rename(tmp, p)
  if (meta && typeof meta === 'object') {
    try {
      const metaPath = p + '.meta.json'
      const tmpMeta = `${metaPath}.tmp.${process.pid}.${Date.now()}`
      await fsp.writeFile(tmpMeta, JSON.stringify({ ...meta, writtenAt: Date.now() }), { encoding: 'utf8' })
      await fsp.rename(tmpMeta, metaPath)
    } catch (_) {}
  }
  return p
}

async function readFromHashCache(infoHash, fileIdx, targetLang, extra) {
  const key = buildHashCacheKey(infoHash, fileIdx, targetLang, extra)
  if (!key) return null
  if (USE_UPSTASH) {
    try {
      const val = await upstash.getRaw(CACHE_KEY_PREFIX + key)
      // Audit 2026-07-02 (finding B13) — same sliding-TTL fix as
      // readFromCache: a popular cross-user infohash hit shouldn't expire
      // just because 30 days passed since the FIRST extraction.
      if (val != null) {
        upstash.expire(CACHE_KEY_PREFIX + key, CACHE_TTL_SECONDS).catch(() => {})
        upstash.expire(CACHE_KEY_PREFIX + key + ':meta', CACHE_TTL_SECONDS).catch(() => {})
      }
      return val
    } catch (_) { return null }
  }
  const p = getHashCachePath(infoHash, fileIdx, targetLang, extra)
  if (!p) return null
  try { return await fsp.readFile(p, { encoding: 'utf8' }) }
  catch (_) { return null }
}

// Get the public URL for a hash-cached entry. Same HMAC signing rules as
// regular cache URLs so users can't enumerate other people's content
// without knowing the (infohash, fileIdx) tuple upfront.
function getHashCacheUrl(infoHash, fileIdx, targetLang, baseUrl, extra) {
  const key = buildHashCacheKey(infoHash, fileIdx, targetLang, extra)
  if (!key) return null
  const base = (baseUrl || '').replace(/\/+$/, '')
  try {
    const secretStore = require('./secret-store')
    const sig = secretStore.signCacheKey(key)
    return `${base}/cache/${key}?sig=${sig}`
  } catch (_) {
    return `${base}/cache/${key}`
  }
}

async function existsInCache(stremioId, targetLang, extra) {
  if (USE_UPSTASH) {
    const key = buildCacheKey(stremioId, targetLang, extra)
    try { return (await upstash.exists(CACHE_KEY_PREFIX + key)) === 1 }
    catch (_) { return false }
  }
  try {
    await fsp.access(getCachePath(stremioId, targetLang, extra))
    return true
  } catch (_) { return false }
}

async function writeToCache(stremioId, targetLang, srtContent, extra, meta, opts = {}) {
  const bomSrt = ensureBom(srtContent)
  // Optional per-write TTL override (additive). Used by progressive partial
  // delivery: partial snapshots get a SHORT TTL (e.g. 1h) so a crashed mid-
  // translation never leaves a permanent partial in cache — it self-expires
  // and the next request re-translates. The final (complete) write omits opts
  // and gets the normal long TTL.
  const ttl = (opts && Number(opts.ttlSeconds) > 0) ? Number(opts.ttlSeconds) : CACHE_TTL_SECONDS
  if (USE_UPSTASH) {
    const key = buildCacheKey(stremioId, targetLang, extra)
    _warnIfOversized(key, bomSrt)
    try {
      await upstash.setRaw(CACHE_KEY_PREFIX + key, bomSrt, { ttlSeconds: ttl })
      if (meta && typeof meta === 'object') {
        await upstash.set(CACHE_KEY_PREFIX + key + ':meta', { ...meta, writtenAt: Date.now() }, { ttlSeconds: ttl })
      }
      return key
    } catch (err) {
      console.error(`[CACHE] Upstash write failed for ${key}: ${err.message}`)
      return null
    }
  }
  await ensureCacheDirAsync()
  const p = getCachePath(stremioId, targetLang, extra)
  // Selin #3 fix: atomic write to avoid serving a partially-written file
  // when concurrent translation+read races. Same pattern as secret-store.
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`
  await fsp.writeFile(tmp, bomSrt, { encoding: 'utf8' })
  await fsp.rename(tmp, p)
  if (meta && typeof meta === 'object') {
    try {
      const metaPath = p + '.meta.json'
      const tmpMeta = `${metaPath}.tmp.${process.pid}.${Date.now()}`
      await fsp.writeFile(tmpMeta, JSON.stringify({ ...meta, writtenAt: Date.now() }), { encoding: 'utf8' })
      await fsp.rename(tmpMeta, metaPath)
    } catch (_) {}
  }
  return p
}

async function readFromCache(stremioId, targetLang, extra) {
  if (USE_UPSTASH) {
    const key = buildCacheKey(stremioId, targetLang, extra)
    try {
      const val = await upstash.getRaw(CACHE_KEY_PREFIX + key)
      // Audit 2026-07-02 (finding B13): CACHE_TTL_SECONDS is commented
      // "30 days sliding window" but nothing ever refreshed it — every
      // write set an absolute 30-day expiry and no read extended it. A
      // popular, daily-rewatched episode's cache silently expired on day
      // 30 regardless of traffic, handing that one unlucky viewer the full
      // discovery+translation pipeline cost. Fire-and-forget EXPIRE on a
      // real hit makes the TTL genuinely sliding without adding hot-path
      // latency (not awaited).
      if (val != null) {
        upstash.expire(CACHE_KEY_PREFIX + key, CACHE_TTL_SECONDS).catch(() => {})
        upstash.expire(CACHE_KEY_PREFIX + key + ':meta', CACHE_TTL_SECONDS).catch(() => {})
      }
      return val
    } catch (_) { return null }
  }
  const p = getCachePath(stremioId, targetLang, extra)
  try { return await fsp.readFile(p, { encoding: 'utf8' }) }
  catch (_) { return null }
}

// Write ONLY the metadata sidecar without touching the SRT body. Used
// by fail-marker writes that need to record { embedFailed, retryAfter,
// ... } without overwriting any successful SRT that may exist under the
// same key. Both backends supported.
async function writeMetadataOnly(stremioId, targetLang, extra, meta) {
  if (!meta || typeof meta !== 'object') return
  if (USE_UPSTASH) {
    const key = buildCacheKey(stremioId, targetLang, extra)
    try {
      await upstash.set(CACHE_KEY_PREFIX + key + ':meta', { ...meta, writtenAt: Date.now() }, { ttlSeconds: CACHE_TTL_SECONDS })
    } catch (err) {
      console.error(`[CACHE] writeMetadataOnly Upstash failed for ${key}: ${err.message}`)
    }
    return
  }
  await ensureCacheDirAsync()
  const metaPath = getCachePath(stremioId, targetLang, extra) + '.meta.json'
  try {
    const tmpMeta = `${metaPath}.tmp.${process.pid}.${Date.now()}`
    await fsp.writeFile(tmpMeta, JSON.stringify({ ...meta, writtenAt: Date.now() }), { encoding: 'utf8' })
    await fsp.rename(tmpMeta, metaPath)
  } catch (_) {}
}

// Read metadata sidecar (kind, source, writtenAt) if it exists.
// Returns null on missing/broken meta — caller falls back to defaults.
async function readMetadata(stremioId, targetLang, extra) {
  if (USE_UPSTASH) {
    const key = buildCacheKey(stremioId, targetLang, extra)
    try { return await upstash.get(CACHE_KEY_PREFIX + key + ':meta') }
    catch (_) { return null }
  }
  const p = getCachePath(stremioId, targetLang, extra) + '.meta.json'
  try {
    const raw = await fsp.readFile(p, { encoding: 'utf8' })
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (_) { return null }
}

function getCacheUrl(stremioId, targetLang, baseUrl, extra, cacheBust) {
  const key = buildCacheKey(stremioId, targetLang, extra)
  const base = (baseUrl || '').replace(/\/+$/, '')
  // Optional cache-bust nonce → appended as &cb=. The /cache route reads ONLY
  // the path filename + ?sig (cb is never parsed), so it serves the SAME
  // underlying file — but to KSPlayer (Omni's iOS player) a different URL is a
  // different subtitleID = empty parts = RE-FETCH. That is the ONLY way a
  // reopened picker pulls freshly-ready content on iOS, where KSPlayer never
  // re-fetches a URL it has already loaded once. Used for the "hazırlanıyor"
  // live-URL entries so reopening the subtitle list (no kapat-aç) grabs the
  // real subtitle the moment extraction/translation lands. Ready/stable
  // entries pass no nonce so they cache normally.
  const cb = cacheBust ? `&cb=${encodeURIComponent(cacheBust)}` : ''
  // Lazy-load secret-store so the cache module stays usable in tests that
  // don't need signing (and don't want to create the master.key file).
  try {
    const secretStore = require('./secret-store')
    const sig = secretStore.signCacheKey(key)
    return `${base}/cache/${key}?sig=${sig}${cb}`
  } catch (_) {
    return cacheBust ? `${base}/cache/${key}?cb=${encodeURIComponent(cacheBust)}` : `${base}/cache/${key}`
  }
}

async function deleteFromCache(stremioId, targetLang, extra) {
  if (USE_UPSTASH) {
    const key = buildCacheKey(stremioId, targetLang, extra)
    try {
      const n = await upstash.del(CACHE_KEY_PREFIX + key, CACHE_KEY_PREFIX + key + ':meta')
      return n > 0
    } catch (_) { return false }
  }
  const p = getCachePath(stremioId, targetLang, extra)
  try {
    await fsp.unlink(p)
    try { await fsp.unlink(p + '.meta.json') } catch (_) {}
    return true
  } catch (_) { return false }
}

// Targeted listing — only cache files whose key starts with `filePrefix`
// (a buildCacheKey-style filename prefix, no CACHE_KEY_PREFIX). Much
// cheaper than listCacheFiles() for the hot discoverEmbedVariants path,
// which previously SCANned the ENTIRE cache (thousands of keys + a STRLEN
// each) on every embed cache-hit — the main warm-fetch latency culprit
// (beta-test measured 2-3s warm). Scoped SCAN MATCH cuts it to a handful
// of keys. Returns the same { file, size, mtime } shape.
async function listCacheFilesByPrefix(filePrefix) {
  if (!filePrefix) return []
  if (USE_UPSTASH) {
    try {
      const keys = await upstash.scanAll({ match: CACHE_KEY_PREFIX + filePrefix + '*.srt', count: 100, maxKeys: 200 })
      const out = []
      for (const k of keys) {
        let size = 0
        try { size = await upstash.strlen(k) } catch (_) {}
        out.push({ file: k.slice(CACHE_KEY_PREFIX.length), size, mtime: 0 })
      }
      return out
    } catch (err) {
      console.error('[CACHE] listCacheFilesByPrefix Upstash failed:', err.message)
      return []
    }
  }
  // Filesystem: readdir + filter (dir is small in local dev)
  await ensureCacheDirAsync()
  const names = await fsp.readdir(CACHE_DIR).catch(() => [])
  const out = []
  for (const f of names) {
    if (!f.startsWith(filePrefix) || !f.endsWith('.srt')) continue
    try {
      const st = await fsp.stat(path.join(CACHE_DIR, f))
      out.push({ file: f, size: st.size, mtime: st.mtimeMs })
    } catch (_) {}
  }
  return out
}

async function listCacheFiles() {
  if (USE_UPSTASH) {
    try {
      const keys = await upstash.scanAll({ match: CACHE_KEY_PREFIX + '*.srt', count: 200 })
      // Batch STRLEN calls in chunks of 10 to avoid saturating Upstash's
      // per-IP connection limit (uncapped Promise.all on 100+ keys was
      // observed to take 8.87s in production; chunked at 10 it drops to
      // ~1-2s for the same key count). STRLEN is constant-time per call,
      // so total wall time = ceil(keys/10) * single-call latency.
      const BATCH = 10
      const out = []
      for (let i = 0; i < keys.length; i += BATCH) {
        const chunk = keys.slice(i, i + BATCH)
        const sizes = await Promise.all(chunk.map(async k => {
          let size = 0
          try { size = await upstash.strlen(k) } catch (_) {}
          return { key: k, size }
        }))
        for (const { key, size } of sizes) {
          out.push({ file: key.slice(CACHE_KEY_PREFIX.length), size, mtime: 0 })
        }
      }
      // Without per-key write timestamp, sort alphabetically (deterministic).
      return out.sort((a, b) => a.file.localeCompare(b.file))
    } catch (err) {
      console.error('[CACHE] Upstash listCacheFiles failed:', err.message)
      return []
    }
  }
  await ensureCacheDirAsync()
  const names = await fsp.readdir(CACHE_DIR)
  const out = []
  for (const f of names) {
    if (!f.endsWith('.srt')) continue
    try {
      const st = await fsp.stat(path.join(CACHE_DIR, f))
      out.push({ file: f, size: st.size, mtime: st.mtimeMs })
    } catch (_) {}
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

async function getCacheStats() {
  const files = await listCacheFiles()
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0)
  return {
    fileCount: files.length,
    totalBytes,
    totalKB: (totalBytes / 1024).toFixed(1),
    files,
  }
}

async function clearAllCache() {
  if (USE_UPSTASH) {
    try {
      let totalSrtDeleted = 0
      // Audit 2026-07-02 (finding F4): scanAll's default maxKeys=10000 cap
      // meant a cache bigger than 10k keys (this module's own documented
      // design capacity is ~17k SRTs + their :meta siblings ≈ 34k keys)
      // only got PARTIALLY purged — the returned count made a purge look
      // complete ("X altyazı silindi") when up to ~24k keys silently
      // survived. Loop until a scan returns fewer than the cap — that only
      // happens once the keyspace is actually exhausted.
      while (true) {
        const keys = await upstash.scanAll({ match: CACHE_KEY_PREFIX + '*', count: 500, maxKeys: 10000 })
        if (keys.length === 0) break
        // Batch DEL — Upstash supports varargs but conservative chunk size
        // avoids hitting any per-command limit on very large caches.
        for (let i = 0; i < keys.length; i += 100) {
          const chunk = keys.slice(i, i + 100)
          await upstash.del(...chunk)
        }
        // Count only the .srt keys (meta sidecar :meta entries are paired)
        totalSrtDeleted += keys.filter(k => k.endsWith('.srt')).length
        if (keys.length < 10000) break
      }
      return totalSrtDeleted
    } catch (err) {
      console.error('[CACHE] Upstash clearAllCache failed:', err.message)
      return 0
    }
  }
  await ensureCacheDirAsync()
  const names = await fsp.readdir(CACHE_DIR)
  let deleted = 0
  await Promise.all(names.map(async f => {
    if (!f.endsWith('.srt')) return
    try {
      await fsp.unlink(path.join(CACHE_DIR, f))
      deleted += 1
      // Audit 2026-07-02 (finding F5): this branch only deleted the .srt —
      // the .meta.json sidecar (fail-markers, skip-markers, kind/source
      // info) stayed behind, unlike the Upstash branch above which
      // correctly pairs-deletes both. A stale 'embedFailed:true' marker
      // surviving a cache-clear made a retried extraction look pre-failed.
      try { await fsp.unlink(path.join(CACHE_DIR, f + '.meta.json')) } catch (_) {}
    } catch (_) {}
  }))
  return deleted
}

async function deleteByFilename(filename) {
  if (!/^[a-zA-Z0-9_-]+\.srt$/.test(filename)) return false
  if (USE_UPSTASH) {
    try {
      const n = await upstash.del(CACHE_KEY_PREFIX + filename, CACHE_KEY_PREFIX + filename + ':meta')
      return n > 0
    } catch (_) { return false }
  }
  const p = path.join(CACHE_DIR, filename)
  try {
    await fsp.unlink(p)
    try { await fsp.unlink(p + '.meta.json') } catch (_) {}
    return true
  } catch (_) { return false }
}

// Direct-by-filename readers used by the /cache HTTP handler. When
// Upstash is the backend, this skips the regex-based key reconstruction
// and just queries by the cached key directly.
async function readByFilename(filename) {
  if (!/^[a-zA-Z0-9_-]+\.srt$/.test(filename)) return null
  if (USE_UPSTASH) {
    try { return await upstash.getRaw(CACHE_KEY_PREFIX + filename) }
    catch (_) { return null }
  }
  try { return await fsp.readFile(path.join(CACHE_DIR, filename), { encoding: 'utf8' }) }
  catch (_) { return null }
}

async function existsByFilename(filename) {
  if (!/^[a-zA-Z0-9_-]+\.srt$/.test(filename)) return false
  if (USE_UPSTASH) {
    try { return (await upstash.exists(CACHE_KEY_PREFIX + filename)) === 1 }
    catch (_) { return false }
  }
  try { await fsp.access(path.join(CACHE_DIR, filename)); return true }
  catch (_) { return false }
}

// Read just the metadata sidecar for a filename. Used by the /cache long-poll
// to distinguish FINAL writes from progressive partials (partial-delivery sets
// partial:true; final writes omit it). Reads from whichever backend is active;
// the filesystem branch reads the `<file>.meta.json` sidecar that
// writeToCache/writeMetadataOnly emit, so dev (disk-mode) has the SAME
// partial-detection behavior as production (Upstash) — previously disk-mode
// always returned null, hiding the partial-vs-final race from local testing.
async function readMetaByFilename(filename) {
  if (!/^[a-zA-Z0-9_-]+\.srt$/.test(filename)) return null
  if (USE_UPSTASH) {
    try { return await upstash.get(CACHE_KEY_PREFIX + filename + ':meta') } catch (_) { return null }
  }
  try {
    const raw = await fsp.readFile(path.join(CACHE_DIR, filename) + '.meta.json', { encoding: 'utf8' })
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (_) { return null }
}

module.exports = {
  CACHE_DIR,
  USE_UPSTASH,
  CACHE_KEY_PREFIX,
  ensureCacheDir,
  ensureCacheDirAsync,
  buildCacheKey,
  getCachePath,
  existsInCache,
  writeToCache,
  readFromCache,
  readMetadata,
  writeMetadataOnly,
  getCacheUrl,
  deleteFromCache,
  listCacheFiles,
  listCacheFilesByPrefix,
  getCacheStats,
  clearAllCache,
  deleteByFilename,
  // Filename-direct helpers — used by HTTP /cache handler so it doesn't
  // have to reverse-engineer the (stremioId, lang, extra) tuple from a
  // raw filename. Just looks up the storage by exact name.
  readByFilename,
  readMetaByFilename,
  existsByFilename,
  // Cross-user content-hash cache (MKV embed shared across users)
  buildHashCacheKey,
  getHashCachePath,
  existsInHashCache,
  writeToHashCache,
  readFromHashCache,
  getHashCacheUrl,
}
