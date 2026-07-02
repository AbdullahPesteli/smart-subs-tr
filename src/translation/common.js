'use strict'

// Shared utilities for translation providers. All providers use the same
// batched-numbered-line protocol so swapping providers is a one-line config
// change in addon.js.

const LINE_SEP = '\n###\n'

// Prompt version — bump this on ANY prompt/rule change so cached translations
// produced by an OLD prompt are invalidated (the cache tag includes it). Without
// it, a re-watched episode serves the stale (e.g. devrik) output for its full
// 30-day TTL even after the prompt is fixed. History:
//   p1 — original SYSTEM_INSTRUCTION
//   p2 — sentence-spanning rule-1 rewrite + JA-only JAPANESE SOURCE block (devrik fix)
const PROMPT_V = 'p2'

const SYSTEM_INSTRUCTION = (sourceLang, targetLang) =>
  `You translate ${sourceLang} subtitle dialogue into natural, fluent ${targetLang}.

CRITICAL RULES:
1. One translated line per input line — NEVER merge or split lines. BUT do NOT translate fragments in isolation: a sentence often SPANS 2-3 consecutive lines. First read the whole sentence across its lines, translate the COMPLETE sentence into natural ${targetLang}, then distribute it back across the SAME lines — reordering words across the line boundary as ${targetLang} grammar requires, so that the lines read in sequence as one fluent sentence. Never leave a line as a dangling literal fragment.
2. Keep the EXACT same number of lines, in the same order, with the same [N] index.
3. Preserve formatting tags like <i>, <b>, <font ...>, {\\an8}, {\\pos(...)}, line breaks inside a line.
4. Keep proper nouns (people, places, brands) in their original form. Do NOT translate names.
5. Match register: casual source → casual target, formal source → formal target. Translate slang to natural ${targetLang} equivalents, not literally.
6. Do NOT explain, do NOT add notes, do NOT add numbering beyond the given [N] prefix.
7. Output ONLY the translated lines, each prefixed with its [N] index, separated by the same delimiter shown in the input.

If a line is just music notation (♪), an action (*sighs*), or noise — translate naturally for ${targetLang}.`

// Build the user prompt. When previous-batch context is available, prepend
// it as a non-translated reference block so the model maintains diaolgue
// continuity (formal/informal register, character voice, recurring proper
// nouns) across batch boundaries. The model is explicitly told NOT to
// retranslate the context lines — only use them for tone reference.
function USER_PROMPT(block, prevContext, glossaryHeader, refine) {
  // CRITICAL FIX: prevContext was treated as a string here (prevContext.trim())
  // but is actually an object {source, translation}. The .trim() call threw
  // "prevContext.trim is not a function" on EVERY batch with context enabled
  // (which is every batch except the first), failing 100% of translations
  // across ALL providers (gemini, openai, deepl, etc.) since they all use
  // this shared helper. User's "204/205 batches fail" mystery was THIS.
  // Real check: does the prevContext have any usable content?
  const hasContext = prevContext && typeof prevContext === 'object'
    && (String(prevContext.source || '').trim() || String(prevContext.translation || '').trim())
  const contextHeader = hasContext
    ? `--- PREVIOUS LINES (reference only — do NOT retranslate, do NOT repeat in your output) ---
SOURCE: ${prevContext.source || '(none)'}
TRANSLATION: ${prevContext.translation || '(not yet translated — match register from source)'}

--- LINES TO TRANSLATE NOW ---
`
    : ''
  // Cross-episode glossary (#37) — caller-provided pre-formatted string of
  // proper nouns / special terms to preserve verbatim for series consistency.
  // Empty / null when there's no history yet (zero prompt overhead).
  const glossary = (glossaryHeader && typeof glossaryHeader === 'string') ? glossaryHeader : ''
  // REFINE mode (#72): the input lines are ALREADY Turkish (a machine draft). The
  // task is to polish them, not translate. Same line-parity/index/separator
  // contract so the batched parser is unchanged.
  const task = refine
    ? `Aşağıda her [N] satır için "KAYNAK: <orijinal> || TASLAK: <zayıf makine çevirisi>" var. Orijinale bakarak her satırı doğal Türk fansub kalitesinde yeniden yaz (devrik yasak, anlamı değiştirme). SADECE düzeltilmiş Türkçe satırları aynı [N] indeksleri ve ${LINE_SEP.trim()} ayraçlarıyla döndür — KAYNAK/TASLAK etiketlerini tekrar yazma.`
    : `Translate the following subtitle lines. Return ONLY the translated lines with the same [N] indices and ${LINE_SEP.trim()} separators.`
  return `${glossary}${contextHeader}${task}\n\n${block}`
}

