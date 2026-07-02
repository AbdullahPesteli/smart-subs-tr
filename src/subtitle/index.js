'use strict'

// Subtitle provider registry + sequential dispatcher. Unlike translation
// (which has true fallback), subtitle providers usually return the same
// content from different mirrors — we try them in order and stop on the
// first one that returns a non-null result.

const PROVIDERS = {
  opensubtitles: require('./opensubtitles'),
  subdl: require('./subdl'),
  wyzie: require('./wyzie'),
  jimaku: require('./jimaku'),
  // Day-4 research add (2026-05-24): SubSource = Subscene archive successor.
  // Free X-API-Key, stable JSON API, ~60 req/min limit. Recommended add for
  // generic catalog gap-filling.
  subsource: require('./subsource'),
  // Day-4 fmhy.net audit add (2026-05-24): Gestdown = Addic7ed proxy.
  // TV-only, free, no auth, public JSON API. Cinemeta-lookup for imdb→name
  // resolution. Strong for fresh TV episodes (Addic7ed = TV-subtitle scene
  // standard). Turkish translators upload here often.
  gestdown: require('./gestdown'),
  // AnimeTosho: keyless anime subtitle provider. Scrapes attached .ass.xz
  // files from SubsPlease/Erai-raws MKV releases stored on AnimeTosho without
  // downloading the MKV itself. Covers every episode SubsPlease has posted.
  // Requires xz-decompress (npm) or system xz binary for decompression.
  animetosho: require('./animetosho'),
  // PROVIDERS NOT SHIPPED (intentionally removed after Chrome-MCP live test):
  //   - podnapisi: podnapisi.net domain DNS dead, .com is squatter parking.
  //     Wyzie aggregator includes Podnapisi for users who want it.
  //   - turkcealtyazi (via gorlev proxy): persistent HTTP 504 from upstream,
  //     no alternative public proxies. Direct scraping blocked by Cloudflare.
  //     Users wanting TR-native subs install the gorlev addon directly in
  //     Stremio as a separate addon.
  //   - JustSubtitles: domain dead (connection refused).
  //   - Subtitle Cat / sub-scene.com / Subs4Free / Freesub / IndexSubtitle /
  //     Subtitlist / YTS Subs: no public API (HTML-only, scraping required)
  //     and most are short-lived community sites. Wyzie covers reliably.
}

// Priority order — proven aggregators first, then individual sources, then niche.
const PRIORITY_ORDER = [
  'opensubtitles', 'subdl', 'wyzie',
  'gestdown',     // TV-only addic7ed catalog, strong for fresh episodes
  'subsource',    // Subscene archive successor
  'animetosho',   // Keyless anime-specific: SubsPlease/Erai-raws .ass.xz attach
  'jimaku',
]

// Minimum cue count for a result to be accepted as a REAL subtitle. A 2-3 cue
// result is a stub: a signs-only track, an incomplete/aborted upload, or a
// BOM-only placeholder file. Production finding: an OpenSubtitles 3-cue stub
// would satisfy `result?.srtText` and STOP the provider chain — so SubDL /
// Wyzie / Gestdown (which had the real 1200-cue sub) were never tried, and the
// user got a 3-line "subtitle" for a full episode (or a 3-cue source that
// translated to nothing useful). Mirrors the smart-skip floor in addon.js.
const MIN_SOURCE_CUES = 5
function countCues(srt) {
  if (!srt || typeof srt !== 'string') return 0
  const m = srt.match(/\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->/g)
  return m ? m.length : 0
}

