'use strict'

// SubSource — https://subsource.net
//
// The successor to Subscene (closed May 2024). Subscene's archive
// migrated here. Public REST API gated behind X-API-Key.
//
// API endpoints (cross-referenced from the maintained Emby plugin
// https://github.com/nRafinia/Emby.Subtitle.SubSource which mirrors
// the production paths as of late 2025):
//
//   GET /api/v1/movies/search
//       ?searchType=imdb&imdb={ttId}&type={movie|series}[&season={s}]
//     — or —
//       ?searchType=text&q={title}[&year={y}]&type={movie|series}
//     → { success: true, data: [{ movieId, title, type, releaseYear, Season }] }
//
//   GET /api/v1/subtitles?movieId={mid}&language={fullEnglishName}&sort=rating
//     → { success: true, data: [{ subtitleId, language, releaseInfo[],
//                                  commentary, rating, downloads, ... }] }
//     NOTE: there is NO native episode filter — for series we fetch the
//     show's full subtitle list and filter client-side by matching
//     S{ss}E{ee} patterns inside releaseInfo + commentary.
//
//   GET /api/v1/subtitles/{subtitleId}/download
//     → application/zip containing one or more .srt files
//
// Auth: X-API-Key header. Free key from subsource.net/dashboard/profile.
// Rate limit ~60 req/min, generous enough for our per-episode pattern.
//
// History: the v1 implementation shipped with WRONG paths (/movie/search,
// /movie/{id}/subtitles, /subtitle/{id}/download — all singular). Live
// API returns 404 "Cannot GET /api/..." on those. v2 (this file) uses
// the verified plural paths from the Emby plugin.

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')
const { decodeSubtitleBuffer: decodeBufferToUtf8 } = require('./decode')

const BASE = 'https://api.subsource.net/api/v1'

// ISO 639-1 → full English language name SubSource accepts. Mirrors
// the Emby plugin's MapFromEmbyLanguage with the same edge-case spelling
// for Farsi (`farsi_persian`, not `persian`) and Brazilian Portuguese
// (`brazillian-portuguese` — yes that's their spelling, not a typo).
const LANG_FULL = {
  en: 'english', tr: 'turkish', es: 'spanish', fr: 'french',
  de: 'german', it: 'italian', pt: 'portuguese', ru: 'russian',
  ja: 'japanese', ko: 'korean', zh: 'chinese', ar: 'arabic',
  nl: 'dutch', pl: 'polish', sv: 'swedish', no: 'norwegian',
  da: 'danish', fi: 'finnish', el: 'greek', he: 'hebrew',
  th: 'thai', vi: 'vietnamese', id: 'indonesian', ro: 'romanian',
  hu: 'hungarian', cs: 'czech', uk: 'ukrainian', bg: 'bulgarian',
  hr: 'croatian', sk: 'slovak', sl: 'slovenian', sr: 'serbian',
  fa: 'farsi_persian', ku: 'kurdish', mk: 'macedonian', ml: 'malayalam',
  bn: 'bengali', ur: 'urdu', si: 'sinhala', my: 'burmese',
  ms: 'malay', 'pt-br': 'brazillian-portuguese',
}

function authHeaders(apiKey) {
  return {
    'X-API-Key': apiKey,
    'Accept': 'application/json',
    'User-Agent': 'SmartSubsTR/1.1.0',
  }
}

