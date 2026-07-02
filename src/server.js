'use strict'

const path = require('path')
// Anchor dotenv to the project root regardless of where the server was
// spawned from. Previously the server failed silently when cwd != project
// root: .env didn't load, ./cache resolved wrong, all writes went to the
// wrong place but read URLs pointed to the right place → 404 in production.
require('dotenv').config({ path: path.join(__dirname, '..', '.env') })

const express = require('express')
const fs = require('fs')
const crypto = require('crypto')

// Audit 2026-07-02 (finding D6): secret/key comparisons across this file
// (worker-secret gates, admin key) used plain `!==`/`===`, which short-
// circuits on the first differing byte — a theoretical timing side-channel
// for guessing a secret byte-by-byte. Network jitter makes this hard to
// exploit in practice, but these gates protect real capabilities (cache
// writes, raw RD/translation diag, cache wipes), so defense-in-depth is
// warranted. Pads to equal length with a decoy comparison before returning
// false, so a length mismatch doesn't itself leak via an early return.
function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a == null ? '' : a))
  const bufB = Buffer.from(String(b == null ? '' : b))
  if (bufA.length !== bufB.length) {
    try { crypto.timingSafeEqual(bufA, bufA) } catch (_) {}
    return false
  }
  try { return crypto.timingSafeEqual(bufA, bufB) } catch (_) { return false }
}

const { decodeConfig, encodeConfig, validateForRuntime } = require('./config')
const { buildAddonForConfig } = require('./addon')
const { VERSION, buildUnconfiguredManifest, buildConfiguredManifest } = require('./manifest')
const translationProviders = require('./translation')
const subtitleProvidersNew = require('./subtitle')
const secretStore = require('./secret-store')
const cache = require('./cache')
const errorLog = require('./error-log')

const PORT = Number(process.env.PORT || 7050)
const PUBLIC_BASE = process.env.BASE_URL || `http://localhost:${PORT}`

const app = express()
app.set('etag', false)
// Render / Fly / Heroku / Railway all front the container with a load
// balancer that sets X-Forwarded-For. Without trust proxy, req.ip is the
// LB's internal IP — all clients bucket under one IP for rate-limiting.
// Trust exactly one hop; do not blindly trust an arbitrary number of
// hops (which would let clients spoof X-Forwarded-For). Audit: ln-621.
app.set('trust proxy', 1)
// Global JSON body parser. 256kb is plenty for config/admin POSTs. The MKV
// worker ingest carries a raw subtitle track (a heavy .ass can be 100s of KB),
// so that ONE path is skipped here and parsed by its own larger parser below.
app.use((req, res, next) => {
  if (req.path === '/api/embed/ingest') return next()
  return express.json({ limit: '256kb' })(req, res, next)
})

// --- CORS (Stremio requires *) ---
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  if (req.method === 'OPTIONS') return res.status(204).end()
  next()
})

// Unified config resolver: handles both `t-<token>` (server-side encrypted
// store) and legacy base64 strings transparently. Every downstream handler
// uses this instead of decodeConfig directly so we can deprecate base64
// gracefully without rewriting routes.
// ASYNC since the token backend can be Upstash (network call).
async function resolveConfigFromPath(cfgPath) {
  if (typeof cfgPath !== 'string') throw new Error('invalid config path')
  if (cfgPath.startsWith('t-')) {
    const token = cfgPath.slice(2)
    const cfg = await secretStore.retrieveConfig(token)
    if (!cfg) throw new Error('token not found or expired')
    return cfg
  }
  return decodeConfig(cfgPath)
}

// Audit 2026-07-02 (finding D1, CRITICAL): every subtitle/manifest request's
// path has the user's config as its FIRST segment — `t-<128bit-token>` for
// token-mode installs, or (legacy) the FULL base64-encoded config INCLUDING
// raw Real-Debrid/Gemini API keys for base64-mode ones. This path used to be
// logged verbatim into recordWarning() contexts, which persist to the
// warn-ring AND Upstash (error-log.js) — and GET /api/recent serves that
// history with NO auth. That's a straight line from "someone's install made
// any request at all" to their credentials. Every context that carries a
// request path must go through this first. Token mode keeps a short (6-char)
// non-secret prefix so log entries for the SAME install can still be
// correlated; legacy base64 mode carries the actual secrets, so it's fully
// redacted with no partial exposure.
function redactCfgPath(path) {
  if (typeof path !== 'string') return path
  return path.replace(/^\/([^/]+)/, (_, seg) => {
    if (seg.startsWith('t-')) return `/t-${seg.slice(2, 8)}…`
    return '/<cfg>'
  })
}

// --- Bounded LRU cache for addon handlers (Burak's finding #5 — prevent
//     unbounded memory growth when many users with distinct configs hit
//     the server). ---
const ADDON_CACHE_MAX = 500
const ADDON_CACHE_TTL_MS = 6 * 60 * 60 * 1000 // 6 hours
const ADDON_CACHE = new Map()  // fingerprint → { instance, lastUsed }
function getAddonForConfig(cfg) {
  const fingerprint = crypto.createHash('sha1').update(JSON.stringify(cfg)).digest('hex')
  const existing = ADDON_CACHE.get(fingerprint)
  if (existing) {
    existing.lastUsed = Date.now()
    // Move to most-recently-used by re-inserting
    ADDON_CACHE.delete(fingerprint)
    ADDON_CACHE.set(fingerprint, existing)
    return existing.instance
  }
  const inst = buildAddonForConfig(cfg)
  ADDON_CACHE.set(fingerprint, { instance: inst, lastUsed: Date.now() })
  // Evict oldest if over the cap or beyond TTL
  if (ADDON_CACHE.size > ADDON_CACHE_MAX) {
    const oldestKey = ADDON_CACHE.keys().next().value
    ADDON_CACHE.delete(oldestKey)
  }
  return inst
}
// Periodic TTL sweep — kills closures from users who haven't been seen in 6h.
setInterval(() => {
  const now = Date.now()
  for (const [k, v] of ADDON_CACHE) {
    if (now - v.lastUsed > ADDON_CACHE_TTL_MS) ADDON_CACHE.delete(k)
  }
}, 30 * 60 * 1000).unref()

// Compute the base URL Stremio used to reach us, so cache URLs match the
// public host (works for Render, Railway, ngrok, localhost, etc.).
//
// Order of preference, hardest to softest:
//   1. x-forwarded-host (set by tunnels / load balancers — always wins
//      when present so iPhone clients get the public tunnel URL even when
//      BASE_URL is statically set to localhost for dev).
//   2. BASE_URL env (explicit production override)
//   3. req.headers.host (direct connection)
function publicBaseFromReq(req) {
  // Prefer the host the client actually connected with. This lets the
  // server work transparently behind tunnels (cloudflared, ngrok), reverse
  // proxies (nginx, render, fly), and direct localhost — without needing
  // any deploy-specific config. BASE_URL env is only used as a hard
  // override (corporate setups), and even then localhost values are
  // ignored because they'd break clients reaching us via a public URL.
  const xfHost = req.headers['x-forwarded-host']
  const xfProto = req.headers['x-forwarded-proto']
  const reqHost = xfHost || req.headers.host
  const reqProto = xfProto || (xfHost ? 'https' : req.protocol)

  // If env says BASE_URL and that URL isn't localhost-ish, honor it
  if (process.env.BASE_URL) {
    const env = process.env.BASE_URL.replace(/\/+$/, '')
    const isLocalEnv = /\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|$)/.test(env)
    if (!isLocalEnv) return env
    // BASE_URL is localhost (typical .env dev default) — but if the actual
    // request came from a non-localhost host (tunnel), use the real host
    const reqIsLocal = /^(localhost|127\.0\.0\.1)(:|$)/.test(reqHost || '')
    if (reqIsLocal) return env
  }
  return `${reqProto}://${reqHost}`
}

// --- Routes ---

