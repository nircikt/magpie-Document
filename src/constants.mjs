export const PROVIDER = 'magpie-Document'
export const PROVIDER_NAME = 'Magpie Document'
export const API_BASE = 'https://api.tdocs.ai/v1'
export const USER_AGENT = 'magpie-Document/1.0.0'

export const LIMITS = Object.freeze({
  readBytes: 4 * 1024 * 1024,
  writeBytes: 8 * 1024 * 1024,
  listEntries: 1000,
  responseChars: 200000,
  browserTextChars: 120000,
  requestTimeoutMs: 60000,
})

export const MODELS = Object.freeze([
  {
    id: 'tdocs-ai',
    name: 'TDocs AI',
    npm: '@ai-sdk/openai-compatible',
    context: 128000,
    input: 0,
    output: 32768,
    reasoning: true,
    image: false,
  },
])

