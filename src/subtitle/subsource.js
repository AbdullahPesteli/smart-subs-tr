'use strict'

// SubSource — https://subsource.net
//
// The successor to Subscene (closed May 2024). Subscene's massive
// archive migrated here. Free API launched September 2025.
//
// API: https://api.subsource.net/api/v1/
// Auth: X-API-Key header. Get one from your profile page on subsource.net
// Rate limit: 60 req/min, 1800/hr, 7200/day (very generous)
// Response: clean JSON, no Cloudflare on /api/v1/* (only on legacy paths)
//
// Workflow:
//   1. POST /movie/search  → find movie/show by IMDb id or title
//   2. GET /movie/{id}/subtitles?language=english → list subtitles
//   3. GET /subtitle/{subId}/download → ZIP containing the .srt
//
// We integrate as a regular Submarine provider — user toggles it on,
// pastes their X-API-Key, dispatcher fans out the call alongside the
// other subtitle sources.

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')
const { decodeSubtitleBuffer: decodeBufferToUtf8 } = require('./decode')

const BASE = 'https://api.subsource.net/api/v1'

// SubSource expects full English language names, not ISO codes.
const LANG_FULL = {
  en: 'english', tr: 'turkish', es: 'spanish', fr: 'french',
  de: 'german', it: 'italian', pt: 'portuguese', ru: 'russian',
  ja: 'japanese', ko: 'korean', zh: 'chinese', ar: 'arabic',
  nl: 'dutch', pl: 'polish', sv: 'swedish', no: 'norwegian',
  da: 'danish', fi: 'finnish', el: 'greek', he: 'hebrew',
  th: 'thai', vi: 'vietnamese', id: 'indonesian', ro: 'romanian',
  hu: 'hungarian', cs: 'czech', uk: 'ukrainian', bg: 'bulgarian',
  hr: 'croatian', sk: 'slovak', sl: 'slovenian', sr: 'serbian',
  fa: 'persian',
}

function stripTtPrefix(id) { return String(id).replace(/^tt/i, '') }

async function fetchSubtitle({ state, type, imdbId, season, episode, sourceLang, filenameHint }) {
  const apiKey = state?.apiKey
  if (!apiKey) return null
  const timeoutMs = state?.providerTimeoutMs || 12_000
  const language = LANG_FULL[(sourceLang || 'en').toLowerCase()] || 'english'

  // Step 1: search for movie/show by IMDb id
  const searchParams = new URLSearchParams({
    query: imdbId,
    type: type === 'series' ? 'tv' : 'movie',
  })
  const searchRes = await safeFetch(`${BASE}/movie/search?${searchParams}`, {
    headers: {
      'X-API-Key': apiKey,
      'Accept': 'application/json',
      'User-Agent': 'SmartSubsTR/1.1.0',
    },
  }, { provider: 'subsource', timeoutMs })

  if (searchRes.status === 401 || searchRes.status === 403) {
    throw new Error(`SubSource ${searchRes.status}: invalid API key`)
  }
  if (!searchRes.ok) {
    const body = await searchRes.text()
    throw new Error(`SubSource search ${searchRes.status}: ${body.slice(0, 200)}`)
  }

  const searchJson = await searchRes.json()
  const movies = Array.isArray(searchJson?.data) ? searchJson.data
               : Array.isArray(searchJson?.results) ? searchJson.results
               : Array.isArray(searchJson) ? searchJson : []
  if (movies.length === 0) return null
  const movie = movies[0]
  const movieId = movie.id || movie.movieId || movie._id
  if (!movieId) return null

  // Step 2: list subtitles for movie (with season/episode for series)
  const subParams = new URLSearchParams({ language })
  if (type === 'series' && season != null && episode != null) {
    subParams.set('season', String(season))
    subParams.set('episode', String(episode))
  }
  const subsRes = await safeFetch(`${BASE}/movie/${encodeURIComponent(movieId)}/subtitles?${subParams}`, {
    headers: {
      'X-API-Key': apiKey,
      'Accept': 'application/json',
      'User-Agent': 'SmartSubsTR/1.1.0',
    },
  }, { provider: 'subsource', timeoutMs })

  if (!subsRes.ok) {
    throw new Error(`SubSource list ${subsRes.status}`)
  }
  const subsJson = await subsRes.json()
  const subs = Array.isArray(subsJson?.data) ? subsJson.data
             : Array.isArray(subsJson?.subtitles) ? subsJson.subtitles
             : Array.isArray(subsJson) ? subsJson : []
  if (subs.length === 0) return null

  // Re-rank by release tag if filename hint provided
  let pick = subs[0]
  if (filenameHint) {
    const tag = extractReleaseTag(filenameHint)
    if (tag) {
      const matched = subs.find(s => {
        const rel = String(s.releaseName || s.release || s.name || '').toLowerCase()
        return rel.includes(tag)
      })
      if (matched) pick = matched
    }
  }
  const subId = pick.id || pick.subtitleId || pick._id
  if (!subId) return null

  // Step 3: download ZIP and extract .srt
  const dlRes = await safeFetch(`${BASE}/subtitle/${encodeURIComponent(subId)}/download`, {
    headers: {
      'X-API-Key': apiKey,
      'User-Agent': 'SmartSubsTR/1.1.0',
    },
  }, { provider: 'subsource', timeoutMs })
  if (!dlRes.ok) {
    throw new Error(`SubSource download ${dlRes.status}`)
  }
  const buf = await dlRes.buffer()
  const srtBuf = extractSrtFromZipBuffer(buf) || buf

  return {
    srtText: decodeBufferToUtf8(srtBuf),
    language: sourceLang || 'en',
    source: 'subsource',
    meta: {
      movieId, subId,
      release: pick.releaseName || pick.release,
      downloads: pick.downloads || pick.download_count,
    },
  }
}

