'use strict'

// Unofficial Google Translate endpoint. No API key required, but quality
// is mediocre and the endpoint isn't supported by Google for production
// use — they may rate-limit or block at any time. Best as a no-cost fallback.
//
// IMPORTANT: gtranslate accepts multi-line input separated by \n and
// returns translations preserving the line breaks. We batch ~20 lines
// per HTTP request (down from 1-line-per-request) to drop the request
// count by 20× and avoid hitting Google's IP-based rate limit on long
// subtitles. With 1190-line Inception: was 1190 requests → now ~60.

const fetch = require('node-fetch')

const BASE = 'https://translate.googleapis.com/translate_a/single'

// Each HTTP call sends up to this many lines. Google's endpoint accepts
// ~5K chars in the query string; 20 subtitle lines ≈ 1-1.5K chars on
// average, well under the limit.
const LINES_PER_REQUEST = 20
// Separator that survives Google's translation engine (it preserves
// line breaks in multi-line input). We use a triple-newline to avoid
// collisions with intra-line breaks the subtitle file may contain.
const LINE_SEP = '\n\n\n'

async function translateBatch(lines, sourceLang, targetLang) {
  // Join with explicit separator; Google preserves line breaks across
  // the translation engine, so we get the same number of segments back.
  const joined = lines.join(LINE_SEP)
  const params = new URLSearchParams({
    client: 'gtx',
    sl: sourceLang,
    tl: targetLang,
    dt: 't',
    q: joined,
  })
  const res = await fetch(`${BASE}?${params.toString()}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 SmartSubsTR/1.0' },
  })
  if (!res.ok) {
    if (res.status === 429 || res.status === 503) {
      throw new Error(`Google Translate rate-limited (HTTP ${res.status}) — bekleyip tekrar dene`)
    }
    throw new Error(`HTTP ${res.status}`)
  }
  const json = await res.json()
  // Response shape: [[[translatedChunk, originalChunk, null, null, ...], ...], ...]
  // Google may split our joined string into multiple chunks (it segments
  // by sentence boundaries). Concatenate, then split by our separator.
  const chunks = json?.[0] || []
  const fullText = chunks.map(c => c[0]).filter(Boolean).join('')
  const split = fullText.split(LINE_SEP)
  if (split.length === lines.length) return split.map(s => s.trim())
  // Fallback: Google sometimes collapses adjacent empty translations.
  // If counts don't match, fall back to per-line retry caller.
  throw new Error(`Line count mismatch (sent ${lines.length}, got ${split.length})`)
}

// Per-line fallback used when batch parse mismatches. Single line in,
// single line out. Slower but reliable.
async function translateOneLine(text, sourceLang, targetLang) {
  const params = new URLSearchParams({
    client: 'gtx', sl: sourceLang, tl: targetLang, dt: 't', q: text,
  })
  const res = await fetch(`${BASE}?${params.toString()}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 SmartSubsTR/1.0' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = await res.json()
  const chunks = json?.[0] || []
  return chunks.map(c => c[0]).filter(Boolean).join('')
}

function build(cfg) {
  const sourceLang = cfg.sourceLang || 'en'
  const targetLang = cfg.targetLang || 'tr'
  const maxParallel = Math.max(1, cfg.maxParallelBatches || 5)

  // Chunk into LINES_PER_REQUEST-sized batches so the dispatcher's
  // failure semantics (per-chunk) map cleanly onto our HTTP requests.
  function makeChunks(blocks) {
    const out = []
    for (let i = 0; i < blocks.length; i += LINES_PER_REQUEST) {
      out.push(blocks.slice(i, i + LINES_PER_REQUEST))
    }
    return out
  }

  async function translateBlocks(blocks, onProgress) {
    if (!blocks || blocks.length === 0) {
      return { blocks: [], failedIndices: [], stats: { batches: 0, successes: 0, failures: 0 } }
    }
    const chunks = makeChunks(blocks)
    const results = new Array(chunks.length)
    const failedIndices = []
    let nextIdx = 0, completed = 0, successes = 0, failures = 0

    async function worker() {
      while (true) {
        const i = nextIdx++
        if (i >= chunks.length) return
        const chunk = chunks[i]
        const lines = chunk.map(b => b.text)
        try {
          let translatedLines
          try {
            translatedLines = await translateBatch(lines, sourceLang, targetLang)
          } catch (batchErr) {
            // Batch failed (rate-limit OR line count mismatch).
            // Fall back to per-line within this chunk so we don't lose
            // 20 lines because one returned weird.
            if (/Line count mismatch/.test(batchErr.message)) {
              translatedLines = await Promise.all(lines.map(async line => {
                try { return await translateOneLine(line, sourceLang, targetLang) }
                catch (_) { return null }
              }))
              if (translatedLines.every(t => !t)) throw batchErr
            } else {
              throw batchErr
            }
          }
          results[i] = chunk.map((b, j) => translatedLines[j]
            ? { ...b, text: translatedLines[j], _ok: true }
            : { ...b, _ok: false, _err: 'per-line fallback failed' }
          )
          // Audit 2026-07-02 (finding B3): a chunk used to count as
          // "success" if ANY single line translated — a 20-line chunk with
          // 19 blank/failed lines and 1 real translation was marked fully
          // successful, so the dispatcher's fallback chain never retried
          // the missing 19 lines and _partialFailure never got set. Result:
          // a mostly-English SRT cached as FINAL (30-day TTL). Now matches
          // translateChunks' own stricter semantics below (any failed line
          // fails the whole chunk) so it flows into the fallback/partial-
          // failure path instead.
          if (results[i].every(b => b._ok)) successes += 1
          else { failedIndices.push(i); failures += 1 }
        } catch (err) {
          results[i] = chunk.map(b => ({ ...b, _ok: false, _err: err.message }))
          failedIndices.push(i)
          failures += 1
        }
        completed += 1
        if (onProgress) onProgress(completed, chunks.length)
      }
    }
    // Lower parallelism than before (12→6) to stay under Google's
    // per-IP rate limit. With 20-line batches the effective throughput
    // is still much higher (~120 lines/sec vs 20 lines/sec before).
    const workerCount = Math.min(maxParallel, 6, chunks.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return {
      blocks: results.flat(),
      failedIndices,
      chunks,
      stats: { batches: chunks.length, successes, failures, provider: 'gtranslate' },
    }
  }

  async function translateChunks(chunks, indices, onProgress) {
    // Fallback path: the primary provider failed on these chunk indices.
    // The chunks here can be ANY size (Gemini's 50-line chunks, our own
    // 20-line chunks, etc.) — use translateBatch with line-count fallback.
    const results = []
    let nextIdx = 0, completed = 0, successes = 0, failures = 0
    async function worker() {
      while (true) {
        const k = nextIdx++
        if (k >= indices.length) return
        const i = indices[k]
        const chunk = chunks[i]
        const lines = chunk.map(b => b.text)
        let translatedLines = null
        try {
          translatedLines = await translateBatch(lines, sourceLang, targetLang)
        } catch (batchErr) {
          // Audit 2026-07-02 (finding F3): this used to fall back to
          // per-line on EVERY batch error, including a 429/503 rate-limit —
          // turning ONE throttled request into up to 20 additional
          // single-line requests (translateBlocks' own fallback, just
          // above/below this in the same file, already learned this
          // lesson and gates on count-mismatch only). Multiplied across
          // the dispatcher's parallel workers, a rate-limit moment could
          // fan out into ~100+ simultaneous requests hitting the SAME
          // already-throttled shared Render IP — the opposite of backing
          // off. Only count-mismatch (a genuine, per-chunk parsing issue)
          // warrants the slower-but-reliable per-line retry; a rate-limit
          // should fail the chunk outright so the dispatcher's own
          // fallback/last-ditch-retry backoff handles it instead.
          if (/Line count mismatch/.test(batchErr.message)) {
            translatedLines = await Promise.all(lines.map(async line => {
              try { return await translateOneLine(line, sourceLang, targetLang) }
              catch (_) { return null }
            }))
          }
        }
        const translatedBlocks = chunk.map((b, j) => translatedLines && translatedLines[j]
          ? { ...b, text: translatedLines[j], _ok: true }
          : { ...b, _ok: false, _err: 'gtranslate fallback failed' }
        )
        const anyFailed = translatedBlocks.some(b => !b._ok)
        if (anyFailed) {
          results.push({ chunkIndex: i, blocks: translatedBlocks, failed: true })
          failures += 1
        } else {
          results.push({ chunkIndex: i, blocks: translatedBlocks })
          successes += 1
        }
        completed += 1
        if (onProgress) onProgress(completed, indices.length)
      }
    }
    const workerCount = Math.min(maxParallel, 6, indices.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return { results, stats: { batches: indices.length, successes, failures, provider: 'gtranslate' } }
  }

  return { translateBlocks, translateChunks, makeChunks }
}

async function testKey() {
  // No key — try a minimal translation
  try {
    const out = await translateOneLine('Hello', 'en', 'tr')
    if (!out) return { ok: false, message: 'Boş yanıt — endpoint rate-limited olabilir' }
    return { ok: true, message: `OK. Test çevirisi: "Hello" → "${out}"` }
  } catch (err) {
    return { ok: false, message: `Hata: ${err.message}` }
  }
}

module.exports = { build, testKey, id: 'gtranslate', name: 'Google Translate (unofficial)', needsKey: false }
