'use strict'

const crypto = require('crypto')
const { parseSrt, rebuildSrt } = require('./srt-parser')
const translationDispatcher = require('./translation')
const subtitleDispatcher = require('./subtitle')
const streamSourceDispatcher = require('./stream-source')
const cache = require('./cache')
const { validateForRuntime } = require('./config')

// Module-level Torrentio probe cache. Stream lists for an imdb id don't
// churn quickly (releases get uploaded over days, not seconds) — we
// safely cache for 1 hour to avoid hammering torrentio.strem.fun on
// every request. Bounded at 500 entries to prevent memory bloat.
const TORRENTIO_CACHE = new Map()  // canonicalId -> { ts, top: {filename, releaseName, infoHash} | null }
const TORRENTIO_TTL_MS = 60 * 60 * 1000
const TORRENTIO_MAX = 500

async function probeReleaseHint(parsed, userConfig, log) {
  const key = parsed.kind === 'series'
    ? `${parsed.imdbId}:${parsed.season}:${parsed.episode}`
    : parsed.imdbId
  const cached = TORRENTIO_CACHE.get(key)
  if (cached && Date.now() - cached.ts < TORRENTIO_TTL_MS) {
    return cached.top
  }
  try {
    const t0 = Date.now()
    const dispatcher = streamSourceDispatcher.buildDispatcher(userConfig)
    const res = await dispatcher.probeStreams({
      type: parsed.kind,
      imdbId: parsed.imdbId,
      season: parsed.season,
      episode: parsed.episode,
    })
    const top = res.streams[0] || null
    const summary = top
      ? {
          filename: top.filename,
          releaseName: top.releaseName,
          infoHash: top.infoHash,
          quality: top.quality,
          // directUrl is MediaFusion's debrid-resolved URL. When present,
          // we can skip the RD addMagnet/info/unrestrict flow entirely
          // for embedded extraction — just Range-fetch this URL.
          directUrl: top.directUrl || null,
          sourceUsed: res.sourceUsed,
        }
      : null
    if (TORRENTIO_CACHE.size >= TORRENTIO_MAX) {
      const firstKey = TORRENTIO_CACHE.keys().next().value
      TORRENTIO_CACHE.delete(firstKey)
    }
    TORRENTIO_CACHE.set(key, { ts: Date.now(), top: summary })
    const dt = Date.now() - t0
    if (summary) {
      log('STREAM_HINT', `${parsed.imdbId} -> "${summary.releaseName}" via ${summary.sourceUsed} (${summary.quality}, ${res.streams.length} streams, ${dt}ms, directUrl=${!!summary.directUrl})`)
    } else {
      log('STREAM_MISS', `${parsed.imdbId} -> no streams via ${JSON.stringify(res.tried)} (${dt}ms)`)
    }
    try {
      require('./error-log').recordInfo('stream-probe',
        summary
          ? `Top via ${summary.sourceUsed}: "${summary.releaseName}" (${summary.quality}, ${res.streams.length} streams, ${dt}ms${summary.directUrl ? ', has directUrl' : ''}) for ${key}`
          : `No streams found for ${key} — tried: ${(res.tried || []).map(t => `${t.source}=${t.reason}`).join(', ')} (${dt}ms)`,
        { key, top: summary, tried: res.tried, totalStreams: res.streams.length, latencyMs: dt })
    } catch (_) {}
    return summary
  } catch (err) {
    log('STREAM_PROBE_ERR', `${parsed.imdbId}: ${err.message}`)
    return null
  }
}

function parseStremioId(rawId) {
  if (!rawId || typeof rawId !== 'string') return null
  if (rawId.startsWith('kitsu:')) {
    const parts = rawId.split(':')
    return {
      kind: 'kitsu',
      kitsuId: parts[2],
      episode: parts[3] != null ? Number(parts[3]) : null,
      raw: rawId,
    }
  }
  const parts = rawId.split(':')
  const imdbId = parts[0]
  if (!/^tt\d+$/i.test(imdbId)) return null
  if (parts.length === 1) return { kind: 'movie', imdbId, raw: rawId }
  return {
    kind: 'series',
    imdbId,
    season: Number(parts[1]),
    episode: Number(parts[2]),
    raw: rawId,
  }
}

