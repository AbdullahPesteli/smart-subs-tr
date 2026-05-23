'use strict'

// Match a Real-Debrid torrent to a given imdb id + season/episode.
//
// The use case: user opens an episode in Stremio. Stremio's stream
// addon (Torrentio etc.) calls RD.addMagnet on their behalf to make
// the file streamable. By the time we're asked for subtitles (a
// parallel request from Stremio), the torrent should be in the user's
// RD /torrents listing.
//
// We:
//   1. Fetch the series title from Cinemeta (Stremio's official meta provider)
//   2. List user's recent torrents on RD
//   3. Parse each filename for SXXEYY + series name pattern
//   4. Return the best match (or null)
//
// Why this beats hitting Torrentio directly:
//   - Torrentio is Cloudflare-blocked from Render's IP range
//   - RD's /torrents endpoint is API-key authenticated — no rate limit
//     drama, no IP blocks
//   - It returns ONLY torrents the user actually has → no fishing through
//     a huge index to find the right release

const realdebrid = require('./realdebrid')
const { safeFetch } = require('../safe-fetch')

// Cinemeta is Stremio's metadata service. Free, no auth, public.
// We use it to translate imdb id → series title for filename matching.
const CINEMETA_BASE = 'https://v3-cinemeta.strem.io'
const CINEMETA_CACHE = new Map()  // imdbId → { title, year, ts }
const CINEMETA_TTL_MS = 24 * 60 * 60 * 1000  // 24h

async function getSeriesTitle(imdbId) {
  const cached = CINEMETA_CACHE.get(imdbId)
  if (cached && Date.now() - cached.ts < CINEMETA_TTL_MS) {
    return cached.title
  }
  try {
    const res = await safeFetch(`${CINEMETA_BASE}/meta/series/${encodeURIComponent(imdbId)}.json`, {
      headers: { 'Accept': 'application/json' },
    }, { provider: 'cinemeta', timeoutMs: 8000, allowAnyPublicHost: true })
    if (!res.ok) return null
    const json = await res.json()
    const title = json.meta?.name || null
    const year = json.meta?.releaseInfo || null
    if (title) {
      CINEMETA_CACHE.set(imdbId, { title, year, ts: Date.now() })
    }
    return title
  } catch (_) {
    return null
  }
}

// Also try movie meta if series 404s (some content is misclassified)
async function getMovieTitle(imdbId) {
  try {
    const res = await safeFetch(`${CINEMETA_BASE}/meta/movie/${encodeURIComponent(imdbId)}.json`, {
      headers: { 'Accept': 'application/json' },
    }, { provider: 'cinemeta', timeoutMs: 8000, allowAnyPublicHost: true })
    if (!res.ok) return null
    const json = await res.json()
    return json.meta?.name || null
  } catch (_) {
    return null
  }
}

// Normalize a title for fuzzy matching: lowercase, strip non-alnum,
// collapse whitespace. "The Witcher: Season 2!" → "thewitcherseason2"
function normalizeTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

// Parse season + episode from a release filename.
// Supports: S01E02, s1e2, 1x02, 01x02, .102. (3-digit shorthand)
// Returns: { season, episode } or null
function parseSeasonEpisode(filename) {
  const f = String(filename || '')
  // SXXEYY most common
  let m = f.match(/\b[Ss](\d{1,2})[Ee](\d{1,3})\b/)
  if (m) return { season: Number(m[1]), episode: Number(m[2]) }
  // 1x02 / 01x02
  m = f.match(/\b(\d{1,2})x(\d{1,3})\b/)
  if (m) return { season: Number(m[1]), episode: Number(m[2]) }
  // .NNN. (e.g. .102. → S1E02) — only when season < 10
  m = f.match(/[.\-_\s](\d)(\d{2})[.\-_\s]/)
  if (m) return { season: Number(m[1]), episode: Number(m[2]) }
  return null
}

// Score how well a torrent matches our wanted target.
// Higher = better. 0 = no match.
function scoreTorrent(torrent, { titleNorm, season, episode, kind }) {
  const filename = torrent.filename || ''
  const fileNorm = normalizeTitle(filename)
  if (!fileNorm) return 0

  let score = 0

  // Title match — strong signal
  if (titleNorm && fileNorm.includes(titleNorm)) {
    score += 100
  } else if (titleNorm) {
    // Partial: try first 3 words / 12 chars
    const head = titleNorm.slice(0, 12)
    if (fileNorm.includes(head)) score += 40
    else return 0  // title doesn't match at all — skip
  }

  // For series: season + episode must match
  if (kind === 'series' && season != null && episode != null) {
    const se = parseSeasonEpisode(filename)
    if (!se) return 0  // can't determine SXEY → not a series file we want
    if (se.season === season && se.episode === episode) {
      score += 200  // perfect SE match
    } else {
      return 0  // wrong episode → reject
    }
  }

  // Prefer larger files (likely the actual video, not a sample/extras)
  const bytes = Number(torrent.bytes || 0)
  if (bytes > 500 * 1024 * 1024) score += 5   // >500MB
  if (bytes > 2 * 1024 * 1024 * 1024) score += 10  // >2GB (likely 1080p+)

  // Prefer recently-added torrents (user just opened the episode)
  if (torrent.added) {
    const ageMs = Date.now() - new Date(torrent.added).getTime()
    if (ageMs < 60_000) score += 50         // <1 min — almost certainly the current play
    else if (ageMs < 600_000) score += 25   // <10 min
    else if (ageMs < 3600_000) score += 10  // <1h
  }

  // Prefer torrents that successfully downloaded (RD caches show "downloaded")
  if (torrent.status === 'downloaded') score += 15

  return score
}

// Main entry: find the user's RD torrent matching this Stremio request.
// Returns { torrent, score } | null
async function findTorrentForImdb(token, { imdbId, season, episode, kind = 'series' }) {
  if (!token) return null

  // Fetch title from Cinemeta in parallel with torrent list
  const titlePromise = kind === 'series' ? getSeriesTitle(imdbId) : getMovieTitle(imdbId)
  const torrentsPromise = realdebrid.listTorrents(token, { limit: 50 })

  let title, torrents
  try {
    ;[title, torrents] = await Promise.all([titlePromise, torrentsPromise])
  } catch (err) {
    return { error: `lookup_failed: ${err.message}` }
  }

  if (!Array.isArray(torrents) || torrents.length === 0) {
    return { error: 'no_torrents', title }
  }

  const titleNorm = normalizeTitle(title || imdbId)

  // Score every torrent, pick the best
  const scored = torrents
    .map(t => ({ torrent: t, score: scoreTorrent(t, { titleNorm, season, episode, kind }) }))
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)

  if (scored.length === 0) {
    return { error: 'no_match', title, candidatesChecked: torrents.length }
  }

  const best = scored[0]
  return { torrent: best.torrent, score: best.score, title, candidatesChecked: torrents.length, runnerUp: scored[1]?.score || 0 }
}

module.exports = {
  findTorrentForImdb,
  getSeriesTitle,
  getMovieTitle,
  scoreTorrent,
  parseSeasonEpisode,
  normalizeTitle,
}
