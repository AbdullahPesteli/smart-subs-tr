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
const http = require('http')
const https = require('https')

// Follow redirects to the FINAL file URL so the Range request goes straight to
// the file host. WHY: get-tracks-data uses follow-redirects, which DROPS the
// Range header on a cross-host 302 (aiostreams.elfhosted.com → RD CDN). The
// server then ignores the (missing) Range and the enumerate stalls/aborts at the
// byte cap → "enumerate failed: undefined" (the symptom seen for Spy×Family
// S1E12). Pre-resolving to the final host means Range is honored directly. A
// `bytes=0-0` GET is the cheapest way to walk the redirect chain (headers + 1B).
async function resolveFinalUrl(url, { maxHops = 6, timeoutMs = 8000 } = {}) {
  let current = url
  for (let hop = 0; hop < maxHops; hop++) {
    const next = await new Promise((resolve) => {
      let client
      try { client = new URL(current).protocol === 'https:' ? https : http } catch { return resolve(null) }
      let req
      try {
        req = client.request(current, {
          method: 'GET',
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SubmarineTR/1.0)', Range: 'bytes=0-0' },
        }, (res) => {
          const sc = res.statusCode
          res.resume() // drain so the socket frees
          if ([301, 302, 303, 307, 308].includes(sc) && res.headers.location) {
            try { return resolve(new URL(res.headers.location, current).href) } catch { return resolve(null) }
          }
          return resolve('__FINAL__') // 200/206/4xx/5xx — stop walking
        })
      } catch { return resolve(null) }
      req.on('error', () => resolve(null))
      req.setTimeout(timeoutMs, () => { try { req.destroy() } catch (_) {} ; resolve(null) })
      req.end()
    })
    if (next == null) return current        // network error → use what we have
    if (next === '__FINAL__') return current // reached the file host
    current = next
  }
  return current
}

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
async function enumerateTracks(url, { maxBytes = 64_000_000, timeoutMs = 35_000 } = {}) {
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
    // Capture the REAL reason — get-tracks-data sometimes throws an object whose
    // `.message` is undefined (abort at byte cap / non-Error throw), which used to
    // surface uselessly as "enumerate failed: undefined". Fall back through code /
    // name / stringify so the persisted warning is actually diagnosable.
    let detail
    if (err && typeof err.message === 'string' && err.message) detail = err.message
    else if (err && (err.code || err.name)) detail = `${err.name || 'Error'}${err.code ? ' ' + err.code : ''}`
    else if (typeof err === 'string') detail = err
    else { try { detail = JSON.stringify(err)?.slice(0, 160) } catch { detail = 'unknown' } }
    return { ok: false, message: `enumerate failed: ${detail || 'no message (likely byte-cap abort before Tracks)'}`, errCode: err && err.code, errName: err && err.name }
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
    // Audit 2026-07-02 (finding C5): "Signs & Songs" tracks (dual-audio
    // anime releases — on-screen text translation only, not full dialogue)
    // were NOT penalized at all. A dual-audio MKV with both "English
    // (Signs & Songs)" and plain "English" text tracks scored them
    // IDENTICALLY (+100 for language match, no penalty) — a stable sort
    // then picks whichever the muxer listed first, which for dual-audio
    // releases is very often signs-first. Result: a 30-50 line signs-only
    // track gets extracted+translated+cached as the "subtitle" instead of
    // the real ~300+ line dialogue track, and nothing downstream catches
    // it (the only guard is `blocks.length === 0`, which a signs track
    // easily clears).
    if (labelLower.includes('sign') || labelLower.includes('song')) score -= 50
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
  resolveFinalUrl,
}
