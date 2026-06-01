'use strict'

// Comprehensive parseSeasonEpisode test suite.
//
// Why: matcher regressions are SILENT in production — wrong episode parsing
// makes the matcher pick the wrong torrent (or none), which falls back to
// catalog-only or "no_torrent" placeholder. User can't see the bug, just
// "MKV extract çalışmadı" with no signal. Easier to catch every naming
// convention here than to debug a specific failure mode in production.

const { parseSeasonEpisode, normalizeTitle, scoreTorrent, getReleaseGroupName } = require('../debrid/torrent-matcher')

let pass = 0
let fail = 0
const failures = []

function eq(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) { pass++; console.log(`  ✓ ${label}`) }
  else { fail++; failures.push({ label, actual, expected }); console.log(`  ✗ ${label}\n      got      ${JSON.stringify(actual)}\n      expected ${JSON.stringify(expected)}`) }
}

console.log('parseSeasonEpisode — Western TV conventions')
;[
  ['The.Office.S02E04.HDTV.mkv', { season: 2, episode: 4 }],
  ['Breaking.Bad.S05E14.1080p.BluRay.x264-DEMAND.mkv', { season: 5, episode: 14 }],
  ['Severance.S01E09.WEB.h264-GLHF.mkv', { season: 1, episode: 9 }],
  ['Friends s10e17 the.last.one.mkv', { season: 10, episode: 17 }],
  ['Show.s1e2.mkv', { season: 1, episode: 2 }],
  ['Show S01.E03 dash.mkv', { season: 1, episode: 3 }],
  // 1x02 / 01x02 convention
  ['Lost 1x12 Whatever the Case.mkv', { season: 1, episode: 12 }],
  ['Heroes 04x11 alternate.mkv', { season: 4, episode: 11 }],
  // 3-digit shorthand
  ['Show.102.mkv', { season: 1, episode: 2 }],
  ['Some Show - 205.HDTV.mkv', { season: 2, episode: 5 }],
].forEach(([input, expected]) => eq(parseSeasonEpisode(input), expected, input.slice(0, 60)))

console.log('\nparseSeasonEpisode — Anime fansub naming (the regression we just fixed)')
;[
  ['[Erai-raws] Dororo - 10 [1080p][Multiple Subtitle][D8BCEB13].mkv', { season: 1, episode: 10 }],
  ['[SubsPlease] One Piece - 1086 (1080p) [B7C2A4E3].mkv', { season: 1, episode: 1086 }],
  ['[Judas] Frieren - 28v2 [1080p].mkv', { season: 1, episode: 28 }],
  ['[HorribleSubs] Show - 5.mkv', { season: 1, episode: 5 }],
  ['[ASW] Bleach Sennen Kessen-hen - 03 [1080p HEVC][Multi-Subs].mkv', { season: 1, episode: 3 }],
  ['[Yameii] Jujutsu Kaisen S2 - 17 [English Dub] [WEB].mkv', { season: 1, episode: 17 }],
  ['[GJM] Bocchi the Rock! - 09 [BD 1080p].mkv', { season: 1, episode: 9 }],
].forEach(([input, expected]) => eq(parseSeasonEpisode(input), expected, input.slice(0, 60)))

console.log('\nparseSeasonEpisode — Edge cases (must NOT false-positive)')
;[
  // Years should not be mistaken for episodes
  ['Documentary - 2024 Edition.mkv', null],
  ['Movie - 1999 directors cut.mkv', null],
  // Resolutions / quality tags
  ['Standalone Movie 1080p.mkv', null],
  // Title containing numbers
  ['Whatever - 7 (movie title alone).mkv', null],  // no quality/year tag suffix
  // Out-of-range episodes
  ['Show - 0 [BD].mkv', null],   // ep 0 rejected
  ['Show - 9999 [BD].mkv', null], // ep > 2000 rejected
  // No dash-number pattern at all
  ['SomeMovie.2023.1080p.WEB.mkv', null],
  // Empty/garbage
  ['', null],
  [null, null],
  [undefined, null],
].forEach(([input, expected]) => eq(parseSeasonEpisode(input), expected, `EDGE: ${String(input).slice(0, 60)}`))

