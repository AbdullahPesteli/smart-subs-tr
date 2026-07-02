'use strict'

// Extract a subtitle track from an MKV file as SRT text.
//
// Uses the `matroska-subtitles` npm package which streams the MKV
// SEQUENTIALLY (start → end) and emits subtitle entries as it
// encounters them in the Cluster elements. This means we MUST
// download the full file (or stream it from start) — Range-based
// hopping doesn't work because subtitle blocks are interleaved
// across every Cluster throughout the file.
//
// Architecture:
//   1. HTTPS GET the RD direct URL (no Range — stream from start)
//   2. Pipe response into matroska-subtitles SubtitleParser
//   3. Parser emits 'tracks' once, then 'subtitle' for each cue
//   4. We collect cues for the chosen track number
//   5. On stream end, serialize cues to SRT text
//   6. Return SRT string
//
// Caveats:
//   - File size cap (default 3GB): bigger files take too long on
//     Render's bandwidth. Falls back to imdb-based sub if exceeded.
//   - Memory: the parser is streaming, so peak memory is ~50MB
//     regardless of file size. We're safe on Render's 512MB tier.
//   - Network: full download takes ~2 min @ 100Mbit (typical 1.5GB
//     episode), ~5 min for 4K REMUX.

const https = require('https')
const http = require('http')
const { URL } = require('url')
const { SubtitleParser } = require('matroska-subtitles')

const DEFAULT_MAX_BYTES = 3 * 1024 * 1024 * 1024  // 3GB
// Streaming-extract timeout. WAS 10 min — but a 10-min stream-parse of a too-big
// file (e.g. a 4K Bilibili rip whose subtitle cues are interleaved to the end)
// pins the single-process free-tier event loop for the WHOLE 10 min, which
// STARVES delivery of subtitles that are ALREADY cached (the user's "AI üretmedi"
// was really "cached AI sub couldn't be delivered while a 1GB embed download hogged
// the server"). Files that need >2.5 min were already failing at 10 min anyway, so
// capping lower only makes them fail FASTER (≈4× less event-loop pressure + less RD
// bandwidth) without losing a success. Env-overridable for tuning.
const DEFAULT_TIMEOUT_MS = Number(process.env.EMBED_STREAM_TIMEOUT_MS) || 150_000  // 2.5 min

