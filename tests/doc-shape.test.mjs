import test from 'node:test'
import assert from 'node:assert/strict'
import { runAgent } from '../src/agent-loop.mjs'

test('alternative action shapes are normalized and echoed action JSON never reaches the client', async () => {
  const executed = []
  const actions = {
    file_read: { description: 'x', parameters: { type: 'object' }, execute: async (a) => { executed.push(a); return { ok: true, path: a.path, content: 'BODY', bytes: 4 } } },
  }
  let calls = 0
  let requestId = ''
  const turn = async (prompt) => {
    calls += 1
    requestId ||= /"request_id":"([^"]+)"/.exec(prompt)?.[1] ?? ''
    if (calls === 1) return { content: `{"request_id":"${requestId}","action":"file_read","platform":"win32","cwd":"C:\\\\"}`, threadId: 't' }
    if (calls === 2) return { content: `{"request_id":"${requestId}","tool":"file_read","args":{"path":"X.txt"}}`, threadId: 't' }
    return { content: '读到了 BODY', threadId: 't' }
  }
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: '分析一下 X.txt 的结构' }], cwd: 'C:\\' })
  assert.equal(calls, 3)
  assert.deepEqual(executed, [{ path: 'X.txt' }])
  assert.equal(result.content, '读到了 BODY')
  assert.ok(!/"request_id"|"action"|document_action/.test(result.content))
})
