import { createPlugin } from './src/plugin.mjs'

export const TDocsProPlugin = createPlugin
export default TDocsProPlugin

export const _internal = Object.freeze({
  plugin: 'magpie-Document',
  version: '1.1.2',
})

