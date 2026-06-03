'use strict'

// User config is base64url-encoded JSON in the manifest URL path:
//   https://addon.com/{config}/manifest.json
// This keeps the server stateless — each user's API keys travel with their
// install URL, never persisted on our side.

const DEFAULTS = Object.freeze({
  // Translation (Gemini is the only one wired up — see TRANSLATION_PROVIDERS
  // in public/configure.html for the planned roadmap).
  geminiKeys: [],
  geminiModel: 'gemini-3.1-flash-lite',

  // Subtitle source: OpenSubtitles
  // - V3: use Stremio's official proxy (no key required)
  // - apikey: use the user's own consumer key
  opensubtitlesV3: true,
  opensubtitlesKey: '',
  opensubtitlesUserAgent: '',
  opensubtitlesAuth: null,

  // Languages
  targetLang: 'tr',
  sourceLang: 'en',

  // Performance
  batchSize: 50,
  maxParallelBatches: 5,

  // Output behavior
  hideSDH: true,
  forceSrtOutput: true,

  // Day 2 fast-path: probe Torrentio for the top release filename of
  // each requested imdb id, pass it to subtitle providers as a hint
  // so they prefer release-matched subs. Default ON — adds ~500ms
  // first-time latency per imdb id but kills the sync mismatch problem
  // for the ~80% of cases where Torrentio returns a popular release
  // matching what the user is watching. Opt-out for users on flaky
  // connections.
  releaseNameMatch: true,

  // Strict release-match — when ON, subtitle providers must report
  // releaseMatched=true for a result to be accepted; otherwise drop
  // (potentially 0 results, but guaranteed perfect sync). Trade-off:
  // fewer fallback hits but no sync drift. Opt-in for power users who
  // already have multiple subtitle addons and want THIS one for sync
  // accuracy only. Default OFF — preserve fallback-rich behavior.
  releaseMatchStrict: false,

  // Auto-prewarm the NEXT episode's EMBED (not just catalog). Heavy: streams
  // ~1GB from RD per episode, so it's OFF by default to protect small/free
  // hosts (bandwidth + memory). Power users on capable networks can enable
  // it for instant next-episode embed subs while binge-watching. Gated at
  // runtime: only fires when no other extraction is in flight (avoid
  // concurrent-extraction OOM) and the next episode is already in RD.
  autoPrewarmEmbed: false,

  // Real-Debrid integration for embedded subtitle extraction. When the
  // user has a Real-Debrid Premium account, we can fetch the actual video
  // file's first ~200KB via Range request, parse the MKV container, and
  // extract any embedded subtitle track. Solves the sync/offset problem
  // because the embedded sub is, by definition, perfectly synced with
  // the file the user is watching.
  //
  // Token format: 52-char hex string from real-debrid.com/apitoken. We
  // never persist it server-side — it travels in the base64-encoded
  // config URL like any other credential.
  realDebrid: {
    enabled: false,
    token: '',
    // Strategy when no embedded sub track is available:
    //   'fallback' — fall through to existing imdb-based subtitle lookup
    //   'never'   — disable RD integration, use imdb-based always
    //   'only'    — RD only, no fallback (strict mode, may return empty)
    mode: 'fallback',
    // User's MediaFusion personal manifest URL (used as Torrentio
    // alternative since Cloudflare blocks Render IPs from public
    // Torrentio). Example:
    //   https://mediafusion.elfhosted.com/D-eyJ.../manifest.json
    // The URL contains the user's debrid token — treat as a credential.
    // Empty string disables MediaFusion path; addon falls back to
    // Torrentio (works on self-hosted, won't on Render).
    mediafusionManifestUrl: '',
  },

  // Max MKV file size (in GB) we'll attempt to extract embedded subs
  // from. Above this, runEmbedExtraction declines with reason='too_large'
  // and surfaces a labeled placeholder ("MKV çok büyük") in the picker
  // instead of silently spinning for 10+ min. 4 GB covers virtually all
  // anime BD-1080p HEVC encodes (OZR/Tigole-class, 2-3.5GB/episode) plus
  // most modern WEB-DL/BluRay TV episodes and films. UHD REMUX (10-80GB)
  // is explicitly out of scope — would always exceed extraction timeout.
  // Range: 0.5 – 50 GB (user-raisable; large files just risk the extraction
  // timeout, not OOM — the matroska parser streams). Default: 4 GB.
  embedMaxGB: 4,

  // Stream-source provider preferences. Dispatcher tries enabled sources
  // in priority order (aiostreams → mediafusion → torrentio); first
  // non-empty result wins. All Stremio addons share the same protocol
  // (/stream/{type}/{id}.json → {streams[]}) so the underlying probe is
  // generic — the per-source split here is just for ordering + per-source
  // enable/disable + per-source manifest URLs (which embed the user's
  // debrid token, treated as credentials).
  //
  // AIOStreams is typically broader-coverage (it itself aggregates
  // Torrentio + Comet + MediaFusion + others internally) so we try it
  // first when configured. MediaFusion as a direct option for users who
  // only have it set up. Torrentio as the unauthenticated fallback that
  // happens to be Cloudflare-blocked from Render's IP range.
  streamSources: {
    aiostreams: { enabled: false, manifestUrl: '' },
    mediafusion: { enabled: false, manifestUrl: '' },
    torrentio: { enabled: true },
  },

  // Full provider state from the configure UI (Phase 2 wiring will read
  // from here). For V1 we only consume the flat keys above.
  _providers: null,
})

