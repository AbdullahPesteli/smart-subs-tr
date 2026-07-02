'use strict'

// Anime-specific metadata enrichment — fills the gap where Cinemeta
// returns empty for niche/older anime (Texhnolyze tt0287842, Kaiba
// tt1175671, Gankutsuou tt0436572 all hit this class). Even when an
// IMDB id is technically valid, Stremio's Cinemeta proxy often has
// stub-or-no records for cult anime that never crossed mainstream Western
// distribution.
//
// Two-source strategy:
//   1. Jikan REST (https://api.jikan.moe/v4) — unofficial MyAnimeList
//      proxy. Free, no key, rate-limited at 3 req/sec / 60 req/min.
//      Supports IMDB → MAL cross-ref via /external endpoint.
//   2. AniList GraphQL (https://graphql.anilist.co) — official, free, no
//      key for public queries. Better metadata coverage for recent anime
//      and Asian indie/cult.
//
// What we extract:
//   - Native + romanized + English titles (passed as filename hints to
//     subtitle providers — Jimaku/Kitsunekko index by Japanese title)
//   - Year, episode count, MAL/AniList/TVDB cross-ref IDs
//   - Sub-or-dub identification (some providers only index one)
//
// Caching: per-imdb 7-day TTL (anime metadata is essentially immutable).
// LRU bounded at 2000 entries (in addition to addon.js CONTENT_META_CACHE
// which holds the cinemeta layer).

const { safeFetch } = require('./safe-fetch')

const JIKAN_BASE = 'https://api.jikan.moe/v4'
const ANILIST_GRAPHQL = 'https://graphql.anilist.co'

const ANIME_META_CACHE = new Map()  // imdbId → result
const ANIME_META_TTL_MS = 7 * 24 * 60 * 60 * 1000
const ANIME_META_MAX = 2000

// In-flight de-dupe so concurrent requests for the same imdb don't
// hammer Jikan (which has aggressive rate-limit).
const INFLIGHT = new Map()  // imdbId → Promise

// NOTE: Jikan does NOT support IMDB → MAL direct lookup. We initially
// tried `?external_links=ttXXXXX` thinking it would filter by external
// IMDB id; in practice Jikan silently IGNORES unknown query params and
// returns the default-sorted first anime (MAL ID 1 = Cowboy Bebop).
// This caused a false-positive bug where Texhnolyze enrichment polluted
// nameHints with Cowboy Bebop data.
//
// Removed the broken IMDB lookup. Anime-meta enrichment now only runs
// when we have a name from Cinemeta — name-based search is the only
// reliable path. Cinemeta-empty cases (Texhnolyze tt0287842 class) get
// no enrichment but also no false positive.
//
// A future improvement would be to integrate the anime-offline-database
// static cross-ref JSON (https://github.com/manami-project/anime-offline-
// database) which DOES have proper IMDB→MAL/AniList mappings. ~5 MB
// file, downloadable once at boot. Out of scope for this pass.

// Jikan free-text search by title. Used when we have a name (from
// Cinemeta or scraping) but no MAL id mapping. Returns the top-ranked
// match by member count (proxy for "most likely the show user meant").
async function jikanByName(name, year) {
  if (!name) return null
  const params = new URLSearchParams({
    q: String(name).slice(0, 200),
    limit: '3',
    order_by: 'members',
    sort: 'desc',
  })
  if (year) params.set('start_date', `${year}-01-01`)
  const url = `${JIKAN_BASE}/anime?${params}`
  try {
    const res = await safeFetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'SmartSubsTR/1.2.0 (anime-meta)' },
    }, { provider: 'jikan', timeoutMs: 5000, allowAnyPublicHost: true })
    if (!res.ok) return null
    const j = await res.json()
    const hit = (j.data || [])[0]
    if (!hit) return null
    return jikanNormalize(hit)
  } catch (_) { return null }
}

// Normalize Jikan anime object → our internal shape. Jikan returns
// nested titles (default + alternate) and we want them flat.
function jikanNormalize(a) {
  const titles = a.titles || []
  const defaultTitle = (titles.find(t => t.type === 'Default') || titles[0])?.title || a.title
  const englishTitle = (titles.find(t => t.type === 'English'))?.title || a.title_english
  const romanjiTitle = (titles.find(t => t.type === 'Japanese'))?.title || a.title_japanese
  const synonyms = titles.filter(t => t.type === 'Synonym').map(t => t.title).filter(Boolean)
  return {
    source: 'jikan',
    malId: a.mal_id,
    title: defaultTitle,
    englishTitle: englishTitle || null,
    romanjiTitle: romanjiTitle || null,
    japaneseTitle: a.title_japanese || null,
    synonyms: synonyms.slice(0, 5),
    year: a.year || (a.aired?.from ? new Date(a.aired.from).getFullYear() : null),
    episodes: a.episodes || null,
    type: a.type,
    status: a.status,
    score: a.score,
    members: a.members,
  }
}

