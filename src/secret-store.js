'use strict'

// Server-side secret store + token registry. Two responsibilities:
//
// 1. Token-based config storage (Hakan #1): instead of base64'ing the
//    user's API keys into the manifest URL, we store the full config
//    server-side under an opaque token. The Stremio install URL contains
//    only the token, so even if it leaks (logs, history) the attacker
//    can't extract keys.
// 2. Cache URL signing (Hakan #3): /cache/<key>.srt URLs include an HMAC
//    so unauthorized clients can't enumerate IMDB ids and harvest other
//    users' translations.
//
// Storage is a plain JSON file keyed by token. Sufficient for self-host
// + single-instance deploys. For multi-instance scale-out we'd switch to
// Redis or sqlite — left as a Phase 3 todo.

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const upstash = require('./store/upstash')

// Backend choice (logged once at boot):
//   - Upstash Redis if UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
//     env vars are present → survives Render free-tier cold starts so
//     install URLs stay valid across deploys (the whole point of
//     token mode being USEFUL).
//   - Filesystem JSON otherwise → local dev + self-host scenarios.
//     Tokens get wiped on Render restart with this backend; we surface
//     a console warning so the operator knows.
const USE_UPSTASH = upstash.isConfigured()
if (USE_UPSTASH) {
  console.log('[SECRET-STORE] backend=Upstash Redis (persistent across restarts)')
} else {
  console.log('[SECRET-STORE] backend=filesystem (data/secret-store.json) — tokens wiped on Render free-tier restart; set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN to enable persistent storage')
}

// Token TTL — refreshed on every successful read (sliding window). 90 days
// gives ample time for casual users while keeping abandoned configs from
// living forever in storage. With Upstash's 256MB free quota that's plenty
// even at thousands of users.
const TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60

// Upstash key prefix to avoid clashes with anything else the user might
// store in the same database.
const UPSTASH_PREFIX = 'smartsubs:token:'

// Anchor to project root (`__dirname/..`) when no env override, so the
// store and master key live in a stable location regardless of where the
// server is spawned from.
const STORE_PATH = path.resolve(
  process.env.SECRET_STORE_PATH || path.join(__dirname, '..', 'data', 'secret-store.json')
)
const MASTER_KEY_PATH = path.resolve(
  process.env.MASTER_KEY_PATH || path.join(__dirname, '..', 'data', 'master.key')
)

