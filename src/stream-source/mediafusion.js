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

// Validate a Stremio addon manifest URL by fetching it and checking
// shape. Returns { ok, addonName, version, types[], resources[], error }.
// Used by the /api/test-stream-source endpoint so the configure UI can
// give the user a real "✓ AIOStreams · 5 streams for Inception" status
// before they save. Generic — works for any Stremio addon (AIOStreams,
// MediaFusion, Comet, custom self-hosted) since they all conform to the
// same /manifest.json contract.
async function probeManifest(manifestUrl) {
  if (!isValidManifestUrl(manifestUrl)) {
    return { ok: false, error: 'Geçersiz manifest URL — /manifest.json ile bitmeli (HTTPS)' }
  }
  let host
  try { host = new URL(manifestUrl).hostname }
  catch { return { ok: false, error: 'URL parse hatası' } }

  try {
    const res = await safeFetch(manifestUrl, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'SmartSubsTR/1.1.0 (manifest probe)',
      },
    }, { provider: 'mediafusion', timeoutMs: DEFAULT_TIMEOUT_MS, allowAnyPublicHost: true })
    if (!res.ok) {
      return { ok: false, error: `Manifest HTTP ${res.status}`, host }
    }
    const json = await res.json()
    if (!json || typeof json !== 'object' || !json.id) {
      return { ok: false, error: 'Geçerli Stremio manifest değil (id alanı yok)', host }
    }
    const types = Array.isArray(json.types) ? json.types : []
    const resources = Array.isArray(json.resources)
      ? json.resources.map(r => typeof r === 'string' ? r : r?.name).filter(Boolean)
      : []
    return {
      ok: true,
      addonName: json.name || 'Stremio addon',
      version: json.version || '?',
      types,
      resources,
      hasStreams: resources.includes('stream') || resources.includes('streams'),
      host,
    }
  } catch (err) {
    return { ok: false, error: `Network: ${err.message}`, host }
  }
}

// Test a stream-source manifest end-to-end: validate manifest, then fire
// a stream probe for a universal test fixture (Inception, tt1375666 —
// universally cached/indexed across stream sources). Returns a single
// pass/fail status plus a count for the configure UI.
async function testStreamSource(manifestUrl) {
  const m = await probeManifest(manifestUrl)
  if (!m.ok) return { ok: false, message: m.error || 'Manifest doğrulanamadı' }
  if (!m.hasStreams) {
    return { ok: false, message: `${m.addonName}: 'stream' resource yok — bu addon stream döndürmüyor` }
  }
  const TEST_IMDB = 'tt1375666'  // Inception
  const probe = await probeStreams({ manifestUrl, type: 'movie', imdbId: TEST_IMDB })
  if (probe.streams.length === 0) {
    return {
      ok: false,
      message: `${m.addonName} manifest OK ama Inception (${TEST_IMDB}) için stream dönmedi — token süresi dolmuş olabilir (${probe.reason || 'unknown'})`,
    }
  }
  const qualities = [...new Set(probe.streams.map(s => s.quality))].slice(0, 4).join(', ')
  return {
    ok: true,
    message: `${m.addonName} v${m.version} · Inception için ${probe.streams.length} stream (${qualities || 'mixed'})`,
    addonName: m.addonName,
    streamCount: probe.streams.length,
    host: m.host,
  }
}

module.exports = {
  probeStreams,
  isValidManifestUrl,
  deriveStreamUrl,
  detectQuality,
  probeManifest,
  testStreamSource,
}