// Health check / landing
app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>Submarine</title>
<meta http-equiv="refresh" content="0; url=/configure"></head>
<body><p>Redirecting to <a href="/configure">/configure</a>…</p></body></html>`)
})

// /configure UI (both with and without config prefix)
app.get('/configure', serveConfigure)
app.get('/:cfg/configure', serveConfigure)

// Diagnostic endpoint — what's ACTUALLY in the user's encrypted token?
// Secrets redacted (token lengths only). Used to debug "I pressed Save
// but the dispatcher still doesn't see my AIOStreams URL" loops where
// we can't tell whether the issue is config flow, save validation, or
// dispatcher reading the wrong field. User hits this URL from a browser
// and reads the JSON.
//
// Returns presence + host (NOT full URL since the URL contains the
// debrid token in its path).
app.get('/:cfg/diag', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  let cfg
  try {
    cfg = await resolveConfigFromPath(req.params.cfg)
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message })
  }
  function urlHost(u) {
    if (!u) return null
    try { return new URL(u).host } catch (_) { return 'INVALID-URL-FORMAT' }
  }
  const tx = cfg._providers?.translation
  const sub = cfg._providers?.subtitle
  // Per-provider key health check — enabled WITHOUT a key is the silent
  // killer that makes translation fall back to Gemini-only despite the
  // user enabling 5 other providers. Surface it explicitly so the user
  // knows whether their fallback chain will actually fire.
  const translationDetail = tx
    ? Object.entries(tx).filter(([_, v]) => v?.enabled).map(([id, v]) => {
        const hasKey = !!v.apiKey || (Array.isArray(v.apiKeys) && v.apiKeys.filter(Boolean).length > 0)
        const keyCount = Array.isArray(v.apiKeys) ? v.apiKeys.filter(Boolean).length : (v.apiKey ? 1 : 0)
        return { id, hasKey, keyCount, willActuallyRun: id === 'gtranslate' || hasKey }
      })
    : (cfg.geminiKeys?.length ? [{ id: 'gemini', hasKey: true, keyCount: cfg.geminiKeys.filter(Boolean).length, willActuallyRun: true }] : [])
  res.json({
    ok: true,
    targetLang: cfg.targetLang,
    schemaVersion: cfg._v,
    translationProviders: tx
      ? Object.entries(tx).filter(([_, v]) => v?.enabled).map(([id]) => id)
      : (cfg.geminiKeys?.length ? ['gemini (legacy)'] : []),
    translationDetail,
    translationActuallyUsable: translationDetail.filter(p => p.willActuallyRun).map(p => p.id),
    geminiKeyCount: (cfg.geminiKeys || []).filter(Boolean).length,
    subtitleProviders: sub
      ? Object.entries(sub).filter(([_, v]) => v?.enabled).map(([id]) => id)
      : [],
    // OpenSubtitles impl — moviehash (perfect-sync fingerprint lookup) ONLY works
    // with an API key (searchViaApiKey). Without a key the V3 proxy is used, which
    // is imdb-based and IGNORES moviehash. Surface it so we know if the fingerprint
    // path is actually active.
    opensubtitles: (() => {
      const key = cfg.opensubtitlesKey || cfg._providers?.subtitle?.opensubtitles?.apiKey || ''
      const hasKey = !!String(key).trim()
      return {
        hasApiKey: hasKey,
        impl: hasKey ? 'apikey' : 'v3',
        moviehashActive: hasKey,
        note: hasKey ? 'moviehash AKTİF — birebir perfect-sync arama çalışır' : 'V3 proxy — moviehash KULLANILMIYOR (key ekle → aktif olur)',
      }
    })(),
    realDebrid: {
      enabled: !!cfg.realDebrid?.enabled,
      hasToken: !!cfg.realDebrid?.token,
      mode: cfg.realDebrid?.mode,
      aiostreamsManifest: {
        viaRealDebrid: !!cfg.realDebrid?.aiostreamsManifestUrl,
        viaStreamSources: !!cfg.streamSources?.aiostreams?.manifestUrl,
        host: urlHost(cfg.streamSources?.aiostreams?.manifestUrl || cfg.realDebrid?.aiostreamsManifestUrl),
      },
      mediafusionManifest: {
        viaRealDebrid: !!cfg.realDebrid?.mediafusionManifestUrl,
        viaStreamSources: !!cfg.streamSources?.mediafusion?.manifestUrl,
        host: urlHost(cfg.streamSources?.mediafusion?.manifestUrl || cfg.realDebrid?.mediafusionManifestUrl),
      },
    },
  })
})

// /:cfg/diag/probe — content-level diagnostic endpoint.
//
// Symptom-driven debugging tool: when a user reports "this episode
// doesn't get subtitles", they hit this URL with the imdb id, and we
// return a step-by-step diagnostic showing exactly what the addon did
// (and didn't) for that input. No more "let me ssh in and tail logs"
// — the user can self-diagnose, or paste the URL output for me.
//
// Returns JSON with:
//   - input echo (parsed id, season, episode)
//   - cinemeta meta lookup (title, genres, country, origin lang)
//   - stream-source probe results (which sources tried, hit/miss)
//   - cache state (catalog hit? embed hit? skip marker?)
//   - addon handler response (the actual subtitles[] you'd get)
//   - recent /errors entries filtered to this canonicalId
//
// Audit 2026-07-02 (finding E10): the claim below WAS wrong — this handler
// also calls the real `addon.handler(...)` (see the "Actual addon
// response" section further down), which on a cache-miss starts the FULL
// discovery+translation pipeline, burning Gemini/RD quota exactly like a
// real subtitle request. Since this route is now rate-limited (finding
// D3, rateLimitTestProvider), "hammering" it is bounded either way — but
// don't rely on the OLD "read-only, safe to hammer" framing below; it no
// longer (and never actually did) describe this endpoint's real behavior.
//
// URL shape:
//   GET /:cfg/diag/probe/series/tt12345678:2:5
//   GET /:cfg/diag/probe/movie/tt1375666
//   GET /:cfg/diag/probe/series/tt12345678:2:5.json  (alternate)
function diagProbeHandler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  ;(async () => {
    const t0 = Date.now()
    let cfg
    try {
      cfg = await resolveConfigFromPath(req.params.cfg)
    } catch (err) {
      // Master.key rotation is the #1 cause of "Invalid config" / "Unexpected
      // token" errors here — Render free-tier filesystem is ephemeral, so
      // every deploy/restart regenerates data/master.key unless MASTER_KEY
      // env var is set. Translate the raw crypto error into a user-actionable
      // diagnostic instead of dumping garbled bytes.
      const msg = String(err.message || '')
      const isLikelyKeyRotation = /Unexpected token|Invalid config|bad decrypt|wrong final block|JSON/.test(msg)
      return res.status(400).json({
        ok: false,
        error: `config_resolve: ${msg}`,
        hint: isLikelyKeyRotation
          ? 'Master encryption key changed (likely Render restart with ephemeral filesystem). Your stored token is unreadable. FIX: (1) set MASTER_KEY env var on Render so the key persists across deploys, (2) uninstall + reinstall the addon at /configure to issue a new token.'
          : 'Config decode failed. Check that the config slug in your addon URL is intact (no truncation, no leading/trailing whitespace).',
      })
    }

    // Parse id from URL — accept both with and without .json suffix
    const rawType = String(req.params.type || '').toLowerCase()
    const rawId = decodeURIComponent(req.params.id || '').replace(/\.json$/, '')
    if (rawType !== 'series' && rawType !== 'movie') {
      return res.status(400).json({ ok: false, error: `bad type: ${rawType}` })
    }

    const addonModule = require('./addon')
    const parsed = addonModule.parseStremioId(rawId)
    if (!parsed) {
      return res.status(400).json({ ok: false, error: `unparseable id: ${rawId}` })
    }
    const canonicalId = parsed.kind === 'series'
      ? `${parsed.imdbId}:${parsed.season ?? 1}:${parsed.episode ?? 1}`
      : parsed.imdbId

    // Cache state — read-only checks, no execute
    const cache = require('./cache')
    const targetLang = cfg.targetLang || 'tr'
    const sourceLang = cfg.sourceLang || 'en'
    // Best-effort cacheTag reconstruction (matches buildAddonForConfig logic)
    let cacheTag = 'gemini_default'
    try {
      const tx = cfg._providers?.translation || {}
      for (const id of ['gemini', 'openai', 'anthropic', 'deepl', 'xai', 'deepseek', 'mistral', 'openrouter', 'cloudflare', 'gtranslate']) {
        if (tx[id]?.enabled) {
          cacheTag = `${id}_${(tx[id].model || '').replace(/[^a-zA-Z0-9]/g, '')}`
          break
        }
      }
    } catch (_) {}
    const embedTag = cacheTag + '_embedded'

    const [catalogExists, embedExists] = await Promise.all([
      cache.existsInCache(canonicalId, targetLang, cacheTag),
      cache.existsInCache(canonicalId, targetLang, embedTag),
    ])
    const catalogMeta = catalogExists
      ? await cache.readMetadata(canonicalId, targetLang, cacheTag)
      : null
    const embedMeta = embedExists
      ? await cache.readMetadata(canonicalId, targetLang, embedTag)
      : null

    // Cinemeta meta lookup (origin language detection)
    let cinemetaMeta = null
    try {
      const { safeFetch } = require('./safe-fetch')
      const type = parsed.kind === 'movie' ? 'movie' : 'series'
      const r = await safeFetch(
        `https://v3-cinemeta.strem.io/meta/${type}/${encodeURIComponent(parsed.imdbId)}.json`,
        { headers: { Accept: 'application/json' } },
        { provider: 'cinemeta', timeoutMs: 4000, allowAnyPublicHost: true }
      )
      if (r.ok) {
        const j = await r.json()
        const m = j.meta || {}
        cinemetaMeta = {
          name: m.name,
          year: m.releaseInfo || m.year,
          country: m.country,
          language: m.language,
          genres: m.genres,
          status: m.status,
          imdbRating: m.imdbRating,
          // For series: confirm season/episode actually exists
          ...(parsed.kind === 'series' && parsed.season != null && parsed.episode != null
            ? {
                episodeExists: (m.videos || []).some(v =>
                  v.season === parsed.season && v.episode === parsed.episode
                ),
                seasonEpisodeCount: (m.videos || []).filter(v => v.season === parsed.season).length,
              }
            : {}
          ),
        }
      } else {
        cinemetaMeta = { error: `cinemeta_http_${r.status}` }
      }
    } catch (err) { cinemetaMeta = { error: err.message } }

    // Stream-source probe (read-only, doesn't trigger embed extraction)
    let streamProbe = null
    try {
      const streamDispatcher = require('./stream-source')
      const dispatcher = streamDispatcher.buildDispatcher(cfg)
      const sp = await dispatcher.probeStreams({
        type: parsed.kind, imdbId: parsed.imdbId,
        season: parsed.season, episode: parsed.episode,
      })
      streamProbe = {
        sourceUsed: sp.sourceUsed || null,
        streamCount: (sp.streams || []).length,
        topStream: sp.streams?.[0] ? {
          filename: sp.streams[0].filename,
          quality: sp.streams[0].quality,
          infoHash: sp.streams[0].infoHash,
        } : null,
        tried: sp.tried || [],
      }
    } catch (err) { streamProbe = { error: err.message } }

    // Recent /errors filtered to this canonicalId / imdbId
    const errorLog = require('./error-log')
    const recentEntries = errorLog.list().filter(e => {
      const blob = JSON.stringify(e)
      return blob.includes(parsed.imdbId) || blob.includes(canonicalId)
    }).slice(-20)

    // RD library sample — when RD is configured, list the top 20 most
    // recent torrents to debug "no_torrent" matcher failures. Without
    // this, when our matcher says "RD library yok" the user can't see
    // whether the addon CAN'T see the torrent or whether it's actually
    // missing. Privacy: user's own diag URL only (HMAC-token gated).
    let rdLibrarySample = null
    let matcherTrace = null
    if (cfg.realDebrid?.enabled && cfg.realDebrid?.token) {
      try {
        const realdebrid = require('./debrid/realdebrid')
        const matcher = require('./debrid/torrent-matcher')

        // Verify RD account first — distinguishes "library empty" from
        // "token wrong/expired" which look identical otherwise. testToken
        // hits /user endpoint and returns username + premium status.
        const accountCheck = await realdebrid.testToken(cfg.realDebrid.token)
          .catch(err => ({ ok: false, message: err.message }))

        // Paginated full listing — matches what the matcher actually
        // uses. Without this, diag would show only first 50 even when
        // user has more, leading to incorrect "no torrent found" diagnosis.
        const torrents = await realdebrid.listAllTorrents(cfg.realDebrid.token)
        rdLibrarySample = {
          account: accountCheck.ok
            ? {
                username: accountCheck.username,
                // email omitted — diag URLs end up in screenshots/support
                // forums; username alone is enough to confirm token works.
                premiumDaysLeft: accountCheck.premium_days_left,
                message: accountCheck.message,
              }
            : { error: accountCheck.message, hint: 'Token may be wrong/expired. Configure → Test RD' },
          totalCount: Array.isArray(torrents) ? torrents.length : 0,
          // Filter sample to torrents whose filename mentions the show
          // (so user can see whether the show appears anywhere in their
          // library, not just the first 20 random recent torrents).
          sample: (Array.isArray(torrents) ? torrents : [])
            .filter(t => {
              const fn = (t.filename || '').toLowerCase()
              const name = (cinemetaMeta?.name || '').toLowerCase().slice(0, 8)
              return name && fn.includes(name)
            })
            .slice(0, 10)
            .map(t => ({
              filename: (t.filename || '').slice(0, 100),
              size: t.bytes,
              status: t.status,
              hash: (t.hash || '').slice(0, 12) + '…',
              added: t.added,
            })),
        }
        // Also include 5 most recent torrents (any title) for context
        rdLibrarySample.recentSample = (Array.isArray(torrents) ? torrents : [])
          .slice(0, 5)
          .map(t => ({
            filename: (t.filename || '').slice(0, 100),
            size: t.bytes, status: t.status,
          }))
        // Replay the matcher logic against this user's request to expose
        // whether Phase 1 / Phase 2 fires + why it fails
        try {
          const result = await matcher.findTorrentForImdb(cfg.realDebrid.token, {
            imdbId: parsed.imdbId,
            season: parsed.season,
            episode: parsed.episode,
            kind: parsed.kind,
          })
          if (result?.torrent) {
            matcherTrace = {
              matched: true,
              filename: (result.torrent.filename || '').slice(0, 100),
              score: result.score,
              matchedFileIdx: result.matchedFileIdx,
              candidatesChecked: result.candidatesChecked,
              batchesScanned: result.batchesScanned,
              title: result.title,
            }
          } else {
            matcherTrace = {
              matched: false,
              error: result?.error,
              candidatesChecked: result?.candidatesChecked,
              batchesScanned: result?.batchesScanned,
              title: result?.title,
            }
          }
        } catch (matchErr) {
          matcherTrace = { matched: false, exception: matchErr.message }
        }
      } catch (rdErr) {
        rdLibrarySample = { error: rdErr.message }
      }
    }

    // Actual addon response (triggers fetch + may start translation)
    let subtitlesResponse = null
    let handlerErr = null
    try {
      const addon = getAddonForConfig(cfg)
      if (!addon.ready) {
        handlerErr = { ready: false, errors: addon.errors }
      } else {
        const baseUrl = publicBaseFromReq(req)
        subtitlesResponse = await addon.handler({
          type: parsed.kind, id: rawId, extra: {}, baseUrl,
        })
      }
    } catch (err) { handlerErr = { error: err.message } }

    // Surface the Cinemeta-derived alt ids the addon uses internally (tmdb,
    // tvdb, canonical-imdb cross-check). Calling detectContentOrigin
    // directly hits the same 7-day cache the addon's fallback chain uses
    // — basically free.
    let originInfo = null
    try {
      const addonExports = require('./addon')
      // detectContentOrigin is internal; we expose it via a tiny helper
      // exported below. Skip silently if not exposed yet.
      if (typeof addonExports._diag?.detectContentOrigin === 'function') {
        originInfo = await addonExports._diag.detectContentOrigin(parsed)
      }
    } catch (_) {}

    res.json({
      ok: true,
      probeMs: Date.now() - t0,
      input: { type: rawType, rawId, parsed, canonicalId, targetLang, sourceLang, cacheTag },
      cinemeta: cinemetaMeta,
      origin: originInfo,
      streamProbe,
      cacheState: {
        catalog: catalogExists ? { exists: true, meta: catalogMeta } : { exists: false },
        embed: embedExists ? { exists: true, meta: embedMeta, isSkipMarker: !!embedMeta?.skipped } : { exists: false },
      },
      addonHandler: handlerErr || {
        subtitleCount: subtitlesResponse?.subtitles?.length || 0,
        subtitles: (subtitlesResponse?.subtitles || []).map(s => ({
          id: s.id, lang: s.lang, name: s.name, url: s.url,
        })),
      },
      // Audit 2026-07-02 (finding E8): error-log entries carry `source` +
      // `severity` (see error-log.js's record()) — this was mapping
      // `category`/`level`, fields that don't exist on the entry shape, so
      // both came back `undefined` and were dropped by JSON.stringify. A
      // user pasting this probe URL to self-diagnose "bölüm boş geldi" saw
      // only bare messages with no subsystem/severity context — exactly
      // the info this endpoint exists to surface.
      recentErrors: recentEntries.map(e => ({
        ts: e.ts, source: e.source, severity: e.severity,
        message: String(e.message || '').slice(0, 200),
      })),
      rdLibrary: rdLibrarySample,
      matcherTrace,
    })
  })().catch(err => {
    try { res.status(500).json({ ok: false, error: `unhandled: ${err.message}` }) }
    catch (_) {}
  })
}
app.get('/:cfg/diag/probe/:type/:id', rateLimitTestProvider, diagProbeHandler)
app.get('/:cfg/diag/probe/:type/:id.json', rateLimitTestProvider, diagProbeHandler)

// LEAN embed-extraction harness — for cheap stress-testing the FAST ffmpeg path
// across many titles WITHOUT translation/caching cost. Flow: stream probe → pick a
// playable URL → resolveFinalUrl (follow the aiostreams→RD redirect) → ffmpeg
// Range-extract ONLY the subtitle bytes. Reports cues + timing so we can see, per
// title, whether the fast path fires and how fast (a few seconds = index-seek
// worked; never the multi-GB download). Stages let us tell apart the failure
// classes: no streams (coverage), no playable URL (not RD-resolved), ffmpeg-failed.
function diagEmbedHandler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  ;(async () => {
    const t0 = Date.now()
    let cfg
    try { cfg = await resolveConfigFromPath(req.params.cfg) }
    catch (err) { return res.status(400).json({ ok: false, error: `config: ${err.message}` }) }
    const rawId = decodeURIComponent(req.params.id || '').replace(/\.json$/, '')
    const parsed = require('./addon').parseStremioId(rawId)
    if (!parsed) return res.status(400).json({ ok: false, error: `unparseable: ${rawId}` })
    const sourceLang = cfg.sourceLang || 'en'
    let stream = null, streamErr = null
    try {
      const dispatcher = require('./stream-source').buildDispatcher(cfg)
      const sp = await dispatcher.probeStreams({ type: parsed.kind, imdbId: parsed.imdbId, season: parsed.season, episode: parsed.episode })
      stream = sp.streams?.[0] || null
      if (!stream) streamErr = `no_streams: ${(sp.tried || []).map(t => `${t.source}=${t.reason || (t.validCount + 'ok')}`).join(',')}`
    } catch (e) { streamErr = e.message }
    if (!stream) return res.json({ ok: false, id: rawId, stage: 'stream', reason: streamErr, ms: Date.now() - t0 })
    const playUrl = stream.directUrl || stream.url || null
    if (!playUrl) return res.json({ ok: false, id: rawId, stage: 'url', reason: 'no_playable_url', streamKeys: Object.keys(stream), filename: (stream.filename || '').slice(0, 80), ms: Date.now() - t0 })
    const trackEnum = require('./mkv/track-enum')
    let fetchUrl = playUrl
    try { const rr = await trackEnum.resolveFinalUrl(playUrl); if (rr && /^https?:/.test(rr)) fetchUrl = rr } catch (_) {}
    const finalHost = (() => { try { return new URL(fetchUrl).host } catch { return null } })()
    const tFf = Date.now()
    let ffRes = null, ffErr = null
    try { ffRes = await require('./mkv/subtitle-extract-ffmpeg').extractSubtitleViaFfmpeg(fetchUrl, { lang: sourceLang, timeoutMs: 35000 }) }
    catch (e) { ffErr = e.message }
    const ok = !!(ffRes && ffRes.srtText)
    return res.json({
      ok, id: rawId,
      filename: (stream.filename || '').slice(0, 80), quality: stream.quality, finalHost,
      ffmpeg: ok
        ? { via: 'ffmpeg', cues: (ffRes.srtText.match(/-->/g) || []).length, lang: ffRes.lang, codec: ffRes.codec, srtKB: Math.round(ffRes.srtText.length / 1024) }
        : { ok: false, error: ffErr },
      ffMs: Date.now() - tFf,
      totalMs: Date.now() - t0,
    })
  })().catch(err => { try { res.status(500).json({ ok: false, error: err.message }) } catch (_) {} })
}
app.get('/:cfg/diag/embed/:type/:id', rateLimitTestProvider, diagEmbedHandler)
app.get('/:cfg/diag/embed/:type/:id.json', rateLimitTestProvider, diagEmbedHandler)

// RD SERVER-SIDE TRANSCODE PROBE — the make-or-break test for ASR feasibility.
// Q: can Real-Debrid give us a small AUDIO-ONLY stream server-side (HLS audio
// rendition) so we transcribe WITHOUT downloading the multi-GB movie? Flow: pick
// a downloaded torrent → unrestrict a link → /streaming/transcode/{id} +
// /streaming/mediaInfos/{id} → inspect the HLS master for EXT-X-MEDIA TYPE=AUDIO
// (separate audio segments). Dumps raw shapes so we learn the real API empirically.
// ?q=<filename substring> to target a specific title; else the largest downloaded.
function diagRdTranscodeHandler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  ;(async () => {
    const t0 = Date.now()
    let cfg
    try { cfg = await resolveConfigFromPath(req.params.cfg) }
    catch (e) { return res.status(400).json({ ok: false, error: 'config: ' + e.message }) }
    const token = cfg.realDebrid && cfg.realDebrid.token
    if (!token) return res.json({ ok: false, error: 'no_rd_token' })
    const rd = require('./debrid/realdebrid')
    const out = { ok: false, step: 'start' }
    try {
      const q = (req.query.q || '').toString().toLowerCase()
      out.step = 'list'
      const torrents = await rd.listAllTorrents(token)
      const dl = torrents.filter(t => t.status === 'downloaded' && Array.isArray(t.links) && t.links.length > 0)
      const pick = (q ? dl.find(t => (t.filename || '').toLowerCase().includes(q)) : null)
        || dl.slice().sort((a, b) => (b.bytes || 0) - (a.bytes || 0))[0]
      if (!pick) return res.json({ ok: false, error: 'no_downloaded_torrent', total: torrents.length, ms: Date.now() - t0 })
      out.torrent = { filename: (pick.filename || '').slice(0, 90), gb: +(((pick.bytes || 0) / 1e9)).toFixed(2), links: pick.links.length }
      out.step = 'info'
      const info = await rd.getTorrentInfo(token, pick.id)
      const link = (info.links || [])[0]
      if (!link) { out.error = 'no_links'; out.ms = Date.now() - t0; return res.json(out) }
      out.step = 'unrestrict'
      const un = await rd.unrestrictLink(token, link)
      out.unrestrict = { keys: Object.keys(un || {}), id: un && un.id, filename: (un && un.filename || '').slice(0, 80), filesize: un && un.filesize, streamable: un && un.streamable, mimeType: un && un.mimeType }
      // ?extract=1 → PROVE the real embed fast-path end-to-end: ffmpeg Range-extracts
      // the embedded subtitle straight from the RD-direct URL (un.download), exactly
      // like runEmbedExtraction does. cues>0 = extraction works; no_text_sub = image
      // (PGS) subs only. This is the definitive "altyazı çıkarma çalışıyor mu" test.
      if (req.query.extract && un && un.download) {
        out.step = 'extract'
        try {
          const ff = require('./mkv/subtitle-extract-ffmpeg')
          const tEx = Date.now()
          const ffRes = await ff.extractSubtitleViaFfmpeg(un.download, { lang: cfg.sourceLang || 'en', timeoutMs: 35000 })
          out.subtitleExtract = (ffRes && ffRes.srtText)
            ? { ok: true, via: 'ffmpeg', cues: (ffRes.srtText.match(/-->/g) || []).length, lang: ffRes.lang, codec: ffRes.codec, sample: ffRes.srtText.replace(/\r/g, '').split('\n').filter(Boolean).slice(2, 5).join(' | ').slice(0, 160), ms: Date.now() - tEx }
            : { ok: false, reason: 'no_text_sub_or_ffmpeg_fail (image/PGS subs, or no text track)', ms: Date.now() - tEx }
        } catch (e) { out.subtitleExtractErr = e.message }
      }
      const id = un && un.id
      if (id == null) { out.error = 'unrestrict_no_id'; out.ms = Date.now() - t0; return res.json(out) }
      out.step = 'transcode'
      try { out.transcode = await rd._rdRequest(token, `/streaming/transcode/${encodeURIComponent(id)}`) }
      catch (e) { out.transcodeErr = e.message }
      out.step = 'mediaInfos'
      try { const mi = await rd._rdRequest(token, `/streaming/mediaInfos/${encodeURIComponent(id)}`); out.mediaInfos = { keys: Object.keys(mi || {}), audio: mi && (mi.details ? mi.details.audio : mi.audio) } }
      catch (e) { out.mediaInfosErr = e.message }
      // Find an HLS master url in the transcode response (shape unknown → handle a few)
      let masterUrl = null
      const tc = out.transcode
      if (tc) {
        const a = tc.apple
        if (typeof a === 'string') masterUrl = a
        else if (Array.isArray(a) && a[0]) masterUrl = (a[0] && a[0].url) || a[0]
        else if (a && typeof a === 'object') masterUrl = Object.values(a)[0]
      }
      out.masterUrl = masterUrl ? String(masterUrl).slice(0, 140) : null
      if (masterUrl) {
        out.step = 'hls'
        const m3u = await fetch(String(masterUrl)).then(r => r.text()).catch(() => null)
        if (m3u) {
          out.hlsHasAudioRendition = /EXT-X-MEDIA:TYPE=AUDIO/i.test(m3u)
          out.hlsLines = m3u.split('\n').filter(l => /EXT-X-MEDIA|EXT-X-STREAM-INF/i.test(l)).slice(0, 12)
        }
      }
      out.ok = true
    } catch (e) { out.error = `${out.step}: ${e.message}` }
    out.ms = Date.now() - t0
    res.json(out)
  })().catch(e => { try { res.status(500).json({ ok: false, error: e.message }) } catch (_) {} })
}
app.get('/:cfg/diag/rd-transcode', rateLimitTestProvider, diagRdTranscodeHandler)
app.get('/:cfg/diag/rd-transcode.json', rateLimitTestProvider, diagRdTranscodeHandler)

