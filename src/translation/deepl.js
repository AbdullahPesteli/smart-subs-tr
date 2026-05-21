'use strict'

// DeepL Translate API. Distinct from LLM providers: input/output is just
// text — we don't use the [N] numbered protocol. Instead we send each batch
// as an array of strings (DeepL accepts multiple `text` params and returns
// translations in order). Auto-routes between free and paid endpoints based
// on the key suffix ":fx" is the free-tier marker.

const fetch = require('node-fetch')

function endpointForKey(apiKey) {
  return apiKey.endsWith(':fx')
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate'
}

// DeepL supports a fixed set of target-lang codes. Map our two-letter codes.
const LANG_MAP = {
  en: 'EN-US', tr: 'TR', es: 'ES', fr: 'FR', de: 'DE', it: 'IT', pt: 'PT-PT',
  ru: 'RU', ja: 'JA', ko: 'KO', zh: 'ZH', nl: 'NL', pl: 'PL', sv: 'SV',
  ar: 'AR', // newer
}
function toDeepLLang(code) {
  return LANG_MAP[code] || code.toUpperCase()
}

function build(cfg) {
  const apiKey = (cfg.apiKey || '').trim()
  if (!apiKey) throw new Error('deepl: API key required')
  const url = endpointForKey(apiKey)
  const targetLang = toDeepLLang(cfg.targetLang || 'tr')
  // Elif's finding #5: empty/auto sourceLang lets DeepL detect per-line.
  const sourceLang = (cfg.sourceLang && cfg.sourceLang !== 'auto') ? toDeepLLang(cfg.sourceLang) : null
  const batchSize = Math.max(1, cfg.batchSize || 50)
  const maxParallel = Math.max(1, cfg.maxParallelBatches || 5)
  const effectiveBatchSize = Math.min(batchSize, 50)

  // Elif's pro-features: formality, glossary, tag_handling, context
  const formality = cfg.formality || 'default'  // default | more | less | prefer_more | prefer_less
  const glossaryId = (cfg.glossaryId || '').trim() || null
  const tagHandling = cfg.tagHandling || 'html'  // html | xml | off
  const useContext = cfg.useContext !== false   // default ON for subtitle quality

  async function translateBatch(lines, contextBefore = '', contextAfter = '') {
    const params = new URLSearchParams()
    params.set('target_lang', targetLang)
    if (sourceLang) params.set('source_lang', sourceLang)
    params.set('preserve_formatting', '1')
    if (tagHandling !== 'off') params.set('tag_handling', tagHandling)
    if (formality !== 'default') params.set('formality', formality)
    if (glossaryId) params.set('glossary_id', glossaryId)
    if (useContext && contextBefore) params.set('context', contextBefore + (contextAfter ? '\n' + contextAfter : ''))
    for (const line of lines) params.append('text', line)
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `DeepL-Auth-Key ${apiKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      signal: AbortSignal.timeout(45_000),
      body: params,
    })
    if (!res.ok) {
      const text = await res.text()
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    }
    const json = await res.json()
    const translations = (json.translations || []).map(t => t.text || '')
    if (translations.length !== lines.length) {
      throw new Error(`DeepL returned ${translations.length} translations for ${lines.length} lines`)
    }
    return translations
  }

  function makeChunks(blocks) {
    const out = []
    for (let i = 0; i < blocks.length; i += effectiveBatchSize) out.push(blocks.slice(i, i + effectiveBatchSize))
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
        const lines = chunks[i].map(b => b.text)
        try {
          const translated = await translateBatch(lines)
          results[i] = chunks[i].map((b, j) => ({ ...b, text: translated[j] || b.text, _ok: true }))
          successes += 1
        } catch (err) {
          console.error(`[TX] deepl batch ${i + 1} failed: ${err.message}`)
          results[i] = chunks[i].map(b => ({ ...b, _ok: false, _err: err.message }))
          failedIndices.push(i)
          failures += 1
        }
        completed += 1
        if (onProgress) onProgress(completed, chunks.length)
      }
    }
    const workerCount = Math.min(maxParallel, chunks.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return {
      blocks: results.flat(),
      failedIndices,
      chunks,
      stats: { batches: chunks.length, successes, failures, provider: 'deepl' },
    }
  }

  async function translateChunks(chunks, indices, onProgress) {
    const results = []
    let nextIdx = 0, completed = 0, successes = 0, failures = 0
    async function worker() {
      while (true) {
        const k = nextIdx++
        if (k >= indices.length) return
        const i = indices[k]
        const chunk = chunks[i]
        const lines = chunk.map(b => b.text)
        try {
          const translated = await translateBatch(lines)
          results.push({ chunkIndex: i, blocks: chunk.map((b, j) => ({ ...b, text: translated[j] || b.text, _ok: true })) })
          successes += 1
        } catch (err) {
          results.push({ chunkIndex: i, blocks: chunk.map(b => ({ ...b, _ok: false, _err: err.message })), failed: true })
          failures += 1
        }
        completed += 1
        if (onProgress) onProgress(completed, indices.length)
      }
    }
    const workerCount = Math.min(maxParallel, indices.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return { results, stats: { batches: indices.length, successes, failures, provider: 'deepl' } }
  }

  return { translateBlocks, translateChunks, makeChunks }
}

async function testKey({ apiKey }) {
  if (!apiKey) return { ok: false, message: 'API key gerekli' }
  const url = (apiKey.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com') + '/v2/usage'
  const res = await fetch(url, {
    headers: { 'Authorization': `DeepL-Auth-Key ${apiKey}` },
  })
  if (res.status === 401 || res.status === 403) {
    return { ok: false, message: `Auth reddedildi (HTTP ${res.status})` }
  }
  if (!res.ok) {
    const text = await res.text()
    return { ok: false, message: `HTTP ${res.status}: ${text.slice(0, 120)}` }
  }
  const json = await res.json()
  return {
    ok: true,
    message: `OK. ${json.character_count}/${json.character_limit} karakter kullanıldı.`,
    meta: json,
  }
}

module.exports = { build, testKey, id: 'deepl', name: 'DeepL' }