function ts() { return new Date().toISOString().replace('T', ' ').slice(0, 19) }
function log(tag, msg) { console.log(`[${ts()}] [${tag}] ${msg}`) }

// Display names per language. Stremio iOS falls back to "Unknown" when a
// `name` field is missing AND when the `lang` code isn't in its lookup
// table. Modern Stremio expects ISO 639-2/B 3-letter codes (e.g. "tur"
// not "tr"). We send both: 3-letter `lang` (correct per Stremio addon
// SDK) + explicit `name` (belt-and-braces for older clients).
const LANG_DISPLAY = {
  tr: 'Türkçe', en: 'English', es: 'Español', fr: 'Français',
  de: 'Deutsch', it: 'Italiano', pt: 'Português', ru: 'Русский',
  ja: '日本語', ko: '한국어', zh: '中文', ar: 'العربية',
  hi: 'हिन्दी', nl: 'Nederlands', pl: 'Polski', sv: 'Svenska',
  no: 'Norsk', da: 'Dansk', fi: 'Suomi', el: 'Ελληνικά',
  he: 'עברית', th: 'ไทย', vi: 'Tiếng Việt', id: 'Bahasa Indonesia',
  ro: 'Română', hu: 'Magyar', cs: 'Čeština', uk: 'Українська',
  bg: 'Български', hr: 'Hrvatski', sk: 'Slovenčina', sl: 'Slovenščina',
  sr: 'Srpski', fa: 'فارسی', ur: 'اردو', bn: 'বাংলা',
}

// ISO 639-1 (2-letter) → ISO 639-2/B (3-letter) for Stremio's lang field.
// Stremio addon SDK spec mandates 3-letter; iOS Stremio renders "Unknown"
// when given 2-letter codes that aren't in its tiny fallback table.
const LANG_ISO3 = {
  tr: 'tur', en: 'eng', es: 'spa', fr: 'fre', de: 'ger', it: 'ita',
  pt: 'por', ru: 'rus', ja: 'jpn', ko: 'kor', zh: 'chi', ar: 'ara',
  hi: 'hin', nl: 'dut', pl: 'pol', sv: 'swe', no: 'nor', da: 'dan',
  fi: 'fin', el: 'gre', he: 'heb', th: 'tha', vi: 'vie', id: 'ind',
  ro: 'rum', hu: 'hun', cs: 'cze', uk: 'ukr', bg: 'bul', hr: 'hrv',
  sk: 'slo', sl: 'slv', sr: 'srp', fa: 'per', ur: 'urd', bn: 'ben',
}

// Build a subtitle entry that Stremio (iOS / Android / Desktop / Web)
// will render with a proper language label. Three quirks handled:
//   1. lang: use ISO 639-2/B (3-letter) — Stremio's required format
//   2. name: explicit display string for clients that read it
//   3. Colons in id confuse iOS resolver — sanitize with underscores
function buildSubtitleEntry({ canonicalId, targetLang, url, suffix }) {
  const cleanId = String(canonicalId).replace(/:/g, '_')
  const displayName = LANG_DISPLAY[targetLang] || targetLang.toUpperCase()
  const langCode3 = LANG_ISO3[targetLang] || targetLang
  return {
    id: `smartsubs-${targetLang}-${cleanId}${suffix ? '-' + suffix : ''}`,
    url,
    lang: langCode3,
    name: suffix ? `${displayName} (AI · ${suffix})` : `${displayName} (AI)`,
  }
}

// Kitsu → IMDB mapping via the kitsu.io API.
// Anime addons (Torrentio, etc.) emit ids like "kitsu:anime:12345:3".
// Two-tier cache (Selin #2 fix): successful mappings stay forever; null
// (failed) mappings TTL out in 5 minutes so a transient kitsu.io outage
// doesn't poison the cache permanently.
const KITSU_CACHE = new Map() // kitsuId → { imdbId, type, negativeUntil? }
const KITSU_NEGATIVE_TTL_MS = 5 * 60 * 1000

