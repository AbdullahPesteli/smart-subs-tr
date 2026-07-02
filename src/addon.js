'use strict'

const crypto = require('crypto')
const { parseSrt, rebuildSrt, repairTimingQC, stripDisplayTags, convertAssToSrt, repairTurkishMojibake, isGarbledSrt, detectBadTranslation } = require('./srt-parser')
const translationDispatcher = require('./translation')
const subtitleDispatcher = require('./subtitle')
const streamSourceDispatcher = require('./stream-source')
const cache = require('./cache')
const { validateForRuntime } = require('./config')

// === Day 3: Embedded subtitle extraction via Real-Debrid ===
//
// Module-level in-flight Map: keyed by canonical id, stores the in-flight
// Promise so that concurrent requests (different per-user closures or
// retries within the grace window) share the same extraction work. Lives
// at module scope because a torrent at a specific imdb id is a global
// resource, not per-user. v1 was a Set; we upgraded to Map so the main
// handler can `await` the same promise to get the result and decide
// whether to include the embedded variant in the response.
const EMBED_INFLIGHT = new Map()  // canonicalId → Promise<{ ok, embeddedTag } | null>

// Module-level dedup for prewarmNextEpisode. Audit 2026-07-02 (finding
// A5/#87): prewarm used to have ZERO dedup — it's now fired from multiple
// exit paths of the main handler (settled, grace-timeout, join-timeout,
// cache-hit), so two of those firing for the same next-episode within
// seconds of each other (a plausible race: original request settles right
// as a joining request's grace also times out) would both pass the
// existsInCache check before either write lands, running the full
// discovery+translation pipeline twice. Keyed by the NEXT episode's
// canonical id; a Set (not a Map of promises) is enough since callers
// don't need the result, only "is this already happening".
const PREWARM_INFLIGHT = new Set()

// Audit 2026-07-02 (finding F2): a single fresh episode open can fire UP TO
// FIVE independent translateBlocks() calls into the same rate-limited
// Gemini key pool with zero coordination between them: the live (user-
// waiting) translation, the #72 background refine polish, up to 2 alt-
// source translations, and the next-episode prewarm — each firing its own
// setImmediate the moment its trigger condition is met. On a free/shared
// Gemini key this can burn the RPM budget in one burst, throttling the
// SAME user's next request. This is a small bounded gate for the
// BACKGROUND jobs only (refine/alt/prewarm) — the live translation and
// embed extraction are NOT queued here, they stay full-priority.
const _bgTranslateQueue = []
let _bgTranslateActive = 0
const BG_TRANSLATE_CONCURRENCY = 2
function runBackgroundTranslate(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      _bgTranslateActive++
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        _bgTranslateActive--
        const next = _bgTranslateQueue.shift()
        if (next) next()
      })
    }
    if (_bgTranslateActive < BG_TRANSLATE_CONCURRENCY) run()
    else _bgTranslateQueue.push(run)
  })
}

// Grace window after catalog success during which we wait for embed
// extraction to complete so we can include it as a 2nd option in the
// same response. Beyond this, the request returns catalog-only and the
// embed continues in BG — landing in the embed cache for the next pick.
// 15s is enough for tiny MKVs (anime, low-bitrate web rips ~300-700MB
// at ~10MB/s RD CDN); larger files (1.5GB+ episode, 4K REMUX) consistently
// exceed it and become "next request" embeds.
// How long to wait for embed extraction to land inline before returning
// the response with a "hazırlanıyor" placeholder (extraction continues in
// BG, lands in cache for the next picker open). Lowered 15s → 6s: beta-
// test found cold requests taking 40s because TRANSLATION_GRACE (25s) and
// EMBED_GRACE (15s) stacked sequentially. Embed is ALWAYS cached for the
// next open regardless, so a long inline wait just makes the first
// response feel broken. 6s catches fast cross-user cache hits without
// holding the response hostage to a full extraction.
const EMBED_GRACE_MS = 6_000

// When catalog returns NO source at all (no_source / empty_source), we
// wait LONGER for embed as a last-resort save. Worth the longer wait
// since the user would otherwise see an empty subtitle picker.
// Audit 2026-07-02 (finding A3): this used to be 60s — double Stremio/
// Omni's ~30s client timeout, meaning the wait itself guaranteed an empty
// picker on the exact path it was meant to save. Lowered to a sane ceiling;
// the actual per-request wait is further capped by RESPONSE_DEADLINE_MS
// below (remaining budget from request start), whichever is smaller.
const EMBED_FALLBACK_MS = 15_000

// Hard ceiling on how long the WHOLE handler may spend before it must
// return something (even a placeholder) — set comfortably under Stremio/
// Omni's ~30s client-side cutoff (empirically confirmed live: a fresh,
// uncached episode that took longer than this produced an EMPTY picker,
// not a slow one — the client had already given up and rendered nothing).
// Every unbounded/long await introduced late in the pipeline (speculative
// cross-user probe, last-hope embed wait, etc.) must respect the REMAINING
// budget computed from the request's t0, not its own fixed timeout, or the
// two can stack past the cutoff even though each looks safe in isolation.
const RESPONSE_DEADLINE_MS = 20_000

// Budget for the speculative cross-user stream-probe that runs BEFORE any
// grace window (see "SPECULATIVE CROSS-USER HASH CACHE HIT" below). This
// probe fans out to up to 3 stream sources SERIALLY (AIOStreams 15s +
// MediaFusion 15s + Torrentio 12s in the worst case, ~42s total) — left
// unbounded, it alone could exceed RESPONSE_DEADLINE_MS before any other
// stage of the handler even runs. It's a pure optimization (promotes an
// already-shared cross-user cache hit) — if it doesn't resolve fast, the
// normal extraction pipeline still runs and will find/cache it eventually
// for the NEXT request. The underlying probe keeps running in the
// background after we stop awaiting it (Node doesn't cancel promises),
// so a slow-but-eventually-successful probe still warms TORRENTIO_CACHE.
const SPECULATIVE_PROBE_BUDGET_MS = 2_000

// Race a promise against a timeout that resolves to null. Used so the
// main handler can opportunistically wait for embed without ever
// throwing or holding the response forever. Also swallows promise
// rejections — callers get a clean `value | null`.
function raceWithTimeout(promise, timeoutMs) {
  if (!promise || typeof promise.then !== 'function') return Promise.resolve(null)
  return Promise.race([
    promise.catch(() => null),
    new Promise(resolve => setTimeout(() => resolve(null), timeoutMs)),
  ])
}

// Settle-or-timeout: like raceWithTimeout but distinguishes between
// "promise settled (value)", "promise rejected (error)", and "timeout
// fired (promise still pending)". Needed by the main subtitle handler
// so we can keep a still-running translation alive in the inflight
// map when we time out and return a placeholder.
//
// Returns: { kind: 'settled', value } | { kind: 'rejected', error } | { kind: 'timeout' }
function settleOrTimeout(promise, timeoutMs) {
  let timer
  return Promise.race([
    promise.then(value => ({ kind: 'settled', value }),
                 error => ({ kind: 'rejected', error })),
    new Promise(resolve => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
    }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
}

// How long the synchronous subtitle response holds before falling back
// to a 'translating' placeholder. Lowered 25s → 12s: beta-test found
// cold-miss requests left the picker EMPTY for 8-34s with no feedback,
// looking broken. Most catalog/smart-skip hits return in 1-5s (real
// sub); only the slower AI-translation path approaches the old 25s. At
// 12s we surface a visible "⏳ çevriliyor" placeholder entry well before
// Stremio's ~30s subtitle timeout, the translation finishes in BG, and
// the user's next picker open serves the real entry. Visible-progress
// beats a long silent spinner.
const TRANSLATION_GRACE_MS = 12_000

// Source-language fallback chain — when the user's configured sourceLang
// (typically 'en') has NO subtitle anywhere in the catalog, we try these
// langs in order. First non-empty hit wins; result is translated to the
// target language by AI (which translates from any common source lang
// equally well). Critical for niche content: a French indie, a Japanese
// anime OVA, or a Korean B-tier drama often has subtitles in its NATIVE
// language even when EN doesn't exist. User reported "I open lesser-
// known stuff and nothing comes back" — this fixes that case.
//
// User's configured sourceLang is tried first regardless of position
// here, then the rest of the chain (de-duped against it).
const SOURCE_LANG_FALLBACK_CHAIN = ['en', 'ja', 'es', 'fr', 'de', 'it', 'pt', 'ru', 'ko', 'zh', 'ar']

// Cinemeta-based content-origin detector. Lets us reorder the fallback
// chain intelligently: anime → try JA before/with EN; K-drama → KO
// alongside; Korean cinema → KO+EN parallel. Without this, every anime
// pays the "EN miss → wait → JA" tax on first request.
//
// Cache: 7-day TTL because metadata (genre / country / language) doesn't
// change for a given title. LRU bounded at 5000 entries.
const CONTENT_META_CACHE = new Map()  // imdbId → { isAnime, origLang, ts }
const CONTENT_META_TTL_MS = 7 * 24 * 60 * 60 * 1000
const CONTENT_META_MAX = 5000

async function detectContentOrigin(parsed) {
  const cacheKey = parsed.imdbId
  const cached = CONTENT_META_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.ts < CONTENT_META_TTL_MS) return cached

  // Defaults — used when cinemeta unreachable so callers can still proceed
  let result = {
    isAnime: false,
    origLang: 'en',
    tmdbId: null,        // moviedb_id from cinemeta (TMDB), used by OpenSubtitles + SubDL
    tvdbId: null,        // tvdb_id from cinemeta, fallback metadata source
    canonicalImdbId: null, // cinemeta's view of the imdb id — may differ from Stremio's
    name: null,
    year: null,
    // Anime-only enrichment from Jikan/AniList — populated when Cinemeta
    // returns empty for a niche/cult anime AND the secondary lookup hits.
    // Provides alternate titles (English/Romanji/Japanese) that subtitle
    // providers like Jimaku/Kitsunekko index by.
    animeMeta: null,
    nameHints: [],       // ordered title candidates for provider searches
    cinemetaResolved: false,  // true once Cinemeta returns a named meta
    ts: Date.now(),
  }
  let cinemetaResolved = false
  try {
    const { safeFetch } = require('./safe-fetch')
    const primaryType = parsed.kind === 'movie' ? 'movie' : 'series'
    // B-fix: try the primary type first, then the OTHER type as fallback.
    // tvdb-less OVAs / mini-anime / specials are often catalogued as
    // movies in Cinemeta even when Stremio requests them as series
    // episodes (tt…:1:1). Without this, origin.name stays null, anime
    // enrichment + nameHints never fire, and per-episode coverage drops
    // to placeholder-only while the base id works. Trying both types
    // costs one extra cheap GET only when the first is empty.
    const types = primaryType === 'series' ? ['series', 'movie'] : ['movie', 'series']
    let m = null
    for (const type of types) {
      const res = await safeFetch(
        `https://v3-cinemeta.strem.io/meta/${type}/${encodeURIComponent(parsed.imdbId)}.json`,
        { headers: { Accept: 'application/json' } },
        { provider: 'cinemeta', timeoutMs: 4000, allowAnyPublicHost: true }
      ).catch(() => null)
      if (res && res.ok) {
        const json = await res.json().catch(() => null)
        if (json?.meta?.name) { m = json.meta; cinemetaResolved = true; break }
      }
    }
    if (m) {
      const genres = (m.genres || []).map(g => String(g).toLowerCase())
      const country = String(m.country || '').toLowerCase()
      const langField = String(m.language || '').toLowerCase()
      // Anime detection — animation genre AND japanese origin
      const isAnime = genres.includes('animation') && (
        country.includes('japan') || langField.includes('japan') || langField.startsWith('ja')
      )
      // Original spoken language (2-letter ISO 639-1, best-effort)
      let origLang = 'en'
      if (langField.startsWith('jap')) origLang = 'ja'
      else if (langField.startsWith('kor')) origLang = 'ko'
      else if (langField.startsWith('span')) origLang = 'es'
      else if (langField.startsWith('chin') || langField.startsWith('mand')) origLang = 'zh'
      else if (langField.startsWith('fren')) origLang = 'fr'
      else if (langField.startsWith('ger')) origLang = 'de'
      else if (langField.startsWith('ita')) origLang = 'it'
      else if (langField.startsWith('por')) origLang = 'pt'
      else if (langField.startsWith('rus')) origLang = 'ru'
      else if (langField.startsWith('ara')) origLang = 'ar'
      else if (country.includes('japan')) origLang = 'ja'
      else if (country.includes('korea')) origLang = 'ko'
      else if (country.includes('china') || country.includes('taiwan')) origLang = 'zh'

      // External IDs — Cinemeta exposes moviedb_id (TMDB) and tvdb_id which
      // OpenSubtitles V1 and SubDL both accept as alternates to imdb_id.
      // When IMDB id is wrong (Stremio metadata bug), querying with TMDB
      // often resolves the correct content. Cost: 0 — these are already
      // in the cinemeta response we're fetching anyway.
      const tmdbId = m.moviedb_id ? String(m.moviedb_id) : null
      const tvdbId = m.tvdb_id ? String(m.tvdb_id) : null
      const canonicalImdbId = m.imdb_id || m.id || null

      result = {
        isAnime, origLang, tmdbId, tvdbId, canonicalImdbId,
        name: m.name || null, year: m.year || m.releaseInfo || null,
        animeMeta: null, nameHints: [],
        cinemetaResolved: true,
        ts: Date.now(),
      }
    }
  } catch (_) { /* keep default */ }
  // Flag whether Cinemeta knew this title at all (either type). Used by
  // the source-lang fallback chain to decide whether the expensive wide
  // fan-out is worth it: Cinemeta is broad, so a title it doesn't know is
  // usually brand-new or nonexistent — both unlikely to have obscure-lang
  // subs, so we skip STAGE 2 and fail fast instead of burning ~13s.
  result.cinemetaResolved = result.cinemetaResolved || cinemetaResolved

  // Anime metadata enrichment — Jikan + AniList by NAME. Fires when:
  //   - Cinemeta detected anime (genre/country) AND we have a name
  //   - We don't already have all alt-titles (would be redundant)
  //
  // We REQUIRE a name to search by because Jikan/AniList don't support
  // IMDB → MAL direct lookup. Without a name, we'd silently fabricate
  // false-positive matches (the Cowboy-Bebop-from-Jikan bug). Cinemeta-
  // empty cases skip this enrichment but get other fallbacks (smart-skip
  // via embed extraction, source-lang chain).
  //
  // ~1-2s additional latency, but origin promise is background-fired by
  // the main handler so it doesn't block the common path.
  const needsAnimeFallback = !!result.name && (result.isAnime || result.origLang === 'ja')
  if (needsAnimeFallback) {
    try {
      const animeMeta = require('./anime-meta')
      const anime = await animeMeta.resolveAnimeMeta(parsed.imdbId, {
        name: result.name,
        year: typeof result.year === 'string' ? parseInt(result.year, 10) : result.year,
      })
      if (anime) {
        // Sanity check — fuzzy-match the returned title against our
        // input name. If Jikan/AniList returned a totally different
        // anime (rare but possible for very short titles), drop it
        // rather than pollute nameHints with wrong data.
        const inputNorm = String(result.name).toLowerCase().replace(/[^a-z0-9]/g, '')
        const animeNorm = String(anime.title || anime.englishTitle || '').toLowerCase().replace(/[^a-z0-9]/g, '')
        const matchScore = animeNorm.includes(inputNorm) || inputNorm.includes(animeNorm)
        if (matchScore) {
          result.animeMeta = anime
          result.nameHints = animeMeta.buildNameHints(anime)
          result.isAnime = true
          if (!result.year && anime.year) result.year = anime.year
        }
      }
    } catch (_) { /* anime meta is best-effort; never breaks the request */ }
  }

  if (CONTENT_META_CACHE.size >= CONTENT_META_MAX) {
    CONTENT_META_CACHE.delete(CONTENT_META_CACHE.keys().next().value)
  }
  CONTENT_META_CACHE.set(cacheKey, result)
  return result
}

// Anime fansub torrents are named by romaji/native title — "[SubsPlease] Spy
// x Family", "[Erai-raws] Sousou no Frieren" — NOT the canonical English
// Cinemeta title the RD matcher searches by. So findTorrentForImdb can't see
// the file the user is literally watching → "RD'de bulamadım" / embed
// no_torrent even though the episode is right there in their library. This
// returns the series' alternate-title norms (English / romaji / native /
// synonyms) so the matcher can OR-match ANY of them. detectContentOrigin is
// memoized by imdbId (CONTENT_META_CACHE), so once origin has resolved for the
// request this is ~free. Drops ultra-short norms (<4 chars — match too
// liberally) and de-dups. Returns [] for non-anime (nameHints stays empty).
async function rdMatchTitleNorms(parsed) {
  try {
    const origin = await detectContentOrigin(parsed)
    const hints = origin && Array.isArray(origin.nameHints) ? origin.nameHints : []
    if (hints.length === 0) return []
    const { normalizeTitle } = require('./debrid/torrent-matcher')
    const norms = hints.map(normalizeTitle).filter(n => n && n.length >= 4)
    return [...new Set(norms)]
  } catch (_) { return [] }
}

// Sticky source-lang hit cache — remembers which language successfully
// returned subs for a given imdb id so subsequent picker opens skip the
// expensive fan-out fallback. Critical for rate-limit defense: a single
// imdb id might get 10 picker opens across a viewing session; without
// this cache, EACH open would re-fan-out across 11 langs × 6 providers.
//
// HIT TTL  : 7 days (provider catalog rarely shrinks)
// MISS TTL : 30 min (new uploads might land; retry conservatively)
const SOURCE_LANG_HINT_CACHE = new Map()  // imdbId → {lang, source, ts, isHit}
const SOURCE_LANG_HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const SOURCE_LANG_MISS_TTL_MS = 30 * 60 * 1000
const SOURCE_LANG_HINT_MAX = 5000

function getSourceLangHint(imdbId) {
  const e = SOURCE_LANG_HINT_CACHE.get(imdbId)
  if (!e) return null
  const ttl = e.isHit ? SOURCE_LANG_HIT_TTL_MS : SOURCE_LANG_MISS_TTL_MS
  if (Date.now() - e.ts > ttl) {
    SOURCE_LANG_HINT_CACHE.delete(imdbId)
    return null
  }
  return e
}
function setSourceLangHint(imdbId, isHit, lang, source) {
  if (SOURCE_LANG_HINT_CACHE.size >= SOURCE_LANG_HINT_MAX) {
    SOURCE_LANG_HINT_CACHE.delete(SOURCE_LANG_HINT_CACHE.keys().next().value)
  }
  SOURCE_LANG_HINT_CACHE.set(imdbId, { isHit, lang: lang || null, source: source || null, ts: Date.now() })
}

// Wave batching for the parallel fallback — caps concurrent API calls
// to enabled subtitle providers. With 6 enabled providers, BATCH_SIZE=3
// keeps peak in-flight at 18 (3 langs × 6 providers within each lang's
// fetchSubtitle). Adjusts dynamically if user has fewer providers.
const FALLBACK_BATCH_SIZE = 3

// === OpenSubtitles hash-based lookup ===
//
// Hash is the killer feature behind opensubtitles PRO's "always-finds-it"
// reputation. We Range-fetch first+last 64KB of the user's RD direct URL,
// compute the 64-bit OpenSubtitles hash, pass it as `moviehash` to the
// V1 search → perfect-sync result, even when imdb id is wrong/missing
// (Saltburn→Re Zero mapping bug class).
//
// Hash cache: keyed by infohash:fileIdx (same key the embed cache uses)
// so a single hash compute serves all users sharing the same content.
// 30-day TTL: hash is derived from file BYTES which never change.
const RD_HASH_CACHE = new Map()  // `${infohash}:${fileIdx}` → {hash, size, ts}
const RD_HASH_TTL_MS = 30 * 24 * 60 * 60 * 1000
const RD_HASH_CACHE_MAX = 5000

// Compute OpenSubtitles 64-bit hash from the user's RD direct URL.
// Returns:
//   { hash, size, fromCache } on success
//   null when RD isn't configured / torrent miss / hash compute fails
// Never throws. Fire-and-forget safe.
async function resolveRdHash(parsed, userConfig, log) {
  if (!userConfig.realDebrid?.enabled || !userConfig.realDebrid?.token) return null
  try {
    const matcher = require('./debrid/torrent-matcher')
    const rd = require('./debrid/realdebrid')
    const osHash = require('./opensubtitles-hash')

    const extraTitleNorms = await rdMatchTitleNorms(parsed)
    const found = await matcher.findTorrentForImdb(userConfig.realDebrid.token, {
      imdbId: parsed.imdbId, season: parsed.season, episode: parsed.episode,
      kind: parsed.kind, extraTitleNorms,
    })
    if (!found?.torrent?.hash) {
      log('HASH_NO_TORRENT', `${parsed.imdbId}: ${found?.error || 'no match'}`)
      return null
    }
    const infoHash = found.torrent.hash.toLowerCase()

    // Get torrent info → pick video file → derive fileIdx for cache key
    let info = await rd.getTorrentInfo(userConfig.realDebrid.token, found.torrent.id)
    if (!info.links || info.links.length === 0) {
      try { await rd.selectFiles(userConfig.realDebrid.token, found.torrent.id, 'all') } catch (_) {}
      info = await rd.getTorrentInfo(userConfig.realDebrid.token, found.torrent.id)
    }
    if (!Array.isArray(info.links) || info.links.length === 0) {
      log('HASH_NO_LINKS', `${parsed.imdbId}: torrent not ready, status=${info.status}`)
      return null
    }
    const selected = (info.files || []).filter(f => f.selected)
    const videos = selected
      .filter(f => /\.(mkv|mp4|avi|m4v|webm)$/i.test(f.path))
    if (videos.length === 0) return null
    const pathSorted = selected.slice().sort((a, b) => String(a.path).localeCompare(String(b.path)))
    // Honor matcher's batch-detected fileIdx (Phase 2 result) so hash
    // computation targets the correct episode in a batch. Falls back to
    // "largest video" heuristic for single-file torrents.
    let chosen, fileIdx
    if (found.matchedFileIdx != null && found.matchedFileIdx >= 0) {
      const targetFile = (found.torrent.files || [])[found.matchedFileIdx]
      if (targetFile) {
        const idxInSelected = pathSorted.findIndex(f => f.id === targetFile.id)
        if (idxInSelected >= 0) {
          chosen = pathSorted[idxInSelected]
          fileIdx = idxInSelected
        }
      }
    }
    if (!chosen) {
      chosen = videos.slice().sort((a, b) => (b.bytes || 0) - (a.bytes || 0))[0]
      fileIdx = Math.max(0, pathSorted.findIndex(f => f.id === chosen.id))
    }

    // Sticky cache check — same bytes, same hash, forever (30d TTL)
    const cacheKey = `${infoHash}:${fileIdx}`
    const cached = RD_HASH_CACHE.get(cacheKey)
    if (cached && Date.now() - cached.ts < RD_HASH_TTL_MS) {
      log('HASH_CACHE_HIT', `${cacheKey} → ${cached.hash}`)
      return { hash: cached.hash, size: cached.size, fromCache: true }
    }

    // Cache miss — unrestrict link + compute hash
    const debridLink = info.links[fileIdx] || info.links[0]
    const unrestricted = await rd.unrestrictLink(userConfig.realDebrid.token, debridLink)
    if (!unrestricted?.download) {
      log('HASH_UNRESTRICT_FAIL', `${parsed.imdbId}`)
      return null
    }
    const fileSize = Number(unrestricted.filesize || chosen.bytes || 0)
    const result = await osHash.computeOpenSubtitlesHash(unrestricted.download, {
      knownSize: fileSize > 0 ? fileSize : undefined,
    })
    if (RD_HASH_CACHE.size >= RD_HASH_CACHE_MAX) {
      RD_HASH_CACHE.delete(RD_HASH_CACHE.keys().next().value)
    }
    RD_HASH_CACHE.set(cacheKey, { hash: result.hash, size: result.size, ts: Date.now() })
    log('HASH_COMPUTED', `${cacheKey} → ${result.hash} (${result.elapsedMs}ms, ${result.bytesDownloaded} bytes downloaded)`)
    try {
      require('./error-log').recordInfo('os-hash',
        `Computed OpenSubtitles hash for ${parsed.imdbId} (infohash ${infoHash.slice(0, 12)}…): ${result.hash} in ${result.elapsedMs}ms`,
        { imdbId: parsed.imdbId, infoHash, fileIdx, hash: result.hash, size: result.size })
    } catch (_) {}
    return { hash: result.hash, size: result.size, fromCache: false }
  } catch (err) {
    log('HASH_FAIL', `${parsed.imdbId}: ${err.message}`)
    return null
  }
}

// Resolve the Real-Debrid DIRECT CDN URL for the EXACT file the user is playing.
//
// WHY: the aiostreams/MediaFusion playback URL is a PROXY — proven live to stall
// ffmpeg's Range-seek probe (30s, zero output), while RD's own CDN link IS
// Range-friendly (the main path reading via RD got all the way to "stream 102").
//
// We look the torrent up by EXACT infohash (the file is unrestricted through the
// user's own RD, so it IS in their library). NOT an imdb re-match — that picks a
// sibling release whose hash differs and whose subtitle timing would desync. The
// outcome is recorded to the diag ring so the proxy-vs-CDN decision is visible.
//
// Returns the RD `.download` URL, or null (caller falls back to the proxy URL).
async function resolveRdDirectUrl(parsed, userConfig, infoHash, fileIdx, log) {
  const token = userConfig?.realDebrid?.token
  if (!token || !infoHash) return null
  const errLog = (() => { try { return require('./error-log') } catch { return null } })()
  const want = String(infoHash).toLowerCase()
  const note = (reason, msg) => { try { errLog?.recordInfo('rd-direct', msg, { infoHash: want, reason }) } catch (_) {} }
  try {
    const rd = require('./debrid/realdebrid')
    const torrents = await rd.listAllTorrents(token).catch(() => null)
    if (!Array.isArray(torrents)) { note('list_failed', 'RD-direct: could not list RD torrents → proxy fallback'); return null }
    const t = torrents.find(x => String(x.hash || '').toLowerCase() === want)
    if (!t?.id) {
      log('RD_DIRECT_NOT_IN_LIBRARY', `${want.slice(0, 8)}… absent (${torrents.length} torrents)`)
      note('not_in_library', `RD-direct: infohash ${want.slice(0, 8)}… NOT in RD library (${torrents.length} torrents) → proxy fallback`)
      return null
    }
    let info = await rd.getTorrentInfo(token, t.id)
    if (!Array.isArray(info.links) || info.links.length === 0) {
      try { await rd.selectFiles(token, t.id, 'all') } catch (_) {}
      info = await rd.getTorrentInfo(token, t.id)
    }
    if (!Array.isArray(info.links) || info.links.length === 0) { note('no_links', `RD-direct: torrent present but no links (status=${info.status})`); return null }
    // Map fileIdx → link. RD links[] aligns with SELECTED files in path-sorted
    // order. Clamp; if that index isn't a video, fall back to the largest video.
    const selected = (info.files || []).filter(f => f.selected)
    const pathSorted = selected.slice().sort((a, b) => String(a.path).localeCompare(String(b.path)))
    let linkIdx = (fileIdx != null && fileIdx >= 0 && fileIdx < info.links.length) ? fileIdx : 0
    const at = pathSorted[linkIdx]
    if (!at || !/\.(mkv|mp4|avi|m4v|webm)$/i.test(at.path || '')) {
      const vids = selected.filter(f => /\.(mkv|mp4|avi|m4v|webm)$/i.test(f.path)).sort((a, b) => (b.bytes || 0) - (a.bytes || 0))
      const i = vids[0] ? pathSorted.findIndex(f => f.id === vids[0].id) : -1
      if (i >= 0) linkIdx = i
    }
    const debridLink = info.links[linkIdx] || info.links[0]
    const unr = await rd.unrestrictLink(token, debridLink)
    if (!unr?.download) { note('unrestrict_fail', 'RD-direct: unrestrict returned no download URL'); return null }
    if (unr.filename && !/\.(mkv|mp4|avi|m4v|webm)$/i.test(unr.filename)) { note('not_video', `RD-direct: picked non-video ${unr.filename} → skip`); return null }
    const host = (() => { try { return new URL(unr.download).host } catch { return 'rd-cdn' } })()
    log('RD_DIRECT_OK', `${unr.filename || '?'} → ${host}`)
    note('ok', `RD-direct OK: ${unr.filename || '?'} → ${host} (Range-friendly, bypassing the proxy)`)
    return unr.download
  } catch (err) {
    note('error', `RD-direct error: ${err.message}`)
    return null
  }
}

// === Off-box heavy-file extraction: ENQUEUE (+ optional instant dispatch) ===
// When the free-tier box can't extract a heavy MKV (100+ stream fansub → ffmpeg
// seek-probe timeout), hand the job to a GitHub Actions worker (2-core) that
// downloads + mkvextract's it and POSTs the raw sub to /api/embed/ingest; the
// next open then translates + caches it.
//
// We ENQUEUE the job to Upstash (resolving a fresh, Range-friendly RD CDN URL —
// NEVER the RD token). The worker drains this queue on a schedule (and can be
// kicked manually via `gh workflow run`), so NO GitHub PAT is required. If
// GH_DISPATCH_TOKEN *is* set, we ALSO fire an instant repository_dispatch for a
// faster turnaround. Either way it's fire-and-forget + fully fail-safe.
const WORKER_GH_REPO = process.env.GH_REPO || 'AbdullahPesteli/smart-subs-tr'
const WORKER_REDISPATCH_MS = 6 * 60 * 60 * 1000   // don't re-queue the same file within 6h
const EMBED_QUEUE_KEY = 'embed:queue'
const _workerDispatchedAt = new Map()             // infohash → ts (in-memory dedup)
async function maybeDispatchWorker({ parsed, userConfig, log }, canonicalId, infoHash, fileIdx, sourceLang, cacheTag, opts) {
  // Every early return is made OBSERVABLE (metric + info breadcrumb) — the whole
  // reason the 23:30 "queue stayed empty" incident took an evidence-by-absence
  // diagnosis is that these skips were silent. Now the next time the queue looks
  // empty, /api/metrics names the reason in one glance.
  const skip = (why, msg) => {
    bumpMetric(`worker_dispatch_skip_${why}`)
    log?.('WORKER_DISPATCH_SKIP', `${canonicalId}: ${msg}`)
    try { require('./error-log').recordInfo('worker-dispatch', `Skipped off-box dispatch for ${canonicalId}: ${msg}`, { canonicalId, reason: why }) } catch (_) {}
  }
  if (!infoHash) { skip('no_infohash', 'no infohash on this candidate (probe hint nullable) — cannot key the worker job'); return }
  const key = String(infoHash).toLowerCase()
  // Audit 2026-07-02 (finding C7): the dedup map + queue HSET field used to
  // be keyed by infohash ALONE — for a season-pack batch, two DIFFERENT
  // episodes share one infohash but need INDEPENDENT worker jobs (different
  // fileIdx). The old key meant: episode 5 fails and enqueues → episode 6
  // fails 10 minutes later, same infohash → dedup_6h skips it entirely
  // (never reaches the worker), AND even outside the dedup window the HSET
  // would use the same hash field, so episode 5's still-pending job record
  // gets silently overwritten by episode 6's before the worker ever drains
  // it. Fold fileIdx into the key so sibling episodes get independent jobs.
  const dedupKey = `${key}:${fileIdx ?? 0}`
  const last = _workerDispatchedAt.get(dedupKey)
  if (last && Date.now() - last < WORKER_REDISPATCH_MS) { skip('dedup_6h', 'already dispatched within the 6h window'); return }
  // Audit 2026-07-02 (finding C12): claim the dedup slot HERE, synchronously,
  // BEFORE the awaits below — the old code only set _workerDispatchedAt
  // AFTER resolveRdDirectUrl (a real network round-trip), leaving a TOCTOU
  // window where two near-simultaneous failures for the same file (e.g. two
  // parallel candidate extractions both fail around the same moment) both
  // pass the dedup_6h check, both do the expensive lookup, and both enqueue
  // — the worker downloads and mkvextracts the same MKV twice. Roll back
  // (delete) if we bail out before actually enqueuing, so a genuine
  // no-cdn-url failure doesn't block a LEGITIMATE retry for the rest of the
  // 6h window.
  _workerDispatchedAt.set(dedupKey, Date.now())
  // Audit 2026-07-02 (finding F1): this Map never shrank — every dispatched
  // job's entry lived forever even long after its 6h dedup window meant
  // anything, a slow unbounded leak on the keepalive-24/7 process. Sweep
  // stale entries opportunistically on write (cheap: this function already
  // isn't hot-path, and the map stays small in practice — no need for a
  // separate timer).
  if (_workerDispatchedAt.size > 500) {
    const staleCutoff = Date.now() - WORKER_REDISPATCH_MS
    for (const [k, ts] of _workerDispatchedAt) {
      if (ts < staleCutoff) _workerDispatchedAt.delete(k)
    }
  }
  // Already have a worker-extracted raw sub for this file? Nothing to do.
  try {
    if (await cache.readFromHashCache(infoHash, fileIdx, sourceLang, 'rawworker')) {
      skip('rawworker_present', 'worker already delivered a raw sub for this file')
      return
    }
  } catch (_) {}
  // Prefer a caller-supplied fresh CDN URL (main-path failure already has one) —
  // saves a listAllTorrents round-trip on the keep-warm box.
  let cdnUrl = opts?.knownCdnUrl || null
  if (!cdnUrl) { try { cdnUrl = await resolveRdDirectUrl(parsed, userConfig, infoHash, fileIdx, log) } catch (_) {} }
  if (!cdnUrl) {
    _workerDispatchedAt.delete(dedupKey)
    skip('no_cdn_url', 'no RD CDN url to hand the worker')
    return
  }
  const payload = { cdnUrl, canonicalId, cacheTag, fileIdx: fileIdx ?? 0, lang: sourceLang || 'eng', infohash: key, ts: Date.now() }
  // 1) ENQUEUE (no PAT needed) — the scheduled/manual worker drains this.
  try {
    const u = require('./store/upstash')
    if (u.isConfigured()) {
      // Audit 2026-07-02 (finding C7): HSET field is `dedupKey` (infohash +
      // fileIdx), not bare infohash — see the dedup fix above. server.js's
      // /api/embed/ingest HDEL must use the SAME composite key to dequeue
      // the right job (kept in sync there).
      await u.command(['HSET', EMBED_QUEUE_KEY, dedupKey, JSON.stringify(payload)])
      await u.command(['EXPIRE', EMBED_QUEUE_KEY, String(24 * 3600)])
      // (dedup slot already claimed synchronously above — finding C12)
      bumpMetric('worker_enqueued')
      log?.('WORKER_ENQUEUED', `${canonicalId}: queued for off-box MKV extraction`)
      try { require('./error-log').recordInfo('embed-worker', `Queued ${canonicalId} (${key.slice(0, 8)}…) for off-box MKV extraction — worker will deliver the sub shortly`, { canonicalId, infoHash: key }) } catch (_) {}
    }
  } catch (e) { log?.('WORKER_ENQUEUE_ERR', e.message) }
  // 2) Optional INSTANT dispatch when a PAT is configured (faster than the poll).
  const token = process.env.GH_DISPATCH_TOKEN
  if (token) {
    try {
      const res = await fetch(`https://api.github.com/repos/${WORKER_GH_REPO}/dispatches`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'submarine-tr', 'x-github-api-version': '2022-11-28' },
        body: JSON.stringify({ event_type: 'mkv-extract', client_payload: payload }),
      })
      if (res.ok || res.status === 204) { bumpMetric('worker_dispatched'); log?.('WORKER_DISPATCHED', `${canonicalId}: instant dispatch (PAT present)`) }
      else { log?.('WORKER_DISPATCH_FAIL', `HTTP ${res.status}`) }
    } catch (e) { log?.('WORKER_DISPATCH_ERR', e.message) }
  }
}

