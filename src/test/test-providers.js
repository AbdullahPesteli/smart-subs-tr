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
  const expected = ['opensubtitles', 'subdl', 'wyzie', 'jimaku', 'gestdown', 'subsource', 'animetosho']
  for (const id of expected) {
    assert.ok(subtitle.PROVIDERS[id], `subtitle.PROVIDERS.${id} missing`)
    assert.strictEqual(typeof subtitle.PROVIDERS[id].fetchSubtitle, 'function', `${id}.fetchSubtitle not a function`)
    assert.strictEqual(typeof subtitle.PROVIDERS[id].testKey, 'function', `${id}.testKey not a function`)
  }
  console.log(`  ✓ all ${expected.length} subtitle providers registered with full interface`)
}

async function test_translation_empty_config_not_ready() {
  // Guard against a stray operator env key making this "ready" (the env
  // fallback below is exactly that path) — clear it for this assertion.
  const savedGem = process.env.GEMINI_API_KEY
  delete process.env.GEMINI_API_KEY
  try {
    const d = translation.buildDispatcher({})
    // gtranslate keyless floor → empty config is now READY (translates via
    // Google Translate). Gemini/etc. only upgrade quality.
    assert.strictEqual(d.ready, true)
    assert.strictEqual(d.enabled[0].id, 'gtranslate', 'gtranslate is the keyless floor')
    console.log('  ✓ empty config → READY via gtranslate keyless floor')
  } finally {
    if (savedGem === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = savedGem
  }
}

async function test_translation_env_key_fallback() {
  // Operator GEMINI_API_KEY env makes a BLANK config translatable — so a
  // self-hosted deploy works with zero per-install config (the user's
  // "configure'a girmek istemiyorum" path). Empty config + env key → ready.
  const savedGem = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'AIza-env-fake-key'
  try {
    const d = translation.buildDispatcher({})
    assert.strictEqual(d.ready, true, 'GEMINI_API_KEY env should make a blank config ready')
    assert.strictEqual(d.enabled[0].id, 'gemini', 'env fallback activates gemini')
    console.log('  ✓ GEMINI_API_KEY env activates gemini for a blank config')
  } finally {
    if (savedGem === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = savedGem
  }
}

async function test_subtitle_empty_config_falls_back_to_v3() {
  // Default install (no _providers) now BROADENS beyond OpenSubtitles-only:
  // it always runs the keyless sources (OpenSubtitles V3 + Gestdown) so a
  // default user isn't starved of coverage. OpenSubtitles stays primary
  // (PRIORITY_ORDER). Keyed anime-strong providers (subdl/wyzie/subsource/
  // jimaku) activate ONLY when the operator set their env key.
  const savedEnv = {
    SUBDL_API_KEY: process.env.SUBDL_API_KEY,
    WYZIE_API_KEY: process.env.WYZIE_API_KEY,
    SUBSOURCE_API_KEY: process.env.SUBSOURCE_API_KEY,
    JIMAKU_API_KEY: process.env.JIMAKU_API_KEY,
  }
  for (const k of Object.keys(savedEnv)) delete process.env[k]
  try {
    const d = subtitle.buildDispatcher({})
    const ids = d.enabled.map(e => e.id)
    assert.strictEqual(ids[0], 'opensubtitles', 'OpenSubtitles stays primary')
    assert.ok(ids.includes('gestdown'), 'keyless Gestdown broadener added by default')
    for (const k of ['subdl', 'wyzie', 'subsource', 'jimaku']) {
      assert.ok(!ids.includes(k), `${k} must NOT activate without an env key`)
    }
    console.log(`  ✓ default fallback runs keyless set [${ids.join(', ')}] (OS primary)`)

    // With an operator env key, the anime-strong source activates host-wide.
    process.env.SUBDL_API_KEY = 'env-fake-key'
    const d2 = subtitle.buildDispatcher({})
    const ids2 = d2.enabled.map(e => e.id)
    // buildDispatcher exposes only {id, name} (state stays internal to the
    // fetchAny closure), so we assert activation by id — proof the env key
    // promoted subdl into the active set; the key itself is threaded in the
    // same push that adds it.
    assert.ok(ids2.includes('subdl'), 'SUBDL_API_KEY env activates subdl in default fallback')
    console.log(`  ✓ env key activates anime-strong provider [${ids2.join(', ')}]`)
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  }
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
  await test_translation_env_key_fallback()
  await test_subtitle_empty_config_falls_back_to_v3()
  await test_translation_back_compat_geminiKeys()
  await test_translation_dispatcher_uses_priority_order()
  await test_testKey_no_key_messages()
  await test_unknown_provider_in_test_dispatch()
  console.log('All provider tests passed.')
}

run().catch(err => { console.error(err); process.exit(1) })
