'use strict'

const BOM = '﻿'

function stripBom(s) {
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s
}

function normalizeNewlines(s) {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function parseSrt(srtText) {
  if (typeof srtText !== 'string') throw new Error('srtText must be a string')
  const text = normalizeNewlines(stripBom(srtText)).trim()
  if (!text) return []

  const blocks = []
  const rawBlocks = text.split(/\n{2,}/)
  let runningIndex = 0

  for (const raw of rawBlocks) {
    const lines = raw.split('\n').map(l => l.trimEnd())
    if (lines.length < 2) continue

    let cursor = 0
    // Aslı #1 fix: index line must be PURELY numeric. Loose parseInt eats
    // "24 hours later" as index=24, swallowing the first dialogue line.
    let index = null
    let hadIndex = false
    if (/^\d+$/.test(lines[cursor])) {
      index = parseInt(lines[cursor], 10)
      hadIndex = true
      runningIndex = index
      cursor += 1
    } else {
      runningIndex += 1
      index = runningIndex
    }

    const timeLine = lines[cursor]
    if (!timeLine) continue
    // Aslı #3 fix: tolerate missing/short milliseconds. Authoring tools
    // sometimes emit "00:00:01" or "00:00:01,5"; we accept these and
    // normalize to canonical 3-digit ms.
    const timeMatch = timeLine.match(
      /(\d{1,2}:\d{2}:\d{2}(?:[,.]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}:\d{2}(?:[,.]\d{1,3})?)(.*)/
    )
    if (!timeMatch) continue
    cursor += 1

    const startTime = normalizeTime(timeMatch[1])
    const endTime = normalizeTime(timeMatch[2])
    const positioning = (timeMatch[3] || '').trim()

    const textLines = lines.slice(cursor)
    while (textLines.length && textLines[textLines.length - 1].trim() === '') {
      textLines.pop()
    }
    const blockText = textLines.join('\n')

    blocks.push({
      index,
      startTime,
      endTime,
      positioning,
      text: blockText,
      _hadIndex: hadIndex,   // for fidelity-preserving rebuild
    })
  }

  return blocks
}

function normalizeTime(t) {
  // Aslı #3: also pad missing/short ms so downstream tools always see
  // canonical HH:MM:SS,mmm. "00:00:01" → "00:00:01,000", "00:00:01,5" → "00:00:01,500".
  const dot = t.replace('.', ',')
  const m = dot.match(/^(\d{1,2}:\d{2}:\d{2})(?:,(\d{1,3}))?$/)
  if (!m) return dot
  const hh = m[1]
  const ms = (m[2] || '0').padEnd(3, '0').slice(0, 3)
  return `${hh},${ms}`
}

// Strip subtitle display tags that some Stremio players render as literal
// text (notably iOS, where you'd see "<b>Selam</b>" instead of bold "Selam").
// Source subs in the wild commonly ship with HTML emphasis in credits or
// for emphasis cues; AI translators preserve them faithfully. We strip
// them before serializing so the rendered output is clean everywhere.
//
// Tags removed: <b> <i> <u> <s> <em> <strong> <small> <big> <br> <font ...>.
// We DO NOT touch ASS override tags ({\an8}, {\i1}…) — those are handled
// upstream in mkv/subtitle-extract.js where they're known-untranslated.
//
// Caveat: dualLanguageMode in addon.js injects its own <font size=70%>
// after this strip runs, so the dual-source overlay survives.
function stripDisplayTags(text) {
  if (!text) return text
  return String(text)
    .replace(/<\/?(b|i|u|s|em|strong|small|big|br|font)(\s[^>]*)?\s*\/?>/gi, '')
    .replace(/&lt;\/?(b|i|u|s|em|strong|small|big|br|font)(\s[^&]*)?&gt;/gi, '')  // HTML-entity-escaped variant
    // ASS/SSA override tags embedded INSIDE SRT bodies. Many SRT files
    // (especially anime fansub rips and re-muxed subs) carry leftover
    // {\an8} positioning, {\pos(..)}, {\fad(..)}, {\c&H..&} color, and
    // {=N} style-reference tags that Stremio iOS renders as literal text.
    // convertAssToSrt only fires when the WHOLE file is ASS; these are
    // stragglers in otherwise-SRT content. Production QA found {\an8}
    // surviving in 5/32 variants across 4 titles (2001, Severance, TLOU,
    // The Pitt). Strip both override forms here so every path is covered.
    .replace(/\{\\[^}]*\}/g, '')   // {\an8} {\pos(..)} {\fad(..)} {\c&H..&}
    .replace(/\{=[^}]*\}/g, '')    // {=1} style references
    // Japanese broadcast-sub speaker tags: FULLWIDTH parentheses carry the
    // speaker name or SFX label —（運転手）（外交官）— never dialogue. Jimaku JA
    // sources ship these and they leaked verbatim into translated output
    // (live-caught on tt13706018:1:16 ai_v1). Fullwidth parens ONLY — ASCII
    // (...) carries real content in EN/TR subs.
    .replace(/（[^）]*）/g, '')
}

