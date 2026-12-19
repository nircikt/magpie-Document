import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, opendir, realpath, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { LIMITS } from './constants.mjs'
import { audit } from './util.mjs'

const READ_LIMIT = LIMITS.readBytes
const WRITE_LIMIT = LIMITS.writeBytes
const OUTPUT_LIMIT = LIMITS.shellOutputBytes
const TIMEOUT = LIMITS.shellTimeoutMs
const MUTATING = new Set(['file_write', 'file_patch', 'shell_exec'])

class ActionError extends Error {
  constructor(code, message, ambiguous = false) {
    super(message)
    this.code = code
    this.ambiguous = ambiguous
  }
}

function failed(error) {
  const result = {
    ok: false,
    error: {
      code: typeof error?.code === 'string' ? error.code : 'LOCAL_ACTION_FAILED',
      message: error instanceof ActionError ? error.message : 'Local operation failed',
    },
  }
  if (error?.ambiguous === true) result.ambiguous = true
  return result
}

function validateObject(value, allowed, required = []) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new ActionError('INVALID_ARGUMENT', 'Arguments must be a plain object')
  }
  if (Reflect.ownKeys(value).some((key) => !allowed.includes(key))) throw new ActionError('INVALID_ARGUMENT', 'Unexpected argument')
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new ActionError('INVALID_ARGUMENT', `Missing argument: ${key}`)
  }
}

function text(value, name, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.includes('\0')) {
    throw new ActionError('INVALID_ARGUMENT', `${name} must be ${allowEmpty ? 'a' : 'a non-empty'} string without NUL`)
  }
  if (!value.isWellFormed()) throw new ActionError('INVALID_UTF8', `${name} must contain well-formed Unicode`)
  return value
}

function integer(value, name, maximum) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new ActionError('INVALID_ARGUMENT', `${name} must be an integer between 1 and ${maximum}`)
  return value
}

function cancelled(signal) {
  if (signal?.aborted) throw new ActionError('ABORTED', 'Operation cancelled before completion')
}

function decode(buffer) {
  let content
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
  } catch {
    throw new ActionError('NOT_UTF8', 'Content is not valid UTF-8 text')
  }
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(content)) throw new ActionError('BINARY_CONTENT', 'Binary content is not supported')
  return content
}

async function readText(target, limit, signal) {
  cancelled(signal)
  const handle = await open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    cancelled(signal)
    const info = await handle.stat()
    if (!info.isFile()) throw new ActionError('NOT_A_FILE', 'Path must refer to a regular file')
    if (info.size > limit) throw new ActionError('SIZE_LIMIT', `File exceeds ${limit} bytes`)
    const chunks = []
    let size = 0
    while (true) {
      cancelled(signal)
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, limit - size + 1))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      cancelled(signal)
      if (!bytesRead) break
      size += bytesRead
      if (size > limit) throw new ActionError('SIZE_LIMIT', `File exceeds ${limit} bytes`)
      chunks.push(buffer.subarray(0, bytesRead))
    }
    return { content: decode(Buffer.concat(chunks, size)), bytes: size }
  } finally {
    await handle.close()
  }
}

async function atomicWrite(target, content, signal) {
  cancelled(signal)
  const directory = path.dirname(target)
  await mkdir(directory, { recursive: true })
  cancelled(signal)
  const temporary = path.join(directory, `.magpie-${randomUUID()}.tmp`)
  let mode
  try { mode = (await stat(target)).mode & 0o777 } catch {}
  let handle
  let owned = false
  let committing = false
  try {
    handle = await open(temporary, 'wx', 0o600)
    owned = true
    cancelled(signal)
    await handle.writeFile(content, { encoding: 'utf8', signal })
    cancelled(signal)
    if (mode !== undefined) await handle.chmod(mode)
    await handle.sync()
    await handle.close()
    handle = undefined
    cancelled(signal)
    committing = true
    await rename(temporary, target)
    owned = false
  } catch (error) {
    if (committing && signal?.aborted) throw new ActionError('WRITE_AMBIGUOUS', 'Atomic commit outcome is uncertain; inspect the destination before retrying', true)
    if (signal?.aborted) throw new ActionError('ABORTED', 'Write cancelled before commit; destination unchanged')
    throw error
  } finally {
    if (handle) await handle.close().catch(() => {})
    if (owned) await unlink(temporary).catch(() => {})
  }
}