async function fetchSubtitle({ state, type, imdbId, season, episode, sourceLang, filenameHint }) {
  const apiKey = state?.apiKey
  if (!apiKey) return null
  const timeoutMs = state?.providerTimeoutMs || 12_000
  const language = LANG_FULL[(sourceLang || 'en').toLowerCase()] || 'english'
  const ssType = type === 'series' ? 'series' : 'movie'

  // Step 1: resolve imdb id → SubSource movieId via /movies/search
  const searchParams = new URLSearchParams({
    searchType: 'imdb',
    imdb: imdbId,
    type: ssType,
  })
  if (ssType === 'series' && season != null) searchParams.set('season', String(season))

  const searchRes = await safeFetch(`${BASE}/movies/search?${searchParams}`, {
    headers: authHeaders(apiKey),
  }, { provider: 'subsource', timeoutMs })

  if (searchRes.status === 401 || searchRes.status === 403) {
    throw new Error(`SubSource ${searchRes.status}: invalid API key`)
  }
  if (!searchRes.ok) {
    const body = await searchRes.text()
    throw new Error(`SubSource search ${searchRes.status}: ${body.slice(0, 200)}`)
  }

  const searchJson = await searchRes.json()
  const movies = Array.isArray(searchJson?.data) ? searchJson.data : []
  if (!searchJson?.success || movies.length === 0) return null

  // Pick first match (SubSource's imdb search is exact)
  const movie = movies[0]
  const movieId = movie.movieId
  if (movieId == null) return null

  // Step 2: list subtitles for this movieId in the requested language
  // (NO native episode filter — we filter client-side below).
  const subParams = new URLSearchParams({
    movieId: String(movieId),
    language,
    sort: 'rating',
  })
  const subsRes = await safeFetch(`${BASE}/subtitles?${subParams}`, {
    headers: authHeaders(apiKey),
  }, { provider: 'subsource', timeoutMs })

  if (!subsRes.ok) {
    throw new Error(`SubSource list ${subsRes.status}`)
  }
  const subsJson = await subsRes.json()
  let subs = Array.isArray(subsJson?.data) ? subsJson.data : []
  if (subs.length === 0) return null

  // Step 3 (series only): filter by S{ss}E{ee} patterns in releaseInfo +
  // commentary. SubSource doesn't index episodes — they're just text inside
  // the release name. We try common formats (S01E01, S1E01, S01E1, S1E1).
  if (ssType === 'series' && season != null && episode != null) {
    const s = String(season).padStart(2, '0'), sn = String(season)
    const e = String(episode).padStart(2, '0'), en = String(episode)
    const patterns = [`s${s}e${e}`, `s${sn}e${e}`, `s${s}e${en}`, `s${sn}e${en}`]
    const matches = subs.filter(sub => {
      const haystack = (
        (Array.isArray(sub.releaseInfo) ? sub.releaseInfo.join(',') : String(sub.releaseInfo || '')) +
        ' ' + String(sub.commentary || '')
      ).toLowerCase()
      return patterns.some(p => haystack.includes(p))
    })
    if (matches.length === 0) return null
    subs = matches
  }

  // Step 4: re-rank by release tag if filename hint provided
  let pick = subs[0]
  if (filenameHint) {
    const tag = extractReleaseTag(filenameHint)
    if (tag) {
      const matched = subs.find(s => {
        const rel = (Array.isArray(s.releaseInfo) ? s.releaseInfo.join(',') : '').toLowerCase()
        return rel.includes(tag)
      })
      if (matched) pick = matched
    }
  }
  const subId = pick.subtitleId
  if (subId == null) return null

  // Step 5: download ZIP + extract first .srt entry
  const dlRes = await safeFetch(`${BASE}/subtitles/${encodeURIComponent(subId)}/download`, {
    headers: { 'X-API-Key': apiKey, 'User-Agent': 'SmartSubsTR/1.1.0' },
  }, { provider: 'subsource', timeoutMs, allowAnyPublicHost: true })
  if (!dlRes.ok) {
    throw new Error(`SubSource download ${dlRes.status}`)
  }
  const buf = await dlRes.buffer()
  // ZIP may contain multiple .srt — prefer the one whose name contains
  // "utf" (UTF-8 encoded). Falls back to first .srt entry. Same heuristic
  // the Emby plugin uses.
  const srtBuf = extractSrtFromZipBuffer(buf, { preferUtf: true }) || buf

  return {
    srtText: decodeBufferToUtf8(srtBuf),
    language: sourceLang || 'en',
    source: 'subsource',
    meta: {
      movieId, subtitleId: subId,
      releaseInfo: pick.releaseInfo,
      downloads: pick.downloads,
      ratingGood: pick.rating?.good,
    },
  }
}

