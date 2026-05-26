'use strict'

const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')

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
  const tag = extra ? `__${String(extra).replace(/[^a-zA-Z0-9_-]/g, '')}` : ''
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
  const p = getHashCachePath(infoHash, fileIdx, targetLang, extra)
  if (!p) return false
  try { await fsp.access(p); return true }
  catch (_) { return false }
}

async function writeToHashCache(infoHash, fileIdx, targetLang, srtContent, extra, meta) {
  const p = getHashCachePath(infoHash, fileIdx, targetLang, extra)
  if (!p) return null
  await ensureCacheDirAsync()
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`
  // UTF-8 BOM prepended unconditionally for SRT files. iOS Stremio /
  // Omni silently render Turkish characters / emojis as BLANK without
  // the BOM marker. Idempotent — won't double if caller already added.
  await fsp.writeFile(tmp, ensureBom(srtContent), { encoding: 'utf8' })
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
  try {
    await fsp.access(getCachePath(stremioId, targetLang, extra))
    return true
  } catch (_) { return false }
}

async function writeToCache(stremioId, targetLang, srtContent, extra, meta) {
  await ensureCacheDirAsync()
  const p = getCachePath(stremioId, targetLang, extra)
  // Selin #3 fix: atomic write to avoid serving a partially-written file
  // when concurrent translation+read races. Same pattern as secret-store.
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`
  await fsp.writeFile(tmp, srtContent, { encoding: 'utf8' })
  await fsp.rename(tmp, p)
  // Optional metadata sidecar — used so cache hits can still surface
  // "Türkçe (AI · gestdown)" labels (which provider originally sourced
  // the EN sub, AI vs native-TR mode, when it was cached). Stored
  // beside the .srt with the same key + ".meta.json" suffix. Best-effort:
  // failure to write meta MUST NOT bubble — the SRT is the canonical
  // artifact, the meta is just a nice-to-have label hint.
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
  const p = getCachePath(stremioId, targetLang, extra)
  try { return await fsp.readFile(p, { encoding: 'utf8' }) }
  catch (_) { return null }
}

// Read metadata sidecar (kind, source, writtenAt) if it exists.
// Returns null on missing/broken meta — caller falls back to defaults.
async function readMetadata(stremioId, targetLang, extra) {
  const p = getCachePath(stremioId, targetLang, extra) + '.meta.json'
  try {
    const raw = await fsp.readFile(p, { encoding: 'utf8' })
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (_) { return null }
}

function getCacheUrl(stremioId, targetLang, baseUrl, extra) {
  const key = buildCacheKey(stremioId, targetLang, extra)
  const base = (baseUrl || '').replace(/\/+$/, '')
  // Lazy-load secret-store so the cache module stays usable in tests that
  // don't need signing (and don't want to create the master.key file).
  try {
    const secretStore = require('./secret-store')
    const sig = secretStore.signCacheKey(key)
    return `${base}/cache/${key}?sig=${sig}`
  } catch (_) {
    return `${base}/cache/${key}`
  }
}

async function deleteFromCache(stremioId, targetLang, extra) {
  const p = getCachePath(stremioId, targetLang, extra)
  try { await fsp.unlink(p); return true } catch (_) { return false }
}

async function listCacheFiles() {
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
  await ensureCacheDirAsync()
  const names = await fsp.readdir(CACHE_DIR)
  let deleted = 0
  await Promise.all(names.map(async f => {
    if (!f.endsWith('.srt')) return
    try { await fsp.unlink(path.join(CACHE_DIR, f)); deleted += 1 } catch (_) {}
  }))
  return deleted
}

async function deleteByFilename(filename) {
  if (!/^[a-zA-Z0-9_-]+\.srt$/.test(filename)) return false
  const p = path.join(CACHE_DIR, filename)
  try { await fsp.unlink(p); return true } catch (_) { return false }
}

module.exports = {
  CACHE_DIR,
  ensureCacheDir,
  ensureCacheDirAsync,
  buildCacheKey,
  getCachePath,
  existsInCache,
  writeToCache,
  readFromCache,
  readMetadata,
  getCacheUrl,
  deleteFromCache,
  listCacheFiles,
  getCacheStats,
  clearAllCache,
  deleteByFilename,
  // Cross-user content-hash cache (MKV embed shared across users)
  buildHashCacheKey,
  getHashCachePath,
  existsInHashCache,
  writeToHashCache,
  readFromHashCache,
  getHashCacheUrl,
}
