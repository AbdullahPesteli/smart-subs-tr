'use strict'

// Gestdown.info — Addic7ed proxy with a clean public JSON API.
//
// Addic7ed is the canonical TV-subtitle scene (often hours after a
// release airs). Turkish translators upload here regularly. Gestdown
// wraps Addic7ed's broken/restrictive direct interface with a stable
// JSON API. No auth, no rate-limit drama.
//
// API: https://api.gestdown.info
//   GET /shows/search/{name}                        → list of shows
//   GET /subtitles/get/{showId}/{season}/{episode}/{lang3}
//                                                    → matching subs
//   GET /subtitles/download/{subtitleId}             → direct .srt
//
// Workflow for our addon (which has imdb id, not show name):
//   1. Cinemeta → resolve imdb id → series title
//   2. Gestdown /shows/search/{title} → pick best match (id)
//   3. Gestdown /subtitles/get/{id}/{season}/{episode}/{lang3}
//   4. Pick first non-SDH (or first if hideSDH off)
//   5. Download .srt, return
//
// TV-only — movies are skipped (Gestdown doesn't index them).

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')
const { decodeSubtitleBuffer: decodeBufferToUtf8 } = require('./decode')

const BASE = 'https://api.gestdown.info'
const CINEMETA_BASE = 'https://v3-cinemeta.strem.io'

// Gestdown uses ISO 639-2/B 3-letter codes
const ISO3 = {
  en: 'eng', tr: 'tur', es: 'spa', fr: 'fre', de: 'ger', it: 'ita',
  pt: 'por', ru: 'rus', ja: 'jpn', ko: 'kor', zh: 'chi', ar: 'ara',
  nl: 'dut', pl: 'pol', sv: 'swe', no: 'nor', da: 'dan', fi: 'fin',
  el: 'gre', he: 'heb', hi: 'hin', vi: 'vie', th: 'tha', id: 'ind',
  ro: 'rum', hu: 'hun', cs: 'cze', uk: 'ukr', bg: 'bul', hr: 'hrv',
}

// In-memory cache for show name lookups — Cinemeta is fast but no point
// hitting it twice for the same imdb id within a session.
const SHOW_NAME_CACHE = new Map()  // imdbId → { name, ts }
const SHOW_TTL_MS = 24 * 60 * 60 * 1000

async function getShowNameFromImdb(imdbId, timeoutMs) {
  const cached = SHOW_NAME_CACHE.get(imdbId)
  if (cached && Date.now() - cached.ts < SHOW_TTL_MS) return cached.name
  try {
    const res = await safeFetch(
      `${CINEMETA_BASE}/meta/series/${encodeURIComponent(imdbId)}.json`,
      { headers: { 'Accept': 'application/json' } },
      { provider: 'cinemeta', timeoutMs: timeoutMs || 8000, allowAnyPublicHost: true },
    )
    if (!res.ok) return null
    const json = await res.json()
    const name = json.meta?.name
    if (name) SHOW_NAME_CACHE.set(imdbId, { name, ts: Date.now() })
    return name || null
  } catch (_) {
    return null
  }
}

// Cache for Gestdown show id lookups — same show name keeps mapping to
// same showId for the API's lifetime, so cache hard.
const SHOW_ID_CACHE = new Map()  // normalized name → { id, ts }

