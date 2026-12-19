export const PROVIDER = 'magpie-document'
export const PROVIDER_NAME = '腾讯文档Document'
export const API_BASE = 'https://docs.qq.com'
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'

export const LIMITS = Object.freeze({
  readBytes: 2 * 1024 * 1024,
  writeBytes: 8 * 1024 * 1024,
  listEntries: 1000,
  shellOutputBytes: 1024 * 1024,
  shellTimeoutMs: 60_000,
  imageBytes: 10 * 1024 * 1024,
  imageCacheEntries: 256,
  imageCacheTtlMs: 12 * 60 * 60 * 1000,
  responseChars: 200000,
  browserTextChars: 120000,
  requestTimeoutMs: 60000,
})

const TEXT = Object.freeze({ text: true, image: false, audio: false, video: false, pdf: false })
const IMAGE_INPUT = Object.freeze({ text: true, image: true, audio: false, video: false, pdf: false })

export const MODELS = Object.freeze({
  'hy4-flash-free': {
    id: 'hy4-flash-free',
    name: 'Hy4 flash Free',
    limit: { context: 1000000, output: 40000 },
    toolcall: false,
    api: { id: 'auto', url: API_BASE, npm: '@ai-sdk/openai-compatible' },
    capabilities: { reasoning: true, input: IMAGE_INPUT, output: TEXT, toolcall: false, attachment: false },
  },
  'deepseek-v4.1-flash': {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    limit: { context: 1000000, output: 40000 },
    toolcall: false,
    api: { id: 'deepseek-v4.1-flash', url: API_BASE, npm: '@ai-sdk/openai-compatible' },
    capabilities: { reasoning: true, input: IMAGE_INPUT, output: TEXT, toolcall: false, attachment: false },
  },
  'deepseek-v4-pro': {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    limit: { context: 1000000, output: 40000 },
    toolcall: false,
    api: { id: 'deepseek-v4-pro', url: API_BASE, npm: '@ai-sdk/openai-compatible' },
    capabilities: { reasoning: false, input: IMAGE_INPUT, output: TEXT, toolcall: false, attachment: false },
  },
})
