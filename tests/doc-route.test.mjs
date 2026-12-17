import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runAgent, isLocalTask } from '../src/agent-loop.mjs'
import { createLocalActions } from '../src/local-actions.mjs'
import { resolveLocalRoute } from '../src/local-route.mjs'

const noUpstream = async () => { throw new Error('deterministic route must not call upstream') }
const upstream = (content) => {
  const calls = []
  const turn = async (prompt) => { calls.push(prompt); return { content, threadId: 't' } }
  return { turn, calls }
}

test('deterministic route reads a local file with zero upstream calls', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'route-read-'))
  try {
    const file = path.join(directory, 'a.txt')
    await writeFile(file, 'hello 世界', 'utf8')
    const actions = createLocalActions({ cwd: directory })
    const result = await runAgent({ turn: noUpstream, actions, messages: [{ role: 'user', content: `读一下 ${file}` }], cwd: directory })
    assert.equal(result.routed, 'file_read')
    assert.match(result.content, /hello 世界/)
    assert.equal(result.operations.length, 1)
    assert.ok(result.usage.total_tokens > 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('deterministic route lists a local directory, keeps spaces in the path', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'route list-'))
  try {
    await writeFile(path.join(directory, 'alpha.txt'), 'x', 'utf8')
    const actions = createLocalActions({ cwd: directory })
    const result = await runAgent({ turn: noUpstream, actions, messages: [{ role: 'user', content: `列出 ${directory} 下的文件` }], cwd: directory })
    assert.equal(result.routed, 'file_list')
    assert.match(result.content, /alpha\.txt/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('route refuses compound, question, multi-target and non-whitelisted shell requests', async () => {
  const actions = createLocalActions({ cwd: os.tmpdir() })
  const cases = [
    '读一下 D:\\a.txt 并总结成三点',
    '你能读取本机文件吗',
    '读 D:\\a.txt 和 E:\\b.txt',
    '运行 remove-item D:\\a.txt -force',
    '把 D:\\a.txt 改成新内容',
    '',
  ]
  for (const message of cases) assert.equal(resolveLocalRoute({ text: message, actions, cwd: os.tmpdir() }), null, message)
  const routed = resolveLocalRoute({ text: '运行 whoami', actions, cwd: os.tmpdir() })
  assert.equal(routed.name, 'shell_exec')
  assert.equal(resolveLocalRoute({ text: '读一下 D:\\a.txt', actions: { file_list: actions.file_list }, cwd: os.tmpdir() }), null, 'tool must exist')
})

test('a compound local request goes upstream and a zero-action answer is not adopted', async () => {
  const actions = createLocalActions({ cwd: os.tmpdir() })
  const { turn, calls } = upstream('模型给出的答复')
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: '读一下 D:\\a.txt 并总结成三点' }], cwd: os.tmpdir() })
  assert.ok(calls.length >= 1)
  assert.equal(result.routed, undefined)
  assert.match(result.content, /未采纳/)
  assert.notEqual(result.content, '模型给出的答复')
})

test('a purely conversational request goes upstream and keeps its answer', async () => {
  const actions = createLocalActions({ cwd: os.tmpdir() })
  const { turn, calls } = upstream('模型给出的答复')
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: '帮我把这段话总结成三点：今天天气不错，适合散步。' }], cwd: os.tmpdir() })
  assert.equal(calls.length, 1)
  assert.equal(result.content, '模型给出的答复')
})

test('tool-result turns never re-route (prevents the agent loop from resending the original question)', async () => {
  const actions = createLocalActions({ cwd: os.tmpdir() })
  const { turn, calls } = upstream('根据工具结果的答复')
  const messages = [
    { role: 'user', content: '读一下 D:\\a.txt' },
    { role: 'assistant', content: '{"document_action":{"name":"file_read","arguments":{"path":"D:\\\\a.txt"},"request_id":"x"}}' },
    { role: 'tool', content: '{"ok":true,"content":"hi"}' },
  ]
  const result = await runAgent({ turn, actions, messages, cwd: os.tmpdir() })
  assert.equal(result.routed, undefined)
  assert.ok(calls.length >= 1)
  assert.ok(!result.content.startsWith('已读取'), 'a tool-result turn must not be answered by the local route')
})

test('qualifier tails are stripped from routed paths and failures report the real code', async () => {
  const actions = createLocalActions({ cwd: os.tmpdir() })
  assert.deepEqual(resolveLocalRoute({ text: '读一下 D:\\DSH NEXT\\a.txt 的前两行', actions }).arguments, { path: 'D:\\DSH NEXT\\a.txt' })
  assert.equal(resolveLocalRoute({ text: '列出 D:\\DSH NEXT 下的文件', actions }).arguments.path, 'D:\\DSH NEXT')
  assert.equal(resolveLocalRoute({ text: '读一下 D:\\a.txt 的内容', actions }).arguments.path, 'D:\\a.txt')
  const missing = await runAgent({ turn: noUpstream, actions, messages: [{ role: 'user', content: '读一下 D:\\definitely-missing-9f2a.txt' }], cwd: os.tmpdir() })
  assert.match(missing.content, /ENOENT/)
  assert.match(missing.content, /路径不存在/)
})

