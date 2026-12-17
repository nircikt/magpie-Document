import assert from 'node:assert/strict'
import { watch } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createLocalActions } from '../src/local-actions.mjs'

const MIB = 1024 * 1024
const windows = process.platform === 'win32'

async function temporary(operation) {
  const directory = await mkdtemp(path.join(tmpdir(), 'magpie-local-'))
  const absolute = await realpath(directory)
  try {
    return await operation(absolute)
  } finally {
    const resolved = await realpath(directory)
    assert.equal(resolved, absolute)
    assert.equal(path.dirname(resolved), await realpath(tmpdir()))
    await rm(resolved, { recursive: true, force: true, maxRetries: 3 })
  }
}

function assertError(result, code, ambiguous = false) {
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.error.code, code)
  assert.equal(typeof result.error.message, 'string')
  assert.equal(result.ambiguous, ambiguous ? true : undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
}

function responseActions(response) {
  return createLocalActions({ fetcher: async () => response })
}

test('returns six named action contracts with JSON schemas and plain JSON results', async () => {
  await temporary(async (directory) => {
    const actions = createLocalActions({ cwd: directory })
    assert.deepEqual(Object.keys(actions), ['file_list', 'file_read', 'file_write', 'file_patch', 'shell_exec', 'http_read'])
    for (const action of Object.values(actions)) {
      assert.equal(typeof action.description, 'string')
      assert.equal(typeof action.execute, 'function')
      assert.equal(action.parameters.type, 'object')
      assert.equal(action.parameters.additionalProperties, false)
      assert.ok(action.parameters.required.every((name) => Object.hasOwn(action.parameters.properties, name)))
    }
    const listed = await actions.file_list.execute()
    assert.deepEqual(listed, { ok: true, path: directory, entries: [], truncated: false })
    assert.deepEqual(JSON.parse(JSON.stringify(listed)), listed)
    assert.throws(() => createLocalActions({ cwd: 1 }))
    assert.throws(() => createLocalActions({ fetcher: null }))
  })
})

test('lists bounded directories and allows absolute paths outside cwd', async () => {
  await temporary(async (directory) => {
    await mkdir(path.join(directory, 'work'))
    await writeFile(path.join(directory, 'file.txt'), 'outside cwd')
    const actions = createLocalActions({ cwd: path.join(directory, 'work') })
    const listed = await actions.file_list.execute({ path: directory })
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.entries.sort((left, right) => left.name.localeCompare(right.name)), [
      { name: 'file.txt', type: 'file' }, { name: 'work', type: 'directory' },
    ])
    assert.equal((await actions.file_read.execute({ path: path.join(directory, 'file.txt') })).content, 'outside cwd')
    assert.equal((await actions.file_read.execute({ path: '../file.txt' })).content, 'outside cwd')
    const limited = await actions.file_list.execute({ path: directory, max: 1 })
    assert.equal(limited.entries.length, 1)
    assert.equal(limited.truncated, true)
    for (const max of [null, undefined, '1', 0, -1, 1.5, 1001]) assertError(await actions.file_list.execute({ max }), 'INVALID_ARGUMENT')
    assert.equal((await actions.file_list.execute({ path: path.join(directory, 'file.txt') })).ok, false)
  })
})

test('writes, reads and patches real files with literal replacements and multibyte UTF-8', async () => {
  await temporary(async (directory) => {
    const actions = createLocalActions({ cwd: directory })
    const target = path.join(directory, 'new', '文字.txt')
    const content = '\uFEFF你好，世界 🌏\r\nsecond line\n'
    const written = await actions.file_write.execute({ path: target, content })
    assert.deepEqual(written, { ok: true, path: target, bytes: Buffer.byteLength(content) })
    assert.equal(await readFile(target, 'utf8'), content)
    assert.deepEqual(await actions.file_read.execute({ path: target }), { ok: true, path: target, content, bytes: Buffer.byteLength(content) })
    const replacement = '$& $` $\' 世界'
    const patched = await actions.file_patch.execute({ path: target, old_text: '🌏', new_text: replacement })
    assert.equal(patched.ok, true)
    assert.equal(patched.replacements, 1)
    assert.equal(await readFile(target, 'utf8'), content.split('🌏').join(replacement))
    assert.equal((await actions.file_patch.execute({ path: target, old_text: 'second line', new_text: '' })).ok, true)
    assert.equal((await actions.file_write.execute({ path: target, content: '' })).bytes, 0)
    assert.equal((await actions.file_read.execute({ path: target })).content, '')
    assert.deepEqual(await readdir(path.dirname(target)), ['文字.txt'])
  })
})

