import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { API_BASE, MODELS, PROVIDER, PROVIDER_NAME, USER_AGENT } from './constants.mjs'
import { collectAgentResponse } from './agent-events.mjs'
import { runAgent } from './agent-loop.mjs'
import { createLocalActions } from './local-actions.mjs'
import { createImageBridge } from './image-bridge.mjs'
import { withTimeout, xsrfOf } from './util.mjs'

const ICON = createRequire(import.meta.url)('../package.json').magpie.icon

function credentialOf(auth) {
  const raw = auth?.access ?? auth?.key ?? auth?.token
  if (!raw) return null
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(String(raw))
    if (parsed && typeof parsed === 'object' && parsed.cookie) return parsed
  } catch {}
  return { cookie: String(raw) }
}

function headersOf(credential) {
  return {
    accept: 'text/event-stream',
    origin: API_BASE,
    referer: `${API_BASE}/`,
    'user-agent': USER_AGENT,
    cookie: String(credential?.cookie ?? ''),
    'content-type': 'application/json',
    'x-xsrf-token': xsrfOf(credential),
  }
}

async function post(fetcher, path, body, credential, signal, onText) {
  const xsrf = xsrfOf(credential)
  if (!xsrf) throw Object.assign(new Error('登录 Cookie 缺少 TOK（XSRF）；请重新导入有效凭据'), { status: 401 })
  const url = new URL(path, API_BASE)
  url.searchParams.set('xsrf', xsrf)
  const fetcherImpl = typeof fetcher === 'function' ? fetcher : globalThis.fetch
  const response = await fetcherImpl(url, { method: 'POST', headers: headersOf(credential), body: JSON.stringify({ ...body, xsrf }), signal })
  if (!response.ok) {
    const raw = await withTimeout(response.text(), 10000, 'Upstream error body timed out')
    const error = new Error(`官网 HTTP ${response.status}: ${raw.slice(0, 300)}`)
    error.status = response.status
    throw error
  }
  if (path.includes('/vipcenter/')) {
    const payload = await response.json()
    if (payload.retcode !== undefined && Number(payload.retcode) !== 0) throw Object.assign(new Error(payload.msg || '额度读取失败'), { status: Number(payload.retcode) === 12100 ? 401 : 502 })
    return payload.result ?? {}
  }
  return collectAgentResponse(response, { signal, onText })
}

function chatBody(prompt, model) {
  const id = model === 'hy4-flash-free' ? 'auto' : String(model || 'hy4-flash-free').split('/').pop()
  const body = {
    thread_id: '',
    messages: [{ role: 'user', content_parts: [{ type: 'text', text: prompt }] }],
    contexts: [{ channel: 'home', params: JSON.stringify({ channel: 'home', fileId: '' }) }],
    model: { model_id: Object.hasOwn(MODELS, id) || id === 'auto' ? id : MODELS['hy4-flash-free'].api.id },
  }
  return body
}

function completion(model, payload) {
  const message = { role: 'assistant', content: payload.content }
  if (payload.reasoning) message.reasoning_content = payload.reasoning
  return { id: `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`, object: 'chat.completion', model, choices: [{ index: 0, message, finish_reason: 'stop' }], usage: payload.usage }
}

function streamResponse(model, payload) {
  const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
  const frame = (data) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, ...data })}\n\n`
  const body = []
  body.push(frame({ choices: [{ index: 0, delta: { role: 'assistant', ...(payload.reasoning ? { reasoning_content: payload.reasoning } : {}), ...(payload.content ? { content: payload.content } : {}) }, finish_reason: null }] }))
  body.push(frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
  body.push(frame({ choices: [], ...(payload.usage ? { usage: payload.usage } : {}) }))
  body.push('data: [DONE]\n\n')
  return new Response(body.join(''), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

// 有界安全窗口流式输出：前 256 字符先扣住，避免上游在正文后报错时把半截内容当成功；
// 超过窗口才逐段发送。窗口内就结束的短答复走缓冲 SSE，保持错误状态码仍可返回。
const STREAM_SAFE_WINDOW = 256

function createSseWriter(model) {
  const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
  const encoder = new TextEncoder()
  let controller
  let closed = false
  let started = false
  let startSettled = false
  let sent = ''
  let pending = ''
  let settleStart
  const startedPromise = new Promise((resolve) => { settleStart = resolve })
  const stream = new ReadableStream({
    start(value) { controller = value },
    cancel() { closed = true },
  })
  const frame = (data) => encoder.encode(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, ...data })}\n\n`)
  const enqueue = (data) => {
    if (!closed) controller.enqueue(frame(data))
  }
  const settle = (value) => {
    if (startSettled) return
    startSettled = true
    settleStart(value)
  }
  const begin = (content) => {
    if (started) return
    started = true
    enqueue({ choices: [{ index: 0, delta: { role: 'assistant', ...(content ? { content } : {}) }, finish_reason: null }] })
    settle({ stream })
  }
  const emit = (content) => {
    if (!content) return
    if (!started) begin(content)
    else enqueue({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })
  }
  return {
    started: startedPromise,
    response() { return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } }) },
    write(text) {
      if (closed) return
      const full = String(text ?? '')
      if (!full) return
      const delta = full.startsWith(sent) ? full.slice(sent.length) : full
      sent = full
      if (!delta) return
      pending += delta
      if (pending.length < STREAM_SAFE_WINDOW) return
      const chunk = pending
      pending = ''
      emit(chunk)
    },
    finish(payload) {
      if (closed) {
        settle({ done: payload })
        return
      }
      if (!started) {
        // 短答复 / 本机任务：不提前开流，交回缓冲 SSE，错误状态码仍能保持。
        closed = true
        try { controller.close() } catch {}
        settle({ done: payload })
        return
      }
      if (pending) {
        const chunk = pending
        pending = ''
        emit(chunk)
      }
      enqueue({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      if (payload.usage) enqueue({ choices: [], usage: payload.usage })
      enqueue('[DONE]')
      closed = true
      try { controller.close() } catch {}
    },
    fail(error) {
      if (closed) {
        settle({ error })
        return
      }
      if (!started) {
        closed = true
        try { controller.close() } catch {}
        settle({ error })
        return
      }
      enqueue({ error: { message: error?.message || '官网请求失败', ...(error?.upstreamCode ? { code: error.upstreamCode } : {}) } })
      closed = true
      try { controller.close() } catch {}
    },
  }
}