// Detect garbled subtitle content from a wrong-codepage decode that
// produced VALID Unicode but the WRONG script — distinct from the þ/ý
// Turkish mojibake (which repairTurkishMojibake handles). Production QA
// found a LOTR variant where Turkish CP1254 bytes were re-decoded through
// an Arabic codepage: the output is full of Arabic-block characters
// (U+0600-06FF), bidi control marks (U+200E/200F LRM/RLM), and U+FFFD
// replacement chars — ~72% of cues unreadable ("yakaladım"→"yakalad‎m",
// "Çek"→"اek"). It passes a naive "has Turkish chars" check because some
// cues survive. Reverse-mapping is unreliable (Arabic→Turkish is lossy),
// so the right move is to REJECT such a variant and let a clean sibling
// win. Returns true when the content is too corrupted to serve.
function isGarbledSrt(text) {
  if (!text || typeof text !== 'string') return false
  const sample = text.slice(0, 8000)
  let arabic = 0, bidi = 0, repl = 0
  for (const ch of sample) {
    const c = ch.codePointAt(0)
    if (c >= 0x0600 && c <= 0x06FF) arabic++           // Arabic block
    else if (c === 0x200E || c === 0x200F) bidi++       // LRM / RLM bidi marks
    else if (c === 0xFFFD) repl++                        // replacement char
  }
  // A legitimate Turkish subtitle has ~zero of these. Thresholds tuned to
  // avoid false positives on the rare Arabic loanword or stray mark while
  // catching the codepage-soup case (hundreds of hits in the LOTR sample).
  return (arabic + repl) > 25 || bidi > 12
}

// Repair Turkish text that was double-mis-encoded: ISO-8859-9 (Latin-5,
// the Turkish code page) bytes decoded as Latin-1/CP1252 and re-saved as
// UTF-8. The result is VALID UTF-8 (so our charset sniffer's
// replacement-char count stays at 0 and never flags it), but the Turkish
// letters are wrong:
//   ş (0xFE in 8859-9) → þ (U+00FE, "thorn")
//   ı (0xFD)           → ý
//   ğ (0xF0)           → ð
//   Ş (0xDE)           → Þ
//   İ (0xDD)           → Ý
//   Ğ (0xD0)           → Ð
// Real Turkish never contains þ/ý/ð/Þ/Ý/Ð (those are Icelandic letters),
// so their presence in a sub we're serving as Turkish is a reliable
// mojibake signature — the reverse map is safe. Confirmed in production:
// wyzie-sourced Breaking Bad + Inception TR subs showed "Söz vermiþtin!"
// instead of "Söz vermiştin!".
const TR_MOJIBAKE_MAP = { 'þ': 'ş', 'ý': 'ı', 'ð': 'ğ', 'Þ': 'Ş', 'Ý': 'İ', 'Ð': 'Ğ' }
function repairTurkishMojibake(text) {
  if (!text || typeof text !== 'string') return text
  // Cheap guard — only touch strings that actually carry the signature.
  if (!/[þýðÞÝÐ]/.test(text)) return text
  return text.replace(/[þýðÞÝÐ]/g, ch => TR_MOJIBAKE_MAP[ch] || ch)
}

