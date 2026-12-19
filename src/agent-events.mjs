const STATUS_BY_CODE = new Map([[12100, 401], [11007, 400], [11607, 400], [11510, 404]])

function failure(message, status = 502, upstreamCode) {
  const error = new Error(message)
  error.status = status
  error.upstreamCode = upstreamCode
  return error
}

function messageOf(value, depth = 0) {
  if (depth > 6 || value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value !== 'object') return String(value)
  for (const field of ['message', 'msg', 'error', 'detail', 'reason']) {
    const message = messageOf(value[field], depth + 1)
    if (message) return message
  }
  return JSON.stringify(value)
}

function codeOf(value) {
  if (!value || typeof value !== 'object') return undefined
  const nested = value.error && typeof value.error === 'object' ? value.error : {}
  return [value.retcode, value.code, nested.retcode, nested.code].find((code) => code != null && code !== '' && Number(code) !== 0)
}

function statusOf(code, fallback = 502) {
  const numericCode = Number(code)
  return STATUS_BY_CODE.get(numericCode) ?? (Number.isInteger(numericCode) && numericCode >= 400 && numericCode <= 599 ? numericCode : fallback)
}

function checkError(value, httpStatus) {
  const code = codeOf(value)
  if (httpStatus || value?.type === 'RUN_ERROR' || code !== undefined || (value?.error != null && value.error !== false) || value?.success === false) {
    const status = httpStatus ?? statusOf(code, statusOf(value?.status))
    throw failure(messageOf(value) || (httpStatus ? `HTTP ${httpStatus}` : '上游运行失败'), status, code)
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw failure(`上游 JSON 无效: ${cause.message}`)
  }
}

function updateUsage(state, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('上游 usage 无效')
  const previous = state.usage
  const usage = { prompt_tokens: previous?.prompt_tokens ?? 0, completion_tokens: previous?.completion_tokens ?? 0 }
  let received = false
  for (const [source, target] of [['input_tokens', 'prompt_tokens'], ['output_tokens', 'completion_tokens'], ['total_tokens', 'total_tokens'], ['cached_read_tokens', 'cached_tokens']]) {
    if (value[source] == null) continue
    const amount = Number(value[source])
    if (!Number.isFinite(amount) || amount < 0 || typeof value[source] === 'boolean' || (typeof value[source] === 'string' && !value[source].trim())) throw failure(`上游 usage.${source} 无效`)
    usage[target] = amount
    received = true
  }
  if (!received) return
  const changedCounts = value.input_tokens != null || value.output_tokens != null
  usage.total_tokens ??= !changedCounts && previous?.total_tokens !== undefined ? previous.total_tokens : usage.prompt_tokens + usage.completion_tokens
  if (!Number.isFinite(usage.total_tokens)) throw failure('上游 usage.total_tokens 无效')
  if (usage.cached_tokens === undefined && previous?.cached_tokens !== undefined) usage.cached_tokens = previous.cached_tokens
  state.usage = usage
}

function applyEvent(state, event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw failure('上游事件必须为 JSON 对象')
  checkError(event)
  state.events.push(event)
  if (event.type === 'RUN_STARTED' && !state.finished) state.threadId = event.threadId ?? event.thread_id ?? state.threadId
  if (event.name === 'USAGE_UPDATE' && (event.type === 'CUSTOM' || event.type === undefined)) updateUsage(state, event.value)
  if (!state.finished) {
    if (['TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CHUNK', 'REASONING_MESSAGE_CONTENT', 'REASONING_MESSAGE_CHUNK'].includes(event.type)) {
      if (event.delta != null && typeof event.delta !== 'string') throw failure('上游事件 delta 必须为字符串')
      const field = event.type.startsWith('TEXT_') ? 'content' : 'reasoning'
      state[field] += event.delta ?? ''
      if (field === 'content') state.onText?.(state.content)
    }
    if (event.type === 'RUN_FINISHED') state.finished = true
  }
}

function createSseParser(state) {
  let pending = ''
  let cursor = 0
  let data = []
  const dispatch = () => {
    if (!data.length) return
    const payload = data.join('\n')
    data = []
    if (!payload.trim()) return
    if (payload.trim() === '[DONE]' || payload.trim() === '"[DONE]"') state.finished = true
    else applyEvent(state, parseJson(payload))
  }
  const line = (text) => {
    if (!text) return dispatch()
    const separator = text.indexOf(':')
    const field = separator < 0 ? text : text.slice(0, separator)
    if (field === 'data') {
      const value = separator < 0 ? '' : text.slice(separator + 1)
      data.push(value.startsWith(' ') ? value.slice(1) : value)
    }
  }
  return (text, eof = false) => {
    pending += text
    let start = 0
    for (; cursor < pending.length; cursor += 1) {
      const character = pending[cursor]
      if (character !== '\r' && character !== '\n') continue
      if (character === '\r' && cursor === pending.length - 1 && !eof) break
      line(pending.slice(start, cursor))
      if (character === '\r' && pending[cursor + 1] === '\n') cursor += 1
      start = cursor + 1
    }
    pending = pending.slice(start)
    cursor -= start
    if (eof) {
      if (pending) line(pending)
      pending = ''
      cursor = 0
      dispatch()
    }
  }
}

