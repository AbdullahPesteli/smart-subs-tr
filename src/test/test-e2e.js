'use strict'

// End-to-end pipeline test. Runs the full flow:
//   OpenSubtitles search → download → SRT parse → Gemini translate → SRT rebuild
// Writes the result to ./test-output.srt.
//
// Usage:
//   GEMINI_API_KEY=... OPENSUBTITLES_API_KEY=... node src/test/test-e2e.js [movieImdbId | seriesImdbId:S:E]
//
// Defaults to Inception (tt1375666) if no arg is passed.

require('dotenv').config()

const fs = require('fs')
const path = require('path')
const { fetchEnglishSubtitle } = require('../opensubtitles')
const { parseSrt, rebuildSrt } = require('../srt-parser')
const { buildTranslator } = require('../gemini')
const { applyDefaults, maskKey } = require('../config')

const gKey = process.env.GEMINI_API_KEY
const osKey = process.env.OPENSUBTITLES_API_KEY

if (!gKey) {
  console.error('FATAL: set GEMINI_API_KEY env var to run the E2E test.')
  process.exit(1)
}
if (!osKey) {
  console.error('FATAL: set OPENSUBTITLES_API_KEY env var to run the E2E test.')
  process.exit(1)
}

const arg = process.argv[2] || 'tt1375666'
const parts = arg.split(':')
let type, imdbId, season = null, episode = null
if (parts.length === 1) {
  type = 'movie'
  imdbId = parts[0]
} else if (parts.length === 3) {
  type = 'series'
  imdbId = parts[0]
  season = Number(parts[1])
  episode = Number(parts[2])
} else {
  console.error('Usage: node test-e2e.js [ttXXXXXX | ttXXXXXX:S:E]')
  process.exit(1)
}

;(async () => {
  const totalStart = Date.now()
  console.log(`╔══ E2E TEST ═══════════════════════════════╗`)
  console.log(`║ Target: ${type} ${imdbId}${season ? ` S${season}E${episode}` : ''}`)
  console.log(`║ Gemini key: ${maskKey(gKey)}`)
  console.log(`║ OpenSubtitles key: ${maskKey(osKey)}`)
  console.log(`╚════════════════════════════════════════════╝`)

  // 1. Fetch English SRT
  console.log('\n[1/4] Fetching English subtitle from OpenSubtitles...')
  const t1 = Date.now()
  const result = await fetchEnglishSubtitle({
    apiKey: osKey,
    type, imdbId, season, episode,
  })
  if (!result) {
    console.error('FAIL: no subtitle found.')
    process.exit(1)
  }
  console.log(`      ✓ ${result.srtText.length} chars in ${((Date.now() - t1) / 1000).toFixed(1)}s`)
  console.log(`        release: ${result.meta?.release || '(unknown)'}`)

  // 2. Parse
  console.log('\n[2/4] Parsing SRT...')
  const blocks = parseSrt(result.srtText)
  console.log(`      ✓ ${blocks.length} blocks parsed`)
  if (blocks.length === 0) {
    console.error('FAIL: zero blocks parsed.')
    process.exit(1)
  }

  // 3. Translate
  console.log(`\n[3/4] Translating to Turkish via gemini-3.1-flash-lite...`)
  const t3 = Date.now()
  const cfg = applyDefaults({ geminiKeys: [gKey], targetLang: 'tr', sourceLang: 'en' })
  const translator = buildTranslator(cfg)
  const translated = await translator.translateBlocks(blocks, (done, total) => {
    process.stdout.write(`      progress ${done}/${total}\r`)
  })
  const translateTime = ((Date.now() - t3) / 1000).toFixed(1)
  console.log(`\n      ✓ ${translated.length} blocks translated in ${translateTime}s`)

  // Quick quality check
  const empty = translated.filter(b => !b.text || b.text.trim() === '').length
  const sameAsSource = translated.filter((b, i) => b.text === blocks[i].text).length
  console.log(`        empty: ${empty}, unchanged-from-source: ${sameAsSource}`)
  if (empty > 0) console.warn('      ⚠ some translated lines are empty')

  // 4. Rebuild + write
  console.log('\n[4/4] Rebuilding SRT and writing test-output.srt...')
  const outSrt = rebuildSrt(translated)
  const outPath = path.join(process.cwd(), 'test-output.srt')
  fs.writeFileSync(outPath, outSrt, { encoding: 'utf8' })
  console.log(`      ✓ ${outSrt.length} bytes → ${outPath}`)

  const totalTime = ((Date.now() - totalStart) / 1000).toFixed(1)
  console.log(`\n╔══ DONE in ${totalTime}s ════════════════════╗`)
  console.log(`║  Open test-output.srt to inspect quality.`)
  console.log(`╚════════════════════════════════════════════╝`)

  // Sample preview
  console.log('\n--- Sample (first 5 blocks) ---')
  for (let i = 0; i < Math.min(5, translated.length); i++) {
    console.log(`[${blocks[i].index}] EN: ${blocks[i].text.slice(0, 60)}${blocks[i].text.length > 60 ? '…' : ''}`)
    console.log(`     TR: ${translated[i].text.slice(0, 60)}${translated[i].text.length > 60 ? '…' : ''}`)
  }
})().catch(err => {
  console.error('E2E FAILED:', err)
  process.exit(1)
})
