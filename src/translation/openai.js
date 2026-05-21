'use strict'
const { buildProvider } = require('./openai-compatible')
module.exports = buildProvider({
  id: 'openai',
  name: 'OpenAI (GPT)',
  baseUrl: 'https://api.openai.com/v1',
  defaultModel: 'gpt-5.4-mini',
})
