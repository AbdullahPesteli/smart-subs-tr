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

async function fetchSubtitle({ state, type, imdbId, season, episode, sourceLang }) {
  const apiKey = state?.apiKey
  if (!apiKey) return null
  const timeoutMs = state?.providerTimeoutMs

  // 2-letter, lowercase. Source language codes from Stremio/our config
  // are already 2-letter (en, tr, ja, etc.) — direct pass-through.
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
  const subs = Array.isArray(json) ? json : (json?.subtitles || [])
  if (subs.length === 0) return null
  const pick = subs.find(s => s?.url && /\.srt$/i.test(s.url)) || subs[0]
  if (!pick?.url) return null
  // Wyzie aggregator returns upstream URLs from Subf2m, OpenSubtitles,
  // SubDL, Podnapisi, etc. — locking these to wyzie.io would reject every
  // legit download. Allow any public host; private-IP block still active.
  const fileRes = await safeFetch(pick.url, {}, { provider: 'wyzie', allowAnyPublicHost: true, timeoutMs })
  if (!fileRes.ok) throw new Error(`Wyzie download failed (${fileRes.status})`)
  const buf = await fileRes.buffer()
  return {
    srtText: decodeBufferToUtf8(buf),
    language: langCode,
    // Use `-` separator (not `:`) so the eventual subtitle label
    // "Türkçe (TR · wyzie-charlie)" survives strict subtitle clients.
    // User report: Omni iOS truncates display name at colons, so the
    // provider name was being silently cut off in the picker.
    source: `wyzie-${pick.source || 'unknown'}`,
    meta: { source_provider: pick.source, url: pick.url },
  }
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

module.exports = { fetchSubtitle, testKey, id: 'wyzie', name: 'Wyzie Subs' }
