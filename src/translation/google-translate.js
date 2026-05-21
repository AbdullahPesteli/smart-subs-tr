'use strict'

// Unofficial Google Translate endpoint. No API key required, but quality
// is mediocre and the endpoint isn't supported by Google for production
// use — they may rate-limit or block at any time. Best as a no-cost fallback.

const fetch = require('node-fetch')

const BASE = 'https://translate.googleapis.com/translate_a/single'

async function translateText(text, sourceLang, targetLang) {
  const params = new URLSearchParams({
    client: 'gtx',
    sl: sourceLang,
    tl: targetLang,
    dt: 't',
    q: text,
  })
  const res = await fetch(`${BASE}?${params.toString()}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 SmartSubsTR/1.0' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = await res.json()
  // Response shape: [[[translatedChunk, originalChunk, null, null, ...], ...], ...]
  const chunks = json?.[0] || []
  return chunks.map(c => c[0]).filter(Boolean).join('')
}

function build(cfg) {
  const sourceLang = cfg.sourceLang || 'en'
  const targetLang = cfg.targetLang || 'tr'
  const maxParallel = Math.max(1, cfg.maxParallelBatches || 5)

  // For gtranslate each "chunk" is a single line — easier mental model
  // and lets the dispatcher retry per-line on failures.
  function makeChunks(blocks) { return blocks.map(b => [b]) }

  async function translateBlocks(blocks, onProgress) {
    if (!blocks || blocks.length === 0) {
      return { blocks: [], failedIndices: [], stats: { batches: 0, successes: 0, failures: 0 } }
    }
    const results = new Array(blocks.length)
    const failedIndices = []
    let nextIdx = 0, completed = 0, successes = 0, failures = 0
    async function worker() {
      while (true) {
        const i = nextIdx++
        if (i >= blocks.length) return
        try {
          const translated = await translateText(blocks[i].text, sourceLang, targetLang)
          if (!translated) throw new Error('empty response')
          results[i] = { ...blocks[i], text: translated, _ok: true }
          successes += 1
        } catch (err) {
          results[i] = { ...blocks[i], _ok: false, _err: err.message }
          failedIndices.push(i)
          failures += 1
        }
        completed += 1
        if (onProgress && completed % 25 === 0) onProgress(completed, blocks.length)
      }
    }
    const workerCount = Math.min(maxParallel * 2, 12, blocks.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    if (onProgress) onProgress(blocks.length, blocks.length)
    return {
      blocks: results,
      failedIndices,
      chunks: results.map(b => [b]),
      stats: { batches: blocks.length, successes, failures, provider: 'gtranslate' },
    }
  }

  async function translateChunks(chunks, indices, onProgress) {
    // CRITICAL FIX (Cenk-rerun #5): when gtranslate runs as a fallback,
    // the `chunks` array comes from the PRIMARY provider (e.g., Gemini
    // with 50-line chunks). The previous implementation assumed each
    // chunk had a single block (gtranslate's own makeChunks output) and
    // only translated `chunks[i][0]`, silently dropping the other 49
    // lines per chunk. Now we translate EVERY block in the chunk.
    const results = []
    let nextIdx = 0, completed = 0, successes = 0, failures = 0
    async function worker() {
      while (true) {
        const k = nextIdx++
        if (k >= indices.length) return
        const i = indices[k]
        const chunk = chunks[i]
        // Translate every line in the chunk in parallel (each is a single
        // gtranslate call). If ANY line fails, the whole chunk is marked
        // failed so an even-lower-priority provider can retry it.
        let anyFailed = false
        const translatedBlocks = await Promise.all(chunk.map(async block => {
          try {
            const translated = await translateText(block.text, sourceLang, targetLang)
            if (!translated) throw new Error('empty')
            return { ...block, text: translated, _ok: true }
          } catch (err) {
            anyFailed = true
            return { ...block, _ok: false, _err: err.message }
          }
        }))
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
    const workerCount = Math.min(maxParallel * 2, 12, indices.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return { results, stats: { batches: indices.length, successes, failures, provider: 'gtranslate' } }
  }

  return { translateBlocks, translateChunks, makeChunks }
}

async function testKey() {
  // No key — try a minimal translation
  try {
    const out = await translateText('Hello', 'en', 'tr')
    if (!out) return { ok: false, message: 'Boş yanıt — endpoint rate-limited olabilir' }
    return { ok: true, message: `OK. Test çevirisi: "Hello" → "${out}"` }
  } catch (err) {
    return { ok: false, message: `Hata: ${err.message}` }
  }
}

module.exports = { build, testKey, id: 'gtranslate', name: 'Google Translate (unofficial)', needsKey: false }
