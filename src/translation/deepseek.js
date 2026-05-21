'use strict'
const { buildProvider } = require('./openai-compatible')
module.exports = buildProvider({
  id: 'deepseek',
  name: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com/v1',
  defaultModel: 'deepseek-chat',
})
