'use strict'

// Turkcealtyazi.org via gorlev's hosted Stremio addon proxy.
//
// Turkcealtyazi.org is the dominant Turkish-language subtitle scene
// (planetdp.org 301-redirects to it). ~90% of Turkish translators
// publish here first — best source for native TR subs.
//
// HOWEVER: turkcealtyazi.org sits behind Cloudflare Bot Management
// with active "managed challenge" mode. Render.com IPs get 403 the
// same way curl does. Direct scraping requires FlareSolverr/Solvearr
// side-car (heavy infra) OR paid CF-bypass service (~$30-100/mo).
//
// PRAGMATIC PATH: use the existing community Stremio addon at
//   https://5a0d1888fa64-turkcealtyaziorg.baby-beamup.club
// hosted on BeamUp (whose IPs apparently have CF trust). The addon
// already scrapes turkcealtyazi.org and exposes a clean Stremio
// subtitles endpoint. We just proxy through it — zero scraping on
// our side, zero CF dealings.
//
// Trade-off: dependency on a 2021-era third-party hosted instance.
// If that addon goes offline, this provider stops working but
// nothing else breaks. Worth the risk for the coverage value.

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')

// gorlev's hosted Submarine instance — see README at
// https://github.com/gorlev/turkcealtyaziorg-stremio-addon
const DEFAULT_PROXY = 'https://5a0d1888fa64-turkcealtyaziorg.baby-beamup.club'

async function fetchSubtitle({ state, type, imdbId, season, episode, sourceLang }) {
  // Only meaningful when source language is Turkish — the upstream addon
  // scrapes a TR-only site. Skip cleanly otherwise.
  const lang = (sourceLang || 'en').toLowerCase()
  if (lang !== 'tr') return null

  const baseUrl = state?.proxyUrl || DEFAULT_PROXY
  const timeoutMs = state?.providerTimeoutMs || 12_000

  // Stremio subtitle endpoint format: /subtitles/{type}/{id}.json
  // For series, id is "ttXXX:season:episode"
  const stremioId = type === 'series' && season != null && episode != null
    ? `${imdbId}:${season}:${episode}`
    : imdbId
  const url = `${baseUrl}/subtitles/${type}/${encodeURIComponent(stremioId)}.json`

  let res
  try {
    res = await safeFetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'SmartSubsTR/1.1.0 (https://github.com/AbdullahPesteli/smart-subs-tr)',
      },
    }, { provider: 'turkcealtyazi', timeoutMs, allowAnyPublicHost: true })
  } catch (err) {
    throw new Error(`turkcealtyazi proxy network: ${err.message}`)
  }

  if (!res.ok) {
    throw new Error(`turkcealtyazi proxy HTTP ${res.status}`)
  }

  let json
  try {
    json = await res.json()
  } catch (err) {
    return null  // Upstream returned HTML — proxy may be down
  }

  const subs = Array.isArray(json?.subtitles) ? json.subtitles : []
  if (subs.length === 0) return null

  // Pick the first .srt — turkcealtyazi addons typically return one
  // entry per imdb id with the best translator's upload.
  const pick = subs.find(s => s?.url && /\.srt/i.test(s.url)) || subs[0]
  if (!pick?.url) return null

  // Fetch the actual SRT file — could be on any CDN host.
  const fileRes = await safeFetch(pick.url, {
    headers: { 'User-Agent': 'SmartSubsTR/1.1.0' },
  }, { provider: 'turkcealtyazi', allowAnyPublicHost: true, timeoutMs })
  if (!fileRes.ok) {
    throw new Error(`turkcealtyazi file download ${fileRes.status}`)
  }

  const { decodeSubtitleBuffer: decodeBufferToUtf8 } = require('./decode')
  const buf = await fileRes.buffer()
  return {
    srtText: decodeBufferToUtf8(buf),
    language: 'tr',
    source: 'turkcealtyazi',
    meta: {
      proxyUrl: baseUrl,
      upstreamId: pick.id,
      url: pick.url,
    },
  }
}

async function testKey({ proxyUrl }) {
  // No auth — just test the proxy is reachable + responding with JSON.
  const baseUrl = proxyUrl || DEFAULT_PROXY
  try {
    // Use Breaking Bad S01E01 — popular TR-translated content
    const res = await fetch(`${baseUrl}/subtitles/series/tt0903747:1:1.json`, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'SmartSubsTR/1.1.0' },
    })
    if (!res.ok) {
      return { ok: false, message: `Proxy HTTP ${res.status} — ${baseUrl} ulaşılamadı veya kapanmış olabilir` }
    }
    let json
    try { json = await res.json() }
    catch { return { ok: false, message: 'Proxy JSON dönmedi (HTML geldi)' } }
    const count = Array.isArray(json?.subtitles) ? json.subtitles.length : 0
    return {
      ok: true,
      message: `OK. Breaking Bad S01E01 için ${count} TR altyazı (turkcealtyazi via gorlev proxy).${count === 0 ? ' Proxy çalışıyor ama bu özel bölüm için sonuç dönmedi.' : ''}`,
    }
  } catch (err) {
    return { ok: false, message: `Bağlantı hatası: ${err.message}. Proxy URL doğru mu kontrol et.` }
  }
}

module.exports = { fetchSubtitle, testKey, id: 'turkcealtyazi', name: 'Türkçe Altyazı (gorlev proxy)' }
