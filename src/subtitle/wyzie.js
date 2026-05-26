'use strict'

// Wyzie Subs — https://docs.wyzie.io
// Aggregator that wraps OpenSubtitles, Subf2m, SubDL, Podnapisi, Gestdown,
// Animetosho, Kitsunekko, Jimaku, YIFY behind one API. Per their docs:
//   GET https://sub.wyzie.io/search?id={tt}&language={iso}&format=srt&key={key}
// Returns JSON array of subtitle objects with a `url` field.
//
// API KEY POOLING (added v1.2.x): users can configure multiple keys
// (comma-separated in config — same pattern as Gemini). We pick a key
// per request using round-robin + cool-down for any key that recently
// returned 429. Defends against single-key rate limits (Wyzie free
// tier is 1000 req/day per key) — a power user who shares the addon
// can easily burn through one key in a day; pooling 2-3 keys keeps
// them functional 24/7.

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')

const BASE = 'https://sub.wyzie.io'

const { decodeSubtitleBuffer: decodeBufferToUtf8 } = require('./decode')

// Per-key cool-down map: key → unix-ms-until-eligible. When a key returns
// 429 we put it on a 60-second time-out before retrying. Module-level so
// it survives across requests within the same process.
const KEY_COOLDOWN = new Map()  // apiKey → cooldownUntilMs
const KEY_COOLDOWN_MS = 60 * 1000

// Round-robin cursor — incremented atomically per request. Combined with
// the cool-down filter, this distributes load evenly across healthy keys.
let RR_CURSOR = 0

// Extract the active key list from provider state. Accepts THREE shapes
// for backward compatibility:
//   1. state.apiKeys: ['k1', 'k2', ...]  ← new array form
//   2. state.apiKey: 'k1,k2,k3'          ← comma-separated string
//   3. state.apiKey: 'k1'                ← single key (legacy)
function extractKeyPool(state) {
  if (Array.isArray(state?.apiKeys) && state.apiKeys.length > 0) {
    return state.apiKeys.filter(Boolean).map(s => String(s).trim()).filter(Boolean)
  }
  const raw = String(state?.apiKey || '').trim()
  if (!raw) return []
  if (raw.includes(',')) {
    return raw.split(',').map(s => s.trim()).filter(Boolean)
  }
  return [raw]
}

// Pick one key from the pool, skipping any in cool-down. Returns null
// if all keys are cooling down — caller falls back to the global single-
// key behavior (or null if no keys at all).
function pickKey(pool) {
  if (pool.length === 0) return null
  const now = Date.now()
  const eligible = pool.filter(k => (KEY_COOLDOWN.get(k) || 0) <= now)
  if (eligible.length === 0) {
    // All keys cooling — return the one with the EARLIEST cool-down expiry
    // so we have the best chance of succeeding on retry. Better than null
    // (no key at all) since the cool-down is a SOFT signal anyway.
    const sorted = pool.slice().sort((a, b) =>
      (KEY_COOLDOWN.get(a) || 0) - (KEY_COOLDOWN.get(b) || 0)
    )
    return sorted[0]
  }
  // Round-robin among eligible keys
  const idx = RR_CURSOR++ % eligible.length
  return eligible[idx]
}

// Mark a key as recently rate-limited. Subsequent picks skip it for
// KEY_COOLDOWN_MS ms.
function markRateLimited(apiKey) {
  if (!apiKey) return
  KEY_COOLDOWN.set(apiKey, Date.now() + KEY_COOLDOWN_MS)
}

// Wyzie expects ISO 639-1 (2-letter: en, tr, ja) per their docs at
// docs.wyzie.io/subs/usage/direct. We previously sent 3-letter codes
// (eng, tur) which threw "Invalid language format". Use the input
// 2-letter code as-is; only normalize case.

// Shared search step — used by both fetchSubtitle (top 1) and
// fetchMultipleSubtitles (top N). Returns the raw subs array from
// Wyzie's search endpoint (release variants from Subf2m, OpenSubtitles,
// SubDL, Podnapisi, etc. — different uploads of the same content).
async function searchSubs({ state, type, imdbId, season, episode, sourceLang }) {
  const pool = extractKeyPool(state)
  if (pool.length === 0) return []
  const timeoutMs = state?.providerTimeoutMs
  const langCode = (sourceLang || 'en').toLowerCase().slice(0, 2)

  // Try up to N keys before giving up. On 429, mark cool-down and try
  // the next eligible key. On 401/403 (bad key), drop it for THIS
  // request (subsequent requests get a fresh pickKey).
  const attempts = Math.min(pool.length, 3)
  let lastErr = null
  for (let i = 0; i < attempts; i++) {
    const apiKey = pickKey(pool)
    if (!apiKey) break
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
    if (res.status === 429) {
      markRateLimited(apiKey)
      lastErr = new Error(`Wyzie 429 (key cooled-down): tried ${i + 1}/${attempts}`)
      continue  // try next key
    }
    if (res.status === 401 || res.status === 403) {
      // Bad key — also cool it down so this request doesn't loop on
      // the same broken key, but don't permanently invalidate (user
      // might rotate keys mid-request).
      markRateLimited(apiKey)
      lastErr = new Error(`Wyzie ${res.status}: key invalid`)
      continue
    }
    if (!res.ok) {
      const text = await res.text()
      throw new Error(`Wyzie search failed (${res.status}): ${text.slice(0, 200)}`)
    }
    const json = await res.json()
    return Array.isArray(json) ? json : (json?.subtitles || [])
  }
  // Exhausted attempts
  if (lastErr) throw lastErr
  return []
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
