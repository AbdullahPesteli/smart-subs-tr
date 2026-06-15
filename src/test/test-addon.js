'use strict'

const assert = require('assert')
const { parseStremioId, buildAddonForConfig } = require('../addon')

function test_parse_movie_id() {
  const r = parseStremioId('tt1375666')
  assert.deepStrictEqual(r, { kind: 'movie', imdbId: 'tt1375666', raw: 'tt1375666' })
  console.log('  ✓ parses movie id')
}

function test_parse_series_id() {
  const r = parseStremioId('tt0903747:5:14')
  assert.strictEqual(r.kind, 'series')
  assert.strictEqual(r.imdbId, 'tt0903747')
  assert.strictEqual(r.season, 5)
  assert.strictEqual(r.episode, 14)
  console.log('  ✓ parses series id')
}

function test_parse_kitsu_id() {
  const r = parseStremioId('kitsu:anime:42:8')
  assert.strictEqual(r.kind, 'kitsu')
  assert.strictEqual(r.kitsuId, '42')
  assert.strictEqual(r.episode, 8)
  console.log('  ✓ parses kitsu id')
}

function test_parse_rejects_garbage() {
  assert.strictEqual(parseStremioId(''), null)
  assert.strictEqual(parseStremioId(null), null)
  assert.strictEqual(parseStremioId('garbage'), null)
  assert.strictEqual(parseStremioId('movie/tt123'), null)
  console.log('  ✓ rejects garbage ids')
}

function test_build_addon_without_keys_is_ready() {
  // gtranslate is the universal keyless FLOOR → the addon is now READY even
  // with zero keys (it translates via Google Translate). Intentional: the
  // addon must work out of the box. (Previously this asserted not-ready +
  // empty; that contract is obsolete now that a blank config still translates.)
  const savedGem = process.env.GEMINI_API_KEY
  delete process.env.GEMINI_API_KEY
  try {
    const addon = buildAddonForConfig({ geminiKeys: [], targetLang: 'tr' })
    assert.strictEqual(addon.ready, true)
    console.log('  ✓ addon with no keys is READY via gtranslate keyless floor')
  } finally {
    if (savedGem === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = savedGem
  }
}

function test_build_addon_with_unknown_id_returns_empty() {
  const addon = buildAddonForConfig({ geminiKeys: ['fake-key'], targetLang: 'tr' })
  return addon.handler({ type: 'movie', id: 'garbage', extra: {} }).then(res => {
    assert.deepStrictEqual(res, { subtitles: [] })
    console.log('  ✓ addon with garbage id returns empty subtitles array')
  })
}

function test_build_addon_with_kitsu_handled() {
  const addon = buildAddonForConfig({ geminiKeys: ['fake-key'], targetLang: 'tr' })
  return addon.handler({ type: 'series', id: 'kitsu:anime:1:1', extra: {} }).then(res => {
    // Kitsu ids now map to imdb via kitsu.io /mappings → Cinemeta title
    // search (network). Offline/CI: graceful empty. Online: may resolve to
    // a real imdb (e.g. kitsu:anime:1 → Cowboy Bebop → tt0213338) and even
    // hit cache. Either outcome is correct — assert only that the handler
    // returns a well-formed subtitles array without throwing.
    assert.ok(res && Array.isArray(res.subtitles), 'kitsu handler returns a subtitles array')
    console.log('  ✓ kitsu id handled (maps via Cinemeta online, graceful empty offline)')
  })
}

// CONTRACT: every REAL Turkish subtitle entry must use the standard ISO 'tur'
// lang group — NOT a custom string. Live evidence (Spy×Family S2E1) showed Omni
// iOS DROPS custom-lang groups ("MKV"/"AI ÇEVİRİ") → our subs went invisible
// while a competitor's "Turkish" entry rendered. This guards that regression.
function test_subtitle_entries_use_standard_tur_group() {
  const { buildSubtitleEntry } = require('../addon')._internal
  const cases = [
    { kind: 'embed', suffix: 'embedded', source: 'animetosho' },
    { kind: 'AI', source: 'subdl' },
    { kind: 'AI', source: 'ai-v1' },
    { kind: 'TR', source: 'opensubtitles' },
  ]
  for (const c of cases) {
    const e = buildSubtitleEntry({ canonicalId: 'tt123:1:1', targetLang: 'tr', url: 'https://x/y.srt', ...c })
    assert.strictEqual(e.lang, 'tur', `kind=${c.kind} must group under 'tur' (got '${e.lang}')`)
  }
  console.log("  ✓ all real Turkish entries use standard 'tur' group (Omni-visible)")
}

async function run() {
  console.log('Running addon tests...')
  test_parse_movie_id()
  test_parse_series_id()
  test_parse_kitsu_id()
  test_parse_rejects_garbage()
  test_subtitle_entries_use_standard_tur_group()
  await test_build_addon_without_keys_is_ready()
  await test_build_addon_with_unknown_id_returns_empty()
  await test_build_addon_with_kitsu_handled()
  console.log('All addon tests passed.')
}

run().catch(err => { console.error(err); process.exit(1) })
