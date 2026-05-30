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
  // English (subtitles often have English borrowings)
  'The','A','An','And','Or','But','I','You','He','She','It','We','They',
  'My','Your','His','Her','Our','Their','This','That','These','Those',
  'Yes','No','Ok','Okay','Hi','Hello','Bye','Goodbye','Please','Thanks',
  'Mr','Mrs','Ms','Dr','Sir','Madam','Why','What','How','When','Where','Who',
  // Turkish sentence-starters
  'Bir','Ben','Sen','O','Biz','Siz','Onlar','Bu','Şu','Evet','Hayır',
  'Merhaba','Tamam','Lütfen','Sağol','Teşekkür','Teşekkürler',
  'Ne','Nasıl','Niçin','Niye','Neden','Ama','Fakat','Çünkü',
  'İçin','Çok','Az','Daha','En','Var','Yok','İyi','Kötü','Güzel','Yeni','Eski',
  'Bay','Bayan','Sen','Şey','Şimdi','Belki','Hep','Hala','Hadi','Hey',
])

// Capitalized word (3-16 chars), optionally hyphenated (e.g. "Soul Society",
// "Erza-san"). Skip purely-uppercase shouts (e.g. "ICHIGO!") — those are
// already handled by general capitalization preservation.
const PROPER_NOUN_RX = /\b([A-ZÇĞİÖŞÜ][a-zçğıöşü]{2,15}(?:[''’\-][A-ZÇĞİÖŞÜa-zçğıöşü]+)*)\b/g

function isConfigured() {
  return !!(upstash && typeof upstash.isConfigured === 'function' && upstash.isConfigured())
}

// Heuristic term extraction from a translated SRT/text. Returns up to
// maxTerms ordered by frequency descending. Filters stopwords + requires
// minCount occurrences (so one-offs don't pollute).
function extractTermsFromSrt(srt, { minCount = 2, maxTerms = MAX_TERMS } = {}) {
  if (!srt || typeof srt !== 'string') return []
  const counts = new Map()
  let m
  PROPER_NOUN_RX.lastIndex = 0
  while ((m = PROPER_NOUN_RX.exec(srt)) !== null) {
    const term = m[1].trim()
    if (term.length < 3 || term.length > 32) continue
    if (STOPWORDS.has(term)) continue
    counts.set(term, (counts.get(term) || 0) + 1)
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= minCount)
    .sort((a, b) => b[1] - a[1])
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
async function updateGlossary(imdbId, newTerms) {
  if (!isConfigured() || !imdbId || !Array.isArray(newTerms) || newTerms.length === 0) return
  try {
    const existing = await loadGlossary(imdbId)
    const seen = new Set()
    const merged = []
    for (const t of [...newTerms, ...existing]) {
      if (!t || seen.has(t)) continue
      seen.add(t)
      merged.push(t)
      if (merged.length >= MAX_TERMS) break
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
