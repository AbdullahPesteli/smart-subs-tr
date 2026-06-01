'use strict'

// HTTP-level self-test of the /cache delivery route (the "no kapat-aç"
// mechanism). Boots the real Express server in-process against a temp cache
// + disk backend and exercises:
//   1. cache-miss on an EMBED url → immediate placeholder (embed skips
//      long-poll) with Cache-Control: no-store.
//   2. FINAL catalog content → served with the long public cache.
//   3. PARTIAL content (meta.partial) → served with no-store so a CDN/edge
//      can't freeze the incomplete prefix for 24h (audit fix H3).
//   4. LONG-POLL: a GET for a not-yet-written catalog url HOLDS, then returns
//      the FINAL the instant it lands — the whole point of long-poll first-fetch.
//
// No network, no creds. REQUIRE_CACHE_SIG=false so we can fetch without HMAC.

const path = require('path')
const fs = require('fs')

const TEST_CACHE = path.join(__dirname, '../../cache-test-http')
const TEST_DATA = path.join(__dirname, '../../data-test-http')
process.env.CACHE_DIR = TEST_CACHE
process.env.MASTER_KEY_PATH = path.join(TEST_DATA, 'master.key')
process.env.SECRET_STORE_PATH = path.join(TEST_DATA, 'store.json')
process.env.REQUIRE_CACHE_SIG = 'false'
process.env.PORT = process.env.PORT || '7098'
process.env.LONG_POLL_TIMEOUT_MS = '3000' // short window so the test isn't 22s
for (const d of [TEST_CACHE, TEST_DATA]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true })
// Clean any stale entries from a prior run.
for (const f of fs.readdirSync(TEST_CACHE)) { try { fs.unlinkSync(path.join(TEST_CACHE, f)) } catch (_) {} }

const HOST = `http://localhost:${process.env.PORT}`
const cache = require('../cache')

let pass = 0, fail = 0
const ok = (l) => { console.log(`  \x1b[32m✓\x1b[0m ${l}`); pass++ }
const bad = (l, d) => { console.log(`  \x1b[31m✗\x1b[0m ${l}${d ? `\n      ${d}` : ''}`); fail++ }
const assert = (c, l, d) => c ? ok(l) : bad(l, d)
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function waitForServer(tries = 40) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(`${HOST}/api/health`); if (r.ok) return true } catch (_) {}
    await sleep(150)
  }
  throw new Error('server did not become ready')
}