// Raw RD API debug — when our addon reports totalCount=0 but user
// clearly has torrents in their RD web UI, this endpoint surfaces the
// RAW response from Real-Debrid's /torrents endpoint so we can see:
//   - HTTP status returned (200, 204, 401, etc.)
//   - Response headers (X-Total-Count if RD sends one)
//   - Response body preview (first 1KB)
//   - Parsed JSON shape
//
// HMAC-gated like /diag/probe — only the URL's own user can see their
// own RD response. Token never logged or echoed back.
async function diagRdRawHandler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  let cfg
  try {
    cfg = await resolveConfigFromPath(req.params.cfg)
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message })
  }
  if (!cfg.realDebrid?.enabled || !cfg.realDebrid?.token) {
    return res.json({ ok: false, error: 'No RD token configured' })
  }
  const token = cfg.realDebrid.token
  const realdebrid = require('./debrid/realdebrid')
  const fetch = require('node-fetch')

  const result = {}

  // 1) Account check via our existing testToken
  try {
    result.accountCheck = await realdebrid.testToken(token)
  } catch (e) {
    result.accountCheck = { error: e.message }
  }

  // 2) Raw /torrents fetch with full debug
  const url = 'https://api.real-debrid.com/rest/1.0/torrents?offset=0&limit=10'
  try {
    const t0 = Date.now()
    const rawRes = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json',
        'User-Agent': 'SmartSubsTR/1.x (rd-debug)',
      },
      timeout: 15000,
    })
    const dt = Date.now() - t0
    const text = await rawRes.text()
    result.torrentsRaw = {
      url,
      latencyMs: dt,
      status: rawRes.status,
      statusText: rawRes.statusText,
      headers: Object.fromEntries(rawRes.headers.entries()),
      bodyLength: text.length,
      bodyPreview: text.slice(0, 1000),
    }
    try {
      const parsed = JSON.parse(text)
      result.torrentsRaw.parsedType = Array.isArray(parsed) ? 'array' : typeof parsed
      result.torrentsRaw.parsedLength = Array.isArray(parsed) ? parsed.length : null
      if (Array.isArray(parsed) && parsed.length > 0) {
        result.torrentsRaw.firstItem = {
          id: parsed[0].id,
          filename: (parsed[0].filename || '').slice(0, 80),
          status: parsed[0].status,
          bytes: parsed[0].bytes,
        }
      }
    } catch (parseErr) {
      result.torrentsRaw.parseError = parseErr.message
    }
  } catch (e) {
    result.torrentsRaw = { fetchError: e.message }
  }

  // 3) Try /downloads + multiple endpoint/param combinations to figure
  // out which auth pathway works for this token. User reports having
  // 4 pages of torrents in RD's own web UI (real-debrid.com/torrents)
  // but our /torrents API call returns 204. Token works for /user.
  // Try every reasonable variant to triangulate what RD wants.
  const variants = [
    { label: 'torrents-default', url: 'https://api.real-debrid.com/rest/1.0/torrents' },
    { label: 'torrents-page1',   url: 'https://api.real-debrid.com/rest/1.0/torrents?page=1&limit=10' },
    { label: 'torrents-filter-active', url: 'https://api.real-debrid.com/rest/1.0/torrents?filter=active&limit=10' },
    { label: 'downloads-default', url: 'https://api.real-debrid.com/rest/1.0/downloads' },
    { label: 'downloads-page1',   url: 'https://api.real-debrid.com/rest/1.0/downloads?page=1&limit=10' },
    { label: 'traffic',           url: 'https://api.real-debrid.com/rest/1.0/traffic' },
    { label: 'traffic-details',   url: 'https://api.real-debrid.com/rest/1.0/traffic/details' },
    { label: 'time',              url: 'https://api.real-debrid.com/rest/1.0/time' },
    { label: 'hosts',             url: 'https://api.real-debrid.com/rest/1.0/hosts' },
  ]
  result.endpointMatrix = {}
  for (const v of variants) {
    try {
      const r = await fetch(v.url, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
          'User-Agent': 'SmartSubsTR/1.x (rd-debug)',
        },
        timeout: 10000,
      })
      const txt = await r.text()
      const cell = {
        status: r.status,
        bodyLength: txt.length,
        bodyPreview: txt.slice(0, 200),
      }
      try {
        const parsed = JSON.parse(txt)
        cell.parsedType = Array.isArray(parsed) ? 'array' : typeof parsed
        cell.parsedLength = Array.isArray(parsed) ? parsed.length : null
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          cell.objectKeys = Object.keys(parsed).slice(0, 10)
        }
      } catch (_) { cell.parseError = true }
      result.endpointMatrix[v.label] = cell
    } catch (e) {
      result.endpointMatrix[v.label] = { fetchError: e.message }
    }
  }

  res.json({ ok: true, result })
}
app.get('/:cfg/diag/rd-raw', rateLimitTestProvider, diagRdRawHandler)
app.get('/:cfg/diag/rd-raw.json', rateLimitTestProvider, diagRdRawHandler)

function serveConfigure(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  res.sendFile(path.join(__dirname, '..', 'public', 'configure.html'))
}

// Addon icon — referenced from manifest.logo so Stremio shows it next to
// "Submarine · TR" in the addon list (otherwise it falls back to the
// generic "S" letterform tile). We serve PNG as the canonical format
// because Stremio iOS rejects SVG with an opaque "Trakt request failed:
// data isn't in the correct format" NSError. PNG is universally safe
// across iOS / Android / Desktop / Web. The SVG stays available for
// debugging / preview but the manifest never points at it.
//
// 1-day cache is fine — the file rarely changes; bumping the icon
// requires a redeploy anyway.
app.get('/logo.png', (req, res) => {
  res.setHeader('Content-Type', 'image/png')
  res.setHeader('Cache-Control', 'public, max-age=86400')
  res.sendFile(path.join(__dirname, '..', 'public', 'logo.png'))
})
app.get('/logo.svg', (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8')
  res.setHeader('Cache-Control', 'public, max-age=86400')
  res.sendFile(path.join(__dirname, '..', 'public', 'logo.svg'))
})

// Subtitle Lab — a self-contained visual playground for the subtitle picker +
// rendering behavior (simulated Omni/KSPlayer + Stremio picker). Lets us (and
// the user) load each scenario, tweak label/lang/SRT, watch cues render on a
// simulated clock, and see the in-place long-poll swap. No creds, no network.
// Open at /lab or /subtitle-lab.html (also screenshotted headlessly in tests).
app.get(['/lab', '/subtitle-lab.html'], (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.sendFile(path.join(__dirname, '..', 'public', 'subtitle-lab.html'))
})

