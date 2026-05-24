'use strict'

// Podnapisi.NET — direct JSON API.
//
// The Podnapisi search page accepts `Accept: application/json` to return
// machine-readable results instead of HTML. This has been a documented-
// experimental feature since 2018 (see https://github.com/Diaoul/subliminal/issues/916)
// and has worked continuously without breaking.
//
// Wyzie includes Podnapisi as an upstream source but only on its "paid
// tier" with aggressive caching — calling Podnapisi directly gives us
// fresh results when Wyzie returns nothing or stale data.
//
// Strong on EU languages (incl. Turkish). Coverage is thinner for
// brand-new releases (last 24-48h) but excellent for older catalog.

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')
const { decodeSubtitleBuffer: decodeBufferToUtf8 } = require('./decode')

const BASE = 'https://www.podnapisi.net'

// Podnapisi uses 3-letter ISO 639-2 codes in `language` param. Map
// from our 2-letter convention to their codes.
const ISO3 = {
  en: 'en', tr: 'tr', es: 'es', fr: 'fr', de: 'de', it: 'it', pt: 'pt',
  ru: 'ru', ja: 'ja', ko: 'ko', zh: 'zh', ar: 'ar', nl: 'nl', pl: 'pl',
  sv: 'sv', no: 'no', da: 'da', fi: 'fi', el: 'el', he: 'he', th: 'th',
  vi: 'vi', id: 'id', ro: 'ro', hu: 'hu', cs: 'cs', uk: 'uk', bg: 'bg',
  hr: 'hr', sk: 'sk', sl: 'sl', sr: 'sr',
}

async function fetchSubtitle({ state, type, imdbId, season, episode, sourceLang, filenameHint }) {
  // No auth required — Podnapisi is open. We still respect a kill switch
  // via state.enabled being false (set by the dispatcher).
  const timeoutMs = state?.providerTimeoutMs || 12_000
  const lang = ISO3[(sourceLang || 'en').toLowerCase()] || sourceLang || 'en'

  // Podnapisi keyword search. Using imdb id directly via `keywords` works
  // — they index by both title and tt-id.
  const params = new URLSearchParams({
    keywords: imdbId,
    language: lang,
  })
  if (type === 'series' && season != null && episode != null) {
    params.set('seasons', String(season))
    params.set('episodes', String(episode))
    params.set('movie_type', 'tv-series')
  } else {
    params.set('movie_type', 'movie')
  }

  let searchRes
  try {
    searchRes = await safeFetch(`${BASE}/subtitles/search/old?${params}`, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'SmartSubsTR/1.1.0 (https://github.com/AbdullahPesteli/smart-subs-tr)',
      },
    }, { provider: 'podnapisi', timeoutMs })
  } catch (err) {
    throw new Error(`Podnapisi search network: ${err.message}`)
  }

  if (!searchRes.ok) {
    const body = await searchRes.text()
    throw new Error(`Podnapisi search ${searchRes.status}: ${body.slice(0, 200)}`)
  }

  let json
  try {
    json = await searchRes.json()
  } catch (err) {
    return null  // Got HTML instead of JSON — endpoint changed or upstream issue
  }

  // Response shape: { data: [{ id, language, ... , download: '/subtitles/<slug>/download' }] }
  const items = Array.isArray(json?.data) ? json.data
              : Array.isArray(json?.aaData) ? json.aaData
              : Array.isArray(json) ? json
              : []
  if (items.length === 0) return null

  // Filter to requested language (defensive — params should already do this)
  const matching = items.filter(it => {
    const itLang = String(it.language || it.lang || '').toLowerCase()
    return !itLang || itLang === lang || itLang.startsWith(lang)
  })

  if (matching.length === 0) return null

  // Optional release-name re-rank: if filenameHint provided, prefer items
  // whose `release` matches the hint's release tag.
  let pick = matching[0]
  if (filenameHint) {
    const wantedTag = extractReleaseTag(filenameHint)
    if (wantedTag) {
      const matched = matching.find(it => {
        const rel = String(it.release || it.title || '').toLowerCase()
        return rel.includes(wantedTag)
      })
      if (matched) pick = matched
    }
  }

  // Download URL — Podnapisi serves as /subtitles/<slug>/download (zipfile).
  // The JSON may give us either a full download URL, a relative path, or
  // just an `id` we need to template. Handle all three.
  let downloadUrl = pick.download_url || pick.download || pick.url || null
  if (!downloadUrl && pick.id) {
    downloadUrl = `/subtitles/${pick.id}/download`
  }
  if (!downloadUrl) return null
  if (!/^https?:\/\//.test(downloadUrl)) {
    downloadUrl = BASE + (downloadUrl.startsWith('/') ? downloadUrl : '/' + downloadUrl)
  }

  // Fetch + unzip (Podnapisi serves a ZIP containing one .srt)
  const fileRes = await safeFetch(downloadUrl, {
    headers: { 'User-Agent': 'SmartSubsTR/1.1.0' },
  }, { provider: 'podnapisi', timeoutMs })
  if (!fileRes.ok) {
    throw new Error(`Podnapisi download ${fileRes.status}`)
  }
  const buf = await fileRes.buffer()

  // Try to extract first .srt from ZIP. If not a ZIP (raw .srt rare case),
  // decode as-is.
  const srtBuf = extractSrtFromZipBuffer(buf) || buf
  return {
    srtText: decodeBufferToUtf8(srtBuf),
    language: lang,
    source: 'podnapisi',
    meta: {
      id: pick.id,
      release: pick.release,
      title: pick.title,
    },
  }
}

