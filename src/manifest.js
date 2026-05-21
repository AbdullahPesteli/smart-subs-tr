'use strict'

// Build the Stremio manifest. We have two flavors:
//   - unconfigured: served at GET /manifest.json. Stremio shows "Configure"
//     button → /configure. We do NOT advertise the subtitles resource here
//     because without keys we can't translate; this prevents Stremio from
//     wasting requests on us before the user installs the configured URL.
//   - configured: served at GET /{encodedConfig}/manifest.json. Includes
//     subtitles resource and a per-user description suffix.

const BASE_MANIFEST = Object.freeze({
  id: 'com.smartsubs.tr',
  version: '1.0.0',
  name: 'SmartSubs TR',
  description: 'AI-translated Turkish subtitles. Mobile-first, single-request, fully translated response.',
  logo: null, // filled per-request from BASE_URL
  background: null,
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: [],
})

function buildUnconfiguredManifest(baseUrl) {
  return {
    ...BASE_MANIFEST,
    description: BASE_MANIFEST.description + ' Configure with your own Gemini & OpenSubtitles keys.',
    resources: [], // explicitly no resources until configured
    behaviorHints: {
      configurable: true,
      configurationRequired: true,
    },
  }
}

function buildConfiguredManifest(cfg, baseUrl) {
  const target = (cfg.targetLang || 'tr').toUpperCase()
  const model = cfg.geminiModel || 'gemini-3.1-flash-lite'
  return {
    ...BASE_MANIFEST,
    name: `SmartSubs ${target}`,
    description:
      `AI-translated ${target} subtitles via ${model}. Mobile-first, single-request, fully translated response.`,
    resources: ['subtitles'],
    behaviorHints: {
      configurable: true,
      configurationRequired: false,
    },
  }
}

module.exports = {
  BASE_MANIFEST,
  buildUnconfiguredManifest,
  buildConfiguredManifest,
}