// Placeholder/status SRTs — generated on-the-fly so the addon can drop a
// "we're working on it" entry into the Stremio subtitle picker instead
// of returning an empty subtitles[] (which Stremio renders as nothing
// → user can't tell if our addon is running, failed, or still trying).
//
// User feedback: "şuan bi proses var mı yok mu anlamıyorum, başarısız mı
// oldu, atıyorum 'sunucularda srt aranıyor' veya 'mkv konteynerdan srt
// çıkarılıyor biraz sürebilir' gibi"
//
// Each placeholder is a 2-3 cue SRT explaining the state + what user
// can do. URLs include a timestamp param so Stremio doesn't aggressively
// cache the wrong placeholder across refreshes.
const PLACEHOLDER_CUES = {
  translating: [
    { time: 0,  dur: 10, text: '⏳ Submarine: altyazı çevriliyor (~1-2 dk)' },
    { time: 10, dur: 10, text: '🔄 HAZIR OLUNCA: altyazıyı menüden kapat-aç' },
    { time: 20, dur: 10, text: '(bir kez tekrar seç → gerçek altyazı gelir)' },
  ],
  extracting: [
    { time: 0,  dur: 10, text: '⏳ Submarine: MKV dosyandan altyazı çıkarılıyor (~2-5 dk)' },
    { time: 10, dur: 10, text: '🔄 HAZIR OLUNCA: altyazıyı menüden kapat-aç' },
    { time: 20, dur: 10, text: '("MKV" grubunu tekrar seç)' },
  ],
  no_source: [
    { time: 0,  dur: 8, text: '❌ Bu bölüm için altyazı kaynağı bulunamadı' },
    { time: 8,  dur: 8, text: 'Panelde: AIOStreams URL ekle (RD için)' },
    { time: 16, dur: 8, text: 'Subtitle providers en az birini etkinleştir' },
  ],
  no_streams: [
    { time: 0,  dur: 8, text: '❌ Stream kaynağı bulunamadı veya rate-limit yedi' },
    { time: 8,  dur: 8, text: 'AIO/MF public instance throttle olabilir, biraz bekleyip dene' },
    { time: 16, dur: 8, text: 'RD\'de bu video yoksa: önce Omni\'de Play tuşuna bas (RD library\'e eklenir)' },
  ],
  no_translation: [
    { time: 0,  dur: 8, text: '⚠️ Çeviri sağlayıcısı aktif değil' },
    { time: 8,  dur: 8, text: 'Panelde Gemini/OpenAI/Claude key gir' },
    { time: 16, dur: 8, text: 'Provider toggle\'ını da aktif et + Save' },
  ],
  partial_translation: [
    { time: 0,  dur: 8, text: '⚠️ Çevirinin yarısı başarısız oldu (rate limit)' },
    { time: 8,  dur: 8, text: 'Panelde 3-4 Gemini key ekle (farklı Google hesapları)' },
    { time: 16, dur: 8, text: 'Tekrar dene — çeviri otomatik yenilenir' },
  ],
  token_expired: [
    { time: 0,  dur: 8, text: '🔒 Configure URL token süresi doldu' },
    { time: 8,  dur: 8, text: 'Configure sayfasını aç → Save → tekrar install' },
  ],
  // New visible-skip placeholders for MKV embed extraction.
  // These fire when extraction declined for a known/permanent reason —
  // instead of pretending to be still working (extracting...), we say
  // explicitly why we couldn't deliver an embed sub.
  mkv_too_large: [
    { time: 0,  dur: 8, text: '⏭️ MKV boyut limitini aştı — embed extraction atlandı' },
    { time: 8,  dur: 8, text: 'Panelde "Embed Max GB" değerini yükseltebilirsin (0.5–50)' },
    { time: 16, dur: 8, text: 'Catalog\'dan AI-çevirili altyazı yine de gelmiş olmalı ↑' },
  ],
  mkv_no_text_subs: [
    { time: 0,  dur: 8, text: '⏭️ MKV\'de sadece görsel altyazı (PGS/VobSub) var' },
    { time: 8,  dur: 8, text: 'OCR henüz desteklenmiyor — embed extraction atlandı' },
    { time: 16, dur: 8, text: 'Catalog\'dan AI-çevirili altyazı yine de gelmiş olmalı ↑' },
  ],
  mkv_no_torrent: [
    { time: 0,  dur: 8, text: '⏭️ RD library\'de bu içerik için torrent yok' },
    { time: 8,  dur: 8, text: 'Önce Omni\'de Play tuşuna bas (RD\'ye otomatik eklenir)' },
    { time: 16, dur: 8, text: 'Sonra altyazı menüsünü tekrar aç' },
  ],
}
function formatTimecode(seconds) {
  const ms = Math.floor(seconds * 1000)
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const milli = ms % 1000
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(milli).padStart(3, '0')}`
}
function buildPlaceholderSrt(kind) {
  const cues = PLACEHOLDER_CUES[kind] || PLACEHOLDER_CUES.no_source
  // Repeat the status sequence ACROSS THE WHOLE TIMELINE so the user sees the
  // current state no matter where they are in the video. Previously the cues
  // only existed at 0-24s, so anyone watching/paused past 0:24 saw a BLANK
  // subtitle area and assumed nothing was happening ("ne dönüyor anlamıyorum").
  // Now the status loops back-to-back for up to 3h → always on screen until the
  // real subtitle replaces this placeholder.
  const SPAN = 3 * 60 * 60   // seconds; covers any episode/movie
  const loopLen = cues.reduce((mx, c) => Math.max(mx, c.time + c.dur), 0) || 24
  const out = []
  let n = 0
  for (let base = 0; base < SPAN; base += loopLen) {
    for (const c of cues) {
      const start = base + c.time
      if (start >= SPAN) break
      out.push(`${++n}\n${formatTimecode(start)} --> ${formatTimecode(start + c.dur)}\n${c.text}\n`)
    }
  }
  return out.join('\n')
}

// Two URL shapes supported so strict clients see a path that ends in
// a literal ".srt" (no query param). Both shapes serve the same content:
//   GET /placeholder/{kind}.srt           — original (Stremio Desktop OK)
//   GET /placeholder/{kind}/{cachebust}.srt — strict clients (Omni etc.)
function servePlaceholderSrt(req, res) {
  const kind = String(req.params.kind || '').toLowerCase()
  const srt = buildPlaceholderSrt(kind)
  res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')  // status may change between requests
  // Force UTF-8 BOM so Stremio iOS / Omni renders Turkish chars + emoji correctly
  res.send('﻿' + srt)
}
app.get('/placeholder/:kind.srt', servePlaceholderSrt)
app.get('/placeholder/:kind/:cachebust.srt', servePlaceholderSrt)

// Expose the placeholder kinds list to the addon module so it can call
// buildPlaceholderEntry with a valid kind without duplicating constants.
app.locals.placeholderKinds = Object.keys(PLACEHOLDER_CUES)

// Build / version info. Populated once at boot — for Render free tier the
// container restarts on each deploy, so SERVER_START is a reasonable proxy
// for "when was this deployed". RENDER_GIT_COMMIT is auto-set by Render;
// self-hosted users can pass GIT_SHA at docker build time.
//
// recentChanges is read once at boot from `.git/logs/HEAD` if available
// (Render's git clone keeps the reflog), so the configure UI can show
// the last few commit subjects in a "What's New" banner.
function loadRecentChanges() {
  try {
    const fs = require('fs')
    const cp = require('child_process')
    const out = cp.execFileSync('git',
      ['log', '--pretty=format:%h|%s', '-n', '5'],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    )
    return out.trim().split('\n').map(line => {
      const [short, ...rest] = line.split('|')
      return { short, subject: rest.join('|').trim() }
    }).filter(c => c.subject)
  } catch (_) { return [] }
}
const BUILD_INFO = Object.freeze({
  version: VERSION,
  commit: (process.env.RENDER_GIT_COMMIT || process.env.GIT_SHA || 'dev').slice(0, 7),
  commitFull: process.env.RENDER_GIT_COMMIT || process.env.GIT_SHA || 'dev',
  bootTime: new Date().toISOString(),
  repo: 'https://github.com/AbdullahPesteli/smart-subs-tr',
  recentChanges: loadRecentChanges(),
})
// Let error-log enrich auto-filed GitHub issues with the running build
// SHA + boot time, so the issue title/body shows exactly which version
// produced the error (helpful when chasing regressions across deploys).
errorLog.setBuildInfoProvider(() => BUILD_INFO)

// Lightweight build-info endpoint. Configure UI fetches this on load to
// display the live commit + boot time in the footer, so users can tell at
// a glance whether their cached configure HTML matches the running server.
app.get('/api/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(BUILD_INFO)
})

// Health/liveness endpoint — cheap, no-auth, no-config probe used by
// external keepalive cron (GitHub Actions every 10min) to prevent Render
// free-tier spindown. Render sleeps after 15min idle and cold-starts
// take 30-60s; Stremio/Omni subtitle requests time out at 30s, so a
// cold-start request returns nothing AND Omni caches the empty response
// for 24h. Net effect: user opens episode after a long idle period, no
// subtitles appear, even hours later. 10-min ping cadence keeps the
// container warm 24/7 without paying the $7/month always-on tier.
//
// Response MUST be cheap: no DB hits, no cache enumeration, no
// disk reads. Just status + uptime + commit so the cron can detect
// regressions. Returns 200 OK + JSON in <10ms typical.
app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  const bootMs = Date.parse(BUILD_INFO.bootTime)
  const uptimeSec = isFinite(bootMs) ? Math.floor((Date.now() - bootMs) / 1000) : 0
  const mem = process.memoryUsage()
  // Surface master.key source — env-backed = stable across deploys;
  // file/generated = ephemeral, every restart invalidates user tokens.
  // This is the single most useful signal for diagnosing "token_expired"
  // loops on the hosted instance.
  let masterKey = null
  try { masterKey = secretStore.getMasterKeyDiag() } catch (_) {}
  res.json({
    ok: true,
    status: 'alive',
    uptimeSec,
    version: BUILD_INFO.version,
    commit: BUILD_INFO.commit,
    bootTime: BUILD_INFO.bootTime,
    memMB: Math.round(mem.rss / 1024 / 1024),
    nodeVersion: process.version,
    masterKey,
  })
})

// Outcome metrics — the REAL embed/AI success rate. Counters are persisted to
// Upstash (HINCRBY) so they accumulate across Render restarts/spin-downs. The
// embed denominator is extraction ATTEMPTS (the coverage path tries several
// encodes per open), so embed_success_rate is per-attempt, not per-episode.
// Read-only, no-auth, no-store — safe to hit from anywhere / a cron.
app.get('/api/metrics', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  let m = {}
  try { m = await errorLog.getMetrics() } catch (_) {}
  const n = (k) => Number(m[k] || 0)
  const embedOk = n('embed_ok'), embedFail = n('embed_fail')
  const embedTotal = embedOk + embedFail
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null)
  // Audit 2026-07-02 (finding E3): requests_total had NO denominator for
  // "what fraction of opens actually got a real subtitle" — the exact
  // question needed to diagnose a "boş picker" report. delivered/
  // placeholder_only/empty come from subtitleHandler's outcome bump; the
  // latency buckets come from bumpLatencyMetric (same handler, every exit
  // path) — see server.js subtitleHandler.
  const reqTotal = n('subs_req_total')
  res.json({
    ok: true,
    counters: m,
    derived: {
      embed_attempts: embedTotal,
      embed_success_rate_pct: pct(embedOk, embedTotal),
      ai_deliveries: n('ai_ok'),
      ai_bad_quality_rejected: n('ai_bad_quality'),
      alass_drift_corrections: n('alass_aligned'),
      subs_requests_total: reqTotal,
      subs_delivered_pct: pct(n('subs_req_delivered'), reqTotal),
      subs_placeholder_only_pct: pct(n('subs_req_placeholder_only'), reqTotal),
      subs_empty_pct: pct(n('subs_req_empty'), reqTotal),
      subs_latency_gt15s_pct: pct(n('subs_latency_gt15s'), reqTotal),
      // Audit 2026-07-02 (finding E6): distinguishes "AnimeTosho genuinely
      // has no subs for this release" from "AnimeTosho/Render's shared IP
      // is being rate-limited/blocked right now" — previously both looked
      // identical (a silent null).
      animetosho_http_fail_rate_pct: pct(n('animetosho_http_fail'), n('animetosho_btih_attempt')),
    },
    note: 'embed_* = per-ATTEMPT (several encodes tried per open); ai_ok = AI translations cached; alass_aligned = drift-corrections applied. subs_req_* / subs_latency_* = per-REQUEST outcome+timing (added 2026-07-02, audit E1/E3). Counters started at this deploy.',
  })
})

// === Heavy-file MKV worker → ingest the RAW extracted subtitle ===
// The GitHub Actions worker (.github/workflows/mkv-extract.yml) does the off-box
// extraction the free-tier box can't (100+ stream fansub MKVs — proven: ffmpeg
// seek-probe times out on Spy×Family's 105 streams). It POSTs the raw track here;
// we stash it keyed by infohash (hash-cache, 'rawworker' tag) so the next normal
// embed request translates + caches it (translation needs the user's cfg, which
// only the request flow carries). Auth: a shared secret (also a GH Actions
// secret). Own 8mb parser — a heavy .ass dialogue track can exceed the 256kb cap.
app.post('/api/embed/ingest', express.json({ limit: '8mb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const secret = process.env.EMBED_WORKER_SECRET
  if (!secret) return res.status(503).json({ ok: false, error: 'ingest not configured (EMBED_WORKER_SECRET unset)' })
  if (!constantTimeEqual(req.get('x-worker-secret'), secret)) return res.status(403).json({ ok: false, error: 'forbidden' })
  const { canonicalId, infohash, fileIdx, lang, srt, codec } = req.body || {}
  if (!infohash || typeof infohash !== 'string') return res.status(400).json({ ok: false, error: 'infohash required' })
  if (!srt || typeof srt !== 'string' || !/-->|Dialogue:/.test(srt)) return res.status(400).json({ ok: false, error: 'valid srt/ass body required' })
  try {
    const cache = require('./cache')
    const idx = Number.isFinite(Number(fileIdx)) ? Number(fileIdx) : null
    // CRITICAL: check the write result. writeToHashCache returns null on an
    // Upstash failure — most importantly when the body exceeds the free-tier
    // REST 1MB cap, which is EXACTLY the heavy typeset/karaoke ASS tracks the
    // worker exists for. The old code ignored this, replied stored:true, bumped
    // the success metric AND dequeued the job — silently losing the sub with no
    // retry. Now: on failure, 507 + DO NOT dequeue, so the job survives for a
    // later (smaller/SRT) retry, and the failure is visible.
    const stored = await cache.writeToHashCache(infohash, idx, String(lang || 'eng'), srt, 'rawworker',
      { via: 'gh-worker', codec: codec || null, canonicalId: canonicalId || null, bytes: srt.length })
    if (!stored) {
      try { errorLog.bump('embed_worker_ingest_too_large') } catch (_) {}
      errorLog.recordError('embed-worker', new Error(`ingest store failed (likely >1MB Upstash cap) for ${canonicalId || infohash.slice(0, 8)} — ${(srt.length / 1024).toFixed(0)}KB ${codec || '?'}`), { canonicalId, infohash, bytes: srt.length })
      // Job stays in the queue (no HDEL) → a future run can retry as SRT/smaller.
      return res.status(507).json({ ok: false, error: 'store failed (body too large for cache backend) — job kept for retry', bytes: srt.length })
    }
    // Dequeue this job. Audit 2026-07-02 (finding C7): the queue HSET field
    // is now `infohash:fileIdx` (addon.js maybeDispatchWorker), not bare
    // infohash — a season-pack batch enqueues independent jobs per episode
    // under the same infohash, and the old bare-infohash HDEL here would
    // dequeue whichever episode's job happened to be un-drained, silently
    // leaving the OTHER sibling job's queue record intact (or, worse,
    // already overwritten by the time this ran). Must match the HSET key.
    try {
      const u = require('./store/upstash')
      if (u.isConfigured()) await u.command(['HDEL', 'embed:queue', `${String(infohash).toLowerCase()}:${idx ?? 0}`])
    } catch (_) {}
    try { errorLog.bump('embed_worker_ingest') } catch (_) {}
    errorLog.recordInfo('embed-worker',
      `Worker raw sub ingested for ${canonicalId || infohash.slice(0, 8)} (${(srt.length / 1024).toFixed(0)}KB, ${codec || '?'}) — next open translates + caches it`,
      { canonicalId, infohash, fileIdx: idx, bytes: srt.length })
    res.json({ ok: true, stored: true, bytes: srt.length })
  } catch (err) {
    errorLog.recordError('embed-worker', err, { canonicalId, infohash })
    res.status(500).json({ ok: false, error: err.message })
  }
})

// === Heavy-file worker → pending extraction QUEUE ===
// The scheduled GitHub Actions worker drains this: each item carries a fresh,
// Range-friendly RD CDN URL (NOT the RD token) the server resolved at enqueue
// time. No GitHub PAT needed — the worker pulls work instead of being pushed.
// Auth: the shared worker secret. Read-only (HGETALL); ingest does the HDEL.
app.get('/api/embed/queue', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const secret = process.env.EMBED_WORKER_SECRET
  if (!secret) return res.status(503).json({ ok: false, error: 'queue not configured (EMBED_WORKER_SECRET unset)' })
  if (!constantTimeEqual(req.get('x-worker-secret'), secret)) return res.status(403).json({ ok: false, error: 'forbidden' })
  try {
    const u = require('./store/upstash')
    if (!u.isConfigured()) return res.json({ ok: true, items: [] })
    const raw = await u.command(['HGETALL', 'embed:queue'])
    const items = []
    const push = (v) => { try { items.push(JSON.parse(v)) } catch (_) {} }
    if (Array.isArray(raw)) { for (let i = 1; i < raw.length; i += 2) push(raw[i]) }
    else if (raw && typeof raw === 'object') { for (const k of Object.keys(raw)) push(raw[k]) }
    res.json({ ok: true, count: items.length, items })
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message })
  }
})

// === Diag: live translation-quality test ===
// Run real lines through Gemini with the CURRENT system instruction (or an
// override) so we can SEE + compare quality (e.g. JP→TR devrik) before/after a
// prompt change — instead of guessing. Auth: worker secret. Uses the server's
// GEMINI_API_KEY. Never caches; purely for inspection.
app.post('/api/diag/translate', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const secret = process.env.EMBED_WORKER_SECRET
  if (!secret || !constantTimeEqual(req.get('x-worker-secret'), secret)) return res.status(403).json({ ok: false, error: 'forbidden' })
  // Accept an operator key in the body (endpoint is already worker-secret gated)
  // so the devrik fix can be verified WITHOUT setting GEMINI_API_KEY on Render —
  // the #1 blocker on self-verification. Falls back to the env key if present.
  const apiKey = (req.body && req.body.apiKey) || process.env.GEMINI_API_KEY
  if (!apiKey) return res.status(503).json({ ok: false, error: 'no Gemini key — pass {"apiKey":"AIza…"} in the body or set GEMINI_API_KEY on Render' })
  const { lines, sourceLang = 'ja', targetLang = 'tr', model = 'gemini-3.1-flash-lite', systemOverride } = req.body || {}
  if (!Array.isArray(lines) || lines.length === 0) return res.status(400).json({ ok: false, error: 'lines[] required' })
  try {
    const { buildSystemInstruction } = require('./translation/common')
    const system = (typeof systemOverride === 'string' && systemOverride)
      ? systemOverride
      : buildSystemInstruction({ sourceLang, targetLang, isAnime: sourceLang === 'ja' })
    const { GoogleGenerativeAI } = require('@google/generative-ai')
    const genAI = new GoogleGenerativeAI(apiKey)
    const m = genAI.getGenerativeModel({ model, systemInstruction: system, generationConfig: { temperature: 0.3, topP: 0.95, maxOutputTokens: 4096 } })
    const numbered = lines.map((l, i) => `[${i + 1}] ${l}`).join('\n')
    const prompt = `Translate the following subtitle lines. Return ONLY the translated lines with the same [N] indices, one per line.\n\n${numbered}`
    const t0 = Date.now()
    const result = await m.generateContent(prompt)
    res.json({ ok: true, model, sourceLang, targetLang, elapsedMs: Date.now() - t0, systemLen: system.length, output: result.response.text() })
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message })
  }
})

// === Diag: two-pass refine A/B (#72) ===
// Run a real SRT through the SECOND (polish) pass and compare to the draft, so
// the refine quality can be verified before trusting it live. Auth: worker
// secret. Body: { srt, apiKey?, model? }. Returns draft vs refined + devrik
// scores so "did it actually get more natural" is measurable, not vibes.
app.post('/api/diag/refine', express.json({ limit: '2mb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const secret = process.env.EMBED_WORKER_SECRET
  if (!secret || !constantTimeEqual(req.get('x-worker-secret'), secret)) return res.status(403).json({ ok: false, error: 'forbidden' })
  const apiKey = (req.body && req.body.apiKey) || process.env.GEMINI_API_KEY
  if (!apiKey) return res.status(503).json({ ok: false, error: 'no Gemini key — pass {"apiKey":"AIza…"} or set GEMINI_API_KEY' })
  // srt = TR draft; sourceSrt = ORIGINAL (JA/EN) — source-anchored refine (#72 v2).
  const { srt, sourceSrt, model = 'gemini-3.1-flash-lite' } = req.body || {}
  if (!srt || typeof srt !== 'string' || !/-->/.test(srt)) return res.status(400).json({ ok: false, error: 'srt (TR draft, with --> cues) required' })
  try {
    const { parseSrt, rebuildSrt, repairTimingQC, stripDisplayTags, repairTurkishMojibake } = require('./srt-parser')
    const { devrikScore } = require('./translation/common')
    const dispatcher = require('./translation')
    const tx = dispatcher.buildDispatcher({ geminiKeys: [apiKey], geminiModel: model, refineMode: true, sourceLang: 'tr', targetLang: 'tr' })
    if (!tx.ready || tx.enabled?.[0]?.id !== 'gemini') return res.status(500).json({ ok: false, error: 'refine dispatcher not gemini' })
    const draft = parseSrt(srt).map(b => ({ ...b, text: stripDisplayTags(b.text) }))
    const src = (sourceSrt && /-->/.test(sourceSrt)) ? parseSrt(sourceSrt).map(b => ({ ...b, text: stripDisplayTags(b.text) })) : null
    // Pair source+draft when aligned (the production format); else send KAYNAK:(yok).
    const blocks = draft.map((b, i) => ({
      ...b, text: `KAYNAK: ${src && src.length === draft.length ? String(src[i]?.text || '').replace(/\s*\n+\s*/g, ' ').trim() : '(yok)'} || TASLAK: ${b.text}`,
    }))
    const t0 = Date.now()
    const refined = await tx.translateBlocks(blocks)
    const refinedSrt = repairTurkishMojibake(rebuildSrt(repairTimingQC(refined.map(b => ({ ...b, text: stripDisplayTags(b.text) })))))
    res.json({
      ok: true, model, sourceAnchored: !!(src && src.length === draft.length), elapsedMs: Date.now() - t0,
      lines: draft.length, refinedLines: refined.length, parityOk: refined.length === draft.length,
      devrikBefore: devrikScore(srt), devrikAfter: devrikScore(refinedSrt),
      draftSample: draft.slice(0, 12).map(b => b.text),
      refinedSample: refined.slice(0, 12).map(b => b.text),
    })
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message })
  }
})

// === Diag: read a cached subtitle (inspect the ACTUAL delivered translation) ===
// Lets us look directly at what the user watched — e.g. confirm the JP→TR devrik
// in a specific episode's cached AI sub. Read-only, no Gemini key needed. Auth:
// worker secret. ?id=tt..:s:e &lang=tr [&full=1 for whole srt of the AI entry].
app.get('/api/diag/cache', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const secret = process.env.EMBED_WORKER_SECRET
  if (!secret || !constantTimeEqual(req.get('x-worker-secret'), secret)) return res.status(403).json({ ok: false, error: 'forbidden' })
  const id = String(req.query.id || ''), lang = String(req.query.lang || 'tr')
  if (!id) return res.status(400).json({ ok: false, error: 'id required (e.g. tt13706018:1:12)' })
  try {
    const u = require('./store/upstash')
    if (!u.isConfigured()) return res.json({ ok: true, entries: [] })
    const PREFIX = 'srtcache:'
    const slug = id.replace(/:/g, '_').replace(/[^a-zA-Z0-9_-]/g, '')
    const keys = await u.scanAll({ match: `${PREFIX}${slug}_${lang}*.srt`, count: 200, maxKeys: 50 })
    // ?bust=1 → delete the NON-embedded (AI) entries + their meta, so the next
    // open re-translates with the CURRENT prompt/model. Embed entries are kept
    // (they're extraction artifacts, not affected by prompt changes). This is
    // how a prompt-quality fix reaches an already-watched episode.
    if (req.query.bust) {
      const busted = []
      for (const k of (keys || [])) {
        const file = k.slice(PREFIX.length)
        if (/_embedded/.test(file)) continue
        await u.command(['DEL', k, k + ':meta']).catch(() => {})
        busted.push(file)
      }
      errorLog.recordInfo('diag-cache', `Busted ${busted.length} AI cache entr${busted.length === 1 ? 'y' : 'ies'} for ${id} — next open re-translates with the current prompt`, { id, busted })
      return res.json({ ok: true, busted })
    }
    const entries = []
    for (const k of (keys || [])) {
      const file = k.slice(PREFIX.length)
      const raw = await u.getRaw(k).catch(() => null)
      if (!raw) continue
      const cues = (raw.match(/-->/g) || []).length
      const isEmbed = /_embedded/.test(file)
      // Return the head (or full) of the AI entry so we can read the actual TR.
      const wantBody = (req.query.full ? true : !isEmbed)
      entries.push({ file, cues, embedded: isEmbed, bytes: raw.length, content: wantBody ? raw.slice(0, req.query.full ? 20000 : 2500) : null })
    }
    res.json({ ok: true, count: entries.length, entries })
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message })
  }
})

// alass sync self-test — proves the bundled Linux binary actually RUNS and
// corrects a known +5s offset on THIS host (Render). On a dev mac the binary
// can't exec (wrong platform) → returns a NO-OP verdict (the safe fallback,
// delivery never breaks). Read-only, no-auth, no-store. Hit this after a deploy
// to confirm alass works in prod before trusting the translate-time hook.
app.get('/api/diag/alass', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  try {
    const report = await require('./subtitle/alass').selfTest()
    res.json({ ok: !!report.aligned_ok, ...report })
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message })
  }
})

// Is the FAST embed path's ffmpeg actually runnable? The bundled `ffmpeg-static`
// npm binary is glibc-linked and silently fails to exec on Alpine/musl — when it
// does, ffmpegBin() hands back a non-runnable path and EVERY embed falls back to
// the slow full-file download. This endpoint runs the chosen binary and reports
// exactly which one was picked + whether it works, so we can confirm the fix
// (apk ffmpeg + FFMPEG_PATH) instead of guessing.
app.get('/api/diag/ffmpeg', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  const out = { ok: false }
  try {
    const { spawnSync } = require('child_process')
    const bin = require('./mkv/subtitle-extract-ffmpeg').ffmpegBin()
    out.binUsed = bin
    out.envFFMPEG_PATH = process.env.FFMPEG_PATH || null
    out.ffmpegStaticPath = (() => { try { return require('ffmpeg-static') || null } catch { return null } })()
    const r = spawnSync(bin, ['-hide_banner', '-version'], { timeout: 8000, encoding: 'utf8' })
    out.spawnError = r.error ? String(r.error.message || r.error) : null
    out.exitCode = r.status
    out.version = (r.stdout || '').split('\n')[0] || null
    out.ok = !r.error && r.status === 0 && /ffmpeg version/i.test(r.stdout || '')
    out.summary = out.ok
      ? `✅ ffmpeg ÇALIŞIYOR (${bin}) — ${out.version} — hızlı embed yolu aktif`
      : `❌ ffmpeg ÇALIŞMIYOR (${bin}) — ${out.spawnError || 'exit ' + out.exitCode} — embed 1GB streaming'e düşüyor`
  } catch (e) {
    out.error = e.message
  }
  res.json(out)
})

