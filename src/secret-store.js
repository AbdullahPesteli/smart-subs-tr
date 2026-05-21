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

function loadMasterKey() {
  ensureDataDir()
  // Env override path (Cenk #1 fix): strict 64-hex required; no silent
  // sha256 fallback. Deployer must explicitly choose: either provide a real
  // 32-byte hex key (we recommend `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
  // or omit and let us auto-generate one in data/master.key.
  if (process.env.MASTER_KEY) {
    const env = process.env.MASTER_KEY.trim()
    if (!/^[0-9a-fA-F]{64}$/.test(env)) {
      throw new Error('MASTER_KEY must be exactly 64 hex chars (32 bytes). Use: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"')
    }
    return Buffer.from(env, 'hex')
  }
  // File-backed path (Cenk #3 fix): verify exactly 32 bytes on read so a
  // truncated/corrupt master.key surfaces as a hard error instead of
  // breaking AES with silent zero-padding.
  if (fs.existsSync(MASTER_KEY_PATH)) {
    const raw = fs.readFileSync(MASTER_KEY_PATH, 'utf8').trim()
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
      throw new Error(`Corrupt master.key at ${MASTER_KEY_PATH} — expected 64 hex chars, got ${raw.length}. Delete the file to regenerate (note: all existing tokens will become unreadable).`)
    }
    const buf = Buffer.from(raw, 'hex')
    if (buf.length !== 32) throw new Error('master.key hex decoded to ' + buf.length + ' bytes, expected 32')
    return buf
  }
  // First-run: generate, persist with restrictive mode, return
  const fresh = crypto.randomBytes(32)
  fs.writeFileSync(MASTER_KEY_PATH, fresh.toString('hex'), { mode: 0o600 })
  return fresh
}

const MASTER_KEY = loadMasterKey()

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

function storeConfig(cfg) {
  return runSerialized(() => {
    const token = crypto.randomBytes(TOKEN_BYTES).toString('hex')
    const store = loadStore()
    // Collision check (paranoid; with 128-bit space practically never trips)
    let attempts = 0
    let finalToken = token
    while (store[finalToken] && attempts < 5) {
      finalToken = crypto.randomBytes(TOKEN_BYTES).toString('hex')
      attempts += 1
    }
    store[finalToken] = { ...encryptConfig(cfg), createdAt: Date.now() }
    saveStore(store)
    return finalToken
  })
}

function retrieveConfig(token) {
  if (!TOKEN_RX.test(token)) return null
  const store = loadStore()
  const rec = store[token]
  if (!rec) return null
  return decryptConfig(rec)
}

function deleteConfig(token) {
  return runSerialized(() => {
    const store = loadStore()
    if (!store[token]) return false
    delete store[token]
    saveStore(store)
    return true
  })
}

// === Cache URL signing ===

function signCacheKey(filename) {
  return crypto.createHmac('sha256', MASTER_KEY).update(filename).digest('hex').slice(0, 16)
}

function verifyCacheSignature(filename, sig) {
  if (!sig || !/^[a-f0-9]{16}$/.test(sig)) return false
  const expected = signCacheKey(filename)
  // Constant-time compare to dodge timing oracles
  if (expected.length !== sig.length) return false
  let mismatch = 0
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ sig.charCodeAt(i)
  return mismatch === 0
}

module.exports = {
  storeConfig,
  retrieveConfig,
  deleteConfig,
  signCacheKey,
  verifyCacheSignature,
  // Exposed for testing
  _encryptConfig: encryptConfig,
  _decryptConfig: decryptConfig,
}
