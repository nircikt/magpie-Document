export const PROVIDER = 'magpie-Document'
export const PROVIDER_NAME = '腾讯文档Document'
export const API_BASE = 'https://docs.qq.com'
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'

export const LIMITS = Object.freeze({
  readBytes: 4 * 1024 * 1024,
  writeBytes: 8 * 1024 * 1024,
  listEntries: 1000,
  responseChars: 200000,
  browserTextChars: 120000,
  requestTimeoutMs: 60000,
})

export const MODELS = Object.freeze({
  'hy4-flash-free': {
    id: 'hy4-flash-free',
    name: 'Hunyuan 4 Flash',
    limit: { context: 1000000, output: 40000 },
    capabilities: { reasoning: true, input: { text: true, image: true }, output: { text: true }, toolcall: true },
  },
  'deepseek-v4.1-flash': {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    limit: { context: 1000000, output: 40000 },
    capabilities: { reasoning: true, input: { text: true, image: true }, output: { text: true }, toolcall: true },
  },
  'deepseek-v4-pro': {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    limit: { context: 300000, output: 40000 },
    capabilities: { reasoning: false, input: { text: true, image: false }, output: { text: true }, toolcall: false },
  },
})

