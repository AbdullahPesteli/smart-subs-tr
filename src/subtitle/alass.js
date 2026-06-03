'use strict'

// alass SRT-to-SRT auto-sync (Task #35).
//
// alass (https://github.com/kaegi/alass) aligns one subtitle file's timing to a
// REFERENCE subtitle file — no video, no audio, no ffmpeg (confirmed from
// source: a reference with an .srt/.ass/.ssa/.sub/.idx/.vob extension takes the
// SubtitleFileHandler path and never invokes ffmpeg). We use it to align a
// catalog/AI-translated sub (timed to some random release) against the embed
// sub extracted from the user's OWN Real-Debrid file (which is frame-accurate)
// — killing the "sync tam değil" cross-release drift.
//
// SAFETY CONTRACT: alignWithAlass NEVER throws and NEVER returns empty. On any
// problem (binary missing, wrong platform, timeout, non-zero exit, garbage
// output, too-short or wildly-mismatched inputs) it returns the ORIGINAL,
// unaligned sub. Worst case alass is a no-op; it can never break delivery.
//
// The bundled binary is Linux x86_64 (Render's platform). On a dev machine
// (macOS/arm) execFile fails with an exec-format error → caught → no-op. Set
// ALASS_BIN env to point at a local build if you want to test alignment off-Render.

const { execFile } = require('child_process')
const path = require('path')
const fs = require('fs')
const os = require('os')
const crypto = require('crypto')

const ALASS_BIN = process.env.ALASS_BIN || path.join(__dirname, '..', '..', 'bin', 'alass-linux64')

function countCues(srt) {
  return (String(srt || '').match(/-->/g) || []).length
}

// Align `inputSrt` to `refSrt` (the perfect-sync reference). Returns the aligned
// SRT, or `inputSrt` unchanged on any failure. opts.splitPenalty default 10
// (slightly above alass's default 7 — conservative: prefer missing a real split
// over introducing a false one in clean SRTs). opts.timeoutMs default 15000.
async function alignWithAlass(inputSrt, refSrt, opts = {}) {
  if (typeof inputSrt !== 'string' || !inputSrt.trim()) return inputSrt
  if (typeof refSrt !== 'string' || !refSrt.trim()) return inputSrt

  // Guards: both sides must be substantial and comparable in length, else
  // alignment is meaningless or actively harmful.
  const inCues = countCues(inputSrt)
  const refCues = countCues(refSrt)
  if (inCues < 20 || refCues < 20) return inputSrt
  const ratio = refCues / inCues
  if (ratio < 0.3 || ratio > 3.5) return inputSrt

  const tmp = os.tmpdir()
  const id = crypto.randomBytes(8).toString('hex')
  const refPath = path.join(tmp, `alass_ref_${id}.srt`)
  const inPath = path.join(tmp, `alass_in_${id}.srt`)
  const outPath = path.join(tmp, `alass_out_${id}.srt`)

  try {
    await fs.promises.writeFile(refPath, refSrt, 'utf8')
    await fs.promises.writeFile(inPath, inputSrt, 'utf8')

    await new Promise((resolve, reject) => {
      const args = [refPath, inPath, outPath, '--split-penalty', String(opts.splitPenalty ?? 10)]
      execFile(ALASS_BIN, args, { timeout: opts.timeoutMs ?? 15_000, maxBuffer: 8 * 1024 * 1024 },
        (err, _stdout, stderr) => {
          if (err) return reject(new Error(`${err.message} | ${String(stderr).slice(0, 160)}`))
          resolve()
        })
    })

    const aligned = await fs.promises.readFile(outPath, 'utf8')
    // Sanity: aligned output must still have ~the same cue count as the input.
    if (!aligned || !aligned.trim()) return inputSrt
    const outCues = countCues(aligned)
    if (outCues < inCues * 0.8) return inputSrt   // alass dropped cues → distrust
    return aligned
  } catch (err) {
    console.warn(`[ALASS] alignment skipped (${err.message.slice(0, 120)}) — serving unaligned`)
    return inputSrt
  } finally {
    for (const p of [refPath, inPath, outPath]) fs.promises.unlink(p).catch(() => {})
  }
}

// Is the bundled binary present + executable? (Doesn't prove it RUNS on this
// platform — selfTest does that.)
function binaryAvailable() {
  try { fs.accessSync(ALASS_BIN, fs.constants.X_OK); return true } catch (_) { return false }
}

// Build a synthetic SRT of N cues, each `gap` ms apart, optionally shifted by
// `offsetMs`. Used only by selfTest.
function _makeSrt(n, { offsetMs = 0, gap = 3000, dur = 1500 } = {}) {
  const pad = (x, w = 2) => String(x).padStart(w, '0')
  const toTs = (ms) => {
    ms = Math.max(0, ms)
    const h = Math.floor(ms / 3600000); ms -= h * 3600000
    const m = Math.floor(ms / 60000); ms -= m * 60000
    const s = Math.floor(ms / 1000); ms -= s * 1000
    return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`
  }
  const out = []
  for (let i = 0; i < n; i++) {
    const start = offsetMs + 2000 + i * gap
    out.push(String(i + 1))
    out.push(`${toTs(start)} --> ${toTs(start + dur)}`)
    out.push(`Line ${i + 1}`)
    out.push('')
  }
  return out.join('\n')
}

// Prove alass actually RUNS and aligns on THIS platform. Builds a reference SRT
// and an identical-but-+5s-shifted copy, aligns the shifted copy back, and
// checks the first cue returned to ~the reference time. Returns a small report
// object (used by a /api/diag/alass route so we can confirm prod behavior).
async function selfTest() {
  const N = 30, SHIFT = 5000
  const ref = _makeSrt(N)
  const shifted = _makeSrt(N, { offsetMs: SHIFT })
  const t0 = Date.now()
  const aligned = await alignWithAlass(shifted, ref, { timeoutMs: 20_000 })
  const ms = Date.now() - t0
  const changed = aligned !== shifted
  // Read the first cue start from the aligned output.
  const m = aligned.match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->/)
  const firstStartMs = m ? (+m[1] * 3600000 + +m[2] * 60000 + +m[3] * 1000 + +m[4]) : null
  // Reference first cue starts at 2000ms; shifted at 7000ms. A working
  // alignment pulls it back toward ~2000ms.
  const residual = firstStartMs == null ? null : Math.abs(firstStartMs - 2000)
  const aligned_ok = residual != null && residual < 800   // within alass's 95%-good band
  return {
    binaryAvailable: binaryAvailable(),
    binaryPath: ALASS_BIN,
    ran: changed,
    durationMs: ms,
    shiftAppliedMs: SHIFT,
    firstCueStartMs: firstStartMs,
    residualMs: residual,
    aligned_ok,
    verdict: aligned_ok ? 'WORKS — alass corrected the offset' :
      changed ? 'RAN but did not converge (check split-penalty / input)' :
        'NO-OP (binary missing or wrong platform → safe fallback)',
  }
}

module.exports = { alignWithAlass, binaryAvailable, selfTest }
