'use strict'

// Upstash Redis REST client — minimal wrapper for our token storage needs.
//
// Why REST instead of native Redis protocol:
//   - No extra dependency (ioredis is ~200KB + binary deps)
//   - Works behind any HTTPS proxy
//   - Render free tier has no special networking; fetch is all we need
//
// API surface is intentionally narrow:
//   isConfigured()      → boolean; true if env vars are set
//   set(key, value, opts) → string (Redis OK)
//   get(key)            → parsed JSON value or null
//   del(key)            → number of keys deleted
//   expire(key, sec)    → 1 if TTL set, 0 if key missing
//
// All values are JSON.stringify'd on the way in and JSON.parse'd on
// the way out so callers don't have to think about serialization.

const URL_ENV = 'UPSTASH_REDIS_REST_URL'
const TOKEN_ENV = 'UPSTASH_REDIS_REST_TOKEN'
const DEFAULT_TIMEOUT_MS = 8_000

function isConfigured() {
  return !!(process.env[URL_ENV] && process.env[TOKEN_ENV])
}

function getBase() {
  const url = process.env[URL_ENV]
  if (!url) throw new Error(`Upstash not configured: missing ${URL_ENV}`)
  return url.replace(/\/+$/, '')
}

function getToken() {
  const token = process.env[TOKEN_ENV]
  if (!token) throw new Error(`Upstash not configured: missing ${TOKEN_ENV}`)
  return token
}

// Generic command runner. Upstash REST API accepts pipelined commands as
// a JSON array in POST body. We use the simple single-command form here.
async function command(args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(getBase(), {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${getToken()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: controller.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`Upstash HTTP ${res.status}: ${text.slice(0, 200)}`)
    }
    const json = await res.json()
    // Upstash returns { result: ..., error: ... } on success; { error: ... }
    // on app-level errors.
    if (json.error) throw new Error(`Upstash: ${json.error}`)
    return json.result
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`Upstash timeout after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

// SET key value [EX seconds]
// Value is JSON.stringify'd. Pass `ttlSeconds` to attach a TTL atomically.
async function set(key, value, { ttlSeconds } = {}) {
  const args = ['SET', key, JSON.stringify(value)]
  if (ttlSeconds && Number.isFinite(ttlSeconds) && ttlSeconds > 0) {
    args.push('EX', String(Math.floor(ttlSeconds)))
  }
  return command(args)
}

// GET key → parsed JSON value, or null if key doesn't exist
async function get(key) {
  const raw = await command(['GET', key])
  if (raw == null) return null
  try { return JSON.parse(raw) }
  catch (_) { return raw }  // fallback for plain string values
}

// DEL key1 [key2 ...] → number of keys deleted
async function del(...keys) {
  if (keys.length === 0) return 0
  return command(['DEL', ...keys])
}

// EXPIRE key seconds → 1 if TTL was set, 0 if key didn't exist
async function expire(key, ttlSeconds) {
  return command(['EXPIRE', key, String(Math.floor(ttlSeconds))])
}

// EXISTS key → 1 if key exists, 0 otherwise
async function exists(key) {
  return command(['EXISTS', key])
}

// PING → 'PONG' if reachable. Used by health-check endpoints.
async function ping() {
  return command(['PING'])
}

module.exports = {
  isConfigured,
  set,
  get,
  del,
  expire,
  exists,
  ping,
  // Exposed for advanced cases / testing
  command,
}
