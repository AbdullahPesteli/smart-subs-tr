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
function buildDispatcher(userConfig) {
  const mfManifestUrl = userConfig.streamSources?.mediafusion?.manifestUrl
    || userConfig.realDebrid?.mediafusionManifestUrl
    || null
  const enableTorrentio = userConfig.streamSources?.torrentio?.enabled !== false  // default true

  async function probeStreams({ type, imdbId, season, episode }) {
    const opts = { type, imdbId, season, episode }
    const tried = []

    // Try MediaFusion first if configured (user opted in by giving us
    // their manifest URL, so they likely have RD/debrid set up there too)
    if (mfManifestUrl) {
      const r = await mediafusion.probeStreams({ ...opts, manifestUrl: mfManifestUrl })
      tried.push({ source: 'mediafusion', host: r.host, reason: r.reason, count: r.streams.length })
      if (r.streams.length > 0) return { ...r, sourceUsed: 'mediafusion', tried }
    }

    // Torrentio fallback — works on self-hosted / non-Render deploys
    if (enableTorrentio) {
      const r = await torrentio.probeStreams(opts)
      tried.push({ source: 'torrentio', reason: r.reason, count: r.streams.length })
      if (r.streams.length > 0) return { ...r, sourceUsed: 'torrentio', tried }
    }

    return { streams: [], reason: 'all_sources_empty', tried }
  }

  return {
    probeStreams,
    enabled: {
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