// Standard PKZip parser — finds first matching .srt entry. If preferUtf
// is on, scans CDH twice: first looking for any name containing "utf",
// then falling back to the first .srt encountered.
function extractSrtFromZipBuffer(buf, { preferUtf = false } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return null
  let eocdPos = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4B && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdPos = i; break
    }
  }
  if (eocdPos < 0) return null
  const cdOffset = buf.readUInt32LE(eocdPos + 16)
  const entryCount = buf.readUInt16LE(eocdPos + 10)

  // Single pass that collects all candidate .srt entries, then picks one.
  const candidates = []
  let cursor = cdOffset
  for (let i = 0; i < entryCount; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014B50) break
    const compMethod = buf.readUInt16LE(cursor + 10)
    const compSize = buf.readUInt32LE(cursor + 20)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localOffset = buf.readUInt32LE(cursor + 42)
    const name = buf.slice(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen
    if (/\.srt$/i.test(name)) {
      candidates.push({ name, compMethod, compSize, localOffset })
    }
  }
  if (candidates.length === 0) return null

  const pick = preferUtf
    ? (candidates.find(c => /utf/i.test(c.name)) || candidates[0])
    : candidates[0]

  const lfh = pick.localOffset
  if (buf.readUInt32LE(lfh) !== 0x04034B50) return null
  const lfhNameLen = buf.readUInt16LE(lfh + 26)
  const lfhExtraLen = buf.readUInt16LE(lfh + 28)
  const dataStart = lfh + 30 + lfhNameLen + lfhExtraLen
  const compressed = buf.slice(dataStart, dataStart + pick.compSize)
  if (pick.compMethod === 0) return compressed
  if (pick.compMethod === 8) {
    try { return require('zlib').inflateRawSync(compressed) }
    catch { return null }
  }
  return null
}

function extractReleaseTag(filename) {
  if (!filename) return null
  const m = String(filename).match(/-([A-Za-z0-9]{2,12})\.(mkv|mp4|avi|m4v|webm)$/i)
  if (m) return m[1].toLowerCase()
  const anime = String(filename).match(/^\[([A-Za-z0-9]+)\]/)
  if (anime) return anime[1].toLowerCase()
  return null
}

async function testKey({ apiKey }) {
  if (!apiKey) return { ok: false, message: 'API key gerekli — subsource.net/dashboard/profile' }
  const cleanKey = String(apiKey).trim()
  try {
    // Inception (tt1375666) — universal test fixture. /movies/search with
    // searchType=imdb is the cheapest validation: returns 200+success on a
    // working key, 401 on a bad key, 429 if rate-limited.
    const url = `${BASE}/movies/search?searchType=imdb&imdb=tt1375666&type=movie`
    const res = await fetch(url, { headers: authHeaders(cleanKey) })
    if (res.status === 401) {
      return { ok: false, message: 'SubSource 401: Key geçersiz. subsource.net/dashboard/profile → API Key' }
    }
    if (res.status === 403) {
      return { ok: false, message: 'SubSource 403: Key reddedildi (suspended olabilir)' }
    }
    if (res.status === 429) {
      return { ok: false, message: 'SubSource 429: Rate limit. 1 dk bekle veya başka key.' }
    }
    if (!res.ok) {
      const body = await res.text()
      return { ok: false, message: `SubSource HTTP ${res.status}: ${body.slice(0, 120)}` }
    }
    const json = await res.json()
    const count = Array.isArray(json?.data) ? json.data.length : 0
    if (!json?.success) {
      return { ok: false, message: `SubSource cevap success=false: ${JSON.stringify(json).slice(0, 100)}` }
    }
    return {
      ok: true,
      message: `OK. Inception (tt1375666) için ${count} sonuç döndü. SubSource API canlı.`,
    }
  } catch (err) {
    return { ok: false, message: `Bağlantı hatası: ${err.message}` }
  }
}

