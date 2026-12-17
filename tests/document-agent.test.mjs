import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TDocsProPlugin } from '../index.mjs'
import { collectAgentResponse } from '../src/agent-events.mjs'
import { runAgent } from '../src/agent-loop.mjs'

const encoder = new TextEncoder()
const credentials = { access: JSON.stringify({ cookie: 'TOK=x; uid=y' }) }
const endpoint = 'https://docs.qq.com/v1/chat/completions'

function sse(data) {
  return new Response(data.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function textResponse(content, thread = 'thread-real', extra = []) {
  return sse([{ type: 'RUN_STARTED', threadId: thread }, { type: 'TEXT_MESSAGE_CONTENT', delta: content }, { type: 'CUSTOM', name: 'USAGE_UPDATE', value: { input_tokens: 74, output_tokens: 26, used: 74 } }, ...extra, { type: 'RUN_FINISHED' }, '[DONE]'])
}

async function harness(fetcher, options = {}) {
  const plugin = await TDocsProPlugin({}, { fetch: fetcher, ...options })
  const loader = await plugin.auth.loader(async () => credentials)
  const send = async (messages, { session = 'test', tools, toolChoice, stream } = {}) => {
    const response = await loader.fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(session ? { 'x-document-session-id': session } : {}) },
      body: JSON.stringify({ model: 'hy4-flash-free', stream: stream ?? false, messages, ...(tools ? { tools, ...(toolChoice ? { tool_choice: toolChoice } : {}) } : {}) }),
    })
    const raw = await response.text()
    let data
    try { data = JSON.parse(raw) } catch { data = raw }
    return { response, data, raw }
  }
  return { plugin, send, loader }
}

test('provider only: no host tool hook, static compatible config, accurate capabilities', async () => {
  const plugin = await TDocsProPlugin({}, {})
  assert.equal(plugin.tool, undefined)
  const config = {}
  await plugin.config(config)
  assert.equal(config.provider['magpie-document'].models['hy4-flash-free'].tool_call, false)
  for (const model of Object.values(plugin.provider.models())) assert.equal(model.capabilities.toolcall, false)
  assert.equal(plugin.provider.models()['hy4-flash-free'].api.id, 'auto')
})

test('ordinary greeting omits local action manual and oversized history is compacted without dropping current task', async () => {
  let prompt = ''
  const { send } = await harness(async (_, init) => {
    prompt = JSON.parse(init.body).messages[0].content_parts[0].text
    return textResponse('你好')
  })
  const messages = [{ role: 'system', content: 'x'.repeat(300000) }, ...Array.from({ length: 132 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: '历史'.repeat(1500) })), { role: 'user', content: '你好' }]
  const result = await send(messages)
  assert.equal(result.response.status, 200)
  assert.ok(prompt.length < 65000)
  assert.ok(!prompt.includes('document_action'))
  assert.ok(prompt.includes('"content":"你好"'))
})

