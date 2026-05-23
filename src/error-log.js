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

function clear() {
  const n = ring.length
  ring.length = 0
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
  clear,
  size,
  setBuildInfoProvider,
  MAX_ENTRIES,
}