// Status-placeholder subtitle entry. Used so Stremio always shows
// SOMETHING in the picker — even when we have no real subtitle to
// offer — so the user knows whether the addon is still working, has
// failed, or needs config attention.
//
// Each placeholder URL hits /placeholder/{kind}.srt which generates a
// 3-cue SRT explaining the state ("MKV extraction in progress",
// "no source found, add AIOStreams URL", etc.). The cache-busting `t=`
// query param keeps Stremio from serving a stale placeholder when the
// state changes between picker opens.
//
// kind ∈ extracting | no_source | no_streams | no_translation
//        | partial_translation | token_expired | mkv_too_large
//        | mkv_no_text_subs | mkv_no_torrent
function buildPlaceholderEntry({ canonicalId, targetLang, baseUrl, kind, detail }) {
  const cleanId = String(canonicalId || 'unknown').replace(/:/g, '_')
  // MKV-related placeholder kinds (extracting, no-text-subs, too-large,
  // no-torrent) share the "Submarine MKV" tab with real embed entries so
  // users see all MKV-related state (progress + skip reasons + ready
  // entries) in one place. Generic placeholders (translation errors,
  // token expired, no-streams) stay under the user's normal Turkish tab
  // because they're addon-level state, not MKV-specific.
  const MKV_PLACEHOLDER_KINDS = new Set([
    'extracting', 'mkv_too_large', 'mkv_no_text_subs', 'mkv_no_torrent',
  ])
  const isMkvKind = MKV_PLACEHOLDER_KINDS.has(kind)
  // MKV-state placeholders (extracting / no-torrent / too-large / no-text-subs)
  // ride the "MKV" group alongside the real embed, so the user sees the embed's
  // status IN that group. Other placeholders stay in the "Turkish" group.
  // (Custom-lang groups DO render on Omni — see the buildSubtitleEntry note.)
  const langCode3 = isMkvKind ? 'MKV' : (LANG_ISO3[targetLang] || targetLang || 'tur')
  const labels = {
    translating: '⏳ Çevriliyor — 1-2 dk içinde tekrar aç',
    extracting: '⏳ MKV çıkarılıyor — bekle + tekrar aç',
    no_source: '❌ Altyazı kaynağı yok — config kontrol',
    no_streams: '❌ Stream yok veya rate-limit — bekle/play et',
    no_translation: '⚠️ Çeviri sağlayıcısı kapalı — Gemini aç',
    partial_translation: '⚠️ Çeviri yarım kaldı — 3-4 Gemini key ekle',
    token_expired: '🔒 Token expired — re-install et',
    // NEW kinds — surface MKV-extraction skip reasons visibly so the user
    // knows WHY embed didn't ship instead of seeing only "extracting" forever.
    mkv_too_large: '⏭️ MKV boyut limitini aştı — embed atlandı',
    mkv_no_text_subs: '⏭️ MKV\'de text altyazı yok (sadece image/PGS) — atlandı',
    mkv_no_torrent: '⏭️ RD\'de bu bölüm için torrent yok — önce Play\'e bas',
    kitsu_unmapped: '❌ Bu anime IMDB\'ye eşlenemedi — başka kaynaktan (imdb id) aç',
  }
  // URL shape: cache-busting timestamp lives in the PATH (not query) so
  // the URL ends in a literal ".srt". Some strict subtitle clients (e.g.
  // Omni) reject entries whose URL has query params; Stremio Desktop is
  // looser. The `smartsubs-` id prefix matches real subtitle entries so
  // clients that filter by ID prefix don't drop us either.
  const base = (baseUrl || '').replace(/\/+$/, '')
  const cacheBust = Date.now()
  // Same `label` upgrade as buildSubtitleEntry — Omni iOS renders this
  // directly in the picker (post stremio-core PR #947). Without it the
  // user sees only "Subtitle (Submarine • TR)" identical to real entries.
  // Append the dynamic `detail` (e.g. "5.2GB > 4GB") when the caller threads
  // it through — so the user sees the REAL numbers (their actual cap incl. any
  // increase) instead of a stale hardcoded size. Diagnostic: if the shown cap
  // doesn't match what they set, their config change didn't reach this install.
  const phLabel = `ℹ️ Submarine: ${labels[kind] || 'durum bilinmiyor'}${detail ? ` (${detail})` : ''}`
  return {
    id: `smartsubs-status-${kind}-${cleanId}-${cacheBust}`,
    url: `${base}/placeholder/${kind}/${cacheBust}.srt`,
    lang: langCode3,
    label: phLabel,
    name: phLabel,
  }
}

// Suffix appended to cacheTag for embedded-extracted subs, so they
// live in a separate cache slot from imdb-based subs and the addon
// can prefer the higher-quality embedded version when available.
const EMBED_CACHE_SUFFIX = '_embedded'

// Max file size for MKV extraction. Above this we abort BEFORE starting
// the download (saves bandwidth + user time + makes failure VISIBLE
// instead of timing out silently at the 3GB hard cap inside extract.js).
//
// 4 GB picked after user bandwidth + memory analysis (May 2026 review):
//   - matroska-subtitles streaming parser uses CONSTANT ~50MB memory
//     regardless of file size, so memory isn't the bottleneck.
//   - Time is. Render → RD CDN sustained typically 30-80 MB/s. At 30 MB/s
//     a 4GB file extracts in ~2.5 min, comfortably under our 10-min hard
//     timeout. At 60 MB/s it's ~70 sec.
//   - Coverage: anime BD-1080p HEVC encodes (OZR, Tigole etc) are commonly
//     2-3.5 GB/episode — the previous 2GB cap rejected this class entirely
//     (real user case: Dororo BD batch was 2.64GB/episode, all failed).
//     4GB cap captures these without venturing into UHD REMUX territory
//     (60GB+) which would always time out.
//   - Memory headroom remains huge — Render free tier is 512MB, parser
//     uses ~50MB even on 60GB files (would just time out long before OOM).
//
// User can opt-in to 0.5–50 GB via configure UI (embedMaxGB). Above ~10 GB
// extraction often exceeds the 10min timeout when bandwidth dips below
// 25 MB/s — but that's a timeout (→ visible placeholder), not OOM (the
// parser streams), so the ceiling is the user's call, not a hard safety limit.
//
// Above this, runEmbedExtraction returns { ok:false, reason:'too_large',
// fileSize } so the caller can surface a visible "MKV too large" entry
// in the picker instead of silently disappearing.
const DEFAULT_EMBED_MAX_BYTES = 4 * 1024 * 1024 * 1024  // 4 GB
const EMBED_MAX_CONFIGURABLE_GB = 50  // ceiling the configure UI accepts
function getEmbedMaxBytes(userConfig) {
  const gb = Number(userConfig?.embedMaxGB)
  if (Number.isFinite(gb) && gb >= 0.5 && gb <= EMBED_MAX_CONFIGURABLE_GB) {
    return Math.floor(gb * 1024 * 1024 * 1024)
  }
  return DEFAULT_EMBED_MAX_BYTES
}

// When the ffmpeg fast-path RAN but couldn't reach the subtitle bytes (hostile
// mux: track at EOF / no seek index — the Bilibili 4K rip case), the streaming
// extractor reads the file LINEARLY and would pull 100s of MB before failing
// (proven live: 250-483 MB, re-run on every Omni list re-query). Bound that
// fallback HARD: a small budget still rescues small/seekable files, but a large
// hostile file fails FAST and cleanly instead of starving the 0.1-CPU box. Only
// a genuinely MISSING ffmpeg binary earns the full user cap.
const FFMPEG_FALLBACK_MAX_BYTES = 64 * 1024 * 1024   // 64 MB
const FFMPEG_FALLBACK_TIMEOUT_MS = 25 * 1000          // 25 s

// Outcome metric counter — fire-and-forget, never throws. Feeds /api/metrics so
// we can read a REAL embed/AI success rate instead of guessing from failures.
const bumpMetric = (m, n = 1) => { try { require('./error-log').bump(m, n) } catch (_) {} }

// Map embed-extraction failure reasons to user-visible placeholder kinds.
// 'visible' means the user will see a labeled skip entry in the picker
// instead of a forever-pending "extracting" live URL.
//
// Reasons not in this map (enum_failed / no_links / no_video / etc.)
// are infrastructure errors — caller falls through to live URL (which
// will re-try on next picker open).
const EMBED_REASON_TO_PLACEHOLDER_KIND = {
  too_large: 'mkv_too_large',
  no_text_subs: 'mkv_no_text_subs',
  no_torrent: 'mkv_no_torrent',
}

// Write a permanent skip marker so subsequent cache-hit checks short-
// circuit to a placeholder entry instead of re-firing extraction every
// few seconds. Marker = the embed cache .srt path filled with placeholder
// text (so the URL is at least "valid" if anything reads it) plus a meta
// sidecar `{skipped:true, reason}`. existsInCache hits → handler reads
// meta → builds placeholder entry with the correct kind.
//
// TTL: transient reasons (no_torrent) get a short marker (1 hour) so
// the user can re-attempt by simply re-opening the picker later; hard
// reasons (too_large, no_text_subs) stay permanent (the file's bytes
// won't change — re-trying would just fail again).
const EMBED_SKIP_TTL_MS = {
  // no_torrent shortened 1h → 5min: user often Play's the episode RIGHT
  // AFTER seeing the placeholder. 1h was too long — locked the user out
  // of the embed flow even after they fixed the RD library state.
  no_torrent: 5 * 60 * 1000,
  too_large: 30 * 24 * 60 * 60 * 1000,    // 30 days — file is what it is
  // no_text_subs LOWERED 30d → 1h: user's library can grow with new
  // alternative encodes (Erai-raws downloaded later than OZR BD). With
  // 30-day TTL we'd lock them out of re-trying with the new candidate.
  // 1h lets the marker absorb burst probing but expire fast enough that
  // a new encode added today is tried tomorrow.
  no_text_subs: 60 * 60 * 1000,
}
// Detect whether an SRT body is actually one of OUR placeholder/skip-marker
// stubs rather than real subtitle content. Production content-QA found a
// stale "⏳ Altyazı çevriliyor" placeholder cached under a real catalog
// cacheTag (Inception), served to the user as if it were a genuine TR
// subtitle. Real movie/episode subs are always >2KB and never contain our
// Turkish status strings. This guards both the cache-hit serve path and
// any future write that might re-introduce a placeholder under a real tag.
function looksLikePlaceholderSrt(text) {
  if (!text || typeof text !== 'string') return false
  // Strong, SIZE-INDEPENDENT signal: every skip/placeholder stub leads its first
  // cue with one of our status glyphs (⏭️ skip, ⏳ working, ℹ️ info). Real
  // subtitles never open with these. Checked BEFORE the size guard so a
  // full-timeline status placeholder (status repeated across the whole episode
  // → can be tens of KB) is still recognized as a placeholder.
  if (/[⏭⏳ℹ⏰]/.test(text.slice(0, 200))) return true
  // Real subs are kilobytes; a placeholder WITHOUT a leading glyph is a handful
  // of cues (<2KB). Keep this guard for the phrase fallback so a long REAL sub
  // that merely contains a matching phrase mid-file isn't misclassified.
  if (text.length > 2000) return false
  // Phrase fallback — covers every current buildSkipSrt / placeholder body,
  // including no_text_subs ("görsel altyazı", "OCR henüz", "embed atlandı")
  // and too_large ("boyut limitini aştı", "Embed Max GB") which the old
  // regex missed → a cached skip marker could be served as real content.
  return /Altyazı çevriliyor|MKV.{0,40}(çıkarılıyor|hazırlanıyor|görsel altyazı)|embed( extraction)? atlandı|OCR henüz desteklenmiyor|Catalog.{0,4}(altyazısı yine de|dan altyazı)|boyut limitini aştı|Embed Max GB|bekle.{0,10}tekrar aç|RD library.{0,40}torrent yok|Play tuşuna bas/i.test(text)
}

// alass auto-sync (#35): align an AI/catalog SRT's timing to the perfect-sync
// embed sub for this episode — but ONLY if the embed is already cached (a prior
// or cross-user extraction, or a re-watch; the per-imdb embed cache persists).
// SRT-to-SRT via the bundled alass binary. Fully fail-safe: returns the input
// unchanged on any miss/error (alignWithAlass never throws). Cheap when there's
// no embed (one existsInCache check). First-watch races where the embed lands
// AFTER this runs are naturally covered by the user's long-poll re-fetch.
async function alignToEmbedIfCached(srt, canonicalId, targetLang, cacheTag, logFn) {
  if (!srt || typeof srt !== 'string') return srt
  try {
    const embedTag = cacheTag + EMBED_CACHE_SUFFIX
    if (!(await cache.existsInCache(canonicalId, targetLang, embedTag))) return srt
    const embedSrt = await cache.readFromCache(canonicalId, targetLang, embedTag).catch(() => null)
    if (!embedSrt || looksLikePlaceholderSrt(embedSrt)) return srt
    const aligned = await require('./subtitle/alass').alignWithAlass(srt, embedSrt)
    if (aligned !== srt && typeof logFn === 'function') {
      logFn('ALASS_ALIGNED', `AI sub timing aligned to embed (${canonicalId}, ${cacheTag})`)
      bumpMetric('alass_aligned')
    }
    return aligned
  } catch (_) { return srt }
}

function buildSkipSrt(reason, detail) {
  const lines = {
    too_large: [
      detail ? `⏭️ MKV boyut limitini aştı (${detail}) — embed atlandı` : '⏭️ MKV boyut limitini aştı — embed extraction atlandı',
      'Submarine paneli → Embed Max GB ile sınırı yükselt',
      'Catalog altyazısı yine de çevriliyor (varsa)',
    ],
    no_text_subs: [
      '⏭️ MKV\'de sadece görsel altyazı (PGS/VobSub) var',
      'OCR henüz desteklenmiyor — embed atlandı',
      'Catalog\'dan altyazı kullanılıyor',
    ],
    no_torrent: [
      '⏭️ RD library\'de bu bölüm için torrent yok',
      'Önce Omni\'de Play tuşuna bas (RD\'ye eklenir)',
      // Message must match the ACTUAL marker TTL (was hardcoded "~1 saat"
      // while the TTL is 5min — the marker expired long before the promised
      // hour, so the message lied to the user).
      `~${Math.max(1, Math.round((EMBED_SKIP_TTL_MS.no_torrent || 300000) / 60000))} dakika sonra tekrar deneyeceğim`,
    ],
  }[reason] || ['⏭️ Embed extraction atlandı', '', '']
  return lines.map((text, i) => {
    const start = i * 8, end = start + 8
    const fmt = (s) => `00:00:${String(s).padStart(2, '0')},000`
    return `${i + 1}\n${fmt(start)} --> ${fmt(end)}\n${text || ' '}\n`
  }).join('\n')
}

// Public entry point — call this from the main handler. Dedupes
// concurrent calls for the same canonicalId by returning the in-flight
// promise. Returns `{ ok: true, embeddedTag }` on success (cache is
// populated under that tag), `{ ok: false, reason, ... }` on
// visible-skip failures, `null` on infra error. Never throws.
function startOrJoinEmbed(params) {
  const { parsed, targetLang, cacheTag, log } = params
  const canonicalId = parsed.kind === 'series'
    ? `${parsed.imdbId}:${parsed.season ?? 1}:${parsed.episode ?? 1}`
    : parsed.imdbId

  // Already in-flight from a prior request or sibling closure — join it.
  const existing = EMBED_INFLIGHT.get(canonicalId)
  if (existing) {
    log('EMBED_JOIN_INFLIGHT', canonicalId)
    return existing
  }

  // Plant a synchronous sentinel BEFORE building the async chain. Without
  // this, a concurrent caller can slip in between the chain construction
  // and the EMBED_INFLIGHT.set() at the bottom — both kick off duplicate
  // extractions in parallel. Resolved via a sentinel promise that the
  // real promise reference replaces atomically (microtask-safe).
  let resolveSentinel
  const sentinel = new Promise(r => { resolveSentinel = r })
  EMBED_INFLIGHT.set(canonicalId, sentinel)

  const promise = runEmbedExtraction(params, canonicalId)
    .catch(err => {
      log('EMBED_UNCAUGHT', err.message)
      return null  // never throws to caller
    })
    .then(async (result) => {
      // Write a skip marker when extraction declines for a user-visible
      // reason. Use writeMetadataOnly via the existence-guarded helper —
      // a concurrent extraction may have just written a real SRT to the
      // same tag (cross-user hash cache path, hybrid extract), and the
      // legacy writeToCache here would clobber it.
      if (result && result.ok === false && EMBED_REASON_TO_PLACEHOLDER_KIND[result.reason]) {
        try {
          const embeddedTag = cacheTag + EMBED_CACHE_SUFFIX
          // Re-check: did a sibling write a real SRT while we were extracting?
          const realExists = await cache.existsInCache(canonicalId, targetLang, embeddedTag)
          if (realExists) {
            const meta = await cache.readMetadata(canonicalId, targetLang, embeddedTag).catch(() => null)
            if (meta && !meta.embedFailed && !meta.skipped) {
              // Real SRT landed — leave it alone, don't overwrite with skip marker.
              log('EMBED_SKIP_MARKER_BAIL', `${canonicalId} skipped (${result.reason}) but real SRT exists — keeping it`)
              return result
            }
          }
          const placeholderSrt = buildSkipSrt(result.reason, result.detail)
          await cache.writeToCache(canonicalId, targetLang, placeholderSrt, embeddedTag, {
            skipped: true,
            skipReason: result.reason,
            skipDetail: result.detail || null,
            skipTtlMs: EMBED_SKIP_TTL_MS[result.reason] || 60 * 60 * 1000,
            fileSize: result.fileSize || null,
          })
          log('EMBED_SKIP_MARKER', `${canonicalId} reason=${result.reason} (TTL ${(EMBED_SKIP_TTL_MS[result.reason] || 3600000) / 60000}min)`)
        } catch (markerErr) {
          log('EMBED_SKIP_MARKER_FAIL', `${canonicalId}: ${markerErr.message}`)
        }
      }
      return result
    })
    .finally(() => {
      EMBED_INFLIGHT.delete(canonicalId)
      resolveSentinel()  // unblock any joiner that grabbed the sentinel
    })
  // Replace sentinel with the real promise so future joiners get the same
  // value as the original caller (instead of just `undefined` from sentinel).
  EMBED_INFLIGHT.set(canonicalId, promise)
  return promise
}

// Check whether an embed cache entry is a skip marker (placeholder SRT
// written when extraction declined for a known reason). Returns:
//   { skipped: true, reason, expired }   when marker exists
//   { skipped: false }                   when entry is a real subtitle
// Expired markers (older than their TTL) get cleaned up by the caller
// so a fresh attempt can run.
async function checkEmbedSkipMarker(canonicalId, targetLang, embeddedTag, currentMaxBytes) {
  const meta = await cache.readMetadata(canonicalId, targetLang, embeddedTag)
  if (!meta || !meta.skipped) return { skipped: false }
  // TTL precedence: CURRENT code constant > stored value > 1h default.
  // The stored skipTtlMs is a snapshot from write-time; if we changed
  // the policy since then (e.g. lowered no_text_subs from 30d → 1h)
  // the on-disk number would otherwise lock users out indefinitely.
  // Current code wins — old markers expire on the new schedule.
  const reason = meta.skipReason || 'unknown'
  const ttl = EMBED_SKIP_TTL_MS[reason] || Number(meta.skipTtlMs) || 60 * 60 * 1000
  const age = Date.now() - Number(meta.writtenAt || 0)
  let expired = age > ttl
  // Situation-aware re-check (user-reported: "raised Embed Max GB but it still
  // says MKV çok büyük"). A 'too_large' marker is bound to the size limit that
  // was in effect when it was written (30-day TTL). If the user has since
  // RAISED embedMaxGB enough that the recorded file size now FITS, the marker
  // is stale — force-expire it so the next request re-attempts extraction
  // instead of serving the old "too large" message for the rest of the TTL.
  if (!expired && reason === 'too_large' && currentMaxBytes
      && Number(meta.fileSize) > 0 && Number(meta.fileSize) <= currentMaxBytes) {
    expired = true
  }
  return {
    skipped: true,
    reason: meta.skipReason || 'unknown',
    detail: meta.skipDetail || null,
    fileSize: meta.fileSize || null,
    expired,
    ageMs: age,
  }
}

// Internal worker — does the actual download + extract + translate
// + cache. Returns:
//   { ok: true, embeddedTag } on success (file is in user's per-imdb cache)
//   { ok: false, reason } on visible-skip cases:
//      reason ∈ 'no_torrent' | 'too_large' | 'no_text_subs' | 'no_links' |
//               'no_video' | 'unrestrict_failed' | 'extract_failed' |
//               'parse_empty' | 'tx_partial'
//   null on infra error (caller falls back to generic placeholder)
// Max parallel embed extractions per request. Each one downloads 250-
// 500MB and uses ~50MB RAM (matroska-subtitles streaming parser is
// constant memory), so 3 in flight ≈ 150MB peak RAM — fits Render free
// tier 512MB ceiling with room for the rest of the server. Bandwidth
// stays manageable because extractions only Range-fetch the first
// ~30MB of each MKV (subtitle track lives at the start of the file).
const MAX_PARALLEL_EMBED_EXTRACTIONS = 3

// Multi-encode parallel extraction. User feedback: "RD library'mde 3-5
// farklı encode olabiliyor, sen tek tane seçip extract ediyorsun ama
// ben başka encode oynatıyorum, sync uymuyor". Fix: extract from up to
// MAX_PARALLEL_EMBED_EXTRACTIONS top-scored candidates in parallel,
// surface each as a separate subtitle entry labeled with its release
// group name. User picks the one matching the encode they're playing.
//
// Cost model:
//   - First-time extraction of a new (infohash, fileIdx) pair: full
//     download + translate cost (~$0.01 + ~200MB per encode).
//   - Subsequent users: cross-user cache hit, zero extra cost.
//   - Per-episode total: ~3x the old cost ONLY for the first user who
//     opens an episode whose encodes aren't cached yet. After that,
//     cache hits are free for all users (network effect).
//
// Returns:
//   { ok: true, embeddedTag, encodeName, _extraVariants: [{embeddedTag, encodeName}, ...], successCount, attemptedCount }
//     on at least 1 success — `embeddedTag` is the primary (highest-scored
//     successful), `_extraVariants` are the rest. Single-success degenerates
//     to a vanilla object with no extras (backward compat).
//   { ok: false, reason } on visible-skip cases (all candidates failed
//     for the SAME reason — too_large, no_text_subs everywhere, etc).
//   null on infra error.
// Per-failure-reason retry TTLs. Used by coverage tracking so we don't
// hammer RD's API on transient errors but also don't waste cycles on
// permanent failures.
//   - Transient (RD API hiccup, 503, network) → retry within an hour.
//   - no_text_subs (PGS/VobSub only) → encode is what it is, week TTL.
//   - too_large (file > 4GB) → file size doesn't change, month TTL.
//   - no_torrent → user might add it any time, short TTL so we re-check.
//   - extract_failed (mid-extract crash) → could be matroska-subtitles
//     edge case for this specific file, treat as semi-permanent.
const EMBED_FAIL_RETRY_MS = {
  // RD-side transient
  rd_unrestrict_failed: 60 * 60 * 1000,        // 1h
  rd_503: 15 * 60 * 1000,                       // 15min
  network: 30 * 60 * 1000,                      // 30min
  extract_threw: 6 * 60 * 60 * 1000,            // 6h (likely genuine bug)
  extract_failed: 6 * 60 * 60 * 1000,           // 6h (ffmpeg missing → streaming extractor failed)
  sub_unreachable: 12 * 60 * 60 * 1000,         // 12h (sub bytes not cheaply reachable — hostile mux / no seek index)
  // Encode-permanent
  no_text_sub: 7 * 24 * 60 * 60 * 1000,         // 7d (ffmpeg read the file: no extractable text track)
  no_text_subs: 7 * 24 * 60 * 60 * 1000,        // 7d
  too_large: 30 * 24 * 60 * 60 * 1000,          // 30d
  // RD library-state-dependent
  no_torrent: 5 * 60 * 1000,                    // 5min
  // Audit 2026-07-02 (finding C8): 'low_memory' used to have NO entry here,
  // so classifyFailureReason fell through to '_default' — a full-length
  // cooldown meant for genuinely broken files. But low_memory is a
  // TRANSIENT process-RSS snapshot (a sibling parallel-candidate extraction
  // pushed RSS over the guard at the exact moment this one checked) — the
  // box is very likely NOT under memory pressure moments later. A short TTL
  // lets the next request retry almost immediately instead of being locked
  // out for the default window over a one-off timing coincidence.
  low_memory: 3 * 60 * 1000,                    // 3min
  no_links: 30 * 60 * 1000,                     // 30min
  no_video: 24 * 60 * 60 * 1000,                // 1d
  unrestrict_failed: 60 * 60 * 1000,            // 1h
  // Default fallback for unknown reasons
  _default: 60 * 60 * 1000,                     // 1h
}

// Classify a failure reason into a normalized retry-TTL bucket. Inputs
// come from tryExtractFromCandidate's result.reason, which can be free-
// form. We map known patterns to EMBED_FAIL_RETRY_MS keys.
function classifyFailureReason(reason, errorMsg) {
  if (!reason && !errorMsg) return '_default'
  const blob = `${reason || ''} ${errorMsg || ''}`.toLowerCase()
  if (blob.includes('unrestrict')) return 'rd_unrestrict_failed'
  if (blob.includes('503') || blob.includes('service unavailable')) return 'rd_503'
  if (blob.includes('econnreset') || blob.includes('etimedout') || blob.includes('network')) return 'network'
  if (reason && EMBED_FAIL_RETRY_MS[reason] != null) return reason
  return '_default'
}

// Bump when the extraction LOGIC changes (e.g. ffmpeg probe flags/timeouts), so
// stale "this file failed" markers written by the OLD extractor don't keep
// suppressing a file the NEW extractor could now handle. Success caches are
// untouched — only fail-markers carry/check this. v2: bounded fallback + ffmpeg
// probe-size limits for 40+ stream anime MKVs. v3: RD-direct CDN URL (bypass the
// proxy that stalls ffmpeg's seek). v4: -analyzeduration 0 (skip per-attachment
// codec analysis on 100+ font-stream fansub MKVs). v5: RD-direct by EXACT
// infohash (was imdb-match → hash-mismatch → proxy) + diag-ring outcome logging.
// v6: AnimeTosho btih zero-download path (pre-extracted embedded subs) — old
// sub_unreachable markers must not suppress it.
const EMBED_FAIL_MARKER_VERSION = 6

// Write a fail-marker sidecar for an embed-tag so the next coverage
// check knows to skip it until its TTL expires.
//
// CRITICAL: do NOT overwrite an existing successful extraction. The
// old behavior wrote an EMPTY .srt + fail meta, which would clobber a
// real cached SRT if the same tag was reused (BG retry path with prior
// success). Instead: bail early if .srt exists, and write ONLY the
// meta sidecar so success caches stay intact.
async function writeEmbedFailMarker(canonicalId, targetLang, embedTag, reason, errorMsg) {
  // TOCTOU-safe: read both exists + meta in one settle, then re-check
  // after the candidate write. A concurrent successful extraction can
  // land BETWEEN our exists check and writeMetadataOnly call — without
  // this defense the meta sidecar would carry embedFailed:true on top
  // of a real SRT, putting the encode into wrongful cooldown.
  const [existsBefore, metaBefore] = await Promise.all([
    cache.existsInCache(canonicalId, targetLang, embedTag),
    cache.readMetadata(canonicalId, targetLang, embedTag).catch(() => null),
  ])
  // Real SRT present with non-failed meta → success won the race; bail.
  if (existsBefore && metaBefore && !metaBefore.embedFailed && !metaBefore.skipped) {
    return
  }
  const bucket = classifyFailureReason(reason, errorMsg)
  const ttl = EMBED_FAIL_RETRY_MS[bucket] || EMBED_FAIL_RETRY_MS._default
  // Backend-agnostic meta-only write — works for both Upstash Redis and
  // filesystem fallback. Previously this used direct fs.writeFile which
  // silently dropped fail markers when Upstash was the active backend
  // (filesystem path was wiped on every Render deploy anyway).
  try {
    await cache.writeMetadataOnly(canonicalId, targetLang, embedTag, {
      embedFailed: true,
      failedReason: bucket,
      failedDetail: String(errorMsg || reason || '').slice(0, 200),
      failedAt: Date.now(),
      retryAfter: Date.now() + ttl,
      retryTtlMs: ttl,
      failMarkerVersion: EMBED_FAIL_MARKER_VERSION,
    })
  } catch (_) { /* best-effort */ }
}

async function readEmbedFailMarker(canonicalId, targetLang, embedTag) {
  const meta = await cache.readMetadata(canonicalId, targetLang, embedTag).catch(() => null)
  if (!meta?.embedFailed) return null
  // Marker written by an OLDER extractor version → ignore it, give the improved
  // extractor a fresh shot (without waiting out the TTL). Success caches never
  // carry embedFailed, so they're unaffected.
  if ((meta.failMarkerVersion || 1) !== EMBED_FAIL_MARKER_VERSION) return null
  return {
    reason: meta.failedReason,
    detail: meta.failedDetail,
    failedAt: meta.failedAt,
    retryAfter: meta.retryAfter,
    expired: meta.retryAfter ? Date.now() > meta.retryAfter : true,
  }
}

async function runEmbedExtraction({ parsed, userConfig, targetLang, sourceLang, cacheTag, log, getTranslation }, canonicalId) {
  if (!userConfig.realDebrid?.enabled || !userConfig.realDebrid?.token) return null

  const primaryTag = cacheTag + EMBED_CACHE_SUFFIX
  const errLog = (() => { try { return require('./error-log') } catch { return null } })()

  // === Coverage-aware fast path ===
  //
  // Old behavior: if primary `_embedded` cache existed → return immediately,
  // never re-check other candidates. This trapped users whose top-scored
  // encode succeeded but a sibling (e.g. their actually-playing HEVC2 batch)
  // had failed silently — the failure was never retried.
  //
  // New behavior: read matcher candidates AND check coverage per encode.
  // Determine which candidates are:
  //   - covered (success cache exists)
  //   - dead (fail-marker, not yet retry-eligible)
  //   - missing (no cache and no fail-marker, or fail-marker expired)
  // Surface covered ones immediately. Kick off missing ones in BACKGROUND
  // (not blocking the response — user already gets covered entries now).
  // Next picker open includes any newly-cached ones for free.
  const primaryExists = await cache.existsInCache(canonicalId, targetLang, primaryTag)

  if (primaryExists && !(await readEmbedFailMarker(canonicalId, targetLang, primaryTag))) {
    // Primary success cache present → return synchronously with discovered
    // siblings. ALSO kick off coverage check in BG to retry any missing
    // siblings whose fail markers may have expired.
    const extras = await discoverEmbedVariants(canonicalId, targetLang, cacheTag, primaryTag)
    const primaryMeta = await cache.readMetadata(canonicalId, targetLang, primaryTag) || {}

    // Background coverage: don't block response, but kick off any
    // missing-candidate extracts so the cache catches up over time.
    setImmediate(() => {
      bgRetryMissingCandidates({
        parsed, userConfig, targetLang, sourceLang, cacheTag,
        log, errLog, getTranslation,
      }, canonicalId).catch(err => log('BG_RETRY_ERR', err.message))
    })

    return {
      ok: true,
      embeddedTag: primaryTag,
      encodeName: primaryMeta.encodeName || null,
      _extraVariants: extras,
      fromCache: true,
    }
  }

  log('EMBED_START', canonicalId)

  try {
    const matcher = require('./debrid/torrent-matcher')

    const extraTitleNorms = await rdMatchTitleNorms(parsed)
    const found = await matcher.findTorrentForImdb(userConfig.realDebrid.token, {
      imdbId: parsed.imdbId, season: parsed.season, episode: parsed.episode,
      kind: parsed.kind, extraTitleNorms,
    })
    if (!found?.torrent) {
      log('EMBED_NO_TORRENT', `${canonicalId}: ${found?.error || 'no match'} (checked ${found?.candidatesChecked || 0})`)
      errLog?.recordInfo('embed-extract',
        `No matching torrent in user's RD for ${canonicalId} — start streaming the episode first so RD has it`,
        { canonicalId, error: found?.error })
      return { ok: false, reason: 'no_torrent' }
    }

    // Build candidates list: alternatives from matcher (sorted), fallback
    // to single match. Cap to MAX_PARALLEL_EMBED_EXTRACTIONS — lower-scored
    // beyond that are usually noise (different shows, wrong season, etc).
    const allCandidates = (Array.isArray(found.alternatives) && found.alternatives.length > 0)
      ? found.alternatives
      : [{ torrent: found.torrent, score: found.score, matchedFileIdx: found.matchedFileIdx }]
    const candidates = allCandidates.slice(0, MAX_PARALLEL_EMBED_EXTRACTIONS)

    log('EMBED_MULTI_START', `${candidates.length} candidate(s) extracting in parallel: ${
      candidates.map((c, i) => `[${i}] ${matcher.getReleaseGroupName(c.torrent.filename)} (${c.score})`).join(' | ')
    }`)

    // Assign each candidate a unique cache tag based on its release group
    // name. Primary candidate (highest-scored) uses the legacy `_embedded`
    // tag for backward compatibility with the cache-hit branch and prior
    // single-encode cache entries. Others get `_embedded_<group-slug>`.
    const slug = (name) => String(name || 'enc').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20)
    const taggedCandidates = candidates.map((c, i) => {
      const encodeName = matcher.getReleaseGroupName(c.torrent.filename)
      return {
        candidate: c,
        encodeName,
        embeddedTag: i === 0
          ? primaryTag
          : `${cacheTag}${EMBED_CACHE_SUFFIX}_${slug(encodeName)}_${i}`,
        index: i,
      }
    })

    // Per-candidate coverage check before extraction — skip ones already
    // succeeded (cache hit) or recently failed (fail-marker not yet expired).
    // This is what makes the system self-healing: missing candidates get
    // retried, recently-failed ones get to cool down, succeeded ones don't
    // get re-extracted.
    const extractableCandidates = []
    for (const tc of taggedCandidates) {
      const successHit = await cache.existsInCache(canonicalId, targetLang, tc.embeddedTag)
      if (successHit) {
        const meta = await cache.readMetadata(canonicalId, targetLang, tc.embeddedTag) || {}
        if (!meta.embedFailed) {
          // Already extracted, skip
          log('EMBED_COVERED', `[${tc.index}] ${tc.encodeName} already cached, skipping`)
          continue
        }
        // It's a fail marker — check if retry window elapsed
        const failInfo = await readEmbedFailMarker(canonicalId, targetLang, tc.embeddedTag)
        if (failInfo && !failInfo.expired) {
          const minsLeft = Math.round((failInfo.retryAfter - Date.now()) / 60000)
          // STILL run the cheap AnimeTosho btih lookup (~10KB, zero download) —
          // a hostile file that defeated ffmpeg/streaming may well have its sub
          // pre-extracted on AnimeTosho, and retrying that costs nothing. Only
          // the expensive RD download is suppressed during cooldown (btihOnly).
          log('EMBED_COOLDOWN', `[${tc.index}] ${tc.encodeName} fail-marker (${failInfo.reason}), retry in ${minsLeft}min — still trying cheap btih`)
          extractableCandidates.push({ ...tc, btihOnly: true })
          continue
        }
        // Fail-marker expired → retry
        log('EMBED_RETRY', `[${tc.index}] ${tc.encodeName} previous failure (${failInfo?.reason}) cooled down, retrying`)
      }
      extractableCandidates.push(tc)
    }

    if (extractableCandidates.length === 0) {
      // Everything's either covered or in cooldown — return whatever's cached.
      // discoverEmbedVariants will surface them. Primary may not exist yet
      // (cold start where all candidates are in cooldown) → return null so
      // caller can produce a placeholder.
      if (primaryExists) {
        const extras = await discoverEmbedVariants(canonicalId, targetLang, cacheTag, primaryTag)
        const primaryMeta = await cache.readMetadata(canonicalId, targetLang, primaryTag) || {}
        return {
          ok: true,
          embeddedTag: primaryTag,
          encodeName: primaryMeta.encodeName || null,
          _extraVariants: extras,
          fromCache: true,
        }
      }
      log('EMBED_ALL_COOLDOWN', `${canonicalId}: every candidate in fail-cooldown`)
      return { ok: false, reason: 'all_candidates_failed' }
    }

    // Parallel kick off — Promise.allSettled so one failure doesn't kill
    // the others. Per-candidate failures are normal (PGS-only encode,
    // file>4GB, etc) — we collect successes and write fail-markers for
    // future coverage checks.
    const settled = await Promise.allSettled(
      extractableCandidates.map(({ candidate, embeddedTag, encodeName, index, btihOnly }) =>
        tryExtractFromCandidate(
          { parsed, userConfig, targetLang, sourceLang, cacheTag, log, errLog, getTranslation, btihOnly },
          candidate,
          canonicalId,
          embeddedTag
        ).then(result => ({
          ...result,
          embeddedTag,
          encodeName,
          index,
          torrentFilename: candidate.torrent.filename?.slice(0, 80),
        }))
      )
    )

    // Partition into successes vs failures, preserving original scoring order.
    // Failures get a fail-marker so the next call doesn't re-try immediately.
    const successes = []
    const failures = []
    for (let i = 0; i < settled.length; i++) {
      const s = settled[i]
      const tc = extractableCandidates[i]
      if (s.status === 'rejected') {
        const errorMsg = s.reason?.message || String(s.reason)
        await writeEmbedFailMarker(canonicalId, targetLang, tc.embeddedTag, 'extract_threw', errorMsg)
        failures.push({ ok: false, reason: 'extract_threw', error: errorMsg, encodeName: tc.encodeName, embeddedTag: tc.embeddedTag })
        continue
      }
      // Audit 2026-07-02 (finding C1): normalize a nullish/malformed settled
      // value to a well-formed failure shape here too — defense-in-depth on
      // top of tryExtractFromCandidate's own explicit-failure contract, so
      // this partition loop never dereferences fields off `null`/`undefined`
      // no matter what a future caller or refactor lets through.
      const v = s.value || { ok: false, reason: 'extract_returned_nothing' }
      if (v.ok) {
        successes.push(v)
      } else {
        // A btih-only cooldown retry that missed must NOT rewrite the marker —
        // that would reset the retry clock on every open. Leave the existing
        // cooldown intact; just record it as a (non-fresh) failure for ranking.
        if (!v.cooldown) {
          await writeEmbedFailMarker(canonicalId, targetLang, tc.embeddedTag, v.reason, v.detail)
        }
        failures.push(v)
      }
    }

    log('EMBED_MULTI_DONE', `${successes.length}/${extractableCandidates.length} succeeded — ${
      successes.map(s => s.encodeName).join(', ') || '(none)'
    }${failures.length ? ` | failures: ${failures.map(f => `${f.encodeName || '?'}:${f.reason}`).join(', ')}` : ''}`)

    if (successes.length === 0) {
      // Pick the most informative failure reason for the placeholder.
      // Prefer visible-skip reasons (no_text_subs > too_large > no_torrent)
      // so the user sees WHY rather than a generic "extract_failed".
      const visibleReasons = ['no_text_subs', 'too_large', 'no_torrent']
      const visible = failures.find(f => visibleReasons.includes(f.reason))
      return visible || failures[0] || { ok: false, reason: 'all_candidates_failed' }
    }

    // Persist encodeName in primary's metadata so cache-hit fast-path can
    // surface the correct label without re-running matcher.
    const primary = successes[0]
    try {
      const existingMeta = await cache.readMetadata(canonicalId, targetLang, primary.embeddedTag) || {}
      const srt = await cache.readFromCache(canonicalId, targetLang, primary.embeddedTag)
      if (srt) {
        await cache.writeToCache(canonicalId, targetLang, srt, primary.embeddedTag, {
          ...existingMeta,
          encodeName: primary.encodeName,
        })
      }
    } catch (_) { /* best-effort metadata update */ }

    return {
      ok: true,
      embeddedTag: primary.embeddedTag,
      encodeName: primary.encodeName,
      _extraVariants: successes.slice(1).map(s => ({
        embeddedTag: s.embeddedTag,
        encodeName: s.encodeName,
      })),
      successCount: successes.length,
      attemptedCount: candidates.length,
    }
  } catch (err) {
    log('EMBED_FAIL', `${canonicalId}: ${err.message}`)
    errLog?.recordWarning('embed-extract',
      `Embedded extraction errored for ${canonicalId}: ${err.message}`,
      { canonicalId })
    return null
  }
}