test('invalid and no-op patches leave bytes unchanged, including overlapping matches', async () => {
  await temporary(async (directory) => {
    const actions = createLocalActions({ cwd: directory })
    const target = path.join(directory, 'keep.txt')
    const content = 'aaa 相同 相同\n'
    await writeFile(target, content)
    const variants = [
      [{ old_text: 'missing', new_text: 'x' }, 'PATCH_NOT_FOUND'],
      [{ old_text: '相同', new_text: 'x' }, 'PATCH_NOT_UNIQUE'],
      [{ old_text: 'aa', new_text: 'x' }, 'PATCH_NOT_UNIQUE'],
      [{ old_text: 'aaa', new_text: 'aaa' }, 'PATCH_NO_CHANGE'],
      [{ old_text: '', new_text: 'x' }, 'INVALID_ARGUMENT'],
      [{ old_text: 'aaa', new_text: 1 }, 'INVALID_ARGUMENT'],
      [{ old_text: 'aaa', new_text: '\uD800' }, 'INVALID_UTF8'],
      [{ old_text: 'aaa', new_text: '\0' }, 'INVALID_ARGUMENT'],
      [{ old_text: 'aaa', new_text: 'x', replace_all: true }, 'INVALID_ARGUMENT'],
    ]
    for (const [args, code] of variants) {
      assertError(await actions.file_patch.execute({ path: target, ...args }), code)
      assert.equal(await readFile(target, 'utf8'), content)
    }
    assert.equal((await actions.file_patch.execute({ path: path.join(directory, 'absent'), old_text: 'x', new_text: 'y' })).ok, false)
    assert.deepEqual(await readdir(directory), ['keep.txt'])
  })
})

test('strict validation rejects coercion, extra fields, invalid options and missing parameters', async () => {
  const actions = createLocalActions()
  for (const args of [null, [], 'text', new Date(), { path: 4 }, { path: '' }, { path: '   ' }, { path: 'a\0b' }, {}, { path: 'x', unknown: true }]) {
    assertError(await actions.file_read.execute(args), 'INVALID_ARGUMENT')
  }
  for (const args of [{ path: 'x' }, { path: 'x', content: null }, { path: 'x', content: 123 }]) {
    assertError(await actions.file_write.execute(args), 'INVALID_ARGUMENT')
  }
  for (const options of [null, [], { signal: {} }, { unexpected: true }]) {
    assertError(await actions.file_list.execute({}, options), 'INVALID_ARGUMENT')
  }
  for (const command of ['', ' \r\n\t', 7, null]) assertError(await actions.shell_exec.execute({ command }), 'INVALID_ARGUMENT')
  for (const maxBuffer of ['3', null, 0, MIB + 1]) assertError(await actions.shell_exec.execute({ command: 'exit 0', maxBuffer }), 'INVALID_ARGUMENT')
  assertError(await actions.shell_exec.execute({ command: 'exit 0', cwd: null }), 'INVALID_ARGUMENT')
})

test('read limits count UTF-8 bytes and reject binary, invalid UTF-8 and oversized files', async () => {
  await temporary(async (directory) => {
    const actions = createLocalActions({ cwd: directory })
    const target = path.join(directory, 'bytes.txt')
    const content = 'é'.repeat(MIB)
    await writeFile(target, content)
    assert.equal((await actions.file_read.execute({ path: target })).bytes, 2 * MIB)
    assertError(await actions.file_read.execute({ path: target, max_bytes: 2 * MIB - 1 }), 'SIZE_LIMIT')
    await writeFile(target, '界a')
    assertError(await actions.file_read.execute({ path: target, max_bytes: 3 }), 'SIZE_LIMIT')
    assert.equal((await actions.file_read.execute({ path: target, max_bytes: 4 })).content, '界a')
    for (const value of [0, -1, 1.5, '3', null, undefined, 2 * MIB + 1]) assertError(await actions.file_read.execute({ path: target, max_bytes: value }), 'INVALID_ARGUMENT')
    await writeFile(target, Buffer.alloc(2 * MIB + 1, 0x61))
    assertError(await actions.file_read.execute({ path: target }), 'SIZE_LIMIT')
    await writeFile(target, Buffer.from([0x61, 0x80]))
    assertError(await actions.file_read.execute({ path: target }), 'NOT_UTF8')
    assertError(await actions.file_patch.execute({ path: target, old_text: 'a', new_text: 'b' }), 'NOT_UTF8')
    await writeFile(target, Buffer.from([0x61, 0x00, 0x62]))
    assertError(await actions.file_read.execute({ path: target }), 'BINARY_CONTENT')
    assert.equal((await actions.file_read.execute({ path: directory })).ok, false)
  })
})