// AnimeTosho btih self-test — proves the LIVE zero-download embedded-sub path
// end to end against any anime infohash, with NO secrets and NO RD token. This
// is the exact lookup tryExtractFromCandidate now fires FIRST (before getTorrentInfo
// /enumerateTracks), so a green result here means the deployed server will deliver
// the file's OWN perfectly-synced sub for that release. Usage:
//   /api/diag/animetosho?btih=<40-hex>   (run a real infohash)
//   /api/diag/animetosho                 (auto-pick a live SubsPlease single-ep)
app.get('/api/diag/animetosho', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  const out = { ok: false }
  try {
    const at = require('./subtitle/animetosho')
    let btih = String(req.query.btih || '').trim().toLowerCase()
    // No hash supplied → auto-pick a current single-episode SubsPlease release so
    // the endpoint is a one-click self-test (no need to hunt an infohash).
    if (!btih) {
      const { safeFetch } = require('./safe-fetch')
      const r = await safeFetch('https://feed.animetosho.org/json?q=%5BSubsPlease%5D&limit=40',
        { headers: { Accept: 'application/json', 'User-Agent': 'SmartSubsTR/diag' } },
        { provider: 'animetosho', timeoutMs: 15000 })
      const feed = await r.json().catch(() => null)
      const single = (Array.isArray(feed) ? feed : []).find(e =>
        /\.mkv/i.test(e.title || '') && !/\(\d+-\d+\)|batch|complete/i.test(e.title || '') && e.info_hash)
      if (single) { btih = single.info_hash.toLowerCase(); out.autoPicked = single.title }
    }
    // Title+episode fallback test: ?imdb=tt..&ep=16 → proves the BATCH/wrong-aid
    // path (the Spy×Family case) delivers without an exact infohash.
    if (req.query.imdb && req.query.ep) {
      const imdbId = String(req.query.imdb).trim()
      const ep = Number(req.query.ep)
      const t0 = Date.now()
      const r = await at.fetchRawByImdbEpisode({ imdbId, episode: ep, sourceLang: String(req.query.lang || 'en'), timeoutMs: 20000 })
      out.mode = 'title+episode'; out.imdb = imdbId; out.ep = ep; out.elapsedMs = Date.now() - t0
      if (r?.assText) {
        out.ok = true; out.lang = r.lang; out.dialogues = (r.assText.match(/Dialogue:/g) || []).length; out.title = (r.title || '').slice(0, 80)
        out.summary = `✅ title+episode fallback ÇALIŞIYOR — ${out.dialogues} satır ${r.lang}, ${out.elapsedMs}ms, MKV indirmeden (release: ${out.title}). Batch/wrong-aid yolu canlı.`
      } else {
        out.summary = `⚠️ ${imdbId} ep${ep} için AnimeTosho'da tek-bölüm release bulunamadı (anime değil veya bölüm numarası eşleşmiyor olabilir).`
      }
      return res.json(out)
    }
    if (!/^[0-9a-f]{40}$/.test(btih)) { out.error = 'no valid btih (pass ?btih=<40-hex>, or ?imdb=tt..&ep=N for the title path, or retry — auto-pick missed)'; return res.json(out) }
    out.btih = btih
    const t0 = Date.now()
    const r = await at.fetchRawByInfoHash({ infoHash: btih, timeoutMs: 20000 })
    out.elapsedMs = Date.now() - t0
    if (r?.assText) {
      const dialogues = (r.assText.match(/Dialogue:/g) || []).length
      out.ok = true
      out.lang = r.lang
      out.dialogues = dialogues
      out.title = (r.title || '').slice(0, 80)
      out.summary = `✅ AnimeTosho btih ÇALIŞIYOR — ${dialogues} satır ${r.lang} altyazı, ${out.elapsedMs}ms, MKV indirmeden. Erken-tetik yolu canlı.`
    } else {
      out.summary = `⚠️ Bu infohash AnimeTosho'da indekslenmemiş (non-Nyaa release olabilir) — ffmpeg/worker fallback'e düşer. Endpoint çalışıyor.`
    }
  } catch (e) {
    out.error = e.message
  }
  res.json(out)
})

// Tesseract self-test — proves LOCAL PGS-subtitle OCR runs on the REAL free-tier
// CPU. OCRs a bundled real Blu-ray subtitle image (bin/ocr-test.png) and reports
// version + recognized text + ms, so we know the actual per-image speed on
// Render's 0.1 CPU (the one number the local Mac test couldn't give).
app.get('/api/diag/tesseract', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  const out = { ok: false }
  try {
    const { spawnSync } = require('child_process')
    const path = require('path')
    const img = path.join(__dirname, '..', 'bin', 'ocr-test.png')
    const v = spawnSync('tesseract', ['--version'], { encoding: 'utf8', timeout: 8000 })
    out.version = ((v.stdout || '') + (v.stderr || '')).split('\n')[0]
    out.installed = !v.error && /tesseract/i.test(out.version || '')
    if (out.installed) {
      const t0 = Date.now()
      const r = spawnSync('tesseract', [img, 'stdout', '--psm', '6'], { encoding: 'utf8', timeout: 25000 })
      out.ms = Date.now() - t0
      out.text = (r.stdout || '').trim().replace(/\s+/g, ' ').slice(0, 220)
      out.ok = !r.error && out.text.length > 0
      if (r.error) out.runError = String(r.error.message)
    } else {
      out.error = v.error ? String(v.error.message) : 'tesseract not found'
    }
  } catch (e) { out.error = e.message }
  out.summary = out.ok
    ? `✅ Tesseract ÇALIŞIYOR (${out.version}) — ${out.ms}ms/görüntü gerçek-CPU — "${(out.text || '').slice(0, 70)}"`
    : `❌ ${out.error || out.runError || 'çalışmadı'}`
  res.json(out)
})

// DEEPER self-test (vs the cheap /api/health liveness probe). Runs the actual
// dependency checks that — when broken — make the addon silently return NOTHING
// for the user. These are the exact failure classes we kept discovering only
// when the user opened a picker and found it empty (no translation provider,
// Upstash down, master.key rotated, subtitle source unreachable). A watchman
// cron (.github/workflows/monitor.yml) hits this every few hours and alerts on
// ok:false, so breakage is caught BEFORE the user does. No-auth, no-config:
// uses the server's own env (GEMINI_API_KEY etc.), so it needs no secret in CI.
// Human-readable Turkish `summary` so the operator can just open the URL.
// ?deep=1 adds a real OpenSubtitles fetch (network, slower) — off by default.
app.get('/api/selftest', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  const checks = []
  const add = (name, ok, detail, critical = true) =>
    checks.push({ name, ok: !!ok, critical, detail: detail || '' })

  // 1. Translation provider available? THE #1 recent failure — no Gemini key
  //    means every request returns empty. buildDispatcher({}) reflects the
  //    GEMINI_API_KEY env fallback for a blank config.
  try {
    const tx = require('./translation').buildDispatcher({})
    add('translation', tx.ready,
      tx.ready ? 'Çeviri hazır (Gemini env/config)' : "Çeviri sağlayıcısı YOK — Render'a GEMINI_API_KEY ekle")
  } catch (e) { add('translation', false, e.message) }

  // 2. Upstash (cache + persistent error-log backend) reachable?
  try {
    const up = require('./store/upstash')
    if (!up.isConfigured()) {
      add('upstash', true, 'filesystem mode (Upstash yok — restartta uçar)', false)
    } else {
      const pong = await up.ping()
      add('upstash', !!pong, `ping=${pong}`)
    }
  } catch (e) { add('upstash', false, e.message) }

  // 3. master.key env-backed? File/generated → tokens rotate every deploy →
  //    "token_expired" loops. env-backed = stable.
  try {
    const mk = secretStore.getMasterKeyDiag()
    add('masterKey', mk && (mk.source === 'env' || mk.stable), `source=${mk?.source}`)
  } catch (e) { add('masterKey', false, e.message) }

  // 4. (deep, opt-in) real subtitle source reachable — hit OS V3 for a known
  //    imdb (Shawshank). Confirms the discovery path actually returns content.
  if (req.query.deep === '1') {
    try {
      const sub = require('./subtitle').buildDispatcher({})
      const r = await sub.fetchSubtitle({ type: 'movie', imdbId: 'tt0111161', sourceLang: 'en', hideSDH: true })
      // NON-critical: a transient OpenSubtitles blip shouldn't page the
      // operator. Informational only — translation/upstash/masterKey are the
      // stable, controllable signals that gate `ok`.
      add('subtitleSource', !!(r && r.srtText), r?.srtText ? `OK (${r.language || '?'})` : 'OpenSubtitles sonuç vermedi', false)
    } catch (e) { add('subtitleSource', false, e.message, false) }
  }

  const failures = checks.filter(c => c.critical && !c.ok)
  const ok = failures.length === 0
  res.json({
    ok,
    summary: ok ? '✅ Her şey çalışıyor' : `❌ ${failures.length} kritik sorun: ${failures.map(f => f.name).join(', ')}`,
    checks,
    commit: BUILD_INFO.commit,
    ts: new Date().toISOString(),
  })
})

// Encode a posted config and return the install URL.
// Supports two modes:
//   - mode=token (recommended): server stores config encrypted, returns
//     short opaque token. URL never contains API keys.
//   - mode=base64 (legacy/stateless): old behavior, base64 JSON in URL.
// The browser picks the mode via `useTokenMode` field in the request body.
//
// Optional `updateToken` field: if present, attempt to UPDATE that existing
// token's config (so the install URL stays the same and Stremio doesn't
// see a duplicate addon). Falls through to a fresh storeConfig if the
// token doesn't exist anymore (Upstash expiry, Render restart in
// filesystem mode, etc.) so the user always gets a working URL back.
// Config migration — copy the encrypted config from one token to another
// IN PLACE. Useful when a user accidentally has two install URLs (one
// with stale config, one with the up-to-date config) and wants the
// stale URL to start serving the up-to-date config WITHOUT re-installing
// the addon in their Stremio/Omni client.
//
// "Auth" is: caller must know BOTH tokens. Anyone holding both tokens
// is presumed to own both configs (tokens are the credential). The
// destination token's existing config is OVERWRITTEN — destructive.
//
// Request body: { fromToken, toToken }
// Response:
//   { ok: true, message, copiedFields }
//   { ok: false, error }
//
// Audit 2026-07-02 (finding D5): this had NO rate limit (unlike
// /api/test-provider et al.) despite being a genuinely destructive,
// credential-adjacent write — knowing two tokens overwrites one config
// with the other's, and combined with a leaked token (see D1) this was a
// path from "read someone's token off /api/recent" to "point their
// install at my Gemini/RD keys" with unlimited attempts. rateLimitTestProvider
// (defined below — hoisted function declaration, usable here) caps abuse.
app.post('/api/migrate-config', rateLimitTestProvider, async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const { fromToken, toToken } = req.body || {}
  if (!fromToken || !toToken) {
    return res.status(400).json({ ok: false, error: 'fromToken + toToken required' })
  }
  if (fromToken === toToken) {
    return res.status(400).json({ ok: false, error: 'tokens are identical, nothing to do' })
  }
  try {
    const sourceCfg = await secretStore.retrieveConfig(fromToken)
    if (!sourceCfg) {
      return res.status(404).json({ ok: false, error: `source token ${fromToken.slice(0, 8)}… not found / expired` })
    }
    const destCfg = await secretStore.retrieveConfig(toToken)
    if (!destCfg) {
      return res.status(404).json({ ok: false, error: `destination token ${toToken.slice(0, 8)}… not found / expired — re-install the addon to mint it first` })
    }
    const ok = await secretStore.updateConfig(toToken, sourceCfg)
    if (!ok) {
      return res.status(500).json({ ok: false, error: 'updateConfig failed' })
    }
    res.json({
      ok: true,
      message: `Config copied from ${fromToken.slice(0, 8)}… → ${toToken.slice(0, 8)}…. Stremio/Omni picks up the new config on next subtitle request — no re-install needed.`,
      copiedFields: {
        translationProviders: Object.keys(sourceCfg._providers?.translation || {}).filter(k => sourceCfg._providers.translation[k]?.enabled),
        geminiKeyCount: (sourceCfg.geminiKeys || []).filter(Boolean).length,
        subtitleProviders: Object.keys(sourceCfg._providers?.subtitle || {}).filter(k => sourceCfg._providers.subtitle[k]?.enabled),
        rdEnabled: !!sourceCfg.realDebrid?.enabled,
        aiostreams: !!sourceCfg.streamSources?.aiostreams?.manifestUrl,
        mediafusion: !!sourceCfg.streamSources?.mediafusion?.manifestUrl,
      },
    })
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message })
  }
})