// Rough "devrik" (inverted word-order) heuristic — a RELATIVE quality signal for
// the two-pass refine (#72). Turkish declarative sentences are verb-final; a
// sentence ending on a non-predicate word reads as devrik/unnatural. We sample
// sentence-final words and return the fraction that lack a typical Turkish
// verbal/predicate suffix. Lower = more natural. Fuzzy by design — only
// meaningful when comparing two renderings of the SAME content (draft vs refined)
// or trending the same series over time. Returns null when there's too little to
// judge. NOT used as a hard gate (the refine accept-gate uses parity + QC); this
// is observability so we can SEE whether the refine actually reduces inversion.
const _VERB_FINAL_RE = /(yor|yorsun|yoruz|yorlar|d[ıiuü]|t[ıiuü]|d[ıiuü]m|d[ıiuü]n|d[ıiuü]k|m[ıiuü]ş|aca[kğ]|ece[kğ]|[ıiuü]r|[ae]r|m[ae]z|mal[ıi]|meli|d[ıiuü]r|t[ıiuü]r|s[ıiuü]n|y[ıiuü]m|[ıiuü]m|[ıiuü]z|m[ıiuü]|mu|mü|t[ıiuü]m|t[ıiuü]k|di|ti|yd[ıiuü]|ymış)$/i
function devrikScore(srtOrText) {
  const text = String(srtOrText || '')
    .replace(/^\d+\s*$/gm, ' ')
    .replace(/\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->.*$/gm, ' ')   // strip cue timing lines
    .replace(/<[^>]+>/g, ' ').replace(/\{[^}]*\}/g, ' ')      // strip tags
  const sentences = text.split(/[.!?…]+/).map(s => s.trim()).filter(s => s.split(/\s+/).length >= 3)
  if (sentences.length < 5) return null
  let inverted = 0
  for (const s of sentences) {
    const words = s.replace(/["'“”‘’(),:;\-–—]/g, ' ').trim().split(/\s+/).filter(Boolean)
    const last = (words[words.length - 1] || '').toLowerCase().replace(/[^a-zçğıöşü]/g, '')
    if (last && !_VERB_FINAL_RE.test(last)) inverted++
  }
  return Number((inverted / sentences.length).toFixed(3))
}

function chunkArray(arr, size) {
  const out = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

function buildBatchInput(lines) {
  return lines.map((text, i) => `[${i + 1}] ${text}`).join(LINE_SEP)
}

function parseBatchOutput(text, expectedCount) {
  if (!text) return null
  let parts = text.split(LINE_SEP).map(s => s.trim()).filter(Boolean)
  if (parts.length !== expectedCount) {
    const recovered = []
    const rx = /\[(\d+)\]\s*([\s\S]*?)(?=\n+\[\d+\]|$)/g
    let m
    while ((m = rx.exec(text)) !== null) {
      const idx = parseInt(m[1], 10)
      const txt = m[2].trim()
      if (idx >= 1 && idx <= expectedCount) recovered[idx - 1] = txt
    }
    if (recovered.filter(Boolean).length === expectedCount) return recovered.map(scrubArtifacts)
    // Audit 2026-07-02 (finding B6): the line that used to sit here
    // (`if (parts.length === expectedCount) return ...`) was unreachable —
    // we're already inside the `parts.length !== expectedCount` branch.
    return null
  }
  // Audit 2026-07-02 (finding B6): count matching is NOT proof of correct
  // ORDER — a model that swapped/split/merged lines while keeping the total
  // count would silently produce positionally-shifted output (right
  // translation, wrong timecode), and this "happy path" never looked at the
  // model's own [N] indices to catch it. Extract each part's leading [N];
  // if they form a clean 1..expectedCount permutation, re-seat by index
  // (self-healing a reordered response). If any index is missing/duplicate/
  // out of range, fall back to positional — today's behavior, never a
  // regression, just a safety net on top.
  const indexed = parts.map(p => {
    const m = p.match(/^\[(\d+)\]/)
    return m ? parseInt(m[1], 10) : null
  })
  if (indexed.every(n => Number.isInteger(n) && n >= 1 && n <= expectedCount) &&
      new Set(indexed).size === expectedCount) {
    const byIndex = new Array(expectedCount)
    for (let i = 0; i < parts.length; i++) byIndex[indexed[i] - 1] = stripIndex(parts[i])
    return byIndex.map(scrubArtifacts)
  }
  return parts.map(stripIndex).map(scrubArtifacts)
}

function stripIndex(line) {
  return line.replace(/^\[\d+\]\s*/, '')
}

// Belt-and-suspenders cleanup: catch any leaked batch-protocol markers
// (LEADING [N], ###) without destroying legitimate bracketed content the
// dialogue might contain — e.g. "[1971] He was born then" or citation
// markers like "[3]". This was Aslı/Cenk-rerun joint finding: a greedy
// global [N] regex would shred real subtitle content.
function scrubArtifacts(line) {
  if (typeof line !== 'string') return line
  return line
    .replace(/^\s*\[\s*\d+\s*\]\s*/, '')   // strip ONLY leading [N] marker
    .replace(/\n\s*\[\s*\d+\s*\]\s*/g, '\n')  // also strip mid-text [N] when on its own line
    .replace(/###+/g, '')                   // ### separator (no false positives — never used in dialogue)
    .replace(/[ \t]{2,}/g, ' ')             // collapse runs of whitespace
    .replace(/^\s+|\s+$/gm, '')             // trim each line
    .replace(/\n{3,}/g, '\n\n')             // cap blank-line runs
    .trim()
}

async function withRetry(fn, { attempts = 3, baseDelayMs = 500, label = 'op' } = {}) {
  // Audit 2026-07-02 (finding B7): a caller passing attempts=0 (UI allows
  // cfg.mismatchRetries=0) used to skip the loop entirely and `throw lastErr`
  // while lastErr was still `undefined` — the worker's catch block then reads
  // `err.message` on undefined, TypeError-ing INSIDE the catch, which rejects
  // the whole translateBlocks/translateChunks call instead of marking one
  // batch failed. A single guaranteed attempt is always correct: "0 retries"
  // should mean "try once, don't retry on failure", never "never try".
  attempts = Math.max(1, attempts)
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try { return await fn(i) } catch (err) {
      lastErr = err
      if (i === attempts - 1) break
      const delay = baseDelayMs * Math.pow(2, i)
      console.warn(`[TX] ${label} attempt ${i + 1}/${attempts} failed: ${err.message}. Retrying in ${delay}ms`)
      await new Promise(r => setTimeout(r, delay))
    }
  }
  throw lastErr
}

// Expanded language registry (Aslı's finding #3) with RTL marker for
// providers/prompts that need it.
const LANG_NAMES = {
  en: 'English', tr: 'Turkish', es: 'Spanish', fr: 'French', de: 'German',
  it: 'Italian', pt: 'Portuguese', ru: 'Russian', ja: 'Japanese', ko: 'Korean',
  zh: 'Chinese', ar: 'Arabic', nl: 'Dutch', pl: 'Polish', sv: 'Swedish',
  // Newly added
  he: 'Hebrew', fa: 'Persian (Farsi)', ku: 'Kurdish (Kurmanji)',
  ckb: 'Kurdish (Sorani)', az: 'Azerbaijani', ur: 'Urdu', hi: 'Hindi',
  vi: 'Vietnamese', th: 'Thai', id: 'Indonesian', ro: 'Romanian',
  el: 'Greek', cs: 'Czech', sk: 'Slovak', hu: 'Hungarian', fi: 'Finnish',
  no: 'Norwegian', da: 'Danish', bg: 'Bulgarian', hr: 'Croatian',
  sr: 'Serbian', sl: 'Slovenian', uk: 'Ukrainian', bn: 'Bengali',
  ta: 'Tamil', te: 'Telugu',
}
const RTL_LANGS = new Set(['ar', 'he', 'fa', 'ur', 'ckb', 'ps', 'yi'])
function languageName(code) { return LANG_NAMES[code] || code }
function isRTL(code) { return RTL_LANGS.has(code) }

// Centralized system-instruction builder. Layers target-language register
// guidance (Turkish sen/siz + reading-speed brevity), anime rules (honorifics,
// name order, keigo→register), and RTL hints on top of the base instruction.
// EVERY provider must build its system prompt through this — including Gemini,
// which bakes systemInstruction at model construction and would otherwise miss
// buildBatchedTranslator's enriched `system`. (That gap meant the old anime
// honorific hint never reached Gemini, the primary provider.)
function buildSystemInstruction(cfg = {}) {
  const sourceLangName = languageName(cfg.sourceLang || 'en')
  const targetLang = cfg.targetLang || 'tr'
  const targetLangName = languageName(targetLang)

  // REFINE / POLISH MODE (#72 — two-pass): the input is an already-translated
  // Turkish draft; rewrite it to read like a professional Turkish fansub. This
  // is a self-contained instruction (it does NOT fall through to the translation
  // blocks below). Honorifics still preserved so anime names survive the polish.
  if (cfg.refineMode) {
    // Source-anchored refine (#72 v2, deep-research'ten): her satır iki parça gelir —
    // ORİJİNAL kaynak + ZAYIF makine taslağı. Kaynağı ÇAPA almak (RefineContrast/EAMT
    // 2024) hem anlam-kaymasını hem self-bias'ı kırar; genel "doğal yap" yerine SPESİFİK
    // devrik-yasağı + fansub-taklit + "sesli oku" testi translationese'i ölçülür biçimde
    // düşürür (Lost in Literalism/ACL 2025). Hedef: SADECE akıcılık — anlamı DEĞİŞTİRME.
    return `Sen, animecix/HollySubs tarzı bir TÜRK fansub editörüsün. Sana her satır için ORİJİNAL kaynak cümle ve onun ZAYIF/devrik makine taslağı verilecek (format: "KAYNAK: ... || TASLAK: ..."). Görevin: taslağı düzeltmek değil — orijinale bakarak, o satırı bir Türk fansub editörünün yazacağı kadar doğal yeniden yazmak.

NASIL YAZILIR (somut):
- DEVRİK YASAK: cümle Türkçe'nin doğal sırasıyla bitsin (genelde yüklem sonda). "Gideceğim okula yarın" DEĞİL → "Yarın okula gideceğim."
- Türk fansub gibi: kısa, akıcı, konuşma dili. Gerektiğinde günlük/argo serbest. Resmi/bürokratik/birebir sözlük YASAK.
- SESLİ OKUMA TESTİ: her satırı zihninde sesli oku — bu cümle bu karakterin ağzından doğal çıkar mı? Çıkmıyorsa yeniden yaz.
- KARAKTER SESİ: hepsini aynı kibar/nötr tona sokma. Genç/çocuk/enerjik → kısa, günlük, samimi (argo serbest); ciddi/yaşlı/resmi → ölçülü; komik → canlı; soğuk → kesik. Konuşandan kim olduğunu hisset.
- İngilizce/Japonca sözdizimini TAKLİT ETME (kelime-kelime izleme). Türkçe nasıl söylenirse öyle.

DEĞİŞMEZ KURALLAR:
- SADECE akıcılık düzelt. Anlamı, bilgiyi DEĞİŞTİRME/EKLEME/ÇIKARMA. Yeni cümle uydurma.
- İsimleri ve honorifikleri aynen koru (-san/-kun/-chan/-sama/-senpai/-sensei).
- Çıktıda satır sayısı, [N] indeksleri ve sıra AYNI kalmalı. ASLA birleştirme/bölme/atlama.
- Biçim etiketlerini (<i>, {\\an8} vb.) ve satır-içi satır sonlarını koru.
- Taslak zaten doğal ve akıcıysa AYNEN bırak (gereksiz değiştirme).
- KISA tut — ekrandaki sürede okunabilmeli.
- ÇIKTI: yalnızca düzeltilmiş Türkçe satırlar, [N] önekleriyle, aynı ayraçla. KAYNAK/TASLAK etiketlerini ASLA tekrar yazma, başka hiçbir şey ekleme.`
  }

  let system = SYSTEM_INSTRUCTION(sourceLangName, targetLangName)

  // Turkish output register + reading-speed brevity (#61). The product's whole
  // purpose is Turkish, so this applies to essentially every translation.
  if (targetLang === 'tr') {
    system += `

TURKISH OUTPUT RULES:
- Natural spoken Turkish. Choose "sen" vs "siz" by relationship: peers, friends, family, children → "sen"; a stranger, an elder, a superior, or a formal setting → "siz". Casual / teen / anime dialogue defaults to "sen".
- Turkish runs 30-50% longer than English. Keep each subtitle line SHORT and readable within its on-screen time — prefer concise phrasing over literal word-for-word.
- Render idioms and slang as the natural Turkish equivalent, never word-for-word.`
  }

  // Anime rules (#60). Fires for Cinemeta/AniList-detected anime, a Japanese
  // source, or an explicit preserveHonorifics opt-in. skipHonorificHint still
  // lets a user turn it off.
  if ((cfg.isAnime || cfg.sourceLang === 'ja' || cfg.preserveHonorifics) && !cfg.skipHonorificHint) {
    system += `

ANIME RULES:
- Keep Japanese honorifics verbatim, attached to the name: -san, -kun, -chan, -sama, -dono, -senpai, -kohai, -sensei (e.g. "Naruto-kun", "Hokage-sama"). Do NOT translate them to Turkish equivalents and do NOT drop them.
- Keep character names in their original order and spelling; never localize or reorder a name.
- Map Japanese politeness to Turkish register: plain/casual speech → "sen"; keigo/formal speech → "siz".
- Keep attack, technique and special-term names consistent across the whole episode; reuse glossary terms exactly.
- KARAKTER SESİNİ KORU (çok önemli — #1 anime şikayeti "hepsi aynı tonda konuşuyor"): her karakter kendi sesinde konuşur, HEPSİNİ aynı kibar/nötr orta-register Türkçeye SOKMA. Genç/çocuk/enerjik karakter → kısa, günlük, samimi cümleler, gerektiğinde argo/ünlem. Çocuk karakter çocuk gibi konuşsun (basit, sevimli). Ciddi/yaşlı/otorite karakter → ölçülü, ağırbaşlı dil. Komik/coşkulu karakter → tonu canlı, abartılı tut. Soğuk/mesafeli karakter → kısa, kesik. Aynı sahnedeki iki karakter aynı cümle kalıbıyla konuşmasın — konuşandan kim olduğunu hisset, ona göre yaz.`
  }

  // Japanese-source anti-literal rule (#73 quality). The #1 complaint on anime
  // is "devrik/absürt" Turkish — because Japanese is structurally so far from
  // Turkish that a literal, word-order-preserving render reads as broken.
  //
  // Gate on sourceLang==='ja' ONLY — NOT isAnime. Most anime subs we translate
  // are ENGLISH fansub tracks (AnimeTosho/Jimaku EN). For an English source the
  // SYSTEM_INSTRUCTION already says "translate English dialogue", so ALSO telling
  // the model "the source is Japanese SOV, infer the dropped subject/object" is a
  // direct contradiction — a lite model can hallucinate subjects/objects that the
  // English source already states explicitly, MAKING the devrik worse. The
  // source-agnostic sentence-spanning fix (rule 1) + ANIME RULES (honorifics/
  // names) already cover the EN-source naturalness; this block is JA-only.
  if (cfg.sourceLang === 'ja') {
    system += `

JAPANESE SOURCE — READ CAREFULLY (this is the #1 quality issue):
- Japanese is SOV, routinely OMITS the subject and object, and leans heavily on context. Translating word-by-word or keeping the Japanese word order produces broken, unnatural Turkish ("devrik cümle") — this is the single biggest complaint. Avoid it at all costs.
- For EACH line: first understand the FULL meaning (use the surrounding lines as context), infer any dropped subject/object, THEN write the line the way a native Turkish speaker — or a polished Turkish fansub — would actually say it.
- Naturalness and watchability beat literal fidelity to Japanese structure. If a literal rendering sounds odd in Turkish, rephrase it so it flows. Never output a stiff or inverted sentence just because that mirrors the Japanese.`
  }

  // RTL target hint (Aslı's finding #4) — preserve directional marks, don't
  // mirror or reorder Latin proper nouns inside RTL text.
  if (isRTL(targetLang)) {
    system += `

IMPORTANT: Target language ${targetLangName} is right-to-left. Preserve directional marks; do not mirror or reorder Latin proper nouns embedded in RTL text.`
  }

  return system
}

// Common runner. Two distinct paths now:
//   - translateBlocks(blocks)             — full episode, returns {blocks, failedIndices}
//   - translateSelectedChunks(chunks, ids) — only those batches, used by the
//     dispatcher's per-batch fallback so failed batches from provider A can
//     be retried on provider B without re-translating successful ones.
function buildBatchedTranslator({ callModel, providerName, cfg }) {
  const batchSize = Math.max(1, cfg.batchSize || 50)
  const maxParallel = Math.max(1, cfg.maxParallelBatches || 5)
  // System instruction (base + Turkish register/brevity + anime rules + RTL),
  // centralized so every provider — including Gemini, which builds its own
  // systemInstruction and ignores this `system` — gets identical guidance.
  const system = buildSystemInstruction(cfg)

  // Compute a compact reference window from the previous batch. We take
  // up to contextTailSize lines from the tail so the model sees the most
  // recent dialogue beat without bloating the prompt. Both source and
  // (when available) translation are included.
  // Configurable via cfg.contextTailSize (0 = disabled, 1-10 normal range).
  // Default 8 (was 4): document-level MT research shows terminology/pronoun
  // consistency keeps improving up to ~5-8 prior sentences of context; on
  // flash-lite the extra input tokens are negligible. (#72)
  const CONTEXT_TAIL = Math.max(0, Math.min(10, cfg.contextTailSize ?? 8))
  function buildContext(prevSourceLines, prevTranslatedLines) {
    if (CONTEXT_TAIL === 0) return null
    if (!prevSourceLines || prevSourceLines.length === 0) return null
    const src = prevSourceLines.slice(-CONTEXT_TAIL).join(' / ')
    const trn = prevTranslatedLines && prevTranslatedLines.length
      ? prevTranslatedLines.slice(-CONTEXT_TAIL).join(' / ')
      : null
    return { source: src, translation: trn }
  }

  // How many times to retry a single batch on count-mismatch or model-refusal.
  // Configurable via cfg.mismatchRetries (0-3, default 2).
  const MISMATCH_RETRIES = Math.max(0, Math.min(3, cfg.mismatchRetries ?? 2))

  async function translateOneBatch(lines, label, prevContext, glossaryHeader) {
    return withRetry(async () => {
      const input = buildBatchInput(lines)
      const text = await callModel({ system, prompt: USER_PROMPT(input, prevContext, glossaryHeader, cfg.refineMode) })
      const out = parseBatchOutput(text, lines.length)
      if (!out) throw new Error(`Line count mismatch (expected ${lines.length})`)
      for (let i = 0; i < out.length; i++) {
        const t = out[i]
        if (/^(i cannot|i can't|i'm sorry|sorry,? i)/i.test(t)) throw new Error('Model refused to translate')
        // Audit 2026-07-02 (finding B2): a blank/empty output for a
        // non-trivial source line used to slip through here silently —
        // callers fall back to `translated[j] || b.text` on a falsy value,
        // which re-inserts the ORIGINAL input line. In refine mode that
        // input is the "KAYNAK: … || TASLAK: …" protocol composite, not
        // plain dialogue — so an empty refine output could leak protocol
        // text straight into the primary cache. Treat empty output as a
        // batch failure so it flows through retry/fallback like any other
        // bad line, instead of silently keeping stale/composite text.
        if ((!t || !t.trim()) && String(lines[i] || '').trim().length > 0) {
          throw new Error(`Line ${i + 1} translated to empty output (source: "${String(lines[i]).trim().slice(0, 40)}")`)
        }
        // Per-line bloat guard: a model that "merged" two source lines into
        // one output would produce a translation way longer than its source.
        // We flag it so the dispatcher can route to a fallback provider for
        // this batch instead of corrupting the timecode (Hira's concern:
        // translation overflowing past its allotted time slot).
        const srcLen = lines[i]?.length || 0
        if (srcLen > 10 && t.length > srcLen * 5) {
          throw new Error(`Line ${i + 1} translation bloated ${srcLen}→${t.length} chars (probable merge — provider misbehaving)`)
        }
      }
      return out
    // Audit 2026-07-02 (finding B7): MISMATCH_RETRIES is the RETRY budget
    // (0-3, default 2) — total attempts must be retries+1 so 0 still means
    // "one real try", not "zero tries" (withRetry's own floor above is a
    // second layer of defense, but the +1 here keeps the *semantics* right:
    // mismatchRetries=0 should behave like "no safety net", not "broken").
    }, { attempts: MISMATCH_RETRIES + 1, label })
  }

  // chunkArray is exported and used in translateBlocks; reuse it for splits.
  function makeChunks(blocks) { return chunkArray(blocks, batchSize) }

  // Original entrypoint — full translation, returns blocks + telemetry.
  async function translateBlocks(blocks, onProgress, onPartial, glossaryHeader) {
    if (!blocks || blocks.length === 0) {
      return { blocks: [], failedIndices: [], stats: { batches: 0, successes: 0, failures: 0 } }
    }
    const chunks = makeChunks(blocks)
    const results = new Array(chunks.length)
    const failedIndices = []
    let nextIdx = 0
    let completed = 0
    let successes = 0
    let failures = 0

    async function worker() {
      while (true) {
        const i = nextIdx++
        if (i >= chunks.length) return
        const lines = chunks[i].map(b => b.text)
        // Opportunistic context from previous chunk. If parallel worker
        // hasn't translated chunks[i-1] yet, we still send source-only
        // context (model can still infer register/tone from English).
        // If it IS translated, we send both → maximum continuity.
        let prevContext = null
        if (i > 0) {
          const prevSource = chunks[i - 1].map(b => b.text)
          const prevDone = results[i - 1]
          const prevTranslated = (Array.isArray(prevDone) && prevDone.every(b => b._ok))
            ? prevDone.map(b => b.text)
            : null
          prevContext = buildContext(prevSource, prevTranslated)
        }
        const label = `${providerName} batch ${i + 1}/${chunks.length} (${lines.length} lines${prevContext?.translation ? ', +ctx' : prevContext?.source ? ', +src-ctx' : ''})`
        try {
          const translated = await translateOneBatch(lines, label, prevContext, glossaryHeader)
          results[i] = chunks[i].map((b, j) => ({ ...b, text: translated[j] || b.text, _ok: true }))
          successes += 1
        } catch (err) {
          // CRITICAL: do NOT silently substitute source. Mark this batch as
          // failed so the dispatcher can give it to the next provider
          // (Cenk's finding #2).
          results[i] = chunks[i].map(b => ({ ...b, _ok: false, _err: err.message }))
          failedIndices.push(i)
          failures += 1
          console.warn(`[TX] ${label} failed: ${err.message}`)
        }
        completed += 1
        if (onProgress) onProgress(completed, chunks.length)
        // Progressive partial-delivery hook (additive — only fires if the
        // caller passes onPartial). Skip the FINAL batch: the caller's own
        // complete write handles that, so a late partial can't race past the
        // full result. Fire-and-forget; never throws into the worker.
        if (onPartial && completed < chunks.length) {
          try { onPartial(results, chunks) } catch (_) {}
        }
      }
    }

    const workerCount = Math.min(maxParallel, chunks.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return {
      blocks: results.flat(),
      failedIndices,
      chunks,
      stats: { batches: chunks.length, successes, failures, provider: providerName },
    }
  }

  // Retry ONLY the specified chunk indices. Used by the dispatcher to give
  // a fallback provider the batches the primary couldn't translate.
  // glossaryHeader is threaded through so fallback retries ALSO enforce
  // cross-episode proper-noun consistency (and — critically — so the
  // line-294 reference below is a real parameter, not a strict-mode
  // ReferenceError that would fail every retry batch).
  async function translateChunks(chunks, indices, onProgress, glossaryHeader) {
    const results = []
    let nextIdx = 0
    let completed = 0
    let successes = 0
    let failures = 0
    async function worker() {
      while (true) {
        const k = nextIdx++
        if (k >= indices.length) return
        const i = indices[k]
        const chunk = chunks[i]
        const lines = chunk.map(b => b.text)
        // Fallback retry path: use source context from previous chunk even
        // if it isn't in `indices`. The previous chunk's translation isn't
        // available here (it was done by another provider in a separate
        // dispatch run), so we use source-only context.
        const prevContext = i > 0
          ? buildContext(chunks[i - 1].map(b => b.text), null)
          : null
        const label = `${providerName} retry batch ${i + 1} (${lines.length} lines${prevContext ? ', +src-ctx' : ''})`
        try {
          const translated = await translateOneBatch(lines, label, prevContext, glossaryHeader)
          results.push({ chunkIndex: i, blocks: chunk.map((b, j) => ({ ...b, text: translated[j] || b.text, _ok: true })) })
          successes += 1
        } catch (err) {
          results.push({ chunkIndex: i, blocks: chunk.map(b => ({ ...b, _ok: false, _err: err.message })), failed: true })
          failures += 1
        }
        completed += 1
        if (onProgress) onProgress(completed, indices.length)
      }
    }
    const workerCount = Math.min(maxParallel, indices.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return { results, stats: { batches: indices.length, successes, failures, provider: providerName } }
  }

  return { translateBlocks, translateOneBatch, translateChunks, makeChunks }
}

module.exports = {
  LINE_SEP,
  PROMPT_V,
  devrikScore,
  SYSTEM_INSTRUCTION,
  buildSystemInstruction,
  USER_PROMPT,
  chunkArray,
  buildBatchInput,
  parseBatchOutput,
  stripIndex,
  withRetry,
  languageName,
  isRTL,
  LANG_NAMES,
  RTL_LANGS,
  buildBatchedTranslator,
}