const SCHEMA_VERSION = 1

function applyDefaults(partial) {
  return { ...DEFAULTS, ...(partial || {}), _v: SCHEMA_VERSION }
}

function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function base64UrlDecode(s) {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + pad
  return Buffer.from(b64, 'base64').toString('utf8')
}

function encodeConfig(cfg) {
  const full = applyDefaults(cfg)
  return base64UrlEncode(JSON.stringify(full))
}

function decodeConfig(encoded) {
  if (!encoded || typeof encoded !== 'string') return applyDefaults({})
  try {
    const json = base64UrlDecode(encoded)
    const parsed = JSON.parse(json)
    return applyDefaults(parsed)
  } catch (err) {
    const wrapped = new Error('Invalid config: ' + err.message)
    wrapped.code = 'CONFIG_INVALID'
    throw wrapped
  }
}

function validateForRuntime(cfg) {
  const errors = []

  // New-style: read _providers.translation; valid if ANY translation
  // provider is enabled and has the credentials it needs.
  const tx = cfg._providers?.translation || {}
  const hasAnyEnabledTx = Object.entries(tx).some(([id, slot]) => {
    if (!slot?.enabled) return false
    if (id === 'gtranslate') return true // no key required
    if (id === 'gemini') return (slot.apiKeys || []).some(Boolean)
    if (id === 'cloudflare') return !!slot.apiKey && !!slot.accountId
    return !!slot.apiKey
  })

  // Legacy: flat geminiKeys still counts as a valid configuration.
  const legacyGeminiKeys = Array.isArray(cfg.geminiKeys) ? cfg.geminiKeys.filter(Boolean) : []
  // NOTE: a missing translation provider is NO LONGER a hard error. Google
  // Translate (gtranslate) is the universal keyless FLOOR in the dispatcher
  // (translation/index.js), so EVERY config — including a brand-new blank
  // token — can always translate. Gemini/DeepL/etc. only upgrade quality.
  // We therefore never push a "no translation provider" error here, which is
  // what previously left blank installs stuck at addon.ready=false →
  // "Config invalid — no providers ready" → silently empty. hasAnyEnabledTx /
  // legacyGeminiKeys still inform best-provider selection elsewhere.
  void hasAnyEnabledTx

  if (!cfg.targetLang) errors.push('No target language configured')

  return {
    ok: errors.length === 0,
    errors,
    normalizedKeys: legacyGeminiKeys,
  }
}

// Mask a key for logging — keep first 6 + last 4
function maskKey(k) {
  if (!k || typeof k !== 'string') return '(empty)'
  if (k.length <= 10) return k.slice(0, 2) + '***'
  return `${k.slice(0, 6)}…${k.slice(-4)}`
}

module.exports = {
  DEFAULTS,
  SCHEMA_VERSION,
  applyDefaults,
  encodeConfig,
  decodeConfig,
  validateForRuntime,
  maskKey,
  base64UrlEncode,
  base64UrlDecode,
}