// AniList GraphQL fallback. Used when Jikan misses or for fresher data.
// AniList tends to have better coverage for indie/cult anime that
// haven't crossed MAL's submission gates.
async function anilistByName(name, year) {
  if (!name) return null
  const query = `
    query ($search: String, $year: Int) {
      Media(search: $search, type: ANIME, startDate_like: { ifNotNull: $year ? "${year}%" : null }) {
        id
        idMal
        title { romaji english native }
        synonyms
        episodes
        format
        status
        startDate { year }
        externalLinks { url site }
      }
    }`.trim()
  try {
    const res = await safeFetch(ANILIST_GRAPHQL, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'SmartSubsTR/1.2.0 (anime-meta)',
      },
      body: JSON.stringify({
        query: `query ($search: String) {
          Media(search: $search, type: ANIME) {
            id
            idMal
            title { romaji english native }
            synonyms
            episodes
            format
            status
            startDate { year }
          }
        }`,
        variables: { search: String(name).slice(0, 200) },
      }),
    }, { provider: 'anilist', timeoutMs: 6000, allowAnyPublicHost: true })
    if (!res.ok) return null
    const j = await res.json()
    const m = j?.data?.Media
    if (!m) return null
    return {
      source: 'anilist',
      anilistId: m.id,
      malId: m.idMal,
      title: m.title?.romaji || m.title?.english || m.title?.native,
      englishTitle: m.title?.english || null,
      romanjiTitle: m.title?.romaji || null,
      japaneseTitle: m.title?.native || null,
      synonyms: (m.synonyms || []).slice(0, 5),
      year: m.startDate?.year || null,
      episodes: m.episodes,
      type: m.format,
      status: m.status,
    }
  } catch (_) { return null }
}

// Main entry: resolve anime metadata for an IMDB id (or name as fallback).
// Strategy (post-bug-fix — IMDB direct lookup removed, see note above):
//   1. Cache lookup — 7-day TTL
//   2. REQUIRES a name from caller (typically passed after Cinemeta gave
//      us a partial-but-anime hit — name+country=Japan but missing
//      alternate titles). Without a name, returns null immediately —
//      no fabricated false-positive results.
//   3. Jikan name search — most coverage for mainstream anime
//   4. AniList name search — wider coverage for indie/cult
// Returns null when no name OR no match → caller falls back to non-anime path.
async function resolveAnimeMeta(imdbId, opts = {}) {
  if (!imdbId) return null
  // Cannot search without a name — bail out cleanly to avoid the
  // Cowboy-Bebop-from-Jikan false-positive class.
  if (!opts.name) return null
  const cacheKey = `${imdbId}::${opts.name}`
  const cached = ANIME_META_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.ts < ANIME_META_TTL_MS) {
    return cached.value
  }
  // In-flight de-dupe
  if (INFLIGHT.has(cacheKey)) return INFLIGHT.get(cacheKey)

  const promise = (async () => {
    // Step 1: Jikan name search
    let result = await jikanByName(opts.name, opts.year)
    // Step 2: AniList name search as second-source backup
    if (!result) {
      result = await anilistByName(opts.name, opts.year)
    }
    return result
  })()
  INFLIGHT.set(cacheKey, promise)

  try {
    const value = await promise
    if (ANIME_META_CACHE.size >= ANIME_META_MAX) {
      ANIME_META_CACHE.delete(ANIME_META_CACHE.keys().next().value)
    }
    ANIME_META_CACHE.set(cacheKey, { ts: Date.now(), value })
    return value
  } finally {
    INFLIGHT.delete(cacheKey)
  }
}

