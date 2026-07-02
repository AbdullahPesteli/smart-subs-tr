'use strict'

// Cross-episode glossary — per-series proper-noun store so the translation
// prompt can enforce consistency across episodes ("Ichigo" stays "Ichigo" in
// every Bleach episode, "Bankai" doesn't drift to "Bankay" mid-season).
//
// Pattern from ContextWeave (bot-32142/context-aware-stremio-subtitles),
// LinguaGacha (neavo) auto-glossary, and llm-subtrans scene-summary —
// validated as the right pattern for long series + anime in the broad
// research wave.
//
// Storage: Upstash KV at `glossary:<imdbId>` → string[] (ordered by recency).
// TTL 90d sliding (refreshed on every update). Hard cap at MAX_TERMS to keep
// the prompt small (each glossary line costs tokens).

const upstash = require('../store/upstash')

const GLOSSARY_PREFIX = 'glossary:'
const GLOSSARY_TTL_SECONDS = 90 * 24 * 60 * 60   // 90 days
const MAX_TERMS = 60                              // hard cap on stored set
const PROMPT_TERMS_LIMIT = 40                    // cap injected into prompt

// Common English + Turkish words that get capitalized at sentence starts but
// are NOT proper nouns — filter them out so the glossary stays clean.
const STOPWORDS = new Set([
  // English (subtitles often have English borrowings) + common sentence-starters
  'The','A','An','And','Or','But','I','You','He','She','It','We','They',
  'My','Your','His','Her','Our','Their','This','That','These','Those',
  'Yes','No','Ok','Okay','Hi','Hello','Bye','Goodbye','Please','Thanks','Thank',
  'Mr','Mrs','Ms','Dr','Sir','Madam','Why','What','How','When','Where','Who',
  'Well','Now','Then','Here','There','Come','Go','Get','Let','Look','Listen',
  'Wait','Stop','Good','Bad','Yeah','Hey','Oh','Just','Maybe','Really','Okay',
  // Common titles/roles that precede names — NOT unique proper nouns themselves
  'Captain','Lord','Lady','Master','Boss','King','Queen','Prince','Princess',
  'General','Doctor','Professor','Brother','Sister','Father','Mother','Town','City',
  'Beautiful','Everyone','Everybody','Someone','Somebody','Nobody','Nothing',
  // Contraction stems (after apostrophe-suffix stripping: Don't→Don, Won't→Won)
  'Don','Won','Can','Cant','Isn','Wasn','Didn','Couldn','Wouldn','Shouldn',
  'Haven','Hasn','Hadn','Aren','Weren','Doesn','Ain','Wont','Dont',
  // Turkish sentence-starters
  'Bir','Ben','Sen','O','Biz','Siz','Onlar','Bu','Şu','Evet','Hayır',
  'Merhaba','Tamam','Lütfen','Sağol','Teşekkür','Teşekkürler',
  'Ne','Nasıl','Niçin','Niye','Neden','Ama','Fakat','Çünkü',
  'İçin','Çok','Az','Daha','En','Var','Yok','İyi','Kötü','Güzel','Yeni','Eski',
  'Bay','Bayan','Şey','Şimdi','Belki','Hep','Hala','Hadi','Hey',
  // Audit 2026-07-02 (finding B9): common Turkish sentence-start words that
  // were slipping past the list above and polluting the glossary (crowding
  // out real AniList-preseeded character names once MAX_TERMS=60 filled up).
  'Sonra','Peki','Artık','Zaten','Sadece','Bana','Beni','Sana','Bunu','Buna',
  'Burada','Orada','Neyse','Bakın','Haydi','Demek','Aslında','Yine','Tekrar',
])

// Capitalized word (3-16 chars), optionally hyphenated (e.g. "Soul Society",
// "Erza-san"). Skip purely-uppercase shouts (e.g. "ICHIGO!") — those are
// already handled by general capitalization preservation.
const PROPER_NOUN_RX = /\b([A-ZÇĞİÖŞÜ][a-zçğıöşü]{2,15}(?:[''’\-][A-ZÇĞİÖŞÜa-zçğıöşü]+)*)\b/g

function isConfigured() {
  return !!(upstash && typeof upstash.isConfigured === 'function' && upstash.isConfigured())
}

// Honorifics we KEEP attached to a name (they're part of the address form:
// "Erza-san", "Naruto-kun"). Everything else after an apostrophe is treated
// as Turkish inflection and stripped.
const HONORIFIC_RX = /^(san|kun|chan|sama|dono|sensei|senpai|tan|chama)$/i
// Consecutive capitalized words → compound proper noun ("Soul Society",
// "Karakura Town"). Captured as ONE term so the model preserves the pair.
const BIGRAM_RX = /\b([A-ZÇĞİÖŞÜ][a-zçğıöşü]{2,15})\s+([A-ZÇĞİÖŞÜ][a-zçğıöşü]{2,15})\b/g
// Strip a trailing Turkish inflection suffix ("Yamamoto'yum" → "Yamamoto",
// "Bankai'ini" → "Bankai") while KEEPING honorifics ("Erza-san") and
// capitalized compounds ("Jean-Luc", "O'Brien"). Without this the glossary
// stored the inflected form and told the next episode to preserve it verbatim.
// Apostrophe class mirrors PROPER_NOUN_RX: straight ' / curly ‘ ’ / modifier ʼ.
function normalizeTerm(raw) {
  const t = raw.trim()
  const m = t.match(/^([^'‘’ʼ\-]+)(['‘’ʼ-])(.+)$/)
  if (!m) return t
  const [, base, sep, suffix] = m
  if (HONORIFIC_RX.test(suffix)) return t            // keep "Erza-san"
  if (sep !== '-' && /^[a-zçğıöşü]/.test(suffix)) return base  // drop "'yum","'ini"
  return t                                           // keep "Jean-Luc","O'Brien"
}

