'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const os = require('os')

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsubs-cache-test-'))
process.env.CACHE_DIR = tmpDir

const cache = require('../cache')

function cleanup() {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (_) {}
}
process.on('exit', cleanup)

function test_cache_key_movie() {
  assert.strictEqual(cache.buildCacheKey('tt1234567', 'tr'), 'tt1234567_tr.srt')
  console.log('  ✓ movie cache key')
}

function test_cache_key_series() {
  assert.strictEqual(cache.buildCacheKey('tt1234567:2:5', 'tr'), 'tt1234567_2_5_tr.srt')
  console.log('  ✓ series cache key (colons slugged)')
}

function test_cache_key_kitsu() {
  assert.strictEqual(cache.buildCacheKey('kitsu:anime:12345:3', 'tr'), 'kitsu_anime_12345_3_tr.srt')
  console.log('  ✓ kitsu cache key')
}

function test_cache_key_with_extra() {
  const k = cache.buildCacheKey('tt1234567:2:5', 'tr', 'gemini__gemini-3.1-flash-lite')
  // Audit 2026-07-02 (finding F6): non-allowed chars are now ENCODED
  // (`_<hex>`), not silently dropped — e.g. "gpt-4.1" and "gpt-41" used to
  // collapse to the same key. '.' (0x2e) becomes '_2e'.
  assert.ok(/__gemini__gemini-3_2e1-flash-lite\.srt$/.test(k), `got: ${k}`)
  // Two distinct fingerprints that would have collided under the old
  // strip-only scheme must now produce DIFFERENT keys.
  const kDot = cache.buildCacheKey('tt1234567:2:5', 'tr', 'gpt-4.1')
  const kNoDot = cache.buildCacheKey('tt1234567:2:5', 'tr', 'gpt-41')
  assert.notStrictEqual(kDot, kNoDot, `gpt-4.1 and gpt-41 must not collide: ${kDot} vs ${kNoDot}`)
  console.log('  ✓ cache key honors extra tag (model+provider fingerprint, collision-free encoding)')
}

function test_cache_key_non_ascii_hashed() {
  const k1 = cache.buildCacheKey('şakası', 'tr')
  const k2 = cache.buildCacheKey('sakasi', 'tr')
  assert.notStrictEqual(k1, k2, 'non-ASCII id must not collide with ASCII near-twin')
  assert.ok(k1.startsWith('h_'), 'non-ASCII slugs prefixed with hash marker')
  console.log('  ✓ non-ASCII ids hashed to avoid collision')
}

async function test_write_then_exists_then_read() {
  const id = 'tt7777777:1:1'
  const lang = 'tr'
  const content = '1\n00:00:01,000 --> 00:00:02,000\nMerhaba\n'
  assert.strictEqual(await cache.existsInCache(id, lang), false)
  await cache.writeToCache(id, lang, content)
  assert.strictEqual(await cache.existsInCache(id, lang), true)
  // writeToCache unconditionally prepends UTF-8 BOM (production iOS/Omni
  // requires it to render Turkish chars correctly). readFromCache returns
  // bytes verbatim — so the read result includes BOM. The HTTP /cache
  // handler also adds BOM when missing, but here we're going through the
  // raw cache module API directly so BOM is present once.
  assert.strictEqual(await cache.readFromCache(id, lang), '﻿' + content)
  console.log('  ✓ write/exists/read roundtrip (async, BOM-prefixed)')
}

function test_url_construction() {
  const url = cache.getCacheUrl('tt1234567:2:5', 'tr', 'http://localhost:7000')
  // URL now carries an HMAC signature (Hakan #3 fix). Path + base should
  // still match; sig is opaque.
  assert.ok(url.startsWith('http://localhost:7000/cache/tt1234567_2_5_tr.srt'))
  // HMAC bumped to 128-bit (32 hex chars) — was 64-bit (16 hex). NIST
  // SP 800-107 recommended floor for authentication tags. Legacy 16-hex
  // signatures still validate via the verifyCacheSignature transition
  // window, but newly-issued URLs are 32 hex.
  assert.ok(/\?sig=[a-f0-9]{32}$/.test(url), `expected 32-hex ?sig= suffix, got ${url}`)
  console.log('  ✓ URL construction (now HMAC-signed)')
}

