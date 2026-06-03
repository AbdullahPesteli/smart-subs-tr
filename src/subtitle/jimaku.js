'use strict'

// Jimaku — https://jimaku.cc/api/docs
// Anime-specific Japanese subtitle hosting (Kitsunekko successor).
// API: Authorization header with the user's key, GET /api/entries/search
// → list of entries; GET /api/entries/{id}/files → list of subtitle files
// → fetch the actual file from the returned URL.
// This provider is anime-only and matches against IMDB id via metadata.

const fetch = require('node-fetch')

const BASE = 'https://jimaku.cc/api'

function decodeBufferToUtf8(buf) {
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return buf.slice(3).toString('utf8')
  }
  return buf.toString('utf8')
}

const { safeFetch } = require('../safe-fetch')
const { convertAssToSrt } = require('../srt-parser')

// Resolve an IMDB id to a likely title via the OMDb-free /title endpoint of
// IMDB (publicly cached). When that fails we just use the id itself as a
// search query — Jimaku's fuzzy match is fairly forgiving.
async function imdbIdToTitle(imdbId) {
  try {
    const res = await safeFetch(`https://v3.sg.media-imdb.com/suggestion/t/${imdbId}.json`, {}, {
      provider: 'imdb',
      timeoutMs: 5000,
    })
    if (!res.ok) return null
    const json = await res.json()
    return json?.d?.[0]?.l || null
  } catch (_) { return null }
}

async function fetchSubtitle({ state, type, imdbId, episode, sourceLang }) {
  const apiKey = state?.apiKey
  if (!apiKey) return null
  // User-configurable timeout (default 20s, slot allows 5–60s). Falls back
  // to 8s legacy default if the dispatcher didn't inject anything.
  const timeoutMs = state?.providerTimeoutMs || 8000

  // Jimaku is Japanese-only. If the user isn't asking for Japanese-source
  // subtitles there's no point hitting this provider.
  if ((sourceLang || 'en') !== 'ja') return null

  try {
    const query = (await imdbIdToTitle(imdbId)) || imdbId
    const sRes = await safeFetch(`https://jimaku.cc/api/entries/search?query=${encodeURIComponent(query)}`, {
      headers: { 'Authorization': apiKey, 'Accept': 'application/json' },
    }, { provider: 'jimaku', timeoutMs })
    if (!sRes.ok) throw new Error(`search HTTP ${sRes.status}`)
    const entries = await sRes.json()
    if (!Array.isArray(entries) || entries.length === 0) return null
    const entry = entries[0]

    const fRes = await safeFetch(`https://jimaku.cc/api/entries/${entry.id}/files`, {
      headers: { 'Authorization': apiKey, 'Accept': 'application/json' },
    }, { provider: 'jimaku', timeoutMs })
    if (!fRes.ok) throw new Error(`files HTTP ${fRes.status}`)
    const files = await fRes.json()
    // Accept .ass/.ssa as well as .srt — major fansub groups (SubsPlease,
    // Erai-raws, Judas) upload almost exclusively .ass, so srt-only filtering
    // left most of Jimaku's Japanese catalog unreachable. convertAssToSrt
    // (below) handles the conversion; it's idempotent on real .srt.
    let candidates = (files || []).filter(f => /\.(srt|ass|ssa)$/i.test(f.name || ''))
    // Prefer ready .srt over .ass (no conversion artifacts) when both exist.
    candidates.sort((a, b) =>
      (/\.srt$/i.test(a.name || '') ? 0 : 1) - (/\.srt$/i.test(b.name || '') ? 0 : 1)
    )
    if (episode) {
      const epRx = new RegExp(`(^|[^0-9])0*${episode}([^0-9]|$)`)
      const epMatched = candidates.filter(f => epRx.test(f.name || ''))
      if (epMatched.length > 0) candidates = epMatched
    }
    if (candidates.length === 0) return null
    const pick = candidates[0]

    const dRes = await safeFetch(pick.url, {
      headers: { 'Authorization': apiKey },
    }, { provider: 'jimaku', timeoutMs, allowAnyPublicHost: true })
    if (!dRes.ok) throw new Error(`download HTTP ${dRes.status}`)
    const buf = await dRes.buffer()
    // convertAssToSrt is idempotent: passes real .srt straight through, and
    // converts .ass/.ssa (strips override tags, drops sign/karaoke styles).
    const srtText = convertAssToSrt(decodeBufferToUtf8(buf))
    return {
      srtText,
      language: 'ja',
      source: 'jimaku',
      meta: { entry: entry.id, file: pick.name },
    }
  } catch (err) {
    console.warn(`[JIMAKU] fetch failed: ${err.message}`)
    return null
  }
}

async function testKey({ apiKey }) {
  if (!apiKey) return { ok: false, message: 'API key gerekli' }
  const res = await fetch(`${BASE}/entries/search?query=frieren`, {
    headers: { 'Authorization': apiKey, 'Accept': 'application/json' },
  })
  if (res.status === 401 || res.status === 403) {
    return { ok: false, message: `Auth reddedildi (HTTP ${res.status})` }
  }
  if (!res.ok) {
    const text = await res.text()
    return { ok: false, message: `HTTP ${res.status}: ${text.slice(0, 120)}` }
  }
  const json = await res.json()
  const count = Array.isArray(json) ? json.length : 0
  return { ok: true, message: `OK. Jimaku key geçerli. Test sorgusu (Frieren) için ${count} entry.` }
}

module.exports = { fetchSubtitle, testKey, id: 'jimaku', name: 'Jimaku (Anime)' }
