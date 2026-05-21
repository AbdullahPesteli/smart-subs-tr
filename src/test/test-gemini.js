'use strict'

const assert = require('assert')
const { buildTranslator, _internal } = require('../gemini')

// ---- Unit tests (no API call) ----

function test_buildBatchInput_format() {
  const lines = ['Hello.', 'How are you?', 'Goodbye.']
  const out = _internal.buildBatchInput(lines)
  assert.ok(out.startsWith('[1] Hello.'), 'starts with [1]')
  assert.ok(out.includes('[2] How are you?'))
  assert.ok(out.includes('[3] Goodbye.'))
  console.log('  ✓ buildBatchInput numbers lines')
}

function test_parseBatchOutput_happy_path() {
  const lines = ['Hello.', 'How are you?', 'Goodbye.']
  const input = _internal.buildBatchInput(lines)
  // Simulate a perfect model response
  const fakeResponse = '[1] Merhaba.\n###\n[2] Nasılsın?\n###\n[3] Hoşça kal.'
  const parsed = _internal.parseBatchOutput(fakeResponse, 3)
  assert.deepStrictEqual(parsed, ['Merhaba.', 'Nasılsın?', 'Hoşça kal.'])
  console.log('  ✓ parseBatchOutput happy path')
}

function test_parseBatchOutput_recovers_when_delimiter_dropped() {
  // Model returned correct content but dropped our delimiter
  const fakeResponse = '[1] Merhaba.\n\n[2] Nasılsın?\n\n[3] Hoşça kal.'
  const parsed = _internal.parseBatchOutput(fakeResponse, 3)
  assert.deepStrictEqual(parsed, ['Merhaba.', 'Nasılsın?', 'Hoşça kal.'])
  console.log('  ✓ parseBatchOutput recovers when delimiter is replaced with blank lines')
}

function test_parseBatchOutput_returns_null_on_mismatch() {
  // Model returned only 2 lines but we expected 3
  const fakeResponse = '[1] Merhaba.\n###\n[2] Nasılsın?'
  const parsed = _internal.parseBatchOutput(fakeResponse, 3)
  assert.strictEqual(parsed, null)
  console.log('  ✓ parseBatchOutput returns null on count mismatch')
}

function test_chunkArray() {
  const arr = [1, 2, 3, 4, 5, 6, 7]
  assert.deepStrictEqual(_internal.chunkArray(arr, 3), [[1, 2, 3], [4, 5, 6], [7]])
  assert.deepStrictEqual(_internal.chunkArray(arr, 10), [[1, 2, 3, 4, 5, 6, 7]])
  assert.deepStrictEqual(_internal.chunkArray([], 3), [])
  console.log('  ✓ chunkArray')
}

function test_stripIndex() {
  assert.strictEqual(_internal.stripIndex('[1] Merhaba.'), 'Merhaba.')
  assert.strictEqual(_internal.stripIndex('[42] Foo bar'), 'Foo bar')
  assert.strictEqual(_internal.stripIndex('No prefix here'), 'No prefix here')
  console.log('  ✓ stripIndex')
}

function test_buildTranslator_requires_key() {
  assert.throws(() => buildTranslator({ geminiKeys: [] }), /at least one Gemini API key/)
  assert.throws(() => buildTranslator({}), /at least one Gemini API key/)
  console.log('  ✓ buildTranslator requires at least one key')
}

console.log('Running gemini unit tests...')
test_buildBatchInput_format()
test_parseBatchOutput_happy_path()
test_parseBatchOutput_recovers_when_delimiter_dropped()
test_parseBatchOutput_returns_null_on_mismatch()
test_chunkArray()
test_stripIndex()
test_buildTranslator_requires_key()
console.log('All gemini unit tests passed.\n')

// ---- Live test (only if GEMINI_API_KEY is set) ----

const liveKey = process.env.GEMINI_API_KEY
if (!liveKey) {
  console.log('Skipping live Gemini API test (set GEMINI_API_KEY to enable).')
  process.exit(0)
}

;(async () => {
  console.log('Running live Gemini API test...')
  const translator = buildTranslator({
    geminiKeys: [liveKey],
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
    batchSize: 50,
    maxParallelBatches: 2,
    sourceLang: 'en',
    targetLang: 'tr',
  })

  const blocks = [
    { index: 1, startTime: '00:00:01,000', endTime: '00:00:03,000', text: 'Hello, my name is John.' },
    { index: 2, startTime: '00:00:04,000', endTime: '00:00:06,000', text: 'How are you doing today?' },
    { index: 3, startTime: '00:00:07,000', endTime: '00:00:09,000', text: '<i>I am fine, thanks.</i>' },
    { index: 4, startTime: '00:00:10,000', endTime: '00:00:12,000', text: "Let's go to the park." },
    { index: 5, startTime: '00:00:13,000', endTime: '00:00:15,000', text: 'See you tomorrow!' },
  ]

  const t0 = Date.now()
  const translated = await translator.translateBlocks(blocks, (done, total) => {
    console.log(`  progress ${done}/${total}`)
  })
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)

  console.log(`  Completed in ${elapsed}s`)
  console.log('  --- Translations ---')
  for (const b of translated) {
    console.log(`  [${b.index}] ${b.text}`)
  }
  assert.strictEqual(translated.length, blocks.length)
  for (const b of translated) {
    assert.ok(b.text, `block ${b.index} has text`)
    assert.notStrictEqual(b.text.trim(), '', `block ${b.index} non-empty`)
  }
  console.log('Live Gemini test passed.')
})().catch(err => {
  console.error('Live Gemini test FAILED:', err.message)
  process.exit(1)
})