// Format a milliseconds timestamp as SRT timecode (HH:MM:SS,mmm).
function formatTimecode(ms) {
  const totalMs = Math.max(0, Math.floor(ms))
  const h = Math.floor(totalMs / 3_600_000)
  const m = Math.floor((totalMs % 3_600_000) / 60_000)
  const s = Math.floor((totalMs % 60_000) / 1000)
  const msPart = totalMs % 1000
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(msPart).padStart(3, '0')}`
}

// Strip ASS/SSA inline styling (e.g. {\an8}, {\i1}) — produces clean SRT.
// We're aggressive here because the next step is AI translation; styling
// tags would confuse the model and most translators can't preserve them
// faithfully anyway.
function stripAssStyling(text) {
  return String(text || '')
    .replace(/\{\\[^}]*\}/g, '')  // ASS override tags
    .replace(/\\N/g, '\n')        // ASS newline → real newline
    .replace(/\\h/g, ' ')         // ASS hard space → space
    .trim()
}

// Build SRT text from an array of {time, duration, text} cues.
// `time` and `duration` are in milliseconds (matroska-subtitles convention).
function cuesToSrt(cues) {
  const lines = []
  cues.forEach((cue, i) => {
    const start = formatTimecode(cue.time)
    const end = formatTimecode(cue.time + cue.duration)
    const text = stripAssStyling(cue.text)
    if (!text) return
    lines.push(String(i + 1))
    lines.push(`${start} --> ${end}`)
    lines.push(text)
    lines.push('')
  })
  return lines.join('\n')
}

// Stream an MKV file from a URL, extract the chosen subtitle track
// as SRT text. Returns:
//   { ok: true, srt, trackNumber, language, codec, bytesDownloaded, elapsedMs }
//   { ok: false, message }
async function extractSrtFromUrl(url, {
  trackNumber = null,  // null = auto-pick first text track
  sourceLang = 'en',
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onProgress = null,
} = {}) {
  if (!url) return { ok: false, message: 'extractSrtFromUrl: url required' }

  let parsed
  try { parsed = new URL(url) }
  catch { return { ok: false, message: 'invalid url' } }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, message: 'unsupported protocol' }
  }
  // Pick the right transport based on protocol. Production RD CDN is
  // HTTPS but allowing HTTP makes local testing + future-proofs against
  // hosts that downgrade or use plain HTTP for internal mirrors.
  const httpClient = parsed.protocol === 'https:' ? https : http

  return new Promise((resolve) => {
    const startTime = Date.now()
    let bytesDownloaded = 0
    let chosenTrack = null  // populated when 'tracks' event fires
    const cuesByTrack = new Map()  // trackNumber → [cues]
    let resolved = false
    let timer
    let req  // reassigned across redirect hops; done() destroys the live one

    function done(result) {
      if (resolved) return
      resolved = true
      clearTimeout(timer)
      try { req.destroy() } catch (_) {}
      try { parser.destroy() } catch (_) {}
      resolve(result)
    }

    const parser = new SubtitleParser()
    parser.on('tracks', (tracks) => {
      // Pick a subtitle track. If caller specified trackNumber, honor it.
      // Otherwise, prefer source-language text codec.
      if (trackNumber != null) {
        chosenTrack = tracks.find(t => t.number === trackNumber) || null
      } else {
        const lang = String(sourceLang || 'en').toLowerCase()
        const langMatch = tracks.find(t => String(t.language || '').toLowerCase().startsWith(lang))
        chosenTrack = langMatch || tracks[0] || null
      }
      if (!chosenTrack) {
        done({ ok: false, message: 'no extractable subtitle track found' })
        return
      }
      cuesByTrack.set(chosenTrack.number, [])
    })

    parser.on('subtitle', (cue, track) => {
      const list = cuesByTrack.get(track)
      if (!list) return  // not the chosen track
      list.push(cue)
    })

    parser.on('finish', () => {
      const cues = chosenTrack ? (cuesByTrack.get(chosenTrack.number) || []) : []
      if (cues.length === 0) {
        done({ ok: false, message: 'subtitle track had no cues' })
        return
      }
      const srt = cuesToSrt(cues)
      done({
        ok: true,
        srt,
        trackNumber: chosenTrack.number,
        language: chosenTrack.language,
        codec: chosenTrack.codecID || chosenTrack.codec,
        cueCount: cues.length,
        bytesDownloaded,
        elapsedMs: Date.now() - startTime,
      })
    })

    parser.on('error', (err) => {
      done({ ok: false, message: `mkv parse error: ${err.message}` })
    })

    timer = setTimeout(() => {
      done({ ok: false, message: `timeout after ${timeoutMs}ms (downloaded ${bytesDownloaded} bytes)` })
    }, timeoutMs)

    // FOLLOW REDIRECTS — node http/https.get does NOT auto-follow, so a 302
    // surfaced as "http 302" and the embed silently failed. aiostreams /
    // MediaFusion / RD CDN playback URLs commonly 302 to the real file host
    // (the exact failure logged for the user: "extraction FAILED from
    // aiostreams.elfhosted.com — http 302"). Re-request the Location, capped
    // to avoid loops, re-picking http/https per the target protocol.
    const MAX_REDIRECTS = 6
    function startRequest(currentUrl, depth) {
      let client = httpClient
      try { client = new URL(currentUrl).protocol === 'https:' ? https : http } catch (_) {}
      req = client.get(currentUrl, {
        // Some CDNs reject the default node UA on the redirect target.
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SubmarineTR/1.0)' },
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume()  // drain so the socket frees
          if (depth >= MAX_REDIRECTS) { done({ ok: false, message: `too many redirects (${depth})` }); return }
          let next
          try { next = new URL(res.headers.location, currentUrl).href } catch (_) { done({ ok: false, message: 'bad redirect location' }); return }
          startRequest(next, depth + 1)
          return
        }
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          done({ ok: false, message: `http ${res.statusCode}` })
          return
        }
        res.on('data', (chunk) => {
          bytesDownloaded += chunk.length
          if (bytesDownloaded > maxBytes) {
            done({ ok: false, message: `file too large (>${maxBytes} bytes, capped to prevent OOM)` })
            return
          }
          if (onProgress && bytesDownloaded % (10 * 1024 * 1024) < chunk.length) {
            // Roughly every 10MB
            try { onProgress(bytesDownloaded) } catch (_) {}
          }
          // Audit 2026-07-02 (finding C9): parser.write()'s return value was
          // never checked and the response stream was never paused — on
          // Render's 0.1 vCPU box, the CDN can push bytes faster than the
          // matroska-subtitles parser can consume them, so the gap
          // accumulates entirely in the parser's internal Writable buffer
          // (Node doesn't stop `res` from emitting 'data' just because the
          // downstream write() returned false). Standard Node backpressure:
          // pause the source on a false write, resume on 'drain'. Caps peak
          // RAM at the parser's highWaterMark regardless of network speed
          // vs. CPU speed mismatch, instead of only at maxBytes (which is
          // the TOTAL download cap, not a buffering cap).
          if (!parser.write(chunk)) {
            res.pause()
            parser.once('drain', () => res.resume())
          }
        })
        res.on('end', () => {
          try { parser.end() } catch (_) {}
        })
        res.on('error', (err) => {
          done({ ok: false, message: `response error: ${err.message}` })
        })
      })
      req.on('error', (err) => {
        done({ ok: false, message: `request error: ${err.message}` })
      })
    }
    startRequest(url, 0)
  })
}

module.exports = {
  extractSrtFromUrl,
  cuesToSrt,
  stripAssStyling,
  formatTimecode,
  DEFAULT_MAX_BYTES,
}