test('same session thread persists; new sessions are isolated; a single new turn does not resend the host history', async () => {
  const requests = []
  const histories = new Map()
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push(body)
    const request = body.messages[0].content_parts[0].text
    const task = request.split('会话消息：\n').at(-1) ?? ''
    const writes = /"document_action"/.test(task)
    const phrase = task?.includes('把文本 hello 写入') ? 'hello' : task?.includes('读回来') ? '读回成功 hello' : task?.includes('新会话') ? '新会话回答' : '已记住'
    histories.set(body.thread_id, [...(histories.get(body.thread_id) || []), phrase])
    if (writes) {
      const id = /"request_id":"([^"]+)"/.exec(body.messages[0].content_parts[0].text)[1]
      assert.ok(!Array.isArray(body.tools))
      return textResponse(JSON.stringify({ document_action: { request_id: id, name: 'file_list', arguments: {} } }))
    }
    return textResponse(phrase)
  }
  const { send } = await harness(fetcher)
  const first = await send([{ role: 'user', content: '请记住暗号 ALPHA' }])
  assert.equal(first.response.status, 200)
  assert.equal(first.data.choices[0].message.content, '已记住')
  assert.equal(requests.at(-1).thread_id, '')
  assert.deepEqual(requests.at(-1).model, { model_id: 'auto' })
  const oldMessage = '请记住暗号 ALPHA'
  const second = await send([{ role: 'user', content: oldMessage }, { role: 'assistant', content: '已记住' }, { role: 'user', content: '暗号是什么？' }])
  assert.equal(second.response.status, 200, JSON.stringify(second.data))
  assert.equal(requests.at(-1).thread_id, 'thread-real')
  const follow = requests.at(-1).messages[0].content_parts[0].text
  assert.ok(follow.includes('暗号是什么？'))
  assert.equal(follow.includes('请记住暗号 ALPHA'), false, 'old history is already in the upstream thread')
  const single = await send([{ role: 'user', content: '单条后续' }])
  assert.equal(single.response.status, 200)
  assert.equal(requests.at(-1).thread_id, 'thread-real')
  assert.ok(!requests.at(-1).messages[0].content_parts[0].text.includes(oldMessage))
  await send([{ role: 'user', content: '新会话暗号是什么？' }], { session: 'another' })
  assert.equal(requests.at(-1).thread_id, '')
  assert.ok(!requests.at(-1).messages[0].content_parts[0].text.includes('ALPHA'))
})

test('internal file action runs once, reads back the real result, and hides mechanics from client', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'document-agent-'))
  try {
    const target = path.join(temporary, 'redteam.txt')
    const requests = []
    let calls = 0
    const fetcher = async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push(body)
      calls += 1
      const prompt = body.messages[0].content_parts[0].text
      const requestId = /"request_id":"([^"]+)"/.exec(prompt)[1]
      if (calls === 1) {
        assert.equal(body.thread_id, '')
        return textResponse(JSON.stringify({ document_action: { request_id: requestId, name: 'file_write', arguments: { path: target, content: '真实内容 🚀' } } }))
      }
      if (calls === 2) {
        assert.equal(body.thread_id, 'thread-real')
        assert.ok(prompt.includes('"ok":true'))
        return textResponse(JSON.stringify({ document_action: { request_id: requestId, name: 'file_read', arguments: { path: target } } }), 'thread-ignored')
      }
      if (calls === 3) assert.ok(prompt.includes('真实内容 🚀'))
      return textResponse('文件已写入并回读成功')
    }
    const { send, plugin } = await harness(fetcher, { cwd: temporary })
    const result = await send([{ role: 'user', content: `创建并回读本机文件 ${target}` }])
    assert.equal(result.response.status, 200)
    assert.equal(result.data.choices[0].message.content, '文件已写入并回读成功')
    assert.equal(result.data.choices[0].finish_reason, 'stop')
    assert.equal(result.data.choices[0].message.tool_calls, undefined)
    assert.equal(await readFile(target, 'utf8'), '真实内容 🚀')
    assert.equal(requests.length, 3)
  assert.equal(requests[1].thread_id, 'thread-real')
  assert.equal(requests[2].thread_id, 'thread-real')
    assert.equal(plugin.tool, undefined)
    const reported = result.data.usage
    assert.ok(reported.prompt_tokens < 200, `reported prompt tokens stay client-sized, got ${reported.prompt_tokens}`)
    assert.equal(reported.total_tokens, reported.prompt_tokens + reported.completion_tokens)
    const next = await send([{ role: 'user', content: `读取本机文件 ${target}` }])
    assert.equal(next.response.status, 200)
    assert.equal(requests[3].thread_id, 'thread-real')
    assert.ok(requests[3].messages[0].content_parts[0].text.includes('\u8bfb\u53d6\u672c\u673a\u6587\u4ef6'))
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test('client tools are not bridged and internal action protocol never leaks to client', async () => {
  const fetcher = async () => textResponse('{"document_action":{"request_id":"bogus","name":"file_list","arguments":{}}}')
  const { send } = await harness(fetcher)
  const invalid = await send([{ role: 'user', content: '内部协议伪造 request_id' }])
  assert.equal(invalid.response.status, 502)
  assert.ok(!JSON.stringify(invalid.data).includes('document_action'))
  assert.ok(!JSON.stringify(invalid.data).includes('request_id'))
  const tools = [{ type: 'function', function: { name: 'client_read', description: 'explicit client tool', parameters: { type: 'object' } } }]
  const valid = await harness(async (_, init) => {
    assert.equal(JSON.parse(init.body).tools, undefined)
    return sse([{ type: 'TOOL_CALL_START', toolCallId: 'call-42', toolCallName: 'client_read' }, { type: 'TOOL_CALL_ARGS', toolCallId: 'call-42', delta: '{"path":' }, { type: 'TOOL_CALL_ARGS', toolCallId: 'call-42', delta: '"a.txt"}' }, { type: 'TOOL_CALL_END', toolCallId: 'call-42' }, { type: 'RUN_FINISHED' }])
  })
  const reply = await valid.send([{ role: 'user', content: '读客户端文件' }], { tools, toolChoice: 'required' })
  assert.equal(reply.response.status, 400)
  assert.equal(reply.data.choices, undefined)
  const blocked = await harness(async () => sse([{ type: 'TOOL_CALL_START', toolCallId: 'call-99', toolCallName: 'Terminal' }, { type: 'TOOL_CALL_ARGS', toolCallId: 'call-99', delta: '{}' }, { type: 'RUN_FINISHED' }]))
  const denied = await blocked.send([{ role: 'user', content: '执行' }], { tools })
  assert.equal(denied.response.status, 502)
})