// Build a list of name-hint candidates from anime metadata, ordered by
// likely subtitle-catalog coverage. Used to enrich the `filenameHint`
// or `releaseName` arg of subtitle providers — gives Kitsunekko /
// Jimaku / Animetosho a Japanese / romanji title to search by, which
// they index much better than English.
function buildNameHints(animeMeta) {
  if (!animeMeta) return []
  const hints = []
  if (animeMeta.englishTitle) hints.push(animeMeta.englishTitle)
  if (animeMeta.romanjiTitle && animeMeta.romanjiTitle !== animeMeta.englishTitle) {
    hints.push(animeMeta.romanjiTitle)
  }
  if (animeMeta.japaneseTitle) hints.push(animeMeta.japaneseTitle)
  if (animeMeta.title && !hints.includes(animeMeta.title)) hints.push(animeMeta.title)
  for (const s of (animeMeta.synonyms || [])) {
    if (s && !hints.includes(s)) hints.push(s)
  }
  return hints.slice(0, 5)
}

// Fetch the main-cast character names for an anime by its AniList id (#71).
// Used to PRESEED the cross-episode glossary so the very first episode of a
// show already knows "Frieren", "Fern", "Stark" and never transliterates them.
// Names come back as `name.full` (e.g. "Kazuto Kirigaya") — exactly the form we
// want to lock verbatim. Best-effort: returns [] on any miss/error. Cached
// in-process so repeat episodes of the same show never re-hit AniList (matters
// when Upstash isn't configured and the glossary store doesn't persist).
const ANILIST_CHAR_CACHE = new Map()   // anilistId → { title, names, ts }
const ANILIST_CHAR_TTL_MS = 24 * 60 * 60 * 1000

// Loose title equivalence — strips season/part markers and non-alphanumerics so
// "Spy x Family" matches "SPY x FAMILY Season 3". Returns true when either side
// is empty (can't compare → don't block the preseed).
function looseTitleMatch(a, b) {
  const norm = s => String(s || '').toLowerCase()
    .replace(/\b(season|part|cour)\s*\d+\b/g, '')
    .replace(/\b\d+(st|nd|rd|th)\s*season\b/g, '')
    .replace(/\bs\d+\b/g, '')
    .replace(/[^a-z0-9]+/g, '')
  const x = norm(a), y = norm(b)
  if (!x || !y) return true
  return x === y || x.includes(y) || y.includes(x)
}

async function fetchAnilistCharacters(anilistId, { limit = 25, timeoutMs = 6000, expectTitle = null } = {}) {
  const key = Number(anilistId)
  if (!key) return []
  let entry = ANILIST_CHAR_CACHE.get(key)
  if (!entry || Date.now() - entry.ts >= ANILIST_CHAR_TTL_MS) {
    const query = `query ($id: Int) {
      Media(id: $id, type: ANIME) {
        title { romaji english }
        characters(sort: [ROLE, RELEVANCE], perPage: ${Math.max(1, Math.min(50, limit))}) {
          nodes { name { full } }
        }
      }
    }`
    try {
      const res = await safeFetch(ANILIST_GRAPHQL, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'SmartSubsTR/1.2.0 (anime-meta)',
        },
        body: JSON.stringify({ query, variables: { id: key } }),
      }, { provider: 'anilist', timeoutMs, allowAnyPublicHost: true })
      if (!res.ok) return []
      const j = await res.json()
      const m = j?.data?.Media
      const title = m?.title?.english || m?.title?.romaji || null
      const names = (m?.characters?.nodes || [])
        .map(n => String(n?.name?.full || '').trim())
        .filter(s => s.length >= 2 && s.length <= 40)
      entry = { title, names, ts: Date.now() }
      // Audit 2026-07-02 (finding F1): had a TTL but no size cap — bound it
      // too, matching the pattern used for the other in-process caches.
      if (ANILIST_CHAR_CACHE.size >= 5000 && !ANILIST_CHAR_CACHE.has(key)) {
        ANILIST_CHAR_CACHE.delete(ANILIST_CHAR_CACHE.keys().next().value)
      }
      ANILIST_CHAR_CACHE.set(key, entry)
    } catch (_) { return [] }
  }
  // Safety: if the caller knows the expected show title and it doesn't match the
  // AniList entry, the imdb→anilist mapping is likely wrong — refuse to seed
  // (a wrong preseed would poison the 90-day glossary with another show's cast).
  if (expectTitle && entry.title && !looseTitleMatch(expectTitle, entry.title)) return []
  return entry.names
}

module.exports = {
  resolveAnimeMeta,
  buildNameHints,
  // jikanFromImdb removed in v1.2.x — Jikan doesn't support IMDB → MAL
  // direct lookup, the previous implementation returned false-positives.
  jikanByName,
  anilistByName,
  fetchAnilistCharacters,
}
