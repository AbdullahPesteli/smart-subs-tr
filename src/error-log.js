'use strict'

// In-memory rolling error log so the operator (you) can see what's failing
// without trawling Render Dashboard logs. Capped at MAX_ENTRIES so we don't
// grow without bound on a long-running container.
//
// Surfaced via GET /api/errors and rendered at /errors as a mobile-friendly
// table. Errors are categorized by `source` (which subsystem produced it)
// and `severity` (info / warn / error). Filtering happens client-side.

const MAX_ENTRIES = 50
const ring = []

// Separate ring for warn+error ONLY. The main `ring` fills with info-level
// telemetry during normal traffic and evicts real failures within minutes
// (beta-test finding: a genuine "RD 503 throttled" warn got buried under
// info noise). This dedicated buffer keeps the last MAX_WARN warn/error
// entries regardless of info volume, so incident triage actually works.
const MAX_WARN = 50
const warnRing = []

// PERSISTENT mirror (survives Render restarts / deploys / 15-min idle spin-down).
// The in-memory rings above are wiped on every deploy and whenever Render's
// free tier spins the dyno down — which made "which anime had no subtitle last
// night" unrecoverable (the exact data needed to diagnose discovery failures).
// We mirror warn+error entries into a capped Upstash list with a 7-day TTL so
// /api/recent can show failures across restarts. Best-effort and entirely
// fire-and-forget: a logging push must NEVER block or throw into the hot path.
const PERSIST_KEY = 'errlog:warn'
const PERSIST_MAX = 200
const PERSIST_TTL_S = 7 * 24 * 3600
let _upstash = null
let _upstashTried = false
function upstashStore() {
  if (_upstashTried) return _upstash
  _upstashTried = true
  try { const u = require('./store/upstash'); if (u.isConfigured()) _upstash = u } catch (_) {}
  return _upstash
}
function persistEntry(entry) {
  const u = upstashStore()
  if (!u) return
  // LPUSH newest-first → LTRIM to the cap → refresh the TTL. Each step is
  // independent; swallow all errors so a flaky Upstash never affects serving.
  u.command(['LPUSH', PERSIST_KEY, JSON.stringify(entry)])
    .then(() => u.command(['LTRIM', PERSIST_KEY, '0', String(PERSIST_MAX - 1)]))
    .then(() => u.command(['EXPIRE', PERSIST_KEY, String(PERSIST_TTL_S)]))
    .catch(() => {})
}
// Read the persisted warn/error ring (newest-first). Empty array when Upstash
// isn't configured or unreachable. Async — callers (the /api/recent route) await.
async function listPersisted(limit = PERSIST_MAX) {
  const u = upstashStore()
  if (!u) return []
  try {
    const raw = await u.command(['LRANGE', PERSIST_KEY, '0', String(Math.max(0, limit - 1))])
    if (!Array.isArray(raw)) return []
    return raw.map(s => { try { return JSON.parse(s) } catch { return null } }).filter(Boolean)
  } catch (_) { return [] }
}

// Push a new error. Auto-trims to MAX_ENTRIES. If GITHUB_TOKEN is set
// and severity=error, also fires off a GitHub Issue (async, fire-and-
// forget — never blocks the caller).
let ghIssues = null  // Lazy-loaded so the module is usable without it
let getBuildInfo = null  // Injected by server.js after boot
function setBuildInfoProvider(fn) { getBuildInfo = fn }
function record({ source, severity = 'error', message, context }) {
  if (typeof message !== 'string' || !message) return
  const entry = {
    ts: new Date().toISOString(),
    source: String(source || 'unknown'),
    severity,
    message: message.slice(0, 500),  // Cap to keep memory bounded
    context: context && typeof context === 'object' ? context : null,
  }
  ring.push(entry)
  if (ring.length > MAX_ENTRIES) ring.splice(0, ring.length - MAX_ENTRIES)
  // Mirror warn/error into the dedicated non-info ring so they survive
  // info-noise eviction.
  if (severity === 'warn' || severity === 'error') {
    warnRing.push(entry)
    if (warnRing.length > MAX_WARN) warnRing.splice(0, warnRing.length - MAX_WARN)
    // Mirror to the persistent Upstash ring so failures survive restarts.
    persistEntry(entry)
  }
  // Fire GitHub Issue for critical errors. Lazy-require so error-log
  // stays usable in test environments that don't want network calls.
  if (severity === 'error') {
    if (!ghIssues) {
      try { ghIssues = require('./github-issues') } catch (_) { ghIssues = { ENABLED: false } }
    }
    if (ghIssues.ENABLED) {
      // Pass the last 10 entries as recent context for the issue body.
      const recent = ring.slice(-10).reverse()
      const buildInfo = typeof getBuildInfo === 'function' ? getBuildInfo() : null
      ghIssues.maybeOpenIssue(entry, { buildInfo, recentErrors: recent })
        .catch(err => console.error(`[ERROR-LOG] GH integration threw: ${err.message}`))
    }
  }
  return entry
}

// Convenience wrappers that accept an Error instance.
function recordError(source, err, context) {
  const message = err?.message || String(err)
  return record({ source, severity: 'error', message, context })
}

function recordWarning(source, message, context) {
  return record({ source, severity: 'warn', message, context })
}

function recordInfo(source, message, context) {
  return record({ source, severity: 'info', message, context })
}

// Return entries newest-first so the UI can render directly without
// reversing.
function list() {
  return ring.slice().reverse()
}

// Warn+error only, newest-first. Survives info-noise eviction — use this
// for incident triage. Empty when nothing's gone wrong.
function listWarnings() {
  return warnRing.slice().reverse()
}

function clear() {
  const n = ring.length
  ring.length = 0
  warnRing.length = 0
  return n
}

function size() {
  return ring.length
}

module.exports = {
  record,
  recordError,
  recordWarning,
  recordInfo,
  list,
  listWarnings,
  listPersisted,
  clear,
  size,
  setBuildInfoProvider,
  MAX_ENTRIES,
}
