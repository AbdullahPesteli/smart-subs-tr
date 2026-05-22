'use strict'

// SubSource — https://subsource.net/api-docs
// API endpoint format isn't fully documented in public sources. This is a
// best-effort implementation against the most likely shape (Bearer auth +
// /search endpoint). Real verification needs an actual user key — until then
// treat as beta.

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')

const BASE = 'https://api.subsource.net/v1'

async function fetchSubtitle({ state, type, imdbId, season, episode, sourceLang }) {
  const apiKey = state?.apiKey
  if (!apiKey) return null
  const timeoutMs = state?.providerTimeoutMs
  const params = new URLSearchParams({
    query: imdbId,
    language: (sourceLang || 'en').toLowerCase(),
  })
  if (type === 'series' && season != null && episode != null) {
    params.set('season', String(season))
    params.set('episode', String(episode))
  }
  const res = await safeFetch(`${BASE}/subtitles/search?${params}`, {
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/json' },
  }, { provider: 'subsource', timeoutMs })
  if (!res.ok) return null
  const json = await res.json().catch(() => null)
  const items = json?.data || json?.results || json?.subtitles || []
  if (!Array.isArray(items) || items.length === 0) return null
  const pick = items[0]
  const url = pick?.download_url || pick?.url || pick?.link
  if (!url) return null
  const fileRes = await safeFetch(url, {
    headers: { 'Authorization': `Bearer ${apiKey}` },
  }, { provider: 'subsource', allowAnyPublicHost: true, timeoutMs })
  if (!fileRes.ok) return null
  const buf = await fileRes.buffer()
  return {
    srtText: buf.toString('utf8').replace(/^﻿/, ''),
    language: 'en',
    source: 'subsource',
    meta: pick,
  }
}

async function testKey({ apiKey }) {
  if (!apiKey) return { ok: false, message: 'API key gerekli' }
  // Try a generic endpoint that should respond to any authenticated request
  const res = await fetch(`${BASE}/movie/search?query=inception`, {
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/json' },
  })
  if (res.status === 401 || res.status === 403) {
    return { ok: false, message: `Auth reddedildi (HTTP ${res.status})` }
  }
  if (!res.ok) {
    return {
      ok: false,
      message: `HTTP ${res.status} — endpoint format farklı olabilir, docs'a bak: subsource.net/api-docs`,
    }
  }
  return { ok: true, message: 'OK. Anahtar geçerli görünüyor (best-effort doğrulama).' }
}

module.exports = { fetchSubtitle, testKey, id: 'subsource', name: 'SubSource' }