console.log('\nparseSeasonEpisode — Batch file paths (Phase 2 scanner uses these)')
;[
  ['Dororo (2019) [BD 1080p HEVC FLAC] [Dual-Audio] [OZR]/Dororo S01E10.mkv', { season: 1, episode: 10 }],
  ['[Erai-raws] Dororo - 01 ~ 24 [1080p][Multiple Subtitle]/[Erai-raws] Dororo - 10 [1080p].mkv', { season: 1, episode: 10 }],
  ['Some.Show.S01.Complete.BD/Some.Show.S01E04.mkv', { season: 1, episode: 4 }],
].forEach(([input, expected]) => eq(parseSeasonEpisode(input), expected, `BATCH: ${input.slice(0, 60)}`))

console.log('\nnormalizeTitle — strips brackets/punct, collapses whitespace, drops stopwords')
// normalizeTitle is used for FUZZY matching where punctuation+whitespace are
// irrelevant. Output collapses ALL whitespace to empty string deliberately.
;[
  ['Breaking Bad', 'breakingbad'],
  ['The.Office.US.', 'theofficeus'],   // stopword stripping not currently active
  ['[Erai-raws] Dororo', 'erairawsdororo'],
  ['Show:Subtitle', 'showsubtitle'],
].forEach(([input, expected]) => eq(normalizeTitle(input), expected, `"${input}" → "${expected}"`))

console.log('\nscoreTorrent — TEXT_SUB_FRIENDLY beats PGS_LIKELY')
{
  const seriesArgs = { season: 1, episode: 10, kind: 'series' }
  const judas = scoreTorrent({ filename: 'Dororo (Season 1) (BD 1080p)(HEVC x265 10bit)(Eng-Subs)-Judas[TGx]' }, 'dororo', seriesArgs, null)
  const ozr = scoreTorrent({ filename: 'Dororo (2019) [BD 1080p HEVC FLAC] [Dual-Audio] [OZR]' }, 'dororo', seriesArgs, null)
  if ((judas?.score || 0) > (ozr?.score || 0)) {
    pass++; console.log(`  ✓ Judas (${judas.score}) > OZR BD (${ozr.score}) — text-codec encode preferred`)
  } else {
    fail++; failures.push({ label: 'Judas vs OZR scoring', actual: { judas, ozr } })
    console.log(`  ✗ Judas (${JSON.stringify(judas)}) should beat OZR BD (${JSON.stringify(ozr)}) but doesn't!`)
  }
  // Erai-raws (text-codec friendly) also beats OZR
  const erai = scoreTorrent({ filename: '[Erai-raws] Dororo - 01 ~ 24 [1080p][Multiple Subtitle]' }, 'dororo', seriesArgs, null)
  if ((erai?.score || 0) > (ozr?.score || 0)) {
    pass++; console.log(`  ✓ Erai-raws (${erai.score}) > OZR BD (${ozr.score}) — anime fansub preferred over BD`)
  } else {
    fail++; failures.push({ label: 'Erai-raws vs OZR scoring', actual: { erai, ozr } })
    console.log(`  ✗ Erai-raws should beat OZR BD but doesn't!`)
  }
}

console.log('\nscoreTorrent — debrid-recency: just-played release beats older release (F fix)')
{
  // Real cross-release desync scenario (user's "E1 oturmadı"): the user has
  // TWO releases of the SAME episode in their RD library. Embed timing is
  // release-specific, so serving the wrong release's embed desyncs from the
  // on-screen video. Omni never sends videoHash, so we use debrid-recency:
  // the most-recently-added torrent == the release Stremio just played.
  const args = { titleNorm: 'thesimpsons', season: 1, episode: 2, kind: 'series' }
  const now = Date.now()
  // Just played → Stremio added it to RD seconds ago. Plain WEB-DL (no fansub
  // text-sub bonus, no PGS penalty).
  const fresh = { filename: 'The.Simpsons.S01E02.1080p.WEB-DL.DSNP-FLUX.mkv', added: new Date(now - 30 * 1000).toISOString(), bytes: 1.2e9, status: 'downloaded' }
  // An OLDER fansub release of the same episode also sits in RD. Its +60
  // text-sub bonus PRE-FIX beat the old +50 recency cap → matcher picked the
  // WRONG (old) release → desync. POST-FIX recency (+120) dominates.
  const oldFansub = { filename: '[Erai-raws] The Simpsons - S01E02 [1080p].mkv', added: new Date(now - 5 * 24 * 3600 * 1000).toISOString(), bytes: 1.2e9, status: 'downloaded' }
  const sFresh = scoreTorrent(fresh, args)
  const sOld = scoreTorrent(oldFansub, args)
  if ((sFresh?.score || 0) > (sOld?.score || 0)) {
    pass++; console.log(`  ✓ just-played WEB-DL (${sFresh.score}) > old Erai-raws fansub (${sOld.score}) — recency decides release → embed matches the playing file`)
  } else {
    fail++; failures.push({ label: 'recency release preference', actual: { sFresh, sOld } })
    console.log(`  ✗ just-played release (${sFresh?.score}) should beat old fansub (${sOld?.score}) — recency not dominating!`)
  }
}

