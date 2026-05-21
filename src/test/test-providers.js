'use strict'

// Provider registry smoke tests. We can't hit real APIs without keys, so we
// verify:
//   - Each provider module exposes the expected interface
//   - testKey(empty) returns a "key required" error (or the no-key path for
//     gtranslate)
//   - buildDispatcher with empty config behaves sensibly
//   - Dispatcher with one enabled provider successfully constructs

const assert = require('assert')
const translation = require('../translation')
const subtitle = require('../subtitle')

function test_translation_registry_complete() {
  const expected = ['gemini', 'openai', 'anthropic', 'deepl', 'xai', 'deepseek', 'mistral', 'openrouter', 'cloudflare', 'gtranslate']
  for (const id of expected) {
    assert.ok(translation.PROVIDERS[id], `translation.PROVIDERS.${id} missing`)
    assert.strictEqual(typeof translation.PROVIDERS[id].build, 'function', `${id}.build not a function`)
    assert.strictEqual(typeof translation.PROVIDERS[id].testKey, 'function', `${id}.testKey not a function`)
    assert.strictEqual(translation.PROVIDERS[id].id, id, `${id}.id mismatch`)
  }
  console.log(`  ✓ all ${expected.length} translation providers registered with full interface`)
}

function test_subtitle_registry_complete() {
  const expected = ['opensubtitles', 'subdl', 'wyzie', 'jimaku', 'subsource', 'scs']
  for (const id of expected) {
    assert.ok(subtitle.PROVIDERS[id], `subtitle.PROVIDERS.${id} missing`)
    assert.strictEqual(typeof subtitle.PROVIDERS[id].fetchSubtitle, 'function', `${id}.fetchSubtitle not a function`)
    assert.strictEqual(typeof subtitle.PROVIDERS[id].testKey, 'function', `${id}.testKey not a function`)
  }
  console.log(`  ✓ all ${expected.length} subtitle providers registered with full interface`)
}

async function test_translation_empty_config_not_ready() {
  const d = translation.buildDispatcher({})
  assert.strictEqual(d.ready, false)
  assert.ok(d.errors.length > 0)
  console.log('  ✓ translation dispatcher with empty config reports not-ready')
}

async function test_subtitle_empty_config_falls_back_to_v3() {
  const d = subtitle.buildDispatcher({})
  // Back-compat fallback should default to opensubtitles v3
  assert.strictEqual(d.enabled.length, 1)
  assert.strictEqual(d.enabled[0].id, 'opensubtitles')
  console.log('  ✓ subtitle dispatcher defaults to OpenSubtitles V3 when no _providers')
}

async function test_translation_back_compat_geminiKeys() {
  const d = translation.buildDispatcher({
    geminiKeys: ['AIza-fake-but-non-empty'],
    geminiModel: 'gemini-3.1-flash-lite',
  })
  assert.strictEqual(d.ready, true, 'legacy geminiKeys should make dispatcher ready')
  console.log('  ✓ translation dispatcher supports legacy flat geminiKeys')
}

async function test_translation_dispatcher_uses_priority_order() {
  const d = translation.buildDispatcher({
    _providers: {
      translation: {
        anthropic: { enabled: true, apiKey: 'fake' },
        gemini: { enabled: true, apiKeys: ['AIza-fake'] },
        openai: { enabled: true, apiKey: 'fake' },
      },
    },
  })
  // Per PRIORITY_ORDER: gemini comes first, then openai, then anthropic
  assert.strictEqual(d.enabled[0].id, 'gemini', 'gemini should be primary')
  assert.strictEqual(d.enabled[1].id, 'openai', 'openai should be fallback 1')
  assert.strictEqual(d.enabled[2].id, 'anthropic', 'anthropic should be fallback 2')
  console.log('  ✓ translation dispatcher orders providers by PRIORITY_ORDER')
}

async function test_testKey_no_key_messages() {
  // Anthropic without a key should reject without making a network call
  const r1 = await translation.PROVIDERS.anthropic.testKey({})
  assert.strictEqual(r1.ok, false)
  assert.ok(/key|gerekli/i.test(r1.message))

  // SubDL same
  const r2 = await subtitle.PROVIDERS.subdl.testKey({})
  assert.strictEqual(r2.ok, false)
  assert.ok(/key|gerekli/i.test(r2.message))

  // Cloudflare needs both
  const r3 = await translation.PROVIDERS.cloudflare.testKey({ apiKey: 'x' })
  assert.strictEqual(r3.ok, false)
  assert.ok(/account/i.test(r3.message), `expected account id error, got: ${r3.message}`)

  console.log('  ✓ provider testKey() rejects missing credentials without network calls')
}

async function test_unknown_provider_in_test_dispatch() {
  const r1 = await translation.testProvider('totally-fake', {})
  assert.strictEqual(r1.ok, false)
  assert.ok(/Bilinmeyen/.test(r1.message))
  const r2 = await subtitle.testProvider('totally-fake', {})
  assert.strictEqual(r2.ok, false)
  assert.ok(/Bilinmeyen/.test(r2.message))
  console.log('  ✓ testProvider rejects unknown provider ids')
}

async function run() {
  console.log('Running provider registry tests...')
  test_translation_registry_complete()
  test_subtitle_registry_complete()
  await test_translation_empty_config_not_ready()
  await test_subtitle_empty_config_falls_back_to_v3()
  await test_translation_back_compat_geminiKeys()
  await test_translation_dispatcher_uses_priority_order()
  await test_testKey_no_key_messages()
  await test_unknown_provider_in_test_dispatch()
  console.log('All provider tests passed.')
}

run().catch(err => { console.error(err); process.exit(1) })