function applyJson(state, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw failure('上游响应必须为 JSON 对象')
  checkError(payload)
  if (payload.type) return applyEvent(state, payload)
  const body = payload.result ?? payload.data ?? payload
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure('上游 JSON 正文无效')
  checkError(body)
  state.threadId = body.threadId ?? body.thread_id ?? payload.threadId ?? payload.thread_id
  if (Array.isArray(body.events)) {
    for (const event of body.events) applyEvent(state, event)
  } else {
    const content = body.content ?? body.answer ?? body.text
    const reasoning = body.reasoning ?? body.reasoning_content
    if (content != null && typeof content !== 'string') throw failure('上游 JSON content 必须为字符串')
    if (reasoning != null && typeof reasoning !== 'string') throw failure('上游 JSON reasoning 必须为字符串')
    state.content = content ?? ''
    state.reasoning = reasoning ?? ''
    state.finished = body.finished === true
    state.onText?.(state.content)
  }
  if (body.usage) updateUsage(state, body.usage)
}

export async function collectAgentResponse(response, { signal, maxBytes = 8 * 1024 * 1024, onText } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('maxBytes 必须为非负安全整数')
  if (!response || typeof response !== 'object') throw failure('上游响应无效')
  const state = { content: '', reasoning: '', usage: null, threadId: undefined, finished: false, events: [], raw: '', onText: typeof onText === 'function' ? onText : undefined }
  const httpStatus = Number(response.status ?? 200)
  const httpError = httpStatus < 200 || httpStatus >= 300
  if (!response.body?.getReader) throw failure(httpError ? `HTTP ${httpStatus}` : '上游响应缺少正文', httpError ? httpStatus : 502)
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const contentType = response.headers?.get?.('content-type') ?? ''
  let mode = httpError ? 'http' : /text\/event-stream/i.test(contentType) ? 'sse' : /json/i.test(contentType) ? 'json' : undefined
  let pending = ''
  let bytes = 0
  let cancelled = false
  let abortReason
  let rejectRead
  const cancel = (reason) => {
    if (cancelled) return
    cancelled = true
    try {
      Promise.resolve(reader.cancel(reason)).catch(() => {})
    } catch {}
  }
  const onAbort = () => {
    abortReason = signal.reason instanceof Error ? signal.reason : new Error(messageOf(signal.reason) || 'The operation was aborted')
    if (signal.reason == null) abortReason.name = 'AbortError'
    cancel(abortReason)
    rejectRead?.(abortReason)
  }
  const parseSse = createSseParser(state)
  const consume = (text, eof = false) => {
    if (!mode) {
      pending += text
      const trimmed = pending.trimStart()
      if (!trimmed && !eof) return
      if (/^[\[{]/.test(trimmed)) mode = 'json'
      else if (/^(?::|(?:data|event|id|retry)(?::|\r|\n))/.test(trimmed)) mode = 'sse'
      else if (!eof && !/[\r\n]/.test(trimmed)) return
      else throw failure('上游响应不是 JSON 或 SSE')
      text = pending
      pending = ''
    }
    if (mode === 'sse') parseSse(text, eof)
    else pending += text
  }
  state.raw = ''
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (signal?.aborted) onAbort()
    while (true) {
      if (abortReason) throw abortReason
      const chunk = await new Promise((resolve, reject) => {
        rejectRead = reject
        Promise.resolve(reader.read()).then(resolve, reject)
      })
      rejectRead = undefined
      if (abortReason) throw abortReason
      if (chunk.done) break
      if (!(chunk.value instanceof Uint8Array)) throw failure('上游正文必须为字节流')
      bytes += chunk.value.byteLength
      if (bytes > maxBytes) throw failure(`上游响应超过 ${maxBytes} 字节上限`, 502, 'RESPONSE_TOO_LARGE')
      const decoded = decoder.decode(chunk.value, { stream: true })
      state.raw += decoded
      consume(decoded)
    }
    const tail = decoder.decode()
    state.raw += tail
    consume(tail, true)
    if (httpError) {
      let detail
      try { detail = JSON.parse(pending) } catch {}
      if (detail) checkError(detail, httpStatus)
      throw failure(pending.trim().slice(0, 512) || `HTTP ${httpStatus}`, httpStatus)
    }
    if (mode === 'json') applyJson(state, parseJson(pending))
    if (!state.content.trim() && !state.finished) throw failure('上游答案为空且没有完成标记')
    return state
  } catch (cause) {
    const error = abortReason ?? (cause instanceof Error ? cause : new Error(messageOf(cause)))
    if (!abortReason && error.status === undefined) error.status = 502
    cancel(error)
    throw error
  } finally {
    rejectRead = undefined
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
    // onText 只是本次收集的回调，不随状态对象外泄（状态会进会话缓存）。
    delete state.onText
  }
}