// Detect ASS/SSA format. ASS files start with [Script Info] header
// and have a [Events] section with Dialogue: lines. We sniff the
// first few lines so we can convert before treating as SRT.
function isAssOrSsa(text) {
  if (!text) return false
  const head = String(text).slice(0, 2048).toLowerCase()
  return head.includes('[script info]') || head.includes('[events]')
    || /^dialogue:\s*\d+,/im.test(head)
}

// Convert ASS/SSA subtitle text to SRT.
//
// ASS (Advanced SubStation Alpha) is the de-facto anime fansub format.
// It supports rich styling: positioning (\pos, \move), animation (\t,
// \fad), karaoke (\k, \K, \kf, \ko), font/color/border tags, vector
// drawings (\p), and per-line styles. Stremio iOS players render most
// of this as LITERAL TEXT, so the user sees `{\an8}Hi there{\fad(500,500)}`
// instead of just "Hi there". Stripping is non-trivial — we need a real
// parser that understands the timing+text columns and the override-tag
// syntax.
//
// Conversion strategy:
//   1. Parse the [Events] section's Format: line to find column order
//      (varies by ASS version — usually Layer,Start,End,Style,Name,
//      MarginL,MarginR,MarginV,Effect,Text but author tools differ).
//   2. For each Dialogue: line, extract Start, End, and Text columns.
//   3. Strip override tags from Text: {\anN}, {\pos(x,y)}, {\fad(...)},
//      {\b1}, {\i1}, {\u1}, {\k50}, {\fs20}, {\c&Hxxxxxx&}, etc. Replace
//      \N and \n with literal newlines. Replace \h with space.
//   4. Build a numbered SRT block per surviving Dialogue.
//   5. Drop lines whose Style is named "Sign", "OP", "ED", "Caption" —
//      these are typically signs/overlays (e.g. street signs translated),
//      karaoke for opening/ending songs. They clutter the picker without
//      adding dialogue value. (Opt-in via opts.keepSigns to retain.)
//
// Returns SRT-formatted text suitable for parseSrt(). Idempotent: if
// input is already SRT (not ASS), returns it unchanged.
function convertAssToSrt(text, opts = {}) {
  if (!text) return text
  if (!isAssOrSsa(text)) return text  // not ASS, pass through

  const keepSigns = !!opts.keepSigns
  const normalized = normalizeNewlines(stripBom(String(text)))

  // Find [Events] section + its Format line
  const eventsIdx = normalized.search(/^\[Events\]\s*$/im)
  if (eventsIdx < 0) {
    // No Events section found — return original; downstream will error
    // cleanly if it's truly malformed.
    return text
  }
  const eventsBlock = normalized.slice(eventsIdx)
  const lines = eventsBlock.split('\n')

  // Find Format: line
  const formatLine = lines.find(l => /^Format:\s*/i.test(l))
  if (!formatLine) return text
  const columns = formatLine
    .replace(/^Format:\s*/i, '')
    .split(',')
    .map(s => s.trim().toLowerCase())
  const startIdx = columns.indexOf('start')
  const endIdx = columns.indexOf('end')
  const textIdx = columns.indexOf('text')
  const styleIdx = columns.indexOf('style')
  if (startIdx < 0 || endIdx < 0 || textIdx < 0) return text

  const cues = []
  for (const line of lines) {
    if (!/^Dialogue:\s*/i.test(line)) continue
    const payload = line.replace(/^Dialogue:\s*/i, '')
    // Split into N columns where the LAST column is Text (which itself
    // may contain commas — we don't split it further).
    const parts = payload.split(',')
    if (parts.length < columns.length) continue
    const fields = parts.slice(0, columns.length - 1)
    fields.push(parts.slice(columns.length - 1).join(','))

    const start = fields[startIdx]?.trim()
    const end = fields[endIdx]?.trim()
    const rawText = fields[textIdx] || ''
    const style = fields[styleIdx]?.trim().toLowerCase() || ''
    if (!start || !end || !rawText) continue

    // Skip signs/karaoke/OP/ED unless caller opts in
    if (!keepSigns && /^(sign|op|ed|caption|note|title|credit)/i.test(style)) continue

    // Strip ASS override tags + escape sequences. The override regex now
    // matches ANY {...} block, not just {\...}. Production bug: a Dororo
    // fansub used {=N} style references (e.g. "{=1}CEHENNEM SALONU") which
    // the old {\...}-only regex left as literal junk text in the output.
    // In ASS, curly braces ALWAYS delimit override blocks — never literal
    // dialogue — so blanket {...} stripping is safe.
    const cleanText = rawText
      .replace(/\{[^}]*\}/g, '')     // any {override} block ({\...}, {=N}, etc)
      .replace(/\\N/g, '\n')         // ASS newline
      .replace(/\\n/g, '\n')         // soft break (rendered as space sometimes, but SRT-style we use newline)
      .replace(/\\h/g, ' ')          // ASS hard space
      .replace(/^\s+|\s+$/g, '')     // trim
    if (!cleanText) continue

    const startMs = srtTimeToMs(assTimeToSrtTime(start))
    const endMs = srtTimeToMs(assTimeToSrtTime(end))
    // Skip zero/negative-duration cues — typically animated sign frames
    // or karaoke timing artifacts that flicker as garbage. Real dialogue
    // always has positive on-screen time.
    if (endMs <= startMs) continue

    cues.push({
      start: assTimeToSrtTime(start),
      end: assTimeToSrtTime(end),
      text: cleanText,
    })
  }
  if (cues.length === 0) return text

  // Sort by start time (ASS files often have layered events out of order)
  cues.sort((a, b) => srtTimeToMs(a.start) - srtTimeToMs(b.start))

  // Collapse consecutive duplicate-text cues (sign-spam: the same overlay
  // re-emitted every frame produces 100+ identical lines). Keep the first
  // occurrence's timing, drop the repeats.
  const deduped = []
  for (const c of cues) {
    const prev = deduped[deduped.length - 1]
    if (prev && prev.text === c.text && srtTimeToMs(c.start) - srtTimeToMs(prev.end) < 500) {
      // Same text, near-contiguous → extend previous cue's end instead of
      // adding a duplicate.
      if (srtTimeToMs(c.end) > srtTimeToMs(prev.end)) prev.end = c.end
      continue
    }
    deduped.push(c)
  }

  // Serialize to SRT
  const out = []
  deduped.forEach((c, i) => {
    out.push(String(i + 1))
    out.push(`${c.start} --> ${c.end}`)
    out.push(c.text)
    out.push('')
  })
  return out.join('\n')
}

