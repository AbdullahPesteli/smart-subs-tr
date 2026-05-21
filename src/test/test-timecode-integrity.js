'use strict'

// Timecode integrity test. The #1 complaint about AI subtitle addons is that
// translations "drift off sync" — multiple lines bunching up on screen,
// translation overflowing past its allotted time, original SRT timing
// shattered. This test verifies that for every translated block:
//
//   1. There are EXACTLY the same number of output blocks as input blocks
//   2. Each output block keeps the EXACT same start time and end time
//   3. Each output block keeps its sequential index
//   4. No translated text leaks the [N] marker or ### separator from the
//      batch protocol (would corrupt the displayed line)
//
// Uses Google Translate (no key) so the test runs anywhere.

const path = require('path')
const fs = require('fs')

const TEST_CACHE = path.join(__dirname, '../../cache-test-timecode')
const TEST_DATA = path.join(__dirname, '../../data-test-timecode')
process.env.CACHE_DIR = TEST_CACHE
process.env.MASTER_KEY_PATH = path.join(TEST_DATA, 'master.key')
process.env.SECRET_STORE_PATH = path.join(TEST_DATA, 'store.json')
if (!fs.existsSync(TEST_CACHE)) fs.mkdirSync(TEST_CACHE, { recursive: true })
if (!fs.existsSync(TEST_DATA)) fs.mkdirSync(TEST_DATA, { recursive: true })

const { parseSrt } = require('../srt-parser')

// Synthetic SRT with tight timing — a real subtitle pattern where each line
// must occupy its exact slot, no overlaps allowed.
const TEST_SRT = `1
00:00:01,000 --> 00:00:02,500
Hello, my name is John.

2
00:00:02,800 --> 00:00:04,200
Nice to meet you.

3
00:00:04,500 --> 00:00:06,000
What's your name?

4
00:00:06,200 --> 00:00:08,000
I'm afraid I have to go now.

5
00:00:08,500 --> 00:00:11,500
This is a much longer sentence that takes up the entire line, three seconds full.

6
00:00:12,000 --> 00:00:13,000
Goodbye.

7
00:00:13,500 --> 00:00:15,000
See you tomorrow.

8
00:00:15,500 --> 00:00:17,000
Take care.
`

