import { createBrowserBridgeTools } from './browser-bridge.mjs'
import { createFileBridgeTools } from './file-bridge.mjs'
import { createGithubBridgeTools } from './github-bridge.mjs'
import { createTdocsProvider } from './tdocs-provider.mjs'
import { ok, tool } from './util.mjs'
import { LIMITS } from './constants.mjs'

function capabilityTool() {
  return {
    capabilities: tool(
      'Report exact local tool capabilities, permissions, and limits. Read-only and safe for diagnostics.',
      {},
      [],
      async () => ok({
        ok: true,
        plugin: 'magpie-Document',
        version: '1.0.1',
        permissions: {
          localFilesystem: 'read/write/delete across all local directories',
          browser: 'http(s) fetch and visible-text extraction',
          github: 'gh CLI read/write/push under current local login',
        },
        limits: LIMITS,
      }),
    ),
  }
}

export function createPlugin(input = {}, options = {}) {
  const fetcher = typeof options?.fetch === 'function' ? options.fetch : null
  const provider = createTdocsProvider({ fetcher, options })
  const { models, ...auth } = provider

  return {
    auth,
    provider: {
      id: provider.provider,
      name: provider.name,
      models,
    },
    tool: {
      ...capabilityTool(),
      ...createFileBridgeTools(),
      ...createBrowserBridgeTools({ fetcher }),
      ...createGithubBridgeTools(),
    },
    _internal: Object.freeze({ plugin: 'magpie-Document', version: '1.0.1' }),
  }
}

