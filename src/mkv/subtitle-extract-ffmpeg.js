'use strict'

// FAST embedded-subtitle extraction via ffmpeg over a remote MKV (Real-Debrid
// direct URL). ffmpeg reads the MKV SeekHead/Cues index, then HTTP-Range-fetches
// ONLY the chosen subtitle stream's scattered byte ranges — skipping all video
// /audio. A 1.5GB anime MKV's subtitle track is a few hundred KB, so this turns
// a ~120s sequential download (the matroska-subtitles streaming path) into
// ~5-25s. THAT fits inside the /cache long-poll window → the embed subtitle can
// appear IN PLACE while the video plays (no kapat-aç), exactly like catalog.
//
// Returns SRT text on success, or null on ANY problem (binary missing, timeout,
// image-only tracks, empty output) so the caller cleanly falls back to the
// existing matroska-subtitles streaming extractor.

const { spawn } = require('child_process')

// Image-based subtitle codecs we can't turn into text (need OCR). ffmpeg can't
// `-c:s srt` these — skip them and let the text-track selection / fallback win.
const IMAGE_CODECS = /pgs|dvd_?sub|dvb_?sub|xsub|hdmv/i

function ffmpegBin() {
  // Prefer an explicit / system ffmpeg (smaller, faster start); fall back to the
  // bundled static binary so it works on native-Render AND Docker with no
  // system install.
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH
  try { const p = require('ffmpeg-static'); if (p) return p } catch (_) {}
  return 'ffmpeg'
}

function run(bin, args, { timeoutMs, maxOut = 8 * 1024 * 1024 }) {
  return new Promise((resolve) => {
    let out = Buffer.alloc(0)
    let err = ''
    let settled = false
    const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); try { proc.kill('SIGKILL') } catch (_) {}; resolve(r) }
    let proc
    try { proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch (e) { return resolve({ code: -1, out: '', err: e.message }) }
    const timer = setTimeout(() => finish({ code: -2, out: out.toString('utf8'), err: err + ' [timeout]' }), timeoutMs)
    proc.stdout.on('data', d => { out = Buffer.concat([out, d]); if (out.length > maxOut) finish({ code: -3, out: out.toString('utf8'), err: 'runaway-output' }) })
    proc.stderr.on('data', d => { if (err.length < 4000) err += d.toString() })
    proc.on('error', (e) => finish({ code: -1, out: out.toString('utf8'), err: e.message }))
    proc.on('close', (code) => finish({ code, out: out.toString('utf8'), err }))
  })
}

// Parse ffmpeg's stderr stream listing → ordered subtitle streams.
// Lines look like: "Stream #0:2(eng): Subtitle: subrip (srt) (default)"
function parseSubtitleStreams(stderr) {
  const subs = []
  const rx = /Stream #\d+:(\d+)(?:\(([a-z]{2,3})\))?: Subtitle: (\S+)/gi
  let m
  while ((m = rx.exec(stderr)) !== null) {
    subs.push({ ordinal: subs.length, globalIndex: Number(m[1]), lang: (m[2] || '').toLowerCase(), codec: (m[3] || '').toLowerCase() })
  }
  return subs
}

function pickBest(subs, wantLang) {
  const text = subs.filter(s => !IMAGE_CODECS.test(s.codec))
  if (text.length === 0) return null
  const want = (wantLang || '').toLowerCase()
  // Prefer exact lang, then 3-letter form, then und/empty, then first text.
  return text.find(s => s.lang === want)
    || text.find(s => want && s.lang.startsWith(want.slice(0, 2)))
    || text.find(s => !s.lang || s.lang === 'und')
    || text[0]
}