app.post('/api/encode', async (req, res) => {
  try {
    const cfg = req.body || {}
    // Server-side override: ALWAYS use token mode regardless of what
    // the client sent. Existing users have `useTokenMode: false` baked
    // into their LocalStorage from the legacy default — without forcing
    // they'd stay on base64 URLs forever and never benefit from the
    // invisible-update flow. With Upstash backed, tokens are durable;
    // without Upstash, they live in the filesystem JSON store (which
    // resets on Render cold starts but is still better UX than base64
    // copy-paste loops because at least within a session, updates are
    // invisible).
    const useToken = true
    const updateToken = typeof cfg.updateToken === 'string' ? cfg.updateToken : null
    const baseUrl = publicBaseFromReq(req)
    const validation = validateForRuntime(cfg)

    let pathSegment, encoded
    let updatePathTaken = false
    if (useToken) {
      const { useTokenMode: _omit, updateToken: _omit2, ...persisted } = cfg
      let finalToken = null
      if (updateToken) {
        // Try in-place update — the whole point of "Save changes" UX.
        // If the token still exists, the install URL is unchanged and
        // Stremio's next subtitle request reads the new config.
        const updated = await secretStore.updateConfig(updateToken, persisted)
        if (updated) {
          finalToken = updateToken
          updatePathTaken = true
        }
      }
      if (!finalToken) {
        // Either no updateToken provided, or token had expired/wiped.
        // Fresh install URL.
        finalToken = await secretStore.storeConfig(persisted)
      }
      pathSegment = `t-${finalToken}`
      encoded = pathSegment
    } else {
      encoded = encodeConfig(cfg)
      pathSegment = encoded
    }
    const manifestUrl = `${baseUrl}/${pathSegment}/manifest.json`
    const stremioUrl = manifestUrl.replace(/^https?:/, 'stremio:')

    res.json({
      ok: validation.ok,
      errors: validation.errors,
      mode: useToken ? 'token' : 'base64',
      // D: when the config is INVALID (no translation provider, etc), the
      // generated install URL would produce a dead addon (every subtitle
      // request returns config_invalid). Don't hand the user a working-
      // looking URL for a broken config. Surface manifestUrl/stremioUrl
      // only when validation passed; otherwise null them and flag clearly
      // so the configure UI can block "Install" and show the errors.
      installable: validation.ok,
      encoded: validation.ok ? encoded : null,
      manifestUrl: validation.ok ? manifestUrl : null,
      stremioUrl: validation.ok ? stremioUrl : null,
      // The token is still persisted (so a later "Save" with fixed config
      // updates in place), but we don't advertise it as installable.
      updated: updatePathTaken,
      token: useToken ? encoded.slice(2) : null,
      ...(validation.ok ? {} : { warning: 'Config eksik — Install için en az bir translation provider (Gemini vb.) ekle. URL üretilmedi.' }),
    })
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message })
  }
})

// Simple in-memory token-bucket rate limiter (Hakan's finding #4). Caps
// /api/test-provider at 10 req/min per IP to prevent the endpoint from
// being abused as a credential-stuffing proxy.
//
// Audit 2026-07-02 (finding D3): also applied to the /:cfg/diag/* routes
// below (probe/embed/rd-transcode/rd-raw) — those trigger real RD API
// calls (rd-raw fans out to 11 endpoints per request), and diag/probe can
// invoke the full addon.handler (including translation) on a cache miss.
// None of them had ANY rate limit before, unlike /api/test-provider — a
// leaked config token (see redactCfgPath / finding D1) let anyone hammer
// them freely, burning the token owner's RD/Gemini quota. Function
// declaration (hoisted) so it's usable by routes registered earlier in
// this file.
const testProviderBuckets = new Map()
function rateLimitTestProvider(req, res, next) {
  const ip = req.ip || req.headers['x-forwarded-for'] || req.connection?.remoteAddress || 'unknown'
  const now = Date.now()
  const windowMs = 60 * 1000
  const maxReq = 10
  const arr = testProviderBuckets.get(ip) || []
  const recent = arr.filter(ts => now - ts < windowMs)
  if (recent.length >= maxReq) {
    res.set('Retry-After', '60')
    return res.status(429).json({ ok: false, message: 'Çok fazla test isteği — 1 dakika bekle.' })
  }
  recent.push(now)
  testProviderBuckets.set(ip, recent)
  // Tidy: prune any IP we haven't seen in 10 minutes
  if (testProviderBuckets.size > 5000) {
    const cutoff = now - 10 * 60 * 1000
    for (const [k, v] of testProviderBuckets) {
      if (!v.some(ts => ts > cutoff)) testProviderBuckets.delete(k)
    }
  }
  next()
}

// Provider key test — proxies CORS-restricted endpoints server-side. The
// `kind` field distinguishes subtitle providers from translation providers
// when they happen to share an id; if absent we try subtitle first, then
// translation, since subtitle keys are tested more often.
app.post('/api/test-provider', rateLimitTestProvider, async (req, res) => {
  // Mobile Safari + some intermediaries cache POST results aggressively when
  // the same body is sent twice. Force a hard no-cache so every Test click
  // actually round-trips to the upstream provider.
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
  res.set('Pragma', 'no-cache')
  res.set('Expires', '0')
  const { provider, kind, apiKey, userAgent, accountId } = req.body || {}
  if (!provider) return res.status(400).json({ ok: false, message: 'provider param required' })

  const payload = { apiKey, userAgent, accountId }
  let result
  if (kind === 'translation') {
    result = await translationProviders.testProvider(provider, payload)
  } else if (kind === 'subtitle') {
    result = await subtitleProvidersNew.testProvider(provider, payload)
  } else {
    result = await subtitleProvidersNew.testProvider(provider, payload)
    if (!result || /Bilinmeyen provider/.test(result.message || '')) {
      result = await translationProviders.testProvider(provider, payload)
    }
  }
  res.json({
    ...result,
    message: humanizeProviderMessage(result.message),
    // Diagnostic: timestamp + build SHA so the user can verify each Test
    // click actually hit the latest server code, not a cached old response.
    _ts: new Date().toISOString(),
    _build: BUILD_INFO.commit,
  })
})

// Real-Debrid token validator. Used by the configure UI's Real-Debrid
// card to verify the user's API token before saving. Shares the same
// rate limiter as /api/test-provider so token-stuffing attempts are
// capped to 10 tries/min/IP.
//
// Request body: { token: "<52-char hex string from real-debrid.com/apitoken>" }
// Response:
//   ok=true  -> { ok, message, username, premium_days_left }
//   ok=false -> { ok, message }
app.post('/api/test-rd', rateLimitTestProvider, async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
  res.set('Pragma', 'no-cache')
  res.set('Expires', '0')
  const { token } = req.body || {}
  if (!token) return res.status(400).json({ ok: false, message: 'token param required' })

  let result
  try {
    const realdebrid = require('./debrid/realdebrid')
    result = await realdebrid.testToken(token)
  } catch (err) {
    errorLog.recordError('realdebrid-test', err, { tokenLength: String(token).length })
    result = { ok: false, message: `Test hatası: ${err.message}` }
  }
  res.json({
    ...result,
    message: humanizeProviderMessage(result.message),
    _ts: new Date().toISOString(),
    _build: BUILD_INFO.commit,
  })
})

// Stream-source manifest validator. Used by the configure UI's
// AIOStreams / MediaFusion input fields' Test buttons to verify the
// URL works end-to-end (manifest reachable + streams returned for a
// universal test fixture) BEFORE saving. Same rate limit as test-rd
// so paste-attack patterns are capped.
//
// Request body: { manifestUrl: "https://aiostreams.elfhosted.com/.../manifest.json" }
// Response:
//   ok=true  -> { ok, message, addonName, streamCount, host }
//   ok=false -> { ok, message }
app.post('/api/test-stream-source', rateLimitTestProvider, async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
  res.set('Pragma', 'no-cache')
  res.set('Expires', '0')
  const { manifestUrl } = req.body || {}
  if (!manifestUrl) return res.status(400).json({ ok: false, message: 'manifestUrl param required' })

  let result
  try {
    const ss = require('./stream-source')
    result = await ss.mediafusion.testStreamSource(manifestUrl)
  } catch (err) {
    // URL bodies leak tokens; log only the host + error class
    let host = '?'
    try { host = new URL(manifestUrl).hostname } catch (_) {}
    errorLog.recordError('stream-source-test', err, { host })
    result = { ok: false, message: `Test hatası: ${err.message}` }
  }
  res.json({
    ...result,
    _ts: new Date().toISOString(),
    _build: BUILD_INFO.commit,
  })
})

// Turn raw HTTP error bodies into a clean single-line message. Providers
// return things like `HTTP 400: { "error": { "message": "..." } }` — we
// extract the inner message text. Falls back to the original if we can't
// parse anything useful.
function humanizeProviderMessage(msg) {
  if (!msg || typeof msg !== 'string') return msg

  // Strategy 0: safe-fetch / node-fetch low-level network errors. These
  // look like "Hata: safe-fetch: refusing non-https URL: http://..." or
  // "Hata: request to https://x failed, reason: ETIMEDOUT" — useless to
  // the user as-is. Rewrite as a clear, action-oriented sentence.
  // Note: the "Hata: " prefix is added by index.js, so we don't anchor
  // these regexes to ^ — they fire anywhere in the string.
  if (/safe-fetch:\s*refusing non-https/i.test(msg)) {
    return 'Sağlayıcı HTTP URL döndürdü, güvenlik için reddedildi. (Sağlayıcı tarafında bir geçici sorun olabilir.)'
  }
  if (/safe-fetch:\s*host\b.*\bnot in\b.*\ballowlist\b/i.test(msg)) {
    return 'Sağlayıcı bilinmeyen bir host\'a yönlendirme yaptı. SSRF koruması bunu engelledi.'
  }
  if (/safe-fetch:\s*host\b.*\bresolves to private IP\b/i.test(msg)) {
    return 'Sağlayıcı özel IP\'ye yönlendirme yaptı, güvenlik için reddedildi.'
  }
  if (/safe-fetch:\s*response too large/i.test(msg)) {
    return 'Sağlayıcı çok büyük dosya gönderdi (>10MB). Reddedildi.'
  }
  if (/safe-fetch:\s*invalid URL/i.test(msg)) {
    return 'Sağlayıcı geçersiz URL döndürdü.'
  }
  if (/\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/i.test(msg)) {
    const code = msg.match(/\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/i)[1].toUpperCase()
    const codeMap = {
      ETIMEDOUT: 'Sağlayıcıya bağlantı zaman aşımı (yavaş veya kapalı). Tekrar dene.',
      ECONNRESET: 'Sağlayıcı bağlantıyı kopardı. Birkaç saniye sonra tekrar dene.',
      ECONNREFUSED: 'Sağlayıcı bağlantıyı reddetti (kapalı olabilir).',
      ENOTFOUND: 'Sağlayıcı domain\'i çözülemedi (DNS hatası).',
      EAI_AGAIN: 'DNS geçici sorun. Tekrar dene.',
    }
    return codeMap[code] || msg
  }
  if (/\brequest to\b.*\bfailed,\s*reason:/i.test(msg)) {
    // node-fetch wraps low-level errors in this form when no error code surfaces.
    return 'Sağlayıcıya ulaşılamadı. Birkaç saniye sonra tekrar dene veya başka bir provider seç.'
  }
  if (/^(timeout|timed out)\b/i.test(msg)) {
    return 'İstek zaman aşımına uğradı (>20 sn). Sağlayıcı yavaş veya kapalı olabilir.'
  }

  // Strategy 1: full JSON parse
  const jsonMatch = msg.match(/\{[\s\S]*\}/)
  if (jsonMatch) {
    try {
      const obj = JSON.parse(jsonMatch[0])
      // OS returns `{"errors":["No token in request"],"status":401}` —
      // array of error strings. Surface the first one.
      const errArr = Array.isArray(obj?.errors) ? obj.errors.filter(s => typeof s === 'string') : null
      const inner = obj?.error?.message || obj?.message ||
        (typeof obj?.error === 'string' ? obj.error : null) ||
        (errArr && errArr.length ? errArr.join(' · ') : null)
      if (inner) {
        const prefix = msg.slice(0, jsonMatch.index).trim().replace(/[:\s]+$/, '')
        return prefix ? `${prefix} — ${inner}` : inner
      }
    } catch (_) {}
  }

  // Strategy 2: regex pull "message": "..." from truncated JSON. Provider
  // modules cap response bodies, which often clips the closing brace.
  // Match content lazily up to next quote OR end of string (handles
  // mid-truncation gracefully).
  const m = msg.match(/"message"\s*:\s*"((?:[^"\\]|\\.){5,400})/)
  if (m) {
    const text = m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').trim()
    const prefix = msg.match(/^HTTP\s+\d+/)?.[0]
    return prefix ? `${prefix} — ${text}` : text
  }
  // Also try `"error": "string-form"`
  const m2 = msg.match(/"error"\s*:\s*"((?:[^"\\]|\\.){5,400})/)
  if (m2) {
    const text = m2[1].replace(/\\n/g, ' ').trim()
    const prefix = msg.match(/^HTTP\s+\d+/)?.[0]
    return prefix ? `${prefix} — ${text}` : text
  }

  // Strategy 3: just return HTTP status code without the body noise
  const httpOnly = msg.match(/^(HTTP\s+\d+)/)
  if (httpOnly && msg.length > 80) return httpOnly[1] + ' (sağlayıcı detay döndürmedi)'

  return msg.length > 240 ? msg.slice(0, 240) + '…' : msg
}

// Cache management API. Read-only listing + selective deletion + nuke-all.
app.get('/api/cache/list', async (req, res) => {
  const stats = await cache.getCacheStats()
  res.json({ ok: true, ...stats })
})

// Admin authentication middleware — gates destructive cache + error-log
// endpoints behind ADMIN_SECRET env. Without this check, anyone reaching
// the deployed URL could wipe the translation cache (forcing every
// subsequent viewer to pay a 2-3 min re-translation + Gemini quota burn)
// or read the in-memory error log. Soft mode for local dev: if no
// ADMIN_SECRET env is configured we allow with a one-time boot warning.
function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_SECRET
  if (!expected) {
    // Audit 2026-07-02 (finding D4): silently `next()`-ing on a PRODUCTION
    // host meant an operator who forgot ADMIN_SECRET got a wide-open
    // cache-wipe + error-log-read surface, with only a console.warn buried
    // in boot logs as the trace. Fail closed on production (503 this
    // endpoint, not a full boot crash — admin features are optional, the
    // rest of the addon keeps working); the soft-open stays for genuine
    // local dev only.
    const isProductionHost = !!(process.env.RENDER || process.env.FLY_APP_NAME || process.env.NODE_ENV === 'production')
    if (isProductionHost) {
      console.error('[ADMIN] ADMIN_SECRET not set on a production host — refusing admin endpoint (was: silently open). Set ADMIN_SECRET to enable.')
      return res.status(503).json({ ok: false, error: 'admin_not_configured', hint: 'ADMIN_SECRET env var not set on this deploy' })
    }
    console.warn('[ADMIN] ADMIN_SECRET env not set — destructive endpoint reachable without auth (local-dev mode). Set ADMIN_SECRET on production.')
    return next()
  }
  // Audit 2026-07-02 (finding D4): header only now — a query-string
  // adminKey leaks into Render access logs, any proxy logs, and the
  // Referer header of outbound requests from an admin-authenticated page.
  // Constant-time compare (finding D6) instead of `===`.
  const provided = req.headers['x-admin-key']
  if (provided && constantTimeEqual(provided, expected)) return next()
  return res.status(403).json({
    ok: false,
    error: 'admin_auth_required',
    hint: 'Set X-Admin-Key header matching ADMIN_SECRET env',
  })
}

app.post('/api/cache/clear', requireAdmin, async (req, res) => {
  const deleted = await cache.clearAllCache()
  res.json({ ok: true, deleted, message: `${deleted} altyazı silindi` })
})

app.post('/api/cache/delete', requireAdmin, async (req, res) => {
  const { file } = req.body || {}
  if (!file) return res.status(400).json({ ok: false, message: 'file param required' })
  const ok = await cache.deleteByFilename(file)
  res.json({ ok, message: ok ? `${file} silindi` : `${file} bulunamadı veya format hatalı` })
})

// Force re-translate one specific id. User triggers this via the "Re-translate"
// button on /configure (one bölüm) or via "triple-click subtitle line in
// Stremio" (which the client maps to a request with a special URL param).
// Deletes the cache file for that id+lang and returns success; the next
// subtitle request will run a fresh translation against current providers.
app.post('/api/cache/invalidate', requireAdmin, async (req, res) => {
  const { stremioId, targetLang, extra } = req.body || {}
  if (!stremioId || !targetLang) {
    return res.status(400).json({ ok: false, message: 'stremioId + targetLang required' })
  }
  const ok = await cache.deleteFromCache(stremioId, targetLang, extra)
  res.json({ ok, message: ok ? `${stremioId} cache temizlendi, sonraki istek yeniden çevrilecek` : `Cache zaten boş` })
})

