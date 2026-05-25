'use strict'

// Wyzie Subs — https://docs.wyzie.io
// Aggregator that wraps OpenSubtitles, Subf2m, SubDL, Podnapisi, Gestdown,
// Animetosho, Kitsunekko, Jimaku, YIFY behind one API. Per their docs:
//   GET https://sub.wyzie.io/search?id={tt}&language={iso}&format=srt&key={key}
// Returns JSON array of subtitle objects with a `url` field.

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')

const BASE = 'https://sub.wyzie.io'

const { decodeSubtitleBuffer: decodeBufferToUtf8 } = require('./decode')

// Wyzie expects ISO 639-1 (2-letter: en, tr, ja) per their docs at
// docs.wyzie.io/subs/usage/direct. We previously sent 3-letter codes
// (eng, tur) which threw "Invalid language format". Use the input
// 2-letter code as-is; only normalize case.

// Shared search step — used by both fetchSubtitle (top 1) and
// fetchMultipleSubtitles (top N). Returns the raw subs array from
// Wyzie's search endpoint (release variants from Subf2m, OpenSubtitles,
// SubDL, Podnapisi, etc. — different uploads of the same content).
async function searchSubs({ state, type, imdbId, season, episode, sourceLang }) {
  const apiKey = state?.apiKey
  if (!apiKey) return []
  const timeoutMs = state?.providerTimeoutMs
  const langCode = (sourceLang || 'en').toLowerCase().slice(0, 2)
  const params = new URLSearchParams({
    id: imdbId,
    language: langCode,
    format: 'srt',
    key: apiKey,
  })
  if (type === 'series' && season != null && episode != null) {
    params.set('season', String(season))
    params.set('episode', String(episode))
  }
  const res = await safeFetch(`${BASE}/search?${params}`, {}, { provider: 'wyzie', timeoutMs })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Wyzie search failed (${res.status}): ${text.slice(0, 200)}`)
  }
  const json = await res.json()
  return Array.isArray(json) ? json : (json?.subtitles || [])
}

// Download a single subtitle from a sub-list entry. Used by both top-1
// and top-N flows so they normalize identically.
async function downloadOne(sub, langCode, state) {
  const timeoutMs = state?.providerTimeoutMs
  if (!sub?.url) return null
  const fileRes = await safeFetch(sub.url, {}, { provider: 'wyzie', allowAnyPublicHost: true, timeoutMs })
  if (!fileRes.ok) throw new Error(`Wyzie download failed (${fileRes.status})`)
  const buf = await fileRes.buffer()
  return {
    srtText: decodeBufferToUtf8(buf),
    language: langCode,
    // Use `-` separator (not `:`) so the eventual subtitle label
    // "Türkçe (TR · wyzie-charlie)" survives strict subtitle clients.
    // User report: Omni iOS truncates display name at colons, so the
    // provider name was being silently cut off in the picker.
    source: `wyzie-${sub.source || 'unknown'}`,
    meta: { source_provider: sub.source, url: sub.url },
  }
}

async function fetchSubtitle(opts) {
  const langCode = (opts.sourceLang || 'en').toLowerCase().slice(0, 2)
  const subs = await searchSubs(opts)
  if (subs.length === 0) return null
  const pick = subs.find(s => s?.url && /\.srt$/i.test(s.url)) || subs[0]
  return downloadOne(pick, langCode, opts.state)
}

// Fetch the top N distinct subtitle variants for a given imdb id +
// language. Used by the addon's smart-skip path to surface multiple
// native-TR release variants (à la opensubtitles PRO showing 6 entries
// for the same movie). Each entry corresponds to a DIFFERENT upstream
// release group's upload — they may have different sync timings, so the
// user benefits from being able to pick the best match for their video.
//
// "Distinct" here means we de-dup by upstream source (subdl, opensubs,
// podnapisi, ...). Two YIFY uploads from the same source aren't twice
// as useful — same translator, similar sync.
//
// Returns: array of { srtText, language, source, meta } objects, up to N.
async function fetchMultipleSubtitles(opts) {
  const limit = Math.max(1, Math.min(10, opts.limit || 3))
  const langCode = (opts.sourceLang || 'en').toLowerCase().slice(0, 2)
  const subs = await searchSubs(opts)
  if (subs.length === 0) return []

  // Filter to .srt entries, de-dup by source, take top N.
  const srtSubs = subs.filter(s => s?.url && /\.srt$/i.test(s.url))
  const pool = srtSubs.length > 0 ? srtSubs : subs
  const seen = new Set()
  const picks = []
  for (const sub of pool) {
    const sourceKey = String(sub?.source || 'unknown').toLowerCase()
    if (seen.has(sourceKey)) continue
    seen.add(sourceKey)
    picks.push(sub)
    if (picks.length >= limit) break
  }

  // Download in parallel — keeps latency bounded by slowest single
  // download instead of summing serially. Skip rejected ones silently.
  const results = await Promise.allSettled(
    picks.map(s => downloadOne(s, langCode, opts.state))
  )
  return results
    .filter(r => r.status === 'fulfilled' && r.value)
    .map(r => r.value)
}

async function testKey({ apiKey }) {
  if (!apiKey) return { ok: false, message: 'API key gerekli' }
  // Trim whitespace before sending — copy-paste from browsers sometimes
  // includes a trailing newline or surrounding space.
  const cleanKey = String(apiKey).trim()
  if (cleanKey !== apiKey) {
    return {
      ok: false,
      message: 'Key başında veya sonunda boşluk var — kopyalarken extra karakter alındı. Temizleyip tekrar yapıştır.',
    }
  }
  const url = `${BASE}/search?id=tt1375666&language=en&format=srt&key=${encodeURIComponent(cleanKey)}`
  let res
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': 'SmartSubsTR/1.2.0' },
    })
  } catch (err) {
    return { ok: false, message: `Wyzie ulaşılamadı (${err.code || err.message}). Network kontrol et.` }
  }
  if (res.status === 401) {
    return {
      ok: false,
      message: 'Wyzie 401: Key geçersiz veya silinmiş. store.wyzie.io/redeem\'den yeni bir tane al.',
    }
  }
  if (res.status === 403) {
    return {
      ok: false,
      message: 'Wyzie 403: Key reddedildi. (a) Key süresi dolmuş, (b) bu key başka uygulamada kullanılmış, ya da (c) Wyzie bu IP\'yi geçici banlamış olabilir. store.wyzie.io/redeem\'den yeni key dene.',
    }
  }
  if (res.status === 429) {
    return {
      ok: false,
      message: 'Wyzie 429: Rate limit (1000 istek/gün). Yarına kadar bekle veya başka key kullan.',
    }
  }
  if (!res.ok) {
    const text = await res.text()
    return { ok: false, message: `Wyzie HTTP ${res.status}: ${text.slice(0, 120)}` }
  }
  const json = await res.json()
  const count = Array.isArray(json) ? json.length : (json?.subtitles?.length || 0)
  if (count === 0) {
    return {
      ok: true,
      message: 'Key geçerli ✓ ama Inception için sonuç dönmedi (boş aggregator — geçici olabilir). Başka film/dizide tekrar dene.',
    }
  }
  return { ok: true, message: `OK. Inception için ${count} altyazı bulundu (Wyzie aggregator).` }
}

module.exports = { fetchSubtitle, fetchMultipleSubtitles, testKey, id: 'wyzie', name: 'Wyzie Subs' }
