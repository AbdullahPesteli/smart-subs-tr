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

// 2-letter → 3-letter ISO 639-2 (Wyzie uses 3-letter codes)
const WYZIE_ISO_MAP = {
  en: 'eng', tr: 'tur', ja: 'jpn', ko: 'kor', es: 'spa', fr: 'fre', de: 'ger',
  it: 'ita', pt: 'por', ru: 'rus', zh: 'chi', ar: 'ara', nl: 'dut', pl: 'pol',
}

async function fetchSubtitle({ state, type, imdbId, season, episode, sourceLang }) {
  const apiKey = state?.apiKey
  if (!apiKey) return null
  const timeoutMs = state?.providerTimeoutMs

  const langCode = (sourceLang || 'en').toLowerCase()
  const lang3 = WYZIE_ISO_MAP[langCode] || langCode
  const params = new URLSearchParams({
    id: imdbId,
    language: lang3,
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
    source: `wyzie:${pick.source || 'unknown'}`,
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
  const url = `${BASE}/search?id=tt1375666&language=eng&format=srt&key=${encodeURIComponent(cleanKey)}`
  let res
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': 'SmartSubsTR/1.1.0' },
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
