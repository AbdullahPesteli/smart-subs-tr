'use strict'

// Live end-to-end smoke test. Exercises every step of the real pipeline
// from "user is watching Inception" → "TR subtitle returned":
//
//   1. parseStremioId          (id format recognition)
//   2. subtitle.fetchSubtitle  (OpenSubtitles V3, no key)
//   3. parseSrt                (SRT → blocks)
//   4. translation dispatcher  (Google Translate unofficial, no key)
//   5. rebuildSrt              (blocks → SRT)
//   6. cache.writeToCache      (file system)
//   7. cache.getCacheUrl       (HMAC-signed URL)
//
// We use Google Translate (unofficial) so the test runs without any user
// credentials. If you have a Gemini key, set GEMINI_API_KEY and the test
// will use Gemini for higher-quality translation.

const path = require('path')
const fs = require('fs')

// Make sure cache writes go to a test directory so we don't pollute the
// real one. Also force the master.key/secret-store to a temp location.
const TEST_CACHE = path.join(__dirname, '../../cache-test-e2e')
const TEST_DATA = path.join(__dirname, '../../data-test-e2e')
process.env.CACHE_DIR = TEST_CACHE
process.env.MASTER_KEY_PATH = path.join(TEST_DATA, 'master.key')
process.env.SECRET_STORE_PATH = path.join(TEST_DATA, 'store.json')
if (!fs.existsSync(TEST_CACHE)) fs.mkdirSync(TEST_CACHE, { recursive: true })
if (!fs.existsSync(TEST_DATA)) fs.mkdirSync(TEST_DATA, { recursive: true })

const { buildAddonForConfig } = require('../addon')
const cache = require('../cache')

function ms(label, t0) { return `${label} +${(Date.now() - t0).toFixed(0)}ms` }

async function main() {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.log('  LIVE END-TO-END SUBTITLE PIPELINE TEST')
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.log('')

  const useGemini = !!process.env.GEMINI_API_KEY
  console.log(`Translation provider: ${useGemini ? 'Google Gemini (real key)' : 'Google Translate (unofficial, no key)'}`)
  console.log('Subtitle source:      OpenSubtitles V3 proxy (no key)')
  console.log('Target language:      Turkish (tr)')
  console.log('')

  const config = {
    _providers: {
      subtitle: {
        opensubtitles: { enabled: true, impl: 'v3' },
      },
      translation: useGemini
        ? { gemini: { enabled: true, apiKeys: [process.env.GEMINI_API_KEY], model: 'gemini-3.1-flash-lite' } }
        : { gtranslate: { enabled: true } },
    },
    translationOrder: useGemini ? ['gemini'] : ['gtranslate'],
    sourceLang: 'en',
    targetLang: 'tr',
    hideSDH: true,
    forceSrtOutput: true,
    batchSize: 50,
    maxParallelBatches: 5,
  }

  console.log('━━ STEP 1: Build addon for config ━━')
  const t0 = Date.now()
  const addon = buildAddonForConfig(config)
  console.log(`  ready: ${addon.ready}`)
  console.log(`  errors: ${addon.errors.length === 0 ? 'none' : addon.errors.join(', ')}`)
  console.log(`  ${ms('built', t0)}`)
  if (!addon.ready) { console.error('  ✗ Addon not ready, aborting'); process.exit(1) }
  console.log('')

  // Test with a short, popular movie. The Big Lebowski (tt0118715) has
  // ~1500 lines — too long for a smoke test. Let's use a SHORT film:
  // "Plan 9 from Outer Space" (tt0052077, ~600 lines).
  // Actually let's use a famous movie that almost certainly has good subs:
  // "Inception" (tt1375666) — ~700 lines. Translation will take ~30-60s.
  const TEST_ID = process.env.TEST_ID || 'tt1375666'
  const targetLang = 'tr'

  console.log(`━━ STEP 2: Subtitle handler for ${TEST_ID} (movie) ━━`)
  const t1 = Date.now()
  const result = await addon.handler({
    type: 'movie',
    id: TEST_ID,
    extra: {},
    baseUrl: 'http://localhost:7050',
  })
  console.log(`  ${ms('handler returned', t1)}`)
  console.log(`  subtitles returned: ${result.subtitles?.length || 0}`)
  if (result.subtitles?.length > 0) {
    console.log(`  url:  ${result.subtitles[0].url}`)
    console.log(`  lang: ${result.subtitles[0].lang}`)
    console.log(`  id:   ${result.subtitles[0].id}`)
  } else {
    console.error('  ✗ No subtitles returned — translation pipeline failed')
    process.exit(1)
  }
  console.log('')

  console.log('━━ STEP 3: Read translated SRT from cache ━━')
  // The cache fingerprint must match what the handler used. Replicate it.
  const tx = config._providers?.translation || {}
  let cacheTag = 'gemini_default'
  for (const id of Object.keys(tx)) {
    if (tx[id]?.enabled) { cacheTag = `${id}_${(tx[id].model || '').replace(/[^a-zA-Z0-9]/g, '')}`; break }
  }
  const srtContent = await cache.readFromCache(TEST_ID, targetLang, cacheTag)
  if (!srtContent) {
    console.error('  ✗ Cache file not found')
    process.exit(1)
  }
  console.log(`  cache file: ${cache.getCachePath(TEST_ID, targetLang, cacheTag)}`)
  console.log(`  size: ${srtContent.length} chars`)

  // Show first 5 blocks
  const blocks = srtContent.split(/\n\n/).slice(0, 5)
  console.log('')
  console.log('━━ STEP 4: First 5 translated blocks ━━')
  for (const b of blocks) {
    console.log('  ' + b.split('\n').join('\n  '))
    console.log('  ---')
  }
  console.log('')

  console.log('━━ STEP 5: Re-request (should be cache HIT, instant) ━━')
  const t2 = Date.now()
  await addon.handler({ type: 'movie', id: TEST_ID, extra: {}, baseUrl: 'http://localhost:7050' })
  console.log(`  ${ms('re-request', t2)} ${(Date.now() - t2) < 100 ? '✓ cache hit' : '⚠ unexpectedly slow'}`)
  console.log('')

  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.log('  ✓ END-TO-END PIPELINE WORKS')
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
}

main().catch(err => {
  console.error('\n✗ E2E test FAILED:')
  console.error(err)
  process.exit(1)
})