// On a fast-path cache hit (primary _embedded already exists), enumerate
// sibling _embedded_<group>_<n> entries written by prior multi-extractions
// so the response can surface them too. Best-effort — directory listing
// failure just yields an empty extras array.
async function discoverEmbedVariants(canonicalId, targetLang, cacheTag, primaryTag) {
  try {
    const primaryFilename = cache.buildCacheKey(canonicalId, targetLang, primaryTag)
    const prefix = primaryFilename.replace(/\.srt$/, '_') // e.g. "tt9458304_1_10_tr__gemini_embedded_"
    // Scoped scan — only this episode's embed-variant siblings, NOT the
    // whole cache. Previously listCacheFiles() scanned every key in Upstash
    // on every cache-hit (the warm-fetch latency culprit).
    const allFiles = await cache.listCacheFilesByPrefix(prefix)
    const extras = []
    for (const f of allFiles) {
      if (!f.file.startsWith(prefix) || !f.file.endsWith('.srt')) continue
      if (f.file === primaryFilename) continue
      // Skip placeholder SRTs (skip markers, fail-marker stubs). Real
      // extracted SRTs are 5-50 KB; skip-marker placeholders generated by
      // buildSkipSrt can run 280-480 bytes for long Turkish messages. The
      // old 500B threshold could slip a long placeholder through as a
      // fake "extra variant" entry. 1500B is well above any plausible
      // placeholder size and well below any real-content SRT.
      if (f.size < 1500) continue
      // Reverse the tag from the filename suffix: between prefix and .srt
      const tagPart = f.file.slice(prefix.length, -4) // strip prefix + .srt
      const variantTag = `${cacheTag}${EMBED_CACHE_SUFFIX}_${tagPart}`
      const meta = await cache.readMetadata(canonicalId, targetLang, variantTag).catch(() => null)
      if (meta?.skipped) continue // skip generic placeholders
      // Don't skip on meta.embedFailed — the .srt file size check above
      // is the authoritative success signal. A stale embedFailed meta
      // from a prior bad write shouldn't hide a real SRT that exists.
      extras.push({
        embeddedTag: variantTag,
        encodeName: meta?.encodeName || tagPart.split('_').slice(0, -1).join('-') || 'alt',
      })
    }
    return extras
  } catch (_) { return [] }
}

// Coverage-aware background retry. Called from the fast-path cache hit
// branch. Re-runs the matcher, identifies candidates without success
// cache AND without an active fail-marker, and extracts them in the
// background. Fire-and-forget — does NOT block the user's response.
//
// This is the self-healing mechanism: every cache hit triggers a check
// for missing encodes. If a sibling was missed (RD transient failure,
// fail-marker expired, new candidate appeared in the library), it gets
// extracted automatically without user action.
//
// Reentrancy guard: skip if EMBED_INFLIGHT already has this canonicalId
// (avoids piling up parallel BG retries for the same episode).
async function bgRetryMissingCandidates(
  { parsed, userConfig, targetLang, sourceLang, cacheTag, log, errLog, getTranslation },
  canonicalId
) {
  if (EMBED_INFLIGHT.has(canonicalId)) {
    return // already extracting (foreground or another BG)
  }
  // CRITICAL: plant the sentinel SYNCHRONOUSLY before any await. Without
  // it, two cache-hit requests for the same episode arriving ~100ms apart
  // both pass the .has() guard, both run the full matcher scan (~500ms-
  // 2s of awaits), and both fire parallel extraction batches. The
  // synchronous sentinel prevents a second BG retry from entering this
  // function while we're still doing discovery work for the first one.
  let resolveSentinel
  const sentinel = new Promise(r => { resolveSentinel = r })
  EMBED_INFLIGHT.set(canonicalId, sentinel)
  try {
    return await _bgRetryMissingCandidatesInner(
      { parsed, userConfig, targetLang, sourceLang, cacheTag, log, errLog, getTranslation },
      canonicalId
    )
  } finally {
    EMBED_INFLIGHT.delete(canonicalId)
    resolveSentinel()
  }
}

// Extracted from bgRetryMissingCandidates so the outer function can own
// the EMBED_INFLIGHT sentinel lifecycle cleanly via try/finally.
async function _bgRetryMissingCandidatesInner(
  { parsed, userConfig, targetLang, sourceLang, cacheTag, log, errLog, getTranslation },
  canonicalId
) {
  const matcher = require('./debrid/torrent-matcher')
  const extraTitleNorms = await rdMatchTitleNorms(parsed)
  const found = await matcher.findTorrentForImdb(userConfig.realDebrid.token, {
    imdbId: parsed.imdbId, season: parsed.season, episode: parsed.episode,
    kind: parsed.kind, extraTitleNorms,
  }).catch(() => null)
  if (!found?.torrent) return

  const allCandidates = (Array.isArray(found.alternatives) && found.alternatives.length > 0)
    ? found.alternatives
    : [{ torrent: found.torrent, score: found.score, matchedFileIdx: found.matchedFileIdx }]
  const candidates = allCandidates.slice(0, MAX_PARALLEL_EMBED_EXTRACTIONS)

  const slug = (name) => String(name || 'enc').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20)
  const primaryTag = cacheTag + EMBED_CACHE_SUFFIX

  // Find missing-or-expired candidates
  const missing = []
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]
    const encodeName = matcher.getReleaseGroupName(c.torrent.filename)
    const embeddedTag = i === 0
      ? primaryTag
      : `${cacheTag}${EMBED_CACHE_SUFFIX}_${slug(encodeName)}_${i}`

    const successHit = await cache.existsInCache(canonicalId, targetLang, embeddedTag)
    if (successHit) {
      const meta = await cache.readMetadata(canonicalId, targetLang, embeddedTag) || {}
      if (!meta.embedFailed) continue // already good
      const failInfo = await readEmbedFailMarker(canonicalId, targetLang, embeddedTag)
      if (failInfo && !failInfo.expired) continue // still in cooldown
    }
    missing.push({ candidate: c, encodeName, embeddedTag, index: i })
  }

  if (missing.length === 0) {
    log('BG_COVERAGE_COMPLETE', `${canonicalId}: all ${candidates.length} candidates covered`)
    return
  }

  log('BG_RETRY_START', `${canonicalId}: ${missing.length} missing/expired candidate(s): ${missing.map(m => m.encodeName).join(', ')}`)

  // Run all missing-candidate extractions in parallel. EMBED_INFLIGHT
  // sentinel is already set by the outer bgRetryMissingCandidates wrapper,
  // so concurrent requests won't kick off another batch for this id.
  await Promise.allSettled(
    missing.map(({ candidate, embeddedTag, encodeName, index }) =>
      tryExtractFromCandidate(
        { parsed, userConfig, targetLang, sourceLang, cacheTag, log, errLog, getTranslation },
        candidate, canonicalId, embeddedTag
      ).then(async result => {
        if (result?.ok) {
          log('BG_RETRY_OK', `${canonicalId}: ${encodeName} extracted successfully`)
        } else {
          await writeEmbedFailMarker(canonicalId, targetLang, embeddedTag, result?.reason, result?.detail)
          log('BG_RETRY_FAIL', `${canonicalId}: ${encodeName} failed (${result?.reason}), fail-marker written`)
        }
      }).catch(async err => {
        await writeEmbedFailMarker(canonicalId, targetLang, embeddedTag, 'extract_threw', err.message)
        log('BG_RETRY_ERR', `${canonicalId}: ${encodeName} threw — ${err.message}`)
      })
    )
  )
}

// Wrong-episode guard — language-INDEPENDENT timing-structure correlation.
// Live-caught failure mode (tt13706018:1:16): split-cour numbering made SubDL
// (EN) and Jimaku (JA) BOTH return EPISODE 1's subtitle for absolute episode 16;
// they were translated and surfaced as AI variants of a different episode.
// Detection: two subtitle files of the SAME episode (any languages, any release
// groups) place cues at the same story beats — after compensating a global
// offset, most of A's cue starts land within ~400ms of one of B's. Two files of
// DIFFERENT episodes only match at chance level (≈ cue density). Conservative:
// returns true (don't block) whenever the evidence is weak (few cues, parse
// failure) — false ONLY on a clear structural mismatch.
function looksLikeSameEpisode(aSrtText, bSrtText) {
  try {
    const toMs = (t) => {
      const m = String(t || '').match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/)
      return m ? (((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4]) : NaN
    }
    const starts = (txt) => parseSrt(convertAssToSrt(String(txt || '')))
      .map(b => toMs(b.startTime)).filter(Number.isFinite).sort((x, y) => x - y)
    const as = starts(aSrtText)
    const bs = starts(bSrtText)
    if (as.length < 30 || bs.length < 30) return true   // too small to judge
    // Signed nearest-neighbor delta from each A start to B (binary search).
    const step = Math.max(1, Math.floor(as.length / 250))
    const deltas = []
    for (let i = 0; i < as.length; i += step) {
      const t = as[i]
      let lo = 0, hi = bs.length - 1
      while (lo < hi) { const mid = (lo + hi) >> 1; if (bs[mid] < t) lo = mid + 1; else hi = mid }
      let best = bs[lo] - t
      if (lo > 0 && Math.abs(bs[lo - 1] - t) < Math.abs(best)) best = bs[lo - 1] - t
      deltas.push(best)
    }
    // Modal 600ms bin = the global offset candidate (covers shifted releases).
    const bins = new Map()
    for (const d of deltas) { const k = Math.round(d / 600); bins.set(k, (bins.get(k) || 0) + 1) }
    let modalKey = 0, modalCount = 0
    for (const [k, c] of bins) if (c > modalCount) { modalCount = c; modalKey = k }
    const offset = modalKey * 600
    const matched = deltas.filter(d => Math.abs(d - offset) <= 400).length / deltas.length
    // Chance rate: probability a random instant falls within ±400ms of some B
    // cue start ≈ density × window. Dense subs match "by accident" more often.
    const durationMs = Math.max(1, bs[bs.length - 1] - bs[0])
    const chance = Math.min(0.9, (bs.length * 800) / durationMs)
    return matched >= Math.max(0.4, Math.min(0.85, chance * 2.5))
  } catch (_) { return true }
}

// Shared: parse a raw embed SRT/ASS → translate → QC → cache under embeddedTag.
// Used by the AnimeTosho zero-download fast-path (and kept deliberately parallel
// to the inline RD-extraction translate/cache block below so behaviour matches).
// Returns { ok:true, outSrt, blocks } or { ok:false, reason } — never throws.
async function translateAndCacheEmbedSrt({ targetLang, log, getTranslation }, canonicalId, embeddedTag, rawSrt, meta) {
  const blocks = parseSrt(convertAssToSrt(rawSrt)).map(b => ({ ...b, text: stripDisplayTags(b.text) }))
  if (blocks.length === 0) { log('EMBED_PARSE_EMPTY', ''); return { ok: false, reason: 'parse_empty' } }
  log('EMBED_TX_START', `${blocks.length} blocks`)
  const tx = getTranslation()
  const translatedRaw = await tx.translateBlocks(blocks)
  if (translatedRaw._partialFailure) {
    log('EMBED_TX_PARTIAL', `${translatedRaw._partialFailure.failedLines} lines failed — NOT caching broken embedded sub`)
    return { ok: false, reason: 'tx_partial', detail: `${translatedRaw._partialFailure.failedLines}/${translatedRaw._partialFailure.totalBatches * 5} lines failed` }
  }
  const translatedClean = translatedRaw.map(b => ({ ...b, text: stripDisplayTags(b.text) }))
  const outSrt = repairTurkishMojibake(rebuildSrt(repairTimingQC(translatedClean)))
  if (!translatedClean.length || translatedClean.every(b => !String(b.text || '').trim())) {
    log('EMBED_TX_EMPTY', 'translation produced no usable text — not caching empty')
    return { ok: false, reason: 'tx_empty' }
  }
  try {
    const _badCheck = detectBadTranslation(outSrt, { targetLang })
    if (_badCheck.bad) {
      log('EMBED_TX_BAD_QUALITY', `Auto-QC flagged — ${_badCheck.reason} — NOT caching embed as final`)
      return { ok: false, reason: 'tx_bad_quality', detail: _badCheck.reason }
    }
  } catch (_qcErr) { log('EMBED_TX_QC_ERR', `detectBadTranslation threw: ${_qcErr?.message} — proceeding to cache`) }
  await cache.writeToCache(canonicalId, targetLang, outSrt, embeddedTag, meta)
  return { ok: true, outSrt, blocks }
}

// Inner helper — does the actual per-torrent work. Extracted from
// runEmbedExtraction so the outer function can loop over alternatives.
// Returns the same shape as before. Reusable for both regular and
// hybrid (directUrl) paths in the future.
//
// `btihOnly` (set by the coverage loop for fail-cooldown candidates): try ONLY
// the cheap AnimeTosho btih lookup, never the expensive RD download/ffmpeg/
// streaming — so a hostile file in cooldown still gets the ~10KB zero-download
// retry on every open without re-burning the box.
async function tryExtractFromCandidate(
  { parsed, userConfig, targetLang, sourceLang, cacheTag, log, errLog, getTranslation, btihOnly },
  candidate,
  canonicalId,
  embeddedTag
) {
  try {
    const rd = require('./debrid/realdebrid')
    const trackEnum = require('./mkv/track-enum')
    const extract = require('./mkv/subtitle-extract')
    const found = candidate  // alias for backwards-compat with existing logic

    log('EMBED_TORRENT', `${found.torrent.filename} (score=${found.score}${found.matchedFileIdx != null ? `, batch-fileIdx=${found.matchedFileIdx}` : ''})`)

    // 1b. Cross-user content-hash cache check. The infohash is the
    // universal identifier for this torrent's bytes — same hash means
    // byte-identical .mkv across every user, so the AI-translated SRT
    // is also identical. If we've already extracted this exact content
    // for ANOTHER user, copy the SRT into THIS user's per-imdb cache
    // path and return success without re-downloading. Massive win for
    // popular content (top releases get extracted once, all subsequent
    // users free).
    const infoHash = found.torrent.hash || null
    // For movies we use null fileIdx (single-file torrent assumption).
    // For series we'll set it below after we pick a video file.
    //
    // Episode-correctness guard: the movie-key (fileIdx=null) shape is
    // episode-AGNOSTIC, so it must only be consulted for genuinely single-
    // file torrents. For multi-file torrents (season packs / batches) the
    // early movie-key shortcut would serve the FIRST-extracted episode for
    // EVERY other episode of the same infohash (confirmed bug: E1==E2
    // byte-identical). Detect multi-file from the matcher's file list / batch
    // match and skip the shortcut — fall through to the per-file check below.
    const earlyVideoFiles = (found.torrent.files || []).filter(f => /\.(mkv|mp4|avi|m4v|webm)$/i.test(f.path || ''))
    const earlyMultiFile = earlyVideoFiles.length > 1 || found.matchedFileIdx != null
    // STRONGER semantic gate: movie-key (fileIdx=null) is episode-AGNOSTIC, so
    // a phase-1 matcher that hasn't yet populated torrent.files would let it
    // through for a series request (confirmed bug: E1==E2 byte-identical in
    // cache after the structural gate alone). Restrict the early shortcut to
    // genuine MOVIES — for series we always defer to the per-file check after
    // getTorrentInfo, even at the cost of one extra API call.
    const movieKeySafe = parsed.kind === 'movie' && !earlyMultiFile
    if (movieKeySafe && infoHash && await cache.existsInHashCache(infoHash, null, targetLang, cacheTag)) {
      const sharedSrt = await cache.readFromHashCache(infoHash, null, targetLang, cacheTag)
      if (sharedSrt) {
        await cache.writeToCache(canonicalId, targetLang, sharedSrt, embeddedTag,
          { kind: 'AI', source: 'embedded', sharedHashHit: true, infoHash })
        log('EMBED_HASH_CACHE_HIT', `${canonicalId} ← shared (movie-key, hash=${infoHash.slice(0, 8)}…)`)
        errLog?.recordInfo('embed-extract',
          `Cross-user cache hit for ${canonicalId} (infohash ${infoHash.slice(0, 12)}) — no re-download needed`,
          { canonicalId, infoHash })
        return { ok: true, embeddedTag, fromHashCache: true }
      }
    }

    // ⚡⚡ ZERO-DOWNLOAD FAST-PATH (AnimeTosho btih) — fire FIRST, before ANY
    // expensive RD work. AnimeTosho server-side-extracts every Nyaa release's
    // embedded subtitle tracks, so one ~10KB fetch by the EXACT infohash gets the
    // file's OWN sub — perfectly synced by construction (same mux), no MKV
    // download, no ffmpeg, no track-enum, no off-box worker.
    //
    // WHY THIS POSITION MATTERS (the embed_animetosho_hit=0 bug): the original
    // call sat AFTER getTorrentInfo → unrestrict → enumerateTracks. Hostile 100+
    // stream B-Global/Bilibili muxes (the exact files this is meant to rescue)
    // make the track enumerator time out → the function returned `enum_failed`
    // BEFORE the btih lookup ever ran. The btih lookup touches none of that.
    //
    // Gated to single-file torrents: for season-pack batches one infohash maps to
    // many episodes and the view page's first .ass track could be the wrong one —
    // those fall through to the file-specific path below (late btih call at the
    // ffmpeg block still covers them after the correct file is picked).
    {
      const atmod = require('./subtitle/animetosho')
      const imdbId = (String(canonicalId).match(/(tt\d+)/) || [])[1] || null
      const epNum = (parsed && parsed.episode != null) ? Number(parsed.episode) : null

      // (a) Off-box worker already delivered the raw sub for this SINGLE-file
      // torrent? Consume it FIRST — it's a completed extraction. Single-file →
      // fileIdx 0 (matches the linkIdx the enqueue stored). This is what lets a
      // cooled-down heavy NON-Nyaa file finally deliver: the cooldown btihOnly
      // retry never reaches the full path's worker check, so we do it here.
      if (infoHash && !earlyMultiFile) {
        try {
          const rawSrt = await cache.readFromHashCache(infoHash, 0, sourceLang, 'rawworker')
          if (rawSrt && /-->|Dialogue:/.test(rawSrt)) {
            log('EMBED_WORKER_HIT', `${canonicalId}: off-box worker raw sub ready (early, fileIdx=0) — translating + caching`)
            bumpMetric('embed_worker_hit')
            const wr = await translateAndCacheEmbedSrt(
              { targetLang, log, getTranslation }, canonicalId, embeddedTag, rawSrt,
              { kind: 'AI', source: 'embedded', via: 'worker' })
            if (wr.ok) {
              try { await cache.writeToHashCache(infoHash, 0, targetLang, wr.outSrt, cacheTag, { kind: 'AI', source: 'embedded', via: 'worker', firstSeenCanonicalId: canonicalId, fileIdx: 0 }) } catch (_) {}
              bumpMetric('embed_ok')
              return { ok: true, embeddedTag, via: 'worker' }
            }
          }
        } catch (_) {}
      }

      // Find a raw AnimeTosho sub with TWO zero-download attempts:
      //   (b) exact-infohash btih — only meaningful for SINGLE-file releases;
      //   (c) title+episode fallback — covers BATCHES (no per-ep subs on the batch
      //       record), non-Nyaa infohashes, and IMDB→AniDB aid mismatches. The
      //       single-episode release lives under a DIFFERENT hash; we find it by
      //       title+episode search and extract its btih sub.
      let raw = null, rawVia = 'animetosho', rawHashKeyable = false
      if (infoHash && !earlyMultiFile) {
        try { const at = await atmod.fetchRawByInfoHash({ infoHash, timeoutMs: 20000 }); if (at?.assText) { raw = at; rawHashKeyable = true } }
        catch (e) { log('EMBED_ANIMETOSHO_ERR', e.message) }
      }
      if (!raw && imdbId && epNum) {
        try { const at = await atmod.fetchRawByImdbEpisode({ imdbId, episode: epNum, season: parsed.season, sourceLang, timeoutMs: 20000 }); if (at?.assText) { raw = at; rawVia = 'animetosho-title' } }
        catch (e) { log('EMBED_ANIMETOSHO_TITLE_ERR', e.message) }
      }
      if (raw?.assText) {
        log('EMBED_ANIMETOSHO_HIT', `${canonicalId}: ${rawVia} ${raw.lang} sub (${(raw.title || '?').slice(0, 55)}) — perfect-sync, no MKV download`)
        bumpMetric('embed_animetosho_hit')
        const res = await translateAndCacheEmbedSrt(
          { targetLang, log, getTranslation }, canonicalId, embeddedTag, raw.assText,
          { kind: 'AI', source: 'embedded', via: rawVia, trackLang: raw.lang })
        if (res.ok) {
          // Hash-cache ONLY the exact-infohash single-file hit (episode-unique).
          // The title-fallback sub came from a DIFFERENT release's hash, so keying
          // it under the playing (often BATCH) infohash would poison sibling
          // episodes — the per-canonical cache (tt..:s:e) is already episode-exact.
          if (rawHashKeyable && infoHash) {
            try { await cache.writeToHashCache(infoHash, 0, targetLang, res.outSrt, cacheTag, { kind: 'AI', source: 'embedded', via: rawVia, firstSeenCanonicalId: canonicalId, fileIdx: 0 }) } catch (_) {}
          }
          errLog?.recordInfo('embed-extract',
            `✓ AnimeTosho ${rawVia} zero-download sub for ${canonicalId} (${raw.lang}, ${res.blocks.length} lines) — no MKV download`,
            { canonicalId, infoHash, via: rawVia, lines: res.blocks.length })
          bumpMetric('embed_ok')
          return { ok: true, embeddedTag, via: rawVia, language: raw.lang }
        }
        // Had the sub but translation failed (partial/empty/bad) — the RD download
        // path would hit the SAME translation failure, so don't burn the box.
        log('EMBED_ANIMETOSHO_TX_FAIL', `${canonicalId}: ${res.reason} — not falling through to RD download`)
        return res
      }

      // Both AnimeTosho attempts missed.
      if (btihOnly) {
        log('EMBED_BTIH_ONLY_MISS', `${canonicalId}: cooled-down, AnimeTosho (btih + title) missed — skipping expensive retry (cooldown intact)`)
        return { ok: false, reason: 'btih_cooldown_miss', cooldown: true }
      }
      // …else fall through to the full RD extraction path below.
    }

    // 2. Get torrent info + select all files (required even for cached) + extract links
    let info = await rd.getTorrentInfo(userConfig.realDebrid.token, found.torrent.id)
    if (!info.links || info.links.length === 0) {
      try { await rd.selectFiles(userConfig.realDebrid.token, found.torrent.id, 'all') } catch (_) {}
      info = await rd.getTorrentInfo(userConfig.realDebrid.token, found.torrent.id)
    }
    if (!Array.isArray(info.links) || info.links.length === 0) {
      log('EMBED_NO_LINKS', `torrent status=${info.status}, files=${info.files?.length || 0}`)
      return { ok: false, reason: 'no_links' }
    }

    // 3. Pick the right video file:
    //    - If matcher already identified a specific episode within a batch
    //      (matchedFileIdx, from Phase 2 batch scan), USE that exact file.
    //      Critical for 24-episode anime batches where "largest video"
    //      heuristic would always pick the same file (e.g. episode 1)
    //      regardless of which episode user actually opened.
    //    - Otherwise (single-file torrent or no batch detected), fall back
    //      to "largest video file" heuristic which works for movies +
    //      single-episode TV.
    //
    // links[] ordering matches path-sorted SELECTED files; we map the
    // chosen file's index → link.
    const selected = (info.files || []).filter(f => f.selected)
    const videos = selected
      .filter(f => /\.(mkv|mp4|avi|m4v|webm)$/i.test(f.path))
    if (videos.length === 0) {
      log('EMBED_NO_VIDEO', `no .mkv/.mp4 in ${selected.length} selected files`)
      return { ok: false, reason: 'no_video' }
    }

    const pathSorted = selected.slice().sort((a, b) => String(a.path).localeCompare(String(b.path)))
    let chosen, linkIdx
    if (found.matchedFileIdx != null && found.matchedFileIdx >= 0) {
      // Batch: matcher already pinpointed the exact episode file.
      // The matchedFileIdx is into torrent.files[] (full file list from
      // getTorrentInfo). We need to find the SAME file in our path-sorted
      // SELECTED list to map to links[].
      const targetFile = (found.torrent.files || [])[found.matchedFileIdx]
      if (targetFile) {
        const idxInSelected = pathSorted.findIndex(f => f.id === targetFile.id)
        if (idxInSelected >= 0) {
          chosen = pathSorted[idxInSelected]
          linkIdx = idxInSelected
          log('EMBED_BATCH_FILE', `using batch-matched file: ${chosen.path}`)
        }
      }
      if (!chosen) {
        log('EMBED_BATCH_LOOKUP_FAIL', `matchedFileIdx=${found.matchedFileIdx} but file not in selected list, falling back to largest`)
      }
    }
    let usedLargestFallback = false
    if (!chosen) {
      // Fallback: pick largest video (existing single-file behavior)
      chosen = videos.slice().sort((a, b) => (b.bytes || 0) - (a.bytes || 0))[0]
      linkIdx = Math.max(0, pathSorted.findIndex(f => f.id === chosen.id))
      usedLargestFallback = true
    }

    // A. Episode-verification guard. "Largest video" is safe for single-file
    // torrents but DANGEROUS for multi-file season packs: it picks the biggest
    // file regardless of the requested episode, so we'd extract+serve the
    // WRONG episode. When we fell back to largest on a multi-file torrent,
    // verify the chosen file's parsed S/E matches the request — refuse rather
    // than serve a mismatched episode (catalog subs still cover the user).
    if (parsed.kind === 'series' && parsed.season != null && parsed.episode != null &&
        videos.length > 1 && usedLargestFallback) {
      const se = require('./debrid/torrent-matcher').parseSeasonEpisode(chosen.path || chosen.filename || '')
      if (!se || se.season !== parsed.season || se.episode !== parsed.episode) {
        log('EMBED_EPISODE_GUARD',
          `multi-file torrent: largest-video fallback chose "${chosen.path}" ` +
          `(S/E=${se ? `${se.season}x${se.episode}` : 'unparseable'}) ≠ requested ` +
          `S${parsed.season}E${parsed.episode} — refusing to avoid wrong-episode subs`)
        errLog?.recordWarning('embed-extract',
          `Episode guard refused ${canonicalId}: chosen file "${chosen.path}" S/E ≠ requested S${parsed.season}E${parsed.episode}`,
          { canonicalId, chosenPath: chosen.path })
        return { ok: false, reason: 'episode_unverified' }
      }
    }
    const debridLink = info.links[linkIdx] || info.links[0]

    // Audit 2026-07-02 (finding C4): the cross-user hash-cache key used to be
    // `linkIdx` — the file's POSITION within THIS user's selected+path-sorted
    // file list. File selection varies user to user (our own code selects
    // 'all' when links are empty, satisfies 1795-scope; a source like
    // Torrentio may leave only ONE file selected) — so the same infohash can
    // yield a DIFFERENT linkIdx for the SAME physical episode file depending
    // on who resolved it. Two users could collide on the same numeric key
    // for two DIFFERENT episodes (hash-cache poisoning), or the same episode
    // could live under multiple keys (cache miss when it shouldn't). Fixed:
    // key on `chosen.id` — RD's own stable per-file identifier, invariant to
    // selection order, already computed above (line ~1758/1771).
    const hashFileKey = chosen.id
    if (infoHash && await cache.existsInHashCache(infoHash, hashFileKey, targetLang, cacheTag)) {
      const sharedSrt = await cache.readFromHashCache(infoHash, hashFileKey, targetLang, cacheTag)
      if (sharedSrt) {
        await cache.writeToCache(canonicalId, targetLang, sharedSrt, embeddedTag,
          { kind: 'AI', source: 'embedded', sharedHashHit: true, infoHash, fileIdx: hashFileKey })
        log('EMBED_HASH_CACHE_HIT', `${canonicalId} ← shared (file-key, hash=${infoHash.slice(0, 8)}…, fileKey=${hashFileKey})`)
        errLog?.recordInfo('embed-extract',
          `Cross-user cache hit for ${canonicalId} (infohash ${infoHash.slice(0, 12)}, fileKey ${hashFileKey}) — no re-download needed`,
          { canonicalId, infoHash, fileIdx: hashFileKey })
        return { ok: true, embeddedTag, fromHashCache: true }
      }
    }

    // 4. Unrestrict → direct CDN URL (supports Range requests)
    const unrestricted = await rd.unrestrictLink(userConfig.realDebrid.token, debridLink)
    if (!unrestricted?.download) {
      log('EMBED_UNRESTRICT_FAIL', 'no download URL')
      return { ok: false, reason: 'unrestrict_failed' }
    }
    const fileUrl = unrestricted.download
    const fileSize = Number(unrestricted.filesize || chosen.bytes || 0)
    log('EMBED_URL_OK', `${unrestricted.filename} (${(fileSize / 1024 / 1024).toFixed(0)} MB)`)

    // 4b. Pre-flight FILE SIZE guard. matroska-subtitles streams the file
    // start→end (no seeking — subtitles are interleaved across every
    // Cluster), so a 60GB UHD REMUX would take 20+ minutes to fully
    // download on Render's bandwidth. We refuse anything above the
    // configurable limit (default 2GB) and surface a VISIBLE skip reason
    // so the user sees "MKV too large" in the picker instead of a
    // forever-pending "extracting" placeholder.
    //
    // Below-cap files proceed; matroska-subtitles' own MAX_BYTES guard
    // (3GB hard ceiling in extract.js) is just a safety net now.
    const maxBytes = getEmbedMaxBytes(userConfig)
    if (fileSize > 0 && fileSize > maxBytes) {
      const gbActual = (fileSize / 1024 / 1024 / 1024).toFixed(1)
      const gbCap = (maxBytes / 1024 / 1024 / 1024).toFixed(1)
      // Situation-aware advice — respond to the ACTUAL gap, not a canned line:
      //   • file still fits under the 10GB hard max → tell them the EXACT cap
      //     to set (smallest 0.5 step that covers it).
      //   • file beyond the ceiling → raising won't help (and would be slow on
      //     free hosts → likely times out) → steer to a smaller release instead.
      // EMBED_MAX_HARD_GB mirrors the configure UI's max (EMBED_MAX_CONFIGURABLE_GB).
      const EMBED_MAX_HARD_GB = EMBED_MAX_CONFIGURABLE_GB
      const fitGb = Math.min(EMBED_MAX_HARD_GB, Math.ceil(fileSize / 1024 / 1024 / 1024 * 2) / 2)
      const advice = fileSize <= EMBED_MAX_HARD_GB * 1024 * 1024 * 1024
        ? `limiti ${fitGb}GB yap`
        : 'daha küçük release seç (WEB-DL ~1-2GB)'
      log('EMBED_TOO_LARGE', `${canonicalId}: ${gbActual}GB > ${gbCap}GB cap → ${advice}`)
      errLog?.recordInfo('embed-extract',
        `Skipped MKV extraction for ${canonicalId}: file is ${gbActual}GB, cap is ${gbCap}GB. Advice: ${advice}.`,
        { canonicalId, fileSize, maxBytes, fileName: unrestricted.filename })
      return { ok: false, reason: 'too_large', fileSize, maxBytes, detail: `${gbActual}GB > ${gbCap}GB — ${advice}` }
    }

    // 5. Range-fetch first ~30MB to enumerate tracks (cheap)
    const enumRes = await trackEnum.enumerateTracks(fileUrl)
    if (!enumRes.ok) {
      log('EMBED_ENUM_FAIL', enumRes.message)
      return { ok: false, reason: 'enum_failed', detail: enumRes.message }
    }
    log('EMBED_ENUM', enumRes.summary)
    if (!enumRes.hasTextSubs) {
      log('EMBED_NO_TEXT_SUBS', `image-only (${enumRes.imageTracks?.length || 0}) — needs OCR, skipping`)
      errLog?.recordInfo('embed-extract',
        `${canonicalId}: file has only image-based subs (PGS/VobSub) — OCR not supported, falling back to imdb-based`,
        { canonicalId, codecs: enumRes.imageTracks?.map(t => t.codec) })
      return { ok: false, reason: 'no_text_subs' }
    }

    // 6. Pick best text track, full extract
    const best = trackEnum.pickBestTrack(enumRes.textTracks, { sourceLang })
    if (!best) { log('EMBED_NO_BEST', ''); return { ok: false, reason: 'no_best_track' } }
    // === RAM guard (Render free tier = 512MB) ===
    // matroska stream + Gemini batches can spike RSS hard. If memory is
    // already near the limit when a NEW extraction would start, decline
    // gracefully — NO skip marker (low_memory isn't in the placeholder-kind
    // map) so the next request retries when memory has freed. NOT 503 —
    // that triggers AndroidTV playback restart (#2292 trap).
    const RAM_LIMIT_MB = Number(process.env.EMBED_MEM_LIMIT_MB) || 400
    const rssMB = process.memoryUsage().rss / 1024 / 1024
    if (rssMB > RAM_LIMIT_MB) {
      log('EMBED_MEM_SKIP', `rss=${rssMB.toFixed(0)}MB > ${RAM_LIMIT_MB}MB — declining extract, retry next request`)
      return { ok: false, reason: 'low_memory' }
    }
    log('EMBED_EXTRACT_START', `track ${best.id} ${best.codec} lang=${best.lang}`)
    // ⚡ FAST PATH (ffmpeg): Range-fetch ONLY the subtitle stream's scattered
    // bytes (ffmpeg reads the MKV index, skips video/audio) → ~5-25s vs the
    // matroska-subtitles streaming path's ~120s. Fitting under the long-poll
    // window is what lets the embed subtitle appear IN PLACE (no kapat-aç),
    // exactly like catalog. Falls through to the streaming extractor on any
    // failure (binary missing, image-only, timeout).
    let ex = null
    let ffNoTextSub = false
    let ffMissing = false
    let ffProbeErr = ''
    // Off-box worker delivery (GitHub Actions) already landed for this exact file?
    // Consume it here in the MAIN path too (not just hybrid) — the review found the
    // worker's rawworker sub was read ONLY inside the hybrid path, which a skip
    // marker locks out, so a successful ingest never reached the user. Now linkIdx
    // is known, so we can key the lookup correctly and go straight to translate.
    if (infoHash) {
      try {
        const rawSrt = await cache.readFromHashCache(infoHash, linkIdx, sourceLang, 'rawworker')
        if (rawSrt && /-->|Dialogue:/.test(rawSrt)) {
          ex = { ok: true, srt: rawSrt, cueCount: (rawSrt.match(/-->/g) || []).length, bytesDownloaded: 0, elapsedMs: 0, via: 'worker' }
          log('EMBED_WORKER_HIT', `${canonicalId}: using off-box worker raw sub (${ex.cueCount} cues, fileIdx=${linkIdx}) — translating + caching`)
          bumpMetric('embed_worker_hit')
        }
      } catch (_) {}
    }
    // ⚡⚡ ZERO-DOWNLOAD PATH (AnimeTosho btih) — multi-file fallback only.
    // Single-file torrents already tried this EARLY (before getTorrentInfo, so it
    // survives a track-enum timeout). Here we cover the multi-file/batch case that
    // the early gate skipped: now that the exact file is picked we still only have
    // the infohash to query, so the first-track caveat applies — but it's a free
    // shot before the ffmpeg/streaming download. Gated on earlyMultiFile so we
    // don't fire a redundant second btih call on a single-file fall-through.
    if (infoHash && earlyMultiFile) {
      try {
        const at = await require('./subtitle/animetosho').fetchRawByInfoHash({ infoHash, timeoutMs: 20000 })
        if (at?.assText) {
          ex = { ok: true, srt: at.assText, cueCount: (at.assText.match(/Dialogue:/g) || []).length, bytesDownloaded: 0, elapsedMs: 0, via: 'animetosho' }
          log('EMBED_ANIMETOSHO_HIT', `${canonicalId}: pre-extracted ${at.lang} sub via btih (${at.title ? at.title.slice(0, 60) : '?'}) — perfect-sync, no MKV download`)
          bumpMetric('embed_animetosho_hit')
        }
      } catch (atErr) { log('EMBED_ANIMETOSHO_ERR', atErr.message) }
    }
    try {
      const ff = require('./mkv/subtitle-extract-ffmpeg')
      const lang3 = (typeof LANG_ISO3 === 'object' && LANG_ISO3[sourceLang]) ? LANG_ISO3[sourceLang] : sourceLang
      const tFf = Date.now()
      const ffRes = ex ? null : await ff.extractSubtitleViaFfmpeg(fileUrl, { lang: lang3, timeoutMs: 50000 })
      if (ffRes?.srtText) {
        ex = { ok: true, srt: ffRes.srtText, cueCount: (ffRes.srtText.match(/-->/g) || []).length, bytesDownloaded: 0, elapsedMs: Date.now() - tFf, via: 'ffmpeg' }
        log('EMBED_FFMPEG_OK', `${ex.cueCount} cues in ${(ex.elapsedMs / 1000).toFixed(1)}s (ffmpeg fast-path, lang=${ffRes.lang || '?'})`)
      } else if (ffRes?.noTextSub) {
        ffNoTextSub = true
        log('EMBED_FFMPEG_NO_TEXT', 'ffmpeg read the file — NO extractable text sub (image/hardcoded). Skipping the futile streaming download.')
      } else if (ffRes?.unreadable) {
        ffMissing = !!ffRes.ffmpegMissing
        ffProbeErr = ffRes.probeErr || ''
        log('EMBED_FFMPEG_UNREADABLE', `ffmpeg could not reach the sub bytes (binaryMissing=${ffMissing}) — streaming fallback ${ffMissing ? 'FULL cap' : 'BOUNDED 64MB/25s'}. probe: ${ffProbeErr.slice(-160)}`)
      }
    } catch (ffErr) { log('EMBED_FFMPEG_ERR', ffErr.message); ffMissing = /enoent|spawn|not found|command not found/i.test(ffErr.message || '') }
    // ffmpeg CONFIRMED there's no extractable text sub → fail fast. Do NOT fall
    // back to the streaming extractor: it would download 100s of MB hunting a
    // track that isn't there, time out, and starve the box (the exact loop that
    // left AI + MKV both empty for the user). Streaming is ONLY worth a shot when
    // ffmpeg couldn't read the file at all (ffNoTextSub === false && !ex).
    if (!ex && ffNoTextSub) {
      log('EMBED_SKIP_STREAMING', `${canonicalId}: no text sub per ffmpeg — fast-fail, no 100MB download`)
      return { ok: false, reason: 'no_text_sub' }
    }
    let cappedFallback = false
    if (!ex) {
      // ffmpeg fast-path yielded nothing. BOUND the streaming fallback unless the
      // ffmpeg binary is genuinely missing (then it is our only option → full cap).
      cappedFallback = !ffMissing
      ex = await extract.extractSrtFromUrl(fileUrl, {
        trackNumber: best.id,
        sourceLang,
        maxBytes: cappedFallback ? Math.min(maxBytes, FFMPEG_FALLBACK_MAX_BYTES) : maxBytes,
        ...(cappedFallback ? { timeoutMs: FFMPEG_FALLBACK_TIMEOUT_MS } : {}),
        onProgress: (b) => {
          // Log every ~50MB to keep noise down
          if (Math.floor(b / (50 * 1024 * 1024)) > Math.floor((b - 1024 * 1024) / (50 * 1024 * 1024))) {
            log('EMBED_PROGRESS', `${(b / 1024 / 1024).toFixed(0)} MB downloaded`)
          }
        },
      })
    }
    if (!ex.ok) {
      // A bounded-fallback failure is an infra/layout limit (sub bytes not cheaply
      // reachable), NOT the user's configured cap → classify as sub_unreachable so
      // we never wrongly tell them to "raise the cap" and the marker uses the 12h
      // hostile-mux TTL instead of a 1h generic retry.
      const reason = cappedFallback ? 'sub_unreachable' : 'extract_failed'
      log('EMBED_EXTRACT_FAIL', `[${reason}] ${ex.message}`)
      errLog?.recordWarning('embed-extract',
        `Extraction failed for ${canonicalId} [${reason}]: ${ex.message}${ffProbeErr ? ` | ffmpeg-probe: ${ffProbeErr.slice(-160)}` : ''}`,
        { canonicalId, reason })
      bumpMetric('embed_fail'); bumpMetric(`embed_fail_${reason}`)
      // FALLBACK for heavy NON-Nyaa files (AnimeTosho btih already missed above):
      // hand the file to the off-box GitHub Actions worker, which downloads the
      // full MKV on 2 real cores + mkvtoolnix and POSTs the extracted sub back.
      // This is the ONLY path that can satisfy "MKV istiyorum" for a release that
      // AnimeTosho doesn't index. Everything it needs is already in scope and
      // reliable: infoHash (RD library, always present), linkIdx (the real
      // episode fileIdx), fileUrl (a FRESH already-unrestricted RD CDN URL) — so
      // we hand the URL directly and skip the resolveRdDirectUrl round-trip on
      // the 0.1-CPU box. Fire-and-forget; never blocks or throws into delivery.
      if ((reason === 'sub_unreachable' || reason === 'extract_failed') && infoHash) {
        setImmediate(() => maybeDispatchWorker(
          { parsed, userConfig, log }, canonicalId, infoHash, linkIdx, sourceLang, cacheTag,
          { knownCdnUrl: fileUrl }
        ).catch(() => {}))
      }
      return { ok: false, reason, detail: ex.message }
    }
    log('EMBED_EXTRACT_OK', `${ex.cueCount} cues, ${(ex.bytesDownloaded / 1024 / 1024).toFixed(0)} MB, ${(ex.elapsedMs / 1000).toFixed(1)}s`)
    bumpMetric('embed_ok')

    // 7. Parse → translate → cache (with EMBED_CACHE_SUFFIX tag)
    // Strip display tags BEFORE translation — MKV ASS tracks especially
    // ship with rich formatting (subrip/ASS) that the player can't render.
    // ASS/SSA passthrough — anime MKV embed tracks are almost always
    // ASS (rich styling for fansub credits, signs, karaoke). convertAssToSrt
    // is a no-op when input is already SRT, so safe to apply unconditionally.
    const blocks = parseSrt(convertAssToSrt(ex.srt)).map(b => ({
      ...b, text: stripDisplayTags(b.text),
    }))
    if (blocks.length === 0) { log('EMBED_PARSE_EMPTY', ''); return { ok: false, reason: 'parse_empty' } }
    log('EMBED_TX_START', `${blocks.length} blocks`)
    const tx = getTranslation()
    const translatedRaw = await tx.translateBlocks(blocks)
    if (translatedRaw._partialFailure) {
      log('EMBED_TX_PARTIAL', `${translatedRaw._partialFailure.failedLines} lines failed — NOT caching broken embedded sub`)
      return {
        ok: false,
        reason: 'tx_partial',
        detail: `${translatedRaw._partialFailure.failedLines}/${translatedRaw._partialFailure.totalBatches * 5} lines failed`,
      }
    }
    // Second strip pass (output side) — AI may re-introduce tags.
    const translatedClean = translatedRaw.map(b => ({
      ...b, text: stripDisplayTags(b.text),
    }))
    const outSrt = repairTurkishMojibake(rebuildSrt(repairTimingQC(translatedClean)))
    // Defense-in-depth: never cache an EMPTY translation as a healthy sub — that
    // would serve a silent blank Turkish entry for 30 days. Fail soft so the
    // caller falls back to a sibling/placeholder instead.
    if (!translatedClean.length || translatedClean.every(b => !String(b.text || '').trim())) {
      log('EMBED_TX_EMPTY', 'translation produced no usable text — not caching empty')
      return { ok: false, reason: 'tx_empty' }
    }
    // #73 Auto-QC: treat a clearly-bad translation (untranslated, hallucination
    // loop, mostly-empty) the same as _partialFailure — don't cache as final so
    // the next request retries. Wrapped in try/catch: detection must never break
    // subtitle delivery on its own; default is to cache (safe = today's behavior).
    try {
      const _badCheck = detectBadTranslation(outSrt, { targetLang })
      if (_badCheck.bad) {
        log('EMBED_TX_BAD_QUALITY', `Auto-QC flagged — ${_badCheck.reason} — NOT caching embed as final`)
        return { ok: false, reason: 'tx_bad_quality', detail: _badCheck.reason }
      }
    } catch (_qcErr) {
      log('EMBED_TX_QC_ERR', `detectBadTranslation threw: ${_qcErr?.message} — proceeding to cache`)
    }
    // Embedded extraction is its own "source" — store it as such so the
    // EMBED_CACHE_HIT label says "Türkçe (AI · embedded)" without needing
    // the suffix= shim. Track codec too (subrip/ass/etc) for diagnostics.
    await cache.writeToCache(canonicalId, targetLang, outSrt, embeddedTag,
      { kind: 'AI', source: 'embedded', codec: ex.codec, trackLang: ex.language })

    // 7b. Cross-user hash cache write. Same SRT goes into the global
    // content-hash cache so ANY user (different RD token, different
    // imdb-id alias, kitsu id, etc.) hitting this exact infohash:fileIdx
    // gets it for free. Best-effort — don't let cache write failures
    // propagate to the user; the per-imdb cache above is already healthy.
    if (infoHash) {
      try {
        // Episode-correctness fix: the movie-key (fileIdx=null) shape is
        // episode-AGNOSTIC, so it must ONLY be written for genuinely single-
        // file torrents (movies, single-episode releases). Writing it for a
        // multi-file torrent (season pack / batch) makes the FIRST extracted
        // episode get served for EVERY other episode of the same infohash
        // (confirmed bug: E1==E2 byte-identical). Multi-file → write the
        // per-file (infohash:fileIdx) key ONLY.
        const isMultiFile = videos.length > 1 || found.matchedFileIdx != null
        // Movie-key only for MOVIES — never for series (the per-file key always
        // disambiguates, the movie-key would leak across episodes if any code
        // path ever read it ungated. Semantic + structural gates together.)
        if (parsed.kind === 'movie' && !isMultiFile) {
          await cache.writeToHashCache(infoHash, null, targetLang, outSrt, cacheTag,
            { kind: 'AI', source: 'embedded', codec: ex.codec, trackLang: ex.language,
              firstSeenCanonicalId: canonicalId, fileIdx: null })
        }
        // Per-file key — authoritative + episode-specific. Always written.
        // Audit 2026-07-02 (finding C4): same stable-key fix as the read
        // above — `chosen.id`, not the selection-order-dependent `linkIdx`.
        await cache.writeToHashCache(infoHash, hashFileKey, targetLang, outSrt, cacheTag,
          { kind: 'AI', source: 'embedded', codec: ex.codec, trackLang: ex.language,
            firstSeenCanonicalId: canonicalId, fileIdx: hashFileKey })
        log('EMBED_HASH_CACHE_WRITE', `${canonicalId} → shared (hash=${infoHash.slice(0, 8)}…, fileKey=${hashFileKey}, multiFile=${isMultiFile})`)
      } catch (cacheErr) {
        // Hash cache write failure is non-fatal — log + continue
        log('EMBED_HASH_CACHE_FAIL', `${canonicalId}: ${cacheErr.message}`)
      }
    }

    // Bandwidth telemetry — compute observed MB/s so we can tune
    // DEFAULT_EMBED_MAX_BYTES based on real production data instead of
    // guesswork. ex.bytesDownloaded is the actual bytes streamed (may
    // exceed fileSize slightly due to chunking, or be < fileSize if
    // matroska-subtitles stopped early after finding the last cue).
    const observedMBps = ex.elapsedMs > 0
      ? ((ex.bytesDownloaded || 0) / 1024 / 1024) / (ex.elapsedMs / 1000)
      : 0
    const observedMbps = observedMBps * 8
    log('EMBED_CACHED', `✓ ${canonicalId} embedded sub ready — ${(fileSize / 1024 / 1024 / 1024).toFixed(2)}GB at ${observedMBps.toFixed(1)}MB/s (${observedMbps.toFixed(0)}Mbps) over ${(ex.elapsedMs / 1000).toFixed(1)}s`)
    errLog?.recordInfo('embed-extract',
      `✓ Embedded sub extracted + translated for ${canonicalId} — ${blocks.length} lines from ${(fileSize / 1024 / 1024 / 1024).toFixed(2)}GB file in ${(ex.elapsedMs / 1000).toFixed(0)}s @ ${observedMBps.toFixed(1)}MB/s.`,
      {
        canonicalId, lines: blocks.length, downloadMs: ex.elapsedMs,
        fileSize, bytesDownloaded: ex.bytesDownloaded,
        observedMBps: Number(observedMBps.toFixed(2)),
        observedMbps: Number(observedMbps.toFixed(0)),
        fileSizeGB: Number((fileSize / 1024 / 1024 / 1024).toFixed(2)),
      })
    return { ok: true, embeddedTag, codec: ex.codec, language: ex.language }
  } catch (err) {
    log('EMBED_FAIL', `${canonicalId}: ${err.message}`)
    errLog?.recordWarning('embed-extract',
      `Embedded extraction errored for ${canonicalId}: ${err.message}`,
      { canonicalId })
    // Audit 2026-07-02 (finding C1): used to `return null` here. Both
    // current call sites happen to guard against that (one wraps the
    // result in `{...result, ...}` before reading fields, the other uses
    // optional chaining throughout) — but that's incidental defensiveness
    // in the CALLERS, not a contract this function actually promises. A raw
    // null return is one refactor away from a TypeError that would drop an
    // entire parallel-candidate batch's successful siblings (the failure
    // partition loop reads `.reason`/`.encodeName` off each settled value).
    // Make the failure shape explicit instead, matching every other non-ok
    // return path in this function.
    return { ok: false, reason: 'extract_threw', detail: err.message }
  }
  // NOTE: no `finally { EMBED_INFLIGHT.delete(canonicalId) }` here — the
  // startOrJoinEmbed wrapper handles cleanup so the map entry survives
  // exactly as long as the promise resolution does.
}