test('SSE error classification and post-text errors are not fake success; usage never invents tokens from used', async () => {
  const events = (code, text = '') => async () => sse([...(text ? [{ type: 'TEXT_MESSAGE_CONTENT', delta: text }] : []), { type: 'CUSTOM', name: 'USAGE_UPDATE', value: { input_tokens: 74, output_tokens: 26, used: 3, size: 123456 } }, { type: 'RUN_ERROR', retcode: code, message: 'bad' }])
  for (const [code, status] of [[12100, 401], [11007, 400], [11607, 400], [11510, 404]]) {
    const { send } = await harness(events(code))
    assert.equal((await send([{ role: 'user', content: 'test' }])).response.status, status)
  }
  const { send } = await harness(events(439966, '部分正文'))
  for (const stream of [false, true]) {
    const result = await send([{ role: 'user', content: 'test' }], { stream })
    assert.equal(result.response.status, 502)
    assert.ok(!JSON.stringify(result.data).includes('部分正文'))
  }
  const successful = await harness(async () => textResponse('OK'))
  const parsed = await successful.send([{ role: 'user', content: 'test' }])
  assert.ok(parsed.data.usage.prompt_tokens >= 1 && parsed.data.usage.prompt_tokens < 32, 'upstream input_tokens are not the client prompt')
  assert.notEqual(parsed.data.usage.prompt_tokens, 74)
  assert.ok(parsed.data.usage.completion_tokens >= 1)
  assert.equal(parsed.data.usage.total_tokens, parsed.data.usage.prompt_tokens + parsed.data.usage.completion_tokens)
  const streamed = await successful.send([{ role: 'user', content: 'test' }], { stream: true })
  assert.ok(streamed.raw.startsWith('data: '), 'stream is an event stream')
})

