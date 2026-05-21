'use strict'
const { buildProvider } = require('./openai-compatible')
module.exports = buildProvider({
  id: 'openrouter',
  name: 'OpenRouter',
  baseUrl: 'https://openrouter.ai/api/v1',
  defaultModel: 'openai/gpt-4o-mini',
  // OpenRouter likes a referer + title for analytics; harmless if unset.
  extraHeaders: {
    'HTTP-Referer': 'https://github.com/smartsubs-tr',
    'X-Title': 'SmartSubs TR',
  },
})