function buildDispatcher(cfg) {
  const subCfg = cfg._providers?.subtitle || {}

  const enabled = PRIORITY_ORDER
    .filter(id => subCfg[id]?.enabled && PROVIDERS[id])
    .map(id => ({ id, module: PROVIDERS[id], state: subCfg[id] }))

  // Default install (no _providers from the configure UI): run the keyless
  // sources (OpenSubtitles V3 + Gestdown) instead of OpenSubtitles-only. OS V3
  // is thin for anime, so a default user querying OS-only is a primary cause
  // of "anime için hiç altyazı gelmiyor". Gestdown (Addic7ed proxy, no auth)
  // is harmless for anime (returns null when the show isn't on Addic7ed) and
  // strong for fresh western TV.
  if (enabled.length === 0) {
    enabled.push({
      id: 'opensubtitles',
      module: PROVIDERS.opensubtitles,
      state: {
        enabled: true,
        impl: cfg.opensubtitlesV3 === false ? 'apikey' : (cfg.opensubtitlesKey ? 'apikey' : 'v3'),
        apiKey: cfg.opensubtitlesKey || '',
        userAgent: cfg.opensubtitlesUserAgent || '',
      },
    })
    if (PROVIDERS.gestdown) enabled.push({ id: 'gestdown', module: PROVIDERS.gestdown, state: { enabled: true } })
    if (PROVIDERS.animetosho) enabled.push({ id: 'animetosho', module: PROVIDERS.animetosho, state: { enabled: true } })
  }

  // GLOBAL operator-keyed anime-strong sources — regardless of whether the
  // user has a _providers config. SubDL/Wyzie/SubSource/Jimaku all need an API
  // key the average user never sets; when the operator provides a free key via
  // env var (SUBDL_API_KEY / WYZIE_API_KEY / SUBSOURCE_API_KEY / JIMAKU_API_KEY)
  // we activate that source HOST-WIDE. Only ADDS a provider not already present
  // (never overrides a user's explicit enable/disable), so it serves the
  // owner's "find everything" goal even on an already-configured install.
  // Comma-separated env value → rotating key pool (Wyzie/SubDL support multi-key).
  const present = new Set(enabled.map(e => e.id))
  const ENV_KEYED = { subdl: 'SUBDL_API_KEY', wyzie: 'WYZIE_API_KEY', subsource: 'SUBSOURCE_API_KEY', jimaku: 'JIMAKU_API_KEY' }
  for (const [id, envName] of Object.entries(ENV_KEYED)) {
    if (present.has(id) || !PROVIDERS[id]) continue
    const k = String(process.env[envName] || '').trim()
    if (!k) continue
    const keys = k.includes(',') ? k.split(',').map(s => s.trim()).filter(Boolean) : null
    enabled.push({ id, module: PROVIDERS[id], state: { enabled: true, apiKey: keys ? keys[0] : k, apiKeys: keys || undefined } })
  }
  // UNIVERSAL KEYLESS SUBTITLE FLOOR — OpenSubtitles V3 (Stremio proxy, no key)
  // is ALWAYS available, mirroring the gtranslate translation floor. Without
  // this, a config that enables ONLY keyed providers (subdl/wyzie) WITHOUT keys
  // makes every provider no-op → ZERO sources → empty subs. That's the
  // "hiçbir altyazı bulamadı" with a configured-but-keyless install: OS V3
  // would have found a sub, but it wasn't in the enabled set. Always include it
  // (V3 keyless) so every install has a working source — config can't strand it.
  if (!enabled.some(e => e.id === 'opensubtitles') && PROVIDERS.opensubtitles) {
    enabled.push({
      id: 'opensubtitles',
      module: PROVIDERS.opensubtitles,
      state: {
        enabled: true,
        impl: cfg.opensubtitlesV3 === false ? 'apikey' : (cfg.opensubtitlesKey ? 'apikey' : 'v3'),
        apiKey: cfg.opensubtitlesKey || '',
        userAgent: cfg.opensubtitlesUserAgent || '',
      },
    })
  }
  // UNIVERSAL KEYLESS ANIME FLOOR — AnimeTosho needs no key and fast-returns
  // null for non-anime (no AniDB id) + non en/ja, so always include it like the
  // OS V3 floor rather than only in the no-config branch above. Without this, a
  // CONFIGURED install (env keys present → non-empty enabled set, so the
  // enabled.length===0 branch never runs) would never get release-matched
  // SubsPlease/Erai-raws subs — exactly the operator's anime use case.
  if (!enabled.some(e => e.id === 'animetosho') && PROVIDERS.animetosho) {
    enabled.push({ id: 'animetosho', module: PROVIDERS.animetosho, state: { enabled: true } })
  }
  // Keep PRIORITY_ORDER so fetchAny tries proven aggregators first.
  enabled.sort((a, b) => PRIORITY_ORDER.indexOf(a.id) - PRIORITY_ORDER.indexOf(b.id))

  // User-configurable provider timeout (default 20s). Threaded into each
  // provider's state so safeFetch calls use it. SubMaker-style ergonomics
  // for slow aggregators like Wyzie/Jimaku.
  const providerTimeoutMs = Math.max(5000, Math.min(60000,
    (cfg.providerTimeoutSec || 20) * 1000
  ))

  async function fetchAny(opts) {
    const { type, imdbId, season, episode, hideSDH, sourceLang, filenameHint, releaseName, moviehash, moviebytesize, tmdbId } = opts
    let lastErr
    let weakStub = null  // best sub-floor result seen; used only if nothing better exists
    for (const slot of enabled) {
      try {
        const hintInfo = releaseName ? ` (releaseHint="${releaseName.slice(0, 60)}")` : ''
        const hashInfo = moviehash ? ` (moviehash=${moviehash})` : ''
        const tmdbInfo = tmdbId ? ` (tmdb=${tmdbId})` : ''
        console.log(`[SUB] Trying ${slot.id} for ${type} ${imdbId} (sourceLang=${sourceLang || 'en'}, timeout=${providerTimeoutMs}ms)${hintInfo}${hashInfo}${tmdbInfo}`)
        const result = await slot.module.fetchSubtitle({
          // Augment state with the user-configurable timeout so individual
          // provider modules can pass it through to safeFetch without
          // needing a config plumbing pass of their own.
          state: { ...slot.state, providerTimeoutMs },
          type, imdbId, season, episode, hideSDH,
          // Pass sourceLang so providers can request the right language
          // (Hira's finding #2 — Japanese setting was a lie before).
          sourceLang: sourceLang || 'en',
          // Day 2 fast-path: filename/release hint from Torrentio probe.
          // Providers that support free-text query (OpenSubtitles V1) use
          // this to surface release-matched subtitles — kills the sync
          // mismatch between user's debrid file and a generic-popular
          // subtitle release.
          filenameHint: filenameHint || null,
          releaseName: releaseName || null,
          // Day 5 hash-based lookup — OpenSubtitles V1 and SubDL use these;
          // other providers ignore. addon.js computes from RD direct URL
          // and threads through when RD is enabled + sourceLang is one
          // where OpenSubtitles/SubDL have good coverage.
          moviehash: moviehash || null,
          moviebytesize: moviebytesize || null,
          // Day 6 TMDB id alternate — Cinemeta moviedb_id, used by both
          // OpenSubtitles (as tmdb_id / parent_tmdb_id) and SubDL.
          // Saltburn→Re Zero class fix.
          tmdbId: tmdbId || null,
        })
        if (result?.srtText) {
          // Min-cue floor (Gap 3): a stub must NOT stop the chain — otherwise an
          // OS 3-cue stub blocks SubDL/Wyzie/Gestdown which may carry the real
          // sub. Skip sub-floor results and keep trying; only fall back to the
          // best stub if literally nothing better exists anywhere.
          const cueCount = countCues(result.srtText)
          if (cueCount < MIN_SOURCE_CUES) {
            console.log(`[SUB] ${slot.id} returned only ${cueCount} cue(s) (<${MIN_SOURCE_CUES}, likely stub/signs-only) — trying next provider`)
            if (!weakStub) weakStub = result
            continue
          }
          console.log(`[SUB] ${slot.id} returned ${result.srtText.length} chars, ${cueCount} cues (lang=${result.language || '?'}${result.releaseMatched ? ', releaseMatched=true' : ''})`)
          return result
        }
        console.log(`[SUB] ${slot.id} returned null; trying next`)
      } catch (err) {
        lastErr = err
        console.warn(`[SUB] ${slot.id} threw: ${err.message}; trying next`)
        // Audit 2026-07-02 (finding E4): provider failures only ever hit
        // console — no metric, no error-log entry. From the operator's
        // side, "OpenSubtitles' API key expired" and "no subtitle exists
        // anywhere for this episode" looked IDENTICAL (both end in the
        // same no-source placeholder); this is what lets /api/metrics and
        // /api/recent tell them apart without a live Render-log tail.
        try { require('../error-log').bump(`sub_provider_err_${slot.id}`) } catch (_) {}
      }
    }
    if (lastErr) {
      console.error(`[SUB] All sources exhausted, last error: ${lastErr.message}`)
      try {
        require('../error-log').recordWarning('subtitle-provider',
          `All subtitle sources exhausted for ${type} ${imdbId} — last error (${enabled[enabled.length - 1]?.id || '?'}): ${lastErr.message}`,
          { type, imdbId, season, episode, lastErr: lastErr.message })
      } catch (_) {}
    }
    // Only a stub anywhere → return it rather than nothing (preserves prior
    // behavior for the all-stubs case; the fix is that a stub no longer BLOCKS
    // a real sub from a later provider).
    if (weakStub) { console.log(`[SUB] all providers sub-floor; returning best stub (${countCues(weakStub.srtText)} cues)`); return weakStub }
    return null
  }

  // Fetch multiple subtitle variants ACROSS enabled providers — gives
  // the user opensubtitles PRO-style multi-entry surfacing. Used by
  // smart-skip path where we have native-TR matches and want to expose
  // 3-5 different release variants so the user can pick the best sync.
  //
  // Strategy:
  //   1. Query enabled providers in priority order
  //   2. Each provider with fetchMultipleSubtitles support contributes
  //      up to `perProvider` (default 3) variants
  //   3. Providers without multiple support contribute their single result
  //   4. We accumulate across providers up to `totalLimit` (default 5)
  //   5. Stop early once we hit the total limit
  //
  // Returns: array of { srtText, language, source, meta } objects.
  // Empty array if no provider returns anything.
  async function fetchMultiple(opts) {
    const totalLimit = Math.max(1, Math.min(10, opts.totalLimit || 5))
    const perProvider = Math.max(1, Math.min(5, opts.perProvider || 3))
    const { type, imdbId, season, episode, hideSDH, sourceLang, filenameHint, releaseName, moviehash, moviebytesize, tmdbId } = opts
    const collected = []
    // Content-hash dedup so multi-entry returns ACTUALLY DIFFERENT subs.
    // Production audit revealed Wyzie aggregator wraps OpenSubtitles
    // internally — our own opensubtitles provider + wyzie-charlie (Wyzie's
    // OS backend) frequently return BYTE-IDENTICAL SRT files. Without
    // dedup, multi-entry response shows 3 "alternatives" that are really
    // 2 unique + 1 duplicate, breaking the sync-rescue promise.
    //
    // Hash strategy: sha1 of normalized SRT (newlines unified) → 16 char
    // hex. Compare exact bytes only — if uploaders made any edit (even
    // a single comma fix) they're treated as distinct alternatives.
    const crypto = require('crypto')
    const seenContentHashes = new Set()
    const sha1 = (str) => crypto.createHash('sha1')
      .update(String(str).replace(/\r\n/g, '\n').trim()).digest('hex').slice(0, 16)

    for (const slot of enabled) {
      if (collected.length >= totalLimit) break
      try {
        const sharedArgs = {
          state: { ...slot.state, providerTimeoutMs },
          type, imdbId, season, episode, hideSDH,
          sourceLang: sourceLang || 'en',
          filenameHint: filenameHint || null,
          releaseName: releaseName || null,
          // Hash hint — OpenSubtitles V1 + SubDL use for perfect-sync
          moviehash: moviehash || null,
          moviebytesize: moviebytesize || null,
          // TMDB alternate — Cinemeta moviedb_id, OpenSubtitles + SubDL
          tmdbId: tmdbId || null,
        }
        if (typeof slot.module.fetchMultipleSubtitles === 'function') {
          const subs = await slot.module.fetchMultipleSubtitles({ ...sharedArgs, limit: perProvider })
          if (Array.isArray(subs) && subs.length > 0) {
            let added = 0, dropped = 0
            for (const sub of subs) {
              if (!sub?.srtText) continue
              const hash = sha1(sub.srtText)
              if (seenContentHashes.has(hash)) {
                console.log(`[SUB-DEDUP] ${slot.id}/${sub.source || '?'} skipped — byte-identical to a previous variant (sha1=${hash})`)
                dropped++
                continue
              }
              seenContentHashes.add(hash)
              collected.push(sub)
              added++
              if (collected.length >= totalLimit) break
            }
            console.log(`[SUB] ${slot.id} returned ${subs.length} variants, +${added} unique${dropped ? `, -${dropped} dup` : ''} (multi mode)`)
          }
        } else {
          // Fallback: single-fetch providers contribute one entry each
          const single = await slot.module.fetchSubtitle(sharedArgs)
          if (single?.srtText) {
            const hash = sha1(single.srtText)
            if (seenContentHashes.has(hash)) {
              console.log(`[SUB-DEDUP] ${slot.id} skipped — byte-identical (sha1=${hash})`)
            } else {
              seenContentHashes.add(hash)
              collected.push(single)
              console.log(`[SUB] ${slot.id} returned 1 entry (single mode — multi not implemented)`)
            }
          }
        }
      } catch (err) {
        console.warn(`[SUB-MULTI] ${slot.id} threw: ${err.message}; continuing`)
      }
    }
    return collected
  }

  return {
    enabled: enabled.map(s => ({ id: s.id, name: s.module.name })),
    fetchSubtitle: fetchAny,
    fetchMultiple,
  }
}

async function testProvider(id, payload) {
  const mod = PROVIDERS[id]
  if (!mod) return { ok: false, message: `Bilinmeyen provider: ${id}` }
  try { return await mod.testKey(payload || {}) }
  catch (err) { return { ok: false, message: `Hata: ${err.message}` } }
}

module.exports = { PROVIDERS, PRIORITY_ORDER, buildDispatcher, testProvider }