// Heuristic term extraction from a translated SRT/text. Returns up to
// maxTerms ordered by frequency descending (compound names first). Filters
// stopwords + requires minCount occurrences (so one-offs don't pollute).
//
// Audit 2026-07-02 (finding B9): optional `sourceText` (the ORIGINAL,
// untranslated source SRT/text) — when provided, a candidate term is only
// kept if it ALSO appears verbatim in the source. Proper nouns are never
// translated (rule 4 of SYSTEM_INSTRUCTION), so a genuine name/place/
// technique should appear in both; an ordinary Turkish sentence-start word
// the STOPWORDS list doesn't happen to enumerate will NOT appear in an
// English source, and gets filtered without needing an ever-growing
// blocklist. Falls back to STOPWORDS-only filtering when sourceText isn't
// passed (e.g. no easy source text at the call site).
function extractTermsFromSrt(srt, { minCount = 2, maxTerms = MAX_TERMS, sourceText = null } = {}) {
  if (!srt || typeof srt !== 'string') return []
  const counts = new Map()
  const bump = (term) => { if (term) counts.set(term, (counts.get(term) || 0) + 1) }
  let m

  // Pass 1 — compound (two-word) names, so "Soul Society" stays one term.
  BIGRAM_RX.lastIndex = 0
  while ((m = BIGRAM_RX.exec(srt)) !== null) {
    const a = m[1].trim(), b = m[2].trim()
    if (STOPWORDS.has(a) || STOPWORDS.has(b)) continue
    bump(`${a} ${b}`)
  }

  // Pass 2 — single capitalized tokens (after inflection-stripping).
  PROPER_NOUN_RX.lastIndex = 0
  while ((m = PROPER_NOUN_RX.exec(srt)) !== null) {
    const term = normalizeTerm(m[1])
    if (term.length < 3 || term.length > 32) continue
    if (STOPWORDS.has(term)) continue
    bump(term)
  }

  let entries = [...counts.entries()].filter(([, n]) => n >= minCount)
  if (sourceText && typeof sourceText === 'string' && sourceText.length > 0) {
    entries = entries.filter(([term]) => sourceText.includes(term))
  }

  return entries
    // higher frequency first; at a tie, compound names rank above singles.
    .sort((a, b) => (b[1] - a[1]) || ((b[0].includes(' ') ? 1 : 0) - (a[0].includes(' ') ? 1 : 0)))
    .slice(0, maxTerms)
    .map(([term]) => term)
}

async function loadGlossary(imdbId) {
  if (!isConfigured() || !imdbId) return []
  try {
    const data = await upstash.get(GLOSSARY_PREFIX + imdbId)
    if (Array.isArray(data)) return data
    if (data && Array.isArray(data.terms)) return data.terms
    return []
  } catch (_) { return [] }
}

// Merge new terms into the existing glossary (de-duped, recency-ordered: new
// first, old at the end so cap-trim drops least-recent). Refreshes the TTL.
function _mergeTerms(newTerms, existing) {
  const seen = new Set()
  const merged = []
  for (const t of [...newTerms, ...existing]) {
    if (!t || seen.has(t)) continue
    seen.add(t)
    merged.push(t)
    if (merged.length >= MAX_TERMS) break
  }
  return merged
}
async function updateGlossary(imdbId, newTerms) {
  if (!isConfigured() || !imdbId || !Array.isArray(newTerms) || newTerms.length === 0) return
  try {
    const existing = await loadGlossary(imdbId)
    let merged = _mergeTerms(newTerms, existing)
    // Audit 2026-07-02 (finding B10): GET→merge→SET is not atomic — two
    // episodes translating concurrently (a real path: the main handler and
    // its OWN prewarmed next-episode, or two devices) can both read the
    // same `existing`, merge their own terms in, and the SECOND writer's
    // SET completely overwrites the FIRST writer's terms (last-write-wins
    // on the whole blob) — losing characters the earlier write had just
    // added. One optimistic re-read right before writing narrows the
    // window: if the glossary changed since our first read, merge against
    // the FRESH copy instead. Not a full fix (Upstash REST has no WATCH/
    // Lua transaction here), but cuts the lost-update rate for one extra
    // cheap read.
    const fresh = await loadGlossary(imdbId)
    if (fresh.length !== existing.length || fresh.some((t, i) => t !== existing[i])) {
      merged = _mergeTerms(newTerms, fresh)
    }
    await upstash.set(GLOSSARY_PREFIX + imdbId, merged, { ttlSeconds: GLOSSARY_TTL_SECONDS })
  } catch (_) {}
}

// Take a glossary list and shape it into the snippet that buildBatchedTranslator
// embeds in each batch's USER_PROMPT. Returns null when there's nothing to add
// (so the prompt has zero overhead for series without history yet).
function buildGlossaryHeader(terms) {
  if (!Array.isArray(terms) || terms.length === 0) return null
  const capped = terms.slice(0, PROMPT_TERMS_LIMIT)
  return `--- SERIES GLOSSARY (preserve these proper nouns / special terms VERBATIM for cross-episode consistency — do not translate or alter their spelling) ---
${capped.join(', ')}

`
}

module.exports = {
  GLOSSARY_PREFIX,
  GLOSSARY_TTL_SECONDS,
  MAX_TERMS,
  PROMPT_TERMS_LIMIT,
  isConfigured,
  extractTermsFromSrt,
  loadGlossary,
  updateGlossary,
  buildGlossaryHeader,
}