// Fetch top N distinct subtitle variants for the requested imdb id +
// language. Same matching logic as fetchSubtitle but returns up to N
// release variants instead of just the top-ranked one. De-duplicates by
// subtitleId (same upload can't appear twice). Used by the addon's
// smart-skip path for opensubtitles PRO-style multi-entry surfacing.
async function fetchMultipleSubtitles({ state, type, imdbId, season, episode, sourceLang, filenameHint, limit }) {
  const apiKey = state?.apiKey
  if (!apiKey) return []
  const maxResults = Math.max(1, Math.min(10, limit || 3))
  const timeoutMs = state?.providerTimeoutMs || 12_000
  const language = LANG_FULL[(sourceLang || 'en').toLowerCase()] || 'english'
  const ssType = type === 'series' ? 'series' : 'movie'

  // Step 1: imdb → movieId
  const searchParams = new URLSearchParams({
    searchType: 'imdb', imdb: imdbId, type: ssType,
  })
  if (ssType === 'series' && season != null) searchParams.set('season', String(season))
  const searchRes = await safeFetch(`${BASE}/movies/search?${searchParams}`, {
    headers: authHeaders(apiKey),
  }, { provider: 'subsource', timeoutMs })
  if (!searchRes.ok) return []
  const searchJson = await searchRes.json()
  const movies = Array.isArray(searchJson?.data) ? searchJson.data : []
  if (!searchJson?.success || movies.length === 0) return []
  const movie = movies[0]
  const movieId = movie.movieId
  if (movieId == null) return []

  // Step 2: list subtitles, sorted by rating
  const subParams = new URLSearchParams({
    movieId: String(movieId), language, sort: 'rating',
  })
  const subsRes = await safeFetch(`${BASE}/subtitles?${subParams}`, {
    headers: authHeaders(apiKey),
  }, { provider: 'subsource', timeoutMs })
  if (!subsRes.ok) return []
  const subsJson = await subsRes.json()
  let subs = Array.isArray(subsJson?.data) ? subsJson.data : []
  if (subs.length === 0) return []

  // Series episode filter (same logic as fetchSubtitle)
  if (ssType === 'series' && season != null && episode != null) {
    const s = String(season).padStart(2, '0'), sn = String(season)
    const e = String(episode).padStart(2, '0'), en = String(episode)
    const patterns = [`s${s}e${e}`, `s${sn}e${e}`, `s${s}e${en}`, `s${sn}e${en}`]
    const matches = subs.filter(sub => {
      const haystack = (
        (Array.isArray(sub.releaseInfo) ? sub.releaseInfo.join(',') : String(sub.releaseInfo || '')) +
        ' ' + String(sub.commentary || '')
      ).toLowerCase()
      return patterns.some(p => haystack.includes(p))
    })
    if (matches.length === 0) return []
    subs = matches
  }

  // Re-rank: release-matched first if filename hint provided, then rating-order
  if (filenameHint) {
    const tag = extractReleaseTag(filenameHint)
    if (tag) {
      const matched = []
      const unmatched = []
      for (const s of subs) {
        const rel = (Array.isArray(s.releaseInfo) ? s.releaseInfo.join(',') : '').toLowerCase()
        if (rel.includes(tag)) matched.push(s)
        else unmatched.push(s)
      }
      subs = [...matched, ...unmatched]
    }
  }

  // De-dup by subtitleId, take top N
  const seen = new Set()
  const picks = []
  for (const sub of subs) {
    const key = String(sub.subtitleId || '')
    if (!key || seen.has(key)) continue
    seen.add(key)
    picks.push(sub)
    if (picks.length >= maxResults) break
  }

  // Step 3: download each ZIP in parallel, extract .srt
  const downloads = await Promise.allSettled(picks.map(async (pick) => {
    const subId = pick.subtitleId
    const dlRes = await safeFetch(`${BASE}/subtitles/${encodeURIComponent(subId)}/download`, {
      headers: { 'X-API-Key': apiKey, 'User-Agent': 'SmartSubsTR/1.1.0' },
    }, { provider: 'subsource', timeoutMs, allowAnyPublicHost: true })
    if (!dlRes.ok) throw new Error(`download ${dlRes.status}`)
    const buf = await dlRes.buffer()
    const srtBuf = extractSrtFromZipBuffer(buf, { preferUtf: true }) || buf
    const releaseTag = Array.isArray(pick.releaseInfo) && pick.releaseInfo[0]
      ? String(pick.releaseInfo[0]).slice(0, 40).replace(/[^a-zA-Z0-9.-]/g, '-')
      : `id${subId}`
    return {
      srtText: decodeBufferToUtf8(srtBuf),
      language: sourceLang || 'en',
      // Append the release tag so multiple SubSource entries in the same
      // response have distinct labels (e.g. "subsource-YTS",
      // "subsource-BluRay"). Without this, all entries collide at
      // "Türkçe (TR · subsource)" and the picker may dedupe them.
      source: `subsource-${releaseTag}`,
      meta: {
        movieId, subtitleId: subId,
        releaseInfo: pick.releaseInfo,
        downloads: pick.downloads,
        ratingGood: pick.rating?.good,
      },
    }
  }))
  return downloads
    .filter(d => d.status === 'fulfilled' && d.value)
    .map(d => d.value)
}

module.exports = { fetchSubtitle, fetchMultipleSubtitles, testKey, id: 'subsource', name: 'SubSource' }
