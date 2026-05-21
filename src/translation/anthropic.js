'use strict'

// Anthropic Messages API. Distinct from OpenAI: separate system field,
// no chat/completions endpoint. Auth via x-api-key header instead of Bearer.

const fetch = require('node-fetch')
const { buildBatchedTranslator } = require('./common')

const BASE = 'https://api.anthropic.com/v1'
const API_VERSION = '2023-06-01'

function build(cfg) {
  const apiKey = (cfg.apiKey || '').trim()
  if (!apiKey) throw new Error('anthropic: API key required')
  const model = cfg.model || 'claude-haiku-4-5'

  return buildBatchedTranslator({
    providerName: 'anthropic',
    cfg,
    callModel: async ({ system, prompt }) => {
      const res = await fetch(`${BASE}/messages`, {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': API_VERSION,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(60_000),  // Burak #3 — hard timeout
        body: JSON.stringify({
          model,
          // Prompt caching (Burak #1): system instruction is identical across
          // every batch of an episode, so flagging it ephemeral lets Anthropic
          // serve cache hits at ~10% the input-token cost for 5 min.
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.3,
          max_tokens: 8192,
        }),
      })
      if (!res.ok) {
        const text = await res.text()
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
      }
      const json = await res.json()
      const content = json?.content?.[0]?.text
      if (!content) throw new Error('Empty response from Anthropic')
      return content
    },
  })
}

async function testKey({ apiKey }) {
  if (!apiKey) return { ok: false, message: 'API key gerekli' }
  // Anthropic doesn't expose a /models GET; ping /messages with minimal request
  const res = await fetch(`${BASE}/messages`, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': API_VERSION,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5',
      max_tokens: 4,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  if (res.status === 401 || res.status === 403) {
    return { ok: false, message: `Auth reddedildi (HTTP ${res.status})` }
  }
  if (!res.ok) {
    const text = await res.text()
    return { ok: false, message: `HTTP ${res.status}: ${text.slice(0, 120)}` }
  }
  return { ok: true, message: 'OK. Anahtar geçerli.' }
}

module.exports = { build, testKey, id: 'anthropic', name: 'Anthropic (Claude)' }