function normalize(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

async function findGestdownShowId(showName, timeoutMs) {
  const key = normalize(showName)
  const cached = SHOW_ID_CACHE.get(key)
  if (cached && Date.now() - cached.ts < SHOW_TTL_MS) return cached.id
  try {
    const res = await safeFetch(
      `${BASE}/shows/search/${encodeURIComponent(showName)}`,
      { headers: { 'Accept': 'application/json' } },
      { provider: 'gestdown', timeoutMs: timeoutMs || 10_000 },
    )
    if (!res.ok) return null
    const json = await res.json()
    const shows = Array.isArray(json?.shows) ? json.shows : []
    if (shows.length === 0) return null
    // Prefer exact normalized match, else first result
    const exact = shows.find(s => normalize(s.name) === key)
    const pick = exact || shows[0]
    if (pick?.id) SHOW_ID_CACHE.set(key, { id: pick.id, ts: Date.now() })
    return pick?.id || null
  } catch (_) {
    return null
  }
}

// Resolve imdb → show → ranked, SDH-filtered, release-reranked list of
// matching subtitles for this exact episode. Shared by single + multi fetch.
// Returns { matches, showId, showName, langBase, timeoutMs } or null.
async function getGestdownMatches({ state, type, imdbId, season, episode, sourceLang, hideSDH, filenameHint }) {
  // Gestdown is TV-only. Skip movies and anything missing season/episode.
  if (type !== 'series' || season == null || episode == null) return null
  const lang3 = ISO3[(sourceLang || 'en').toLowerCase()] || sourceLang || 'eng'
  const timeoutMs = state?.providerTimeoutMs || 12_000

  // 1. Resolve imdb → show name via Cinemeta
  const showName = await getShowNameFromImdb(imdbId, timeoutMs)
  if (!showName) return null

  // 2. Resolve show name → Gestdown id
  const showId = await findGestdownShowId(showName, timeoutMs)
  if (!showId) return null

  // 3. Fetch matching subtitles
  const subsRes = await safeFetch(
    `${BASE}/subtitles/get/${encodeURIComponent(showId)}/${encodeURIComponent(season)}/${encodeURIComponent(episode)}/${encodeURIComponent(lang3)}`,
    { headers: { 'Accept': 'application/json' } },
    { provider: 'gestdown', timeoutMs },
  )
  if (!subsRes.ok) {
    if (subsRes.status === 404) return null
    throw new Error(`Gestdown subs ${subsRes.status}`)
  }
  const subsJson = await subsRes.json()
  let matches = Array.isArray(subsJson?.matchingSubtitles) ? subsJson.matchingSubtitles : []
  if (matches.length === 0) return null

  // 4. Filter SDH/hearing-impaired if user requested
  if (hideSDH !== false) {
    const nonSdh = matches.filter(m => !m.hearingImpaired)
    if (nonSdh.length > 0) matches = nonSdh
  }

  // 5. Re-rank by release name if filename hint provided
  if (filenameHint) {
    const wantedTag = extractReleaseTag(filenameHint)
    if (wantedTag) {
      const matched = matches.find(m => {
        const ver = String(m.version || '').toLowerCase()
        return ver.includes(wantedTag)
      })
      if (matched) {
        matches = [matched, ...matches.filter(m => m !== matched)]
      }
    }
  }

  // 6. Prefer completed + corrected + high download count
  matches.sort((a, b) => {
    const aScore = (a.completed ? 100 : 0) + (a.corrected ? 50 : 0) + (a.downloadCount || 0) * 0.1
    const bScore = (b.completed ? 100 : 0) + (b.corrected ? 50 : 0) + (b.downloadCount || 0) * 0.1
    return bScore - aScore
  })
  return { matches, showId, showName, langBase: (sourceLang || 'en').toLowerCase(), timeoutMs }
}

// Download one Gestdown match's .srt. ctx carries showId/showName/timeoutMs.
async function downloadGestdownEntry(pick, ctx) {
  const dlPath = pick?.downloadUri
  if (!dlPath) return null
  const dlUrl = dlPath.startsWith('http') ? dlPath : `${BASE}${dlPath}`
  const fileRes = await safeFetch(
    dlUrl,
    { headers: { 'User-Agent': 'SmartSubsTR/1.2.0' } },
    { provider: 'gestdown', timeoutMs: ctx.timeoutMs, allowAnyPublicHost: true },
  )
  if (!fileRes.ok) throw new Error(`Gestdown download ${fileRes.status}`)
  const buf = await fileRes.buffer()
  return {
    srtText: decodeBufferToUtf8(buf),
    language: ctx.langBase,
    source: 'gestdown',
    meta: {
      showId: ctx.showId,
      showName: ctx.showName,
      subtitleId: pick.subtitleId,
      version: pick.version,
      downloadCount: pick.downloadCount,
      addic7edSource: pick.source,
    },
  }
}

async function fetchSubtitle(args) {
  const r = await getGestdownMatches(args)
  if (!r || r.matches.length === 0) return null
  return downloadGestdownEntry(r.matches[0], r)
}

// Fetch up to N DISTINCT-by-version Gestdown (Addic7ed) variants. Addic7ed
// versions each track a specific release group, so distinct versions give
// the alternatives pool genuinely different sync timings to choose from.
async function fetchMultipleSubtitles(args) {
  const limit = Math.max(1, Math.min(10, args.limit || 3))
  const r = await getGestdownMatches(args)
  if (!r || r.matches.length === 0) return []
  const seen = new Set()
  const picks = []
  for (const m of r.matches) {
    const key = String(m.version || m.subtitleId || '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    picks.push(m)
    if (picks.length >= limit) break
  }
  const results = await Promise.allSettled(picks.map(m => downloadGestdownEntry(m, r)))
  return results
    .filter(x => x.status === 'fulfilled' && x.value)
    .map(x => x.value)
}

function extractReleaseTag(filename) {
  if (!filename) return null
  const m = String(filename).match(/-([A-Za-z0-9]{2,12})\.(mkv|mp4|avi|m4v|webm)$/i)
  if (m) return m[1].toLowerCase()
  const anime = String(filename).match(/^\[([A-Za-z0-9]+)\]/)
  if (anime) return anime[1].toLowerCase()
  return null
}

async function testKey() {
  // No auth — test API connectivity + verify response shape with a popular
  // show. Game of Thrones has rich Turkish coverage on Addic7ed.
  try {
    const res = await fetch(`${BASE}/shows/search/breaking%20bad`, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'SmartSubsTR/1.2.0' },
    })
    if (!res.ok) {
      return { ok: false, message: `Gestdown HTTP ${res.status}` }
    }
    const json = await res.json()
    const shows = Array.isArray(json?.shows) ? json.shows : []
    if (shows.length === 0) {
      return { ok: false, message: 'Gestdown JSON döndü ama beklenen "shows" alanı yok — API schema değişmiş olabilir' }
    }
    return {
      ok: true,
      message: `OK. Breaking Bad araması ${shows.length} show döndürdü. Gestdown API canlı (Addic7ed katalogu).`,
    }
  } catch (err) {
    return { ok: false, message: `Bağlantı hatası: ${err.message}` }
  }
}

module.exports = { fetchSubtitle, fetchMultipleSubtitles, testKey, id: 'gestdown', name: 'Gestdown (Addic7ed)' }