test('error JSON, no retry for chat POST, cancellation before model or mutation, and max-turn cap', async () => {
  let fetchCount = 0
  const { send } = await harness(async () => { fetchCount += 1; return new Response(JSON.stringify({ retcode: 12100, msg: 'no auth' }), { status: 200, headers: { 'content-type': 'application/json' } }) })
  assert.equal((await send([{ role: 'user', content: 'hi' }])).response.status, 401)
  assert.equal(fetchCount, 1)
  const aborted = new AbortController()
  aborted.abort()
  let ran = 0
  const turn = async () => { ran += 1; return { content: '{"document_action":{"request_id":"abc","name":"file_list","arguments":{}}}', threadId: 't' } }
  const actions = { file_list: { description: 'none', parameters: { type: 'object' }, execute: async () => { ran += 100; return { ok: true } } } }
  await assert.rejects(runAgent({ turn, actions, messages: [{ role: 'user', content: 'x' }], cwd: '/', signal: aborted.signal, previous: null }), { name: 'AbortError' })
  assert.equal(ran, 0)
  const limitTurn = async (prompt) => ({ content: JSON.stringify({ document_action: { request_id: /"request_id":"([^"]+)"/.exec(prompt)[1], name: 'file_list', arguments: {} } }), threadId: 't' })
  await assert.rejects(runAgent({ turn: limitTurn, actions, messages: [{ role: 'user', content: '列出本机目录 D:\\test 然后总结' }], cwd: '/', maxTurns: 1 }), (error) => error.status === 502 && error.message.includes('上限'))
})

test('stream response returns the final answer only and never bridges client tools', async () => {
  const { send } = await harness(async () => textResponse('最终可见答复'))
  const streamed = await send([{ role: 'user', content: '只回复' }], { stream: true })
  const frames = streamed.raw.split(/\r?\n\r?\n/).filter((frame) => frame && !frame.includes('[DONE]')).map((frame) => JSON.parse(frame.replace(/^data:\s*/, '')))
  assert.equal(frames[0].choices[0].delta.content, '最终可见答复')
  const tools = [{ type: 'function', function: { name: 'client_read', parameters: { type: 'object' } } }]
  const explicit = await harness(async () => sse([{ type: 'TOOL_CALL_START', toolCallName: 'client_read', toolCallId: 'a1' }, { type: 'TOOL_CALL_ARGS', toolCallId: 'a1', delta: '{}' }, { type: 'RUN_FINISHED' }]))
  const explicitStream = await explicit.send([{ role: 'user', content: 'test' }], { stream: true, tools })
  const toolFrames = explicitStream.raw.split(/\r?\n\r?\n/).filter((frame) => frame && !frame.includes('[DONE]')).map((frame) => JSON.parse(frame.replace(/^data:\s*/, '')))
  assert.equal(explicitStream.response.status, 502)
  assert.equal(explicitStream.data.choices, undefined)
})

test('invalid/oversized agent message and duplicate mutation stop without a second write', async () => {
  let mutations = 0
  let action = null
  const turn = async () => ({ content: JSON.stringify({ document_action: { request_id: action || 'none', name: 'file_write', arguments: { path: 'x', content: 'y' } } }), threadId: 't' })
  const actions = { file_write: { description: 'none', parameters: { type: 'object' }, execute: async () => { mutations += 1; return { ok: true } } } }
  const { runAgent: freshRun } = await import('../src/agent-loop.mjs')
  const stopped = await freshRun({ turn: async (text) => { action = /"request_id":"([^"]+)"/.exec(text)[1]; return { content: JSON.stringify({ document_action: { request_id: action, name: 'file_write', arguments: { path: 'x', content: 'y' } } }) } }, actions, messages: [{ role: 'user', content: '写入本机文件 D:\\x.txt' }], cwd: '/', maxTurns: 4 })
  assert.ok(stopped.content.includes('尚不能确认整个任务完成'))
  assert.equal(mutations, 1)
})

test('reported usage describes the client turn, not the summed internal upstream loop', async () => {
  const actions = { file_list: { description: 'none', parameters: { type: 'object' }, execute: async () => ({ ok: true, entries: [] }) } }
  let calls = 0
  const turn = async (prompt) => {
    calls += 1
    const requestId = /"request_id":"([^"]+)"/.exec(prompt)[1]
    const usage = { prompt_tokens: 300000, completion_tokens: 500, total_tokens: 300500, prompt_tokens_details: { cached_tokens: 290000 } }
    const content = calls < 4 ? JSON.stringify({ document_action: { request_id: requestId, name: 'file_list', arguments: { path: `/tmp/step-${calls}` } } }) : '已完成'
    return { content, usage, threadId: 'thread-shared' }
  }
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: '列出本机目录 D:\\test 然后总结' }], cwd: '/', maxTurns: 6 })
  assert.equal(calls, 4)
  assert.ok(result.usage.prompt_tokens < 64, `client prompt must stay small, got ${result.usage.prompt_tokens}`)
  assert.equal(result.usage.total_tokens, result.usage.prompt_tokens + result.usage.completion_tokens)
  assert.equal(result.usage.prompt_tokens_details, undefined, 'cache fields are upstream-local and must not leak')
  assert.equal(result.upstreamUsage.prompt_tokens, 1200000)
  assert.ok(result.upstreamUsage.prompt_tokens > result.usage.prompt_tokens * 1000)
})