// ASS time format: H:MM:SS.cc (centiseconds)
// SRT time format: HH:MM:SS,mmm (milliseconds)
function assTimeToSrtTime(assTime) {
  const m = String(assTime).match(/^(\d{1,2}):(\d{2}):(\d{2})\.(\d{1,3})$/)
  if (!m) return assTime
  const hh = m[1].padStart(2, '0')
  // ASS centiseconds → milliseconds (pad with 0)
  const ms = (m[4] + '000').slice(0, 3)
  return `${hh}:${m[2]}:${m[3]},${ms}`
}

function srtTimeToMs(srtTime) {
  const m = String(srtTime).match(/^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/)
  if (!m) return 0
  return (parseInt(m[1], 10) * 3600000)
       + (parseInt(m[2], 10) * 60000)
       + (parseInt(m[3], 10) * 1000)
       + parseInt(m[4], 10)
}

function msToSrtTime(ms) {
  ms = Math.max(0, Math.round(ms))
  const h = Math.floor(ms / 3600000); ms -= h * 3600000
  const m = Math.floor(ms / 60000); ms -= m * 60000
  const s = Math.floor(ms / 1000); ms -= s * 1000
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`
}

// Subtitle timing quality-control repair (#64). Operates on parseSrt() blocks
// and ONLY adjusts END times — start times are the sync anchors and are never
// moved, so this can't drift a subtitle out of sync. It fixes the timing
// artifacts that AI translation and messy sources introduce, loosely following
// Netflix/EBU floors:
//   - zero/negative-duration cues → given a readable minimum,
//   - cues that overlap the next one → end pulled back behind it (min gap),
//   - absurdly long cues → clamped.
// A clean, well-timed subtitle (e.g. a perfect-sync embed) passes through
// unchanged. Returns a NEW array of shallow-copied blocks (safe to chain).
const QC_MIN_DUR_MS = 800
const QC_MAX_DUR_MS = 7000
const QC_MIN_GAP_MS = 84   // ~2 frames @ 24fps

function repairTimingQC(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return blocks
  const out = blocks.map(b => ({ ...b }))
  for (let i = 0; i < out.length; i++) {
    const b = out[i]
    const start = srtTimeToMs(b.startTime)
    let end = srtTimeToMs(b.endTime)
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    // How far this cue's end may extend before colliding with the next cue.
    const next = out[i + 1]
    const nextStart = next ? srtTimeToMs(next.startTime) : Infinity
    const ceiling = Number.isFinite(nextStart) ? nextStart - QC_MIN_GAP_MS : Infinity

    if (end <= start) end = start + QC_MIN_DUR_MS            // zero/negative duration
    if (end - start > QC_MAX_DUR_MS) end = start + QC_MAX_DUR_MS  // absurdly long
    if (end - start < QC_MIN_DUR_MS) end = start + QC_MIN_DUR_MS  // too short → extend...
    if (end > ceiling) end = ceiling                        // ...but never into the next cue
    if (end <= start) end = start + Math.max(1, Math.min(QC_MIN_DUR_MS, ceiling - start))  // tight-gap guard

    const newEnd = msToSrtTime(end)
    if (newEnd !== b.endTime) b.endTime = newEnd
  }
  return out
}

function rebuildSrt(blocks) {
  if (!Array.isArray(blocks)) throw new Error('blocks must be an array')
  const out = []
  blocks.forEach((b, i) => {
    const idx = Number.isFinite(b.index) ? b.index : i + 1
    const timeLine = `${b.startTime} --> ${b.endTime}${b.positioning ? ' ' + b.positioning : ''}`
    out.push(String(idx))
    out.push(timeLine)
    out.push(b.text || '')
    out.push('') // blank line separator
  })
  return out.join('\n').replace(/\n+$/, '\n')
}

// #73 Auto-QC: detect clearly-bad translations that should NOT be cached as final.
// Returns { bad: boolean, reason: string }.
//
// HIGH-PRECISION design — only flag OBVIOUS failures so a legitimate Turkish
// sub with English proper nouns (character names, brands, show titles) is NEVER
// flagged. Three checks, each with conservative thresholds:
//
// 1. MOSTLY-UNTRANSLATED (English text served as "Turkish")
//    Condition: BOTH of:
//      a) >60% of sampled cues have high English-stopword density (≥4 distinct
//         common English words from a tight list of 14 unambiguous tokens)
//      b) Near-zero Turkish-specific letters across the whole sample (≤3 total
//         occurrences of ç/ş/ğ/ı/İ/ö/ü among all sampled cues combined)
//    Why safe: a real Turkish sub with English names will have dozens of Turkish
//    letters (Turkish connectives/articles/suffixes appear in every sentence);
//    it is IMPOSSIBLE to have a genuine Turkish sub with ≤3 Turkish chars. The
//    ≥4 stopword threshold avoids false-positives from English-named character
//    dialogue ("Yes, John" etc) — those never produce ≥4 distinct stopwords
//    per cue in a real TR translation.
//
// 2. REPETITION HALLUCINATION
//    Condition: same non-empty cue text appears >30 consecutive times.
//    Gemini occasionally enters a loop and emits the same phrase hundreds of
//    times. Threshold 30 is never reached by a real sub (even repeated refrains
//    in musical subs).
//
// 3. MOSTLY-EMPTY
//    Condition: >50% of cues are empty after trim.
//    Catches a silent blank sub that somehow slipped past the explicit empty guard.
//
// Only targetLang 'tr' gets the untranslated check (English-stopword list is
// EN→TR specific). Other languages only get checks 2 & 3.
function detectBadTranslation(srtText, { targetLang = 'tr' } = {}) {
  if (typeof srtText !== 'string' || !srtText.trim()) {
    return { bad: false, reason: 'empty_input' }
  }

  let blocks
  try {
    blocks = parseSrt(srtText)
  } catch (_) {
    return { bad: false, reason: 'parse_error' }
  }

  if (blocks.length === 0) return { bad: false, reason: 'no_blocks' }

  // --- Check 3: Mostly-empty ---
  const nonEmptyCount = blocks.filter(b => String(b.text || '').trim().length > 0).length
  if (nonEmptyCount / blocks.length < 0.5) {
    return { bad: true, reason: `mostly_empty: ${nonEmptyCount}/${blocks.length} cues have content` }
  }

  // --- Check 2: Repetition hallucination ---
  // Count the longest run of consecutive identical non-empty cue texts.
  let maxRun = 1
  let currentRun = 1
  let lastText = null
  for (const b of blocks) {
    const t = String(b.text || '').trim()
    if (!t) { currentRun = 0; lastText = null; continue }
    if (t === lastText) {
      currentRun++
      if (currentRun > maxRun) maxRun = currentRun
    } else {
      currentRun = 1
      lastText = t
    }
  }
  if (maxRun > 30) {
    return { bad: true, reason: `repetition_hallucination: same cue text repeated ${maxRun}x consecutively` }
  }

  // --- Check 1: Mostly-untranslated (EN→TR only) ---
  // Only applies when the target lang is Turkish — the stopword list is English-
  // specific, and we don't want to fire it on other target languages.
  if (targetLang === 'tr') {
    // 14 unambiguous English stopwords that will never appear as Turkish words.
    // Deliberately short list — we require ≥4 DISTINCT ones per cue, so a cue
    // like "Yes, I am fine" only hits 3 (yes/i/am) and is not flagged. Cues that
    // are ENTIRELY English hit 5+. Turkish sentences can't accidentally satisfy
    // this because Turkish has completely different connectives.
    const EN_STOPS = new Set([
      'the', 'and', 'you', 'is', 'of', 'to', 'it', 'in',
      'that', 'was', 'he', 'she', 'they', 'we',
    ])
    // Sample up to 200 cues (enough signal, avoids O(n) on huge subs)
    const sample = blocks.length > 200
      ? blocks.filter((_, i) => i % Math.ceil(blocks.length / 200) === 0).slice(0, 200)
      : blocks

    let englishCueCount = 0
    let turkishCharTotal = 0
    const TR_LETTERS = /[çşğıİöü]/g

    for (const b of sample) {
      const text = String(b.text || '').trim().toLowerCase()
      if (!text) continue

      // Count Turkish-specific letters in this cue
      const trMatches = text.match(TR_LETTERS)
      turkishCharTotal += trMatches ? trMatches.length : 0

      // Count distinct English stopwords in this cue
      const words = text.split(/\W+/).filter(Boolean)
      const distinctStops = new Set(words.filter(w => EN_STOPS.has(w)))
      if (distinctStops.size >= 4) englishCueCount++
    }

    const sampleNonEmpty = sample.filter(b => String(b.text || '').trim().length > 0).length
    if (sampleNonEmpty > 0) {
      const englishRatio = englishCueCount / sampleNonEmpty
      // Require BOTH: >60% of cues look English AND near-zero Turkish chars (≤3
      // total in the whole sample — a legitimate TR sub can't score this low).
      if (englishRatio > 0.60 && turkishCharTotal <= 3) {
        return {
          bad: true,
          reason: `mostly_untranslated: ${Math.round(englishRatio * 100)}% of cues appear English, turkishChars=${turkishCharTotal}`,
        }
      }
    }
  }

  return { bad: false, reason: 'ok' }
}

module.exports = {
  parseSrt,
  rebuildSrt,
  repairTimingQC,
  stripDisplayTags,
  repairTurkishMojibake,
  isGarbledSrt,
  convertAssToSrt,
  isAssOrSsa,
  detectBadTranslation,
  // exposed for tests
  _internal: { normalizeNewlines, stripBom, normalizeTime, BOM, assTimeToSrtTime, srtTimeToMs, msToSrtTime },
}
