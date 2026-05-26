'use strict'

// Real-Debrid REST API v1 client.
//
// Used by the addon to fetch direct file URLs for the user's chosen
// release, which lets us Range-fetch the MKV/MP4 container and extract
// embedded subtitle tracks (perfect sync, no offset).
//
// API docs: https://api.real-debrid.com/
// Authentication: personal API token from https://real-debrid.com/apitoken
// Header: `Authorization: Bearer <token>`
// Rate limit: 250 req/min per token. We don't actively throttle since
// our access pattern is bursty (a handful of calls per subtitle request)
// but we surface 429s clearly so the operator can spot abuse patterns.

const { safeFetch } = require('../safe-fetch')

const BASE = 'https://api.real-debrid.com/rest/1.0'
const DEFAULT_TIMEOUT_MS = 15_000

function authHeaders(token) {
  return {
    'Authorization': `Bearer ${token}`,
    'User-Agent': 'SmartSubsTR/1.2.0 (Real-Debrid integration)',
  }
}

// Form-encode a body for POST endpoints. RD's API uses
// application/x-www-form-urlencoded, NOT JSON, for write operations.
function formBody(obj) {
  return Object.entries(obj)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&')
}

// Common error mapping — translates RD's HTTP responses to a structured
// {ok, message} shape so callers don't have to re-write switch statements.
async function rdRequest(token, path, opts = {}) {
  const { method = 'GET', body, timeoutMs = DEFAULT_TIMEOUT_MS } = opts
  const fetchOpts = {
    method,
    headers: { ...authHeaders(token) },
  }
  if (body) {
    fetchOpts.body = formBody(body)
    fetchOpts.headers['Content-Type'] = 'application/x-www-form-urlencoded'
  }
  const res = await safeFetch(`${BASE}${path}`, fetchOpts, {
    provider: 'realdebrid',
    timeoutMs,
  })
  if (res.status === 401) throw new Error('RD 401: token invalid or expired')
  if (res.status === 403) throw new Error('RD 403: premium required')
  if (res.status === 429) throw new Error('RD 429: rate limited (250 req/min cap)')
  if (res.status === 503) throw new Error('RD 503: service unavailable (peak hours? retry)')
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`RD HTTP ${res.status}: ${text.slice(0, 200)}`)
  }
  // 204 No Content has no body
  if (res.status === 204) return null
  return res.json()
}

// === Public API ===

async function testToken(token) {
  if (!token || typeof token !== 'string' || token.length < 20) {
    return { ok: false, message: 'Token boş veya geçersiz format' }
  }
  try {
    const data = await rdRequest(token, '/user')
    // premium = seconds remaining (0 = expired/free)
    const premium = Number(data.premium || 0)
    if (premium <= 0) {
      return { ok: false, message: 'Premium aboneliğin bitmiş — Real-Debrid hesabını yenile' }
    }
    return {
      ok: true,
      message: `Bağlandı: ${data.username} (${Math.floor(premium / 86400)} gün premium kaldı)`,
      username: data.username,
      email: data.email,
      premium_days_left: Math.floor(premium / 86400),
    }
  } catch (err) {
    return { ok: false, message: `Bağlantı hatası: ${err.message}` }
  }
}

// GET /torrents — list the user's torrents (paginated, default 50/page).
// Returns array of torrent summaries; we use this to find the user's
// recently-added torrent for a given imdb id (without having to know
// the magnet hash upfront — Stremio's Torrentio addon adds it on our
// behalf when the user opens the episode).
//
// Each entry: { id, filename, hash, bytes, host, split, progress,
//               status, added, links, ended }
async function listTorrents(token, { offset = 0, limit = 50, filter } = {}) {
  const params = new URLSearchParams()
  params.set('offset', String(offset))
  params.set('limit', String(limit))
  if (filter) params.set('filter', filter)
  const result = await rdRequest(token, `/torrents?${params}`)
  // RD's /torrents returns 204 No Content for EMPTY library (non-
  // standard but well-known). rdRequest maps 204 → null. Coerce to
  // [] so callers (matcher, diag) can always treat the result as an
  // array. Without this, `result.length` crashes downstream.
  if (result === null || result === undefined) return []
  return Array.isArray(result) ? result : []
}