async function mapKitsuToImdb(parsed) {
  const cacheKey = `${parsed.kitsuId}::${parsed.episode ?? ''}`
  const cached = KITSU_CACHE.get(cacheKey)
  if (cached) {
    if (cached.imdbId) {
      return { kind: 'series', imdbId: cached.imdbId, season: 1, episode: parsed.episode || 1, raw: parsed.raw }
    }
    // Negative cache — but only honored within the TTL window
    if (cached.negativeUntil && Date.now() < cached.negativeUntil) return null
    KITSU_CACHE.delete(cacheKey)  // stale negative; re-fetch
  }
  try {
    const { safeFetch } = require('./safe-fetch')
    const res = await safeFetch(`https://kitsu.io/api/edge/anime/${parsed.kitsuId}/mappings`, {
      headers: { 'Accept': 'application/vnd.api+json' },
    }, { provider: 'kitsu', timeoutMs: 8000 })
    if (!res.ok) {
      KITSU_CACHE.set(cacheKey, { negativeUntil: Date.now() + KITSU_NEGATIVE_TTL_MS })
      return null
    }
    const json = await res.json()
    const imdb = (json.data || []).find(m => m.attributes?.externalSite === 'imdb' || /imdb/i.test(m.attributes?.externalSite || ''))
    if (!imdb) {
      KITSU_CACHE.set(cacheKey, { negativeUntil: Date.now() + KITSU_NEGATIVE_TTL_MS })
      return null
    }
    const imdbRaw = imdb.attributes.externalId
    const imdbId = imdbRaw.startsWith('tt') ? imdbRaw : `tt${imdbRaw}`
    KITSU_CACHE.set(cacheKey, { imdbId, type: 'series' })
    return {
      kind: 'series',
      imdbId,
      season: 1,
      episode: parsed.episode || 1,
      raw: parsed.raw,
    }
  } catch (err) {
    log('KITSU_MAP_ERR', `${parsed.kitsuId}: ${err.message}`)
    KITSU_CACHE.set(cacheKey, { negativeUntil: Date.now() + KITSU_NEGATIVE_TTL_MS })
    return null
  }
}

