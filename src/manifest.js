'use strict'

// Build the Stremio manifest. We have two flavors:
//   - unconfigured: served at GET /manifest.json. Stremio shows "Configure"
//     button → /configure. We do NOT advertise the subtitles resource here
//     because without keys we can't translate; this prevents Stremio from
//     wasting requests on us before the user installs the configured URL.
//   - configured: served at GET /{encodedConfig}/manifest.json. Includes
//     subtitles resource and a per-user description suffix.

// Bump this with every meaningful change. Stremio uses the version field
// to detect "addon updated"; bumping forces a manifest refresh on clients.
// Bumping rules: PATCH for bug fixes, MINOR for new features/UI changes,
// MAJOR for breaking config-schema changes.
const VERSION = '1.3.0'

// Manifest ID is permanent — `com.smartsubs.tr` matches what existing
// Stremio installs already have stored. Changing it would orphan every
// existing install. The display name (rebranded to "Submarine" per
// design canon) is what users actually see in their addon list.
const BASE_MANIFEST = Object.freeze({
  id: 'com.smartsubs.tr',
  version: VERSION,
  name: 'Submarine',
  description: 'AI-translated subtitles for film & TV. Mobile-first, single-request, fully translated response.',
  logo: null, // filled per-request from baseUrl in build* functions below
  background: null,
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: [],
})

// Append /logo.png to whatever base URL the server received the request
// on (Render auto-detects via X-Forwarded-Host, local dev gets the bind
// address). Returning an absolute URL is required by Stremio — relative
// paths in the manifest are not resolved against the manifest origin.
//
// PNG (not SVG): Stremio iOS rejects SVG manifest logos with a misleading
// "Trakt request failed: data isn't in the correct format" NSError when
// the user tries to install/refresh the addon. PNG works on every client.
function logoUrl(baseUrl) {
  return baseUrl ? `${baseUrl.replace(/\/+$/, '')}/logo.png` : null
}

function buildUnconfiguredManifest(baseUrl) {
  return {
    ...BASE_MANIFEST,
    logo: logoUrl(baseUrl),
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
    logo: logoUrl(baseUrl),
    // Display name kept short: just "Submarine". Why no "· TR"?
    //
    // Omni iOS player overrides our per-entry `name` field with its own
    // template: "Subtitle (<manifest.name> • <ISO 639-2/B lang>)". So
    // when manifest.name was "Submarine · TR" and lang was "tur", Omni
    // rendered "Subtitle (Submarine · TR • TR)" — TR shown TWICE, and
    // the long " · TR" segment force-wraps to a new line in Omni's
    // tight picker UI. Users see 3 subtle different-source TR entries
    // all rendered as visually-identical "Subtitle (Submarine • TR)"
    // blocks, can't tell them apart.
    //
    // Shortening to just "Submarine" lets Omni render "Subtitle
    // (Submarine • TR)" cleanly on one line, no redundancy. The target
    // language is now signaled solely by the lang code (tur), as the
    // Stremio addon spec intends.
    name: 'Submarine',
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
  VERSION,
  BASE_MANIFEST,
  buildUnconfiguredManifest,
  buildConfiguredManifest,
}
