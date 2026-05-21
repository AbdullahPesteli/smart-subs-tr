'use strict'

const fetch = require('node-fetch')
const { maskKey } = require('./config')

const API_BASE = 'https://api.opensubtitles.com/api/v1'
const DEFAULT_UA = process.env.OPENSUBTITLES_USER_AGENT || 'SmartSubsTR v1.0.0'

class OpenSubtitlesError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'OpenSubtitlesError'
    this.status = status
  }
}

function buildHeaders(apiKey, userAgent) {
  return {
    'Api-Key': apiKey,
    'User-Agent': userAgent || DEFAULT_UA,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
  }
}

function stripTtPrefix(id) {
  // OpenSubtitles wants numeric imdb id (e.g. 1234567), Stremio uses 'tt1234567'
  return String(id).replace(/^tt/i, '')
}

async function fetchWithRetry(url, options, { attempts = 3, baseDelayMs = 500 } = {}) {
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, options)
      if (res.status === 429) {
        const ra = parseInt(res.headers.get('retry-after') || '5', 10)
        const delay = Math.max(ra * 1000, baseDelayMs * Math.pow(2, i))
        console.warn(`[OS] 429 rate-limited. Waiting ${delay}ms`)
        await new Promise(r => setTimeout(r, delay))
        continue
      }
      return res
    } catch (err) {
      lastErr = err
      const isLast = i === attempts - 1
      if (isLast) break
      const delay = baseDelayMs * Math.pow(2, i)
      console.warn(`[OS] network attempt ${i + 1} failed: ${err.message}. Retrying in ${delay}ms`)
      await new Promise(r => setTimeout(r, delay))
    }
  }
  throw lastErr || new OpenSubtitlesError('All retry attempts exhausted', 0)
}

async function searchSubtitles(opts) {
  const {
    apiKey,
    userAgent,
    type, // 'movie' or 'series'
    imdbId,
    season,
    episode,
    languages = 'en',
    hideSDH = true,
  } = opts

  if (!apiKey) throw new OpenSubtitlesError('OpenSubtitles API key required', 401)

  const numericId = stripTtPrefix(imdbId)
  const params = new URLSearchParams({
    imdb_id: numericId,
    languages,
    order_by: 'download_count',
    order_direction: 'desc',
  })
  if (type === 'series') {
    if (season != null) params.set('season_number', String(season))
    if (episode != null) params.set('episode_number', String(episode))
  }

  const url = `${API_BASE}/subtitles?${params.toString()}`
  console.log(`[OS] search ${type} ${imdbId} S${season || '-'}E${episode || '-'} key=${maskKey(apiKey)}`)

  const res = await fetchWithRetry(url, { headers: buildHeaders(apiKey, userAgent) })
  if (!res.ok) {
    const body = await res.text()
    throw new OpenSubtitlesError(`Search failed (${res.status}): ${body.slice(0, 200)}`, res.status)
  }
  const json = await res.json()
  let data = json.data || []

  if (hideSDH) {
    data = data.filter(r => !(r.attributes && (r.attributes.hearing_impaired || r.attributes.foreign_parts_only)))
  }
  return data
}

function pickBestResult(results) {
  if (!results || results.length === 0) return null
  // Already sorted by download_count desc from API. Just take top.
  // Prefer SRT format if available.
  const withSrt = results.find(r => r.attributes?.files?.[0]?.file_name?.toLowerCase().endsWith('.srt'))
  return withSrt || results[0]
}

async function requestDownloadLink(opts) {
  const { apiKey, userAgent, fileId } = opts
  if (!fileId) throw new OpenSubtitlesError('fileId required', 400)

  const url = `${API_BASE}/download`
  const body = JSON.stringify({ file_id: fileId })
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: buildHeaders(apiKey, userAgent),
    body,
  })
  if (!res.ok) {
    const text = await res.text()
    throw new OpenSubtitlesError(`Download request failed (${res.status}): ${text.slice(0, 200)}`, res.status)
  }
  const json = await res.json()
  // json.link, json.file_name, json.requests, json.remaining
  if (!json.link) throw new OpenSubtitlesError('No download link in response', 500)
  console.log(`[OS] download requests remaining today: ${json.remaining ?? '?'}`)
  return json
}

async function downloadSrt(downloadInfo) {
  const url = downloadInfo.link
  const res = await fetchWithRetry(url, {})
  if (!res.ok) throw new OpenSubtitlesError(`SRT download failed (${res.status})`, res.status)
  // Try to use response encoding metadata; default to utf-8
  const buf = await res.buffer()
  const decoded = decodeBufferToUtf8(buf)
  return decoded
}

function decodeBufferToUtf8(buf) {
  // Strip UTF-8 BOM if present
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return buf.slice(3).toString('utf8')
  }
  // Heuristic: if file looks valid UTF-8, return as-is. Otherwise try latin1 → utf8.
  const asUtf8 = buf.toString('utf8')
  if (looksLikeValidText(asUtf8)) return asUtf8
  // Fallback: many OS subs are windows-1254 (Turkish) or windows-1252 (Western).
  // Without a full charset detector, we make a best-effort guess.
  try {
    return buf.toString('latin1')
  } catch (_) {
    return asUtf8
  }
}

function looksLikeValidText(s) {
  if (!s) return false
  // Count replacement chars / nulls — high count = wrong encoding
  let bad = 0
  for (let i = 0; i < Math.min(s.length, 5000); i++) {
    const c = s.charCodeAt(i)
    if (c === 0xFFFD || c === 0x00) bad += 1
  }
  return bad < 10
}

// High-level convenience: search → pick best → request download → fetch SRT.
async function fetchEnglishSubtitle({ apiKey, userAgent, type, imdbId, season, episode, hideSDH = true }) {
  try {
    const results = await searchSubtitles({
      apiKey, userAgent, type, imdbId, season, episode,
      languages: 'en', hideSDH,
    })
    const best = pickBestResult(results)
    if (!best) {
      console.log(`[OS] no results for ${imdbId} S${season || '-'}E${episode || '-'}`)
      return null
    }
    const fileId = best.attributes?.files?.[0]?.file_id
    if (!fileId) {
      console.log(`[OS] best result has no file_id`)
      return null
    }
    const dl = await requestDownloadLink({ apiKey, userAgent, fileId })
    const srt = await downloadSrt(dl)
    console.log(`[OS] downloaded ${dl.file_name || '(no name)'} (${srt.length} chars)`)
    return {
      srtText: srt,
      language: 'en',
      source: 'opensubtitles',
      meta: {
        file_id: fileId,
        download_count: best.attributes?.download_count,
        ratings: best.attributes?.ratings,
        release: best.attributes?.release,
      },
    }
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      console.error(`[OS] auth failed (${err.status}): ${err.message}`)
    } else {
      console.error(`[OS] error: ${err.message}`)
    }
    return null
  }
}

module.exports = {
  fetchEnglishSubtitle,
  searchSubtitles,
  pickBestResult,
  requestDownloadLink,
  downloadSrt,
  OpenSubtitlesError,
  // exposed for tests
  _internal: { stripTtPrefix, decodeBufferToUtf8, looksLikeValidText, buildHeaders },
}