// Pre-warm endpoint (Murat #2): translate one or more episodes ahead of time
// so they're cached when the user opens them in Stremio. POST a config-encoded
// path + body { episodes: [{type, id}] } — server runs translations sequentially
// (background) and returns immediately with a job id.
const prewarmJobs = new Map()
app.post('/:cfg/api/prewarm', async (req, res) => {
  const { episodes } = req.body || {}
  if (!Array.isArray(episodes) || episodes.length === 0) {
    return res.status(400).json({ ok: false, message: 'episodes array required' })
  }
  let userConfig
  try { userConfig = await resolveConfigFromPath(req.params.cfg) }
  catch { return res.status(400).json({ ok: false, message: 'invalid config' }) }
  const { handler } = buildAddonForConfig(userConfig)
  const jobId = require('crypto').randomBytes(8).toString('hex')
  const baseUrl = publicBaseFromReq(req).replace(/\/$/, '') + '/' + req.params.cfg
  prewarmJobs.set(jobId, { total: episodes.length, done: 0, failed: 0, startedAt: Date.now() })
  res.json({ ok: true, jobId, total: episodes.length })
  // Fire-and-forget background work
  ;(async () => {
    for (const ep of episodes) {
      try {
        const result = await handler({ type: ep.type, id: ep.id, extra: {}, baseUrl })
        const job = prewarmJobs.get(jobId)
        if (result.subtitles?.length > 0) job.done += 1
        else job.failed += 1
      } catch (_) {
        prewarmJobs.get(jobId).failed += 1
      }
    }
    setTimeout(() => prewarmJobs.delete(jobId), 60 * 60 * 1000) // 1h retention
  })().catch(() => {})
})

app.get('/api/prewarm/:jobId', (req, res) => {
  const job = prewarmJobs.get(req.params.jobId)
  if (!job) return res.status(404).json({ ok: false, message: 'job not found' })
  res.json({ ok: true, ...job })
})

// Translation provider telemetry — stats come straight off the addon
// instance (which buildAddonForConfig caches via ADDON_CACHE), so no
// extra dispatcher Map is needed. Audit finding: ln-626 (dead code).
app.get('/:cfg/api/translation-stats', async (req, res) => {
  try {
    const userConfig = await resolveConfigFromPath(req.params.cfg)
    // BUG FIX: was using buildAddonForConfig (creates fresh instance with
    // empty stats every call). Must use getAddonForConfig so we read the
    // SAME cached instance that actually serves subtitle requests — the
    // one accumulating real per-provider stats. Without this, stats were
    // always [] regardless of how many translations had run.
    const addon = getAddonForConfig(userConfig)
    res.json({ ok: true, enabled: addon._dispatcher?.enabled || [], stats: addon._dispatcher?.getStats?.() || [] })
  } catch (err) {
    res.status(400).json({ ok: false, message: err.message })
  }
})

// Unconfigured manifest
app.get('/manifest.json', (req, res) => {
  res.json(buildUnconfiguredManifest(publicBaseFromReq(req)))
})

// Configured manifest
app.get('/:cfg/manifest.json', async (req, res) => {
  let cfg
  try {
    cfg = await resolveConfigFromPath(req.params.cfg)
  } catch (err) {
    // Token expired or unknown — instead of HTTP 400 (which makes Stremio
    // mark the addon "broken"), serve the unconfigured manifest. Stremio
    // will show a "Configure" button → user lands on /configure → hits
    // "Re-install" → new token. Soft-fail recovery loop.
    errorLog.recordWarning('config',
      `Manifest request fell back to unconfigured — ${err.message}`,
      { path: redactCfgPath(req.path) })
    return res.json(buildUnconfiguredManifest(publicBaseFromReq(req)))
  }
  res.json(buildConfiguredManifest(cfg, publicBaseFromReq(req)))
})

// Subtitles endpoint (Stremio SDK format)
// GET /{cfg}/subtitles/{type}/{id}.json
// id can contain colons (encoded as %3A by some clients) — we use a wildcard.
app.get('/:cfg/subtitles/:type/:id.json', subtitleHandler)
app.get('/:cfg/subtitles/:type/:id/:extra.json', subtitleHandler)

// Audit 2026-07-02 (findings E1+E3): the subtitle handler's response time
// was measured NOWHERE — not a log line, not a metric — despite live
// evidence that a slow response IS an empty picker (Stremio/Omni cut the
// connection around ~30s and render nothing, not a spinner). Every exit
// path below now bumps subs_req_total + a latency-bucket counter + an
// outcome counter (delivered / placeholder-only / empty / error), and
// genuinely slow responses get a durable recordWarning. This is what makes
// the NEXT "bölüm boş geldi" report diagnosable from /api/metrics + /api/recent
// instead of requiring a live repro.
function bumpLatencyMetric(ms) {
  const bucket = ms < 1000 ? 'subs_latency_lt1s'
    : ms < 5000 ? 'subs_latency_1_5s'
    : ms < 15000 ? 'subs_latency_5_15s'
    : 'subs_latency_gt15s'
  try { errorLog.bump(bucket) } catch (_) {}
  try { errorLog.bump('subs_req_total') } catch (_) {}
  if (ms > 10000) {
    try { errorLog.recordWarning('slow-response', `Subtitle response took ${ms}ms — near/past client timeout`, { ms }) } catch (_) {}
  }
}

async function subtitleHandler(req, res) {
  const _t0 = Date.now()
  // Audit 2026-07-02 (finding E7): NOTHING in this handler's logs or
  // error-log contexts correlated to a single request before — with two
  // concurrent users (or two devices) hitting the server at once, Render's
  // interleaved console output made it impossible to tell which REQ →
  // EMBED_DEFERRED → NO_SOURCE lines belonged together, and "S2E1 boş
  // geldi" investigations had to guess. A short (6-hex-char) id, generated
  // once here and threaded into addon.handler + this handler's own
  // recordWarning contexts, lets /api/recent?q=<rid> reconstruct one
  // request's full trace across both files.
  const rid = crypto.randomBytes(3).toString('hex')
  let cfg
  try {
    cfg = await resolveConfigFromPath(req.params.cfg)
  } catch (err) {
    // Graceful soft-fail: when token expired (Render restart wiped the
    // filesystem secret-store, or Upstash key TTL'd) we used to return
    // HTTP 400 which made Stremio treat the addon as "broken" and skip
    // it entirely. Returning HTTP 200 + empty subtitles lets Stremio
    // simply show no sub from us (cleaner UX) and the user can re-install
    // from /configure to refresh their token.
    errorLog.recordWarning('config',
      `Subtitle request rejected — ${err.message}. User should re-install from /configure to refresh token.`,
      { path: redactCfgPath(req.path), rid })
    bumpLatencyMetric(Date.now() - _t0)
    try { errorLog.bump('subs_req_token_expired') } catch (_) {}
    // VISIBLE placeholder (not a silent empty tab) + short cache so a refreshed
    // token self-heals on the next open instead of being frozen for 24h.
    const base = publicBaseFromReq(req).replace(/\/+$/, '')
    const cb = Date.now()
    const cleanId = String(req.params.id || 'x').replace(/[^a-zA-Z0-9]+/g, '_')
    const phLabel = '🔒 Submarine: Token süresi doldu — configure\'dan yeniden kur'
    return res.json({
      subtitles: [{
        id: `smartsubs-status-token_expired-${cleanId}-${cb}`,
        url: `${base}/placeholder/token_expired/${cb}.srt`,
        lang: 'tur', label: phLabel, name: phLabel,
      }],
      cacheMaxAge: 60,
      err: 'token_expired',
      recover: 'Re-install your addon at /configure to refresh',
    })
  }

  const addon = getAddonForConfig(cfg)
  if (!addon.ready) {
    errorLog.recordWarning('config', 'Config invalid — no providers ready', {
      path: redactCfgPath(req.path),
      reasons: addon.errors,
      rid,
    })
    bumpLatencyMetric(Date.now() - _t0)
    try { errorLog.bump('subs_req_config_invalid') } catch (_) {}
    // VISIBLE placeholder instead of a silent empty response. Returning []
    // here was the real cause behind "Dororo'da hiçbişey gelmedi" — the
    // install had no Gemini key, so we bailed before any provider, and the
    // user saw NO Submarine entry with zero explanation (looked like a
    // discovery failure). Now they see a clear "Gemini key eksik" row in the
    // Turkish tab and know to fix their config. cacheMaxAge 60 so a fixed
    // install is re-evaluated promptly.
    const base = publicBaseFromReq(req).replace(/\/+$/, '')
    const cb = Date.now()
    const cleanId = String(req.params.id || 'x').replace(/[^a-zA-Z0-9]+/g, '_')
    const phLabel = 'ℹ️ Submarine: ⚠️ Gemini API key eksik — configure sayfasından ekle + yeniden kur'
    return res.json({
      subtitles: [{
        id: `smartsubs-status-no_translation-${cleanId}-${cb}`,
        url: `${base}/placeholder/no_translation/${cb}.srt`,
        lang: 'tur',
        label: phLabel,
        name: phLabel,
      }],
      cacheMaxAge: 60,
      err: 'config_invalid',
      errors: addon.errors,
    })
  }

  const baseUrl = publicBaseFromReq(req)
  // Stremio may URL-encode colons; decode them.
  const rawId = decodeURIComponent(req.params.id)
  // Stremio SDK packs sync-relevant metadata into the extra path segment
  // as a URL query string: "videoHash=abc&videoSize=12345&filename=...".
  // Parse into an object so the handler can use videoHash for
  // frame-accurate subtitle lookup when available.
  const rawExtra = req.params.extra ? decodeURIComponent(req.params.extra) : ''
  let extra = {}
  if (rawExtra) {
    try { extra = Object.fromEntries(new URLSearchParams(rawExtra)) }
    catch (_) { extra = { _raw: rawExtra } }
  }

  try {
    const result = await addon.handler({
      type: req.params.type,
      id: rawId,
      extra,
      baseUrl,
      rid,
    })
    // EMBED-FIRST ordering (single choke point — covers every addon return path).
    // Omni can't render distinct groups (proven) and shows entries in DELIVERY
    // ORDER within the Turkish group, so we put the READY perfect-sync embed at
    // the TOP (it's the best pick), keep ready web/AI subs next, and push
    // pending/placeholder rows ('cb=' long-poll URLs or /placeholder/ status
    // SRTs) to the BACK — so the user never defaults onto a "still extracting"
    // row. Stable sort preserves the rest; the in-SRT identity cue confirms the
    // pick. This is the closest thing to grouping achievable on Omni.
    if (result && Array.isArray(result.subtitles) && result.subtitles.length > 1) {
      const rank = (s) => {
        const url = String((s && s.url) || '')
        if (url.includes('/placeholder/') || url.includes('cb=')) return 2 // pending/placeholder → back
        if (url.includes('_embedded.srt')) return 0                        // ready perfect-sync embed → front
        return 1                                                            // ready web/AI/native
      }
      result.subtitles.sort((a, b) => rank(a) - rank(b))
    }
    // If addon returned subtitles[] empty AND had translation telemetry,
    // record a warning so the operator sees pattern (e.g., "all 5 requests
    // for tt1234567 returned empty"). Successful runs aren't logged to
    // avoid filling the ring buffer with noise.
    // DIAGNOSTIC (persisted): log EVERY request's outcome — the config token
    // (in path), the count, and each returned entry's lang + label — so we can
    // SEE exactly what a SPECIFIC user's install returns. This is the only way
    // to distinguish "we returned nothing" from "we returned subs the user
    // didn't recognise as ours", and the token lets us /diag that config.
    // Persisted ring is capped (200) so this stays bounded.
    const subs = Array.isArray(result?.subtitles) ? result.subtitles : []
    const summary = subs.length === 0
      ? 'EMPTY'
      : subs.map(x => `${x.lang}=${(x.label || x.name || '?').slice(0, 30)}`).join(' | ').slice(0, 240)
    const ms = Date.now() - _t0
    // Audit 2026-07-02 (finding E2): this used to be recordWarning for
    // EVERY request, successful ones included — the warn-ring (MAX_WARN=50,
    // see error-log.js's own design note) exists specifically so a real
    // anomaly (an RD 503, a translation failure) doesn't get buried under
    // routine traffic. A normal evening of picker opens filled the ring
    // with "200 sub(s) delivered" noise and evicted the ONE warning that
    // actually mattered before anyone looked. Only genuine anomalies
    // (empty result or an explicit err) still warrant a warning; the rest
    // go to the unbounded info ring only (still fully queryable via
    // /api/recent, just not competing for the small warn/persist budget).
    const isAnomaly = subs.length === 0 || !!result?.err
    const logFn = isAnomaly ? errorLog.recordWarning : errorLog.recordInfo
    logFn('req-outcome',
      `${req.params.type} ${rawId} → ${subs.length} sub(s) in ${ms}ms: ${summary}`,
      { path: redactCfgPath(req.path), type: req.params.type, id: rawId, count: subs.length, err: result?.err || null, ms, rid })
    bumpLatencyMetric(ms)
    // Audit 2026-07-02 (finding E3): distinguish a REAL delivery from a
    // response that's ALL pending/placeholder entries — /api/metrics
    // couldn't previously tell "user got a real subtitle" from "user got
    // an empty picker" from "user got a 'still preparing' row that itself
    // implies the fast paths all missed".
    const isPlaceholderUrl = (s) => {
      const url = String((s && s.url) || '')
      return url.includes('/placeholder/') || url.includes('cb=')
    }
    try {
      if (subs.length === 0) errorLog.bump('subs_req_empty')
      else if (subs.every(isPlaceholderUrl)) errorLog.bump('subs_req_placeholder_only')
      else errorLog.bump('subs_req_delivered')
    } catch (_) {}
    res.json(result)
  } catch (err) {
    console.error('[SERVER] handler error:', err)
    errorLog.recordError('subtitle-handler', err, {
      type: req.params.type, id: rawId, rid,
    })
    bumpLatencyMetric(Date.now() - _t0)
    try { errorLog.bump('subs_req_error') } catch (_) {}
    // Never a silent empty tab — surface a visible, 60s-cached placeholder so a
    // transient handler error self-heals on the next open.
    try {
      const base = publicBaseFromReq(req).replace(/\/+$/, '')
      const cb = Date.now()
      const cleanId = String(rawId || req.params.id || 'x').replace(/[^a-zA-Z0-9]+/g, '_')
      const phLabel = 'ℹ️ Submarine: geçici bir hata oldu — birazdan tekrar aç'
      res.json({
        subtitles: [{
          id: `smartsubs-status-error-${cleanId}-${cb}`,
          url: `${base}/placeholder/no_source/${cb}.srt`,
          lang: 'tur', label: phLabel, name: phLabel,
        }],
        cacheMaxAge: 60,
        err: 'handler_error',
      })
    } catch (_) {
      res.json({ subtitles: [], cacheMaxAge: 60 })
    }
  }
}