// === HYBRID embed extraction ===
//
// "Senin önerin yapıldı" — user feedback (verbatim): "ben bi filmi
// açtığımda zaten realdebrid cachesine o an tak diye düşüyo ya, bizim
// eklenti direkt bu dosyayı görebiliyo". Doğru gözlem: MediaFusion
// (and some other stream-sources) return stream objects with `url`
// field containing the USER'S RD-pre-resolved CDN URL — meaning the
// content is already cached on user's RD account, accessible without
// needing to addMagnet/getInfo/unrestrict.
//
// This flow bypasses the RD library lookup entirely:
//   1. Stream probe — get top stream's directUrl + infoHash + fileIdx
//   2. If directUrl is HTTP(S) (real CDN URL, not magnet) → extract
//      DIRECTLY from it (same matroska-subtitles streaming pipe)
//   3. Translate + cache as usual
//
// When this works: user opens picker → speculative extract fires →
// embed sub lands in cache → user sees embed entry on next picker
// open WITHOUT having pressed Play. The cost is paid by us (Render
// bandwidth) not the user's RD slot quota.
//
// When this doesn't help: stream-source returns infoHash only (no
// directUrl) — that's the magnet-style path, falls back to normal
// runEmbedExtraction which waits for user's Play.
//
// Returns same shape as runEmbedExtraction so cache-hit logic works
// uniformly.
// Reasons that are TRANSIENT (retry will likely succeed) — do NOT persist a
// fail-marker for these, or we'd suppress a perfectly recoverable extraction.
const HYBRID_NO_MARKER_REASONS = new Set(['low_memory', 'tx_partial', 'tx_empty', 'tx_bad_quality'])