function shellEnvironment(overrides) {
  if (!overrides || typeof overrides !== 'object') return undefined
  // 只透传定位 shell 与常用工具链的最小变量：密钥类环境变量（*_KEY/*_TOKEN/*_SECRET）不会进子进程。
  const names = ['PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'SYSTEMDRIVE', 'SystemDrive', 'COMSPEC', 'ComSpec', 'WINDIR', 'windir', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'LANG', 'LC_ALL', 'TZ']
  const env = {}
  for (const name of names) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  return { ...env, ...overrides }
}

function runShell(command, directory, signal, maxBuffer, env) {
  cancelled(signal)
  const windows = process.platform === 'win32'
  // .NET / 用户配置会通过多个环境变量找路径；剥掉太多变量会让 PowerShell 启动后直接退出（exit 0、无输出），
  // 那会被误判成“命令成功但没有输出”。除显式注入的覆盖项外保留宿主环境，密钥类变量的收敛交给 shellEnv 显式配置。
  const childEnv = env ?? process.env
  const executable = windows ? 'powershell.exe' : '/bin/sh'
  const payload = '$ProgressPreference = "SilentlyContinue"; $OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);\n' + command
  const argumentsList = windows
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(payload, 'utf16le').toString('base64')]
    : ['-c', command]
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(executable, argumentsList, { cwd: directory, env: childEnv, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      resolve(failed(new ActionError('SPAWN_FAILED', 'Could not start the shell')))
      return
    }
    const stdout = []
    const stderr = []
    let total = 0
    let settled = false
    let timer
    const output = () => ({
      stdout: new TextDecoder().decode(Buffer.concat(stdout), { stream: true }),
      stderr: new TextDecoder().decode(Buffer.concat(stderr), { stream: true }),
    })
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const stop = (code, message) => {
      if (settled) return
      if (windows && child.pid) {
        // PowerShell 的孙进程不会随 child.kill() 退出，必须按进程树结束。
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          killer.on('error', () => child.kill('SIGKILL'))
          killer.unref()
        } catch {
          child.kill('SIGKILL')
        }
      } else if (!windows && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      } else {
        child.kill('SIGKILL')
      }
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      finish({ ...failed(new ActionError(code, message, true)), ...output() })
    }
    const onAbort = () => stop('ABORTED', 'Command cancelled after launch; outcome is ambiguous; do not retry automatically')
    const collect = (chunks) => (chunk) => {
      if (settled) return
      const remaining = maxBuffer - total
      chunks.push(chunk.subarray(0, Math.max(0, remaining)))
      total += chunk.length
      if (total > maxBuffer) stop('OUTPUT_LIMIT', `Shell output exceeded ${maxBuffer} bytes; outcome is ambiguous; do not retry automatically`)
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    child.stdout.on('error', () => stop('SHELL_DISCONNECTED', 'Shell output disconnected; outcome is ambiguous; do not retry automatically'))
    child.stderr.on('error', () => stop('SHELL_DISCONNECTED', 'Shell output disconnected; outcome is ambiguous; do not retry automatically'))
    // cwd 不存在等情况以 error 事件（ENOENT）到达：启动失败本身是确定的，不能沿用 ENOENT 码，
    // 也不能带 ambiguous（否则上层会把它当成“结果未知、不许重试”）。
    child.once('error', () => finish(failed(new ActionError('SPAWN_FAILED', 'Could not start the shell'))))
    child.once('close', (exitCode, exitSignal) => {
      if (settled) return
      if (exitSignal || exitCode === null) {
        finish({ ...failed(new ActionError('SHELL_DISCONNECTED', 'Shell terminated without a confirmed exit status; do not retry automatically', true)), ...output() })
      } else if (exitCode !== 0) {
        finish({ ...failed(new ActionError('SHELL_FAILED', `Command exited with code ${exitCode}`)), ...output(), exitCode })
      } else {
        finish({ ok: true, ...output(), exitCode, cwd: directory })
      }
    })
    timer = setTimeout(() => stop('SHELL_TIMEOUT', `Command exceeded ${TIMEOUT} ms; outcome is ambiguous; do not retry automatically`), TIMEOUT)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

async function httpText(fetcher, url, signal, limit, timeout) {
  cancelled(signal)
  const controller = new AbortController()
  let reader
  let response
  let rejectStopped
  const stopped = new Promise((resolve, reject) => { rejectStopped = reject })
  const stop = (error) => {
    controller.abort(error)
    rejectStopped(error)
  }
  const onAbort = () => stop(new ActionError('ABORTED', 'HTTP read cancelled'))
  const timer = setTimeout(() => stop(new ActionError('HTTP_TIMEOUT', `HTTP headers/body read exceeded ${timeout} ms`)), timeout)
  signal?.addEventListener('abort', onAbort, { once: true })
  const wait = (operation) => Promise.race([Promise.resolve().then(() => {
    cancelled(signal)
    if (controller.signal.aborted) throw controller.signal.reason
    return operation()
  }), stopped])
  try {
    if (signal?.aborted) onAbort()
    response = await wait(() => fetcher(url, {
      method: 'GET',
      headers: { Accept: 'text/html, text/plain, application/json, application/xml;q=0.9' },
      credentials: 'omit',
      redirect: 'follow',
      signal: controller.signal,
    }))
    if (!response || !Number.isInteger(response.status)) throw new ActionError('HTTP_RESPONSE_INVALID', 'Fetch did not return a valid response')
    if (response.status < 200 || response.status >= 300) throw new ActionError('HTTP_STATUS', `HTTP ${response.status}`)
    const mediaType = response.headers?.get?.('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (mediaType && !mediaType.startsWith('text/') && !/^application\/(?:json|xml|[\w.-]+\+(?:json|xml))$/.test(mediaType)) {
      throw new ActionError('HTTP_CONTENT_TYPE', 'Response must contain text, JSON, or XML')
    }
    const declared = response.headers?.get?.('content-length')
    if (declared !== null && declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
      throw new ActionError('SIZE_LIMIT', `HTTP response exceeds ${limit} bytes or has an invalid Content-Length`)
    }
    if (response.body === null) return { ok: true, url, status: response.status, content: '', bytes: 0 }
    if (typeof response.body?.getReader !== 'function') throw new ActionError('HTTP_RESPONSE_INVALID', 'A bounded readable response body is required')
    reader = response.body.getReader()
    const chunks = []
    let size = 0
    while (true) {
      const part = await wait(() => reader.read())
      if (part.done) break
      if (!(part.value instanceof Uint8Array)) throw new ActionError('HTTP_RESPONSE_INVALID', 'Unexpected HTTP body chunk')
      size += part.value.byteLength
      if (size > limit) throw new ActionError('SIZE_LIMIT', `HTTP response exceeds ${limit} bytes`)
      chunks.push(Buffer.from(part.value))
    }
    cancelled(signal)
    return { ok: true, url, status: response.status, content: decode(Buffer.concat(chunks, size)), bytes: size }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    controller.abort()
    try {
      const cleanup = reader ? reader.cancel() : response?.body?.cancel?.()
      Promise.resolve(cleanup).catch(() => {})
    } catch {}
  }
}

export function createLocalActions({ fetcher = globalThis.fetch, cwd = process.cwd(), fsRoots = null, confirm = null, shellEnv = null } = {}) {
  if (typeof fetcher !== 'function') throw new TypeError('fetcher must be a function')
  const directory = path.resolve(text(cwd, 'cwd'))
  const roots = Array.isArray(fsRoots) && fsRoots.length
    ? fsRoots.map((root) => path.resolve(text(root, 'fsRoots entry')))
    : null
  const allowed = (target) => !roots || roots.some((root) => {
    const relative = path.relative(root, target)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  })
  const assertAllowed = (target) => {
    if (!allowed(target)) throw new ActionError('PATH_NOT_ALLOWED', 'Path is outside the configured fsRoots allowlist')
  }
  const assertRealAllowed = async (target) => {
    const real = await realpath(target)
    assertAllowed(real)
    return real
  }
  // 允许 %VAR% / $env:VAR：用户和模型写 `$env:USERPROFILE\.gitconfig` 时不必知道真实用户名。
  const expandEnv = (value) => String(value)
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, name) => (Object.hasOwn(process.env, name) ? process.env[name] : whole))
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (whole, name) => (Object.hasOwn(process.env, name) ? process.env[name] : whole))
  // 只在字符串上展开；非字符串原样交给 text() 触发严格类型校验（不做隐式强转）
  const resolvePath = (value) => {
    const target = path.resolve(directory, text(typeof value === 'string' ? expandEnv(value) : value, 'path'))
    assertAllowed(target)
    return target
  }
  const action = (name, description, properties, required, operation) => ({
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    async execute(args = {}, options = {}) {
      let details = {}
      try {
        validateObject(args, Object.keys(properties), required)
        details = { ...(Object.hasOwn(args, 'path') ? { path: args.path } : {}), ...(name === 'shell_exec' && Object.hasOwn(args, 'cwd') ? { cwd: args.cwd } : {}) }
        validateObject(options, ['signal'])
        if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) throw new ActionError('INVALID_ARGUMENT', 'signal must be an AbortSignal')
        cancelled(options.signal)
        if (MUTATING.has(name) && typeof confirm === 'function') {
          const approved = await confirm({ name, arguments: { ...args } })
          if (approved !== true) throw new ActionError('APPROVAL_REQUIRED', 'Local mutation was not approved')
        }
        const outcome = await operation(args, options.signal)
        if (MUTATING.has(name)) audit('local-action', name, { ...details, ok: outcome?.ok !== false })
        return outcome
      } catch (error) {
        if (MUTATING.has(name)) audit('local-action', name, { ...details, ok: false, code: typeof error?.code === 'string' ? error.code : 'LOCAL_ACTION_FAILED' })
        return failed(error)
      }
    },
  })
  const filePath = { type: 'string', minLength: 1, description: 'Local path, absolute or relative to the configured cwd. Full filesystem access is authorized.' }
  return {
    file_list: action('file_list', 'List one local directory; no workspace root restriction unless fsRoots is configured.', {
      path: filePath,
      max: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum returned entries; default 300.' },
    }, [], async (args, signal) => {
      const target = Object.hasOwn(args, 'path') ? resolvePath(args.path) : directory
      const maximum = Object.hasOwn(args, 'max') ? integer(args.max, 'max', 1000) : 300
      assertAllowed(target)
      const display = await assertRealAllowed(target)
      cancelled(signal)
      const entries = []
      let truncated = false
      const listing = await opendir(display)
      try {
        while (true) {
          cancelled(signal)
          const entry = await listing.read()
          if (!entry) break
          if (entries.length === maximum) {
            truncated = true
            break
          }
          entries.push({ name: entry.name, type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other' })
        }
        cancelled(signal)
      } finally {
        await listing.close()
      }
      return { ok: true, path: display, entries, truncated }
    }),
    file_read: action('file_read', 'Read UTF-8 text, at most 2 MiB. Binary content and oversized files are rejected without truncation.', {
      path: filePath,
      max_bytes: { type: 'integer', minimum: 1, maximum: READ_LIMIT, description: 'Byte limit; default 2 MiB.' },
    }, ['path'], async (args, signal) => {
      const target = resolvePath(args.path)
      await assertRealAllowed(target)
      const limit = Object.hasOwn(args, 'max_bytes') ? integer(args.max_bytes, 'max_bytes', READ_LIMIT) : READ_LIMIT
      return { ok: true, path: target, ...await readText(target, limit, signal) }
    }),
    file_write: action('file_write', 'Atomically create or overwrite a UTF-8 text file, at most 8 MiB. Parent directories are created as needed.', {
      path: filePath,
      content: { type: 'string', description: 'Complete UTF-8 text, including an empty string if needed.' },
    }, ['path', 'content'], async (args, signal) => {
      const target = resolvePath(args.path)
      const parent = await realpath(path.dirname(target)).catch(() => null)
      if (parent) assertAllowed(parent)
      await realpath(target).then((real) => assertAllowed(real)).catch((error) => { if (error?.code !== 'ENOENT') throw error })
      const content = text(args.content, 'content', true)
      const bytes = Buffer.byteLength(content)
      if (bytes > WRITE_LIMIT) throw new ActionError('SIZE_LIMIT', `Content exceeds ${WRITE_LIMIT} bytes`)
      decode(Buffer.from(content))
      await atomicWrite(target, content, signal)
      return { ok: true, path: target, bytes }
    }),
    file_patch: action('file_patch', 'Atomically replace exactly one unique literal occurrence. Reject empty, missing, repeated, or unchanged patches; resulting UTF-8 file must be at most 8 MiB.', {
      path: filePath,
      old_text: { type: 'string', minLength: 1, description: 'Exact non-empty source text; must occur once, including overlapping matches.' },
      new_text: { type: 'string', description: 'Literal replacement text; empty text is allowed.' },
    }, ['path', 'old_text', 'new_text'], async (args, signal) => {
      const target = resolvePath(args.path)
      await assertRealAllowed(target)
      const before = text(args.old_text, 'old_text', true)
      const after = text(args.new_text, 'new_text', true)
      if (!before.length) throw new ActionError('INVALID_ARGUMENT', 'old_text must not be empty')
      if (before === after) throw new ActionError('PATCH_NO_CHANGE', 'Patch would not change the file')
      const original = await readText(target, WRITE_LIMIT, signal)
      const first = original.content.indexOf(before)
      if (first < 0) throw new ActionError('PATCH_NOT_FOUND', 'old_text was not found; file unchanged')
      if (original.content.indexOf(before, first + 1) >= 0) throw new ActionError('PATCH_NOT_UNIQUE', 'old_text is not unique; file unchanged')
      const bytes = original.bytes - Buffer.byteLength(before) + Buffer.byteLength(after)
      if (bytes > WRITE_LIMIT) throw new ActionError('SIZE_LIMIT', `Patched file exceeds ${WRITE_LIMIT} bytes; file unchanged`)
      const updated = original.content.slice(0, first) + after + original.content.slice(first + before.length)
      decode(Buffer.from(updated))
      await atomicWrite(target, updated, signal)
      return { ok: true, path: target, replacements: 1, bytes }
    }),
    shell_exec: action('shell_exec', 'Run PowerShell on Windows or sh elsewhere with a 60-second timeout and bounded output. Ambiguous failures must not be retried automatically.', {
      command: { type: 'string', minLength: 1, description: 'Non-empty shell command; executed once without retries.' },
      cwd: filePath,
      maxBuffer: { type: 'integer', minimum: 1, maximum: OUTPUT_LIMIT, description: 'Combined stdout/stderr byte limit; default 1 MiB.' },
    }, ['command'], async (args, signal) => {
      const command = text(args.command, 'command')
      const target = Object.hasOwn(args, 'cwd') ? resolvePath(args.cwd) : directory
      // cwd 不存在时留给 runShell 报 SPAWN_FAILED；这里只对已存在的真实路径检查白名单。
      const realTarget = await realpath(target).catch(() => null)
      if (realTarget) assertAllowed(realTarget)
      const maxBuffer = Object.hasOwn(args, 'maxBuffer') ? integer(args.maxBuffer, 'maxBuffer', OUTPUT_LIMIT) : OUTPUT_LIMIT
      return runShell(command, target, signal, maxBuffer, shellEnvironment(shellEnv))
    }),
    http_read: action('http_read', 'Read HTTP(S) webpage text with GET and no provider Cookie or credentials. This is not an interactive browser. Headers and body share a deadline; response size is bounded.', {
      url: { type: 'string', minLength: 1, description: 'Absolute HTTP(S) URL without embedded credentials.' },
      max_bytes: { type: 'integer', minimum: 1, maximum: READ_LIMIT, description: 'Response byte limit; default 2 MiB.' },
      timeout_ms: { type: 'integer', minimum: 1, maximum: TIMEOUT, description: 'Total headers/body timeout; default 60 seconds.' },
    }, ['url'], async (args, signal) => {
      const input = text(args.url, 'url')
      let url
      try { url = new URL(input) } catch { throw new ActionError('INVALID_URL', 'Expected an absolute HTTP(S) URL') }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[\x00-\x20\x7f]/.test(input)) {
        throw new ActionError('INVALID_URL', 'Expected an HTTP(S) URL without credentials or whitespace')
      }
      const limit = Object.hasOwn(args, 'max_bytes') ? integer(args.max_bytes, 'max_bytes', READ_LIMIT) : READ_LIMIT
      const timeout = Object.hasOwn(args, 'timeout_ms') ? integer(args.timeout_ms, 'timeout_ms', TIMEOUT) : TIMEOUT
      return httpText(fetcher, url.href, signal, limit, timeout)
    }),
  }
}