// Standard PKZip parser — finds first .srt entry. Shared logic with podnapisi.
function extractSrtFromZipBuffer(buf) {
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
    if (!/\.srt$/i.test(name)) continue
    const lfh = localOffset
    if (buf.readUInt32LE(lfh) !== 0x04034B50) continue
    const lfhNameLen = buf.readUInt16LE(lfh + 26)
    const lfhExtraLen = buf.readUInt16LE(lfh + 28)
    const dataStart = lfh + 30 + lfhNameLen + lfhExtraLen
    const compressed = buf.slice(dataStart, dataStart + compSize)
    if (compMethod === 0) return compressed
    if (compMethod === 8) {
      try { return require('zlib').inflateRawSync(compressed) }
      catch { return null }
    }
    return null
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
  if (!apiKey) return { ok: false, message: 'API key gerekli — subsource.net profilinden al' }
  const cleanKey = String(apiKey).trim()
  try {
    const res = await fetch(`${BASE}/movie/search?query=tt1375666&type=movie`, {
      headers: { 'X-API-Key': cleanKey, 'Accept': 'application/json' },
    })
    if (res.status === 401) {
      return { ok: false, message: 'SubSource 401: Key geçersiz. subsource.net → profil → API Key' }
    }
    if (res.status === 403) {
      return { ok: false, message: 'SubSource 403: Key reddedildi (suspended olabilir)' }
    }
    if (res.status === 429) {
      return { ok: false, message: 'SubSource 429: Rate limit (60/min). Bekle veya başka key kullan.' }
    }
    if (!res.ok) {
      const body = await res.text()
      return { ok: false, message: `SubSource HTTP ${res.status}: ${body.slice(0, 120)}` }
    }
    const json = await res.json()
    const count = Array.isArray(json?.data) ? json.data.length
                : Array.isArray(json) ? json.length : 0
    return { ok: true, message: `OK. ${count} sonuç (Inception search). SubSource API canlı.` }
  } catch (err) {
    return { ok: false, message: `Bağlantı hatası: ${err.message}` }
  }
}

module.exports = { fetchSubtitle, testKey, id: 'subsource', name: 'SubSource' }
