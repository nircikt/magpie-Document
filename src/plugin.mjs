import { createTdocsProvider } from './tdocs-provider.mjs'
import { API_BASE, MODELS, PROVIDER, PROVIDER_NAME } from './constants.mjs'

export function createPlugin(input = {}, options = {}) {
  const fetcher = typeof options?.fetch === 'function' ? options.fetch : globalThis.fetch
  const provider = createTdocsProvider({ fetcher, options })
  const { models, ...auth } = provider

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] ??= { name: PROVIDER_NAME, npm: '@ai-sdk/openai-compatible', api: API_BASE, models: Object.fromEntries(Object.entries(MODELS).map(([name, model]) => {
        const { toolcall, api, ...entry } = model
        return [name, { ...entry, tool_call: false }]
      })) }
    },
    auth,
    provider: {
      id: PROVIDER,
      name: PROVIDER_NAME,
      models,
    },
    _internal: Object.freeze({ plugin: 'magpie-Document', version: '1.2.0' }),
  }
}

