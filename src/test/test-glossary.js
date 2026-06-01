'use strict'

// Deterministic self-test for the cross-episode glossary (#37) — no network,
// no creds. Locks in the fixes from the flow audit:
//   - translateChunks must accept glossaryHeader (was a strict-mode
//     ReferenceError on every fallback/retry batch).
//   - compound names ("Soul Society") stay ONE term.
//   - Turkish inflection ("Yamamoto'yu") is stripped to the bare noun.
//   - title/contraction stopwords ("Captain", "Don't") are filtered.
//   - ALL-CAPS shouts ("ICHIGO!") are ignored.
//   - graceful no-op when Upstash is not configured (local/dev).

const path = require('path')
process.env.CACHE_DIR = path.join(__dirname, '../../cache-test-glossary')
// No UPSTASH_* env → isConfigured() is false → load/update are no-ops.

const glossary = require('../translation/glossary')
const common = require('../translation/common')
const gemini = require('../translation/gemini')

let pass = 0, fail = 0
function ok(label) { console.log(`  \x1b[32m✓\x1b[0m ${label}`); pass++ }
function bad(label, detail) { console.log(`  \x1b[31m✗\x1b[0m ${label}${detail ? `\n      ${detail}` : ''}`); fail++ }
function assert(cond, label, detail) { cond ? ok(label) : bad(label, detail) }

// A realistic translated SRT. Proper nouns are preserved verbatim (the whole
// point of the glossary), so they appear in English inside Turkish lines.
const SRT = `1
00:00:01,000 --> 00:00:03,000
Ichigo, Soul Society'e gitmelisin.

2
00:00:04,000 --> 00:00:06,000
The Captain bunu söyledi. Captain Yamamoto kabul etti.

3
00:00:07,000 --> 00:00:09,000
Ichigo Bankai'ini kullandı. ICHIGO! BANKAI!

4
00:00:10,000 --> 00:00:12,000
Soul Society çok tehlikeli. Yamamoto'yu gördüm.

5
00:00:13,000 --> 00:00:15,000
Ichigo, Bankai gücünü göster. Don't worry.
`

console.log('\n\x1b[1m━━━ Glossary self-test ━━━\x1b[0m\n')

console.log('\x1b[1m1. extractTermsFromSrt\x1b[0m')
const terms = glossary.extractTermsFromSrt(SRT)
console.log(`  extracted: [${terms.join(', ')}]`)
assert(terms.includes('Soul Society'), 'compound name "Soul Society" kept as ONE term',
  `got: ${JSON.stringify(terms)}`)
assert(terms.includes('Ichigo'), '"Ichigo" present (appears 4×)')
assert(terms.includes('Bankai'), '"Bankai" present (Bankai + Bankai\'ini normalized)')
assert(terms.includes('Yamamoto'), '"Yamamoto" present (Yamamoto + Yamamoto\'yu normalized)',
  `got: ${JSON.stringify(terms)}`)
assert(!terms.includes('The'), '"The" filtered (stopword)')
assert(!terms.includes('Captain'), '"Captain" filtered (title stopword)')
assert(!terms.includes('Don'), '"Don" filtered (contraction stem stopword)')
assert(!terms.some(t => /['‘’ʼ][a-zçğıöşü]/.test(t)), 'no term carries a Turkish apostrophe-inflection',
  `offenders: ${terms.filter(t => /['‘’ʼ][a-zçğıöşü]/.test(t))}`)
assert(!terms.some(t => /^[A-ZÇĞİÖŞÜ]+$/.test(t)), 'no ALL-CAPS shout captured')

console.log('\n\x1b[1m2. buildGlossaryHeader\x1b[0m')
assert(glossary.buildGlossaryHeader([]) === null, 'empty glossary → null header (zero prompt overhead)')
assert(glossary.buildGlossaryHeader(null) === null, 'null glossary → null header')
const header = glossary.buildGlossaryHeader(['Ichigo', 'Soul Society', 'Bankai'])
assert(typeof header === 'string' && header.includes('Ichigo') && header.includes('Soul Society'),
  'non-empty glossary → header string listing the terms')

console.log('\n\x1b[1m3. Graceful no-op when Upstash unconfigured\x1b[0m')
;(async () => {
  assert(glossary.isConfigured() === false, 'isConfigured() false without UPSTASH_* env')
  const loaded = await glossary.loadGlossary('tt0434665')
  assert(Array.isArray(loaded) && loaded.length === 0, 'loadGlossary → [] (no throw)')
  let threw = false
  try { await glossary.updateGlossary('tt0434665', ['Ichigo', 'Bankai']) } catch (_) { threw = true }
  assert(!threw, 'updateGlossary → no-op, no throw')

  console.log('\n\x1b[1m4. translateChunks signature carries glossaryHeader (ReferenceError regression)\x1b[0m')
  // The bug: glossary commit added a glossaryHeader REFERENCE in translateChunks
  // (common.js) without adding the PARAMETER → strict-mode ReferenceError on
  // every fallback/retry batch for LLM providers (gemini/anthropic/openai/…).
  const inst = gemini.build({ apiKeys: ['DUMMY'], model: 'gemini-3.1-flash-lite', sourceLang: 'en', targetLang: 'tr', batchSize: 50, maxParallelBatches: 2 })
  assert(inst.translateChunks.length === 4, 'gemini.translateChunks accepts glossaryHeader (arity 4, was 3)')
  assert(inst.translateBlocks.length === 4, 'gemini.translateBlocks accepts glossaryHeader (arity 4)')
  // Static guard: common.js USER_PROMPT must tolerate undefined glossaryHeader.
  const p = common.USER_PROMPT('[1] hi', null, undefined)
  assert(typeof p === 'string' && p.includes('[1] hi'), 'USER_PROMPT(undefined glossary) → no throw, prompt intact')

  console.log(`\n\x1b[1m━━━ ${pass} pass${fail ? `, \x1b[31m${fail} fail\x1b[0m` : '\x1b[0m'} ━━━`)
  process.exit(fail > 0 ? 1 : 0)
})()