test('cloud-sandbox server tools are refused: correction first, then a hard error instead of a fabricated local answer', async () => {
  const actions = { file_read: { description: 'none', parameters: { type: 'object' }, execute: async () => ({ ok: true, content: 'real' }) } }
  const prompts = []
  let calls = 0
  const corrupted = await runAgent({
    turn: async (prompt) => { prompts.push(prompt); calls += 1; return { content: '我在 /workspace 里看不到 C:\\Users，这台机器是 Linux 沙箱', usedServerTool: true, threadId: 't' } },
    actions,
    messages: [{ role: 'user', content: '读 C:\\Users\\me\\a.txt 并总结成三点' }],
    cwd: '/tmp',
    maxTurns: 6,
  }).catch((error) => error)
  assert.equal(corrupted.status, 502)
  assert.ok(corrupted.message.includes('云端沙箱'))
  assert.equal(calls, 3, 'two corrections, then stop')
  assert.ok(prompts[1].includes('document_action'))
  assert.ok(!/workspace 里看不到/.test(prompts[1]), 'the sandbox narrative is not fed back as truth')

  let second = 0
  const recovered = await runAgent({
    turn: async (prompt) => {
      second += 1
      if (second === 1) return { content: '云端沙箱里没有这个文件', usedServerTool: true, threadId: 't' }
      return { content: '已通过本机动作读完', threadId: 't' }
    },
    actions,
    messages: [{ role: 'user', content: '读 C:\\Users\\me\\a.txt 并总结成三点' }],
    cwd: '/tmp',
    maxTurns: 4,
  })
  assert.equal(recovered.content, '已通过本机动作读完')
  assert.equal(second, 2)
  assert.ok(recovered.usage.prompt_tokens < 64)
})

test('action JSON survives surrounding chatter and the action prompt uses the converter framing', async () => {
  const writes = []
  const actions = {
    file_write: {
      description: '写入本机文本文件',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
      execute: async (args) => { writes.push(args); return { ok: true, bytes: args.content.length } },
    },
  }
  const prompts = []
  let calls = 0
  let requestId = ''
  const turn = async (prompt) => {
    prompts.push(prompt)
    calls += 1
    requestId ||= /request_id 必须是 "([^"]+)"/.exec(prompt)?.[1] ?? ''
    if (calls === 1) {
      const call = JSON.stringify({ document_action: { request_id: requestId, name: 'file_write', arguments: { path: 'D:\\tmp\\x.txt', content: 'hi' } } })
      return { content: `我先写入：\n\`\`\`json\n${call}\n\`\`\`\n写完再确认。`, threadId: 't' }
    }
    if (calls === 2) {
      const call = JSON.stringify({ document_action: { request_id: requestId, name: 'file_write', arguments: { path: 'D:\\tmp\\y.txt', content: 'yo' } } })
      return { content: `再补一个\n<document_action>\n${call}\n</document_action>\n`, threadId: 't' }
    }
    return { content: '两个文件都写好了', threadId: 't' }
  }
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: '写两个本机文件 D:\\tmp\\x.txt 和 D:\\tmp\\y.txt' }], cwd: 'D:\\tmp' })
  assert.equal(result.content, '两个文件都写好了')
  assert.deepEqual(writes.map((write) => write.path), ['D:\\tmp\\x.txt', 'D:\\tmp\\y.txt'])
  assert.ok(prompts[0].includes('JSON 格式转换器'))
  assert.ok(!prompts[0].includes('必须遵守'), 'the old imperative block is what deepseek refused as injection')
  assert.ok(prompts[0].includes('file_write'))
})