// Marker-GUARDED wrapper around the hybrid embed extraction. Without it the
// hybrid path re-ran the FULL extraction (including a streaming download) on
// EVERY Omni subtitle-list re-query — the live-caught 00:16→00:27 repeat where a
// hostile file pulled 250 MB, then 483 MB minutes apart. We (1) skip instantly
// when a non-expired fail-marker exists, and (2) persist a marker on a genuine
// failure so repeats are suppressed until the reason's TTL. writeEmbedFailMarker
// never clobbers an existing successful .srt, so this is safe.
async function runHybridEmbedExtraction(ctx, canonicalId, directUrl, infoHash, fileIdx) {
  if (!directUrl || !/^https?:\/\//.test(directUrl)) return null
  const { targetLang, sourceLang, cacheTag, log } = ctx
  const embeddedTag = cacheTag + EMBED_CACHE_SUFFIX
  // If the off-box worker already delivered a raw sub for this file, ALWAYS run
  // the inner (it consumes the raw sub → translate → cache) — even past a
  // fail-marker the box wrote when IT couldn't extract. Otherwise the marker
  // would block the very result the worker produced.
  let workerReady = false
  try { workerReady = !!(infoHash && await cache.readFromHashCache(infoHash, fileIdx, sourceLang, 'rawworker')) } catch (_) {}
  if (!workerReady) {
    try {
      const fm = await readEmbedFailMarker(canonicalId, targetLang, embeddedTag)
      if (fm && !fm.expired) {
        log?.('HYBRID_EMBED_FAIL_CACHED', `${canonicalId}: prior '${fm.reason || 'fail'}' within TTL — skip local re-try; nudging off-box worker`)
        // The box can't extract this, but the off-box worker can — make sure the
        // job is queued even though we skip the futile local re-attempt.
        setImmediate(() => { maybeDispatchWorker(ctx, canonicalId, infoHash, fileIdx, sourceLang, cacheTag).catch(() => {}) })
        return { ok: false, reason: fm.reason || 'cached_fail', cachedFail: true }
      }
    } catch (_) {}
  }
  const result = await runHybridEmbedExtractionInner(ctx, canonicalId, directUrl, infoHash, fileIdx)
  if (result && result.ok === false && result.reason && !result.fromCache && !result.fromHashCache
      && !result.cachedFail && !HYBRID_NO_MARKER_REASONS.has(result.reason)) {
    try { await writeEmbedFailMarker(canonicalId, targetLang, embeddedTag, result.reason, result.detail) } catch (_) {}
  }
  return result
}

async function runHybridEmbedExtractionInner({ parsed, userConfig, targetLang, sourceLang, cacheTag, log, getTranslation }, canonicalId, directUrl, infoHash, fileIdx) {
  if (!directUrl || !/^https?:\/\//.test(directUrl)) return null

  const embeddedTag = cacheTag + EMBED_CACHE_SUFFIX
  // Cache already populated by another path? Skip silently.
  if (await cache.existsInCache(canonicalId, targetLang, embeddedTag)) {
    return { ok: true, embeddedTag, fromCache: true }
  }

  // Cross-user hash cache check (in case it was populated since we
  // last looked). Same key shape as regular embed extraction.
  if (infoHash) {
    // Episode-correctness: probe the per-file key for multi-file torrents
    // (fileIdx set); only fall back to the episode-agnostic movie-key for
    // genuinely single-file torrents (fileIdx null). Mixing them would let a
    // season pack serve one episode's subs for another.
    const probes = []
    if (fileIdx != null) probes.push(fileIdx)
    else probes.push(null)
    for (const idx of probes) {
      if (await cache.existsInHashCache(infoHash, idx, targetLang, cacheTag)) {
        const sharedSrt = await cache.readFromHashCache(infoHash, idx, targetLang, cacheTag)
        if (sharedSrt) {
          await cache.writeToCache(canonicalId, targetLang, sharedSrt, embeddedTag,
            { kind: 'AI', source: 'embedded', sharedHashHit: true, infoHash, fileIdx: idx, hybridViaCrossUser: true })
          log('HYBRID_XUSER_HIT', `${canonicalId} via cross-user (fileIdx=${idx}, hash=${infoHash.slice(0,8)}…)`)
          return { ok: true, embeddedTag, fromHashCache: true }
        }
      }
    }
  }

  const errLog = (() => { try { return require('./error-log') } catch { return null } })()
  // Host of the stream URL (e.g. aiostreams.elfhosted.com) — threaded into the
  // persisted failure warnings so we can tell WHICH source's playback URL the
  // embed extraction choked on (some proxies don't support the HTTP Range
  // requests ffmpeg needs to fetch just the subtitle bytes).
  const dHost = (() => { try { return new URL(directUrl).host } catch { return 'invalid-url' } })()
  log('HYBRID_EMBED_START', `${canonicalId} via directUrl (bypassing RD library lookup)`)

  try {
    const trackEnum = require('./mkv/track-enum')
    const extract = require('./mkv/subtitle-extract')

    // Step 0: pre-resolve redirects to the FINAL file host. aiostreams/MediaFusion
    // playback URLs 302 to the RD CDN; the header-read lib (follow-redirects) drops
    // the Range header on that cross-host hop → enum aborts at its byte cap →
    // "enumerate failed: undefined" (the exact Spy×Family S1E12 failure). Resolving
    // once means every Range request (enum + ffmpeg + streaming) hits the file host
    // directly with Range honored. Falls back to the original URL on any hiccup.
    let fetchUrl = directUrl
    try {
      const resolved = await trackEnum.resolveFinalUrl(directUrl)
      if (resolved && /^https?:\/\//.test(resolved) && resolved !== directUrl) {
        fetchUrl = resolved
        log('HYBRID_EMBED_RESOLVED', `${dHost} → ${(() => { try { return new URL(fetchUrl).host } catch { return 'final-host' } })()}`)
      }
    } catch (_) {}

    // Step 1: Range-fetch tracks header from the resolved final URL
    const enumRes = await trackEnum.enumerateTracks(fetchUrl)
    if (!enumRes.ok) {
      log('HYBRID_EMBED_ENUM_FAIL', enumRes.message)
      errLog?.recordWarning('hybrid-embed-extract',
        `${canonicalId}: MKV header read FAILED from ${dHost} — ${enumRes.message}. Stream URL likely doesn't support HTTP Range (needed to fetch the subtitle bytes).`,
        { canonicalId, reason: 'enum_failed', host: dHost })
      return { ok: false, reason: 'enum_failed', detail: enumRes.message }
    }
    log('HYBRID_EMBED_ENUM', enumRes.summary)
    if (!enumRes.hasTextSubs) {
      log('HYBRID_EMBED_NO_TEXT_SUBS', `image-only — skipping`)
      errLog?.recordWarning('hybrid-embed-extract',
        `${canonicalId}: file (${dHost}) has only image-based subs (PGS/VobSub), no text track to extract. Catalog/AI path used instead.`,
        { canonicalId, reason: 'no_text_subs', host: dHost, codecs: enumRes.imageTracks?.map(t => t.codec) })
      return { ok: false, reason: 'no_text_subs' }
    }

    // Step 2: Pick best text track
    const best = trackEnum.pickBestTrack(enumRes.textTracks, { sourceLang })
    if (!best) {
      log('HYBRID_EMBED_NO_BEST', '')
      return { ok: false, reason: 'no_best_track' }
    }

    // Step 3: Extract subtitle via streaming parse. Respect user's
    // configured cap (default 4GB now).
    const maxBytes = getEmbedMaxBytes(userConfig)
    // RAM guard (same as main path — Render 512MB).
    const RAM_LIMIT_MB_H = Number(process.env.EMBED_MEM_LIMIT_MB) || 400
    const rssMB_H = process.memoryUsage().rss / 1024 / 1024
    if (rssMB_H > RAM_LIMIT_MB_H) {
      log('HYBRID_EMBED_MEM_SKIP', `rss=${rssMB_H.toFixed(0)}MB > ${RAM_LIMIT_MB_H}MB — declining, retry next request`)
      return { ok: false, reason: 'low_memory' }
    }
    log('HYBRID_EMBED_EXTRACT_START', `track ${best.id} ${best.codec} lang=${best.lang}`)
    // Prefer RD's own Range-friendly CDN URL over the aiostreams proxy for the
    // actual byte-fetching: the proxy stalls ffmpeg's seek probe (proven live —
    // 30s, zero output). resolveRdDirectUrl guards on the EXACT infohash, so we
    // never switch releases; on any miss we keep the (redirect-resolved) proxy
    // URL → strict improvement, never a regression.
    let ffUrl = fetchUrl
    if (infoHash) {
      const rdDirect = await resolveRdDirectUrl(parsed, userConfig, infoHash, fileIdx, log)
      if (rdDirect) { ffUrl = rdDirect; log('HYBRID_EMBED_RD_DIRECT', 'ffmpeg + stream will use RD CDN (Range-friendly), not the proxy') }
    }
    // ⚡ FAST PATH (ffmpeg) — identical to the primary embed path: Range-fetch
    // ONLY the subtitle stream's scattered bytes (~5-25s vs the streaming
    // path's ~120s) so the result fits the long-poll window → in-place
    // delivery, no kapat-aç. Falls through to the streaming extractor on any
    // failure (binary missing, image-only, timeout).
    let ex = null
    let ffNoTextSub = false
    let ffMissing = false
    let ffProbeErr = ''
    // Off-box worker (GitHub Actions, .github/workflows/mkv-extract.yml) already
    // extracted this heavy file? Use that raw track exactly like a successful
    // local extract — skip ffmpeg + the streaming fallback, go straight to
    // translate + cache. This is the path that finally delivers MKV subs for the
    // 100+ stream files the free-tier box can't probe.
    if (infoHash) {
      try {
        const rawSrt = await cache.readFromHashCache(infoHash, fileIdx, sourceLang, 'rawworker')
        if (rawSrt && /-->|Dialogue:/.test(rawSrt)) {
          ex = { ok: true, srt: rawSrt, cueCount: (rawSrt.match(/-->/g) || []).length, bytesDownloaded: 0, elapsedMs: 0, via: 'worker' }
          log('HYBRID_EMBED_WORKER_HIT', `${canonicalId}: using off-box worker raw sub (${ex.cueCount} cues) — translating + caching`)
          bumpMetric('embed_worker_hit')
        }
      } catch (_) {}
    }
    // ⚡⚡ ZERO-DOWNLOAD PATH (AnimeTosho btih) — same as the main path: the
    // release's embedded subs are pre-extracted on AnimeTosho; a ~10KB fetch by
    // the EXACT playing infohash beats ffmpeg/streaming/worker and is perfectly
    // synced by construction. This is what cracks the 105-stream B-Global file.
    if (!ex && infoHash) {
      try {
        const at = await require('./subtitle/animetosho').fetchRawByInfoHash({ infoHash, timeoutMs: 20000 })
        if (at?.assText) {
          ex = { ok: true, srt: at.assText, cueCount: (at.assText.match(/Dialogue:/g) || []).length, bytesDownloaded: 0, elapsedMs: 0, via: 'animetosho' }
          log('HYBRID_EMBED_ANIMETOSHO_HIT', `${canonicalId}: pre-extracted ${at.lang} sub via btih (${at.title ? at.title.slice(0, 60) : '?'}) — perfect-sync, no MKV download`)
          bumpMetric('embed_animetosho_hit')
          try { errLog?.recordInfo('embed-animetosho', `${canonicalId}: embedded sub fetched pre-extracted from AnimeTosho by infohash — perfectly synced, ~10KB instead of the MKV`, { canonicalId, infoHash, title: at.title }) } catch (_) {}
        }
      } catch (atErr) { log('HYBRID_EMBED_ANIMETOSHO_ERR', atErr.message) }
    }
    try {
      const ff = require('./mkv/subtitle-extract-ffmpeg')
      const lang3 = (typeof LANG_ISO3 === 'object' && LANG_ISO3[sourceLang]) ? LANG_ISO3[sourceLang] : sourceLang
      const tFf = Date.now()
      const ffRes = ex ? null : await ff.extractSubtitleViaFfmpeg(ffUrl, { lang: lang3, timeoutMs: 50000 })
      if (ffRes?.srtText) {
        ex = { ok: true, srt: ffRes.srtText, cueCount: (ffRes.srtText.match(/-->/g) || []).length, bytesDownloaded: 0, elapsedMs: Date.now() - tFf, via: 'ffmpeg' }
        log('HYBRID_EMBED_FFMPEG_OK', `${ex.cueCount} cues in ${(ex.elapsedMs / 1000).toFixed(1)}s (ffmpeg fast-path, lang=${ffRes.lang || '?'})`)
      } else if (ffRes?.noTextSub) {
        ffNoTextSub = true
        log('HYBRID_EMBED_FFMPEG_NO_TEXT', 'ffmpeg read the file — no extractable text sub. Skipping the futile streaming download.')
      } else if (ffRes?.unreadable) {
        ffMissing = !!ffRes.ffmpegMissing
        ffProbeErr = ffRes.probeErr || ''
        log('HYBRID_EMBED_FFMPEG_UNREADABLE', `ffmpeg could not reach the sub bytes (binaryMissing=${ffMissing}) — streaming fallback ${ffMissing ? 'FULL cap' : 'BOUNDED 64MB/25s'}. probe: ${ffProbeErr.slice(-160)}`)
      }
    } catch (ffErr) { log('HYBRID_EMBED_FFMPEG_ERR', ffErr.message); ffMissing = /enoent|spawn|not found|command not found/i.test(ffErr.message || '') }
    // Same as the main path: ffmpeg confirmed no text sub → fast-fail, never stream
    // 100s of MB hunting a track that isn't there (the box-starving loop).
    if (!ex && ffNoTextSub) {
      log('HYBRID_EMBED_SKIP_STREAMING', `${canonicalId}: no text sub per ffmpeg — fast-fail`)
      return { ok: false, reason: 'no_text_sub' }
    }
    let cappedFallback = false
    if (!ex) {
      // BOUND the streaming fallback unless ffmpeg is genuinely missing. This is
      // the fix for the 250-483 MB box-starving downloads the user caught live.
      cappedFallback = !ffMissing
      ex = await extract.extractSrtFromUrl(ffUrl, {
        trackNumber: best.id,
        sourceLang,
        maxBytes: cappedFallback ? Math.min(maxBytes, FFMPEG_FALLBACK_MAX_BYTES) : maxBytes,
        ...(cappedFallback ? { timeoutMs: FFMPEG_FALLBACK_TIMEOUT_MS } : {}),
        onProgress: (b) => {
          if (Math.floor(b / (50 * 1024 * 1024)) > Math.floor((b - 1024 * 1024) / (50 * 1024 * 1024))) {
            log('HYBRID_EMBED_PROGRESS', `${(b / 1024 / 1024).toFixed(0)} MB`)
          }
        },
      })
    }
    if (!ex.ok) {
      // When we deliberately BOUNDED the fallback (ffmpeg ran but couldn't reach
      // the sub bytes), a "file too large" is OUR 64MB guard, not the user's cap →
      // sub_unreachable (silent, 12h TTL). Only an UNbounded run hitting the real
      // user cap is a genuine "raise the cap" case.
      const hitSizeCap = /file too large/i.test(ex.message)
      const reason = cappedFallback ? 'sub_unreachable' : (hitSizeCap ? 'too_large' : 'extract_failed')
      log('HYBRID_EMBED_EXTRACT_FAIL', `[${reason}] ${ex.message}`)
      errLog?.recordWarning('hybrid-embed-extract',
        `${canonicalId}: subtitle extraction FAILED from ${dHost} [${reason}] — ${ex.message}${ffProbeErr ? ` | ffmpeg-probe: ${ffProbeErr.slice(-160)}` : ''}`,
        { canonicalId, reason, host: dHost })
      // Heavy file the free-tier box can't extract → fire the off-box GitHub
      // Actions worker (fire-and-forget; no-op without GH_DISPATCH_TOKEN). It
      // mkvextracts on a 2-core runner + POSTs the raw sub to /api/embed/ingest;
      // the next open translates + caches it. THIS is what delivers MKV subs for
      // the 100+ stream files (Spy×Family etc.).
      setImmediate(() => { maybeDispatchWorker({ parsed, userConfig, log }, canonicalId, infoHash, fileIdx, sourceLang, cacheTag).catch(() => {}) })
      if (reason === 'too_large') {
        return { ok: false, reason: 'too_large', detail: ex.message }
      }
      bumpMetric('embed_fail'); bumpMetric(`embed_fail_${reason}`)
      return { ok: false, reason, detail: ex.message }
    }
    log('HYBRID_EMBED_EXTRACT_OK', `${ex.cueCount} cues, ${(ex.bytesDownloaded / 1024 / 1024).toFixed(0)} MB, ${(ex.elapsedMs / 1000).toFixed(1)}s`)
    bumpMetric('embed_ok')

    // Step 4: Strip tags, translate, rebuild SRT
    const blocks = parseSrt(convertAssToSrt(ex.srt)).map(b => ({
      ...b, text: stripDisplayTags(b.text),
    }))
    if (blocks.length === 0) {
      log('HYBRID_EMBED_PARSE_EMPTY', '')
      return { ok: false, reason: 'parse_empty' }
    }
    log('HYBRID_EMBED_TX_START', `${blocks.length} blocks`)
    const tx = getTranslation()
    const translatedRaw = await tx.translateBlocks(blocks)
    if (translatedRaw._partialFailure) {
      log('HYBRID_EMBED_TX_PARTIAL', `${translatedRaw._partialFailure.failedLines} lines failed`)
      return {
        ok: false, reason: 'tx_partial',
        detail: `${translatedRaw._partialFailure.failedLines}/${translatedRaw._partialFailure.totalBatches * 5} lines failed`,
      }
    }
    const translatedClean = translatedRaw.map(b => ({
      ...b, text: stripDisplayTags(b.text),
    }))
    const outSrt = repairTurkishMojibake(rebuildSrt(repairTimingQC(translatedClean)))
    // Defense-in-depth: never cache an EMPTY translation (silent blank for 30d).
    if (!translatedClean.length || translatedClean.every(b => !String(b.text || '').trim())) {
      log('HYBRID_EMBED_TX_EMPTY', 'translation produced no usable text — not caching empty')
      return { ok: false, reason: 'tx_empty' }
    }
    // #73 Auto-QC: don't cache a clearly-bad translation as final.
    try {
      const _badCheck = detectBadTranslation(outSrt, { targetLang })
      if (_badCheck.bad) {
        log('HYBRID_EMBED_TX_BAD_QUALITY', `Auto-QC flagged — ${_badCheck.reason} — NOT caching hybrid embed as final`)
        return { ok: false, reason: 'tx_bad_quality', detail: _badCheck.reason }
      }
    } catch (_qcErr) {
      log('HYBRID_EMBED_TX_QC_ERR', `detectBadTranslation threw: ${_qcErr?.message} — proceeding to cache`)
    }

    // Step 5: Cache per-imdb + cross-user (so future requests for the
    // same content from ANY user are instant)
    await cache.writeToCache(canonicalId, targetLang, outSrt, embeddedTag, {
      kind: 'AI', source: 'embedded', codec: ex.codec, trackLang: ex.language,
      via: 'directUrl-hybrid',
    })
    if (infoHash) {
      try {
        // Episode-correctness: movie-key (fileIdx=null) only for single-file
        // (fileIdx == null). Multi-file (specific fileIdx) → per-file key only,
        // so a season pack never serves one episode's subs for another.
        // Movie-key only for MOVIES (same semantic gate as the main path).
        if (parsed.kind === 'movie' && fileIdx == null) {
          await cache.writeToHashCache(infoHash, null, targetLang, outSrt, cacheTag, {
            kind: 'AI', source: 'embedded', codec: ex.codec, trackLang: ex.language,
            firstSeenCanonicalId: canonicalId, fileIdx: null, via: 'hybrid',
          })
        } else if (fileIdx != null) {
          await cache.writeToHashCache(infoHash, fileIdx, targetLang, outSrt, cacheTag, {
            kind: 'AI', source: 'embedded', codec: ex.codec, trackLang: ex.language,
            firstSeenCanonicalId: canonicalId, fileIdx, via: 'hybrid',
          })
        }
        log('HYBRID_EMBED_HASH_CACHE_WRITE', `${canonicalId} → cross-user cache (hash=${infoHash.slice(0,8)}…, fileIdx=${fileIdx})`)
      } catch (cacheErr) {
        log('HYBRID_EMBED_HASH_CACHE_FAIL', `${canonicalId}: ${cacheErr.message}`)
      }
    }

    // Bandwidth telemetry (same as regular extraction)
    const observedMBps = ex.elapsedMs > 0
      ? ((ex.bytesDownloaded || 0) / 1024 / 1024) / (ex.elapsedMs / 1000) : 0
    log('HYBRID_EMBED_CACHED', `✓ ${canonicalId} via directUrl — ${observedMBps.toFixed(1)}MB/s over ${(ex.elapsedMs / 1000).toFixed(1)}s`)
    errLog?.recordInfo('hybrid-embed-extract',
      `✓ Hybrid embed extracted (no Play needed) for ${canonicalId} — ${blocks.length} lines @ ${observedMBps.toFixed(1)}MB/s.`,
      {
        canonicalId, lines: blocks.length, downloadMs: ex.elapsedMs,
        bytesDownloaded: ex.bytesDownloaded,
        observedMBps: Number(observedMBps.toFixed(2)),
        via: 'directUrl', infoHash,
      })
    return { ok: true, embeddedTag, codec: ex.codec, language: ex.language }
  } catch (err) {
    log('HYBRID_EMBED_FAIL', `${canonicalId}: ${err.message}`)
    errLog?.recordWarning('hybrid-embed-extract',
      `Hybrid extraction errored for ${canonicalId}: ${err.message}`,
      { canonicalId })
    return null
  }
}

// Public entry point for hybrid extraction. Registers in EMBED_INFLIGHT
// so the live-URL pattern (cache-hit branch + grace timeout) works the
// same as for regular extraction. Also writes skip markers for visible-
// fail reasons identical to runEmbedExtraction.
function startHybridEmbed(params, directUrl, infoHash, fileIdx) {
  const { parsed, targetLang, cacheTag, log } = params
  const canonicalId = parsed.kind === 'series'
    ? `${parsed.imdbId}:${parsed.season ?? 1}:${parsed.episode ?? 1}`
    : parsed.imdbId

  // Already running? Join it (avoid double-extract).
  const existing = EMBED_INFLIGHT.get(canonicalId)
  if (existing) {
    log('HYBRID_EMBED_JOIN_INFLIGHT', canonicalId)
    return existing
  }

  // Sync sentinel BEFORE async chain — same race-prevention pattern as
  // startOrJoinEmbed. Plant before chain construction so concurrent
  // entrants see the in-flight entry from tick 0.
  let resolveSentinel
  const sentinel = new Promise(r => { resolveSentinel = r })
  EMBED_INFLIGHT.set(canonicalId, sentinel)

  const promise = runHybridEmbedExtraction(params, canonicalId, directUrl, infoHash, fileIdx)
    .catch(err => {
      log('HYBRID_EMBED_UNCAUGHT', err.message)
      return null
    })
    .then(async (result) => {
      // Skip marker for visible-fail reasons. Same TOCTOU defense as
      // startOrJoinEmbed: if a concurrent real SRT landed during our
      // extraction, don't overwrite it with a placeholder.
      if (result && result.ok === false && EMBED_REASON_TO_PLACEHOLDER_KIND[result.reason]) {
        try {
          const embeddedTag = cacheTag + EMBED_CACHE_SUFFIX
          const realExists = await cache.existsInCache(canonicalId, targetLang, embeddedTag)
          if (realExists) {
            const meta = await cache.readMetadata(canonicalId, targetLang, embeddedTag).catch(() => null)
            if (meta && !meta.embedFailed && !meta.skipped) {
              log('HYBRID_EMBED_SKIP_BAIL', `${canonicalId} hybrid skipped but real SRT exists`)
              return result
            }
          }
          const placeholderSrt = buildSkipSrt(result.reason, result.detail)
          await cache.writeToCache(canonicalId, targetLang, placeholderSrt, embeddedTag, {
            skipped: true,
            skipReason: result.reason,
            skipDetail: result.detail || null,
            skipTtlMs: EMBED_SKIP_TTL_MS[result.reason] || 60 * 60 * 1000,
            via: 'hybrid',
          })
          log('HYBRID_EMBED_SKIP_MARKER', `${canonicalId} reason=${result.reason}`)
        } catch (_) {}
      }
      return result
    })
    .finally(() => {
      EMBED_INFLIGHT.delete(canonicalId)
      resolveSentinel()
    })

  // Replace sentinel with the real promise so future joiners get the same result.
  EMBED_INFLIGHT.set(canonicalId, promise)
  return promise
}

// Module-level Torrentio probe cache. Stream lists for an imdb id don't
// churn quickly (releases get uploaded over days, not seconds) — we
// safely cache for 1 hour to avoid hammering torrentio.strem.fun on
// every request. Bounded at 500 entries to prevent memory bloat.
const TORRENTIO_CACHE = new Map()  // canonicalId -> { ts, top: {filename, releaseName, infoHash} | null, rateLimited? }
const TORRENTIO_TTL_MS = 60 * 60 * 1000
const TORRENTIO_MAX = 500
// When ElfHosted (aiostreams/mediafusion) hands back rate-limit PLACEHOLDER streams
// (count>0 but validCount 0 → dispatcher sets tried[].skipped), re-probing on EVERY
// request just sustains the throttle (the exact loop that left the user stream-less
// for hours). Cache a SHORT negative so we back off and let ElfHosted recover, instead
// of hammering it. GENUINE no-streams (no markers) is NOT cached — config/library can
// change, so those re-probe normally. Env-tunable.
const STREAM_PROBE_BACKOFF_MS = Number(process.env.STREAM_PROBE_BACKOFF_MS) || 90_000

async function probeReleaseHint(parsed, userConfig, log) {
  const key = parsed.kind === 'series'
    ? `${parsed.imdbId}:${parsed.season}:${parsed.episode}`
    : parsed.imdbId
  const cached = TORRENTIO_CACHE.get(key)
  if (cached) {
    // Positive hits live the full hour; rate-limit backoff entries expire fast so a
    // recovered ElfHosted gets re-probed soon (and we stop re-hammering meanwhile).
    const ttl = cached.rateLimited ? STREAM_PROBE_BACKOFF_MS : (cached.top ? TORRENTIO_TTL_MS : 0)
    if (Date.now() - cached.ts < ttl) return cached.top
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
    // Only cache POSITIVE results (an actual stream found). Negative
    // results were getting cached for 1h, so when the user's config
    // changed mid-cache-window (e.g. added an AIOStreams URL), fresh
    // requests for the same imdb id kept returning the stale "no
    // streams" from the OLD config without ever re-calling the
    // dispatcher with the new config. User wouldn't see AIO tried for
    // already-cached-as-empty episodes until 1h TTL expired.
    if (summary) {
      TORRENTIO_CACHE.set(key, { ts: Date.now(), top: summary })
    } else if ((res.tried || []).some(t => t && t.skipped)) {
      // No usable stream AND ≥1 source returned rate-limit placeholders → short
      // backoff so we stop re-hammering ElfHosted on every request (which is what
      // sustained the throttle). Recovers automatically after STREAM_PROBE_BACKOFF_MS.
      TORRENTIO_CACHE.set(key, { ts: Date.now(), top: null, rateLimited: true })
      log('STREAM_RL_BACKOFF', `${parsed.imdbId} — sources rate-limited, backing off ${Math.round(STREAM_PROBE_BACKOFF_MS / 1000)}s`)
    }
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
  // MyAnimeList ids from anime catalog addons: "mal:50265:1" (episode) or
  // "mal:50265:2:5" (season:episode). Mapped to imdb via mapMalToImdb (Jikan
  // title → Cinemeta search). Without this, MAL ids fell through to null →
  // empty subtitles → "no external subtitle available" (e.g. Spy x Family).
  if (rawId.startsWith('mal:')) {
    const p = rawId.split(':')
    let season = 1, episode = null
    if (p.length >= 4) { season = Number(p[2]); episode = Number(p[3]) }
    else if (p.length === 3) { episode = Number(p[2]) }
    return { kind: 'mal', malId: p[1], season, episode, raw: rawId }
  }
  // anidb / anilist / simkl — anime ids with ABSOLUTE episode (like mal/kitsu):
  // "anidb:17074:1". Resolved to imdb via the bundled anime cross-map.
  for (const src of ['anidb', 'anilist', 'simkl']) {
    if (rawId.startsWith(src + ':')) {
      const p = rawId.split(':')
      return { kind: src, sourceId: p[1], season: 1, episode: p[2] != null ? Number(p[2]) : null, raw: rawId }
    }
  }
  // tmdb / tvdb — tt-style "id:season:episode" (or "tmdb:movie:NNN", or bare = movie).
  for (const src of ['tmdb', 'tvdb']) {
    if (rawId.startsWith(src + ':')) {
      const p = rawId.split(':')
      if (p[1] === 'movie' || p[1] === 'series') {
        return { kind: src, sourceId: p[2], isMovie: p[1] === 'movie', season: p[3] != null ? Number(p[3]) : 1, episode: p[4] != null ? Number(p[4]) : null, raw: rawId }
      }
      if (p.length >= 4) return { kind: src, sourceId: p[1], season: Number(p[2]), episode: Number(p[3]), raw: rawId }
      if (p.length === 3) return { kind: src, sourceId: p[1], season: 1, episode: Number(p[2]), raw: rawId }
      return { kind: src, sourceId: p[1], isMovie: true, raw: rawId }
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
//
// Labels surface WHERE the sub came from so the user can tell whether
// it was AI-translated from OpenSubtitles, AI-translated from an MKV
// embedded track, or a native Turkish hit that bypassed translation:
//   Türkçe (AI)                         → fallback, source unknown
//   Türkçe (AI · gestdown)              → AI-translated from Gestdown
//   Türkçe (AI · embedded · opensubs)   → AI-translated from MKV (Day 3),
//                                          with the prior catalog hint
//   Türkçe (TR · subdl)                 → native TR sub from SubDL,
//                                          no translation needed (smart-skip)
//
// `suffix` is the legacy parameter (just appends to "AI · " prefix);
// new code uses `kind` + `source` for cleaner composition. Both work.
function buildSubtitleEntry({ canonicalId, targetLang, url, suffix, kind, source }) {
  const cleanId = String(canonicalId).replace(/:/g, '_')
  const displayName = LANG_DISPLAY[targetLang] || targetLang.toUpperCase()
  // === Embed entry category tab — SubMaker-pattern ===
  //
  // User memory: "Submaker bir zamanlar 'Make Turkish' diye kendi klasör
  // açıyordu". Verified by reading xtremexq/StremioSubMaker source:
  // src/handlers/subtitles.js line 3576: `lang: \`xEmbed (${langName})\``.
  // The trick: write a non-ISO string to the `lang` field. Stremio's
  // `langs` package fails the lookup (no match in alpha2/3/ietf tables)
  // and falls back to using the raw string as the picker tab name. Same
  // mechanism that makes 'und' show up as "Unknown" — but here we get
  // a self-named tab that users immediately understand.
  //
  // BCP 47 variants like `tur-x-mkv` did NOT work on the user's Omni iOS
  // build: clients with smart-fallback (Omni iOS appears to) collapse the
  // suffix back to the base 'tur' code, putting embed entries back into
  // the standard Turkish tab — invisible distinction. SubMaker's
  // completely non-standard string avoids that fallback path entirely.
  //
  // Result: embed entries get their own "Submarine MKV" tab next to
  // "Turkish". Catalog entries stay in Turkish (so they cohabit with
  // other addons' Turkish subs as users expect). Sync-rescue / MKV-
  // specific entries are one tab-tap away.
  const isEmbed = kind === 'embed' || suffix === 'embedded' || (suffix && suffix.startsWith('embedded'))
  // THREE tabs (user request — "ai çeviri olanlar için ayrı bi kategori"):
  //   • Submarine MKV → embed tracks pulled from the user's own file (✓ sync)
  //   • Türkçe (standard 'tur') → NATIVE hits — a real human/ready Turkish sub
  //       (kind 'TR'), no machine translation. Stays in the standard tab so it
  //       cohabits with other addons' native Turkish subs, where users look
  //       for "trustworthy real" subtitles.
  //   • Submarine AI → Gemini-translated entries (everything else). Own tab so
  //       the user can tell at a glance which entries are machine-translated.
  // The non-ISO tab strings use the SubMaker trick (Stremio's langs lookup
  // fails → uses the raw string as the picker tab name); 'Submarine MKV' is
  // already proven on the user's Omni iOS build, so 'Submarine AI' rides the
  // same mechanism.
  const isNativeTR = !isEmbed && kind === 'TR'
  const baseLang = LANG_ISO3[targetLang] || targetLang
  // GROUPING via lang — the ONLY lever on Omni. DEFINITIVE evidence
  // (2026-06-02 screenshots): Omni iOS IGNORES our label/name entirely and
  // shows its generic "Subtitle (Submarine)" template for EVERY entry, so two
  // entries under one lang look identical and the user can't tell them apart.
  // The ONLY visible differentiator is the lang string, which Omni renders as
  // the picker GROUP name. So each type gets its OWN group:
  //   embed → "MKV"  (the user's term for their perfect-sync, from-their-file
  //                   extraction — they explicitly want it as a separate group)
  //   AI    → "AI"   (Gemini translation)
  //   native ready → real ISO ('tur' → "Turkish", cohabits with library subs)
  // NOTE: an earlier "MKV group = 0 text" symptom was almost certainly a Render
  // free-tier COLD-START timeout (now eliminated by the cron-job.org keep-warm),
  // NOT the lang itself — SubMaker-style addons use custom-lang groups in
  // production and they render. To be confirmed live now that the server stays
  // warm. isEmbed / isNativeTR are also used below for typeEmoji.
  // ── GROUPING WORKS on Omni after all — CORRECTED 2026-06-03 (user-confirmed) ──
  // Earlier "MKV group renders empty" reports were CONFOUNDED: the embed was
  // still extracting (238-byte placeholder) and/or the Render free tier was
  // cold-starting (the SRT fetch timed out). With the cron-job.org keep-warm +
  // ready cached content, the user confirmed LIVE that a custom-lang "MKV" group
  // DOES render its text. So we DO group by lang. Note: a 2-letter code ("AI")
  // mis-parses to ISO-639-1 → "Unknown" group, so AI uses a 3-char tag.
  // ── 2026-06-14 REVERSAL → standard ISO group (LIVE-EVIDENCED) ──
  // User's Spy×Family S2E1 picker: our custom-lang groups ("MKV" / "AI ÇEVİRİ")
  // were DROPPED ENTIRELY by Omni iOS, while a competitor's standard "Turkish"
  // entry rendered. Server logs PROVE our addon returned the subs (AI ÇEVİRİ +
  // MKV, 483 lines) — Omni just discarded the non-ISO groups. And it's
  // INCONSISTENT: the custom groups rendered for S1E16 but vanished for S2E1.
  // Invisible > distinct: a sub the user never sees is worthless. So ALL real
  // Turkish subtitle entries now use the standard ISO 'tur' group → renders
  // reliably, RIGHT NEXT TO other addons' Turkish subs (head-to-head). The
  // embed-vs-AI distinction is preserved in the entry LABEL for clients that
  // render it (Desktop/Web); Omni collapses labels regardless, so for Omni
  // visibility beats distinction. (Placeholders keep their own custom groups via
  // buildPlaceholderEntry, so "press Play first" stubs don't pollute Turkish.)
  const langCode3 = baseLang   // 'tur' for Turkish — was: isEmbed?'MKV':isNativeTR?baseLang:'AI ÇEVİRİ'

  // Sanitize source/suffix/kind for the display name — strict subtitle
  // clients (Omni iOS) truncate display strings at colons. So replace
  // any inbound colons with hyphens before composing the parenthetical.
  // Affects retroactively too — cache meta sidecars written before the
  // wyzie.js fix still have "wyzie:charlie" and need normalizing here.
  const safe = (s) => s == null ? s : String(s).replace(/:/g, '-')
  source = safe(source)
  suffix = safe(suffix)
  kind = safe(kind)

  // Compose the parenthetical tag. Embed entries get a "✓ sync" marker
  // so the user knows AT PICK TIME (not just on the config page) that
  // this entry is extracted from their own RD file = zero sync drift.
  // Beta-test finding: the perfect-sync value was invisible in the picker
  // — "Türkçe (embed · Judas)" gave no hint it won't drift. Now it reads
  // "Türkçe (✓ sync · Judas)".
  const isEmbedTag = kind === 'embed' || suffix === 'embedded' || (suffix && suffix.startsWith('embedded'))
  // OMNI/iOS LABEL REALITY (user screenshot 2026-06-02): emoji-prefixed labels
  // (🎬/✅/🤖 + parentheticals) are NOT rendered — Omni DROPS the whole label
  // and shows its generic "Subtitle (Submarine)" template, so every one of our
  // rows looked identical and the user couldn't tell them apart ("ne hangisi
  // anlamıyorum"). A COEXISTING addon's PLAIN-ASCII label rendered fine in the
  // SAME picker. So we emit plain ASCII (no emoji, no diacritics — maximal
  // client compatibility) that Omni actually displays; each type is a distinct,
  // self-explanatory phrase. This string IS the whole visible label.
  let tag
  if (isEmbedTag) {
    // OURS — extracted from the user's own video file (+ Gemini-translated) =
    // perfect sync, the best pick. "(en iyi)" flags it as the one to choose.
    tag = 'Submarine - senin dosyandan (en iyi)'
  } else if (isNativeTR) {
    // Ready human Turkish from a subtitle library.
    tag = 'Hazir Turkce altyazi'
  } else {
    // Our Gemini AI translation.
    tag = 'Submarine - AI ceviri'
  }

  // Stable id per (lang, episode, distinct-source) so Stremio's per-sub
  // preference memory survives across requests. Old IDs (no suffix/source)
  // stay unchanged to avoid breaking existing user prefs.
  //
  // Defensive: when idTagRaw is empty (legacy/cache-only paths with no
  // source meta), fall back to a stable short hash of the URL so two
  // empty-tag entries in the same response don't collide. Picked over
  // Date.now() because the cache URL itself is the stable distinct
  // identity — every variant has a different cache filename.
  let idTagRaw = suffix || source
  // A catalog entry (kind 'AI') and an embed entry (kind 'embed') can carry
  // the SAME source name (e.g. both "gestdown") → identical ids → Stremio
  // silently dedups and the user loses either the AI or the perfectly-synced
  // embed row. Discriminate embed ids so BOTH survive in the picker.
  if (isEmbedTag) idTagRaw = idTagRaw ? `embed-${idTagRaw}` : 'embed'
  if (!idTagRaw && url) {
    idTagRaw = require('crypto').createHash('sha1').update(String(url)).digest('hex').slice(0, 8)
  }
  const id = idTagRaw
    ? `smartsubs-${targetLang}-${cleanId}-${idTagRaw.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
    : `smartsubs-${targetLang}-${cleanId}`

  // Stremio addon SDK contract: the documented field for human-readable
  // entry labels is `label` (added to stremio-core via PR #947, Mar 2026).
  // Older code paths used `name` — but per stremio-core's deserializer,
  // `name` has never been in the spec, just silently dropped. Omni iOS
  // modern builds render `label` directly in the picker without applying
  // the "Subtitle (Submarine • TR)" template override, which is what
  // makes multi-entry responses (catalog + variant + embed) visually
  // distinguishable to the user.
  //
  // Keep `name` as a legacy fallback for any extra-old clients that
  // might still read it — the SDK drops unknown fields harmlessly.
  // The plain-ASCII `tag` above IS the full label (no emoji wrapper — Omni
  // drops emoji-laden labels to its generic "Subtitle (Submarine)" template;
  // see the note above). isEmbed/isNativeTR already selected the wording.
  void displayName
  const displayLabel = tag
  return {
    id,
    url,
    lang: langCode3,
    label: displayLabel,
    name: displayLabel,
  }
}

// Kitsu → IMDB mapping via the kitsu.io API.
// Anime addons (Torrentio, etc.) emit ids like "kitsu:anime:12345:3".
// Two-tier cache (Selin #2 fix): successful mappings stay forever; null
// (failed) mappings TTL out in 5 minutes so a transient kitsu.io outage
// doesn't poison the cache permanently.
// Audit 2026-07-02 (finding F1): KITSU_CACHE/MAL_CACHE keys are derived
// from the incoming Stremio id (kitsuId / malId::episode) — i.e. USER-
// SUPPLIED, via a public unauthenticated route (/:cfg/subtitles/series/
// kitsu:anime:<any-number>:<ep>.json). Neither cache had ANY eviction, so
// a long-running keepalive process (this server is kept warm 24/7) that
// serves enough distinct/garbage ids accumulates them forever — a slow,
// unbounded memory leak on a 512MB free-tier box. Bounded to a generous
// cap; oldest entry evicted first (Map preserves insertion order) —
// mirrors the CONTENT_META_MAX pattern already used above for CONTENT_META_CACHE.
const BOUNDED_CACHE_MAX = 5000
function boundedMapSet(map, key, value) {
  if (map.size >= BOUNDED_CACHE_MAX && !map.has(key)) {
    const oldestKey = map.keys().next().value
    map.delete(oldestKey)
  }
  map.set(key, value)
}

const KITSU_CACHE = new Map() // kitsuId → { imdbId, type, negativeUntil? }
const KITSU_NEGATIVE_TTL_MS = 5 * 60 * 1000

// Resolve an anime TITLE to an IMDB id via Cinemeta's search catalog.
// Used as the kitsu-mapping fallback when kitsu's /mappings has no direct
// imdb entry (the common case — kitsu mostly carries anidb/mal/tvdb, imdb
// is rare). Tries series catalog first (most anime), then movie catalog.
async function cinemetaSearchToImdb(title) {
  if (!title) return null
  const { safeFetch } = require('./safe-fetch')
  const q = encodeURIComponent(title.slice(0, 80))
  for (const type of ['series', 'movie']) {
    try {
      const res = await safeFetch(
        `https://v3-cinemeta.strem.io/catalog/${type}/top/search=${q}.json`,
        {}, { provider: 'cinemeta', timeoutMs: 5000, allowAnyPublicHost: true })
      if (!res.ok) continue
      const json = await res.json()
      const metas = Array.isArray(json?.metas) ? json.metas : []
      // Prefer an exact-ish title match; fall back to the top result.
      const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
      const want = norm(title)
      const hit = metas.find(m => norm(m.name) === want) || metas[0]
      const imdbId = hit?.imdb_id || (String(hit?.id || '').startsWith('tt') ? hit.id : null)
      if (imdbId) return { imdbId, type }
    } catch (_) { /* try next type */ }
  }
  return null
}

async function mapKitsuToImdb(parsed) {
  const cacheKey = `${parsed.kitsuId}::${parsed.episode ?? ''}`
  const cached = KITSU_CACHE.get(cacheKey)
  if (cached) {
    if (cached.imdbId) {
      return { kind: cached.type === 'movie' ? 'movie' : 'series', imdbId: cached.imdbId, season: 1, episode: parsed.episode || 1, raw: parsed.raw }
    }
    if (cached.negativeUntil && Date.now() < cached.negativeUntil) return null
    KITSU_CACHE.delete(cacheKey)  // stale negative; re-fetch
  }
  // Offline cross-map FIRST — instant, no kitsu.io/Cinemeta hops, for known anime.
  try {
    const off = require('./anime-id-map').resolve('kitsu', parsed.kitsuId)
    if (off && off.imdbId) {
      boundedMapSet(KITSU_CACHE, cacheKey, { imdbId: off.imdbId, type: off.type })
      log('KITSU_MAP_OFFLINE', `${parsed.kitsuId} → ${off.imdbId} (anime-map, ${off.type})`)
      return { kind: off.type === 'movie' ? 'movie' : 'series', imdbId: off.imdbId, season: 1, episode: parsed.episode || 1, raw: parsed.raw }
    }
  } catch (_) {}
  try {
    const { safeFetch } = require('./safe-fetch')

    // Strategy 1: kitsu /mappings → direct imdb externalSite (rare but exact)
    const res = await safeFetch(`https://kitsu.io/api/edge/anime/${parsed.kitsuId}/mappings`, {
      headers: { 'Accept': 'application/vnd.api+json' },
    }, { provider: 'kitsu', timeoutMs: 8000 }).catch(() => null)
    if (res && res.ok) {
      const json = await res.json()
      const imdb = (json.data || []).find(m => /imdb/i.test(m.attributes?.externalSite || ''))
      if (imdb?.attributes?.externalId) {
        const imdbRaw = imdb.attributes.externalId
        const imdbId = imdbRaw.startsWith('tt') ? imdbRaw : `tt${imdbRaw}`
        boundedMapSet(KITSU_CACHE, cacheKey, { imdbId, type: 'series' })
        log('KITSU_MAP_DIRECT', `${parsed.kitsuId} → ${imdbId} (kitsu imdb mapping)`)
        return { kind: 'series', imdbId, season: 1, episode: parsed.episode || 1, raw: parsed.raw }
      }
    }

    // Strategy 2 (NEW): kitsu has no imdb mapping for MOST anime. Fetch the
    // anime's canonical title and resolve it via Cinemeta search. This is
    // what closes the biggest content-discovery gap — kitsu-id anime were
    // returning ZERO entries because every provider got queried with an
    // unmapped id. Production QA: Cowboy Bebop (kitsu:anime:11469) had no
    // imdb mapping but the title resolves cleanly.
    const detRes = await safeFetch(`https://kitsu.io/api/edge/anime/${parsed.kitsuId}`, {
      headers: { 'Accept': 'application/vnd.api+json' },
    }, { provider: 'kitsu', timeoutMs: 8000 }).catch(() => null)
    if (detRes && detRes.ok) {
      const detJson = await detRes.json()
      const attrs = detJson?.data?.attributes || {}
      const titles = [
        attrs.canonicalTitle,
        attrs.titles?.en,
        attrs.titles?.en_jp,
        attrs.titles?.en_us,
        ...(Array.isArray(attrs.abbreviatedTitles) ? attrs.abbreviatedTitles : []),
      ].filter(Boolean)
      for (const title of titles) {
        const found = await cinemetaSearchToImdb(title)
        if (found?.imdbId) {
          boundedMapSet(KITSU_CACHE, cacheKey, { imdbId: found.imdbId, type: found.type })
          log('KITSU_MAP_TITLE', `${parsed.kitsuId} "${title}" → ${found.imdbId} via Cinemeta search (${found.type})`)
          return {
            kind: found.type === 'movie' ? 'movie' : 'series',
            imdbId: found.imdbId,
            season: 1,
            episode: parsed.episode || 1,
            raw: parsed.raw,
          }
        }
      }
      log('KITSU_MAP_NO_CINEMETA', `${parsed.kitsuId} titles [${titles.slice(0, 2).join(', ')}] → no Cinemeta match`)
    }

    boundedMapSet(KITSU_CACHE, cacheKey, { negativeUntil: Date.now() + KITSU_NEGATIVE_TTL_MS })
    return null
  } catch (err) {
    log('KITSU_MAP_ERR', `${parsed.kitsuId}: ${err.message}`)
    boundedMapSet(KITSU_CACHE, cacheKey, { negativeUntil: Date.now() + KITSU_NEGATIVE_TTL_MS })
    return null
  }
}

// MyAnimeList → IMDB mapping. Anime catalog addons emit "mal:<malId>:<ep>"
// (or ":<season>:<ep>"). Jikan (the MAL API) gives the canonical title; we
// resolve it to imdb via the SAME Cinemeta search the kitsu path uses. Without
// this every MAL-id anime returned ZERO subtitles (reproduced live: Spy x Family
// mal:50265:1 → empty → "no external subtitle available"). Mirrors
// mapKitsuToImdb Strategy 2.
const MAL_CACHE = new Map() // malId::ep → { imdbId, type, negativeUntil? }
const MAL_NEGATIVE_TTL_MS = 5 * 60 * 1000
async function mapMalToImdb(parsed) {
  const cacheKey = `${parsed.malId}::${parsed.episode ?? ''}`
  const cached = MAL_CACHE.get(cacheKey)
  if (cached) {
    if (cached.imdbId) {
      return { kind: cached.type === 'movie' ? 'movie' : 'series', imdbId: cached.imdbId, season: parsed.season || 1, episode: parsed.episode || 1, raw: parsed.raw }
    }
    if (cached.negativeUntil && Date.now() < cached.negativeUntil) return null
    MAL_CACHE.delete(cacheKey)
  }
  // Offline cross-map FIRST — instant, no API hop, covers ~8.6k well-known
  // anime (all popular titles). Live Jikan→Cinemeta below is the fallback for
  // niche/brand-new titles not yet in the bundled map.
  try {
    const off = require('./anime-id-map').resolve('mal', parsed.malId)
    if (off && off.imdbId) {
      boundedMapSet(MAL_CACHE, cacheKey, { imdbId: off.imdbId, type: off.type })
      log('MAL_MAP_OFFLINE', `mal:${parsed.malId} → ${off.imdbId} (anime-map, ${off.type})`)
      return { kind: off.type === 'movie' ? 'movie' : 'series', imdbId: off.imdbId, season: parsed.season || 1, episode: parsed.episode || 1, raw: parsed.raw }
    }
  } catch (_) {}
  try {
    const { safeFetch } = require('./safe-fetch')
    const res = await safeFetch(`https://api.jikan.moe/v4/anime/${encodeURIComponent(parsed.malId)}`,
      {}, { provider: 'jikan', timeoutMs: 8000, allowAnyPublicHost: true }).catch(() => null)
    if (res && res.ok) {
      const json = await res.json()
      const a = json?.data || {}
      const titles = [
        a.title_english,
        a.title,
        ...(Array.isArray(a.titles) ? a.titles.map(t => t?.title) : []),
      ].filter(Boolean)
      for (const title of titles) {
        const found = await cinemetaSearchToImdb(title)
        if (found?.imdbId) {
          boundedMapSet(MAL_CACHE, cacheKey, { imdbId: found.imdbId, type: found.type })
          log('MAL_MAP_TITLE', `mal:${parsed.malId} "${title}" → ${found.imdbId} via Cinemeta search (${found.type})`)
          return {
            kind: found.type === 'movie' ? 'movie' : 'series',
            imdbId: found.imdbId,
            season: parsed.season || 1,
            episode: parsed.episode || 1,
            raw: parsed.raw,
          }
        }
      }
      log('MAL_MAP_NO_CINEMETA', `mal:${parsed.malId} titles [${titles.slice(0, 2).join(', ')}] → no Cinemeta match`)
    }
    boundedMapSet(MAL_CACHE, cacheKey, { negativeUntil: Date.now() + MAL_NEGATIVE_TTL_MS })
    return null
  } catch (err) {
    log('MAL_MAP_ERR', `mal:${parsed.malId}: ${err.message}`)
    boundedMapSet(MAL_CACHE, cacheKey, { negativeUntil: Date.now() + MAL_NEGATIVE_TTL_MS })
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

  // Build dispatchers lazily but ONCE. Single-source-of-truth for `ready`
  // (Selin's finding #1 — kill double-build). Moved ABOVE cacheTag (was
  // below) so cacheTag can derive from the dispatcher's actual resolution
  // — see audit note below.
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

  // Cache fingerprint: when the user changes provider/model, old translations
  // become stale (Murat's finding #1). Embed the primary provider+model in
  // the cache key so model upgrades invalidate automatically.
  //
  // Audit 2026-07-02 (finding B4): this used to re-derive "primary" from a
  // fixed-order scan of userConfig._providers.translation, completely
  // ignoring the user's translationOrder (dispatcher.buildDispatcher
  // already respects it) — so reordering providers, or landing on the
  // env-GEMINI-key/keyless-gtranslate-floor fallback (neither has a
  // _providers entry), left the tag unchanged and the cache never
  // invalidated even though the ACTUAL translator changed. Now derives
  // straight from getTranslation().enabled[0] — the dispatcher's one
  // source of truth for what will actually run. Format kept identical
  // (`${id}_${model}${pv}`) so this doesn't itself mass-invalidate cache.
  const cacheTag = (() => {
    // Prompt version suffix — a prompt/rule change (e.g. the devrik fix) must
    // invalidate cached translations the same way a model change does, else a
    // re-watched episode serves the OLD output for its 30-day TTL.
    const pv = (() => { try { return '_' + require('./translation/common').PROMPT_V } catch (_) { return '' } })()
    const primary = getTranslation().enabled?.[0]
    if (primary) {
      const modelPart = (primary.model || '').replace(/[^a-zA-Z0-9]/g, '')
      return `${primary.id}_${modelPart}${pv}`
    }
    // Dispatcher isn't ready at all (no provider, not even the keyless
    // floor — shouldn't normally happen) — stable fallback tag.
    return 'gemini_' + (userConfig.geminiModel || 'default').replace(/[^a-zA-Z0-9]/g, '') + pv
  })()

  const ready = v.ok && getTranslation().ready
  const errors = []
  if (!v.ok) errors.push(...v.errors)
  if (!getTranslation().ready) errors.push('Hiçbir translation provider enable/configured değil')

  async function handler({ type, id, extra, baseUrl, rid }) {
    // Request-start clock — every long/unbounded wait later in this
    // handler (speculative probe, last-hope embed wait) must be bounded by
    // the REMAINING budget from this t0, not a fixed timeout of its own,
    // or independently-safe-looking waits can stack past the client's
    // ~30s cutoff. See RESPONSE_DEADLINE_MS above (audit 2026-07-02).
    const t0 = Date.now()
    const remainingBudgetMs = () => Math.max(0, RESPONSE_DEADLINE_MS - (Date.now() - t0))
    // Audit 2026-07-02 (finding E7): server.js generates `rid` per request
    // and passes it here — threaded into this handler's own error-log
    // contexts (no_source / empty_source / unexpected-error) so /api/recent
    // can correlate a server.js-level req-outcome entry with the addon.js-
    // level detail for the SAME request, even with concurrent traffic.
    const _rid = rid || 'no-rid'
    log('REQ', `[${_rid}] ${type} ${id} (target=${targetLang})`)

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
        // C: don't return a silent empty array — surface a visible
        // placeholder so the user sees WHY (kitsu couldn't resolve to an
        // imdb id) instead of "nothing showed up". Short cache so a later
        // retry (kitsu.io/Cinemeta transient) gets a fresh attempt.
        return {
          subtitles: [buildPlaceholderEntry({ canonicalId: id, targetLang, baseUrl, kind: 'kitsu_unmapped' })],
          cacheMaxAge: 300,
        }
      }
      parsed = mapped
      log('KITSU_MAPPED', `${id} → ${parsed.imdbId} S${parsed.season || '-'}E${parsed.episode || '-'}`)
    }

    // MyAnimeList ids ("mal:50265:1") from anime catalog addons — map to imdb
    // (Jikan title → Cinemeta), mirroring kitsu. Without this MAL-id anime
    // returned empty → "no external subtitle available" (reproduced: Spy x Family).
    if (parsed.kind === 'mal') {
      const mapped = await mapMalToImdb(parsed)
      if (!mapped) {
        log('SKIP', `mal mapping failed for ${id}`)
        return {
          subtitles: [buildPlaceholderEntry({ canonicalId: id, targetLang, baseUrl, kind: 'kitsu_unmapped' })],
          cacheMaxAge: 300,
        }
      }
      parsed = mapped
      log('MAL_MAPPED', `${id} → ${parsed.imdbId} S${parsed.season || '-'}E${parsed.episode || '-'}`)
    }

    // Cross-id schemes (anidb / anilist / tmdb / tvdb / simkl) from anime +
    // TMDB-native catalog addons — resolve to imdb via the bundled anime
    // cross-map. Without this they returned null → empty subtitles (the
    // "dark namespace" class: anidb/anilist/tmdb/tvdb were 100% failures).
    if (['anidb', 'anilist', 'tmdb', 'tvdb', 'simkl'].includes(parsed.kind)) {
      const r = require('./anime-id-map').resolve(parsed.kind, parsed.sourceId)
      if (r && r.imdbId) {
        const isMovie = parsed.isMovie || r.type === 'movie'
        parsed = { kind: isMovie ? 'movie' : 'series', imdbId: r.imdbId, season: parsed.season || 1, episode: parsed.episode || 1, raw: parsed.raw }
        log('XID_MAPPED', `${id} → ${r.imdbId} (anime-map, ${isMovie ? 'movie' : 'series'})`)
      } else {
        log('SKIP', `${id} — ${parsed.kind} id not in anime-map`)
        return {
          subtitles: [buildPlaceholderEntry({ canonicalId: id, targetLang, baseUrl, kind: 'kitsu_unmapped' })],
          cacheMaxAge: 300,
        }
      }
    }

    // Selin #1 fix: build a canonical cache id from the resolved parsed
    // shape, NOT the raw Stremio id. This way, a user requesting
    // "kitsu:anime:12345:3" and the same content via "tt5363088:1:3" share
    // the same cache entry. Cache/inflight keys both use this canonical id.
    const canonicalId = parsed.kind === 'series'
      ? `${parsed.imdbId}:${parsed.season ?? 1}:${parsed.episode ?? 1}`
      : parsed.imdbId

    // Audit 2026-07-02 (finding A5): prewarmNextEpisode used to fire from
    // exactly ONE exit path (the settled-within-grace branch of a FRESH
    // translation) — but that's precisely the path the slow, cold AI-
    // translation flow (the one prewarm exists to get ahead of) almost
    // never takes. Timeout/cache-hit/join branches never fired it, so for
    // a binge-watching user the "warm the next episode" promise was mostly
    // dead. Factored into a helper so every exit path that confidently
    // finished (or is confidently deferring, via the live-URL pattern)
    // serving THIS episode can also warm the next one. Dedup is handled
    // inside prewarmNextEpisode itself (PREWARM_INFLIGHT).
    const firePrewarmNextEpisode = () => {
      if (userConfig.autoPrewarmNext !== false &&
          parsed.kind === 'series' &&
          parsed.season != null && parsed.episode != null) {
        // Audit 2026-07-02 (finding F2): routed through the bounded
        // background-translate gate — prewarm's own translateBlocks call
        // is one of the up-to-5 simultaneous Gemini-key consumers this
        // finding is about. See runBackgroundTranslate above.
        setImmediate(() => runBackgroundTranslate(() => prewarmNextEpisode({
          parsed, targetLang, sourceLang, baseUrl, userConfig, log, getSubtitle, getTranslation, cacheTag,
        })).catch(err => log('PREWARM_ERR', err.message)))
      }
    }

    // Cache check — return all available cached variants as separate
    // subtitle entries so the user can pick. Three possibilities:
    //   - embedded cache hit (perfect-sync MKV extraction, from prior BG)
    //   - normal catalog cache hit (smart-skip TR or AI translation)
    //   - both present (rare but possible) → return BOTH so user chooses
    // Previously we early-returned on the FIRST cache match (embed if
    // present, else catalog) — user only ever saw 1 entry on subsequent
    // picker opens even when embed had landed alongside catalog.
    const embedTag = cacheTag + EMBED_CACHE_SUFFIX
    const rdConfigured = userConfig.realDebrid?.enabled && userConfig.realDebrid?.token
    const [embedExists, catalogExistsRaw] = await Promise.all([
      rdConfigured ? cache.existsInCache(canonicalId, targetLang, embedTag) : Promise.resolve(false),
      cache.existsInCache(canonicalId, targetLang, cacheTag),
    ])

    // Guard against a stale placeholder cached under the real catalog tag.
    // If the cached "catalog" SRT is actually one of our status stubs
    // (⏳ çevriliyor / MKV çıkarılıyor / skip-marker), treat it as a cache
    // MISS so the normal translation path runs and overwrites it with real
    // content — instead of serving the placeholder as if it were a sub.
    let catalogExists = catalogExistsRaw
    if (catalogExistsRaw) {
      const cachedCatalog = await cache.readFromCache(canonicalId, targetLang, cacheTag).catch(() => null)
      if (looksLikePlaceholderSrt(cachedCatalog)) {
        log('CATALOG_PLACEHOLDER_EVICT', `${canonicalId}: cached catalog is a stale placeholder — treating as miss + deleting`)
        try { await cache.deleteFromCache(canonicalId, targetLang, cacheTag) } catch (_) {}
        catalogExists = false
      }
    }

    // Distinguish a "real" embed cache entry from a skip marker (placeholder
    // SRT written when extraction declined for a visible reason). Real
    // embeds get a regular subtitle entry; skip markers get a labeled
    // placeholder entry. Expired skip markers get cleaned up so a fresh
    // attempt can run.
    let embedReal = false
    let embedSkipKind = null
    let embedSkipDetail = null
    if (embedExists) {
      const skipInfo = await checkEmbedSkipMarker(canonicalId, targetLang, embedTag, getEmbedMaxBytes(userConfig))
      if (skipInfo.skipped && !skipInfo.expired) {
        embedSkipKind = EMBED_REASON_TO_PLACEHOLDER_KIND[skipInfo.reason] || 'no_streams'
        embedSkipDetail = skipInfo.detail || null
        log('EMBED_SKIP_HIT', `${canonicalId} reason=${skipInfo.reason} age=${Math.round(skipInfo.ageMs / 60000)}min`)
      } else if (skipInfo.skipped && skipInfo.expired) {
        try { await cache.deleteFromCache(canonicalId, targetLang, embedTag) } catch (_) {}
        log('EMBED_SKIP_EXPIRED', `${canonicalId} marker age=${Math.round(skipInfo.ageMs / 60000)}min, deleted, re-extracting`)
      } else {
        embedReal = true
      }
    }

    // ✨ SPECULATIVE CROSS-USER HASH CACHE HIT
    //
    // The cross-user content cache (infohash:fileIdx → SRT) was only
    // checked AFTER the user's own RD library produced a matched torrent.
    // That meant users without an active RD-Play for THIS episode never
    // benefited — even when another user had already extracted the
    // identical bytes.
    //
    // Fix: when the user has RD configured but no real embed entry yet,
    // do a stream-probe to get the top-stream's infoHash + fileIdx, then
    // check our cross-user cache. If a hit, copy the SRT into THIS user's
    // per-imdb embed cache so the rest of the flow (cache-hit branch
    // below + live-URL pattern) emits the embed entry naturally.
    //
    // This is the "more clever way" — user opens picker, embed sub
    // appears INSTANTLY without needing to Play the episode in Omni.
    // First user to extract pays the 7-8 min cost; everyone else gets it
    // free as long as they're watching the same release (same infohash).
    //
    // Only fires when: (a) RD configured, (b) no real embed yet, (c) no
    // active skip marker locking us out. Cost: 1 stream-probe + 1-2 cache
    // existence checks. Fully cached after first speculation per imdb.
    let speculativeStreamHint = null
    if (rdConfigured && !embedReal && !embedSkipKind) {
      try {
        // Stream-probe gives us the top-ranked release's infoHash + a
        // possibly pre-resolved directUrl. We need both BEFORE the cache-
        // hit branch decision: infoHash for cross-user cache lookup,
        // directUrl for hybrid extraction (no RD library needed).
        //
        // Audit 2026-07-02 (finding A1): this used to be an UNBOUNDED await,
        // sitting entirely OUTSIDE the TRANSLATION_GRACE_MS budget — a
        // serial 3-source probe can take up to ~42s worst-case, guaranteeing
        // an empty picker on slow-provider requests before the rest of the
        // handler even starts. Bounded to SPECULATIVE_PROBE_BUDGET_MS: if it
        // doesn't resolve in time we simply skip the speculative promotion
        // for THIS request (the normal pipeline still runs); the underlying
        // probe keeps running in the background and still warms the cache.
        speculativeStreamHint = await raceWithTimeout(
          probeReleaseHint(parsed, userConfig, log), SPECULATIVE_PROBE_BUDGET_MS)
        const streamHint = speculativeStreamHint
        const speculativeHash = streamHint?.infoHash
        const speculativeFileIdx = streamHint?.fileIdx
        if (speculativeHash) {
          // Episode-correctness: when we know the specific file index
          // (multi-file / season pack), probe ONLY the per-file key. Adding
          // the episode-agnostic movie-key fallback here is exactly what let
          // one episode's subs leak onto another. Movie-key is probed only
          // when no fileIdx is known (single-file / movie assumption).
          const probes = []
          if (speculativeFileIdx != null) {
            probes.push({ idx: speculativeFileIdx, label: `file-key fileIdx=${speculativeFileIdx}` })
          } else if (parsed.kind === 'movie') {
            // Movie-key fallback ONLY for movies. For series with unknown
            // fileIdx we'd rather miss the cross-user cache than risk serving
            // a different episode's subs from the same infohash.
            probes.push({ idx: null, label: 'movie-key' })
          }

          for (const probe of probes) {
            const hit = await cache.existsInHashCache(
              speculativeHash, probe.idx, targetLang, cacheTag)
            if (!hit) continue
            const sharedSrt = await cache.readFromHashCache(
              speculativeHash, probe.idx, targetLang, cacheTag)
            if (!sharedSrt) continue
            // Promote shared cache → user's per-imdb cache so the
            // existing cache-hit branch picks it up + the next call
            // is instant cache-hit.
            await cache.writeToCache(canonicalId, targetLang, sharedSrt, embedTag, {
              kind: 'AI', source: 'embedded', sharedHashHit: true,
              infoHash: speculativeHash, fileIdx: probe.idx,
              speculative: true,
              speculativeFrom: streamHint?.sourceUsed || 'stream-probe',
            })
            embedReal = true  // flip the flag so cache-hit branch emits
            log('XUSER_HASH_HIT_SPECULATIVE',
              `${canonicalId} ← cross-user hash cache (${probe.label}, infoHash=${speculativeHash.slice(0, 12)}…, source=${streamHint?.sourceUsed || '?'}) — user didn't need to Play`)
            try {
              require('./error-log').recordInfo('xuser-hash-hit',
                `Pre-emptively served ${canonicalId} from cross-user hash cache (${probe.label}, infohash ${speculativeHash.slice(0, 12)}…). User didn't need to Play; another user already extracted this content.`,
                { canonicalId, infoHash: speculativeHash, fileIdx: probe.idx,
                  streamSource: streamHint?.sourceUsed })
            } catch (_) {}
            break  // first hit wins
          }
        }
      } catch (specErr) {
        log('XUSER_HASH_SPEC_ERR', `${canonicalId}: ${specErr.message}`)
      }
    }

    // ✨ HYBRID EXTRACT — user feedback: "ben bi filmi açtığımda zaten
    // realdebrid cachesine o an tak diye düşüyo ya, bizim eklenti direkt
    // bu dosyayı görebiliyo".
    //
    // When the stream-source returned a directUrl (RD pre-resolved CDN
    // URL — typical for MediaFusion configured with user's RD token),
    // we can extract WITHOUT requiring user to Play the episode. The
    // URL points to bytes already in user's RD cache; we just Range-
    // fetch them ourselves.
    //
    // Fires async (background). User sees a "hazırlanıyor" entry on
    // current picker, then real subs when they reopen picker after
    // ~1-3 min. Skipped when cross-user hit above succeeded (embedReal
    // is true now) or when stream-source returned no directUrl.
    if (rdConfigured && !embedReal && !embedSkipKind && speculativeStreamHint?.directUrl) {
      const dUrl = speculativeStreamHint.directUrl
      if (/^https?:\/\//.test(dUrl)) {
        log('HYBRID_EMBED_KICKOFF',
          `${canonicalId} pre-cached directUrl from ${speculativeStreamHint.sourceUsed || 'stream-probe'} — starting extraction WITHOUT requiring Play`)
        // Fire and forget — registers in EMBED_INFLIGHT so the existing
        // live-URL pattern downstream emits "hazırlanıyor" entry.
        startHybridEmbed(
          { parsed, userConfig, targetLang, sourceLang, cacheTag, log, getTranslation },
          dUrl,
          speculativeStreamHint.infoHash,
          speculativeStreamHint.fileIdx
        )
      }
    }

    // Cache-hit branch — only enter when there's something REAL to serve
    // (real catalog OR real embed). A standalone skip marker without
    // catalog should fall through to the normal translation path, where
    // we still attempt translation AND inject the skip placeholder into
    // the final response.
    if (catalogExists || embedReal) {
      const entries = []

      // Catalog entry first if present — usually fast path; users who don't
      // care about perfect sync just pick the first one and go.
      if (catalogExists) {
        log('CACHE_HIT', canonicalId)
        const meta = await cache.readMetadata(canonicalId, targetLang, cacheTag)
        entries.push(buildSubtitleEntry({
          canonicalId, targetLang,
          url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, cacheTag),
          kind: meta?.kind,
          source: meta?.source,
        }))
        // Multi-variant cache hit (opensubtitles PRO-style native TR).
        // Primary cache meta stores the variants list so we can re-emit
        // every entry without re-fetching subtitle providers.
        //
        // Respect user's CURRENT smartSkipVariants setting — historical
        // cache from a prior config gets clamped to the configured limit.
        //
        // Content-hash dedup at cache-hit time: production audit revealed
        // that Wyzie aggregator wraps OpenSubtitles, so old caches often
        // have multiple variants pointing at byte-identical SRT files.
        // Re-hash each cached variant's bytes and drop dups so multi-
        // entry response actually contains DIFFERENT srt content (which
        // is the only value-add of multi-entry — sync-rescue alternates).
        if (Array.isArray(meta?.variants)) {
          const wantedTotal = Math.max(1, Math.min(10,
            Number(userConfig.smartSkipVariants) || 3))
          const variantSlots = Math.max(0, wantedTotal - 1)
          const cryptoMod = require('crypto')
          // Hash the primary (already-emitted) SRT to seed the seen-set
          const primarySrt = await cache.readFromCache(canonicalId, targetLang, cacheTag)
          const seenHashes = new Set()
          if (primarySrt) {
            seenHashes.add(cryptoMod.createHash('sha1')
              .update(primarySrt.replace(/\r\n/g, '\n').trim()).digest('hex').slice(0, 16))
          }
          const surfaced = []
          for (const v of meta.variants) {
            if (!v?.tag) continue
            if (surfaced.length >= variantSlots) break
            // Read the cached variant SRT and compute hash
            const variantSrt = await cache.readFromCache(canonicalId, targetLang, v.tag)
            if (!variantSrt) continue  // cache file missing — skip silently
            const h = cryptoMod.createHash('sha1')
              .update(variantSrt.replace(/\r\n/g, '\n').trim()).digest('hex').slice(0, 16)
            if (seenHashes.has(h)) {
              log('CACHE_HIT_DEDUP', `variant tag=${v.tag} byte-identical to primary or previous variant (sha1=${h}), skipping`)
              continue
            }
            seenHashes.add(h)
            surfaced.push(v)
            // id-uniqueness: derive the id discriminator from the VARIANT TAG,
            // not v.source — both reserved AI slots carry source:'alt', which
            // produced two entries with the IDENTICAL id `…-alt`. Omni keys the
            // picker checkmark by id, so selecting one ticked BOTH (live-caught
            // on tt13706018:1:16). The tag (`…_ai_v1`/`…_ai_v2`) is unique by
            // construction; pass its suffix so ids come out `…-ai-v1`/`…-ai-v2`.
            // Also heals retroactively: old cached metas still say source:'alt'.
            const vDiscriminator = (() => {
              const m = String(v.tag || '').match(/_ai_v(\d+)$/)
              return m ? `ai-v${m[1]}` : null
            })()
            entries.push(buildSubtitleEntry({
              canonicalId, targetLang,
              url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, v.tag),
              kind: v.kind || 'TR',
              source: vDiscriminator || v.source,
            }))
          }
          if (surfaced.length > 0) {
            log('CACHE_HIT_VARIANTS', `+${surfaced.length}/${meta.variants.length} unique variants surfaced (clamped to ${wantedTotal}, dedup'd)`)
          } else if (meta.variants.length > 0) {
            log('CACHE_HIT_VARIANTS_SUPPRESSED', `${meta.variants.length} cached but 0 unique (all bytes-identical to primary)`)
          }
        }
      }

      // Real embedded extraction — perfect sync from the user's MKV file.
      if (embedReal) {
        log('EMBED_CACHE_HIT', canonicalId)
        // Primary embed entry. encodeName comes from meta if a prior
        // multi-extraction wrote it; falls back to "embedded" for older
        // single-encode caches.
        const primaryMeta = await cache.readMetadata(canonicalId, targetLang, embedTag).catch(() => null)
        entries.push(buildSubtitleEntry({
          canonicalId, targetLang,
          url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, embedTag),
          kind: 'embed',
          source: primaryMeta?.encodeName || 'embedded',
        }))
        // Sibling _embedded_<group>_<n> entries from prior multi-extractions.
        // These are cross-user cache hits surfaced for free.
        try {
          const extraVariants = await discoverEmbedVariants(canonicalId, targetLang, cacheTag, embedTag)
          for (const v of extraVariants) {
            entries.push(buildSubtitleEntry({
              canonicalId, targetLang,
              url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, v.embeddedTag),
              kind: 'embed',
              source: v.encodeName || 'alt',
            }))
          }
          if (extraVariants.length > 0) {
            log('EMBED_CACHE_HIT_MULTI', `+${extraVariants.length} sibling encodes surfaced: ${extraVariants.map(v => v.encodeName).join(', ')}`)
          }
        } catch (_) { /* best-effort */ }
      }

      // Skip-marker placeholder (visible explanation of why no embed)
      if (embedSkipKind) {
        entries.push(buildPlaceholderEntry({ canonicalId, targetLang, baseUrl, kind: embedSkipKind, detail: embedSkipDetail }))
      }

      // If RD is configured but embed cache doesn't exist yet (or the
      // skip marker just expired), fire BG extraction so it's available
      // on the NEXT picker open. Use the LIVE-URL pattern: add an entry
      // pointing at the FUTURE embed cache file path. /cache endpoint
      // detects the missing-file + '_embedded' suffix and serves the
      // "MKV çıkarılıyor" placeholder SRT. When extraction completes
      // and writes the cache file, the SAME URL automatically serves
      // real content — no client-side re-pick needed.
      //
      // Don't queue a live URL if we already have a fresh skip marker
      // (that would be misleading — extraction won't run again until
      // the marker expires).
      const embedNowExists = await cache.existsInCache(canonicalId, targetLang, embedTag)
      let pendingEmbedHit = false
      if (rdConfigured && !embedNowExists && !embedSkipKind) {
        startOrJoinEmbed({ parsed, userConfig, targetLang, sourceLang, cacheTag, log, getTranslation })
        if (EMBED_INFLIGHT.has(canonicalId)) {
          entries.push(buildSubtitleEntry({
            canonicalId, targetLang,
            // cache-bust: pending embed URL must differ from the eventual
            // ready URL (same embedTag) so a reopened picker re-fetches on
            // KSPlayer instead of being stuck on the placeholder (no kapat-aç).
            url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, embedTag, Date.now()),
            suffix: 'embedded · hazırlanıyor',
          }))
          pendingEmbedHit = true
        }
      }

      // Audit 2026-07-02 (finding A5): this cache-hit branch is BY FAR the
      // most common return path for a binge-watching user (every episode
      // after the first is a cache-hit if prewarm did its job) — yet it
      // never fired prewarm for the episode after THIS one. Fixed: fire
      // here too. prewarmNextEpisode's own existsInCache + PREWARM_INFLIGHT
      // checks make this a safe no-op when there's nothing to do.
      firePrewarmNextEpisode()

      // 24h cache when the response is complete; 5 min when an extraction
      // is still pending so Stremio re-asks soon enough to pick up the
      // embed entry once it lands (otherwise the placeholder response
      // gets cached for a day and the user never sees the real embed).
      // Pending → 60s (Stremio iOS empirically only respects short cache
      // windows reliably; 300s sometimes leaks into a full 24h hold on iOS
      // because Omni's local cache layer is more aggressive than the spec).
      return { subtitles: entries, cacheMaxAge: pendingEmbedHit ? 60 : 86400 }
    }

    // 2. De-dupe concurrent requests within THIS user's config closure.
    const inflightKey = `${canonicalId}::${targetLang}::${cacheTag}`
    if (inflight.has(inflightKey)) {
      log('DEDUP', `joining in-flight translation for ${inflightKey}`)
      // Audit 2026-07-02 (finding A2): this used to `await` the joined
      // promise to FULL completion with no timeout. A picker re-open during
      // a slow cold translation (which can take minutes — fan-out across
      // providers + AI batches) blocked the whole request; the client gives
      // up at ~30s and renders an empty picker even though translation was
      // actively progressing in the background. Now bounded by the same
      // TRANSLATION_GRACE_MS budget as a fresh request, with the identical
      // live-URL "hazırlanıyor" fallback on timeout — the joining request
      // gets the SAME graceful degradation the original requester gets.
      const joinOutcome = await settleOrTimeout(inflight.get(inflightKey), TRANSLATION_GRACE_MS)
      if (joinOutcome.kind === 'timeout') {
        log('DEDUP_DEFERRED', `${canonicalId} join > ${TRANSLATION_GRACE_MS}ms, returning live URL (serves placeholder until cache lands)`)
        const entries = [buildSubtitleEntry({
          canonicalId, targetLang,
          url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, cacheTag, Date.now()),
          kind: 'AI',
          source: 'hazırlanıyor',
        })]
        if (userConfig.realDebrid?.enabled && userConfig.realDebrid?.token) {
          entries.push(buildSubtitleEntry({
            canonicalId, targetLang,
            url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, embedTag, Date.now()),
            suffix: 'embedded · hazırlanıyor',
          }))
        }
        return { subtitles: entries, cacheMaxAge: 60 }
      }
      try {
        if (joinOutcome.kind === 'rejected') throw joinOutcome.error
        const result = joinOutcome.value
        // Promise resolves to either a string URL (legacy) or an object
        // { url, kind, source, _extraVariants? } — handle all for safety
        // during rollout.
        const url = typeof result === 'string' ? result : result.url
        const kind = typeof result === 'object' ? result.kind : undefined
        const source = typeof result === 'object' ? result.source : undefined
        const extras = (typeof result === 'object' && Array.isArray(result._extraVariants))
          ? result._extraVariants : []
        const entries = [buildSubtitleEntry({ canonicalId, targetLang, url, kind, source })]
        for (const v of extras) {
          entries.push(buildSubtitleEntry({
            canonicalId, targetLang,
            url: v.url, kind: v.kind, source: v.source,
          }))
        }
        return { subtitles: entries, cacheMaxAge: 86400 }
      } catch (_) {
        // A concurrent request JOINED an in-flight translation that then FAILED
        // (e.g. the source-discovery pass threw no_source that moment — common
        // for anime where en/ja providers transiently miss an episode). The
        // original request gets a visible placeholder from the main catch, but
        // this join path previously returned an EMPTY list → Stremio renders
        // NOTHING → the user thinks the addon is broken / "blocked" for that
        // episode (real report: ep 11 looked dead while ep 9 worked). Surface a
        // placeholder here too, with a short cache so the next open retries.
        const phKind = (userConfig.realDebrid?.enabled && userConfig.realDebrid?.token) ? 'no_streams' : 'no_source'
        return { subtitles: [buildPlaceholderEntry({ canonicalId, targetLang, baseUrl, kind: phKind })], cacheMaxAge: 60 }
      }
    }

    // ✨ Parallel-fire embed extraction NOW — alongside catalog work, not
    // after it. Two wins: (a) embed gets a 10-15s head start, so for small
    // files (anime, web rips) it may finish within the catalog response
    // window and ship as a 2nd subtitle option in the SAME response; (b)
    // for the no-source error path below, embed is our last-resort save.
    // Returns null on any failure — never throws.
    const embedPromise = userConfig.realDebrid?.enabled && userConfig.realDebrid?.token
      ? startOrJoinEmbed({ parsed, userConfig, targetLang, sourceLang, cacheTag, log, getTranslation })
      : Promise.resolve(null)

    // ✨ Parallel-fire OpenSubtitles hash compute. When RD is configured,
    // we Range-fetch first+last 64KB of the user's actual video file and
    // compute the 64-bit OpenSubtitles hash. Same key the embed cache
    // uses (infohash:fileIdx) → sticky for 30 days. When the hash is
    // ready (~3-5s for cold compute, <1s for cache hit), tryFetch passes
    // it as `moviehash` to OpenSubtitles V1, which short-circuits its
    // catalog lookup to a perfect-sync match — even when imdb id is
    // wrong (Saltburn→Re Zero class) or sub only exists for a specific
    // release group.
    let hashRes = null
    const hashPromise = (userConfig.realDebrid?.enabled && userConfig.realDebrid?.token)
      ? resolveRdHash(parsed, userConfig, log).then(r => {
          hashRes = r
          if (r) log('HASH_READY', `${parsed.imdbId} → moviehash=${r.hash} size=${r.size}`)
          return r
        }).catch(err => { log('HASH_PROMISE_ERR', err.message); return null })
      : Promise.resolve(null)

    // ✨ Parallel-fire Cinemeta origin lookup. Already runs lazily inside
    // the fallback chain, but pre-firing here means smart-skip + Stage 1
    // both get the tmdb_id / canonical-imdb hints, not just the niche
    // fallback path. Result is cached (7-day TTL) so this is a cheap
    // single network round-trip when uncached.
    let originRes = null
    const originPromise = detectContentOrigin(parsed)
      .then(r => {
        originRes = r
        if (r?.tmdbId || r?.canonicalImdbId) {
          log('ORIGIN_READY', `${parsed.imdbId} tmdb=${r.tmdbId || '-'} canonImdb=${r.canonicalImdbId || '-'} anime=${r.isAnime}`)
        }
        // IMDB cross-check: when Stremio's id differs from cinemeta's
        // canonical view, log a warning. We don't auto-fix (cinemeta
        // resolves Stremio's id to whatever it thinks lives there, so
        // the "mismatch" itself is informational) but tmdb_id is passed
        // through to providers, which usually resolves the right content
        // via the alternate id. Surfaces the Saltburn→Re Zero class so
        // we can see when it happens.
        if (r?.canonicalImdbId && r.canonicalImdbId !== parsed.imdbId) {
          log('IMDB_MISMATCH', `Stremio sent ${parsed.imdbId} but cinemeta canonical is ${r.canonicalImdbId} (${r.name})`)
          try {
            require('./error-log').recordWarning('imdb-mismatch',
              `IMDB mismatch for ${parsed.imdbId}: Stremio sent it but cinemeta's canonical id is ${r.canonicalImdbId} (resolves to "${r.name}"). TMDB fallback (${r.tmdbId || '-'}) used to compensate.`,
              { stremioImdbId: parsed.imdbId, cinemetaImdbId: r.canonicalImdbId, name: r.name, tmdbId: r.tmdbId })
          } catch (_) {}
        }
        return r
      })
      .catch(err => { log('ORIGIN_ERR', err.message); return null })

    const promise = (async () => {
      // Release-hint resolution — two parallel sources, prefer the one
      // that reflects what the USER is actually watching:
      //
      //   (a) RD library (PRIMARY when configured): if user already
      //       Play'lediği bölüm RD library'sinde varsa, matched torrent'in
      //       (veya batch içindeki episode dosyasının) filename'i tam
      //       senin izlediğin file'a denk gelir. Subtitle catalog'a bunu
      //       hint olarak vermek = guaranteed release-match.
      //
      //   (b) AIO/MF/Torrentio probe (FALLBACK): user Play'lememiş veya
      //       RD'de yoksa stream-source aggregator'lara sor, top-ranked
      //       release'in filename'ini al. Daha az kesin (user farklı
      //       encode izliyor olabilir) ama hiç hint'ten iyidir.
      //
      // Önce ikisini PARALLEL fire et. Hangisi sonuç verirse o öne
      // alınır. RD library ~200-500ms (single API call + bizim
      // matcher Phase 1/2), AIO/MF probe ~500-1500ms.
      let releaseHint = null
      let releaseHintSource = null
      if (userConfig.releaseNameMatch !== false) {
        const rdMatcher = require('./debrid/torrent-matcher')
        const hasRd = !!(userConfig.realDebrid?.enabled && userConfig.realDebrid?.token)
        // Anime romaji/native title norms WITHOUT blocking: this path is
        // latency-critical (the subtitle response), so we only use nameHints
        // when origin ALREADY resolved (cache hit) — never await it here (see
        // the perf note above). On a cache miss → [] = today's behavior; the
        // embed path (runEmbedExtraction) blocks for the full hints anyway.
        const cachedOrigin = CONTENT_META_CACHE.get(parsed.imdbId)
        const rdExtraNorms = cachedOrigin?.nameHints?.length
          ? cachedOrigin.nameHints.map(rdMatcher.normalizeTitle).filter(n => n && n.length >= 4)
          : []
        const rdLookupPromise = hasRd
          ? rdMatcher.findTorrentForImdb(userConfig.realDebrid.token, {
              imdbId: parsed.imdbId, season: parsed.season,
              episode: parsed.episode, kind: parsed.kind, extraTitleNorms: rdExtraNorms,
            }).catch(err => { log('RELEASE_HINT_RD_ERR', err.message); return null })
          : Promise.resolve(null)

        // PERFORMANCE FIX (audit follow-up): the external stream-probe
        // (AIO/MF/torrentio) can hang 5-8s when torrentio returns 403 and
        // the others return null — observed in production for Bleach. The
        // old code did `Promise.all([rd, external])`, blocking on the slow
        // external probe even when RD library already had an exact match
        // (which is the common case for RD users). Result: the whole
        // subtitle response was delayed 5-8s, often past Stremio/Omni's
        // subtitle timeout, so the user saw NO Submarine entry at all
        // while other addons (which don't stream-probe) showed instantly.
        //
        // New flow: await RD lookup FIRST (fast, ~200-500ms). If it hits,
        // use it and DON'T wait for the external probe — fire it as
        // fire-and-forget only for cross-user cache speculation elsewhere.
        // Only block on the external probe when RD library missed.
        const rdFound = await rdLookupPromise

        if (rdFound?.torrent) {
          // Batch case: matchedFileIdx points to the specific episode
          // inside the batch. Use that file's PATH (which contains
          // SxxExx + release group) instead of the batch's top-level
          // name. Single-file case: torrent.filename itself is it.
          let bestFilename = rdFound.torrent.filename
          if (rdFound.matchedFileIdx != null && Array.isArray(rdFound.torrent.files)) {
            const f = rdFound.torrent.files[rdFound.matchedFileIdx]
            if (f?.path) bestFilename = f.path.replace(/^\/+/, '')
          }
          releaseHint = {
            filename: bestFilename,
            releaseName: bestFilename,
            infoHash: rdFound.torrent.hash || null,
            sourceUsed: 'rd-library',
          }
          releaseHintSource = 'rd-library'
          log('RELEASE_HINT_FROM_RD', `using user's actual RD file (skipped external probe): ${bestFilename.slice(0, 80)}`)
        } else {
          // RD missed (or not configured) — NOW block on the external
          // probe, since it's our only release-name signal. Capped by
          // probeReleaseHint's own internal timeout.
          const externalHint = await probeReleaseHint(parsed, userConfig, log)
            .catch(err => { log('RELEASE_HINT_EXT_ERR', err.message); return null })
          if (externalHint) {
            releaseHint = externalHint
            releaseHintSource = externalHint.sourceUsed || 'external'
            log('RELEASE_HINT_FROM_EXT', `RD library miss → using ${releaseHintSource} top-stream: ${externalHint.filename?.slice(0, 80) || '?'}`)
          }
        }
      }
      const filenameHint = releaseHint?.filename || null
      const releaseName = releaseHint?.releaseName || null

      // IMDB-id REROUTE (live-confirmed #1 discovery failure). Third-party
      // catalog addons (Torrentio/AIOStreams/StremThru/anime addons) often send
      // a NON-CANONICAL imdb id. Subtitle providers return ZERO for the wrong
      // id, so we'd abort with no_source even though subs exist under the
      // canonical id (reproduced: Bleach TYBW tt14112512→tt14986406 = 0→18 subs;
      // Solo Leveling S2 season-id fragmentation = 0→24). Cinemeta resolves the
      // canonical id — ROUTE THE SUBTITLE QUERY to it. Cache keys stay on the
      // Stremio-sent id (canonicalId) so re-requests still hit. Await the
      // already-in-flight origin lookup (bounded 4s) so the hint is ready — this
      // also fixes the cold-cache "tmdbId/moviehash null in smart-skip" gap.
      await Promise.race([originPromise, new Promise(r => setTimeout(r, 4000))]).catch(() => {})
      const resolvedImdbId = (originRes && originRes.canonicalImdbId
        && originRes.canonicalImdbId !== parsed.imdbId)
        ? originRes.canonicalImdbId
        : parsed.imdbId
      if (resolvedImdbId !== parsed.imdbId) {
        log('IMDB_REROUTE', `subtitle query ${parsed.imdbId} → ${resolvedImdbId} (cinemeta canonical) — cache key stays ${parsed.imdbId}`)
      }

      // 3a. SMART SKIP: try target-language fetch first. If human-made
      // Turkish subtitles already exist, skip AI translation entirely —
      // saves cost + time AND quality is usually higher than machine
      // translation. SubMaker / Subtito pattern.
      //
      // Multi-entry mode (opensubtitles PRO style): we ask the dispatcher
      // for up to N variants across enabled providers. Each release
      // variant (BluRay, WEB-DL, HDTV, …) has subtly different sync
      // timings, so surfacing multiple gives the user a chance to pick
      // the one that matches their video best. Each variant gets cached
      // under a per-variant tag so a re-pick is a cache hit on the
      // chosen URL specifically.
      //
      // Opt-in via userConfig.smartSkipTranslation (default true).
      // Multi-variant count via userConfig.smartSkipVariants (default 3).
      //
      // Multi-entry behavior in Omni: Omni renders each entry as
      // "Subtitle (<manifest.name> • <lang>)" — visually identical for
      // same-addon same-lang. BUT each entry points to a DIFFERENT
      // cache URL serving a DIFFERENT SRT (release variant). User can
      // try entry-1, find it sync-mismatched, try entry-2 — one of
      // them usually release-matches their video.
      //
      // Per user feedback: this is the CORE value of multi-entry —
      // having sync-rescue alternatives — even if names look identical.
      // Stremio Desktop additionally shows our `name` field properly,
      // making source attribution visible there.
      if (userConfig.smartSkipTranslation !== false && targetLang !== sourceLang) {
        try {
          const variantsWanted = Math.max(1, Math.min(10,
            Number(userConfig.smartSkipVariants) || 5))
          log('SMART_SKIP_CHECK', `looking for existing ${targetLang} subtitles (up to ${variantsWanted} variants)`)
          const subSvc = getSubtitle()
          const fetchMulti = typeof subSvc.fetchMultiple === 'function'
            && variantsWanted > 1
          // Pass hash hint if it's ready (set asynchronously by the
          // parallel resolveRdHash promise above). When hash hits an
          // OpenSubtitles result, smart-skip gets the perfect-sync
          // TR sub in addition to whatever imdb-based search returned.
          //
          // Also pass tmdbId from cinemeta origin lookup (also parallel)
          // — accelerates Saltburn→Re Zero class matching. Both falsy
          // values are tolerated by the dispatcher.
          const sharedFetchArgs = {
            type: parsed.kind, imdbId: resolvedImdbId,
            season: parsed.season, episode: parsed.episode,
            hideSDH: userConfig.hideSDH !== false,
            sourceLang: targetLang, filenameHint, releaseName,
            moviehash: hashRes?.hash || null,
            moviebytesize: hashRes?.size || null,
            tmdbId: originRes?.tmdbId || null,
          }
          const tgtSubs = fetchMulti
            ? await subSvc.fetchMultiple({
                ...sharedFetchArgs,
                totalLimit: variantsWanted, perProvider: variantsWanted,
              })
            : await subSvc.fetchSubtitle(sharedFetchArgs).then(r => r ? [r] : [])

          if (tgtSubs.length > 0) {
            log('SMART_SKIP_HIT', `found ${tgtSubs.length} ${targetLang} variant(s): ${tgtSubs.map(s => s.source).join(', ')}`)
            // Clean + content-hash-dedup each variant BEFORE caching. The
            // multi-variant feature's whole value is sync-rescue: showing
            // genuinely DIFFERENT subtitle content. Production content-QA
            // found Bleach served opensubtitles + wyzie as byte-identical
            // duplicates — two "variants" with zero alternative value. We
            // now hash each cleaned SRT and skip duplicates.
            const cryptoMod = require('crypto')
            const seenHashes = new Set()
            const variantUrls = []
            const variantTags = []  // collected so primary's meta can list them
            for (let i = 0; i < tgtSubs.length; i++) {
              const tgtSrt = tgtSubs[i]
              // Pipeline: ASS→SRT convert (strips {=N}/sign junk + dedups
              // flickering sign cues) → parse → strip display + ASS-override
              // tags → repair Turkish mojibake → rebuild.
              const cleanedBlocks = parseSrt(convertAssToSrt(tgtSrt.srtText)).map(b => ({
                ...b, text: repairTurkishMojibake(stripDisplayTags(b.text)),
              }))

              // B4: min-cue floor. A real movie/episode sub has dozens-to-
              // thousands of cues. <5 cues = empty stub (e.g. a 3-byte
              // BOM-only file) or signs-only track — not a usable subtitle.
              // Don't surface it as a "Türkçe" choice.
              if (cleanedBlocks.length < 5) {
                log('SMART_SKIP_TOO_SHORT', `variant ${tgtSrt.source} only ${cleanedBlocks.length} cues — skipping (empty/signs-only)`)
                continue
              }

              const outSrt = repairTurkishMojibake(rebuildSrt(cleanedBlocks))

              // B1: reject wrong-codepage garble (Arabic-soup) that survived
              // as valid Unicode. Reverse-mapping is lossy, so we drop the
              // variant and let a clean sibling win rather than serve
              // unreadable text.
              if (isGarbledSrt(outSrt)) {
                log('SMART_SKIP_GARBLED', `variant ${tgtSrt.source} is codepage-garbled (Arabic/bidi soup) — skipping`)
                continue
              }

              // B5: dedup on cue TEXT only (ignore timing). Byte-hash missed
              // timing-shift duplicates — the same translation re-synced to a
              // different release start offset (GoT v1/v2 were 914 "diff"
              // lines that were really just ±1s shifted identical text).
              const textOnly = cleanedBlocks.map(b => b.text).join('\n').replace(/\s+/g, ' ').trim()
              const h = cryptoMod.createHash('sha1').update(textOnly).digest('hex').slice(0, 16)
              if (seenHashes.has(h)) {
                log('SMART_SKIP_DEDUP', `variant ${tgtSrt.source} same translation as a kept variant (text-sha1=${h}), skipping`)
                continue
              }
              seenHashes.add(h)

              // First KEPT variant uses canonical cacheTag; rest get _v1,
              // _v2 indexed by kept-count (skipped dup leaves no tag gap).
              const keptIdx = variantUrls.length
              const variantTag = keptIdx === 0 ? cacheTag : `${cacheTag}_v${keptIdx}`
              variantTags.push({ tag: variantTag, source: tgtSrt.source, kind: 'TR' })
              const meta = keptIdx === 0
                ? { kind: 'TR', source: tgtSrt.source, variantIndex: keptIdx }
                : { kind: 'TR', source: tgtSrt.source, variantIndex: keptIdx, primaryTag: cacheTag }
              await cache.writeToCache(canonicalId, targetLang, outSrt, variantTag, meta)
              variantUrls.push({
                url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, variantTag),
                source: tgtSrt.source,
                kind: 'TR',
              })
            }

            if (variantUrls.length > 0) {
              // Backfill primary's meta with the deduped variants list.
              if (variantTags.length > 1) {
                const primarySrt = await cache.readFromCache(canonicalId, targetLang, cacheTag)
                if (primarySrt) {
                  await cache.writeToCache(canonicalId, targetLang, primarySrt, cacheTag,
                    { kind: 'TR', source: variantTags[0].source, variantIndex: 0,
                      variants: variantTags.slice(1).map(v => ({ tag: v.tag, source: v.source, kind: v.kind })) })
                }
              }
              log('SMART_SKIP_KEPT', `${variantUrls.length}/${tgtSubs.length} unique variant(s) kept after dedup`)
              return {
                url: variantUrls[0].url,
                kind: 'TR',
                source: variantUrls[0].source,
                _extraVariants: variantUrls.slice(1),
              }
            }
            log('SMART_SKIP_ALL_EMPTY', 'all variants empty post-clean — falling through to translation')
          }
          log('SMART_SKIP_MISS', `no existing ${targetLang} — proceeding with translation`)
        } catch (err) {
          log('SMART_SKIP_ERR', `${err.message} — falling back to translation`)
        }
      }

      // 3b. Fetch source subtitle — THREE-STAGE STRATEGY for latency +
      // rate-limit balance:
      //
      //   STAGE 0 (hint): Sticky cache — if we previously found subs for
      //                   this imdb at lang X, try ONLY X. 1 fetch, ~1s.
      //                   Skipped when no hint exists.
      //
      //   STAGE 1 (priority parallel): User's sourceLang + cinemeta-
      //                   detected origin lang (e.g., JA for anime) in
      //                   PARALLEL. 2-3 fetches max, races to first hit.
      //
      //   STAGE 2 (wide fan-out, batched): Remaining fallback langs in
      //                   batches of FALLBACK_BATCH_SIZE (3) to cap
      //                   concurrent API quota burn. Only fires if Stages
      //                   0+1 missed (the rare "niche content" case).
      //
      // Validation: sub is rejected if obviously broken (>6000 cues —
      // a normal feature has 1500-3000, episode 500-1200). Real observed
      // case: tt8565186 "Saltburn"→Re Zero mapping ships a 10180-line
      // corrupt SRT that breaks every translation provider.
      const MAX_REASONABLE_LINES = 6000

      // Validate-and-classify helper. Returns the sub if usable, null
      // otherwise. Logs rejection reason for diagnosability.
      //
      // Hash threading: if the parallel hash compute has settled by the
      // time we fire this fetch, pass moviehash + moviebytesize so
      // OpenSubtitles V1 can do a perfect-sync lookup. If hash isn't
      // ready (still computing), we just don't pass it — fetch falls
      // back to imdb-only behavior. No await on the hash promise here
      // because we don't want to delay catalog fetches that don't need
      // the hash.
      const tryFetch = async (tryLang, relaxStrict = false) => {
        try {
          const r = await getSubtitle().fetchSubtitle({
            type: parsed.kind, imdbId: resolvedImdbId,
            season: parsed.season, episode: parsed.episode,
            hideSDH: userConfig.hideSDH !== false,
            sourceLang: tryLang,
            filenameHint, releaseName,
            moviehash: hashRes?.hash || null,
            moviebytesize: hashRes?.size || null,
            tmdbId: originRes?.tmdbId || null,
          })
          if (!r?.srtText) return null
          // Strict release-match (opt-in via userConfig.releaseMatchStrict):
          // when set, ONLY accept subs whose provider reported releaseMatched=true.
          // Otherwise drop, even if the sub itself is otherwise valid. Trade-off
          // is fewer (possibly zero) results in exchange for guaranteed-sync
          // matches only — SubHero v2's headline feature. Power-user toggle.
          if (userConfig.releaseMatchStrict && !relaxStrict && filenameHint && !r.releaseMatched) {
            log('RELEASE_STRICT_DROP',
              `${tryLang} sub from ${r.source} dropped (no release match, strict mode on)`)
            return null
          }
          const lineCount = (r.srtText.match(/\n\d+\n\d{2}:\d{2}/g) || []).length
          if (lineCount > MAX_REASONABLE_LINES) {
            log('SOURCE_REJECTED_TOO_LARGE',
              `${tryLang} sub from ${r.source} has ${lineCount} cues (>${MAX_REASONABLE_LINES}, likely corrupt)`)
            try {
              require('./error-log').recordWarning('source-rejected',
                `${parsed.imdbId}: ${tryLang} sub from ${r.source} rejected: ${lineCount} cues (>${MAX_REASONABLE_LINES} threshold). Probably duplicated/concatenated upload.`,
                { canonicalId, lang: tryLang, source: r.source, lineCount, threshold: MAX_REASONABLE_LINES })
            } catch (_) {}
            return null
          }
          return { ...r, tryLang }
        } catch (err) {
          log('SOURCE_FETCH_ERR', `${tryLang}: ${err.message}`)
          return null
        }
      }

      let enSrt = null
      let actualSourceLang = sourceLang
      const triedLangs = new Set()
      // AI translation alternatives: the parallel source fetches below produce
      // MORE distinct source subs than the single one we pick for enSrt. They
      // used to be discarded. Collect the non-null leftovers here so we can
      // translate up to 2 of them in the background and surface them as sibling
      // "AI ÇEVİRİ" entries (reusing the meta.variants mechanism). Declared in
      // the outer scope so it's visible at the translation block far below.
      let altSourceSubs = []

      // STAGE 0.5 (ANIME DIRECT — runs FIRST, before the sticky hint): for
      // anime, pull the EN source straight from AnimeTosho instead of the
      // catalog providers. Two attempts: exact playing infohash (perfect-sync
      // by construction), then title+episode (same fansub group → same
      // broadcast timing). WHY this beats SubDL/Jimaku for anime, live-proven
      // on tt13706018:1:16: split-cour numbering made BOTH catalog providers
      // return EPISODE 1's subtitle for absolute episode 16 (SubDL EN and
      // Jimaku JA agreed on the wrong episode) — the user would have read a
      // different episode's dialogue. AnimeTosho's release title carries the
      // ABSOLUTE episode number (`[SubsPlease] Show - 16`), so the match is
      // episode-exact by construction. Gated to the default 'en' source-lang
      // (an explicit user sourceLang='ja' preference keeps the Jimaku path).
      if (!enSrt && sourceLang === 'en' && parsed.kind === 'series' && parsed.episode != null) {
        try {
          const _atmod = require('./subtitle/animetosho')
          // O(1) local-map anime gate — zero network for non-anime series.
          if (require('./anime-id-map').resolve('imdb', resolvedImdbId)?.anidbId) {
            let _at = null
            const _probeHash = speculativeStreamHint?.infoHash || null
            if (_probeHash) {
              _at = await _atmod.fetchRawByInfoHash({ infoHash: _probeHash, timeoutMs: 15000 }).catch(() => null)
            }
            const _viaBtih = !!_at?.srtText
            if (!_at?.srtText) {
              _at = await _atmod.fetchRawByImdbEpisode({
                imdbId: resolvedImdbId, episode: parsed.episode, season: parsed.season, sourceLang: 'en', timeoutMs: 20000,
              }).catch(() => null)
            }
            if (_at?.srtText) {
              enSrt = {
                srtText: _at.srtText, language: 'en', tryLang: 'en',
                source: _viaBtih ? 'animetosho-sync' : 'animetosho-ep',
                releaseMatched: _viaBtih,
              }
              actualSourceLang = 'en'
              triedLangs.add('en')
              bumpMetric('ai_source_animetosho')
              log('FETCH_ANIME_DIRECT', `${canonicalId}: AnimeTosho ${_viaBtih ? 'btih (exact file — perfect sync)' : `title+ep (${(_at.title || '').slice(0, 50)})`} EN source — episode-exact, no provider roulette`)
            }
          }
        } catch (e) { log('FETCH_ANIME_DIRECT_ERR', e.message) }
      }

      // STAGE 0: sticky-cache hint
      const hint = getSourceLangHint(parsed.imdbId)
      if (!enSrt && hint && hint.isHit && hint.lang) {
        log('FETCH_HINT', `${parsed.imdbId} → known good lang=${hint.lang} (was: ${hint.source})`)
        triedLangs.add(hint.lang)
        const r = await tryFetch(hint.lang)
        if (r) { enSrt = r; actualSourceLang = r.tryLang }
        else log('FETCH_HINT_STALE', `${parsed.imdbId} hint lang=${hint.lang} no longer returns subs, falling back`)
      }

      // STAGE 1: priority parallel — user's lang + cinemeta-origin lang
      if (!enSrt) {
        const origin = await detectContentOrigin(parsed)
        const priorityLangs = [sourceLang]
        if (origin.isAnime && !priorityLangs.includes('ja')) priorityLangs.push('ja')
        if (origin.origLang && origin.origLang !== sourceLang
            && !priorityLangs.includes(origin.origLang)) {
          priorityLangs.push(origin.origLang)
        }
        priorityLangs.forEach(l => triedLangs.add(l))
        log('FETCH_WAVE1', `parallel: [${priorityLangs.join(', ')}] anime=${origin.isAnime} origLang=${origin.origLang}`)
        const wave1 = await Promise.all(priorityLangs.map(l => tryFetch(l)))
        // Prefer user's sourceLang if multiple hit (priorityLangs[0]).
        const hit = wave1.find((r, i) => r && priorityLangs[i] === sourceLang)
                ?? wave1.find(r => r)
        if (hit) {
          enSrt = hit; actualSourceLang = hit.tryLang
          // Keep the OTHER distinct non-null hits as AI-alternative candidates.
          altSourceSubs = wave1.filter(r => r && r !== enSrt)
        }
      }

      // STAGE 2: wider parallel fan-out in batches (rare niche content path).
      // E-fix: SKIP this expensive ~11-lang sweep when Cinemeta didn't know
      // the title at all (cinemetaResolved=false). Cinemeta's catalog is
      // broad — a title it lacks is almost always brand-new or a nonexistent
      // id, and the wide fan-out then just burns ~13s confirming there's no
      // sub in any of 11 languages. STAGE 0+1 (user sourceLang + detected
      // origin) already covered the realistic cases; fail fast instead.
      // Only fail-fast on a Cinemeta-unknown title when the user's source lang
      // is English (where STAGE 1 already covered the realistic case). For a
      // non-English source lang the wide fan-out is the only path that can find
      // the sub, so don't skip it. (Gap 4 refinement.)
      // NEVER skip the fan-out for ANIME (user report: English-mode found nothing
      // for some anime while manually switching to Japanese found it). Anime is
      // exactly where the multi-language fallback matters most — the Japanese
      // providers (Jimaku/AnimeTosho) index episodes the English/IMDB-based ones
      // miss. The fail-fast only applies to NON-anime titles Cinemeta doesn't know
      // (genuinely-nonexistent ids), where the ~13s sweep is wasted.
      const skipWideFanout = originRes && originRes.cinemetaResolved === false
        && sourceLang === 'en' && !originRes.isAnime
      if (!enSrt && skipWideFanout) {
        log('FETCH_WIDE_SKIP', `${parsed.imdbId}: Cinemeta unknown title — skipping STAGE 2 wide fan-out (fail-fast)`)
      }
      if (!enSrt && !skipWideFanout) {
        const remaining = SOURCE_LANG_FALLBACK_CHAIN.filter(l => !triedLangs.has(l))
        for (let i = 0; i < remaining.length && !enSrt; i += FALLBACK_BATCH_SIZE) {
          const batch = remaining.slice(i, i + FALLBACK_BATCH_SIZE)
          log('FETCH_WAVE_N', `parallel batch ${i / FALLBACK_BATCH_SIZE + 1}: [${batch.join(', ')}]`)
          const results = await Promise.all(batch.map(l => tryFetch(l)))
          const hit = results.find(r => r)
          if (hit) {
            enSrt = hit; actualSourceLang = hit.tryLang
            // Same alt-candidate harvest as wave1: the other non-null results
            // in the hitting batch are distinct usable sources we'd otherwise
            // discard. Collect before breaking out of the fan-out loop.
            altSourceSubs = results.filter(r => r && r !== enSrt)
            break
          }
        }
      }

      // LAST-RESORT relaxation (Agent 8 gap, 2026-06-03): if strict release-match
      // dropped EVERY source sub, the user would land on a "❌ Altyazı kaynağı yok"
      // placeholder even though a perfectly usable (just-not-byte-matched) source
      // existed and was deliberately discarded. Retry the languages we already
      // tried with strict OFF — the translation is the value and the embed still
      // gives perfect sync, so we NEVER strand the user at zero. Strict still
      // filters when a matched sub DOES exist; this only fires on a total miss.
      if (!enSrt && userConfig.releaseMatchStrict && filenameHint) {
        log('FETCH_STRICT_RELAX', `${parsed.imdbId}: strict match found nothing — retrying tried langs without strict (sync may drift)`)
        const relaxLangs = [...triedLangs]
        for (let i = 0; i < relaxLangs.length && !enSrt; i += FALLBACK_BATCH_SIZE) {
          const batch = relaxLangs.slice(i, i + FALLBACK_BATCH_SIZE)
          const results = await Promise.all(batch.map(l => tryFetch(l, true)))
          const hit = results.find(r => r)
          if (hit) { enSrt = hit; actualSourceLang = hit.tryLang }
        }
      }

      if (!enSrt) {
        setSourceLangHint(parsed.imdbId, false)  // negative cache: skip the dance for 30min
        // Record the FULL discovery context so "it found nothing" is diagnosable
        // via /api/recent (the failure never reaches the cache — this is its only
        // trace). Captures the langs we tried, the id we actually queried, and
        // whether Cinemeta even knew the title (the wrong-id/anime root cause).
        try {
          require('./error-log').recordWarning('no-source',
            `No subtitle source for ${canonicalId} — sentImdb=${parsed.imdbId} queriedImdb=${resolvedImdbId} triedLangs=[${[...triedLangs].join(',')}] cinemetaKnown=${originRes?.cinemetaResolved !== false} anime=${!!originRes?.isAnime} tmdb=${originRes?.tmdbId || '-'} canonImdb=${originRes?.canonicalImdbId || '-'}`,
            { canonicalId, sentImdb: parsed.imdbId, queriedImdb: resolvedImdbId,
              triedLangs: [...triedLangs], cinemetaResolved: originRes?.cinemetaResolved,
              isAnime: !!originRes?.isAnime, tmdbId: originRes?.tmdbId || null,
              canonicalImdbId: originRes?.canonicalImdbId || null,
              providers: (getSubtitle().enabled || []).map(p => p.id), rid: _rid })
        } catch (_) {}
        throw new Error('no_source')
      }

      // Persist hit so subsequent picker opens for this imdb skip the fan-out
      setSourceLangHint(parsed.imdbId, true, actualSourceLang, enSrt.source)

      if (actualSourceLang !== sourceLang) {
        log('SOURCE_LANG_FALLBACK', `'${sourceLang}' not available, using '${actualSourceLang}' from ${enSrt.source}`)
        try {
          require('./error-log').recordInfo('source-lang-fallback',
            `${parsed.imdbId}: user wanted '${sourceLang}', fell back to '${actualSourceLang}' via ${enSrt.source}`,
            { canonicalId, wantedLang: sourceLang, actualLang: actualSourceLang, source: enSrt.source })
        } catch (_) {}
      }
      if (enSrt.releaseMatched) {
        log('RELEASE_MATCHED', `source sub matches release "${releaseHint?.releaseName?.slice(0, 60)}"`)
        try {
          require('./error-log').recordInfo('release-match',
            `Release-matched ${enSrt.source} sub found for ${canonicalId} — sync should be perfect`,
            { canonicalId, source: enSrt.source, release: releaseHint?.releaseName, tag: enSrt.meta?.releaseTagWanted })
        } catch (_) {}
      }

      // 4. Parse → translate → rebuild
      // Strip <b>/<i>/<font> tags from blocks BEFORE translation so the
      // AI doesn't see them (and can't preserve them around the translated
      // text). Stremio iOS player renders these literal — user reported
      // "<b>Tereddüdü…</b>" appearing in jenerik (credits). Both ends
      // get stripped for defense in depth.
      //
      // ASS/SSA passthrough — Kitsunekko/Subf2m/Jimaku frequently serve
      // anime subs in ASS format with rich styling that bombards iOS
      // players with literal `{\an8}…{\fad(...)}` text. convertAssToSrt
      // is a no-op for already-SRT input, so safe to apply unconditionally.
      const blocks = parseSrt(convertAssToSrt(enSrt.srtText)).map(b => ({
        ...b, text: stripDisplayTags(b.text),
      }))
      log('PARSED', `${blocks.length} blocks from ${enSrt.source}`)
      if (blocks.length === 0) {
        // Audit 2026-07-02 (finding E5): no_source (a few lines up) records
        // a rich recordWarning before throwing; empty_source (a source WAS
        // found but parsed to zero blocks — a malformed/empty file from
        // the provider) had none. Same "only trace is the throw" gap.
        try {
          require('./error-log').recordWarning('empty-source',
            `Source subtitle for ${canonicalId} parsed to 0 blocks (source=${enSrt.source}, lang=${enSrt.language || actualSourceLang})`,
            { canonicalId, source: enSrt.source, lang: enSrt.language || actualSourceLang, rid: _rid })
        } catch (_) {}
        throw new Error('empty_source')
      }

      // AI translation alternatives — dedup + cap the alt source candidates.
      // sha1(16) each candidate's raw srtText; seed the seen-set with the
      // PRIMARY enSrt so a byte-identical alt (common when aggregators wrap the
      // same upstream) is dropped. Cap at 2 alts → 3 AI entries total. This is
      // cheap and runs on the happy path, but only shapes the BG work below.
      {
        const _crypto = require('crypto')
        const _sha = (s) => _crypto.createHash('sha1')
          .update(String(s || '').replace(/\r\n/g, '\n').trim()).digest('hex').slice(0, 16)
        const _seen = new Set([_sha(enSrt.srtText)])
        const _deduped = []
        for (const cand of altSourceSubs) {
          if (_deduped.length >= 2) break
          if (!cand?.srtText) continue
          const h = _sha(cand.srtText)
          if (_seen.has(h)) continue
          _seen.add(h)
          _deduped.push(cand)
        }
        altSourceSubs = _deduped
      }
      if (altSourceSubs.length) {
        log('AI_ALT_CANDIDATES', `${altSourceSubs.length} distinct alt source(s): [${altSourceSubs.map(a => `${a.tryLang}/${a.source}`).join(', ')}]`)
      }

      // Pick the translation dispatcher. If the source-lang fallback
      // chain picked a different lang than the user's configured
      // sourceLang, we MUST rebuild a one-shot dispatcher with the
      // actual lang so the AI's system prompt says "translate from
      // <actualSourceLang> to <targetLang>". The cached getTranslation()
      // was built with cfg.sourceLang at startup and can't be re-tuned.
      // Anime detection drives the translator's honorific / name-order / keigo
      // rules (#60). detectContentOrigin is memoized (CONTENT_META_CACHE) so
      // this is a cache hit. isAnime is per-CONTENT, so when it's set we build a
      // content-tuned dispatcher instead of the source-lang-only cached one.
      const _origin = await detectContentOrigin(parsed).catch(() => ({ isAnime: false }))
      const tx = (actualSourceLang === sourceLang && !_origin.isAnime)
        ? getTranslation()
        : translationDispatcher.buildDispatcher({ ...userConfig, sourceLang: actualSourceLang, isAnime: !!_origin.isAnime })
      const t0 = Date.now()
      // === Progressive partial delivery (SubMaker-style sequential save-chain) ===
      // As batches complete, write a GAP-FREE prefix of the translation to the
      // canonical cache key, so when the client re-fetches (user re-opens the
      // subtitle) it gets the BEGINNING immediately instead of a blank/
      // placeholder — no full wait. Partials carry a short 1h TTL + a "reload
      // for more" marker on the last cue. The final (complete) write below is
      // appended to the SAME chain → it always lands LAST (race-free) with the
      // normal long TTL. Crash mid-translation → the partial self-expires (1h)
      // and the next request re-translates. Purely additive (onPartial only).
      let partialSaveChain = Promise.resolve()
      let partialFinalized = false
      let lastPartialCues = 0
      const PARTIAL_MIN_CUES = 30
      const onPartial = (results, chunks) => {
        if (partialFinalized) return
        let prefix = []
        for (let i = 0; i < chunks.length; i++) {
          const r = results[i]
          if (!Array.isArray(r) || !r.every(b => b && b._ok)) break
          prefix = prefix.concat(r)
        }
        if (prefix.length < PARTIAL_MIN_CUES || prefix.length <= lastPartialCues) return
        lastPartialCues = prefix.length
        const cleaned = prefix.map(b => ({ ...b, text: stripDisplayTags(b.text) }))
        const li = cleaned.length - 1
        cleaned[li] = { ...cleaned[li], text: `${cleaned[li].text}\n⏳ çeviri buraya kadar geldi — gerisi için altyazıyı menüden KAPAT-AÇ` }
        const partialSrt = repairTurkishMojibake(rebuildSrt(cleaned))
        partialSaveChain = partialSaveChain
          .then(() => partialFinalized ? null : cache.writeToCache(
            canonicalId, targetLang, partialSrt, cacheTag,
            { kind: 'AI', source: enSrt.source, partial: true, sourceLang: actualSourceLang },
            { ttlSeconds: 3600 }))
          .catch(() => {})
        log('PARTIAL_WRITE', `${prefix.length}-cue prefix cached (translation in progress)`)
      }
      // Cross-episode glossary (#37) — for SERIES, load the per-imdbId terms
      // store so the prompt enforces "Ichigo stays Ichigo / Bankai stays Bankai"
      // across episodes. Movies skip (no cross-episode dimension). Header is
      // null when there's no history yet → zero prompt overhead for new series.
      const _glossary = require('./translation/glossary')
      let _glossaryTerms = parsed.kind === 'series' ? await _glossary.loadGlossary(parsed.imdbId) : []
      // AniList character preseed (#71) — for an ANIME series with NO glossary
      // history yet, fetch the canonical cast and lock their names BEFORE
      // translating, so even the FIRST episode never transliterates a character
      // name ("Frieren" stays "Frieren"). Gated on empty glossary → runs at most
      // once per show; cached in anime-meta. Best-effort, never blocks delivery.
      if (parsed.kind === 'series' && _origin.isAnime && _glossaryTerms.length === 0) {
        try {
          const _alId = require('./anime-id-map').resolve('imdb', parsed.imdbId)?.anilistId
          if (_alId) {
            // expectTitle guards against a wrong imdb→anilist map entry: if the
            // AniList title doesn't match Cinemeta's, fetchAnilistCharacters
            // returns [] rather than seeding another show's cast.
            const _names = await require('./anime-meta').fetchAnilistCharacters(_alId, { expectTitle: _origin.name })
            if (_names.length) {
              _glossaryTerms = _names.slice(0, _glossary.PROMPT_TERMS_LIMIT)
              _glossary.updateGlossary(parsed.imdbId, _glossaryTerms).catch(() => {})
              log('GLOSSARY_PRESEED', `${_names.length} AniList characters seeded for ${parsed.imdbId} (anilist=${_alId})`)
            }
          }
        } catch (_) {}
      }
      const _glossaryHeader = _glossary.buildGlossaryHeader(_glossaryTerms)
      if (_glossaryHeader) log('GLOSSARY_INJECT', `${_glossaryTerms.length} terms for ${parsed.imdbId}`)
      // NOTE: concurrent same-key requests are already de-duped by the
      // per-config `inflight` Map (see ~line 2940) — the whole handler promise
      // is shared, so a second request joins instead of re-translating. No extra
      // translation-level coalescing layer needed here.
      const translatedRaw = await tx.translateBlocks(blocks, (done, total) => {
        if (done === total || done % 5 === 0) log('TRANSLATING', `${done}/${total} batches (src=${actualSourceLang})`)
      }, onPartial, _glossaryHeader)

      // Second strip pass (output side) — Gemini occasionally re-introduces
      // tags even when input had none (e.g. wrapping the translated text in
      // <b> for emphasis it inferred from context). Strip again here.
      const translatedClean = translatedRaw.map(b => ({
        ...b, text: stripDisplayTags(b.text),
      }))
      // Preserve any meta props the translator set on the array (like
      // _partialFailure used downstream).
      if (translatedRaw._partialFailure) translatedClean._partialFailure = translatedRaw._partialFailure

      // Dual-language mode: append the original line below the translation
      // in <font size="70%"> so language learners see both at once. The
      // strip already ran on `blocks` so the source overlay is clean too.
      const translated = userConfig.dualLanguageMode
        ? translatedClean.map((b, i) => {
            const original = blocks[i]?.text
            if (!original || original === b.text) return b
            return { ...b, text: `${b.text}\n<font size="70%" color="#888888">${original}</font>` }
          })
        : translatedClean
      // .map() returns a fresh array that drops custom props — re-attach the
      // partial-failure marker so the "do NOT cache broken partials" guard
      // below still fires in dualLanguageMode (else a half-English mix would be
      // cached as final for 30 days and served forever).
      if (translatedClean._partialFailure) translated._partialFailure = translatedClean._partialFailure
      const dt = ((Date.now() - t0) / 1000).toFixed(1)
      log('TRANSLATED', `${translated.length} blocks in ${dt}s`)

      let outSrt = repairTurkishMojibake(rebuildSrt(repairTimingQC(translated)))
      // alass auto-sync (#35): align timing to the user's perfect-sync embed if
      // it's already cached. No-op (and cheap) when no embed exists. Skip on a
      // partial failure (outSrt is then a half-English mix not worth aligning).
      if (!translated._partialFailure) {
        outSrt = await alignToEmbedIfCached(outSrt, canonicalId, targetLang, cacheTag, log)
      }

      // Update glossary (#37): extract proper nouns from the final translation
      // and merge into the per-series store so the NEXT episode's translation
      // sees the established terms. SERIES only. Non-fatal on error.
      // Skip on partial failure — outSrt then contains a half-English mix and
      // would pollute the glossary with English sentence-start words.
      if (parsed.kind === 'series' && !translated._partialFailure) {
        try {
          // Audit 2026-07-02 (finding B9): pass the ORIGINAL source text so
          // extractTermsFromSrt can require a candidate term to also appear
          // verbatim in the (untranslated) source — proper nouns are never
          // translated, so this filters ordinary Turkish sentence-start
          // words the STOPWORDS list doesn't happen to enumerate, without
          // an ever-growing blocklist.
          const _sourceText = blocks.map(b => b.text).join('\n')
          const _newTerms = _glossary.extractTermsFromSrt(outSrt, { sourceText: _sourceText })
          if (_newTerms.length) {
            await _glossary.updateGlossary(parsed.imdbId, _newTerms)
            log('GLOSSARY_UPDATE', `${_newTerms.length} terms extracted from ${canonicalId}`)
          }
        } catch (_) { /* glossary failure is non-fatal */ }
      }

      // CRITICAL: do NOT cache partial failures. Caching a broken
      // EN+TR mix means every subsequent request serves the SAME
      // broken file — user reopens the episode and sees half-English
      // forever. Instead serve the file for this request (so user
      // sees SOMETHING), but next request will be a cache miss and
      // trigger a fresh translation attempt — usually succeeds when
      // the rate-limit that caused the failure has passed.
      // When the source-lang fallback chain rerouted us to a different
      // lang than the user configured, append "·from-XX" to the label
      // so the user can SEE that the translation came from a non-default
      // source (e.g. "Türkçe (AI · subdl · from ja)" instead of just
      // "Türkçe (AI · subdl)"). Helpful for transparency on niche
      // content where EN didn't exist.
      const labelSource = actualSourceLang === sourceLang
        ? enSrt.source
        : `${enSrt.source}·from-${actualSourceLang}`

      if (translated._partialFailure) {
        // Partial-FAILURE (some batches never translated): stop partial writes,
        // let in-flight ones settle, then drop the canonical partial so the next
        // request misses + retries (preserves the original retry intent).
        partialFinalized = true
        try { await partialSaveChain; await cache.deleteFromCache(canonicalId, targetLang, cacheTag) } catch (_) {}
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
        // 1h TTL: this tempTag is a one-shot URL for THIS response only (the
        // next Stremio request hits the canonical tag → miss → retry). Without
        // a short TTL each partial failure leaves a 30-day zombie Redis key
        // that is never read again, slowly filling the 256MB free-tier quota.
        await cache.writeToCache(canonicalId, targetLang, outSrt, tempTag,
          { kind: 'AI', source: labelSource, partial: true, sourceLang: actualSourceLang },
          { ttlSeconds: 3600 })
        return {
          url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, tempTag),
          kind: 'AI',
          source: labelSource,
        }
      }

      // #73 Auto-QC: if the "healthy" translation is clearly bad (untranslated,
      // repetition hallucination, mostly-empty), treat it like _partialFailure —
      // serve it for THIS request via a 1h temp tag but do NOT write to the
      // canonical cacheTag so the next request retries.  Wrapped in try/catch so
      // a detection bug can NEVER withhold a subtitle (fail-open = serve it).
      try {
        const _badCheck = detectBadTranslation(outSrt, { targetLang })
        if (_badCheck.bad) {
          partialFinalized = true
          try { await partialSaveChain; await cache.deleteFromCache(canonicalId, targetLang, cacheTag) } catch (_) {}
          log('AI_TX_BAD_QUALITY',
            `Auto-QC: ${_badCheck.reason} — NOT caching as final; next request will retry`)
          // Audit 2026-07-02 (finding E9): /api/metrics has reported
          // `ai_bad_quality_rejected` since it was added, but nothing in
          // the codebase ever called bumpMetric('ai_bad_quality') — the
          // derived field was permanently 0, which reads as "the quality
          // gate never rejects anything" (false reassurance) rather than
          // "we can't tell, it's not wired up".
          bumpMetric('ai_bad_quality')
          try {
            require('./error-log').recordWarning('translation',
              `Bad-quality translation for ${canonicalId}: ${_badCheck.reason}`,
              { canonicalId, reason: _badCheck.reason })
          } catch (_) {}
          const tempTag = cacheTag + '_badqc_' + Date.now()
          await cache.writeToCache(canonicalId, targetLang, outSrt, tempTag,
            { kind: 'AI', source: labelSource, partial: true, sourceLang: actualSourceLang },
            { ttlSeconds: 3600 })
          return {
            url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, tempTag),
            kind: 'AI',
            source: labelSource,
          }
        }
      } catch (_qcErr) {
        log('AI_TX_QC_ERR', `detectBadTranslation threw: ${_qcErr?.message} — proceeding to cache normally`)
      }

      // Healthy translation — cache it for future requests, with provider
      // metadata so cache hits keep showing "Türkçe (AI · <source>)". Route the
      // FULL write through the partial save-chain so it always lands AFTER any
      // in-flight partial (race-free), with the normal long TTL.
      //
      // AI translation alternatives — declare the sibling variant tags on the
      // primary meta so the cache-hit variants branch (~2767) surfaces them on
      // later requests. Each variant's SRT is written by the background task
      // below. MERGE with any variants the primary may already carry (e.g. a
      // future native-TR variant set) rather than clobbering it.
      // ALWAYS reserve two AI sibling slots (not just for wave1 leftovers): the
      // background task below may fetch MORE same-language sources via
      // fetchMultiple after the primary is returned, so the slots must exist on
      // the primary meta even when altSourceSubs is currently empty. The
      // cache-hit variants branch (~2784 `if (!variantSrt) continue`) skips any
      // slot whose content was never written, so reserving empty slots is inert.
      // Distinct sources per slot ('alt1'/'alt2', NOT both 'alt') — entry ids
      // derive from source, and identical sources collided into one id, making
      // Omni tick both rows when either was selected. The entry-build site also
      // derives from the tag now (heals old metas); this fixes fresh writes.
      const _aiVariants = [
        { tag: cacheTag + '_ai_v1', kind: 'AI', source: 'alt1' },
        { tag: cacheTag + '_ai_v2', kind: 'AI', source: 'alt2' },
      ]
      const _primaryMeta = { kind: 'AI', source: labelSource, sourceLang: actualSourceLang }
      if (_aiVariants.length) {
        _primaryMeta.variants = Array.isArray(_primaryMeta.variants)
          ? [..._primaryMeta.variants, ..._aiVariants]
          : _aiVariants
      }
      partialFinalized = true
      let _writeOk = null
      partialSaveChain = partialSaveChain.then(async () => {
        _writeOk = await cache.writeToCache(canonicalId, targetLang, outSrt, cacheTag, _primaryMeta)
        return _writeOk
      })
      await partialSaveChain
      // Audit 2026-07-02 (finding B11): writeToCache resolves to null (never
      // throws) on an Upstash failure — free-tier command quota exhausted,
      // an oversized SRT, or a transient outage. The old code never checked
      // this: it logged CACHE_WRITE and bumped ai_ok unconditionally, so
      // /api/metrics looked healthy while the client kept being served the
      // pending "translating" placeholder forever (the write that would
      // have replaced it never landed). Now a failed write is visible.
      if (_writeOk) {
        log('CACHE_WRITE', cache.getCachePath(canonicalId, targetLang, cacheTag))
        bumpMetric('ai_ok')
      } else {
        log('CACHE_WRITE_FAIL', `${canonicalId} — writeToCache returned falsy (Upstash failure or size cap)`)
        bumpMetric('ai_write_fail')
        try {
          require('./error-log').recordWarning('cache-write',
            `Primary translation cache write failed for ${canonicalId} (targetLang=${targetLang}) — client will keep seeing a pending placeholder`,
            { canonicalId, targetLang })
        } catch (_) {}
      }

      // ── Two-pass refine (#72): background fluency polish ──────────────────
      // The draft above is ALREADY delivered. Here, in the background, a SECOND
      // Gemini pass rewrites it into more natural / fansub-grade Turkish (fixes
      // devrik & literal phrasing — the user's #1 quality complaint). On success
      // it OVERWRITES the primary cache, so the NEXT open / re-watch / prewarmed
      // next episode serves the polished version. FULLY GUARDED — only overwrites
      // when the refined output keeps EXACT line parity, isn't empty/bad, and
      // actually changed; worst case is a no-op, never a worse sub. Skipped for
      // non-Gemini primaries (the gtranslate floor can't polish) and when the
      // user opts out (cfg.twoPassRefine === false). Mirrors the alt-variant
      // setImmediate pattern: never blocks the request, never crashes the process.
      if (userConfig.twoPassRefine !== false && !translated._partialFailure && !userConfig.dualLanguageMode) {
        const _draftSrt = outSrt
        const _srcBlocks = blocks   // ORIGINAL source blocks (anchor for #72 v2)
        // Audit 2026-07-02 (finding F2): routed through the bounded
        // background-translate gate instead of firing immediately —
        // see runBackgroundTranslate above.
        setImmediate(() => { runBackgroundTranslate(async () => {
            let refineTx
            try {
              refineTx = translationDispatcher.buildDispatcher({
                ...userConfig, refineMode: true, sourceLang: targetLang, targetLang, isAnime: !!_origin.isAnime,
              })
            } catch (_) { return }
            if (!refineTx?.ready || refineTx.enabled?.[0]?.id !== 'gemini') {
              log('REFINE_SKIP', `primary=${refineTx?.enabled?.[0]?.id || 'none'} (not gemini) — skipping polish`); return
            }
            const draftBlocks = parseSrt(_draftSrt).map(b => ({ ...b, text: stripDisplayTags(b.text) }))
            if (draftBlocks.length === 0) return
            // SOURCE-ANCHORED refine (#72 v2, deep-research #1 finding): pair each
            // draft line with its ORIGINAL source so the polish anchors on meaning
            // (kills semantic drift + self-bias — RefineContrast/EAMT 2024). Needs
            // 1:1 alignment; if counts diverged (timing-QC dropped a cue) skip rather
            // than send a blind/mismatched prompt.
            if (_srcBlocks.length !== draftBlocks.length) {
              log('REFINE_SRC_MISMATCH', `src ${_srcBlocks.length} ≠ draft ${draftBlocks.length} — skipping (no blind refine)`); return
            }
            const refineInput = draftBlocks.map((b, i) => ({
              ...b, text: `KAYNAK: ${String(_srcBlocks[i]?.text || '').replace(/\s*\n+\s*/g, ' ').trim()} || TASLAK: ${b.text}`,
            }))
            let refinedRaw
            try { refinedRaw = await refineTx.translateBlocks(refineInput) }
            catch (e) { log('REFINE_ERR', e.message); return }
            if (refinedRaw._partialFailure) { log('REFINE_PARTIAL_SKIP', `${refinedRaw._partialFailure.failedLines} lines failed — keeping draft`); return }
            if (!Array.isArray(refinedRaw) || refinedRaw.length !== draftBlocks.length) {
              log('REFINE_PARITY_SKIP', `count ${refinedRaw?.length} ≠ draft ${draftBlocks.length} — keeping draft`); return
            }
            const refinedClean = refinedRaw.map(b => ({ ...b, text: stripDisplayTags(b.text) }))
            if (!refinedClean.length || refinedClean.every(b => !String(b.text || '').trim())) { log('REFINE_EMPTY_SKIP', ''); return }
            // Audit 2026-07-02 (finding B1): defense-in-depth. buildDispatcher
            // now excludes raw-MT providers (gtranslate/deepl) from a
            // refineMode dispatcher's fallback chain, but this second check
            // catches ANY way the "KAYNAK: … || TASLAK: …" input protocol
            // could leak into the output verbatim (a future provider, a
            // model echoing its prompt, etc.) before it ever reaches the
            // primary cache real users see.
            if (refinedClean.some(b => /\bKAYNAK:|\bTASLAK:|\|\|/.test(String(b.text || '')))) {
              log('REFINE_LEAK_SKIP', `${canonicalId}: refined output contains raw KAYNAK/TASLAK protocol text — keeping draft`)
              return
            }
            let refinedSrt = repairTurkishMojibake(rebuildSrt(repairTimingQC(refinedClean)))
            try { const _bad = detectBadTranslation(refinedSrt, { targetLang }); if (_bad.bad) { log('REFINE_BAD_SKIP', _bad.reason); bumpMetric('refine_bad_quality'); return } } catch (_) {}
            if (refinedSrt.replace(/\s+/g, '') === _draftSrt.replace(/\s+/g, '')) { log('REFINE_NOOP', `${canonicalId}: no change`); return }
            try { refinedSrt = await alignToEmbedIfCached(refinedSrt, canonicalId, targetLang, cacheTag, log) } catch (_) {}
            const _cm = require('./translation/common')
            const dBefore = _cm.devrikScore(_draftSrt), dAfter = _cm.devrikScore(refinedSrt)
            await cache.writeToCache(canonicalId, targetLang, refinedSrt, cacheTag, { ..._primaryMeta, refined: true, devrikBefore: dBefore, devrikAfter: dAfter })
            bumpMetric('tx_refined')
            log('REFINE_OK', `${canonicalId}: polished (devrik ${dBefore ?? '?'}→${dAfter ?? '?'}, ${draftBlocks.length} lines) — primary cache updated`)
            try { require('./error-log').recordInfo('refine', `Two-pass polish for ${canonicalId} — devrik ${dBefore}→${dAfter}, ${draftBlocks.length} lines`, { canonicalId, devrikBefore: dBefore, devrikAfter: dAfter }) } catch (_) {}
        }).catch(e => log('REFINE_FAIL', `bg: ${e.message}`)) })
      }

      // AI translation alternatives — background translation of the alt sources.
      // Fire-and-forget AFTER the primary is cached + returned, mirroring the
      // prewarmNextEpisode setImmediate pattern. NEVER blocks the request and
      // NEVER writes partial markers for alts (a half-translated alt is simply
      // skipped, not cached). Guard: skip when the primary partial-failed (we
      // wouldn't even reach here in that case — that path returns above — but
      // keep the intent explicit) or when there are no alt candidates. Each alt
      // is wrapped in try/catch: this is a detached background task, so an
      // uncaught rejection would crash the process. Alts deliberately do NOT
      // touch the cross-episode glossary (the primary already owns it for this
      // episode) — see glossary concurrency note below.
      if (_aiVariants.length > 0) {
        // Audit 2026-07-02 (finding F2): routed through the bounded
        // background-translate gate — see runBackgroundTranslate above.
        setImmediate(() => { runBackgroundTranslate(async () => {
            // Top-up: wave1/fan-out only kept the leftover hits from the langs we
            // happened to fetch — for English content that is usually ZERO, so we
            // end up with a lone "AI ÇEVİRİ". Pull MORE distinct same-language
            // sources from the cross-provider multi-fetch (pools subsource/wyzie
            // multi-results + 1 each from the rest) so the reserved _ai_v1/_ai_v2
            // slots actually get filled. This runs ONLY here — background, AI path,
            // and only when we don't already have 2 alts — so it adds NO latency to
            // the primary request and only fires when it can actually help. Never
            // touches the ready-TR/smart-skip path.
            if (altSourceSubs.length < 2) {
              try {
                const _multi = await getSubtitle().fetchMultiple({
                  type: parsed.kind, imdbId: resolvedImdbId,
                  season: parsed.season, episode: parsed.episode,
                  hideSDH: userConfig.hideSDH !== false,
                  sourceLang: actualSourceLang,
                  filenameHint, releaseName,
                  moviehash: hashRes?.hash || null,
                  moviebytesize: hashRes?.size || null,
                  tmdbId: originRes?.tmdbId || null,
                  totalLimit: 3, perProvider: 2,
                })
                // Same text-normalized sha1(16) dedup the AI-alternatives block
                // already uses: seed with the primary enSrt + everything we kept.
                const _mc = require('crypto')
                const _mSha = (s) => _mc.createHash('sha1')
                  .update(String(s || '').replace(/\r\n/g, '\n').trim()).digest('hex').slice(0, 16)
                const _mSeen = new Set([_mSha(enSrt.srtText)])
                for (const a of altSourceSubs) if (a?.srtText) _mSeen.add(_mSha(a.srtText))
                let _added = 0
                for (const cand of (Array.isArray(_multi) ? _multi : [])) {
                  if (altSourceSubs.length >= 2) break
                  if (!cand?.srtText) continue
                  const h = _mSha(cand.srtText)
                  if (_mSeen.has(h)) continue
                  _mSeen.add(h)
                  // fetchMultiple returns { srtText, language, source, meta } — tag
                  // with tryLang so the per-alt dispatcher tuning below matches.
                  altSourceSubs.push({ ...cand, tryLang: actualSourceLang })
                  _added++
                }
                log('AI_ALT_FETCH', `multi-fetch +${_added} distinct alt(s) (now ${altSourceSubs.length})`)
              } catch (err) {
                log('AI_ALT_FETCH_FAIL', `${err.message}`)
              }
            }
            await _runAltTranslations(altSourceSubs.slice(0, 2))
        }).catch(err => log('AI_ALT_FAIL', `bg: ${err.message}`)) })
        // Translate whatever altSourceSubs ends up containing into _ai_v1/_ai_v2.
        // Each alt is fully isolated in its own try/catch so one bad source can
        // never reject the detached background task and crash the process.
        async function _runAltTranslations(_altJobs) {
          log('AI_ALT_START', `${_altJobs.length} alt translation(s) for ${canonicalId}`)
          for (let i = 0; i < _altJobs.length; i++) {
            const alt = _altJobs[i]
            const altTag = cacheTag + '_ai_v' + (i + 1)
            await (async () => {
              try {
                // Wrong-episode guard: compare the alt's cue-timing structure
                // against the chosen primary source. Catches the split-cour trap
                // (SubDL/Jimaku returning EPISODE 1's sub for absolute ep 16 —
                // live-caught) before we burn Gemini quota translating, caching,
                // and SERVING a different episode's dialogue as a variant.
                if (enSrt?.srtText && !looksLikeSameEpisode(alt.srtText, enSrt.srtText)) {
                  log('AI_ALT_WRONG_EP_SKIP', `${altTag}: ${alt.source || '?'} cue structure doesn't match the primary source — different episode, skipping`)
                  bumpMetric('ai_alt_wrong_episode_skip')
                  try { require('./error-log').recordWarning('ai-alt', `Skipped alt variant for ${canonicalId}: ${alt.source || '?'} subtitle timing doesn't correlate with the primary — almost certainly a DIFFERENT episode (split-cour numbering trap)`, { canonicalId, source: alt.source }) } catch (_) {}
                  return
                }
                const altBlocks = parseSrt(convertAssToSrt(alt.srtText)).map(b => ({
                  ...b, text: stripDisplayTags(b.text),
                }))
                if (altBlocks.length === 0) { log('AI_ALT_SKIP', `${altTag}: empty source`); return }
                // Same dispatcher tuning as the primary: the alt may be in a
                // different source lang than enSrt, so build a one-shot
                // dispatcher when it differs from the user's configured lang.
                const altTx = (alt.tryLang === sourceLang && !_origin.isAnime)
                  ? getTranslation()
                  : translationDispatcher.buildDispatcher({ ...userConfig, sourceLang: alt.tryLang, isAnime: !!_origin.isAnime })
                const altRaw = await altTx.translateBlocks(altBlocks)
                if (altRaw._partialFailure) {
                  log('AI_ALT_PARTIAL_SKIP', `${altTag}: ${altRaw._partialFailure.failedLines} lines failed — NOT caching`)
                  return
                }
                const altClean = altRaw.map(b => ({ ...b, text: stripDisplayTags(b.text) }))
                // Mirror the primary's dual-language overlay so an alt entry
                // looks identical in style to the main AI entry.
                const altFinal = userConfig.dualLanguageMode
                  ? altClean.map((b, bi) => {
                      const original = altBlocks[bi]?.text
                      if (!original || original === b.text) return b
                      return { ...b, text: `${b.text}\n<font size="70%" color="#888888">${original}</font>` }
                    })
                  : altClean
                let altOut = repairTurkishMojibake(rebuildSrt(repairTimingQC(altFinal)))
                // Audit 2026-07-02 (finding B5): the PRIMARY translation has
                // a real quality gate — detectBadTranslation bad → don't
                // cache, serve a temp-tag instead (see the AI_TX_BAD_QUALITY
                // branch above). This background alt-variant path only
                // checked _partialFailure and skipped the same bad-quality
                // gate entirely, so a mostly-English/garbled alt (e.g. its
                // own fallback chain landed on gtranslate mid-quota-outage)
                // could be cached and served under "AI ÇEVİRİ 2" for 30 days.
                // It's optional (unlike the primary), so on a bad verdict we
                // simply skip caching rather than needing a temp-tag detour.
                try {
                  const _altBad = detectBadTranslation(altOut, { targetLang })
                  if (_altBad.bad) {
                    log('AI_ALT_BAD_SKIP', `${altTag}: ${_altBad.reason} — not caching`)
                    return
                  }
                } catch (_) {}
                // alass auto-sync (#35): align this alternative to the embed too.
                // The alt runs in the background AFTER the embed has had time to
                // land, so this aligns far more often than the primary path —
                // making every "AI ÇEVİRİ" alternative hold the user's sync.
                altOut = await alignToEmbedIfCached(altOut, canonicalId, targetLang, cacheTag, log)
                await cache.writeToCache(canonicalId, targetLang, altOut, altTag,
                  { kind: 'AI', source: alt.source, sourceLang: alt.tryLang })
                log('AI_ALT_DONE', `${altTag} cached (${altBlocks.length} blocks, ${alt.tryLang}/${alt.source})`)
              } catch (err) {
                log('AI_ALT_FAIL', `${altTag}: ${err.message}`)
              }
            })()
          }
        }
      }
      return {
        url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, cacheTag),
        kind: 'AI',
        source: labelSource,
      }
    })()
    inflight.set(inflightKey, promise)

    // ✨ Race the catalog promise against TRANSLATION_GRACE_MS. If it
    // takes longer than ~25s (rate-limit retries, slow upstream, etc.),
    // return a 'translating' placeholder and let the work continue in
    // background. Stremio iOS' subtitle request timeout sits at ~30-60s;
    // we deliberately respond well under that floor so the connection
    // never gets cancelled mid-translation (user reported "bekledim
    // bekledim hiçbişey gelmedi" because iOS cut the connection at 30s).
    const outcome = await settleOrTimeout(promise, TRANSLATION_GRACE_MS)

    if (outcome.kind === 'timeout') {
      // ✨ LIVE-URL pattern: instead of returning a separate placeholder
      // URL that becomes stale when translation finishes, return the
      // FUTURE cache URL. /cache endpoint serves a placeholder SRT until
      // the file lands, then real translated content. Same URL the entire
      // time — Omni's subtitle entry stays valid, content evolves under
      // it as translation completes in BG.
      //
      // User's "symlink mantığı" insight — addon entry appears INSTANTLY
      // in picker (no 30s wait window missed), placeholder shown until
      // real subs ready, then real subs replace placeholder transparently
      // on next picker re-open. Cache-Control: 60 so Omni re-fetches
      // reasonably soon to pick up the real content.
      // Audit 2026-07-02 (finding A5): the cold AI-translation path is
      // almost always the one that lands HERE (>12s), which is exactly why
      // the original prewarm hook (only on the "settled within grace"
      // branch below) rarely fired — the request that most needs a warm
      // next-episode is the one taking the deferred path. Fix: chain
      // prewarm onto the SAME promise's eventual success, so it still
      // fires once THIS episode's translation actually lands, instead of
      // requiring a fast response.
      promise.then(
        () => { inflight.delete(inflightKey); firePrewarmNextEpisode() },
        () => inflight.delete(inflightKey),
      )
      log('TRANSLATION_DEFERRED', `${canonicalId} > ${TRANSLATION_GRACE_MS}ms, returning live URL (serves placeholder until cache lands)`)
      const liveEntry = buildSubtitleEntry({
        canonicalId, targetLang,
        // cache-bust: pending catalog (translating) URL must differ from the
        // ready URL so a reopened picker re-fetches on KSPlayer once the
        // translation lands — same kapat-aç fix as the pending embed entry.
        url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, cacheTag, Date.now()),
        kind: 'AI',
        source: 'hazırlanıyor',
      })
      const entries = [liveEntry]
      // If RD also running, add embed live URL alongside (separate cache key)
      if (userConfig.realDebrid?.enabled && userConfig.realDebrid?.token) {
        const embedTag = cacheTag + EMBED_CACHE_SUFFIX
        entries.push(buildSubtitleEntry({
          canonicalId, targetLang,
          // cache-bust (see pending-embed note above): reopened picker re-fetches.
          url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, embedTag, Date.now()),
          suffix: 'embedded · hazırlanıyor',
        }))
      }
      return { subtitles: entries, cacheMaxAge: 60 }
    }

    try {
      if (outcome.kind === 'rejected') throw outcome.error
      const result = outcome.value
      // Promise now resolves to { url, kind, source, _extraVariants? } —
      // unpack defensively (handle legacy string return shape for safety
      // during rollout).
      const url = typeof result === 'string' ? result : result.url
      const kind = typeof result === 'object' ? result.kind : undefined
      const source = typeof result === 'object' ? result.source : undefined
      const extraVariants = (typeof result === 'object' && Array.isArray(result._extraVariants))
        ? result._extraVariants
        : []
      log('DONE', `${canonicalId} → ${url}${extraVariants.length ? ` (+${extraVariants.length} variants)` : ''}`)
      // Auto-prewarm next episode (TV series only). Fire-and-forget after
      // returning the response — user gets their subtitle immediately, and
      // by the time they finish this episode and click next, that next
      // episode's translation is already in cache. Inception-style movies
      // (no season:episode) are skipped — there's no "next" to prewarm.
      firePrewarmNextEpisode()

      // ✨ Race: wait up to EMBED_GRACE_MS for the parallel embed extraction
      // to also complete so we can include it as a 2nd option in the SAME
      // subtitle picker. Beyond grace, embed continues in BG and lands in
      // the embed cache for the next picker open.
      //
      // embed result shapes after parallel extraction completes:
      //   null                                       → infra error (catalog-only response)
      //   { ok: true, embeddedTag }                  → success (real embed entry)
      //   { ok: false, reason: <visible reason> }    → user-visible skip (placeholder entry)
      //   { ok: false, reason: <infra reason> }      → infra fail (no entry)
      const embed = await raceWithTimeout(embedPromise, EMBED_GRACE_MS)
      const entries = [buildSubtitleEntry({ canonicalId, targetLang, url, kind, source })]
      // Smart-skip multi-variant entries — different release variants of
      // the same native-TR subtitle, surfaced so the user can pick the
      // one that matches their video best (opensubtitles PRO pattern).
      for (const variant of extraVariants) {
        entries.push(buildSubtitleEntry({
          canonicalId, targetLang,
          url: variant.url,
          kind: variant.kind,
          source: variant.source,
        }))
      }
      // Track whether the response is "incomplete" — i.e. contains an
      // 'extracting' placeholder pending background work. When incomplete,
      // we MUST cap cacheMaxAge low so Stremio re-asks soon (and picks up
      // the embed entry once it lands). With the old 24h cap, Stremio
      // would cache the placeholder response for a day and the user
      // would NEVER see the embed entry that completed 2 min later.
      let pendingEmbed = false
      if (embed?.ok) {
        // Primary embed entry — labeled with its release group when known.
        // Falls back to legacy "embedded" suffix for compat with older
        // cache entries that don't have encodeName meta.
        entries.push(buildSubtitleEntry({
          canonicalId, targetLang,
          url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, embed.embeddedTag),
          kind: 'embed',
          source: embed.encodeName || 'embedded',
        }))
        // Multi-encode variants from parallel extraction — each labeled
        // by its release group so user can pick the encode matching the
        // stream they're playing. Cross-user cache hits are surfaced
        // here for free (zero extra bandwidth/cost).
        for (const v of (embed._extraVariants || [])) {
          entries.push(buildSubtitleEntry({
            canonicalId, targetLang,
            url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, v.embeddedTag),
            kind: 'embed',
            source: v.encodeName || 'alt',
          }))
        }
        const totalEmbeds = 1 + (embed._extraVariants?.length || 0)
        log('EMBED_INCLUDED', `returning catalog (${source || 'unknown'}) + ${totalEmbeds} embed encode(s): ${
          [embed.encodeName, ...(embed._extraVariants?.map(v => v.encodeName) || [])].join(', ')
        }`)
      } else if (embed && embed.ok === false && EMBED_REASON_TO_PLACEHOLDER_KIND[embed.reason]) {
        // Visible skip — file too large, image-only subs, no torrent.
        // Surface as a labeled placeholder so the user knows WHY embed
        // didn't ship, rather than seeing a forever-pending "extracting".
        const phKind = EMBED_REASON_TO_PLACEHOLDER_KIND[embed.reason]
        entries.push(buildPlaceholderEntry({ canonicalId, targetLang, baseUrl, kind: phKind }))
        log('EMBED_SKIP_VISIBLE', `${canonicalId} reason=${embed.reason}, surfacing as ${phKind} placeholder`)
      } else if (userConfig.realDebrid?.enabled && userConfig.realDebrid?.token && EMBED_INFLIGHT.has(canonicalId)) {
        // Embed still running — add a status placeholder so the user can
        // see "MKV çıkarılıyor (2-5 dk)" in the picker. They'll know to
        // come back in a bit instead of thinking the addon is stuck.
        entries.push(buildPlaceholderEntry({ canonicalId, targetLang, baseUrl, kind: 'extracting' }))
        log('EMBED_DEFERRED', `embed not ready in ${EMBED_GRACE_MS}ms, continues BG + placeholder shown`)
        pendingEmbed = true
      }
      return {
        subtitles: entries,
        // Incomplete (embed in flight) → 5 min so Stremio re-asks soon.
        // Complete (embed delivered or visibly skipped) → 24 h normal cache.
        // Same 60s rule as cache-hit branch — Stremio iOS cache layer holds
        // 300s responses longer than spec; 60s reliably re-fetches after embed lands.
        cacheMaxAge: pendingEmbed ? 60 : 86400,
      }
    } catch (err) {
      if (err.message === 'no_source') log('NO_SOURCE', id)
      else if (err.message === 'empty_source') log('EMPTY_SOURCE', id)
      else {
        log('ERROR', `${id}: ${err.message}`)
        // Audit 2026-07-02 (finding E5): a genuinely UNEXPECTED error here
        // (anything besides the two well-understood no_source/empty_source
        // cases — e.g. "Primary provider gemini could not be built") only
        // ever hit console.log before. The user sees the SAME placeholder
        // either way, but the operator had zero durable trace to tell
        // "no subtitle exists" apart from "something actually broke".
        try {
          require('./error-log').recordWarning('catalog',
            `${canonicalId}: unexpected error — ${err.message}`,
            { canonicalId, message: err.message, rid: _rid })
        } catch (_) {}
        bumpMetric('catalog_unexpected_error')
      }

      // ✨ Last hope: catalog returned nothing, but embed might still come
      // through. Wait LONGER (EMBED_FALLBACK_MS) since this is the only
      // chance we have to give the user a subtitle.
      if (userConfig.realDebrid?.enabled && userConfig.realDebrid?.token) {
        // Audit 2026-07-02 (finding A3): bound the wait by whatever's LEFT
        // of the request's deadline, not the fixed EMBED_FALLBACK_MS alone
        // — by the time we're in this catch branch, the failed catalog
        // attempt (+ the speculative probe before it) has already spent
        // some of the budget. A minimum floor keeps this worthwhile even
        // when little budget remains.
        const lastHopeBudgetMs = Math.max(3_000, Math.min(EMBED_FALLBACK_MS, remainingBudgetMs()))
        log('EMBED_LAST_HOPE', `catalog failed (${err.message}), waiting up to ${lastHopeBudgetMs}ms for embed`)
        const embed = await raceWithTimeout(embedPromise, lastHopeBudgetMs)
        if (embed?.ok) {
          log('EMBED_SAVED', `catalog failed but embed delivered — returning ${1 + (embed._extraVariants?.length || 0)} embed encode(s)`)
          const entries = [buildSubtitleEntry({
            canonicalId, targetLang,
            url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, embed.embeddedTag),
            kind: 'embed',
            source: embed.encodeName || 'embedded',
          })]
          // Multi-encode variants in the last-hope path too — same logic.
          for (const v of (embed._extraVariants || [])) {
            entries.push(buildSubtitleEntry({
              canonicalId, targetLang,
              url: cache.getCacheUrl(canonicalId, targetLang, baseUrl, v.embeddedTag),
              kind: 'embed',
              source: v.encodeName || 'alt',
            }))
          }
          return { subtitles: entries, cacheMaxAge: 86400 }
        }
        // Visible-skip from embed (too_large / no_text_subs / no_torrent) —
        // catalog failed too, so this is the user's ONLY signal. Surface
        // both the catalog-failure placeholder AND the embed-skip placeholder
        // so the user gets a complete picture.
        if (embed && embed.ok === false && EMBED_REASON_TO_PLACEHOLDER_KIND[embed.reason]) {
          const phKind = EMBED_REASON_TO_PLACEHOLDER_KIND[embed.reason]
          log('EMBED_LAST_HOPE_SKIP', `${canonicalId} reason=${embed.reason}, surfacing as ${phKind} placeholder`)
          return {
            subtitles: [
              buildPlaceholderEntry({ canonicalId, targetLang, baseUrl, kind: 'no_source' }),
              buildPlaceholderEntry({ canonicalId, targetLang, baseUrl, kind: phKind }),
            ],
            cacheMaxAge: 60,
          }
        }
        log('EMBED_LAST_HOPE_FAIL', `catalog AND embed both failed for ${canonicalId}`)
      }
      // ✨ Total failure — return a placeholder explaining what happened
      // instead of an empty array. Pick the most diagnostic kind based
      // on what we know: if RD is configured but no torrent was found,
      // surface 'no_streams' (likely missing AIOStreams/MF URL); else
      // a generic 'no_source' message.
      const kind = (userConfig.realDebrid?.enabled && userConfig.realDebrid?.token)
        ? 'no_streams'
        : 'no_source'
      log('PLACEHOLDER_RETURN', `kind=${kind} for ${canonicalId}`)
      return {
        subtitles: [buildPlaceholderEntry({ canonicalId, targetLang, baseUrl, kind })],
        cacheMaxAge: 60,  // short cache so user's next picker open refetches (real sub may be ready)
      }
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
  const { parseSrt, rebuildSrt, repairTimingQC, stripDisplayTags, convertAssToSrt, repairTurkishMojibake, isGarbledSrt, detectBadTranslation } = require('./srt-parser')
  const nextEpisode = parsed.episode + 1
  const nextCanonicalId = `${parsed.imdbId}:${parsed.season}:${nextEpisode}`
  // Dedup: another prewarm trigger for this exact next-episode is already
  // running (see PREWARM_INFLIGHT above). Skip — the running one will
  // cache it.
  if (PREWARM_INFLIGHT.has(nextCanonicalId)) {
    log('PREWARM_SKIP_INFLIGHT', `S${parsed.season}E${nextEpisode} already prewarming`)
    return
  }
  // Already cached? skip silently.
  if (await cache.existsInCache(nextCanonicalId, targetLang, cacheTag)) {
    log('PREWARM_HIT', `next episode S${parsed.season}E${nextEpisode} already cached`)
    return
  }
  PREWARM_INFLIGHT.add(nextCanonicalId)
  log('PREWARM_START', `S${parsed.season}E${nextEpisode}`)
  try {
    // Probe Torrentio for the next episode's release filename. Same
    // 1h-TTL cache as the main path; usually a cache hit because the
    // previous episode just primed it.
    const nextParsed = { ...parsed, episode: nextEpisode }
    let nextHint = null
    if (userConfig.releaseNameMatch !== false) {
      // Same parallel-source preference as main handler — prefer RD
      // library when user already has the next episode cached.
      const rdMatcher = require('./debrid/torrent-matcher')
      // Same RD-first short-circuit as the main handler — don't block on
      // the slow external probe when RD library already has the episode.
      // Background prewarm, so we CAN block on origin for anime title norms
      // (same series → same nameHints as the current episode).
      const extraTitleNorms = await rdMatchTitleNorms(parsed)
      const rdFound = (userConfig.realDebrid?.enabled && userConfig.realDebrid?.token)
        ? await rdMatcher.findTorrentForImdb(userConfig.realDebrid.token, {
            imdbId: parsed.imdbId, season: parsed.season,
            episode: nextEpisode, kind: 'series', extraTitleNorms,
          }).catch(() => null)
        : null
      const extHint = rdFound?.torrent
        ? null  // RD hit → skip external probe entirely
        : await probeReleaseHint(nextParsed, userConfig, log).catch(() => null)
      if (rdFound?.torrent) {
        let bestFilename = rdFound.torrent.filename
        if (rdFound.matchedFileIdx != null && Array.isArray(rdFound.torrent.files)) {
          const f = rdFound.torrent.files[rdFound.matchedFileIdx]
          if (f?.path) bestFilename = f.path.replace(/^\/+/, '')
        }
        nextHint = { filename: bestFilename, releaseName: bestFilename, infoHash: rdFound.torrent.hash || null }

        // D (opt-in): prewarm the NEXT episode's EMBED too (not just catalog).
        // Heavy — streams ~1GB from RD — so OFF by default (autoPrewarmEmbed)
        // and gated: only when NO other extraction is in flight, to avoid
        // concurrent-extraction OOM on small/free hosts. We're inside
        // `rdFound?.torrent`, so the episode is already in the user's RD.
        // Fire-and-forget — never blocks the catalog prewarm below.
        if (userConfig.autoPrewarmEmbed === true && EMBED_INFLIGHT.size === 0) {
          log('PREWARM_EMBED_START', `S${parsed.season}E${nextEpisode} (rd-hit, inflight=0)`)
          setImmediate(() => {
            try {
              startOrJoinEmbed({
                parsed: nextParsed, userConfig, targetLang, sourceLang, cacheTag, log,
                getTranslation, errLog: require('./error-log'),
              })
            } catch (e) { log('PREWARM_EMBED_ERR', e.message) }
          })
        }
      } else if (extHint) {
        nextHint = extHint
      }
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
        // ASS/SSA passthrough — same anime sub case as main path.
        // Strip <b>/<i>/<font> tags before caching (same fix as main path).
        const cleanedBlocks = parseSrt(convertAssToSrt(tgtSrt.srtText)).map(b => ({
          ...b, text: stripDisplayTags(b.text),
        }))
        const outSrt = repairTurkishMojibake(rebuildSrt(cleanedBlocks))
        // Native TR sub, no translation → label will be "Türkçe (TR · <source>)"
        // when the user opens the prewarmed episode.
        await cache.writeToCache(nextCanonicalId, targetLang, outSrt, cacheTag,
          { kind: 'TR', source: tgtSrt.source })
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
    // ASS passthrough + strip display tags BEFORE translation (same as main path).
    const blocks = parseSrt(convertAssToSrt(enSrt.srtText)).map(b => ({
      ...b, text: stripDisplayTags(b.text),
    }))
    if (blocks.length === 0) return
    const translatedRaw = await getTranslation().translateBlocks(blocks)
    const translatedClean = translatedRaw.map(b => ({
      ...b, text: stripDisplayTags(b.text),
    }))
    if (translatedRaw._partialFailure) translatedClean._partialFailure = translatedRaw._partialFailure
    const translated = userConfig.dualLanguageMode
      ? translatedClean.map((b, i) => {
          const original = blocks[i]?.text
          if (!original || original === b.text) return b
          return { ...b, text: `${b.text}\n<font size="70%" color="#888888">${original}</font>` }
        })
      : translatedClean
    // Don't cache partial-failure prewarms — same rule as the main
    // handler. A bad pre-cache would serve broken EN+TR mix when the
    // user clicks next episode.
    if (translated._partialFailure) {
      log('PREWARM_PARTIAL_SKIP',
        `S${parsed.season}E${nextEpisode}: ${translated._partialFailure.failedLines} lines failed, NOT pre-caching`)
      return
    }
    const outSrt = repairTurkishMojibake(rebuildSrt(translated))
    // AI translation of EN sub → "Türkçe (AI · <source>)" on next-ep open.
    await cache.writeToCache(nextCanonicalId, targetLang, outSrt, cacheTag,
      { kind: 'AI', source: enSrt.source })
    log('PREWARM_DONE', `S${parsed.season}E${nextEpisode} cached, ${blocks.length} blocks`)
  } catch (err) {
    log('PREWARM_FAIL', `S${parsed.season}E${nextEpisode}: ${err.message}`)
  } finally {
    PREWARM_INFLIGHT.delete(nextCanonicalId)
  }
}

module.exports = {
  buildAddonForConfig,
  parseStremioId,
  mapKitsuToImdb,
  mapMalToImdb,
  _internal: { KITSU_CACHE, prewarmNextEpisode, tryExtractFromCandidate, translateAndCacheEmbedSrt, maybeDispatchWorker, looksLikeSameEpisode, buildSubtitleEntry },
  // Diagnostic helpers exposed so /:cfg/diag/probe can surface the
  // same Cinemeta/TMDB/hash decisions the addon uses internally. None
  // of these have side effects beyond their own caches.
  _diag: {
    detectContentOrigin,
    getSourceLangHint,
  },
}