function ensureDataDir() {
  const dir = path.dirname(STORE_PATH)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

// Track WHERE the master key came from so the operator can verify
// MASTER_KEY env var actually took effect across deploys (vs silently
// falling back to the ephemeral filesystem path and rotating on every
// restart — the #1 cause of "token_expired" loops for hosted users).
let MASTER_KEY_SOURCE = 'unknown'
let MASTER_KEY_FINGERPRINT = null

function loadMasterKey() {
  ensureDataDir()
  // Env override path: strict 64-hex required; no silent sha256 fallback.
  if (process.env.MASTER_KEY) {
    const env = process.env.MASTER_KEY.trim()
    if (!/^[0-9a-fA-F]{64}$/.test(env)) {
      throw new Error('MASTER_KEY must be exactly 64 hex chars (32 bytes). Use: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"')
    }
    MASTER_KEY_SOURCE = 'env'
    const buf = Buffer.from(env, 'hex')
    MASTER_KEY_FINGERPRINT = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)
    console.log(`[SECRET-STORE] master.key source=ENV (fingerprint=${MASTER_KEY_FINGERPRINT}) — STABLE across deploys ✓`)
    return buf
  }

  // === FAIL-FAST mode (production hosts) ===
  //
  // History: on Render free tier the filesystem is EPHEMERAL — data/master.key
  // gets wiped on every deploy/restart. Without MASTER_KEY env var the
  // previous code would silently regenerate the file, producing a fresh
  // random key, which invalidated ALL stored tokens. Users hit
  // "token_expired" loops on every push without any indication that the
  // root cause was operator misconfiguration. This wasted an entire debug
  // session for the user (incident on 2026-05-26).
  //
  // Fix: when REQUIRE_MASTER_KEY_ENV=true (default in production
  // identified by RENDER, FLY_APP_NAME, or NODE_ENV=production) we
  // refuse to boot rather than silently rotating. The operator sees a
  // hard crash with the exact fix in the error message. Users keep
  // their working tokens because the new (broken) deploy never goes live.
  //
  // Local dev (no production env markers) still uses the file fallback
  // for convenience — losing tokens between `npm run dev` restarts is
  // not a problem worth blocking on.
  const isProductionHost = !!(
    process.env.REQUIRE_MASTER_KEY_ENV === 'true' ||
    process.env.RENDER ||
    process.env.FLY_APP_NAME ||
    process.env.NODE_ENV === 'production'
  )
  if (isProductionHost) {
    const detected = ['RENDER', 'FLY_APP_NAME', 'NODE_ENV=production', 'REQUIRE_MASTER_KEY_ENV=true']
      .filter(k => k.includes('=') ? process.env[k.split('=')[0]] === k.split('=')[1] : process.env[k])
      .join(', ')
    throw new Error([
      '',
      '┌─────────────────────────────────────────────────────────────────────────┐',
      '│  FATAL: MASTER_KEY env var REQUIRED in production                       │',
      '├─────────────────────────────────────────────────────────────────────────┤',
      `│  Detected production host: ${detected.padEnd(45)}│`,
      '│  Filesystem is ephemeral here — auto-generating master.key would       │',
      '│  invalidate every user token on every restart. Refusing to boot.        │',
      '│                                                                         │',
      '│  FIX (one-time):                                                        │',
      '│    1. Generate a key:                                                   │',
      '│         node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
      '│    2. Set as env var MASTER_KEY on your deploy (Render Dashboard →     │',
      '│       Environment → Add Variable)                                       │',
      '│    3. Redeploy. All NEW tokens will survive future restarts.           │',
      '│                                                                         │',
      '│  Local dev: unset RENDER/FLY_APP_NAME/NODE_ENV or set                   │',
      '│  REQUIRE_MASTER_KEY_ENV=false to allow filesystem fallback.            │',
      '└─────────────────────────────────────────────────────────────────────────┘',
      '',
    ].join('\n'))
  }

  // === Local-dev fallback (filesystem-backed) ===
  if (fs.existsSync(MASTER_KEY_PATH)) {
    const raw = fs.readFileSync(MASTER_KEY_PATH, 'utf8').trim()
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
      throw new Error(`Corrupt master.key at ${MASTER_KEY_PATH} — expected 64 hex chars, got ${raw.length}. Delete the file to regenerate (note: all existing tokens will become unreadable).`)
    }
    const buf = Buffer.from(raw, 'hex')
    if (buf.length !== 32) throw new Error('master.key hex decoded to ' + buf.length + ' bytes, expected 32')
    MASTER_KEY_SOURCE = 'file'
    MASTER_KEY_FINGERPRINT = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)
    console.log(`[SECRET-STORE] master.key source=FILE (${MASTER_KEY_PATH}, fingerprint=${MASTER_KEY_FINGERPRINT}) — local dev only, do NOT use in production`)
    return buf
  }
  // First-run local dev: generate, persist with restrictive mode, return
  const fresh = crypto.randomBytes(32)
  fs.writeFileSync(MASTER_KEY_PATH, fresh.toString('hex'), { mode: 0o600 })
  MASTER_KEY_SOURCE = 'generated'
  MASTER_KEY_FINGERPRINT = crypto.createHash('sha256').update(fresh).digest('hex').slice(0, 12)
  console.log(`[SECRET-STORE] master.key source=GENERATED for local dev (fingerprint=${MASTER_KEY_FINGERPRINT}) — production deploys MUST use MASTER_KEY env var`)
  return fresh
}

const MASTER_KEY = loadMasterKey()

// Public accessor — health/diag endpoints surface this so we can verify
// MASTER_KEY env actually took effect without inspecting Render's UI.
function getMasterKeyDiag() {
  return {
    source: MASTER_KEY_SOURCE,
    fingerprint: MASTER_KEY_FINGERPRINT,
    stable: MASTER_KEY_SOURCE === 'env',
    warning: MASTER_KEY_SOURCE !== 'env'
      ? 'Master key was NOT loaded from MASTER_KEY env var — it will rotate on every restart and invalidate all stored tokens. Set MASTER_KEY env on the deploy.'
      : null,
  }
}

