'use strict'

const assert = require('assert')
const { parseSrt, rebuildSrt } = require('../srt-parser')

const SAMPLE_SRT = `﻿1
00:00:01,000 --> 00:00:03,500
Hello there.

2
00:00:04,000 --> 00:00:06,200
<i>How are you?</i>
- I'm fine.

3
00:00:07,000 --> 00:00:09,000  {\\an8}
{\\pos(100,200)}Top of screen

4
00:01:23,456 --> 00:01:25,789
Multi-line
with three
lines of text

5
00:02:00.000 --> 00:02:02.500
Dot decimal style
`

function test_parse_basic() {
  const blocks = parseSrt(SAMPLE_SRT)
  assert.strictEqual(blocks.length, 5, `Expected 5 blocks, got ${blocks.length}`)
  assert.strictEqual(blocks[0].index, 1)
  assert.strictEqual(blocks[0].startTime, '00:00:01,000')
  assert.strictEqual(blocks[0].endTime, '00:00:03,500')
  assert.strictEqual(blocks[0].text, 'Hello there.')
  console.log('  ✓ parses basic block')
}

function test_preserves_html_tags() {
  const blocks = parseSrt(SAMPLE_SRT)
  assert.ok(blocks[1].text.includes('<i>How are you?</i>'), '<i> tag preserved')
  console.log('  ✓ preserves <i> tags')
}

function test_preserves_position_tags() {
  const blocks = parseSrt(SAMPLE_SRT)
  assert.strictEqual(blocks[2].positioning, '{\\an8}')
  assert.ok(blocks[2].text.includes('{\\pos(100,200)}'), '{\\pos} preserved in text')
  console.log('  ✓ preserves {\\an8} and {\\pos} tags')
}

function test_multiline_text() {
  const blocks = parseSrt(SAMPLE_SRT)
  const lines = blocks[3].text.split('\n')
  assert.strictEqual(lines.length, 3, `Expected 3 lines, got ${lines.length}`)
  assert.strictEqual(lines[0], 'Multi-line')
  assert.strictEqual(lines[2], 'lines of text')
  console.log('  ✓ multi-line text preserved')
}

function test_dot_decimal_normalized() {
  const blocks = parseSrt(SAMPLE_SRT)
  // We normalize dot to comma so timestamps become canonical.
  assert.strictEqual(blocks[4].startTime, '00:02:00,000')
  assert.strictEqual(blocks[4].endTime, '00:02:02,500')
  console.log('  ✓ dot-decimal timestamps normalized to comma')
}

function test_bom_stripped() {
  const blocks = parseSrt(SAMPLE_SRT)
  // First char of first block should NOT be BOM
  assert.notStrictEqual(blocks[0].text.charCodeAt(0), 0xFEFF)
  console.log('  ✓ BOM stripped from first block')
}

function test_rebuild_roundtrip() {
  const blocks = parseSrt(SAMPLE_SRT)
  const rebuilt = rebuildSrt(blocks)
  const reparsed = parseSrt(rebuilt)
  assert.strictEqual(reparsed.length, blocks.length, 'block count preserved')
  for (let i = 0; i < blocks.length; i++) {
    assert.strictEqual(reparsed[i].startTime, blocks[i].startTime, `[${i}] startTime`)
    assert.strictEqual(reparsed[i].endTime, blocks[i].endTime, `[${i}] endTime`)
    assert.strictEqual(reparsed[i].text, blocks[i].text, `[${i}] text`)
  }
  console.log('  ✓ rebuild roundtrip preserves content')
}

function test_empty_string() {
  assert.deepStrictEqual(parseSrt(''), [])
  assert.deepStrictEqual(parseSrt('   \n\n  '), [])
  console.log('  ✓ empty string returns []')
}

function test_crlf_newlines() {
  const crlf = SAMPLE_SRT.replace(/\n/g, '\r\n')
  const blocks = parseSrt(crlf)
  assert.strictEqual(blocks.length, 5, 'CRLF should still parse to 5')
  console.log('  ✓ CRLF newlines handled')
}

function test_rebuild_renumbers_if_missing_index() {
  const blocks = [
    { startTime: '00:00:01,000', endTime: '00:00:02,000', text: 'A' },
    { startTime: '00:00:03,000', endTime: '00:00:04,000', text: 'B' },
  ]
  const rebuilt = rebuildSrt(blocks)
  assert.ok(rebuilt.startsWith('1\n'), 'first index should be 1')
  assert.ok(rebuilt.includes('\n2\n'), 'second index should be 2')
  console.log('  ✓ rebuild assigns indices when missing')
}

console.log('Running srt-parser tests...')
test_parse_basic()
test_preserves_html_tags()
test_preserves_position_tags()
test_multiline_text()
test_dot_decimal_normalized()
test_bom_stripped()
test_rebuild_roundtrip()
test_empty_string()
test_crlf_newlines()
test_rebuild_renumbers_if_missing_index()
console.log('All srt-parser tests passed.')
