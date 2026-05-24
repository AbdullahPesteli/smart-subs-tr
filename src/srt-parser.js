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

module.exports = {
  parseSrt,
  rebuildSrt,
  stripDisplayTags,
  // exposed for tests
  _internal: { normalizeNewlines, stripBom, normalizeTime, BOM },
}