async function extractSubtitleViaFfmpeg(url, opts = {}) {
  const { lang, userAgent, timeoutMs = 40000 } = opts
  if (!url) return null
  const bin = ffmpegBin()
  // -user_agent / -reconnect are HTTP-protocol options; ffmpeg rejects them for
  // a file:// input. Only apply for real http(s) URLs (the RD direct link).
  const httpArgs = []
  if (/^https?:/i.test(url)) {
    // Always send a browser-like UA — aiostreams/RD CDN redirect targets often
    // reject the default ffmpeg/lavf UA (the aiostreams "http 302" dead-end).
    // ffmpeg follows 3xx redirects by default for http(s).
    httpArgs.push('-user_agent', userAgent || 'Mozilla/5.0 (compatible; SubmarineTR/1.0)')
    httpArgs.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5')
  }

  // -probesize / -analyzeduration cap how much ffmpeg reads to ENUMERATE streams.
  // Anime fansub MKVs ship 40+ streams (multi-audio + dozens of font ATTACHMENTS);
  // ffmpeg's default deep per-stream analysis, over a slow Range link, blows past
  // the timeout (proven live: probe "[timeout]" + "codec parameters for stream 42
  // (Attachment)" on a 42-stream Bilibili rip). The subtitle CodecID is declared in
  // the Tracks header (first ~MB), so a few MB enumerates the sub track — we never
  // need to analyze the video/font packets. This lets the probe FINISH instead of
  // timing out, so the real extraction gets a chance to run.
  // -analyzeduration 0: do NOT spend time finding codec parameters for every
  // stream. Proven live: a 100+ stream fansub MKV ("codec parameters for stream
  // 102 (Attachment)") makes ffmpeg burn the whole probe budget analyzing font
  // attachments. The subtitle track's codec + language come from the MKV Tracks
  // HEADER (CodecID/Language), which ffmpeg reads regardless — so we still get a
  // correct stream list, just without the multi-second per-attachment analysis.
  // -probesize 3M: read just enough to pass the early Tracks element (the sub is
  // declared there, before the bulky Attachments/fonts).
  const probeLimits = ['-probesize', '3M', '-analyzeduration', '0']
  // 1) Probe (reads ~header only → fast): list subtitle streams + codecs.
  const probe = await run(bin, ['-hide_banner', ...probeLimits, ...httpArgs, '-i', url], { timeoutMs: Math.min(timeoutMs, 30000) })
  // Did ffmpeg actually READ the container? If it listed ANY stream, the probe
  // succeeded and its verdict on subtitle tracks is AUTHORITATIVE — there is no
  // extractable text sub, so the caller MUST NOT fall back to the streaming
  // extractor (it would download 100s of MB hunting a track that isn't there and
  // time out, starving the box). Only when ffmpeg saw NO streams at all did the
  // probe itself fail (network/URL) → return null so streaming gets a shot.
  const probeReadFile = /Stream #\d+:/.test(probe.err || '')
  const subs = parseSubtitleStreams(probe.err)
  if (subs.length === 0) {
    if (probeReadFile) return { noTextSub: true }  // read the container, zero subtitle streams
    // Probe could NOT read the container at all. Distinguish a missing/broken
    // binary (a full streaming fallback is still worth a shot) from
    // ffmpeg-ran-but-URL-unreadable (slow/Range-hostile host, or probe timeout)
    // so the caller can BOUND the fallback hard instead of streaming 100s of MB.
    const ffmpegMissing = /enoent|spawn|not found|no such file|cannot run|command not found/i.test(probe.err || '')
    return { unreadable: true, ffmpegMissing, probeErr: String(probe.err || '').slice(-300) }
  }
  const chosen = pickBest(subs, lang)
  if (!chosen) return { noTextSub: true }  // has subs but all image-only (PGS/VobSub) — OCR territory, not streamable text

  // 2) Extract ONLY that subtitle stream, converting to SRT (-c:s srt handles
  //    subrip/ass/ssa/webvtt → srt; image codecs already excluded above).
  const ex = await run(bin, [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    ...probeLimits, ...httpArgs, '-i', url,
    '-map', `0:s:${chosen.ordinal}`, '-c:s', 'srt', '-f', 'srt', '-',
  ], { timeoutMs })

  const text = ex.out || ''
  if (ex.code === 0 && /\d\d:\d\d:\d\d[,.]\d{3}\s*-->/.test(text)) {
    return { srtText: text, lang: chosen.lang || lang || null, codec: chosen.codec, ordinal: chosen.ordinal }
  }
  // Probe saw a text track, but the extract step yielded no valid SRT (e.g. the
  // subtitle blocks sit past ffmpeg's reach with no seek index). ffmpeg RAN, so
  // the caller should BOUND the streaming fallback, not grant it the full cap.
  return { unreadable: true, ffmpegMissing: false, probeErr: String(ex.err || '').slice(-300) }
}

module.exports = { extractSubtitleViaFfmpeg, ffmpegBin, parseSubtitleStreams, pickBest }