test('write and patched output enforce the 8 MiB limit in bytes without changing files on failure', async () => {
  await temporary(async (directory) => {
    const actions = createLocalActions({ cwd: directory })
    const target = path.join(directory, 'large.txt')
    const content = '界'.repeat(Math.floor(8 * MIB / 3)) + 'ab'
    assert.equal(Buffer.byteLength(content), 8 * MIB)
    assert.equal((await actions.file_write.execute({ path: target, content })).bytes, 8 * MIB)
    assertError(await actions.file_read.execute({ path: target }), 'SIZE_LIMIT')
    assertError(await actions.file_patch.execute({ path: target, old_text: 'ab', new_text: 'abc' }), 'SIZE_LIMIT')
    assertError(await actions.file_write.execute({ path: target, content: `${content}x` }), 'SIZE_LIMIT')
    assert.equal(await readFile(target, 'utf8'), content)
    assert.equal((await actions.file_patch.execute({ path: target, old_text: 'ab', new_text: 'x' })).bytes, 8 * MIB - 1)
    assert.equal(await readFile(target, 'utf8'), content.slice(0, -2) + 'x')
    assert.equal((await actions.file_write.execute({ path: directory, content: 'bad' })).ok, false)
    assert.deepEqual(await readdir(directory), ['large.txt'])
  })
})

test('pre-cancelled actions make no changes or network calls; cancellation during write preserves the destination', async () => {
  await temporary(async (directory) => {
    let fetched = 0
    const actions = createLocalActions({ cwd: directory, fetcher: async () => { fetched++; return new Response('unused') } })
    const target = path.join(directory, 'keep.txt')
    await writeFile(target, 'existing')
    const options = { signal: AbortSignal.abort() }
    const calls = [
      ['file_list', {}], ['file_read', { path: target }], ['file_write', { path: target, content: 'bad' }],
      ['file_patch', { path: target, old_text: 'existing', new_text: 'bad' }], ['shell_exec', { command: 'exit 0' }],
      ['http_read', { url: 'https://example.test' }],
    ]
    for (const [name, args] of calls) assertError(await actions[name].execute(args, options), 'ABORTED')
    const controller = new AbortController()
    const writing = actions.file_write.execute({ path: target, content: 'a'.repeat(8 * MIB) }, { signal: controller.signal })
    queueMicrotask(() => controller.abort())
    assertError(await writing, 'ABORTED')
    const patchController = new AbortController()
    const patching = actions.file_patch.execute({ path: target, old_text: 'existing', new_text: 'bad' }, { signal: patchController.signal })
    patchController.abort()
    assertError(await patching, 'ABORTED')
    assert.equal(await readFile(target, 'utf8'), 'existing')
    assert.deepEqual(await readdir(directory), ['keep.txt'])
    assert.equal(fetched, 0)
  })
})

test('cancellation after a random temporary file is created cleans it without replacing the destination', async () => {
  await temporary(async (directory) => {
    const actions = createLocalActions({ cwd: directory })
    const target = path.join(directory, 'keep.txt')
    await writeFile(target, 'original')
    const controller = new AbortController()
    let observedTemporary = false
    const watcher = watch(directory, (eventType, filename) => {
      if (String(filename).startsWith('.magpie-')) {
        observedTemporary = true
        controller.abort()
      }
    })
    try {
      const result = await actions.file_write.execute({ path: target, content: 'x'.repeat(8 * MIB) }, { signal: controller.signal })
      assert.equal(observedTemporary, true)
      assertError(result, 'ABORTED')
      assert.equal(await readFile(target, 'utf8'), 'original')
      assert.deepEqual(await readdir(directory), ['keep.txt'])
    } finally {
      watcher.close()
    }
  })
})