// Static cache files — protected by an HMAC `sig` query param so visitors
// can't enumerate IMDB ids and harvest other users' translations (Hakan #3).
// Backward compatible: if SECRET_REQUIRE_SIGNATURES=false (or absent in
// dev) we still serve unsigned requests with a warning header.
const REQUIRE_CACHE_SIG = process.env.REQUIRE_CACHE_SIG !== 'false'
app.use('/cache', (req, res, next) => {
  const filename = decodeURIComponent(req.path.replace(/^\/+/, ''))
  // Selin #5 path-traversal hardening: deleteByFilename already enforces
  // this regex for DELETE; mirror it for GET so the static handler can't
  // be tricked into serving anything outside the cache dir.
  if (!/^[a-zA-Z0-9_-]+\.srt$/.test(filename)) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    return res.status(400).json({ error: 'invalid_cache_filename' })
  }
  const sig = req.query.sig
  if (REQUIRE_CACHE_SIG && !secretStore.verifyCacheSignature(filename, sig)) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    // Hard-block. Previously this only set an "unsigned-allowed-legacy"
    // header and called next(), which made the HMAC gate a no-op — any
    // client that guessed a slug+lang combination could enumerate other
    // users' translations. Now we 403. Existing base64-mode installs
    // already get signed URLs from getCacheUrl(), so the legacy fallback
    // is unneeded. Audit finding: ln-621.
    return res.status(403).json({ error: 'invalid_cache_signature' })
  }
  // LIVE URL behavior: if cache file doesn't exist yet (translation still
  // running in BG), serve a placeholder SRT instead of 404. The placeholder
  // tells the user we're working; when translation completes and the cache
  // file lands, subsequent fetches of the SAME URL serve the real content.
  //
  // Backend-agnostic — Upstash-backed cache and filesystem cache both
  // resolve through cache.readByFilename(). Direct filesystem reads (the
  // old fs.access/fs.readFile path) wouldn't see Upstash-stored SRTs and
  // would always serve placeholders even though real content was cached.
  ;(async () => {
    const cacheMod = require('./cache')
    let srt = await cacheMod.readByFilename(filename).catch(() => null)
    let meta = srt != null ? await cacheMod.readMetaByFilename(filename).catch(() => null) : null
    const isEmbed = /_embedded(_[a-z0-9-]+_\d+)?\.srt$/.test(filename)
    // === LONG-POLL FIRST-FETCH (catalog + embed) ===
    // VERIFIED against KSPlayer source (Omni's player core): a subtitle URL is
    // fetched via URLSession.shared with the iOS DEFAULT 60s request timeout
    // (no custom timeout in KSPlayer), and it WAITS for the complete body. The
    // cues are then cached — it re-fetches only when the cue list is empty
    // (SubtitleDataSouce.swift: `if isEnabled, parts.isEmpty`). So the ONLY way
    // to update the subtitle IN PLACE while the video plays (no kapat-aç) is to
    // make that single fetch RETURN the real content — by HOLDING the response
    // open until the content lands, up to LONG_POLL_TIMEOUT_MS, kept safely
    // under the player's 60s ceiling.
    // This applies to BOTH catalog (translation ~10-40s) AND embed: an embed
    // that finishes within the window now appears in-place too. Embeds slower
    // than the window fall through to the placeholder and rely on prewarm /
    // cross-user cache being ready BEFORE the user picks. "ready" = content
    // present and meta.partial !== true (a partial is an acceptable fallback at
    // timeout — still better than a placeholder).
    // HYBRID delivery (user pick: fast→silent-complete, slow→visible-status-then-fill).
    // We pick the wait by what's cached AT ENTRY — fully stateless, survives restarts.
    // RESEARCH (2026-06-04, 5 agents, KSPlayer Swift + stremio-core Rust source): a
    // subtitle URL is loaded ONCE per URL and frozen — KSPlayer never re-fetches the
    // SAME url. But Omni DOES re-query the subtitle LIST a few seconds in (when the
    // debrid streamingServer reports videoParams/hash → stremio-core fires
    // subtitles_update → a FRESH subtitle URL → KSPlayer loads it as a new instance).
    // That re-query is the only in-place swap channel — so:
    //   • nothing cached yet (srt==null, catalog) → early/first fetch → SHORT grace:
    //     if the FINAL lands fast, deliver it clean (no status, no flicker); else drop
    //     to the visible status placeholder so the user sees progress immediately.
    //   • a partial already exists → translation has been running, i.e. THIS is the
    //     videoParams re-query → FULL window so it reliably catches the FINAL and
    //     swaps the placeholder to the COMPLETE sub in ONE clean reload.
    //   • embeds have no partials → always FULL window (in-place when <45s, the
    //     established behavior; prewarm/cross-user cache covers slower ones).
    let usedShortGrace = false
    if (srt == null || (meta && meta.partial === true)) {
      let aborted = false
      req.on('close', () => { aborted = true })
      const LONG_POLL_TIMEOUT_MS = Number(process.env.LONG_POLL_TIMEOUT_MS) || 45000
      const HYBRID_FIRST_GRACE_MS = Number(process.env.HYBRID_FIRST_GRACE_MS) || 8000
      const hadPartialAtEntry = (srt != null && meta && meta.partial === true)
      // Short grace ONLY for a catalog first-fetch (nothing cached, not an embed).
      usedShortGrace = !isEmbed && !hadPartialAtEntry
      const graceMs = usedShortGrace ? HYBRID_FIRST_GRACE_MS : LONG_POLL_TIMEOUT_MS
      const POLL_INTERVAL_MS = 500
      const deadline = Date.now() + graceMs
      while (Date.now() < deadline && !aborted) {
        await new Promise(r => setTimeout(r, POLL_INTERVAL_MS))
        if (aborted) { try { res.end() } catch (_) {} return }
        srt = await cacheMod.readByFilename(filename).catch(() => null)
        meta = srt != null ? await cacheMod.readMetaByFilename(filename).catch(() => null) : null
        if (srt != null && !(meta && meta.partial === true)) break  // FINAL ready → deliver clean
      }
      if (aborted) { try { res.end() } catch (_) {} return }
      if (srt != null) {
        console.log(`[LONG_POLL] ${filename}: ${meta && meta.partial ? 'partial' : 'final'} after ${usedShortGrace ? 'short' : 'long'} wait`)
      }
    }
    if (srt == null || (meta && meta.partial === true && usedShortGrace)) {
      // No FINAL yet after the wait → status placeholder. Two cases land here:
      //   • srt == null: nothing cached at all.
      //   • a partial exists AND this was a SHORT-grace (catalog first) fetch: we
      //     deliberately show the STATUS — not the small early partial — so the user
      //     sees "çeviri sürüyor" fast; the videoParams re-query (FULL window) then
      //     swaps it to the COMPLETE sub in one clean reload.
      // A LONG-grace re-query that STILL has only a partial after the full window (a
      // very long movie) does NOT land here — it falls through below to serve that
      // large partial (most of the file) + the "gerisi için KAPAT-AÇ" marker.
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      let kind = 'translating'
      if (isEmbed) kind = 'extracting'
      return res.send('﻿' + buildPlaceholderSrt(kind))
    }
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8')
    // A partial (long-poll timed out before the FINAL landed) must NOT be
    // cached by any CDN/edge/proxy — otherwise the incomplete prefix is frozen
    // for 24h and the client never sees the completed translation on re-fetch.
    // Finals get the normal long cache.
    res.setHeader('Cache-Control', (meta && meta.partial) ? 'no-store' : 'public, max-age=86400')
    // IDENTITY LABEL — Omni ignores our subtitle label/name field (shows every
    // entry as "Subtitle (Submarine)"), so the user can't tell which row is
    // which. Workaround the user asked for: put the identity INSIDE the subtitle
    // as a 2-second opening cue, so at PICK time they see — in the subtitle area
    // — exactly what they selected. Distinguishes the perfect-sync embed from a
    // web/AI translation. Index 0 + a 00:00:00→00:00:02 window (before dialogue);
    // SRT parsers order by timestamp so the original cues follow correctly
    // without renumbering. Skipped for partials (still streaming in).
    const body = srt.charCodeAt(0) === 0xFEFF ? srt.slice(1) : srt
    let out
    if (meta && meta.partial) {
      out = '﻿' + body
    } else {
      // Distinguish ALTERNATIVES inside a group (Omni renders every entry as an
      // identical "Subtitle (Submarine)"): tag embed variants by their release
      // group and AI alternatives by number, so the user knows which one they're
      // trying while hunting for the best-synced sub.
      let idLabel
      if (isEmbed) {
        const m = filename.match(/_embedded_(.+)_\d+\.srt$/)
        idLabel = m
          ? `▶ Submarine — senin dosyandan · ${m[1]}`
          : '▶ Submarine — senin dosyandan (tam sync)'
      } else {
        const m = filename.match(/_ai_v(\d+)\.srt$/)
        idLabel = m
          ? `▶ Submarine — AI çeviri (alternatif ${m[1]})`
          : '▶ Submarine — Türkçe çeviri'
      }
      // Renumber every existing cue +1 so the prepended identity label is cue #1
      // and the sequence stays monotonic (1,2,3…). SRT indices MUST start at 1 —
      // KSPlayer/Omni (our target) and other strict parsers DROP a "0"-indexed
      // cue, which would make the identity label silently invisible (audit
      // 2026-06-03). The regex only rewrites a digits-line immediately followed
      // by an SRT timecode line (the cue-index position) — never subtitle text.
      const shifted = body.replace(
        /(^|\n)(\d+)(\r?\n\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->)/g,
        (_m, pre, num, post) => `${pre}${parseInt(num, 10) + 1}${post}`)
      const labelCue = `1\n00:00:00,000 --> 00:00:02,000\n${idLabel}\n\n`
      out = '﻿' + labelCue + shifted
    }
    // Diagnosability: log /cache hits so future debugging can answer "did the
    // client actually refetch?" without guessing (we hit this gap repeatedly).
    console.log(`[CACHE_SERVE] ${filename} ${out.length}B${meta && meta.partial ? ' partial' : ''}`)
    res.send(out)
  })().catch(err => {
    console.error('[CACHE] /cache handler error:', err.message)
    res.status(500).json({ error: 'cache_read_failed' })
  })
  return  // ↓ legacy fs-only branch below is dead code, kept for context
  // eslint-disable-next-line no-unreachable
  const cachePath = path.join(__dirname, '..', 'cache', filename)
  fs.access(cachePath, fs.constants.F_OK, (err) => {
    if (err) {
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      let kind = 'translating'
      if (/_embedded\.srt$/.test(filename)) kind = 'extracting'
      return res.send('﻿' + buildPlaceholderSrt(kind))
    }
    fs.readFile(cachePath, (readErr, buf) => {
      if (readErr) {
        return res.status(500).json({ error: 'cache_read_failed' })
      }
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8')
      res.setHeader('Cache-Control', 'public, max-age=86400')
      const HAS_BOM = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF
      if (HAS_BOM) {
        res.send(buf)
      } else {
        const out = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), buf])
        res.send(out)
      }
    })
  })
})

// Error inbox — last 50 server-side errors as JSON. Used by the /errors
// page (mobile-friendly UI) so the operator can see what's failing
// without trawling Render Dashboard logs.
app.get('/api/errors', requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const warnings = errorLog.listWarnings()
  res.json({
    ok: true,
    count: errorLog.size(),
    max: errorLog.MAX_ENTRIES,
    // warnings = warn+error only, survives info-noise eviction. Check this
    // FIRST for incident triage; `entries` is the full info-included ring.
    warningCount: warnings.length,
    warnings,
    entries: errorLog.list(),
  })
})
app.post('/api/errors/clear', requireAdmin, (req, res) => {
  const cleared = errorLog.clear()
  res.json({ ok: true, cleared })
})

// No-auth recent-activity view — the ONLY trace of "it found nothing" failures
// (those never reach the cache, so /api/cache/list can't show them; the full
// /api/errors is admin-gated). Shows the last in-memory log entries: subtitle
// outcomes + source-discovery diagnostics (imdb ids, langs tried, providers,
// reject reasons). `?q=` filters by substring (e.g. ?q=no_source).
//
// Audit 2026-07-02 (finding D1): the "no API keys / tokens are ever logged"
// claim this comment used to make was FALSE — request paths (which carry
// `t-<token>` or the full legacy base64 config, including raw RD/Gemini keys,
// as their first segment) were being logged verbatim in several contexts and
// served right back out here with zero auth. Fixed at the source —
// redactCfgPath() now scrubs every logged path before it reaches
// recordWarning — so the claim is true again. If any FUTURE call site logs
// req.path (or req.originalUrl) into a context object, it MUST go through
// redactCfgPath() first, or this endpoint becomes a credential leak again.
// Admin-gate this if the addon is ever made public beyond personal use.
app.get('/api/recent', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const q = (req.query.q || '').toString().toLowerCase()
  // Merge the PERSISTED warn/error ring (Upstash — survives restarts/deploys/
  // spin-down) with the live in-memory ring (includes info-level telemetry from
  // the current process). Persisted entries are the durable trace of "found
  // nothing" failures across nights; in-memory adds this session's detail.
  const persisted = await errorLog.listPersisted().catch(() => [])
  const inMemory = errorLog.list()
  // Dedup by ts+message (an entry that's both persisted and still in-memory).
  const seen = new Set()
  let entries = []
  for (const e of [...persisted, ...inMemory]) {
    const k = `${e.ts}|${e.message}`
    if (seen.has(k)) continue
    seen.add(k)
    entries.push(e)
  }
  // Newest-first by timestamp.
  entries.sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
  if (q) entries = entries.filter(e =>
    (e.message || '').toLowerCase().includes(q) ||
    (e.source || '').toLowerCase().includes(q) ||
    JSON.stringify(e.context || {}).toLowerCase().includes(q))
  res.json({
    ok: true,
    count: entries.length,
    persistedCount: persisted.length,
    note: 'merged persistent (Upstash, survives restarts) + in-memory log. For diagnosing no-subtitle failures. ?q= filters by substring.',
    entries: entries.slice(0, 200).map(e => ({ ts: e.ts, source: e.source, severity: e.severity, message: e.message, context: e.context })),
  })
})

// Client → server error forwarding. The configure UI's setStatus() calls
// are client-side toast notifications that don't reach our server logs.
// This endpoint lets the UI POST an error/warn/info up so operators (us)
// can see what the user is actually experiencing without needing them to
// screenshot the toast. Captures UA + URL + status kind + message.
//
// Body: { kind: 'error'|'warn'|'info', message: string, context?: object }
// Rate-limited via the shared testProvider bucket so a noisy client
// can't fill the ring buffer.
app.post('/api/client-log', rateLimitTestProvider, (req, res) => {
  const { kind, message, context } = req.body || {}
  if (!message || typeof message !== 'string') {
    return res.status(400).json({ ok: false, error: 'message required' })
  }
  const severity = kind === 'error' ? 'error' : kind === 'warn' ? 'warn' : 'info'
  const ua = (req.headers['user-agent'] || 'unknown').slice(0, 120)
  errorLog.record({
    source: 'client-ui',
    severity,
    message: message.slice(0, 500),
    context: { ...(context || {}), ua, referer: req.headers.referer || null },
  })
  res.json({ ok: true })
})

// /errors HTML page — mobile-optimized error inbox. Live-polls /api/errors.
app.get('/errors', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.sendFile(path.join(__dirname, '..', 'public', 'errors.html'))
})

// Health + readiness probes — let the platform tell apart "cold-starting"
// from "crashed" and surface a structured error when boot validation
// failed (e.g. corrupt master.key, missing cache dir). Both return the
// current build SHA so an operator can see which version they're hitting
// without grepping logs. Audit finding: ln-627/ln-629.
app.get('/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  let cacheOk = true
  try { require('fs').accessSync(cache.CACHE_DIR) } catch (_) { cacheOk = false }
  const status = cacheOk ? 200 : 503
  res.status(status).json({
    ok: cacheOk,
    version: VERSION,
    commit: BUILD_INFO.commit,
    bootTime: BUILD_INFO.bootTime,
    cacheDir: cacheOk ? 'ok' : 'unreachable',
  })
})
app.get('/readyz', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ ok: true, version: VERSION, commit: BUILD_INFO.commit })
})

// 404 for anything else (must be after /health + /readyz)
app.use((req, res) => {
  res.status(404).json({ error: 'not_found', path: req.path })
})

// Boot — bind explicitly to 0.0.0.0 so container runtimes (Docker, Render,
// Fly) accept connections from outside the container, not just localhost.
cache.ensureCacheDir()

// Sweep any stray *.tmp.* files left behind by an unclean shutdown
// (writeToCache / saveStore staging files). Audit finding: ln-628.
sweepStaleTempFiles()

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`╔══════════════════════════════════════════════╗`)
  console.log(`║  Submarine running on port ${PORT}                ║`)
  console.log(`╠══════════════════════════════════════════════╣`)
  console.log(`║  Configure: ${PUBLIC_BASE}/configure`)
  console.log(`║  Manifest:  ${PUBLIC_BASE}/manifest.json`)
  console.log(`║  Health:    ${PUBLIC_BASE}/health`)
  console.log(`║  Commit:    ${BUILD_INFO.commit}`)
  console.log(`╚══════════════════════════════════════════════╝`)
})

// Graceful shutdown — Render/Fly/Heroku send SIGTERM before SIGKILL on
// redeploy. Without a handler, in-flight subtitle requests die mid-
// translation (user gets a connection reset + has to retry; we may also
// strand a *.tmp.* staging file). Drain HTTP connections, then exit.
// Audit findings: ln-628 (.tmp orphans), ln-629 (no graceful shutdown).
function gracefulShutdown(signal) {
  console.log(`[SERVER] ${signal} received — draining HTTP connections`)
  let exited = false
  const safeExit = (code) => { if (!exited) { exited = true; process.exit(code) } }
  server.close(err => {
    if (err) console.error(`[SERVER] server.close error: ${err.message}`)
    else console.log('[SERVER] all connections drained, exiting cleanly')
    safeExit(err ? 1 : 0)
  })
  // Force exit after 10s so a hung client request can't keep the process
  // alive past the platform's grace period (Render's is ~30s).
  setTimeout(() => {
    console.error('[SERVER] drain timeout — forcing exit')
    safeExit(1)
  }, 10_000).unref()
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT',  () => gracefulShutdown('SIGINT'))

// Sweep stale staging files from previous unclean shutdowns. The atomic
// writes in writeToCache + saveStore create *.tmp.<pid>.<ts> files that
// are renamed on success but can be orphaned on SIGTERM mid-write. Run
// once at boot; no recurring sweep needed.
function sweepStaleTempFiles() {
  const fs = require('fs')
  const sweep = (dir) => {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/\.tmp\.\d+\.\d+$/.test(name)) {
          try { fs.unlinkSync(path.join(dir, name)) } catch (_) {}
        }
      }
    } catch (_) {}
  }
  sweep(cache.CACHE_DIR)
  sweep(path.join(__dirname, '..', 'data'))
}
