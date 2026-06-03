'use strict'

// Google Gemini provider. Supports key rotation: when multiple keys are
// configured, requests round-robin across them to spread free-tier quotas.

const { GoogleGenerativeAI } = require('@google/generative-ai')
const { maskKey } = require('../config')
const { buildBatchedTranslator, languageName, buildSystemInstruction } = require('./common')

function build(cfg) {
  const keys = (cfg.apiKeys || cfg.geminiKeys || []).filter(Boolean)
  if (keys.length === 0) throw new Error('gemini: at least one API key required')
  const model = cfg.model || cfg.geminiModel || 'gemini-3.1-flash-lite'

  // Centralized so Gemini gets the SAME enriched system prompt (Turkish
  // register + anime honorifics/name-order + RTL) as every other provider.
  // Previously Gemini baked only the bare SYSTEM_INSTRUCTION here and ignored
  // buildBatchedTranslator's enriched `system`, so the anime hint never reached
  // the primary model.
  const systemInstruction = buildSystemInstruction(cfg)

  // Memoize SDK instances per key + 429 blacklist (Burak #2 + Murat #3).
  // We re-use the same `GoogleGenerativeAI(apiKey)` and `getGenerativeModel`
  // pair for the dispatcher lifetime, so we don't burn TLS handshakes per
  // batch. A key that throws 429 gets parked for 60s before being rotated
  // back in.
  const modelInstances = new Map()    // apiKey → model object
  const blacklist = new Map()         // apiKey → timestamp when usable again
  function getModel(apiKey) {
    if (!modelInstances.has(apiKey)) {
      const genAI = new GoogleGenerativeAI(apiKey)
      const m = genAI.getGenerativeModel({
        model,
        systemInstruction,
        generationConfig: { temperature: 0.3, topP: 0.95, maxOutputTokens: 8192 },
      })
      modelInstances.set(apiKey, m)
    }
    return modelInstances.get(apiKey)
  }

  let cursor = 0
  function nextKey() {
    const now = Date.now()
    for (let i = 0; i < keys.length; i++) {
      const k = keys[(cursor + i) % keys.length]
      const banUntil = blacklist.get(k) || 0
      if (banUntil > now) continue
      cursor = (cursor + i + 1) % keys.length
      return k
    }
    // All keys blacklisted — return the next anyway; provider will fail
    // and the dispatcher's per-batch fallback will route to next provider.
    const k = keys[cursor % keys.length]
    cursor = (cursor + 1) % keys.length
    return k
  }

  return buildBatchedTranslator({
    providerName: 'gemini',
    cfg,
    callModel: async ({ prompt }) => {
      const apiKey = nextKey()
      const m = getModel(apiKey)
      try {
        const result = await m.generateContent(prompt)
        return result.response.text()
      } catch (err) {
        if (/429|RESOURCE_EXHAUSTED|quota/i.test(err.message)) {
          blacklist.set(apiKey, Date.now() + 60_000)
          // Don't log even partial key bytes. Every Gemini key starts with
          // "AIzaSy" (invariant) so the first 8 chars leak the keyspace
          // family without redacting meaningfully. Use the position index
          // in the user's key pool instead — stable identifier with zero
          // attacker value.
          const idx = keys.indexOf(apiKey)
          console.warn(`[GEMINI] key #${idx + 1}/${keys.length} hit 429 → blacklisted for 60s`)
        }
        throw err
      }
    },
  })
}

async function testKey({ apiKey }) {
  if (!apiKey) return { ok: false, message: 'API key gerekli' }
  if (!/^AIza[A-Za-z0-9_-]{20,}$/.test(apiKey)) {
    return { ok: false, message: 'Key format Gemini key gibi durmuyor (AIza ile başlamalı)' }
  }
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`)
  if (!res.ok) {
    const body = await res.text()
    return { ok: false, message: `HTTP ${res.status}: ${body.slice(0, 120)}` }
  }
  const json = await res.json()
  return { ok: true, message: `OK. ${(json.models || []).length} model erişilebilir.`, meta: { models: json.models?.length } }
}

module.exports = { build, testKey, id: 'gemini', name: 'Google Gemini' }
