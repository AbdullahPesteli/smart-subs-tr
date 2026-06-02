'use strict'

const assert = require('assert')
const config = require('../config')

function test_roundtrip_basic() {
  const original = {
    geminiKeys: ['AIzaSyA-test-key-1', 'AIzaSyA-test-key-2'],
    geminiModel: 'gemini-3.1-flash-lite',
    targetLang: 'tr',
  }
  const encoded = config.encodeConfig(original)
  const decoded = config.decodeConfig(encoded)
  assert.deepStrictEqual(decoded.geminiKeys, original.geminiKeys)
  assert.strictEqual(decoded.geminiModel, original.geminiModel)
  assert.strictEqual(decoded.targetLang, 'tr')
  assert.strictEqual(decoded.sourceLang, 'en', 'default sourceLang applied')
  console.log('  ✓ roundtrip with defaults applied')
}

function test_url_safe() {
  // Some payloads produce + / = in plain base64; ours must be URL-safe.
  const cfg = {
    geminiKeys: Array.from({ length: 20 }, (_, i) => `AIza-${i}-padding-padding-padding`),
  }
  const encoded = config.encodeConfig(cfg)
  assert.ok(!encoded.includes('+'), 'no + in URL-safe encoding')
  assert.ok(!encoded.includes('/'), 'no / in URL-safe encoding')
  assert.ok(!encoded.includes('='), 'no padding = in URL-safe encoding')
  console.log('  ✓ encoded string is URL-safe')
}

function test_decode_garbage_throws() {
  assert.throws(() => config.decodeConfig('not-valid-base64-!@#$%^&*()'), /Invalid config/)
  console.log('  ✓ garbage decode throws')
}

function test_decode_empty_returns_defaults() {
  const cfg = config.decodeConfig('')
  assert.deepStrictEqual(cfg.geminiKeys, [])
  assert.strictEqual(cfg.targetLang, 'tr')
  console.log('  ✓ empty decode returns defaults')
}

function test_validate_missing_keys() {
  // Clear the operator env fallback for this assertion — a host-set
  // GEMINI_API_KEY legitimately makes a blank config valid (tested separately).
  const savedGem = process.env.GEMINI_API_KEY
  delete process.env.GEMINI_API_KEY
  try {
    const cfg = config.applyDefaults({})
    const result = config.validateForRuntime(cfg)
    // gtranslate is the universal keyless floor → a blank config is VALID now
    // (it translates via Google Translate). Missing Gemini only affects quality.
    assert.strictEqual(result.ok, true)
    console.log('  ✓ blank config validates (gtranslate keyless floor)')
  } finally {
    if (savedGem === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = savedGem
  }
}

function test_validate_accepts_env_gemini() {
  const savedGem = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'AIza-env-fake'
  try {
    const cfg = config.applyDefaults({})
    const result = config.validateForRuntime(cfg)
    assert.strictEqual(result.ok, true, 'GEMINI_API_KEY env makes a blank config valid')
    console.log('  ✓ validate accepts a blank config when GEMINI_API_KEY env is set')
  } finally {
    if (savedGem === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = savedGem
  }
}

function test_validate_with_keys() {
  const cfg = config.applyDefaults({ geminiKeys: ['AIza-key'] })
  const result = config.validateForRuntime(cfg)
  assert.strictEqual(result.ok, true)
  assert.deepStrictEqual(result.normalizedKeys, ['AIza-key'])
  console.log('  ✓ validate accepts valid config')
}

function test_validate_filters_empty_keys() {
  const cfg = config.applyDefaults({ geminiKeys: ['AIza-real', '', null, undefined] })
  const result = config.validateForRuntime(cfg)
  assert.strictEqual(result.ok, true)
  assert.deepStrictEqual(result.normalizedKeys, ['AIza-real'])
  console.log('  ✓ validate filters falsy keys')
}

function test_mask_key() {
  assert.strictEqual(config.maskKey('AIzaSyA-some-long-key-here-1234'), 'AIzaSy…1234')
  assert.strictEqual(config.maskKey('short'), 'sh***')
  assert.strictEqual(config.maskKey(''), '(empty)')
  assert.strictEqual(config.maskKey(null), '(empty)')
  console.log('  ✓ maskKey hides middle of secrets')
}

function test_schema_version_stamped() {
  const encoded = config.encodeConfig({ geminiKeys: ['x'] })
  const decoded = config.decodeConfig(encoded)
  assert.strictEqual(decoded._v, config.SCHEMA_VERSION)
  console.log('  ✓ schema version stamped on encode')
}

function test_special_chars_in_keys() {
  // Some providers' keys have unusual chars; make sure we survive
  const cfg = {
    geminiKeys: ['AIza/with+slashes=and=padding'],
    opensubtitlesKey: 'sk-test_with-dashes_underscores',
  }
  const decoded = config.decodeConfig(config.encodeConfig(cfg))
  assert.strictEqual(decoded.geminiKeys[0], cfg.geminiKeys[0])
  assert.strictEqual(decoded.opensubtitlesKey, cfg.opensubtitlesKey)
  console.log('  ✓ special chars in keys survive roundtrip')
}

console.log('Running config tests...')
test_roundtrip_basic()
test_url_safe()
test_decode_garbage_throws()
test_decode_empty_returns_defaults()
test_validate_missing_keys()
test_validate_accepts_env_gemini()
test_validate_with_keys()
test_validate_filters_empty_keys()
test_mask_key()
test_schema_version_stamped()
test_special_chars_in_keys()
console.log('All config tests passed.')
