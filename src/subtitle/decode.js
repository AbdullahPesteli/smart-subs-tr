'use strict'

// Shared subtitle buffer → UTF-8 decoder. Handles:
//   - UTF-8 BOM (EF BB BF)
//   - UTF-16 LE BOM (FF FE) and UTF-16 BE BOM (FE FF)
//   - High-confidence UTF-8 detection (low replacement-char count)
//   - Heuristic fallback to Windows-1254 (Turkish) or Windows-1256 (Arabic)
//     when raw UTF-8 produces many replacement chars — Aslı's findings #1+2.

const ICONV_LITE_AVAILABLE = (() => { try { require.resolve('iconv-lite'); return true } catch { return false } })()
let iconv = null
if (ICONV_LITE_AVAILABLE) iconv = require('iconv-lite')

function countBad(s, limit = 5000) {
  let bad = 0
  const cap = Math.min(s.length, limit)
  for (let i = 0; i < cap; i++) {
    const c = s.charCodeAt(i)
    if (c === 0xFFFD || c === 0x00) bad += 1
  }
  return bad
}

function decodeSubtitleBuffer(buf) {
  if (!buf || buf.length === 0) return ''

  // Gzip FILE BODY: OpenSubtitles CDN links sometimes serve a .srt.gz body
  // (an actual gzip-compressed file, NOT Content-Encoding: gzip — node-fetch
  // only auto-inflates the latter). Without this the compressed bytes hit the
  // charset heuristics and land as mojibake = a found-but-lost subtitle.
  // Detect the gzip magic (1f 8b) and inflate first.
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try { buf = require('zlib').gunzipSync(buf) } catch (_) {}
    if (!buf || buf.length === 0) return ''
  }

  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return buf.slice(3).toString('utf8')
  }
  // UTF-16 LE BOM (Windows Notepad default)
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return Buffer.from(buf.slice(2)).toString('utf16le')
  }
  // UTF-16 BE BOM
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    // Node has no native utf16be; swap bytes and decode as LE
    const swapped = Buffer.alloc(buf.length - 2)
    for (let i = 2, j = 0; i < buf.length - 1; i += 2, j += 2) {
      swapped[j] = buf[i + 1]
      swapped[j + 1] = buf[i]
    }
    return swapped.toString('utf16le')
  }

  // Try UTF-8 first
  const asUtf8 = buf.toString('utf8')
  const bad = countBad(asUtf8)
  if (bad < 5) return asUtf8

  // High replacement-char count → try common subtitle legacy encodings.
  // Order matches Turkish-first prior (we're SmartSubs TR after all).
  if (iconv) {
    const candidates = ['windows-1254', 'iso-8859-9', 'windows-1256', 'iso-8859-6', 'windows-1251']
    let bestText = asUtf8
    let bestBad = bad
    for (const enc of candidates) {
      try {
        const candidate = iconv.decode(buf, enc)
        const candidateBad = countBad(candidate)
        if (candidateBad < bestBad) {
          bestBad = candidateBad
          bestText = candidate
        }
      } catch (_) {}
    }
    return bestText
  }

  // Without iconv-lite, fall back to latin1
  try { return buf.toString('latin1') } catch { return asUtf8 }
}

module.exports = { decodeSubtitleBuffer }