test('concurrent atomic writes use independent temporary files and leave a complete result', async () => {
  await temporary(async (directory) => {
    const actions = createLocalActions({ cwd: directory })
    const target = path.join(directory, 'concurrent.txt')
    const contents = ['你好'.repeat(10_000), 'world'.repeat(10_000)]
    const results = await Promise.all(contents.map((content) => actions.file_write.execute({ path: target, content })))
    assert.ok(results.every((result) => result.ok), JSON.stringify(results))
    assert.ok(contents.includes(await readFile(target, 'utf8')))
    assert.deepEqual(await readdir(directory), ['concurrent.txt'])
  })
})

test('shell executes in configured/overridden cwd, captures output and reports a real command failure', async () => {
  await temporary(async (directory) => {
    await mkdir(path.join(directory, 'other'))
    const actions = createLocalActions({ cwd: directory })
    const command = windows ? '[Console]::Write((Get-Location).Path)' : 'pwd -P'
    const result = await actions.shell_exec.execute({ command })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.stdout.trim(), directory)
    assert.equal(result.stderr, '')
    assert.equal(result.exitCode, 0)
    const moved = await actions.shell_exec.execute({ command, cwd: 'other' })
    assert.equal(moved.stdout.trim(), path.join(directory, 'other'))
    const failed = await actions.shell_exec.execute({ command: windows ? '[Console]::Write("before"); [Console]::Error.Write("detail"); exit 7' : 'printf before; printf detail >&2; exit 7' })
    assertError(failed, 'SHELL_FAILED')
    assert.equal(failed.exitCode, 7)
    assert.equal(failed.stdout, 'before')
    assert.equal(failed.stderr, 'detail')
    const multiline = await actions.shell_exec.execute({ command: windows ? 'Write-Output "first"\nWrite-Output "第二"' : 'printf "first\\n第二\\n"' })
    assert.equal(multiline.stdout.trim().replaceAll('\r\n', '\n'), 'first\n第二')
    assertError(await actions.shell_exec.execute({ command: 'exit 0', cwd: 'missing' }), 'SPAWN_FAILED')
  })
})

test('shell output is bounded and post-launch cancellation is ambiguous with no automatic retry', async () => {
  await temporary(async (directory) => {
    const actions = createLocalActions({ cwd: directory })
    const overflow = await actions.shell_exec.execute({ command: windows ? '[Console]::Write("x" * 10000)' : 'head -c 10000 /dev/zero', maxBuffer: 31 })
    assertError(overflow, 'OUTPUT_LIMIT', true)
    assert.ok(Buffer.byteLength(overflow.stdout) + Buffer.byteLength(overflow.stderr) <= 31)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 300)
    try {
      const cancelled = await actions.shell_exec.execute({ command: windows ? 'Start-Sleep -Seconds 60' : 'sleep 60' }, { signal: controller.signal })
      assertError(cancelled, 'ABORTED', true)
    } finally {
      clearTimeout(timer)
    }
    assert.deepEqual(await readdir(directory), [])
  })
})

test('shell has a 60000 ms deadline and does not retry', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const actions = createLocalActions()
    const result = actions.shell_exec.execute({ command: windows ? 'Start-Sleep -Seconds 60' : 'sleep 60' })
    context.mock.timers.tick(59_999)
    let completed = false
    result.then(() => { completed = true })
    await Promise.resolve()
    assert.equal(completed, false)
    context.mock.timers.tick(1)
    assertError(await result, 'SHELL_TIMEOUT', true)
  } finally {
    context.mock.timers.reset()
  }
})

