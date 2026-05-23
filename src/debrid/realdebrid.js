'use strict'

// Real-Debrid REST API v1 client.
//
// Used by the addon to fetch direct file URLs for the user's chosen
// release, which lets us issue Range requests on the actual MKV/MP4
// container and extract embedded subtitle tracks. The embedded sub is
// (by definition) perfectly synced with the file the user is watching,
// so this eliminates the offset/drift problem that plagues imdb-based
// subtitle lookup.
//
// API docs: https://api.real-debrid.com/
// Authentication: personal API token from https://real-debrid.com/apitoken
// Header: `Authorization: Bearer <token>`
//
// This module is intentionally narrow — only the endpoints we need:
//   - testToken()         -> validate a token via /user
//   - addMagnet()         -> upload a magnet, get torrent id
//   - getTorrentInfo()    -> get file list + status
//   - selectFiles()       -> select which files to include
//   - unrestrictLink()    -> turn a debrid link into a direct download URL
//
// All methods use safe-fetch with the 'realdebrid' provider allowlist,
// hard timeouts, and bounded response sizes — same as other providers.

const { safeFetch } = require('../safe-fetch')

const BASE = 'https://api.real-debrid.com/rest/1.0'
const DEFAULT_TIMEOUT_MS = 15_000

function authHeaders(token) {
  return {
    'Authorization': `Bearer ${token}`,
    'User-Agent': 'SmartSubsTR/1.1.0 (Real-Debrid integration)',
  }
}

// Test whether a token is valid by hitting /user. Returns a structured
// result the configure UI can render directly:
//   ok=true  -> { ok, username, premium_days_left, email }
//   ok=false -> { ok, message }
async function testToken(token) {
  if (!token || typeof token !== 'string' || token.length < 20) {
    return { ok: false, message: 'Token boş veya geçersiz format' }
  }
  try {
    const res = await safeFetch(`${BASE}/user`, {
      headers: authHeaders(token),
    }, { provider: 'realdebrid', timeoutMs: DEFAULT_TIMEOUT_MS })

    if (res.status === 401) {
      return { ok: false, message: 'Token geçersiz (401) — real-debrid.com/apitoken adresinden yenisini al' }
    }
    if (res.status === 403) {
      return { ok: false, message: 'Premium hesap gerekli (403) — Free hesaplar API erişimi alamaz' }
    }
    if (!res.ok) {
      return { ok: false, message: `HTTP ${res.status} — Real-Debrid API'sine ulaşılamadı` }
    }
    const data = await res.json()
    // /user response shape:
    //   { id, username, email, points, locale, avatar, type, premium, expiration }
    // premium = seconds left (0 = expired/free)
    const premium = Number(data.premium || 0)
    if (premium <= 0) {
      return {
        ok: false,
        message: 'Premium aboneliğin bitmiş — Real-Debrid hesabını yenile',
      }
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

// Stubs for the full embedded-subtitle flow — filled in Day 2-3.
// Documented here so callers can see the planned shape and the agent's
// research output slots into these signatures.

// POST /torrents/addMagnet
// Returns: { id, uri } where id is the torrent identifier for subsequent calls.
async function addMagnet(token, magnetUri) {
  throw new Error('addMagnet: not implemented yet — Day 1 task')
}

// GET /torrents/info/{id}
// Returns: full torrent info including files array with names and sizes.
async function getTorrentInfo(token, torrentId) {
  throw new Error('getTorrentInfo: not implemented yet — Day 1 task')
}

// POST /torrents/selectFiles/{id}
// Body: files=<comma-separated indices> (or 'all')
async function selectFiles(token, torrentId, fileIds = 'all') {
  throw new Error('selectFiles: not implemented yet — Day 1 task')
}

// POST /unrestrict/link
// Body: link=<debrid link from torrent.links[]>
// Returns: { download } — the direct streaming URL we can Range-fetch.
async function unrestrictLink(token, debridLink) {
  throw new Error('unrestrictLink: not implemented yet — Day 1 task')
}

module.exports = {
  testToken,
  addMagnet,
  getTorrentInfo,
  selectFiles,
  unrestrictLink,
  BASE,
}