async function main() {
  require('../server') // starts listening on PORT
  await waitForServer()
  console.log('\n\x1b[1m━━━ /cache delivery HTTP self-test ━━━\x1b[0m\n')

  const REAL_SRT = '1\n00:00:01,000 --> 00:00:03,000\nMERHABA_FINAL_MARKER bu gerçek altyazı.\n\n' +
    Array.from({ length: 60 }, (_, i) => `${i + 2}\n00:00:${String(i + 3).padStart(2, '0')},000 --> 00:00:${String(i + 5).padStart(2, '0')},000\nSatır ${i + 2} dolu içerik.`).join('\n\n')

  // ── 1. EMBED cache-miss now ENTERS long-poll (in-place delivery window) ──
  console.log('\x1b[1m1. EMBED cache-miss → enters long-poll, placeholder only on timeout\x1b[0m')
  const embedFile = cache.buildCacheKey('tt9999992', 'tr', 'gtranslate_embedded')
  assert(/_embedded(_[a-z0-9-]+_\d+)?\.srt$/.test(embedFile), `embed filename recognized: ${embedFile}`)
  const t0 = Date.now()
  const r1 = await fetch(`${HOST}/cache/${embedFile}`)
  const body1 = await r1.text()
  const ms1 = Date.now() - t0
  assert(r1.status === 200, `200 OK (${ms1}ms)`, `got ${r1.status}`)
  assert(ms1 >= 2800, `embed HELD in long-poll until timeout (~${ms1}ms) — previously skipped instantly`)
  assert(r1.headers.get('cache-control') === 'no-store', 'placeholder Cache-Control: no-store',
    `got "${r1.headers.get('cache-control')}"`)
  assert(/[⏭⏳ℹ]|extract|çıkar|hazırlan/i.test(body1), 'placeholder served after timeout')

  // ── 2. FINAL catalog content → long public cache ──
  console.log('\n\x1b[1m2. FINAL catalog content → public, max-age=86400\x1b[0m')
  const finalFile = cache.buildCacheKey('tt9999991', 'tr', 'gtranslate')
  await cache.writeToCache('tt9999991', 'tr', REAL_SRT, 'gtranslate', { kind: 'AI', source: 'test' }) // no partial flag = final
  const r2 = await fetch(`${HOST}/cache/${finalFile}`)
  // Read RAW bytes — fetch().text() strips a leading BOM per the WHATWG spec,
  // so we must inspect the buffer to verify the server actually sends it.
  const buf2 = Buffer.from(await r2.arrayBuffer())
  const body2 = buf2.toString('utf8')
  assert(r2.status === 200, '200 OK')
  assert(r2.headers.get('cache-control') === 'public, max-age=86400', 'final Cache-Control: public, max-age=86400',
    `got "${r2.headers.get('cache-control')}"`)
  assert(body2.includes('MERHABA_FINAL_MARKER'), 'real content served (not placeholder)')
  assert(buf2[0] === 0xEF && buf2[1] === 0xBB && buf2[2] === 0xBF, 'UTF-8 BOM prepended (raw bytes EF BB BF)',
    `first bytes: ${buf2.slice(0, 3).toString('hex')}`)

  // ── 3. PARTIAL content → no-store (audit fix H3) ──
  console.log('\n\x1b[1m3. PARTIAL content → no-store (CDN must NOT freeze incomplete prefix)\x1b[0m')
  const partialFile = cache.buildCacheKey('tt9999993', 'tr', 'gtranslate')
  await cache.writeToCache('tt9999993', 'tr', REAL_SRT, 'gtranslate',
    { kind: 'AI', source: 'test', partial: true }, { ttlSeconds: 3600 })
  const r3 = await fetch(`${HOST}/cache/${partialFile}`)
  await r3.text()
  assert(r3.headers.get('cache-control') === 'no-store', 'partial Cache-Control: no-store',
    `got "${r3.headers.get('cache-control')}" — H3 regression if not no-store`)

  // ── 4. LONG-POLL: hold for missing catalog url, deliver the late FINAL ──
  console.log('\n\x1b[1m4. LONG-POLL holds then delivers a late-landing FINAL\x1b[0m')
  const lpFile = cache.buildCacheKey('tt9999994', 'tr', 'gtranslate')
  const tLP = Date.now()
  const fetchPromise = fetch(`${HOST}/cache/${lpFile}`).then(async r => ({ r, body: await r.text() }))
  // FINAL lands ~1.5s into the long-poll window.
  await sleep(1500)
  await cache.writeToCache('tt9999994', 'tr', REAL_SRT, 'gtranslate', { kind: 'AI', source: 'test' })
  const { r: r4, body: body4 } = await fetchPromise
  const msLP = Date.now() - tLP
  assert(r4.status === 200, '200 OK')
  assert(body4.includes('MERHABA_FINAL_MARKER'), 'long-poll returned the FINAL content (not a placeholder)',
    `body head: ${body4.slice(0, 80)}`)
  assert(msLP >= 1400 && msLP < 21000, `held until final landed (~${msLP}ms, within the 22s window)`)
  assert(r4.headers.get('cache-control') === 'public, max-age=86400', 'delivered final has the long public cache')

  // ── 5. EMBED that completes DURING the hold → in-place (the core user ask) ──
  console.log('\n\x1b[1m5. EMBED ready within the window → in-place delivery (no kapat-aç)\x1b[0m')
  const embedLive = cache.buildCacheKey('tt9999995', 'tr', 'gtranslate_embedded')
  const tE = Date.now()
  const embedFetch = fetch(`${HOST}/cache/${embedLive}`).then(async r => ({ r, body: await r.text() }))
  await sleep(1200) // extraction finishes mid-hold
  await cache.writeToCache('tt9999995', 'tr', REAL_SRT, 'gtranslate_embedded', { kind: 'embed', source: 'test' })
  const { r: r5, body: body5 } = await embedFetch
  const msE = Date.now() - tE
  assert(r5.status === 200, '200 OK')
  assert(body5.includes('MERHABA_FINAL_MARKER'),
    'embed long-poll delivered the REAL extracted subtitle in-place (no kapat-aç)', `head: ${body5.slice(0, 80)}`)
  assert(msE >= 1100 && msE < 4000, `held until the embed landed (~${msE}ms)`)

  console.log(`\n\x1b[1m━━━ ${pass} pass${fail ? `, \x1b[31m${fail} fail\x1b[0m` : '\x1b[0m'} ━━━`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch(err => { console.error(`\x1b[31mFATAL\x1b[0m: ${err.message}\n${err.stack}`); process.exit(2) })
