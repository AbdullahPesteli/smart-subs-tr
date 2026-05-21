'use strict'

// Timestamp fidelity proof. Verifies that timing is taken VERBATIM from the
// subtitle author's original SRT, with ZERO modification by the translation
// pipeline. No reading-speed cap. No length-based shifting. No smart
// redistribution. The author's timing is the only authority.

const assert = require('assert')
const path = require('path')
const fs = require('fs')

const TEST_CACHE = path.join(__dirname, '../../cache-test-fidelity')
const TEST_DATA = path.join(__dirname, '../../data-test-fidelity')
process.env.CACHE_DIR = TEST_CACHE
process.env.MASTER_KEY_PATH = path.join(TEST_DATA, 'master.key')
process.env.SECRET_STORE_PATH = path.join(TEST_DATA, 'store.json')
if (!fs.existsSync(TEST_CACHE)) fs.mkdirSync(TEST_CACHE, { recursive: true })
if (!fs.existsSync(TEST_DATA)) fs.mkdirSync(TEST_DATA, { recursive: true })

const { parseSrt, rebuildSrt } = require('../srt-parser')
const dispatcher = require('../translation')

const SRT = `1
00:00:01,000 --> 00:00:02,500
Hi.

2
00:00:02,700 --> 00:00:04,000
Hello.

3
00:00:04,200 --> 00:00:05,000
Wait!

4
00:00:05,100 --> 00:00:09,000
This is a deliberately long source line, but the time slot is fixed by the author.

5
00:00:09,200 --> 00:00:10,000
Short.

6
00:00:10,200 --> 00:00:11,000
Bye.
`

function parseTimeMs(s) {
  const m = s.match(/(\d+):(\d+):(\d+)[,.](\d+)/)
  if (!m) return 0
  return (+m[1]) * 3600000 + (+m[2]) * 60000 + (+m[3]) * 1000 + (+m[4])
}

async function main() {
  console.log('TIMESTAMP FIDELITY PROOF')
  console.log('"Altyazicinin ayarladigi gibi olsun"')
  console.log('')

  const sourceBlocks = parseSrt(SRT)
  console.log('Source ' + sourceBlocks.length + ' blocks. Authored timing:')
  for (const b of sourceBlocks) {
    console.log('  [' + b.index + ']  ' + b.startTime + '  -->  ' + b.endTime)
  }
  console.log('')

  const tx = dispatcher.buildDispatcher({
    _providers: { translation: { gtranslate: { enabled: true } } },
    translationOrder: ['gtranslate'],
    sourceLang: 'en',
    targetLang: 'tr',
  })

  console.log('Running translation (Google Translate, no key)...')
  const translated = await tx.translateBlocks(sourceBlocks, () => {})

  console.log('')
  console.log('Per-block: SOURCE vs OUTPUT timestamps')
  for (let i = 0; i < sourceBlocks.length; i++) {
    const s = sourceBlocks[i]
    const t = translated[i]
    const startMatch = s.startTime === t.startTime
    const endMatch = s.endTime === t.endTime
    const indexMatch = s.index === t.index
    const sym = startMatch && endMatch && indexMatch ? 'OK' : 'FAIL'
    console.log('  [' + sym + '] block ' + s.index + ': src ' + s.startTime + '--' + s.endTime + ' | out ' + t.startTime + '--' + t.endTime)
    console.log('         EN: ' + s.text)
    console.log('         TR: ' + t.text)
  }
  console.log('')

  assert.strictEqual(translated.length, sourceBlocks.length, 'BLOCK COUNT MUST MATCH')
  for (let i = 0; i < sourceBlocks.length; i++) {
    assert.strictEqual(translated[i].startTime, sourceBlocks[i].startTime, 'block ' + (i + 1) + ' startTime drift')
    assert.strictEqual(translated[i].endTime, sourceBlocks[i].endTime, 'block ' + (i + 1) + ' endTime drift')
    assert.strictEqual(translated[i].index, sourceBlocks[i].index, 'block ' + (i + 1) + ' index drift')
  }

  console.log('No-overlap check: each block starts AFTER previous block ends')
  let overlaps = 0
  for (let i = 1; i < translated.length; i++) {
    const prevEnd = parseTimeMs(translated[i - 1].endTime)
    const curStart = parseTimeMs(translated[i].startTime)
    if (curStart < prevEnd) {
      console.log('  FAIL: block ' + translated[i].index + ' starts at ' + translated[i].startTime + ' but block ' + translated[i - 1].index + ' ends at ' + translated[i - 1].endTime)
      overlaps += 1
    }
  }
  if (overlaps === 0) console.log('  OK: no overlaps, all blocks chronologically separated as author intended')
  console.log('')

  const rebuilt = rebuildSrt(translated)
  console.log('Rebuilt SRT (raw):')
  console.log(rebuilt.split('\n\n').slice(0, 6).join('\n\n'))
  console.log('')

  for (const b of sourceBlocks) {
    assert.ok(
      rebuilt.includes(b.startTime + ' --> ' + b.endTime),
      'Source timestamp line "' + b.startTime + ' --> ' + b.endTime + '" missing from output'
    )
  }

  fs.rmSync(TEST_CACHE, { recursive: true, force: true })
  fs.rmSync(TEST_DATA, { recursive: true, force: true })

  console.log('================================================')
  console.log('  OK ' + sourceBlocks.length + ' blocks: timing 1:1, byte-exact')
  console.log('  OK 0 overlaps, 0 timestamp drift, 0 block-count change')
  console.log('  OK Output SRT contains every source HH:MM:SS,mmm --> HH:MM:SS,mmm verbatim')
  console.log('  OK ZERO reading-speed cap, ZERO shifting, ZERO merging')
  console.log('================================================')
}

main().catch(function (e) { console.error(e); process.exit(1) })