function buildAddonForConfig(userConfig) {
  const v = validateForRuntime(userConfig)
  const targetLang = userConfig.targetLang || 'tr'
  const sourceLang = userConfig.sourceLang || 'en'

  // Per-config in-flight de-dupe. Lives in the closure so two users with
  // DIFFERENT credentials hitting the same imdb id don't accidentally share
  // a translation (Selin's finding #3 — cross-user leak fix).
  const inflight = new Map()

  // Cache fingerprint: when the user changes provider/model, old translations
  // become stale (Murat's finding #1). Embed the primary provider+model in
  // the cache key so model upgrades invalidate automatically.
  const cacheTag = (() => {
    const tx = userConfig._providers?.translation || {}
    for (const id of ['gemini', 'openai', 'anthropic', 'deepl', 'xai', 'deepseek', 'mistral', 'openrouter', 'cloudflare', 'gtranslate']) {
      if (tx[id]?.enabled) return `${id}_${(tx[id].model || '').replace(/[^a-zA-Z0-9]/g, '')}`
    }
    return 'gemini_' + (userConfig.geminiModel || 'default').replace(/[^a-zA-Z0-9]/g, '')
  })()

  // Build dispatchers lazily but ONCE. Single-source-of-truth for `ready`
  // (Selin's finding #1 — kill double-build).
  let tx = null
  function getTranslation() {
    if (!tx) tx = translationDispatcher.buildDispatcher(userConfig)
    return tx
  }
  let sub = null
  function getSubtitle() {
    if (!sub) sub = subtitleDispatcher.buildDispatcher(userConfig)
    return sub
  }

  const ready = v.ok && getTranslation().ready
  const errors = []
  if (!v.ok) errors.push(...v.errors)
  if (!getTranslation().ready) errors.push('Hiçbir translation provider enable/configured değil')

  async function handler({ type, id, extra, baseUrl }) {
    log('REQ', `${type} ${id} (target=${targetLang})`)

    // DIAGNOSE — Stremio addon SDK can pack sync-relevant metadata into
    // `extra`: videoHash (OpenSubtitles hash algorithm), videoSize, and
    // filename. We want to know which clients actually populate these so
    // we can switch to hash-based subtitle lookup for frame-accurate sync
    // (kullanıcı feedback: "debrid linkle tam match şekilde sync timecode
    // uymuyo kayma oluyo"). Log everything once, decide strategy after.
    if (extra && typeof extra === 'object' && Object.keys(extra).length > 0) {
      const sync = {}
      if (extra.videoHash) sync.hash = extra.videoHash
      if (extra.videoSize) sync.size = extra.videoSize
      if (extra.filename) sync.filename = extra.filename
      if (Object.keys(sync).length > 0) {
        log('REQ_SYNC_META', JSON.stringify(sync))
      }
      log('REQ_EXTRA', JSON.stringify(extra).slice(0, 500))
      // Also surface to /errors UI so the user can see hash availability
      // from their phone without trawling Render Dashboard logs.
      try {
        require('./error-log').recordInfo('sync-diag',
          Object.keys(sync).length > 0
            ? `Stremio sent SYNC META (hash=${!!extra.videoHash}, size=${!!extra.videoSize}, filename=${!!extra.filename}) for ${id}`
            : `Stremio sent extra but no sync fields for ${id}`,
          { type, id, extra })
      } catch (_) {}
    } else {
      log('REQ_EXTRA', 'empty')
      try {
        require('./error-log').recordInfo('sync-diag',
          `Stremio sent NO extra for ${id} — hash-based lookup not possible from this client`,
          { type, id })
      } catch (_) {}
    }

    if (!ready) {
      log('SKIP', `config invalid: ${errors.join(', ')}`)
      return { subtitles: [] }
    }

    let parsed = parseStremioId(id)
    if (!parsed) {
      log('SKIP', `unrecognized id format: ${id}`)
      return { subtitles: [] }
    }

    // Kitsu support: map kitsu anime id → IMDB via the kitsu.io public API
    // (Hira's finding #1 — anime workflow). If mapping fails we still try
    // the original id; some subtitle providers might index by kitsu id.
    if (parsed.kind === 'kitsu') {
      const mapped = await mapKitsuToImdb(parsed)
      if (!mapped) {
        log('SKIP', `kitsu mapping failed for ${id}`)
        return { subtitles: [] }
      }
      parsed = mapped
      log('KITSU_MAPPED', `${id} → ${parsed.imdbId} S${parsed.season || '-'}E${parsed.episode || '-'}`)
    }

    // Selin #1 fix: build a canonical cache id from the resolved parsed
    // shape, NOT the raw Stremio id. This way, a user requesting
    // "kitsu:anime:12345:3" and the same content via "tt5363088:1:3" share
    // the same cache entry. Cache/inflight keys both use this canonical id.
    const canonicalId = parsed.kind === 'series'
      ? `${parsed.imdbId}:${parsed.season ?? 1}:${parsed.episode ?? 1}`
      : parsed.imdbId

    // 1. Cache check (now keyed by canonical id + provider+model)
    if (await cache.existsInCache(canonicalId, targetLang, cacheTag)) {
      log('CACHE_HIT', canonicalId)
      return {
        subtitles: [buildSubtitleEntry({
          canonicalId, targetLang,
          url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, cacheTag),
        })],
        cacheMaxAge: 86400,
      }
    }

    // 2. De-dupe concurrent requests within THIS user's config closure.
    const inflightKey = `${canonicalId}::${targetLang}::${cacheTag}`
    if (inflight.has(inflightKey)) {
      log('DEDUP', `joining in-flight translation for ${inflightKey}`)
      try {
        const url = await inflight.get(inflightKey)
        return {
          subtitles: [buildSubtitleEntry({ canonicalId, targetLang, url })],
          cacheMaxAge: 86400,
        }
      } catch (_) {
        return { subtitles: [] }
      }
    }

    const promise = (async () => {
      // Day 2 fast-path: probe Torrentio for the top release of this
      // imdb id. Its filename is passed to subtitle providers as a hint
      // so they can prefer release-matched subs (kills the sync mismatch
      // between user's debrid file and a generic-popular subtitle).
      // Cached for 1h per imdb id; non-blocking on failure.
      //
      // Skipped when userConfig.releaseNameMatch === false (opt-out).
      let releaseHint = null
      if (userConfig.releaseNameMatch !== false) {
        releaseHint = await probeReleaseHint(parsed, userConfig, log)
      }
      const filenameHint = releaseHint?.filename || null
      const releaseName = releaseHint?.releaseName || null

      // 3a. SMART SKIP: try target-language fetch first. If a human-made
      // Turkish subtitle already exists at any provider, skip AI
      // translation entirely — saves cost + time AND quality is usually
      // higher than machine translation. SubMaker / Subtito pattern.
      // Opt-in via userConfig.smartSkipTranslation (default true).
      if (userConfig.smartSkipTranslation !== false && targetLang !== sourceLang) {
        try {
          log('SMART_SKIP_CHECK', `looking for existing ${targetLang} subtitle first`)
          const tgtSrt = await getSubtitle().fetchSubtitle({
            type: parsed.kind,
            imdbId: parsed.imdbId,
            season: parsed.season,
            episode: parsed.episode,
            hideSDH: userConfig.hideSDH !== false,
            sourceLang: targetLang,  // probe target language
            filenameHint, releaseName,
          })
          if (tgtSrt?.srtText) {
            log('SMART_SKIP_HIT', `found existing ${targetLang} sub from ${tgtSrt.source}${tgtSrt.releaseMatched ? ' (release-matched)' : ''} — skipping translation`)
            const outSrt = userConfig.forceSrtOutput !== false
              ? rebuildSrt(parseSrt(tgtSrt.srtText))  // normalize formatting
              : tgtSrt.srtText
            await cache.writeToCache(canonicalId, targetLang, outSrt, cacheTag)
            return cache.getCacheUrl(canonicalId, targetLang, baseUrl, cacheTag)
          }
          log('SMART_SKIP_MISS', `no existing ${targetLang} — proceeding with translation`)
        } catch (err) {
          log('SMART_SKIP_ERR', `${err.message} — falling back to translation`)
        }
      }

      // 3b. Fetch source subtitle from configured providers (in order, first
      //    one that returns content wins). Pass sourceLang so providers can
      //    request the right language (Hira's finding #2).
      log('FETCH', `${parsed.kind} ${parsed.imdbId} S${parsed.season || '-'}E${parsed.episode || '-'} sourceLang=${sourceLang}`)
      const enSrt = await getSubtitle().fetchSubtitle({
        type: parsed.kind,
        imdbId: parsed.imdbId,
        season: parsed.season,
        episode: parsed.episode,
        hideSDH: userConfig.hideSDH !== false,
        sourceLang,
        filenameHint, releaseName,
      })
      if (!enSrt) throw new Error('no_source')
      if (enSrt.releaseMatched) {
        log('RELEASE_MATCHED', `source sub matches release "${releaseHint?.releaseName?.slice(0, 60)}"`)
        try {
          require('./error-log').recordInfo('release-match',
            `Release-matched ${enSrt.source} sub found for ${canonicalId} — sync should be perfect`,
            { canonicalId, source: enSrt.source, release: releaseHint?.releaseName, tag: enSrt.meta?.releaseTagWanted })
        } catch (_) {}
      }

      // 4. Parse → translate → rebuild
      const blocks = parseSrt(enSrt.srtText)
      log('PARSED', `${blocks.length} blocks from ${enSrt.source}`)
      if (blocks.length === 0) throw new Error('empty_source')

      const t0 = Date.now()
      const translatedRaw = await getTranslation().translateBlocks(blocks, (done, total) => {
        if (done === total || done % 5 === 0) log('TRANSLATING', `${done}/${total} batches`)
      })

      // Dual-language mode: append the original line below the translation
      // in <font size="70%"> so language learners see both at once.
      const translated = userConfig.dualLanguageMode
        ? translatedRaw.map((b, i) => {
            const original = blocks[i]?.text
            if (!original || original === b.text) return b
            return { ...b, text: `${b.text}\n<font size="70%" color="#888888">${original}</font>` }
          })
        : translatedRaw
      const dt = ((Date.now() - t0) / 1000).toFixed(1)
      log('TRANSLATED', `${translated.length} blocks in ${dt}s`)

      const outSrt = rebuildSrt(translated)

      // CRITICAL: do NOT cache partial failures. Caching a broken
      // EN+TR mix means every subsequent request serves the SAME
      // broken file — user reopens the episode and sees half-English
      // forever. Instead serve the file for this request (so user
      // sees SOMETHING), but next request will be a cache miss and
      // trigger a fresh translation attempt — usually succeeds when
      // the rate-limit that caused the failure has passed.
      if (translated._partialFailure) {
        const pf = translated._partialFailure
        log('PARTIAL_FAILURE_NO_CACHE',
          `${pf.failedLines} lines stayed in source (${pf.failedBatches}/${pf.totalBatches} batches failed) — NOT caching, next request will retry`)
        try {
          const errorLog = require('./error-log')
          errorLog.recordWarning('translation', `Partial failure: ${pf.failedLines} lines untranslated for ${canonicalId}`, {
            canonicalId,
            failedLines: pf.failedLines,
            failedBatches: pf.failedBatches,
            totalBatches: pf.totalBatches,
          })
        } catch (_) {}
        // Serve via a one-shot path: write to a temp tag just for THIS
        // request's URL. Next request hits the canonical cacheTag,
        // misses, retranslates. Browser may cache the URL for 24h but
        // each fresh request from Stremio gets a fresh translation
        // (Stremio fetches the manifest each time, gets the new tag).
        const tempTag = cacheTag + '_partial_' + Date.now()
        await cache.writeToCache(canonicalId, targetLang, outSrt, tempTag)
        return cache.getCacheUrl(canonicalId, targetLang, baseUrl, tempTag)
      }

      // Healthy translation — cache it for future requests.
      await cache.writeToCache(canonicalId, targetLang, outSrt, cacheTag)
      log('CACHE_WRITE', cache.getCachePath(canonicalId, targetLang, cacheTag))
      return cache.getCacheUrl(canonicalId, targetLang, baseUrl, cacheTag)
    })()
    inflight.set(inflightKey, promise)

    try {
      const url = await promise
      log('DONE', `${canonicalId} → ${url}`)
      // Auto-prewarm next episode (TV series only). Fire-and-forget after
      // returning the response — user gets their subtitle immediately, and
      // by the time they finish this episode and click next, that next
      // episode's translation is already in cache. Inception-style movies
      // (no season:episode) are skipped — there's no "next" to prewarm.
      if (userConfig.autoPrewarmNext !== false &&
          parsed.kind === 'series' &&
          parsed.season != null && parsed.episode != null) {
        setImmediate(() => prewarmNextEpisode({
          parsed,
          targetLang,
          sourceLang,
          baseUrl,
          userConfig,
          log,
          getSubtitle,
          getTranslation,
          cacheTag,
        }).catch(err => log('PREWARM_ERR', err.message)))
      }
      return {
        subtitles: [buildSubtitleEntry({ canonicalId, targetLang, url })],
        cacheMaxAge: 86400,
      }
    } catch (err) {
      if (err.message === 'no_source') log('NO_SOURCE', id)
      else if (err.message === 'empty_source') log('EMPTY_SOURCE', id)
      else log('ERROR', `${id}: ${err.message}`)
      return { subtitles: [] }
    } finally {
      inflight.delete(inflightKey)
    }
  }

  return {
    handler,
    ready,
    errors,
    targetLang,
    sourceLang,
    // Expose the dispatcher so server.js can surface telemetry through
    // /api/translation-stats (Cenk's finding #4 — observability).
    get _dispatcher() { return getTranslation() },
  }
}

