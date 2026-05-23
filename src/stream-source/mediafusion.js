'use strict'

// MediaFusion stream-source probe.
//
// MediaFusion is a community Stremio addon (mediafusion.elfhosted.com or
// self-hosted) that aggregates BitTorrent + debrid streams. Unlike
// Torrentio's bare URL (which Cloudflare blocks from Render's IP range),
// users install MediaFusion with a personal config URL — we hit THAT URL
// instead of the public Torrentio endpoint, avoiding the IP block.
//
// User flow:
//   1. User installs MediaFusion (web configurator at /configure)
//   2. They get a personal manifest URL like:
//      https://mediafusion.elfhosted.com/D-eyJ.../manifest.json
//   3. They paste it into our Real-Debrid card
//   4. We use it for stream queries: /D-eyJ.../stream/series/{id}.json
//
// We don't store the manifest URL plaintext server-side — it travels in
// the encrypted token bundle alongside the RD API token. The URL may
// contain the user's debrid token, so treat it as a credential.
//
// API: probeStreams({ manifestUrl, type, imdbId, season?, episode? })
//   -> { streams: [normalized], reason }
//
// Normalized stream object matches torrentio.js shape so the addon
// handler doesn't need to know which source it came from:
//   { filename, releaseName, infoHash, quality, source, sources[] }

const { safeFetch } = require('../safe-fetch')

const DEFAULT_TIMEOUT_MS = 15_000  // MediaFusion can be slow on cold cache

// Same quality lookup as torrentio.js so downstream code is consistent.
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

// Derive the stream-endpoint URL from the user's manifest URL.
// Manifest: https://mediafusion.elfhosted.com/D-eyJ.../manifest.json
// Stream:   https://mediafusion.elfhosted.com/D-eyJ.../stream/{type}/{id}.json
function deriveStreamUrl(manifestUrl, type, id) {
  if (!manifestUrl || typeof manifestUrl !== 'string') return null
  // Strip trailing /manifest.json (or /manifest.json?query)
  const base = manifestUrl.replace(/\/manifest\.json(\?.*)?$/, '')
  return `${base}/stream/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`
}

// Validate a MediaFusion manifest URL roughly — must be HTTPS and end
// with /manifest.json. Strict enough to catch typos, permissive enough
// to allow self-hosted instances on arbitrary domains.
function isValidManifestUrl(url) {
  if (!url || typeof url !== 'string') return false
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:') return false
    if (!u.pathname.endsWith('/manifest.json')) return false
    return true
  } catch (_) {
    return false
  }
}

// Probe MediaFusion for streams for a given imdb id. Returns
// {streams, reason} just like torrentio.probeStreams so callers can
// switch backends transparently.
async function probeStreams({ manifestUrl, type, imdbId, season, episode }) {
  if (!isValidManifestUrl(manifestUrl)) {
    return { streams: [], reason: 'invalid_manifest_url' }
  }
  if (!type || !imdbId) return { streams: [], reason: 'missing_args' }
  const id = type === 'series' && season != null && episode != null
    ? `${imdbId}:${season}:${episode}`
    : imdbId
  const url = deriveStreamUrl(manifestUrl, type, id)
  if (!url) return { streams: [], reason: 'derive_url_failed' }

  // Parse host from manifest URL → add to safe-fetch allowlist on the
  // fly via the allowAnyPublicHost flag (we can't know all possible
  // self-hosted MediaFusion domains up-front).
  let host
  try { host = new URL(url).hostname }
  catch { return { streams: [], reason: 'invalid_url' } }

  let res, json
  try {
    res = await safeFetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'SmartSubsTR/1.1.0 (MediaFusion probe)',
      },
    }, { provider: 'mediafusion', timeoutMs: DEFAULT_TIMEOUT_MS, allowAnyPublicHost: true })
  } catch (err) {
    return { streams: [], reason: `network: ${err.message}`, host }
  }

  if (!res.ok) return { streams: [], reason: `http_${res.status}`, host }

  try {
    json = await res.json()
  } catch (err) {
    return { streams: [], reason: `parse: ${err.message}`, host }
  }

  const raw = Array.isArray(json?.streams) ? json.streams : []
  if (raw.length === 0) return { streams: [], reason: 'no_streams', host }

  // Normalize. MediaFusion's response shape is similar to Torrentio:
  //   { name, description (or title), infoHash, fileIdx, behaviorHints.filename, sources[] }
  // The `description` field carries the multi-line metadata blob
  // (release name + seeders/size + tracker hints).
  const normalized = raw.map(s => {
    // MediaFusion can use either `description` (newer) or `title` (older).
    const descRaw = s.description || s.title || ''
    const descLines = String(descRaw).split('\n').map(l => l.trim()).filter(Boolean)
    const filename = s.behaviorHints?.filename || descLines[0] || ''
    const releaseName = filename.replace(/\.(mkv|mp4|avi|m4v|webm)$/i, '')
    return {
      filename,
      releaseName,
      infoHash: s.infoHash || null,
      fileIdx: s.fileIdx != null ? Number(s.fileIdx) : null,
      quality: detectQuality(filename),
      source: s.name || 'MediaFusion',
      meta: descLines[1] || '',
      flags: descLines.slice(2),
      sources: Array.isArray(s.sources) ? s.sources : [],
      // MediaFusion may already provide a direct URL (RD-resolved) in
      // the stream object — when it does, we can skip the addMagnet
      // step entirely and go straight to Range-fetching the video.
      directUrl: s.url || null,
    }
  }).filter(s => s.filename || s.directUrl)

  normalized.sort((a, b) => (QUALITY_SCORE[b.quality] || 0) - (QUALITY_SCORE[a.quality] || 0))

  return { streams: normalized, reason: null, totalRaw: raw.length, host }
}

module.exports = {
  probeStreams,
  isValidManifestUrl,
  deriveStreamUrl,
  detectQuality,
}
