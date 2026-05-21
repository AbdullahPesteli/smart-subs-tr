'use strict'

// Cloudflare Workers AI. Distinct from OpenAI-compatible: URL embeds the
// account_id and model. Free tier limits apply. The config requires BOTH
// an API token AND the account_id; we accept them as `apiKey` (token) and
// `accountId` (set separately in cfg).

const fetch = require('node-fetch')
const { buildBatchedTranslator } = require('./common')

function build(cfg) {
  const apiKey = (cfg.apiKey || '').trim()
  const accountId = (cfg.accountId || '').trim()
  if (!apiKey) throw new Error('cloudflare: API token required')
  if (!accountId) throw new Error('cloudflare: account ID required')
  const model = cfg.model || '@cf/meta/llama-3.1-70b-instruct'

  return buildBatchedTranslator({
    providerName: 'cloudflare',
    cfg,
    callModel: async ({ system, prompt }) => {
      const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
          ],
          temperature: 0.3,
          max_tokens: 8192,
        }),
      })
      if (!res.ok) {
        const text = await res.text()
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
      }
      const json = await res.json()
      const content = json?.result?.response
      if (!content) throw new Error('Empty response from Cloudflare')
      return content
    },
  })
}

async function testKey({ apiKey, accountId }) {
  if (!apiKey) return { ok: false, message: 'API token gerekli' }
  if (!accountId) return { ok: false, message: 'Account ID gerekli (Cloudflare dashboard → URL\'den al)' }
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/tokens/verify`, {
    headers: { 'Authorization': `Bearer ${apiKey}` },
  })
  if (res.status === 401 || res.status === 403) {
    return { ok: false, message: `Auth reddedildi (HTTP ${res.status})` }
  }
  if (!res.ok) {
    const text = await res.text()
    return { ok: false, message: `HTTP ${res.status}: ${text.slice(0, 120)}` }
  }
  return { ok: true, message: 'OK. Cloudflare token + account doğrulandı.' }
}

module.exports = { build, testKey, id: 'cloudflare', name: 'Cloudflare Workers AI' }
