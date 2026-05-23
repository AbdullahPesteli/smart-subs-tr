'use strict'

// MKV/Matroska track enumeration via HTTP Range requests.
//
// Wraps the `get-tracks-data` npm package (Stremio-authored, ISC-licensed,
// purpose-built for exactly this use case). It:
//   - Fetches the first ~10-30MB of an MKV/MP4 file via Range request
//   - Parses the EBML/Matroska Segment header to find the Tracks element
//   - Stops reading as soon as Tracks is fully parsed
//   - Returns normalized track list: id, type, lang, label, codec
//
// We use the OUTPUT of this to decide whether the file has embedded
// text-codec subtitles worth extracting. PGS/VobSub (image-based)
// tracks are skipped — they need OCR which is out of scope for now.

const getTracksData = require('get-tracks-data').default || require('get-tracks-data')

// Codec ids that we can extract as SRT directly (text-based).
// S_TEXT/UTF8 = SRT, S_TEXT/ASS = Advanced SubStation Alpha
// Anything else (PGS / VobSub / DVB / etc.) is image/raster — skip.
const TEXT_CODECS = new Set(['TEXT/UTF8', 'TEXT/ASS', 'TEXT/SSA', 'TEXT/USF', 'TEXT/WEBVTT'])

function isTextCodec(codec) {
  if (!codec) return false
  const normalized = String(codec).toUpperCase().replace(/^S_/, '')
  return TEXT_CODECS.has(normalized)
}

// Enumerate subtitle tracks for a given URL (RD direct download URL).
// Returns:
//   { ok, tracks: [...], hasTextSubs, textTracks: [...], message }
//
// `tracks` is the full track list (audio, video, text).
// `textTracks` filters to subtitle tracks with text codecs (extractable).
// `hasTextSubs` boolean shortcut for the addon handler.
async function enumerateTracks(url, { maxBytes = 30_000_000, timeoutMs = 25_000 } = {}) {
  if (!url) return { ok: false, message: 'enumerateTracks: url required' }

  try {
    const tracks = await getTracksData(url, {
      maxBytesLimit: maxBytes,
      timeout: timeoutMs,
    })
    if (!Array.isArray(tracks)) {
      return { ok: false, message: 'enumerateTracks: unexpected response shape' }
    }

    const subs = tracks.filter(t => t.type === 'text' || t.type === 'subtitle')
    const textTracks = subs.filter(t => isTextCodec(t.codec))
    const imageTracks = subs.filter(t => !isTextCodec(t.codec))

    return {
      ok: true,
      tracks,
      subs,
      textTracks,
      imageTracks,
      hasTextSubs: textTracks.length > 0,
      hasImageSubs: imageTracks.length > 0,
      summary: `${tracks.length} tracks (${subs.length} subs: ${textTracks.length} text-codec, ${imageTracks.length} image-codec)`,
    }
  } catch (err) {
    return { ok: false, message: `enumerate failed: ${err.message}` }
  }
}

// Pick the best subtitle track for translation. Preference order:
//   1. matches the requested source language (e.g. English when source=en)
//   2. text codec (we can't extract image codecs without OCR)
//   3. non-forced / non-cc (regular dialogue, not effects/sounds)
//   4. higher track number (often the better-edited fan version)
function pickBestTrack(textTracks, { sourceLang = 'en' } = {}) {
  if (!Array.isArray(textTracks) || textTracks.length === 0) return null

  const lang = String(sourceLang || 'en').toLowerCase()

  // Score: language match first, then prefer non-forced
  const scored = textTracks.map(t => {
    let score = 0
    const trackLang = String(t.lang || '').toLowerCase()
    if (trackLang === lang || trackLang.startsWith(lang)) score += 100
    else if (trackLang === 'und' || trackLang === '') score += 30  // unknown — better than wrong
    // Penalize forced / hearing-impaired / commentary
    const labelLower = String(t.label || t.name || '').toLowerCase()
    if (labelLower.includes('forced')) score -= 20
    if (labelLower.includes('sdh') || labelLower.includes('cc') || labelLower.includes('hearing')) score -= 10
    if (labelLower.includes('commentary')) score -= 30
    return { track: t, score }
  })

  scored.sort((a, b) => b.score - a.score)
  return scored[0]?.track || null
}

module.exports = {
  enumerateTracks,
  pickBestTrack,
  isTextCodec,
  TEXT_CODECS,
}