// Minimal ZIP central-directory parser — finds the first .srt entry,
// returns its raw bytes. No external dep. Handles standard PKZip (no
// encryption, no spanning). Returns null if no .srt found or ZIP malformed.
function extractSrtFromZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return null
  // ZIP magic: PK\x05\x06 (end of central directory) — search from end
  let eocdPos = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4B && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdPos = i
      break
    }
  }
  if (eocdPos < 0) return null
  const cdOffset = buf.readUInt32LE(eocdPos + 16)
  const cdSize = buf.readUInt32LE(eocdPos + 12)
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
    // Parse local file header
    const lfh = localOffset
    if (buf.readUInt32LE(lfh) !== 0x04034B50) continue
    const lfhNameLen = buf.readUInt16LE(lfh + 26)
    const lfhExtraLen = buf.readUInt16LE(lfh + 28)
    const dataStart = lfh + 30 + lfhNameLen + lfhExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) return null
    const compressed = buf.slice(dataStart, dataEnd)
    if (compMethod === 0) return compressed  // Stored, raw bytes
    if (compMethod === 8) {
      try {
        // Deflate (no zlib wrapper)
        return require('zlib').inflateRawSync(compressed)
      } catch { return null }
    }
    return null  // Unsupported compression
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

async function testKey() {
  // Podnapisi has no auth — test just hits the search endpoint and confirms
  // a JSON response. Searches for Inception (tt1375666), English.
  try {
    const res = await fetch(`${BASE}/subtitles/search/old?keywords=tt1375666&language=en`, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'SmartSubsTR/1.1.0' },
    })
    if (!res.ok) {
      return { ok: false, message: `HTTP ${res.status} — Podnapisi ulaşılamadı` }
    }
    let json
    try { json = await res.json() }
    catch { return { ok: false, message: 'Podnapisi JSON dönmedi (HTML geldi) — API endpoint değişmiş olabilir' } }
    const count = Array.isArray(json?.data) ? json.data.length
                : Array.isArray(json) ? json.length : 0
    return { ok: true, message: `OK. Inception için ${count} altyazı bulundu (Podnapisi).` }
  } catch (err) {
    return { ok: false, message: `Bağlantı hatası: ${err.message}` }
  }
}

module.exports = { fetchSubtitle, testKey, id: 'podnapisi', name: 'Podnapisi.NET' }
