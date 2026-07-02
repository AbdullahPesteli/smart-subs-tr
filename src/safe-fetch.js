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
const dnsCallback = require('dns')  // callback-style, needed inside the custom `lookup` override below
const http = require('http')
const https = require('https')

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
  let verifiedIp = null
  let verifiedFamily = 4
  try {
    const records = await dns.lookup(url.hostname, { all: true })
    for (const r of records) {
      if (isPrivateIP(r.address)) {
        throw new Error(`safe-fetch: host "${url.hostname}" resolves to private IP ${r.address}`)
      }
    }
    // Audit 2026-07-02 (finding D2): remember the FIRST verified-safe
    // address so the caller can pin the actual connection to it (see
    // pinnedAgent below) instead of letting fetch() re-resolve the
    // hostname independently.
    if (records[0]) { verifiedIp = records[0].address; verifiedFamily = records[0].family }
  } catch (err) {
    if (err.message?.includes('safe-fetch:')) throw err
    // Don't pretend the host is safe when we couldn't resolve it.
    throw new Error(`safe-fetch: DNS lookup failed for "${url.hostname}": ${err.code || err.message}`)
  }
  return { url, verifiedIp, verifiedFamily }
}

// Audit 2026-07-02 (finding D2): SSRF DNS-rebinding TOCTOU. assertSafeUrl
// verifies the hostname doesn't resolve to a private/metadata IP — but the
// actual fetch() call used to re-resolve the SAME hostname completely
// independently. A short-TTL or split-horizon DNS answer can hand the
// verification lookup a SAFE public IP and hand fetch()'s own lookup a
// PRIVATE one (169.254.169.254 cloud metadata, 127.0.0.1, RFC1918) moments
// later — classic rebinding. This builds a per-request http/https Agent
// whose `lookup` is PINNED to the exact IP we already verified, so the
// socket connects to a fixed, checked address regardless of what a second,
// independent DNS query might now return. The Host header and TLS SNI
// still use the original hostname (Node's `lookup` option only overrides
// which IP the socket connects to, not what's sent on the wire), so this
// is fully transparent to the server and to callers.
function pinnedAgent(originalHostname, protocol, verifiedIp, verifiedFamily) {
  if (!verifiedIp) return undefined  // DNS lookup failed to yield an IP — let fetch fail naturally
  const AgentClass = protocol === 'https:' ? https.Agent : http.Agent
  return new AgentClass({
    // Node 20+ enables Happy Eyeballs (autoSelectFamily) by default, which
    // calls a custom `lookup` with `options.all = true` and expects an
    // ARRAY of {address, family} back — a single (address, family) pair
    // (the "classic" dns.lookup-compatible callback shape) throws "Invalid
    // IP address: undefined" deep in Node's internals under that path.
    // Caught by an actual live-network test run against this exact fix
    // (not just `node -c`), not something a syntax check or unit test
    // would have surfaced. Support both call shapes.
    //
    // LIVE REGRESSION CAUGHT POST-DEPLOY (2026-07-02): the FIRST version of
    // this pin ignored `hostname` entirely and always returned the ORIGINAL
    // verified IP — broke AnimeTosho outright, since its .xz attach links
    // redirect animetosho.org → storage.animetosho.org (a genuinely
    // different, legitimate host). node-fetch reuses the SAME agent across
    // a redirect chain, so the redirect target's socket connected to
    // animetosho.org's IP while its TLS handshake still validated against
    // the storage.* hostname → certificate-hostname mismatch, hard-failing
    // every single .xz download. Only pin the ONE hostname assertSafeUrl
    // actually verified; any OTHER hostname seen through this agent (i.e.
    // we're mid-redirect to a different host) falls through to a REAL DNS
    // lookup — same behavior as before this fix existed for those hosts,
    // so redirects keep working. This does mean a redirect TARGET isn't
    // rebinding-protected — an accepted, narrower scope than "every hop",
    // and no worse than the pre-fix baseline.
    lookup: (hostname, opts, callback) => {
      if (hostname !== originalHostname) return dnsCallback.lookup(hostname, opts, callback)
      if (opts && opts.all) return callback(null, [{ address: verifiedIp, family: verifiedFamily || 4 }])
      callback(null, verifiedIp, verifiedFamily || 4)
    },
  })
}

async function safeFetch(rawUrl, options = {}, { provider, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, allowAnyPublicHost = false } = {}) {
  const { url, verifiedIp, verifiedFamily } = await assertSafeUrl(rawUrl, provider, { allowAnyPublicHost })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(rawUrl, {
      ...options,
      signal: controller.signal,
      agent: pinnedAgent(url.hostname, url.protocol, verifiedIp, verifiedFamily),
    })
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