// Paginated variant — fetches ALL torrents across pages.
//
// Real-world bug fix (May 2026): user's RD library has 4 pages (200+
// torrents) in their RD web UI. Our matcher was using listTorrents with
// the default limit=50, so it only saw the first 50 → if Dororo BD
// batch was on page 2/3/4, matcher reported "no_torrent" even though
// the user clearly had it (visible at real-debrid.com directly).
//
// This loop pages through with limit=500 (RD's max is 5000 but 500 is
// fast + safe), stops on empty batch or partial batch (last page).
// Capped at MAX_PAGES = 20 = 10,000 torrents max for any user (sane
// upper bound; nobody has more than a few thousand active torrents).
async function listAllTorrents(token, { filter } = {}) {
  const PAGE_SIZE = 500
  const MAX_PAGES = 20
  const all = []
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE
    const params = new URLSearchParams()
    params.set('offset', String(offset))
    params.set('limit', String(PAGE_SIZE))
    if (filter) params.set('filter', filter)
    const result = await rdRequest(token, `/torrents?${params}`)
    const batch = Array.isArray(result) ? result : []
    if (batch.length === 0) break
    all.push(...batch)
    if (batch.length < PAGE_SIZE) break  // last page
  }
  return all
}

// POST /torrents/addMagnet — upload a magnet, returns { id, uri }.
// We rarely need this if the user has Torrentio installed (it adds
// magnets for us). Kept available for direct-add scenarios.
async function addMagnet(token, magnetUri) {
  if (!magnetUri || !magnetUri.startsWith('magnet:')) {
    throw new Error('addMagnet: invalid magnet URI')
  }
  return rdRequest(token, '/torrents/addMagnet', {
    method: 'POST',
    body: { magnet: magnetUri },
  })
}

// GET /torrents/info/{id} — full torrent info including file list.
// files: [{ id, path, bytes, selected }]
// links: [string]  — populated AFTER selectFiles, one entry per
//                    selected file in path-sorted order
// status: queued | magnet_conversion | downloading | downloaded | error
async function getTorrentInfo(token, torrentId) {
  return rdRequest(token, `/torrents/info/${encodeURIComponent(torrentId)}`)
}

// POST /torrents/selectFiles/{id} — must be called even for cached
// torrents to surface the .links[] array. fileIds is comma-separated
// 1-based indices, or 'all'.
async function selectFiles(token, torrentId, fileIds = 'all') {
  const payload = Array.isArray(fileIds) ? fileIds.join(',') : String(fileIds)
  return rdRequest(token, `/torrents/selectFiles/${encodeURIComponent(torrentId)}`, {
    method: 'POST',
    body: { files: payload },
  })
}

// POST /unrestrict/link — turn a debrid link (from torrent.links[])
// into a direct streaming URL on RD's CDN. Returns:
//   { download, filename, filesize, host, streamable, mimeType, chunks }
// `download` URL supports HTTP Range requests (verified in production
// by Stremio's own get-tracks-data addon).
async function unrestrictLink(token, debridLink) {
  if (!debridLink || typeof debridLink !== 'string') {
    throw new Error('unrestrictLink: link required')
  }
  return rdRequest(token, '/unrestrict/link', {
    method: 'POST',
    body: { link: debridLink },
  })
}

// DELETE /torrents/delete/{id} — cleanup helper. We don't aggressively
// delete the user's torrents (they may want to re-watch), but exposing
// for future "clear my cache" UX.
async function deleteTorrent(token, torrentId) {
  return rdRequest(token, `/torrents/delete/${encodeURIComponent(torrentId)}`, {
    method: 'DELETE',
  })
}

module.exports = {
  testToken,
  listTorrents,
  listAllTorrents,
  addMagnet,
  getTorrentInfo,
  selectFiles,
  unrestrictLink,
  deleteTorrent,
  // Lower-level helper exposed for advanced cases / testing
  _rdRequest: rdRequest,
  BASE,
}
