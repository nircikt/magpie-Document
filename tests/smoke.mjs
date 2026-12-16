import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TDocsProPlugin } from '../index.mjs'

const plugin = await TDocsProPlugin({}, { fetch: async (url) => new Response(JSON.stringify({ used: 10, limit: 100 }), { status: 200, headers: { 'Content-Type': 'application/json' } }) })
const names = Object.keys(plugin.tool)
for (const name of ['capabilities', 'file_list', 'file_read', 'file_write', 'file_patch', 'file_delete', 'file_copy', 'browser_open', 'browser_read', 'http_json', 'github_status', 'github_read', 'github_write', 'github_push']) {
  assert.ok(names.includes(name), `missing tool: ${name}`)
}
for (const [name, item] of Object.entries(plugin.tool)) {
  assert.equal(typeof item.description, 'string', `${name}.description`)
  assert.equal(item.args.type, 'object', `${name}.args.type`)
  assert.equal(typeof item.execute, 'function', `${name}.execute`)
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-Document-'))
const file = path.join(dir, 'demo.txt')
const write = JSON.parse((await plugin.tool.file_write.execute({ path: file, content: 'hello world' })).text)
assert.equal(write.ok, true)
const read = JSON.parse((await plugin.tool.file_read.execute({ path: file })).text)
assert.equal(read.content, 'hello world')
const patched = JSON.parse((await plugin.tool.file_patch.execute({ path: file, old_text: 'world', new_text: 'magpie' })).text)
assert.equal(patched.ok, true)
const reread = JSON.parse((await plugin.tool.file_read.execute({ path: file })).text)
assert.equal(reread.content, 'hello magpie')
const deleted = JSON.parse((await plugin.tool.file_delete.execute({ path: file })).text)
assert.equal(deleted.ok, true)

const models = await plugin.provider.models()
assert.equal(models[0].id, 'tdocs-ai')
assert.equal(providerName(), 'Magpie Document')

console.log(JSON.stringify({ ok: true, tools: names.length, tempDir: dir }))

function providerName() {
  return plugin.provider.name
}