function test_url_trailing_slash_handled() {
  const url = cache.getCacheUrl('tt1234567', 'tr', 'http://localhost:7000/')
  assert.ok(url.startsWith('http://localhost:7000/cache/tt1234567_tr.srt'))
  console.log('  ✓ trailing slash in baseUrl handled')
}

function test_url_cache_bust() {
  // Pending "hazırlanıyor" entries pass a nonce so each /subtitles response
  // yields a fresh URL → KSPlayer (Omni) treats it as a new subtitleID and
  // re-fetches on reopen (the kapat-aç fix). The nonce comes AFTER ?sig, the
  // /cache route ignores it, and path+sig stay identical to the stable URL —
  // so it serves the SAME underlying file.
  const stable = cache.getCacheUrl('tt1234567:1:1', 'tr', 'http://localhost:7000', 'x_embedded')
  const busted1 = cache.getCacheUrl('tt1234567:1:1', 'tr', 'http://localhost:7000', 'x_embedded', 1000)
  const busted2 = cache.getCacheUrl('tt1234567:1:1', 'tr', 'http://localhost:7000', 'x_embedded', 2000)
  assert.ok(/\?sig=[a-f0-9]{32}&cb=1000$/.test(busted1), `expected &cb suffix after sig, got ${busted1}`)
  assert.notStrictEqual(busted1, busted2, 'different nonces must yield different URLs (forces re-fetch)')
  assert.strictEqual(busted1.split('&cb=')[0], stable, 'path+sig identical to the stable URL — cb is purely additive')
  assert.ok(!/[?&]cb=/.test(stable), 'ready/stable URL carries no cb (caches normally)')
  console.log('  ✓ cache-bust nonce appends &cb after sig, same underlying file')
}

async function test_delete() {
  const id = 'tt8888888'
  const lang = 'tr'
  await cache.writeToCache(id, lang, 'x')
  assert.strictEqual(await cache.deleteFromCache(id, lang), true)
  assert.strictEqual(await cache.existsInCache(id, lang), false)
  assert.strictEqual(await cache.deleteFromCache(id, lang), false, 'second delete is noop')
  console.log('  ✓ delete works and is idempotent')
}

async function test_different_langs_isolated() {
  const id = 'tt9999999:1:1'
  await cache.writeToCache(id, 'tr', 'turkish')
  await cache.writeToCache(id, 'es', 'spanish')
  // BOM-prefixed on read (writeToCache adds it)
  assert.strictEqual(await cache.readFromCache(id, 'tr'), '﻿turkish')
  assert.strictEqual(await cache.readFromCache(id, 'es'), '﻿spanish')
  console.log('  ✓ different languages isolated')
}

async function test_different_extras_isolated() {
  const id = 'tt6666666'
  await cache.writeToCache(id, 'tr', 'gemini-version', 'gemini__flash')
  await cache.writeToCache(id, 'tr', 'openai-version', 'openai__gpt5')
  assert.strictEqual(await cache.readFromCache(id, 'tr', 'gemini__flash'), '﻿gemini-version')
  assert.strictEqual(await cache.readFromCache(id, 'tr', 'openai__gpt5'), '﻿openai-version')
  console.log('  ✓ different model/provider fingerprints isolated in cache')
}

async function run() {
  console.log(`Running cache tests (dir: ${tmpDir})...`)
  test_cache_key_movie()
  test_cache_key_series()
  test_cache_key_kitsu()
  test_cache_key_with_extra()
  test_cache_key_non_ascii_hashed()
  await test_write_then_exists_then_read()
  test_url_construction()
  test_url_trailing_slash_handled()
  test_url_cache_bust()
  await test_delete()
  await test_different_langs_isolated()
  await test_different_extras_isolated()
  console.log('All cache tests passed.')
}

run().catch(err => { console.error(err); process.exit(1) })