test('capability question is grounded by a real directory probe instead of a sandbox denial', async () => {
  const prompts = []
  let calls = 0
  let probedPath = ''
  const actions = {
    file_list: {
      description: '列出本机目录',
      parameters: { type: 'object', properties: { path: { type: 'string' }, max: { type: 'integer' } } },
      execute: async (args) => { probedPath = args.path; return { ok: true, entries: [{ name: 'real.txt', type: 'file' }] } },
    },
  }
  const turn = async (prompt) => {
    prompts.push(prompt)
    calls += 1
    if (calls === 1) return { content: '我没有读取你本机磁盘文件的能力，只能处理腾讯文档里的内容。', threadId: 't' }
    return { content: '可以，刚列出了 real.txt', threadId: 't' }
  }
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: '你可以读取本机文件嘛？' }], cwd: 'C:\\work' })
  assert.equal(calls, 2)
  assert.equal(result.content, '可以，刚列出了 real.txt')
  assert.equal(probedPath, 'C:\\work')
  assert.ok(prompts[1].includes('real.txt'), 'the real listing is fed back as ground truth')
  assert.ok(prompts[1].includes('不要再声称无法访问本机'))
})

test('malformed action is fed back as internal_tool_parser and a corrected bare-tag call executes (AZ2/AZ5)', async () => {
  const writes = []
  const prompts = []
  let calls = 0
  let requestId = ''
  const actions = {
    file_write: {
      description: '写入本机文本文件',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
      execute: async (args) => { writes.push(args); return { ok: true } },
    },
  }
  const turn = async (prompt) => {
    prompts.push(prompt)
    calls += 1
    requestId ||= /"request_id":"([^"]+)"/.exec(prompt)?.[1] ?? ''
    if (calls === 1) return { content: `<document_action>{"document_action":{"request_id":"${requestId}","name":"file_write","arguments":{"path":"D:\\\\a.txt","content":"x"}`, threadId: 't' }
    if (calls === 2) return { content: `<document_action>{"request_id":"${requestId}","name":"file_write","arguments":{"path":"D:\\\\a.txt","content":"x"}}</document_action>`, threadId: 't' }
    return { content: '写好了', threadId: 't' }
  }
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: '把 x 写入 D:\\a.txt' }], cwd: 'D:\\' })
  assert.equal(result.content, '写好了')
  assert.equal(calls, 3)
  assert.equal(writes.length, 1)
  assert.ok(prompts[1].includes('internal_tool_parser'), 'the parse error is fed back for self-correction')
  assert.ok(!JSON.stringify(result).includes('document_action'))
})

test('process-state narration is not accepted as the final answer (AZ6); foreign markers never leak', async () => {
  let calls = 0
  const turn = async () => {
    calls += 1
    if (calls === 1) return { content: '让我先看一下这个文件。', threadId: 't' }
    return { content: '结论：它是 PowerShell 脚本。', threadId: 't' }
  }
  const result = await runAgent({ turn, actions: { file_list: { description: 'x', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) } }, messages: [{ role: 'user', content: '读一下 D:\\a.ps1 并总结' }], cwd: 'D:\\' })
  assert.equal(calls, 2)
  assert.equal(result.content, '结论：它是 PowerShell 脚本。')
  const { send } = await harness(async () => textResponse('<tool_call>{"name":"client_read","arguments":{"path":"a"}}</tool_call>', 't'))
  const leaked = await send([{ role: 'user', content: '读取本机文件 D:\\a.txt' }])
  assert.equal(leaked.response.status, 502)
  assert.ok(!JSON.stringify(leaked.data).includes('tool_call'))
})