// === Token-based config storage ===

function loadStore() {
  ensureDataDir()
  try { return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) }
  catch (_) { return {} }
}
function saveStore(s) {
  ensureDataDir()
  // Atomic rename per Cenk #2: write to temp + rename. Combined with the
  // single-tick write queue below, this prevents concurrent storeConfig
  // calls from overwriting each other.
  const tmp = STORE_PATH + '.tmp.' + process.pid + '.' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 })
  fs.renameSync(tmp, STORE_PATH)
}

// Serialized write queue (Cenk #2 fix). Even though Node is single-threaded,
// any future async I/O between loadStore and saveStore would open a race
// window where two concurrent storeConfig calls each see a stale snapshot
// and the later write loses the earlier token. We funnel all mutations
// through this in-order queue so reads always observe the most recent
// writes.
let writeChain = Promise.resolve()
function runSerialized(fn) {
  const next = writeChain.then(() => fn())
  writeChain = next.catch(() => {})
  return next
}

function encryptConfig(cfg) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER_KEY, iv)
  const pt = Buffer.from(JSON.stringify(cfg), 'utf8')
  const ct = Buffer.concat([cipher.update(pt), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: tag.toString('base64'),
  }
}

function decryptConfig(record) {
  if (!record?.iv || !record?.ct || !record?.tag) return null
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', MASTER_KEY, Buffer.from(record.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'))
    const pt = Buffer.concat([decipher.update(Buffer.from(record.ct, 'base64')), decipher.final()])
    return JSON.parse(pt.toString('utf8'))
  } catch (err) {
    console.error(`[SECRET] decrypt failed: ${err.message}`)
    return null
  }
}

// 128-bit token (Cenk #4 mitigation: harder to brute-force than 64-bit).
// Combined with rate-limiting on /:cfg/manifest.json this makes guessing
// economically infeasible.
const TOKEN_BYTES = 16
const TOKEN_RX = new RegExp('^[a-f0-9]{' + (TOKEN_BYTES * 2) + '}$')

// === Backend abstraction ===
//
// Both Upstash and filesystem backends expose the same 4 primitives:
//   _backendSet(token, record)  → Promise<void>
//   _backendGet(token)          → Promise<record | null>
//   _backendDel(token)          → Promise<bool>
//   _backendRefreshTtl(token)   → Promise<void>  (no-op on filesystem)
// Public storeConfig / retrieveConfig / updateConfig / deleteConfig
// route through these so the rest of the codebase doesn't know or
// care which backend is live.

async function _backendSet(token, record) {
  if (USE_UPSTASH) {
    await upstash.set(UPSTASH_PREFIX + token, record, { ttlSeconds: TOKEN_TTL_SECONDS })
  } else {
    await runSerialized(() => {
      const store = loadStore()
      store[token] = record
      saveStore(store)
    })
  }
}

async function _backendGet(token) {
  if (USE_UPSTASH) {
    try { return await upstash.get(UPSTASH_PREFIX + token) }
    catch (err) {
      console.error(`[SECRET-STORE] Upstash get failed: ${err.message}`)
      return null
    }
  }
  const store = loadStore()
  return store[token] || null
}

async function _backendDel(token) {
  if (USE_UPSTASH) {
    try {
      const n = await upstash.del(UPSTASH_PREFIX + token)
      return n > 0
    } catch (err) {
      console.error(`[SECRET-STORE] Upstash del failed: ${err.message}`)
      return false
    }
  }
  return runSerialized(() => {
    const store = loadStore()
    if (!store[token]) return false
    delete store[token]
    saveStore(store)
    return true
  })
}

async function _backendRefreshTtl(token) {
  if (USE_UPSTASH) {
    try { await upstash.expire(UPSTASH_PREFIX + token, TOKEN_TTL_SECONDS) }
    catch (_) {}  // best-effort; if it fails the key will still survive its current TTL
  }
}

