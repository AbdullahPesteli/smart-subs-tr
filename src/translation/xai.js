'use strict'
const { buildProvider } = require('./openai-compatible')
module.exports = buildProvider({
  id: 'xai',
  name: 'xAI (Grok)',
  baseUrl: 'https://api.x.ai/v1',
  defaultModel: 'grok-4',
})
