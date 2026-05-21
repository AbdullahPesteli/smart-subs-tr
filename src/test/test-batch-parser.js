'use strict'

// Unit tests for the batch parser's line-count integrity guarantees.
// This is the layer that prevents AI translation timecode drift —
// if the model returns wrong line count or leaks separator artifacts,
// these tests verify we catch it.

const assert = require('assert')
const { parseBatchOutput, buildBatchInput } = require('../translation/common')

function test_happy_path() {
  const input = buildBatchInput(['Hello', 'World', 'Goodbye'])
  // Simulate what a good model returns
  const modelOutput = '[1] Merhaba\n###\n[2] Dünya\n###\n[3] Güle güle'
  const result = parseBatchOutput(modelOutput, 3)
  assert.deepStrictEqual(result, ['Merhaba', 'Dünya', 'Güle güle'])
  console.log('  ✓ happy path: 3 in → 3 out, [N] stripped')
}

function test_returns_null_on_line_count_mismatch() {
  // Model merged 2 lines into 1 — parser should reject
  const modelOutput = '[1] Merhaba Dünya\n###\n[2] Güle güle'
  const result = parseBatchOutput(modelOutput, 3)
  assert.strictEqual(result, null)
  console.log('  ✓ rejects line-count mismatch (merge attempt)')
}

function test_recovers_when_separator_dropped() {
  // Model used [N] markers but forgot ### between blocks
  const modelOutput = '[1] Merhaba\n[2] Dünya\n[3] Güle güle'
  const result = parseBatchOutput(modelOutput, 3)
  assert.deepStrictEqual(result, ['Merhaba', 'Dünya', 'Güle güle'])
  console.log('  ✓ recovers when ### separator dropped but [N] present')
}

function test_strips_leading_marker_but_preserves_inline() {
  // Aslı #4 + Cenk-rerun #1: mid-text [N] is real dialogue content
  // (citations, years like [1971], footnote markers). Only the LEADING
  // protocol marker is stripped. The model echoing [2] inline becomes
  // legitimate dialogue content.
  const modelOutput = '[1] Merhaba [2] kardeş\n###\n[2] He was born in [1971]\n###\n[3] See note [3]'
  const result = parseBatchOutput(modelOutput, 3)
  assert.deepStrictEqual(result, ['Merhaba [2] kardeş', 'He was born in [1971]', 'See note [3]'])
  console.log('  ✓ strips LEADING [N] but preserves bracketed-number dialogue content')
}

function test_scrubs_separator_inside_text() {
  const modelOutput = '[1] First ### inline\n###\n[2] Second'
  const result = parseBatchOutput(modelOutput, 2)
  assert.deepStrictEqual(result, ['First inline', 'Second'])
  console.log('  ✓ scrubs ### separator leaked into translation text')
}

function test_returns_null_on_empty() {
  assert.strictEqual(parseBatchOutput('', 5), null)
  assert.strictEqual(parseBatchOutput(null, 5), null)
  console.log('  ✓ rejects empty model output')
}

function test_handles_multi_line_translation_in_one_block() {
  // A subtitle block can legitimately contain newlines (multi-line block).
  // The model should return the full block as a single [N] entry.
  const modelOutput = '[1] First line\nsecond line of same block\n###\n[2] Next block'
  const result = parseBatchOutput(modelOutput, 2)
  // Both lines of block 1 stay together; block 2 is separate
  assert.strictEqual(result.length, 2)
  assert.ok(result[0].includes('First line') && result[0].includes('second line'))
  assert.strictEqual(result[1], 'Next block')
  console.log('  ✓ preserves intra-block newlines (multi-line subtitle)')
}

function test_buildBatchInput_format() {
  const input = buildBatchInput(['A', 'B', 'C'])
  assert.strictEqual(input, '[1] A\n###\n[2] B\n###\n[3] C')
  console.log('  ✓ buildBatchInput produces expected [N]\\n###\\n format')
}

console.log('Running batch parser timecode-integrity tests...')
test_happy_path()
test_returns_null_on_line_count_mismatch()
test_recovers_when_separator_dropped()
test_strips_leading_marker_but_preserves_inline()
test_scrubs_separator_inside_text()
test_returns_null_on_empty()
test_handles_multi_line_translation_in_one_block()
test_buildBatchInput_format()
console.log('All batch parser tests passed.')
