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

// Push a new error. Auto-trims to MAX_ENTRIES.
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
  MAX_ENTRIES,
}