test('bare shell intents route without any drive letter in the message', async () => {
  const actions = createLocalActions({ cwd: os.tmpdir() })
  const result = await runAgent({ turn: noUpstream, actions, messages: [{ role: 'user', content: '运行 whoami' }], cwd: os.tmpdir() })
  assert.equal(result.routed, 'shell_exec')
  assert.match(result.content, /已执行：whoami/)
})

test('file actions expand %VAR% and $env:VAR so nobody has to know the real user name', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'route-env-'))
  try {
    await writeFile(path.join(directory, 'env.txt'), 'env-content', 'utf8')
    process.env.ROUTE_TEST_DIR = directory
    const actions = createLocalActions({ cwd: directory })
    const dollar = await runAgent({ turn: noUpstream, actions, messages: [{ role: 'user', content: '读一下 $env:ROUTE_TEST_DIR\\env.txt' }], cwd: directory })
    assert.match(dollar.content, /env-content/)
    const percent = await runAgent({ turn: noUpstream, actions, messages: [{ role: 'user', content: '读一下 %ROUTE_TEST_DIR%\\env.txt' }], cwd: directory })
    assert.match(percent.content, /env-content/)
  } finally {
    delete process.env.ROUTE_TEST_DIR
    await rm(directory, { recursive: true, force: true })
  }
})

test('sandbox narrative without any action is corrected by a real listing, never returned as truth', async () => {
  const actions = { file_list: { description: 'x', parameters: { type: 'object', properties: {} }, execute: async (args) => ({ ok: true, path: args.path, entries: [{ name: 'real.txt', type: 'file' }] }) } }
  let calls = 0
  const corrected = await runAgent({
    turn: async () => { calls += 1; return calls === 1 ? { content: '我是 Linux 沙箱，读不到你的 D 盘。', threadId: 't' } : { content: '可以，本机目录里有 real.txt。', threadId: 't' } },
    actions,
    messages: [{ role: 'user', content: '能读本机文件吗' }],
    cwd: 'D:\\',
  })
  assert.equal(calls, 2)
  assert.match(corrected.content, /real\.txt/)

  const honest = await runAgent({
    turn: async () => ({ content: '我在 /workspace 里没有权限，看不到你的电脑。', threadId: 't' }),
    actions,
    messages: [{ role: 'user', content: '能读本机文件吗' }],
    cwd: 'D:\\',
    maxTurns: 6,
  })
  assert.match(honest.content, /已丢弃/)
  assert.match(honest.content, /real\.txt/)
  assert.ok(!honest.content.includes('/workspace 里没有权限'))
})
test('a Docs-only refusal is treated as fabrication and replaced with real local facts', async () => {
  const actions = { file_list: { description: 'x', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true, path: 'C:\\work', entries: [{ name: 'seen.txt', type: 'file' }] }) } }
  let calls = 0
  const result = await runAgent({
    turn: async () => { calls += 1; return { content: '我无法查看你电脑上安装的软件，因为我只能在腾讯文档的会话环境中工作，无法访问你的设备。', threadId: 't' } },
    actions,
    messages: [{ role: 'user', content: '我电脑上装了哪些软件' }],
    cwd: 'C:\\work',
    maxTurns: 4,
  })
  assert.ok(calls >= 2)
  assert.match(result.content, /已丢弃/)
  assert.match(result.content, /seen\.txt/)
  assert.ok(!result.content.includes('只能在腾讯文档'))
})
test('target-first phrasings route to the right action with a clean path', async () => {
  const actions = createLocalActions({ cwd: process.cwd() })
  const cases = [
    ['帮我看看 D:\\ascii.ps1', 'file_read', 'D:\\ascii.ps1'],
    ['D:\\ascii.ps1 里写的啥', 'file_read', 'D:\\ascii.ps1'],
    ['把 D:\\ascii.ps1 读给我听', 'file_read', 'D:\\ascii.ps1'],
    ['D:\\DSH NEXT 下有什么', 'file_list', 'D:\\DSH NEXT'],
    ['看看 D:\\DSH NEXT 里都有啥', 'file_list', 'D:\\DSH NEXT'],
  ]
  for (const [text, name, target] of cases) {
    const route = resolveLocalRoute({ text, actions })
    assert.equal(route?.name, name, text)
    assert.equal(route.arguments.path, target, text)
  }
  for (const text of ['读一下 D:\\a.txt 并总结成三点', '把 D:\\a.txt 改成 hello', '我电脑上有什么软件']) assert.equal(resolveLocalRoute({ text, actions }), null, text)
})
test('zero-action answers on local tasks are not adopted', async () => {
  const actions = { file_list: { description: 'x', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true, path: 'C:\\work', entries: [{ name: 'seen.txt', type: 'file' }] }) } }
  const result = await runAgent({
    turn: async () => ({ content: '这个目录里有两个文件：a 和 b。', threadId: 't' }),
    actions,
    messages: [{ role: 'user', content: 'C:\\work 里为什么这么大' }],
    cwd: 'C:\\work',
    maxTurns: 4,
  })
  assert.match(result.content, /未采纳/)
  assert.match(result.content, /seen\.txt/)
  assert.ok(!result.content.includes('a 和 b'))
})