// === Public API ===

// Create a brand-new token for this config. Returns the new token string.
// Used by /api/encode on first install.
async function storeConfig(cfg) {
  // 128-bit token: collision impossible in practice, but a small retry
  // loop costs nothing and handles cosmic-ray paranoia.
  let attempts = 0
  let token = crypto.randomBytes(TOKEN_BYTES).toString('hex')
  while ((await _backendGet(token)) && attempts < 5) {
    token = crypto.randomBytes(TOKEN_BYTES).toString('hex')
    attempts += 1
  }
  const record = { ...encryptConfig(cfg), createdAt: Date.now() }
  await _backendSet(token, record)
  return token
}

// Update the config stored under an existing token. Returns true if the
// token existed and was updated, false if not found (caller should fall
// back to storeConfig in that case). Critical for the "Save changes"
// flow in configure UI — user installs once, all subsequent edits go
// through here and Stremio NEVER sees a URL change.
async function updateConfig(token, cfg) {
  if (!TOKEN_RX.test(token)) return false
  const existing = await _backendGet(token)
  if (!existing) return false
  const record = {
    ...encryptConfig(cfg),
    createdAt: existing.createdAt,  // preserve original install timestamp
    updatedAt: Date.now(),
  }
  await _backendSet(token, record)
  return true
}

async function retrieveConfig(token) {
  if (!TOKEN_RX.test(token)) return null
  const rec = await _backendGet(token)
  if (!rec) return null
  const cfg = decryptConfig(rec)
  if (cfg && USE_UPSTASH) {
    // Sliding TTL: every successful read pushes expiry out 90 days. Active
    // users never lose their install; abandoned configs age out cleanly.
    // Fire-and-forget so the read latency isn't held hostage to a TTL
    // refresh.
    _backendRefreshTtl(token).catch(() => {})
  }
  return cfg
}

async function deleteConfig(token) {
  if (!TOKEN_RX.test(token)) return false
  return await _backendDel(token)
}

// === Cache URL signing ===

// 128-bit HMAC truncation (was 64-bit / 16 hex chars). NIST SP 800-107
// recommends ≥128-bit for authentication tags. 64-bit was brute-forceable
// in ~2^32 queries via a birthday approach against a known-filename slug
// — feasible over a long campaign without rate limiting. 32 hex = 128
// bits is the standard floor for HMAC-truncate per industry guidance.
//
// Backward-compat note: existing cached URLs signed with the old 16-hex
// sig will fail verification after this deploy. Stremio re-requests
// subtitles per playback and gets fresh signed URLs from the subtitle
// endpoint, so the broken-URL window is bounded by a single playback
// session — auto-recovers.
function signCacheKey(filename) {
  return crypto.createHmac('sha256', MASTER_KEY).update(filename).digest('hex').slice(0, 32)
}

function verifyCacheSignature(filename, sig) {
  if (!sig) return false
  // Accept either the new 32-hex (128-bit) or the legacy 16-hex (64-bit)
  // signature during a transition window — old URLs Stremio cached from
  // before this commit will still validate until they're re-requested.
  // The legacy path can be removed in a future deploy once cache TTLs
  // have rolled over.
  const isLegacy = /^[a-f0-9]{16}$/.test(sig)
  const isCurrent = /^[a-f0-9]{32}$/.test(sig)
  if (!isLegacy && !isCurrent) return false
  const fullExpected = signCacheKey(filename)
  const expected = isLegacy ? fullExpected.slice(0, 16) : fullExpected
  if (expected.length !== sig.length) return false
  // Constant-time compare to dodge timing oracles
  let mismatch = 0
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ sig.charCodeAt(i)
  return mismatch === 0
}

module.exports = {
  storeConfig,
  updateConfig,
  retrieveConfig,
  deleteConfig,
  signCacheKey,
  verifyCacheSignature,
  getMasterKeyDiag,
  // Boot-time diagnostics
  USE_UPSTASH,
  TOKEN_TTL_SECONDS,
  // Exposed for testing
  _encryptConfig: encryptConfig,
  _decryptConfig: decryptConfig,
}
