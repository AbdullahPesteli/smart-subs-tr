'use strict'

const { GoogleGenerativeAI } = require('@google/generative-ai')
const { maskKey } = require('./config')

// We use a numbered-line format because it's resilient to model jitter:
// if the model drops or merges a line we still recover via the index.
// The delimiter is unlikely to appear in real subtitles.
const LINE_SEP = '\n###\n'
const LINE_PREFIX = (n) => `[${n}]`

const SYSTEM_INSTRUCTION = (
  sourceLang,
  targetLang
) => `You translate ${sourceLang} subtitle dialogue into natural, fluent ${targetLang}.

CRITICAL RULES:
1. Translate each line independently. NEVER merge or split lines.
2. Keep the EXACT same number of lines, in the same order, with the same [N] index.
3. Preserve formatting tags like <i>, <b>, <font ...>, {\\an8}, {\\pos(...)}, line breaks inside a line.
4. Keep proper nouns (people, places, brands) in their original form. Do NOT translate names.
5. Match register: casual source → casual target, formal source → formal target. Translate slang to natural ${targetLang} equivalents, not literally.
6. Do NOT explain, do NOT add notes, do NOT add numbering beyond the given [N] prefix.
7. Output ONLY the translated lines, each prefixed with its [N] index, separated by the same delimiter shown in the input.

If a line is just music notation (♪), an action (*sighs*), or noise — translate naturally for ${targetLang}.`

const USER_PROMPT_TEMPLATE = (block) =>
  `Translate the following subtitle lines. Return ONLY the translated lines with the same [N] indices and ${LINE_SEP.trim()} separators.\n\n${block}`

function chunkArray(arr, size) {
  const out = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

function buildBatchInput(lines) {
  return lines.map((text, i) => `${LINE_PREFIX(i + 1)} ${text}`).join(LINE_SEP)
}

function parseBatchOutput(text, expectedCount) {
  if (!text) return null
  // Try to split on the delimiter first
  let parts = text.split(LINE_SEP).map(s => s.trim()).filter(Boolean)

  // If that fails (model returned a different format), recover via regex
  if (parts.length !== expectedCount) {
    const recovered = []
    const rx = /\[(\d+)\]\s*([\s\S]*?)(?=\n+\[\d+\]|$)/g
    let m
    while ((m = rx.exec(text)) !== null) {
      const idx = parseInt(m[1], 10)
      const txt = m[2].trim()
      if (idx >= 1 && idx <= expectedCount) recovered[idx - 1] = txt
    }
    if (recovered.filter(Boolean).length === expectedCount) {
      return recovered
    }
    // Last resort: try the original split even if count differs
    if (parts.length === expectedCount) {
      return parts.map(stripIndex)
    }
    return null
  }
  return parts.map(stripIndex)
}

function stripIndex(line) {
  return line.replace(/^\[\d+\]\s*/, '')
}

async function withRetry(fn, { attempts = 3, baseDelayMs = 500, label = 'op' } = {}) {
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn(i)
    } catch (err) {
      lastErr = err
      const isLast = i === attempts - 1
      if (isLast) break
      const delay = baseDelayMs * Math.pow(2, i)
      console.warn(`[GEMINI] ${label} attempt ${i + 1}/${attempts} failed: ${err.message}. Retrying in ${delay}ms`)
      await new Promise(r => setTimeout(r, delay))
    }
  }
  throw lastErr
}

function buildTranslator(cfg) {
  const keys = (cfg.geminiKeys || []).filter(Boolean)
  if (keys.length === 0) throw new Error('buildTranslator: at least one Gemini API key required')

  const model = cfg.geminiModel || 'gemini-3.1-flash-lite'
  const batchSize = Math.max(1, cfg.batchSize || 50)
  const maxParallel = Math.max(1, cfg.maxParallelBatches || 5)
  const sourceLang = cfg.sourceLang || 'en'
  const targetLang = cfg.targetLang || 'tr'
  const sourceLangName = languageName(sourceLang)
  const targetLangName = languageName(targetLang)

  let keyCursor = 0
  function nextKey() {
    const k = keys[keyCursor % keys.length]
    keyCursor = (keyCursor + 1) % keys.length
    return k
  }

  const systemInstruction = SYSTEM_INSTRUCTION(sourceLangName, targetLangName)

  async function translateOneBatch(lines, batchLabel) {
    return withRetry(async (attempt) => {
      const apiKey = nextKey()
      const genAI = new GoogleGenerativeAI(apiKey)
      const m = genAI.getGenerativeModel({
        model,
        systemInstruction,
        generationConfig: {
          temperature: 0.3,
          topP: 0.95,
          maxOutputTokens: 8192,
        },
      })

      const input = buildBatchInput(lines)
      const prompt = USER_PROMPT_TEMPLATE(input)

      const result = await m.generateContent(prompt)
      const text = result.response.text()
      const out = parseBatchOutput(text, lines.length)
      if (!out) {
        throw new Error(`Line count mismatch (expected ${lines.length}) — raw len ${text?.length}`)
      }
      // Refusal pattern check
      for (const t of out) {
        if (/^(i cannot|i can't|i'm sorry|sorry,? i)/i.test(t)) {
          throw new Error('Model refused to translate')
        }
      }
      return out
    }, { attempts: 3, label: batchLabel })
  }

  async function translateBlocks(blocks, onProgress) {
    if (!blocks || blocks.length === 0) return []
    const chunks = chunkArray(blocks, batchSize)
    const results = new Array(chunks.length)
    let nextIdx = 0
    let completed = 0

    async function worker() {
      while (true) {
        const i = nextIdx++
        if (i >= chunks.length) return
        const chunk = chunks[i]
        const lines = chunk.map(b => b.text)
        const label = `batch ${i + 1}/${chunks.length} (${lines.length} lines, key=${maskKey(keys[(keyCursor) % keys.length])})`
        try {
          const translated = await translateOneBatch(lines, label)
          results[i] = chunk.map((b, j) => ({ ...b, text: translated[j] || b.text }))
        } catch (err) {
          console.error(`[GEMINI] ${label} permanently failed: ${err.message}. Falling back to source text.`)
          results[i] = chunk // keep originals
        }
        completed += 1
        if (onProgress) onProgress(completed, chunks.length)
      }
    }

    const workerCount = Math.min(maxParallel, chunks.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return results.flat()
  }

  return { translateBlocks, translateOneBatch, _internal: { chunks: chunkArray } }
}

function languageName(code) {
  const map = {
    en: 'English', tr: 'Turkish', es: 'Spanish', fr: 'French', de: 'German',
    it: 'Italian', pt: 'Portuguese', ru: 'Russian', ja: 'Japanese', ko: 'Korean',
    zh: 'Chinese', ar: 'Arabic', nl: 'Dutch', pl: 'Polish', sv: 'Swedish',
  }
  return map[code] || code
}

module.exports = {
  buildTranslator,
  // Exposed for tests
  _internal: {
    buildBatchInput,
    parseBatchOutput,
    chunkArray,
    stripIndex,
    LINE_SEP,
    LINE_PREFIX,
  },
}