test('directory suffix words are not part of the routed path', async () => {
  const actions = createLocalActions({ cwd: process.cwd() })
  assert.equal(resolveLocalRoute({ text: '列出 D:\\DSH NEXT 这个目录', actions })?.arguments.path, 'D:\\DSH NEXT')
  assert.equal(resolveLocalRoute({ text: '列出 D:\\DSH NEXT 目录', actions })?.arguments.path, 'D:\\DSH NEXT')
})

test('web research questions are not misread as local tasks (the "列出来" case)', async () => {
  const actions = createLocalActions({ cwd: os.tmpdir() })
  const q = '全网找免费可以获取云电脑的渠道 找出来列出来给我 注册的方式 怎么登录 网站 云电脑配置 是不是永久免费'
  assert.equal(isLocalTask([{ role: 'user', content: q }]), false)
  assert.equal(resolveLocalRoute({ text: q, actions }), null)
  const { turn, calls } = upstream('可以参考以下渠道……')
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: q }], cwd: os.tmpdir() })
  assert.equal(calls.length, 1)
  assert.equal(result.content, '可以参考以下渠道……')
  assert.ok(!JSON.stringify(calls[0]).includes('file_list'), 'no local probe may be injected into a web research question')
})

test('answers that expose internal action/protocol names are corrected, then hidden', async () => {
  const actions = { file_list: { description: 'x', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) } }
  const leak = '我理解你要求我用本机动作重新执行，但当前我没有名为 document_action 的接口，请让执行器返回带 request_id 的结果，我再据此操作。'
  let calls = 0
  const clean = await runAgent({ turn: async () => ({ content: ++calls === 1 ? leak : '好的，接着说正题：……', threadId: 't' }), actions, messages: [{ role: 'user', content: '讲讲杭州适合徒步的路线' }], cwd: os.tmpdir() })
  assert.equal(calls, 2)
  assert.equal(clean.content, '好的，接着说正题：……')
  let stubbornCalls = 0
  const hidden = await runAgent({ turn: async () => { stubbornCalls += 1; return { content: leak, threadId: 't' } }, actions, messages: [{ role: 'user', content: '讲讲杭州适合徒步的路线' }], cwd: os.tmpdir() })
  assert.equal(stubbornCalls, 2)
  assert.match(hidden.content, /已隐藏/)
  for (const token of ['document_action', 'request_id', 'file_list']) assert.ok(!hidden.content.includes(token), token)
})

test('an explicit explain-only answer passes the zero-action gate before the probe fires', async () => {
  const actions = { file_list: { description: 'x', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) } }
  const r = await runAgent({ turn: async () => ({ content: '仅解释，不操作本机：这个文件需要管理员权限才能读取。', threadId: 't' }), actions, messages: [{ role: 'user', content: 'C:\\work 里这个文件为什么读不了' }], cwd: 'C:\\work' })
  assert.match(r.content, /仅解释/)
  assert.match(r.content, /需要管理员权限/)
})

test('a good answer that merely mentions Linux/容器/沙箱 is not treated as a sandbox narrative', async () => {
  const actions = createLocalActions({ cwd: os.tmpdir() })
  const q = '全网找免费可以获取云电脑的渠道 找出来列出来给我 注册的方式 怎么登录 网站 云电脑配置 是不是永久免费'
  const good = '真正永久免费的云电脑很少。Oracle Cloud Always Free 提供 Linux 实例，Linux 用 SSH 密钥登录，Windows 用 RDP；其他多是容器或浏览器沙箱的限时体验。'
  const { turn, calls } = upstream(good)
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: q }], cwd: os.tmpdir() })
  assert.equal(calls.length, 1)
  assert.equal(result.content, good)
})

test('web-research answers produced by upstream server tools (web search) are returned as-is', async () => {
  const actions = createLocalActions({ cwd: os.tmpdir() })
  const q = '全网找免费可以获取云电脑的渠道 找出来列出来给我 注册的方式 怎么登录 网站 云电脑配置 是不是永久免费'
  const good = '真正永久免费的云电脑很少。Oracle Cloud Always Free 提供 Linux 实例，Linux 用 SSH 登录；其他多是容器方案的限时试用。'
  let calls = 0
  const turn = async () => { calls += 1; return { content: good, threadId: 't', usedServerTool: true } }
  const result = await runAgent({ turn, actions, messages: [{ role: 'user', content: q }], cwd: os.tmpdir() })
  assert.equal(calls, 1)
  assert.equal(result.content, good)
})
