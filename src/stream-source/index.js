'use strict'

// Stream-source dispatcher: tries each enabled source in order, returns
// the first non-empty result. Same pattern as the subtitle dispatcher.
//
// Why we need this: Torrentio (the default community indexer) blocks
// Render's IP range at the Cloudflare layer. Users configure MediaFusion
// (or Comet, etc.) as a personal stream source — we hit their config'd
// URL which is keyed to their session, bypassing the IP block.
//
// Dispatcher tries MediaFusion first when configured, falls through to
// Torrentio as a fallback (handy for self-hosted deploys where Torrentio
// isn't blocked).

const torrentio = require('./torrentio')
const mediafusion = require('./mediafusion')

// Build a dispatcher closure over user config. Caller passes in
// userConfig (the resolved config object), we read the relevant
// stream-source settings from it.
//
// Priority order: aiostreams → mediafusion → torrentio.
// Rationale: AIOStreams typically aggregates multiple sources internally
// (Torrentio + Comet + MediaFusion + others), so it has broader
// coverage. MediaFusion is the next-best dedicated source. Torrentio
// remains as a fallback that's effective only off-Render (Cloudflare
// blocks Render's IP range from the public Torrentio endpoint).
function buildDispatcher(userConfig) {
  // Read each manifest URL with a fallback to the realDebrid flat field
  // (where the configure UI initially writes it). The mirror at save
  // time SHOULD copy these into streamSources.*, but the fallback path
  // protects against old install URLs (encrypted tokens minted before
  // the AIOStreams mirror fix) — old tokens still only carry the URL
  // in realDebrid, not in streamSources.
  const aioManifestUrl = userConfig.streamSources?.aiostreams?.manifestUrl
    || userConfig.realDebrid?.aiostreamsManifestUrl
    || null
  const mfManifestUrl = userConfig.streamSources?.mediafusion?.manifestUrl
    || userConfig.realDebrid?.mediafusionManifestUrl
    || null
  const enableTorrentio = userConfig.streamSources?.torrentio?.enabled !== false  // default true

  async function probeStreams({ type, imdbId, season, episode }) {
    const opts = { type, imdbId, season, episode }
    const tried = []
    // Diagnostic: surface to /errors so we can see EXACTLY which sources
    // the dispatcher considered enabled per request. Matches whether the
    // user's diag endpoint claim of "AIO URL is in the token" aligns
    // with what the dispatcher is actually reading per request.
    try {
      require('../error-log').recordInfo('dispatch-init',
        `dispatcher built for ${type} ${imdbId}: aio=${aioManifestUrl ? 'YES (' + (new URL(aioManifestUrl).host) + ')' : 'no'}, mf=${mfManifestUrl ? 'YES (' + (new URL(mfManifestUrl).host) + ')' : 'no'}, torrentio=${enableTorrentio}`,
        {
          imdbId,
          aioConfigured: !!aioManifestUrl,
          mfConfigured: !!mfManifestUrl,
          torrentioEnabled: enableTorrentio,
        })
    } catch (_) {}

    // Filter out placeholder/error-marker streams returned by free
    // elfhosted-tier addons when their upstream sources are rate-limited.
    // Example: AIOStreams sometimes returns a single fake stream with
    // filename "AIOStreams public rate-limit exceeded 🐢" (sd, no infoHash)
    // instead of a real torrent list. Counting it as a valid hit would
    // make the dispatcher SKIP fallback sources (MF, Torrentio) even
    // though we got no usable stream.
    function isPlaceholderStream(s) {
      const name = String(s?.filename || s?.releaseName || '').toLowerCase()
      if (!name) return false
      return /(🐢|rate.?limit|exceeded|no streams found|public.+limit)/i.test(name)
    }
    function realStreams(arr) {
      if (!Array.isArray(arr)) return []
      return arr.filter(s => !isPlaceholderStream(s))
    }

    // 1. AIOStreams — broadest coverage when configured
    if (aioManifestUrl) {
      const r = await mediafusion.probeStreams({ ...opts, manifestUrl: aioManifestUrl })
      const valid = realStreams(r.streams)
      tried.push({
        source: 'aiostreams', host: r.host, reason: r.reason,
        count: r.streams.length, validCount: valid.length,
        ...(r.streams.length > valid.length ? { skipped: 'placeholder/rate-limit markers' } : {}),
      })
      if (valid.length > 0) return { ...r, streams: valid, sourceUsed: 'aiostreams', tried }
    }

    // 2. MediaFusion — direct option for users who set it up specifically
    if (mfManifestUrl) {
      const r = await mediafusion.probeStreams({ ...opts, manifestUrl: mfManifestUrl })
      const valid = realStreams(r.streams)
      tried.push({
        source: 'mediafusion', host: r.host, reason: r.reason,
        count: r.streams.length, validCount: valid.length,
        ...(r.streams.length > valid.length ? { skipped: 'placeholder/rate-limit markers' } : {}),
      })
      if (valid.length > 0) return { ...r, streams: valid, sourceUsed: 'mediafusion', tried }
    }

    // 3. Torrentio fallback — works on self-hosted / non-Render deploys
    if (enableTorrentio) {
      const r = await torrentio.probeStreams(opts)
      const valid = realStreams(r.streams)
      tried.push({
        source: 'torrentio', reason: r.reason,
        count: r.streams.length, validCount: valid.length,
      })
      if (valid.length > 0) return { ...r, streams: valid, sourceUsed: 'torrentio', tried }
    }

    return { streams: [], reason: 'all_sources_empty', tried }
  }

  return {
    probeStreams,
    enabled: {
      aiostreams: !!aioManifestUrl,
      mediafusion: !!mfManifestUrl,
      torrentio: enableTorrentio,
    },
  }
}

module.exports = {
  buildDispatcher,
  torrentio,
  mediafusion,
}
