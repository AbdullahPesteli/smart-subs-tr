'use strict'

// Shared implementation for OpenAI-compatible /chat/completions APIs.
// Used by: OpenAI, xAI (Grok), DeepSeek, Mistral, OpenRouter.
// All five accept the same request shape, differing only in base URL,
// default model, and (for OpenRouter) an optional model namespace prefix.

const fetch = require('node-fetch')
const { buildBatchedTranslator } = require('./common')

function buildProvider({
  id,
  name,
  baseUrl,           // e.g. 'https://api.openai.com/v1'
  defaultModel,
  extraHeaders = {}, // e.g. { 'HTTP-Referer': 'https://...' } for OpenRouter
}) {
  function build(cfg) {
    const apiKey = (cfg.apiKey || '').trim()
    if (!apiKey) throw new Error(`${id}: API key required`)
    const model = cfg.model || defaultModel

    return buildBatchedTranslator({
      providerName: id,
      cfg,
      callModel: async ({ system, prompt }) => {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            ...extraHeaders,
          },
          signal: AbortSignal.timeout(60_000),  // Burak #3 — hard 60s timeout
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: prompt },
            ],
            temperature: 0.3,
            top_p: 0.95,
            max_tokens: 8192,
          }),
        })
        if (!res.ok) {
          const text = await res.text()
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
        }
        const json = await res.json()
        const content = json?.choices?.[0]?.message?.content
        if (!content) throw new Error(`Empty response from ${name}`)
        return content
      },
    })
  }

  async function testKey({ apiKey }) {
    if (!apiKey) return { ok: false, message: 'API key gerekli' }
    // Lightweight test: hit /models endpoint
    try {
      const res = await fetch(`${baseUrl}/models`, {
        headers: { 'Authorization': `Bearer ${apiKey}`, ...extraHeaders },
      })
      if (!res.ok) {
        const body = await res.text()
        return { ok: false, message: `HTTP ${res.status}: ${body.slice(0, 120)}` }
      }
      const json = await res.json().catch(() => null)
      const count = Array.isArray(json?.data) ? json.data.length : (Array.isArray(json) ? json.length : 0)
      return { ok: true, message: `OK. ${count > 0 ? count + ' model erişilebilir.' : 'Anahtar geçerli.'}`, meta: { models: count } }
    } catch (err) {
      return { ok: false, message: `Hata: ${err.message}` }
    }
  }

  return { build, testKey, id, name }
}

module.exports = { buildProvider }
