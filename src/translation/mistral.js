'use strict'
const { buildProvider } = require('./openai-compatible')
module.exports = buildProvider({
  id: 'mistral',
  name: 'Mistral',
  baseUrl: 'https://api.mistral.ai/v1',
  defaultModel: 'mistral-small-latest',
})