async function main() {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.log('  TIMECODE INTEGRITY TEST')
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.log('')

  const sourceBlocks = parseSrt(TEST_SRT)
  console.log(`Source: ${sourceBlocks.length} blocks`)
  console.log('Source timecodes:')
  for (const b of sourceBlocks) {
    console.log(`  [${b.index}] ${b.startTime} --> ${b.endTime}  "${b.text.slice(0, 50)}${b.text.length > 50 ? '…' : ''}"`)
  }
  console.log('')

  // Run the actual translation pipeline
  const dispatcher = require('../translation')
  const tx = dispatcher.buildDispatcher({
    _providers: { translation: { gtranslate: { enabled: true } } },
    translationOrder: ['gtranslate'],
    sourceLang: 'en',
    targetLang: 'tr',
    batchSize: 50,
    maxParallelBatches: 5,
  })

  console.log('Translating with gtranslate (no key)...')
  const t0 = Date.now()
  const translated = await tx.translateBlocks(sourceBlocks, () => {})
  console.log(`Translation took ${Date.now() - t0}ms`)
  console.log('')

  // === ASSERTIONS ===
  const issues = []
  const checks = []

  // Check 1: Same number of blocks
  if (translated.length !== sourceBlocks.length) {
    issues.push(`BLOCK COUNT MISMATCH: ${sourceBlocks.length} in, ${translated.length} out`)
  } else {
    checks.push(`✓ Block count preserved (${sourceBlocks.length} → ${translated.length})`)
  }

  // Check 2: Each block keeps timecode
  let timecodeOk = true
  for (let i = 0; i < Math.min(translated.length, sourceBlocks.length); i++) {
    if (translated[i].startTime !== sourceBlocks[i].startTime) {
      issues.push(`BLOCK ${i + 1}: start changed "${sourceBlocks[i].startTime}" → "${translated[i].startTime}"`)
      timecodeOk = false
    }
    if (translated[i].endTime !== sourceBlocks[i].endTime) {
      issues.push(`BLOCK ${i + 1}: end changed "${sourceBlocks[i].endTime}" → "${translated[i].endTime}"`)
      timecodeOk = false
    }
    if (translated[i].index !== sourceBlocks[i].index) {
      issues.push(`BLOCK ${i + 1}: index drifted ${sourceBlocks[i].index} → ${translated[i].index}`)
      timecodeOk = false
    }
  }
  if (timecodeOk) checks.push(`✓ All ${translated.length} blocks keep exact start/end/index`)

  // Check 3: No [N] marker leak in translated text
  let markerLeak = false
  for (const b of translated) {
    if (/\[\d+\]/.test(b.text)) {
      issues.push(`BLOCK ${b.index}: leaked [N] marker in text: "${b.text}"`)
      markerLeak = true
    }
    if (b.text.includes('###')) {
      issues.push(`BLOCK ${b.index}: leaked ### separator in text: "${b.text}"`)
      markerLeak = true
    }
  }
  if (!markerLeak) checks.push(`✓ No [N] marker or ### separator leaks into translation`)

  // Check 4: No blocks accidentally merged (translation 3x longer than source)
  // is a soft warning, not an error (some languages naturally expand)
  let bloated = 0
  const warnings = []
  for (let i = 0; i < translated.length; i++) {
    const srcLen = sourceBlocks[i].text.length
    const txLen = translated[i].text.length
    if (srcLen > 10 && txLen > srcLen * 4) {
      warnings.push(`BLOCK ${i + 1} suspiciously bloated: src=${srcLen}ch → tx=${txLen}ch · "${translated[i].text.slice(0, 80)}"`)
      bloated += 1
    }
  }
  if (bloated === 0) checks.push(`✓ No suspiciously bloated translations (no merged-then-not-split anti-pattern)`)
  else warnings.unshift(`⚠ ${bloated} block(s) significantly longer than source (could indicate merge)`)

  // Check 5: Reading speed sanity (each block readable in its time slot)
  // Typical norm: 17 chars/sec for subtitle reading
  let unreadable = 0
  for (const b of translated) {
    const durMs = parseTimeMs(b.endTime) - parseTimeMs(b.startTime)
    const durSec = durMs / 1000
    const charsPerSec = b.text.length / Math.max(durSec, 0.1)
    if (charsPerSec > 35) {
      unreadable += 1
      warnings.push(`BLOCK ${b.index} too fast: ${b.text.length} chars in ${durSec.toFixed(1)}s = ${charsPerSec.toFixed(0)} ch/s (norm: ≤17)`)
    }
  }
  if (unreadable === 0) checks.push(`✓ All translations fit their time slot at reasonable reading speed`)

  // === REPORT ===
  console.log('━━ CHECKS ━━')
  for (const c of checks) console.log(`  ${c}`)
  if (warnings.length > 0) {
    console.log('')
    console.log('━━ WARNINGS (soft) ━━')
    for (const w of warnings) console.log(`  ${w}`)
  }
  if (issues.length > 0) {
    console.log('')
    console.log('━━ ✗ HARD FAILURES ━━')
    for (const i of issues) console.log(`  ✗ ${i}`)
  }
  console.log('')

  // === Show side-by-side comparison ===
  console.log('━━ Side-by-side ━━')
  for (let i = 0; i < translated.length; i++) {
    const s = sourceBlocks[i]
    const t = translated[i]
    console.log(`  [${s.index}] ${s.startTime}--${s.endTime}`)
    console.log(`       EN: ${s.text}`)
    console.log(`       TR: ${t.text}`)
    console.log(`       check: tx.startTime=${t.startTime} tx.endTime=${t.endTime} match=${s.startTime === t.startTime && s.endTime === t.endTime ? '✓' : '✗'}`)
    console.log('')
  }

  // Cleanup
  fs.rmSync(TEST_CACHE, { recursive: true, force: true })
  fs.rmSync(TEST_DATA, { recursive: true, force: true })

  if (issues.length > 0) {
    console.log(`✗ ${issues.length} HARD FAILURE(S) — timecode integrity broken`)
    process.exit(1)
  }
  console.log(`✓ ALL ${checks.length} INTEGRITY CHECKS PASSED`)
  console.log(`  ${warnings.length} soft warning(s) (reading-speed style hints)`)
}

function parseTimeMs(s) {
  const m = s.match(/(\d+):(\d+):(\d+)[,.](\d+)/)
  if (!m) return 0
  return (+m[1]) * 3600000 + (+m[2]) * 60000 + (+m[3]) * 1000 + (+m[4])
}

main().catch(err => { console.error(err); process.exit(1) })