test('http_read sends credential-free GET and returns UTF-8 webpage text from a mock Response', async () => {
  const calls = []
  const content = '<!doctype html><p>中文 🌏</p>'
  const actions = createLocalActions({ fetcher: async (url, options) => {
    calls.push({ url, options })
    return new Response(content, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  } })
  const result = await actions.http_read.execute({ url: 'https://example.test/page?mode=read' })
  assert.deepEqual(result, { ok: true, url: 'https://example.test/page?mode=read', status: 200, content, bytes: Buffer.byteLength(content) })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[0].options.credentials, 'omit')
  assert.equal(calls[0].options.redirect, 'follow')
  assert.ok(calls[0].options.signal instanceof AbortSignal)
  assert.deepEqual(Object.keys(calls[0].options.headers), ['Accept'])
  assert.equal(Object.keys(calls[0].options).some((key) => /cookie|provider|authorization/i.test(key)), false)
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', '/relative', 'https://user:pass@example.test', 'http://example.test/\n', 'not a URL']) {
    assertError(await actions.http_read.execute({ url }), 'INVALID_URL')
  }
  assertError(await actions.http_read.execute({ url: 'https://example.test', headers: { Cookie: 'forbidden' } }), 'INVALID_ARGUMENT')
  assert.equal(calls.length, 1)
})

test('HTTP status, media, invalid UTF-8 and declared/streamed byte limits are enforced', async () => {
  const execute = async (response, args = {}) => responseActions(response).http_read.execute({ url: 'https://example.test', ...args })
  assertError(await execute(new Response('sensitive response body', { status: 500 })), 'HTTP_STATUS')
  assertError(await execute(new Response('binary', { headers: { 'Content-Type': 'image/png' } })), 'HTTP_CONTENT_TYPE')
  assertError(await execute(new Response(new Uint8Array([0xfe]))), 'NOT_UTF8')
  assertError(await execute(new Response(new Uint8Array([0x61, 0x00]))), 'BINARY_CONTENT')
  assertError(await execute(new Response('small', { headers: { 'Content-Length': String(2 * MIB + 1) } })), 'SIZE_LIMIT')
  assertError(await execute(new Response('界a'), { max_bytes: 3 }), 'SIZE_LIMIT')
  assert.equal((await execute(new Response('界'), { max_bytes: 3 })).bytes, 3)
  const content = 'é'.repeat(MIB)
  assert.equal((await execute(new Response(content))).bytes, 2 * MIB)
  assertError(await execute(new Response(`${content}x`)), 'SIZE_LIMIT')
  const streamed = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('é'))
    controller.enqueue(new TextEncoder().encode('界'))
    controller.close()
  } }))
  assertError(await execute(streamed, { max_bytes: 4 }), 'SIZE_LIMIT')
  assert.equal((await execute(new Response(null, { status: 204 }))).bytes, 0)
  assertError(await execute({ status: 200, text: async () => 'unbounded mock' }), 'HTTP_RESPONSE_INVALID')
})

test('HTTP signal and deadline cover stalled headers and stalled bodies even if fetch ignores the signal', async () => {
  const never = new Promise(() => {})
  const pending = createLocalActions({ fetcher: () => never })
  assertError(await pending.http_read.execute({ url: 'https://example.test', timeout_ms: 20 }), 'HTTP_TIMEOUT')
  let bodyCancelled = false
  const stalled = () => new Response(new ReadableStream({ cancel() { bodyCancelled = true } }))
  assertError(await responseActions(stalled()).http_read.execute({ url: 'https://example.test', timeout_ms: 20 }), 'HTTP_TIMEOUT')
  assert.equal(bodyCancelled, true)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20)
  try {
    assertError(await pending.http_read.execute({ url: 'https://example.test' }, { signal: controller.signal }), 'ABORTED')
  } finally {
    clearTimeout(timer)
  }
  const bodyController = new AbortController()
  const bodyTimer = setTimeout(() => bodyController.abort(), 20)
  try {
    assertError(await responseActions(stalled()).http_read.execute({ url: 'https://example.test' }, { signal: bodyController.signal }), 'ABORTED')
  } finally {
    clearTimeout(bodyTimer)
  }
  for (const timeout_ms of [0, null, '20', 60_001]) assertError(await pending.http_read.execute({ url: 'https://example.test', timeout_ms }), 'INVALID_ARGUMENT')
  const broken = createLocalActions({ fetcher: async () => { throw new Error('do not expose sensitive headers') } })
  assert.deepEqual(await broken.http_read.execute({ url: 'https://example.test' }), { ok: false, error: { code: 'LOCAL_ACTION_FAILED', message: 'Local operation failed' } })
})
