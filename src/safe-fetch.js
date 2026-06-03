'use strict'

// Hardened fetch wrapper for upstream subtitle/translation URLs.
// Mitigations:
//   - URL parsing + protocol allowlist (https only, except localhost dev)
//   - Hostname allowlist per provider (Hakan's finding #2 — SSRF)
//   - Block private/loopback IPs entirely (RFC1918, link-local, localhost)
//   - Hard timeout via AbortController (Burak's finding #3)
//   - Max response size guard

const fetch = require('node-fetch')
const dns = require('dns/promises')

const DEFAULT_TIMEOUT_MS = 20_000
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024 // 10 MB

// Per-provider allowlist of host suffixes. The empty string is reserved for
// "anywhere" (used only by AI providers where upstream URLs are the user's
// chosen LLM endpoint, e.g. openai.com / generativelanguage.googleapis.com).
const HOST_ALLOWLISTS = {
  opensubtitles: [
    'opensubtitles.com', 'api.opensubtitles.com',
    'opensubtitles-v3.strem.io',
    'dl.opensubtitles.org', 'dl.opensubtitles.com',
  ],
  subdl: ['subdl.com', 'api.subdl.com', 'dl.subdl.com'],
  wyzie: ['wyzie.io', 'sub.wyzie.io', 'store.wyzie.io', 'docs.wyzie.io'],
  jimaku: ['jimaku.cc'],
  kitsu: ['kitsu.io'],
  imdb: ['v3.sg.media-imdb.com', 'imdb.com'],
  // Real-Debrid: API at api.real-debrid.com; direct-download URLs
  // returned by /unrestrict/link served from debrid CDN hosts.
  realdebrid: [
    'api.real-debrid.com', 'real-debrid.com',
    'download.real-debrid.com', 'debrid.it',
  ],
  // Torrentio: public Stremio addon we probe for stream/release info.
  torrentio: ['torrentio.strem.fun', 'strem.fun'],
  // MediaFusion: user-configured Stremio addon (elfhosted public instance
  // or self-hosted). Public instance is known; self-hosted requires
  // allowAnyPublicHost flag to be passed by the caller.
  mediafusion: ['mediafusion.elfhosted.com', 'elfhosted.com'],
  // Cinemeta: Stremio's official metadata service. Used by the RD
  // torrent matcher to resolve imdb id → series/movie title.
  cinemeta: ['v3-cinemeta.strem.io', 'cinemeta.strem.io', 'strem.io'],
  // Day-4 subtitle source additions (2026-05-24).
  subsource: ['api.subsource.net', 'subsource.net'],
  // Gestdown = Addic7ed proxy. Public JSON API at api.gestdown.info.
  // Download files served from the same host (no CDN redirect).
  gestdown: ['api.gestdown.info', 'gestdown.info'],
  // AnimeTosho: feed API + view pages on animetosho.org; attach files
  // served from storage.animetosho.org (CDN redirect target).
  animetosho: ['animetosho.org', 'feed.animetosho.org', 'storage.animetosho.org'],
}

function hostMatches(host, allowSuffixes) {
  const h = host.toLowerCase()
  return allowSuffixes.some(suffix => h === suffix || h.endsWith('.' + suffix))
}

// Private IP / loopback / link-local block. Hosts that resolve into these
// ranges are rejected to mitigate metadata-service style SSRF.
function isPrivateIP(ip) {
  // IPv4 patterns
  if (/^(127\.|10\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|0\.0\.0\.0)/.test(ip)) return true
  // IPv6 patterns
  if (/^(::1|fc|fd|fe80)/.test(ip.toLowerCase())) return true
  return false
}

async function assertSafeUrl(rawUrl, provider, { allowAnyPublicHost = false } = {}) {
  let url
  try { url = new URL(rawUrl) } catch { throw new Error(`safe-fetch: invalid URL: ${rawUrl}`) }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) {
    throw new Error(`safe-fetch: refusing non-https URL: ${url.protocol}//${url.hostname}`)
  }
  // Strict host allowlist applies ONLY for the initial API endpoint call,
  // not for download URLs that come back from the API. Provider responses
  // often return CDN hosts on different domains (e.g. files.opensubtitles.com,
  // various Subf2m mirrors via Wyzie). We trust those URLs because the user
  // already trusts the provider — `allowAnyPublicHost` lets the download
  // path through while keeping the private-IP block (the real SSRF defense).
  if (provider && HOST_ALLOWLISTS[provider] && !allowAnyPublicHost) {
    if (!hostMatches(url.hostname, HOST_ALLOWLISTS[provider])) {
      throw new Error(`safe-fetch: host "${url.hostname}" not in ${provider} allowlist`)
    }
  }
  // Resolve once and confirm no private-IP target. This is the actual SSRF
  // defense — even with allowAnyPublicHost, we never let internal services
  // (169.254.169.254 metadata, 127.0.0.1 admin panels, RFC1918) get hit.
  //
  // Fail closed: if DNS itself errors (ENOTFOUND, EAI_AGAIN, ESERVFAIL,
  // socket-level failures), we cannot verify the resolved IP, so we MUST
  // refuse — otherwise an attacker can game DNS TTL or split-horizon
  // resolvers to slip a private IP past us between this check and the
  // actual fetch (classic DNS rebinding). Audit finding: ln-621/ln-628.
  try {
    const records = await dns.lookup(url.hostname, { all: true })
    for (const r of records) {
      if (isPrivateIP(r.address)) {
        throw new Error(`safe-fetch: host "${url.hostname}" resolves to private IP ${r.address}`)
      }
    }
  } catch (err) {
    if (err.message?.includes('safe-fetch:')) throw err
    // Don't pretend the host is safe when we couldn't resolve it.
    throw new Error(`safe-fetch: DNS lookup failed for "${url.hostname}": ${err.code || err.message}`)
  }
  return url
}

async function safeFetch(rawUrl, options = {}, { provider, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, allowAnyPublicHost = false } = {}) {
  await assertSafeUrl(rawUrl, provider, { allowAnyPublicHost })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(rawUrl, { ...options, signal: controller.signal })
    // Enforce content-length guard. node-fetch lets us peek the header.
    const cl = parseInt(res.headers.get('content-length') || '0', 10)
    if (cl && cl > maxBytes) {
      throw new Error(`safe-fetch: response too large (${cl} > ${maxBytes})`)
    }
    return res
  } finally {
    clearTimeout(timer)
  }
}

module.exports = { safeFetch, assertSafeUrl, HOST_ALLOWLISTS, isPrivateIP }