function responseForError(error) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502
  return new Response(JSON.stringify({ error: { message: error?.message || '官网请求失败', ...(error?.upstreamCode ? { code: error.upstreamCode } : {}) } }), { status, headers: { 'content-type': 'application/json' } })
}

function stripModel(error) {
  if (error?.name === 'AbortError') return Object.assign(new Error('请求已取消'), { status: 499 })
  if (error?.name === 'TimeoutError') return Object.assign(new Error('请求超时，未自动重试'), { status: 504 })
  if (error?.status) return error
  return Object.assign(new Error(error?.message || String(error), { cause: error }), { status: 502 })
}

export function createTdocsProvider({ fetcher, options = {} } = {}) {
  const base = String(options.api || API_BASE).replace(/\/+$/, '')
  const cwd = options.cwd || process.cwd()
  const actions = createLocalActions({ fetcher, cwd, fsRoots: options.fsRoots, confirm: options.confirm, shellEnv: options.shellEnv })
  const imageBridge = createImageBridge({ fetcher })
  const sessions = new Map()
  const sessionLocks = new Map()
  const maxTurns = Number.isInteger(options.maxTurns) && options.maxTurns > 0 && options.maxTurns <= 24 ? options.maxTurns : 8
  const singleTurnReuse = options.singleTurnReuse === true
  const withSessionLock = (key, fn) => {
    const previous = sessionLocks.get(key) || Promise.resolve()
    const run = previous.then(() => fn())
    const guarded = run.catch(() => {})
    sessionLocks.set(key, guarded)
    return run.finally(() => {
      if (sessionLocks.get(key) === guarded) sessionLocks.delete(key)
    })
  }
  return {
    provider: PROVIDER,
    name: PROVIDER_NAME,
    website: base,
    icon: ICON,
    models: () => MODELS,
    methods: [{
      type: 'api',
      label: 'Cookie JSON',
      labels: { zh: 'Cookie / Cookie JSON' },
      placeholder: '{"cookie":"TOK=...","uid":"..."}',
      keyAsked: true,
      async authorize(inputs = {}) {
        const raw = String(inputs?.key || inputs?.token || '').trim()
        if (!raw) throw new Error('Cookie JSON is required')
        const parsed = raw.startsWith('{') ? JSON.parse(raw) : { cookie: raw }
        if (!parsed?.cookie || !xsrfOf(parsed)) throw new Error('cookie 缺少 TOK=；请导入完整登录 Cookie')
        return { type: 'api', access: JSON.stringify(parsed), accountId: String(parsed.uid || parsed.accountId || '腾讯文档') }
      },
    }],
    async usage(getAuth) {
      const credential = credentialOf(await getAuth())
      if (!credential) return { error: '腾讯文档未登录' }
      try {
        const value = await post(fetcher, '/v2/vipcenter/aitoken/get-v2', {}, credential, AbortSignal.timeout(20000))
        const windows = []
        const amount = (display) => {
          const parsed = Number(String(display ?? '').replace(/[^\d.-]/g, ''))
          return String(display ?? '').trim() && Number.isFinite(parsed) ? parsed : undefined
        }
        for (const [name, wallet] of [['会员积分', value.documentIdentity], ['扩容包积分', value.documentPurchased], ['任务积分', value.documentTask]]) {
          const balance = amount(wallet?.remainingDisplay)
          if (balance === undefined) continue
          const grant = amount(wallet?.cycleGrantDisplay)
          const window = { name, balance, display: String(wallet.remainingDisplay) }
          if (grant !== undefined && grant > 0) Object.assign(window, { limit: grant, remaining: balance, used: Math.max(0, grant - balance) })
          windows.push(window)
        }
        const total = amount(value.combinedBalanceAvailable ? value.combinedRemainingDisplay : value.documentRemainingDisplay)
        return { windows, plan: ['', '免费版', '文档会员', '文档超级会员', '文档超级会员Plus'][value.documentVipLevel] || '', ...(total === undefined ? {} : { balance: String(total), remaining: total }) }
      } catch (error) {
        return { error: error.message }
      }
    },
    async loader(getAuth) {
      const send = async (credential, body, signal, onText) => {
        const raw = await post(fetcher, '/api/v6/agentgateway/chat', body, credential, signal, onText)
        return { ...raw, raw: undefined }
      }
      return {
        baseURL: base,
        apiKey: 'no-auth',
        async fetch(input, init = {}) {
          const request = input instanceof Request && Object.keys(init).length === 0 ? input : new Request(input, init)
          const url = new URL(request.url)
          if (url.pathname.endsWith('/models')) return new Response(JSON.stringify({ object: 'list', data: Object.values(MODELS) }), { status: 200, headers: { 'content-type': 'application/json' } })
          if (!url.pathname.endsWith('/chat/completions')) return new Response(JSON.stringify({ error: { message: `Unsupported endpoint: ${url.pathname}` } }), { status: 404, headers: { 'content-type': 'application/json' } })
          const signal = AbortSignal.any([request.signal, AbortSignal.timeout(180000)])
          try {
            const credential = credentialOf(await getAuth())
            if (!credential || !xsrfOf(credential)) throw Object.assign(new Error('腾讯文档未登录或缺少 XSRF，请重新导入凭据'), { status: 401 })
            const body = await request.json()
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 })
            if (body.tool_choice === 'required' || (body.tool_choice && typeof body.tool_choice === 'object')) throw Object.assign(new Error('此 provider 不支持客户端工具协议；本机操作由插件内部执行'), { status: 400 })
            const requestedModel = String(body.model || 'hy4-flash-free').split('/').pop()
            const model = requestedModel === 'auto' ? 'hy4-flash-free' : requestedModel
            if (!Object.hasOwn(MODELS, model)) throw Object.assign(new Error('未知模型，未发送上游请求'), { status: 404 })
            const messages = await imageBridge.inline(body.messages, { credential, signal })
            const session = String(request.headers.get('x-document-session-id') || request.headers.get('x-session-id') || request.headers.get('x-conversation-id') || '').trim()
            const identity = createHash('sha256').update(String(credential.cookie)).digest('hex')
            const conversationFingerprint = createHash('sha256').update(JSON.stringify(messages.slice(0, -1))).digest('hex')
            const sessionKey = `${identity}:${model}:${session || conversationFingerprint}`
            const writer = body.stream === false ? null : createSseWriter(model)
            const runner = async () => {
              const previous = sessionKey ? sessions.get(sessionKey) : null
              const turn = async (prompt, threadId, onTextChunk) => {
                const payload = chatBody(prompt, model)
                payload.thread_id = threadId
                const result = await send(credential, payload, signal, onTextChunk)
                const usedServerTool = result.events?.some((event) => event.type === 'TOOL_CALL_START') === true
                return { ...result, usedServerTool }
              }
              try {
                const result = await runAgent({ turn, messages, previous, actions, cwd, signal, maxTurns, singleTurnReuse: singleTurnReuse || Boolean(session), onText: writer ? writer.write.bind(writer) : undefined })
                if (sessionKey) {
                  sessions.delete(sessionKey)
                  sessions.set(sessionKey, { threadId: result.threadId, messages: result.messages })
                  while (sessions.size > 128) sessions.delete(sessions.keys().next().value)
                }
                if (writer) writer.finish(result)
                return { ok: true, result }
              } catch (error) {
                const mapped = stripModel(error)
                if (writer) writer.fail(mapped)
                return { ok: false, error: mapped }
              }
            }
            const task = sessionKey ? withSessionLock(sessionKey, runner) : runner()
            if (writer) {
              const start = await writer.started
              if (start.stream) return writer.response()
              if (start.error) return responseForError(start.error)
              const outcome = await task
              return outcome.ok ? streamResponse(model, outcome.result) : responseForError(outcome.error)
            }
            const outcome = await task
            return outcome.ok ? new Response(JSON.stringify(completion(model, outcome.result)), { status: 200, headers: { 'content-type': 'application/json' } }) : responseForError(outcome.error)
          } catch (error) {
            return responseForError(stripModel(error))
          }
        },
      }
    },
  }
}
