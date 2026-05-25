'use strict'

// Torrentio stream-source probe.
//
// Torrentio is a popular Stremio addon (https://torrentio.strem.fun)
// that maps imdb ids to BitTorrent streams. We don't WATCH from it —
// we just need ONE piece of information: the filename of the top
// release for this imdb id (e.g. "Hells.Paradise.S01E07.1080p.WEB-DL.
// x264-NTb.mkv"). That filename then becomes a release-name hint we
// pass to OpenSubtitles / SubDL / Wyzie subtitle searches, which lets
// them return release-matched subtitles instead of generic-popular
// ones — slashing the "sub doesn't sync with my file" problem.
//
// We DO NOT depend on the user having Real-Debrid for this path; the
// fast/cheap fallback works for any user.
//
// API:
//   probeStreams({ type, imdbId, season?, episode? })
//     -> { streams: [{ filename, releaseName, infoHash, quality, source }], ... }
//
// Each stream object is normalized to what our subtitle dispatcher
// can consume:
//   - filename: full filename string (the thing OpenSubtitles wants for hash-less release matching)
//   - releaseName: filename with the extension stripped (also a useful hint)
//   - infoHash: 40-char hex (for later RD integration in Day 3)
//   - quality: "1080p"/"720p"/"4k"/etc. (best-effort parse from filename)
//   - source: "Torrentio (NyaaSi)" etc. — for logging/debugging
//
// Streams are sorted by quality (1080p > 720p > 480p) so the first
// element is usually the user's likely-picked release. If you want
// the absolute top quality you can pass {minQuality:'1080p'}.

const { safeFetch } = require('../safe-fetch')

const BASE = 'https://torrentio.strem.fun'
const DEFAULT_TIMEOUT_MS = 12_000

// Quality scoring — bigger = better. Drives the sort.
const QUALITY_SCORE = {
  '4k': 100, '2160p': 100,
  '1440p': 80,
  '1080p': 70,
  '720p': 50,
  '480p': 30,
  'sd': 10,
}

function detectQuality(filename) {
  const f = String(filename || '').toLowerCase()
  if (/\b(2160p|4k|uhd)\b/.test(f)) return '4k'
  if (/\b1440p\b/.test(f)) return '1440p'
  if (/\b1080p\b/.test(f)) return '1080p'
  if (/\b720p\b/.test(f)) return '720p'
  if (/\b480p\b/.test(f)) return '480p'
  return 'sd'
}

// Parse Torrentio's "title" field, which is multi-line:
//   line 0: release filename or descriptor
//   line 1: "👤 seeders 💾 size ⚙️ tracker"
//   line 2+: extra metadata (Multi Audio, Multi Subs, etc.)
function parseTitleLines(title) {
  const lines = String(title || '').split('\n').map(l => l.trim()).filter(Boolean)
  return {
    rawFilename: lines[0] || '',
    meta: lines[1] || '',
    flags: lines.slice(2),
  }
}

// Probe Torrentio for streams. Returns the top normalized streams,
// sorted by quality desc. Failures (network, 4xx, empty) all return
// { streams: [], reason } — the caller decides whether to fall back.
async function probeStreams({ type, imdbId, season, episode }) {
  if (!type || !imdbId) return { streams: [], reason: 'missing_args' }
  const id = type === 'series' && season != null && episode != null
    ? `${imdbId}:${season}:${episode}`
    : imdbId
  const url = `${BASE}/stream/${type}/${encodeURIComponent(id)}.json`

  let res, json
  try {
    res = await safeFetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'SmartSubsTR/1.2.0 (Torrentio probe)',
      },
    }, { provider: 'torrentio', timeoutMs: DEFAULT_TIMEOUT_MS })
  } catch (err) {
    return { streams: [], reason: `network: ${err.message}` }
  }

  if (!res.ok) return { streams: [], reason: `http_${res.status}` }

  try {
    json = await res.json()
  } catch (err) {
    return { streams: [], reason: `parse: ${err.message}` }
  }

  const raw = Array.isArray(json?.streams) ? json.streams : []
  if (raw.length === 0) return { streams: [], reason: 'no_streams' }

  // Normalize each stream. Torrentio's behaviorHints.filename is the
  // most reliable source; fall back to first line of title.
  const normalized = raw.map(s => {
    const titleParts = parseTitleLines(s.title)
    const filename = s.behaviorHints?.filename || titleParts.rawFilename || ''
    const releaseName = filename.replace(/\.(mkv|mp4|avi|m4v|webm)$/i, '')
    return {
      filename,
      releaseName,
      infoHash: s.infoHash || null,
      fileIdx: s.fileIdx != null ? Number(s.fileIdx) : null,
      quality: detectQuality(filename),
      source: s.name || 'Torrentio',
      meta: titleParts.meta,
      flags: titleParts.flags,
      sources: Array.isArray(s.sources) ? s.sources : [],
    }
  }).filter(s => s.filename)  // drop streams with no usable filename

  // Sort by quality desc (best first); preserve insertion order within ties.
  normalized.sort((a, b) => (QUALITY_SCORE[b.quality] || 0) - (QUALITY_SCORE[a.quality] || 0))

  return { streams: normalized, reason: null, totalRaw: raw.length }
}

// Build a magnet URI from Torrentio's infoHash + sources array (used by
// Day 3 RD plumbing). Tracker hints are essential for cold (non-cached)
// torrents — without them, addMagnet may hang waiting for peer discovery.
function buildMagnet(stream) {
  if (!stream?.infoHash) return null
  const trackers = (stream.sources || [])
    .filter(s => typeof s === 'string' && s.startsWith('tracker:'))
    .map(s => s.slice('tracker:'.length))
  const params = ['xt=urn:btih:' + stream.infoHash]
  if (stream.filename) params.push('dn=' + encodeURIComponent(stream.filename))
  for (const t of trackers) params.push('tr=' + encodeURIComponent(t))
  return 'magnet:?' + params.join('&')
}

module.exports = {
  probeStreams,
  buildMagnet,
  detectQuality,
  parseTitleLines,
  BASE,
}
