'use strict'

// Universal anime/cross-id resolution regression test (no network).
// Locks in the "no dark namespaces" guarantee: every id scheme an anime/TMDB
// catalog addon can emit must parse AND resolve to imdb via the bundled map.

const path = require('path')
process.env.CACHE_DIR = path.join(__dirname, '../../cache-test-animeid')

const { parseStremioId } = require('../addon')
const animeMap = require('../anime-id-map')

let pass = 0, fail = 0
const ok = (l) => { console.log(`  \x1b[32m✓\x1b[0m ${l}`); pass++ }
const bad = (l, d) => { console.log(`  \x1b[31m✗\x1b[0m ${l}${d ? `\n      ${d}` : ''}`); fail++ }
const assert = (c, l, d) => c ? ok(l) : bad(l, d)

console.log('\n\x1b[1m━━━ Anime/cross-id resolution ━━━\x1b[0m\n')

console.log('\x1b[1m1. parseStremioId recognizes every scheme (no null = no silent empty)\x1b[0m')
const SCHEMES = [
  ['mal:50265:1', 'mal'], ['kitsu:anime:45398:1', 'kitsu'],
  ['anidb:16947:1', 'anidb'], ['anilist:140960:1', 'anilist'],
  ['tmdb:120089:1:1', 'tmdb'], ['tmdb:movie:693134', 'tmdb'],
  ['tvdb:405920:1:1', 'tvdb'], ['simkl:12345:1', 'simkl'],
  ['tt13706018:1:1', 'series'], ['tt1375666', 'movie'],
]
for (const [id, kind] of SCHEMES) {
  const r = parseStremioId(id)
  assert(r && r.kind === kind, `${id.padEnd(22)} → kind=${kind}`, `got ${JSON.stringify(r)}`)
}

console.log('\n\x1b[1m2. anime-map resolves Spy x Family (tt13706018) from EVERY scheme\x1b[0m')
assert(animeMap.size() > 8000, `dataset loaded (${animeMap.size()} entries)`)
const SXF = [['mal', 50265], ['kitsu', 45398], ['anidb', 16947], ['anilist', 140960], ['tmdb', 120089], ['tvdb', 405920]]
for (const [src, sid] of SXF) {
  const r = animeMap.resolve(src, sid)
  assert(r && r.imdbId === 'tt13706018', `${src}:${sid} → tt13706018`, `got ${JSON.stringify(r)}`)
}

console.log('\n\x1b[1m3. type detection + graceful miss\x1b[0m')
const onePiece = animeMap.resolve('mal', 21)
assert(onePiece && onePiece.imdbId === 'tt0388629' && onePiece.type === 'series', 'One Piece mal:21 → tt0388629 (series)')
assert(animeMap.resolve('mal', 999999999) === null, 'unknown mal id → null (graceful, live fallback handles it)')
assert(animeMap.resolve('bogus', 1) === null, 'unknown source → null')

console.log(`\n\x1b[1m━━━ ${pass} pass${fail ? `, \x1b[31m${fail} fail\x1b[0m` : '\x1b[0m'} ━━━`)
process.exit(fail > 0 ? 1 : 0)