console.log('\nscoreTorrent — extraTitleNorms: anime romaji/native variant matches when canonical English misses')
{
  // The "ben zaten izliyorum ama RD'de bulamadım" class. Cinemeta's canonical
  // title for Spy x Family normalizes to "spyfamily" (the × sign is stripped),
  // but the fansub release the user is actually streaming is named "Spy x
  // Family" → "spyxfamily". Canonical alone misses (no substring); the
  // romaji/synonym norm threaded from origin.nameHints rescues it.
  const fansub = { filename: '[SubsPlease] Spy x Family - 12 [1080p][HEVC].mkv', added: new Date().toISOString(), bytes: 1.3e9, status: 'downloaded' }
  const args = { titleNorm: 'spyfamily', season: 1, episode: 12, kind: 'series' }
  const without = scoreTorrent(fansub, args)
  const withHints = scoreTorrent(fansub, { ...args, extraTitleNorms: ['spyxfamily'] })
  if ((without?.score || 0) === 0 && (withHints?.score || 0) > 0) {
    pass++; console.log(`  ✓ canonical-only misses (${without.score}); romaji norm matches (${withHints.score}) — anime fansub now found in RD`)
  } else {
    fail++; failures.push({ label: 'extraTitleNorms OR-match', actual: { without, withHints } })
    console.log(`  ✗ extraTitleNorms should rescue the romaji-named fansub: without=${JSON.stringify(without)} with=${JSON.stringify(withHints)}`)
  }
  // Empty extraTitleNorms must behave EXACTLY as the old 1-arg path (additive,
  // zero regression for the 99% non-anime case).
  const plain = { filename: 'The.Office.S02E04.HDTV.mkv', bytes: 5e8, status: 'downloaded' }
  const base = scoreTorrent(plain, { titleNorm: 'theoffice', season: 2, episode: 4, kind: 'series' })
  const withEmpty = scoreTorrent(plain, { titleNorm: 'theoffice', season: 2, episode: 4, kind: 'series', extraTitleNorms: [] })
  if (JSON.stringify(base) === JSON.stringify(withEmpty)) {
    pass++; console.log(`  ✓ empty extraTitleNorms is a no-op (score=${base.score}) — no regression for non-anime`)
  } else {
    fail++; failures.push({ label: 'extraTitleNorms empty no-op', actual: { base, withEmpty } })
    console.log(`  ✗ empty extraTitleNorms changed scoring: base=${JSON.stringify(base)} withEmpty=${JSON.stringify(withEmpty)}`)
  }
}

console.log('\ngetReleaseGroupName — picker label derivation from torrent filenames')
;[
  // Anime fansub bracket convention
  ['[Erai-raws] Dororo - 10 [1080p][Multiple Subtitle][D8BCEB13].mkv', 'Erai-raws'],
  ['[SubsPlease] One Piece - 1086 (1080p) [B7C2A4E3].mkv', 'SubsPlease'],
  ['[Judas] Frieren - 28v2 [1080p].mkv', 'Judas'],
  // BD scene-style hyphen suffix
  ['Dororo (Season 1) (BD 1080p)(HEVC x265 10bit)(Eng-Subs)-Judas[TGx]', 'Judas'],
  ['Severance.S01E09.WEB.h264-GLHF.mkv', 'GLHF'],
  // BD trailing bracket
  ['Dororo (2019) [BD 1080p HEVC FLAC] [Dual-Audio] [OZR]', 'OZR'],
  // Codec fallback (no release group)
  ['Dororo 01-24 (1920x1080 HEVC2 EAC3) (Batch)', 'HEVC2'],
  // Empty / garbage
  ['', 'unknown'],
  [null, 'unknown'],
].forEach(([input, expected]) => eq(getReleaseGroupName(input), expected, `"${String(input).slice(0, 60)}" → "${expected}"`))

console.log(`\n${pass} pass, ${fail} fail`)
if (fail > 0) {
  console.log('\nFailures:')
  failures.forEach(f => console.log('  -', f.label, '→', JSON.stringify(f.actual)))
  process.exit(1)
}