// Prewarm the next episode in the background. Same logic as the main
// handler but for nextEpisode = {imdbId, season, episode+1}. Skips if
// already cached. Won't fight the user's current request — runs async
// after the response is sent. AIO Subtitle PRO ergonomics.
async function prewarmNextEpisode({ parsed, targetLang, sourceLang, baseUrl, userConfig, log, getSubtitle, getTranslation, cacheTag }) {
  const cache = require('./cache')
  const { parseSrt, rebuildSrt } = require('./srt-parser')
  const nextEpisode = parsed.episode + 1
  const nextCanonicalId = `${parsed.imdbId}:${parsed.season}:${nextEpisode}`
  // Already cached? skip silently.
  if (await cache.existsInCache(nextCanonicalId, targetLang, cacheTag)) {
    log('PREWARM_HIT', `next episode S${parsed.season}E${nextEpisode} already cached`)
    return
  }
  log('PREWARM_START', `S${parsed.season}E${nextEpisode}`)
  try {
    // Probe Torrentio for the next episode's release filename. Same
    // 1h-TTL cache as the main path; usually a cache hit because the
    // previous episode just primed it.
    const nextParsed = { ...parsed, episode: nextEpisode }
    let nextHint = null
    if (userConfig.releaseNameMatch !== false) {
      nextHint = await probeReleaseHint(nextParsed, userConfig, log)
    }
    const filenameHint = nextHint?.filename || null
    const releaseName = nextHint?.releaseName || null

    // Smart Skip first
    if (userConfig.smartSkipTranslation !== false && targetLang !== sourceLang) {
      const tgtSrt = await getSubtitle().fetchSubtitle({
        type: 'series',
        imdbId: parsed.imdbId,
        season: parsed.season,
        episode: nextEpisode,
        hideSDH: userConfig.hideSDH !== false,
        sourceLang: targetLang,
        filenameHint, releaseName,
      })
      if (tgtSrt?.srtText) {
        const outSrt = userConfig.forceSrtOutput !== false
          ? rebuildSrt(parseSrt(tgtSrt.srtText))
          : tgtSrt.srtText
        await cache.writeToCache(nextCanonicalId, targetLang, outSrt, cacheTag)
        log('PREWARM_SMART_SKIP_HIT', `S${parsed.season}E${nextEpisode} pre-cached from ${tgtSrt.source}${tgtSrt.releaseMatched ? ' (release-matched)' : ''}`)
        return
      }
    }
    // Translation path
    const enSrt = await getSubtitle().fetchSubtitle({
      type: 'series',
      imdbId: parsed.imdbId,
      season: parsed.season,
      episode: nextEpisode,
      hideSDH: userConfig.hideSDH !== false,
      sourceLang,
      filenameHint, releaseName,
    })
    if (!enSrt?.srtText) {
      log('PREWARM_NO_SOURCE', `S${parsed.season}E${nextEpisode}`)
      return
    }
    const blocks = parseSrt(enSrt.srtText)
    if (blocks.length === 0) return
    const translatedRaw = await getTranslation().translateBlocks(blocks)
    const translated = userConfig.dualLanguageMode
      ? translatedRaw.map((b, i) => {
          const original = blocks[i]?.text
          if (!original || original === b.text) return b
          return { ...b, text: `${b.text}\n<font size="70%" color="#888888">${original}</font>` }
        })
      : translatedRaw
    // Don't cache partial-failure prewarms — same rule as the main
    // handler. A bad pre-cache would serve broken EN+TR mix when the
    // user clicks next episode.
    if (translated._partialFailure) {
      log('PREWARM_PARTIAL_SKIP',
        `S${parsed.season}E${nextEpisode}: ${translated._partialFailure.failedLines} lines failed, NOT pre-caching`)
      return
    }
    const outSrt = rebuildSrt(translated)
    await cache.writeToCache(nextCanonicalId, targetLang, outSrt, cacheTag)
    log('PREWARM_DONE', `S${parsed.season}E${nextEpisode} cached, ${blocks.length} blocks`)
  } catch (err) {
    log('PREWARM_FAIL', `S${parsed.season}E${nextEpisode}: ${err.message}`)
  }
}

module.exports = {
  buildAddonForConfig,
  parseStremioId,
  mapKitsuToImdb,
  _internal: { KITSU_CACHE, prewarmNextEpisode },
}
