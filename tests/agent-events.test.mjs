import assert from 'node:assert/strict'
import test from 'node:test'
import { collectAgentResponse } from '../src/agent-events.mjs'

const encoder = new TextEncoder()
const event = (payload) => `data: ${JSON.stringify(payload)}\n\n`
const jsonResponse = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
const sseResponse = (body) => new Response(body, { headers: { 'content-type': 'text/event-stream' } })

function controlledResponse(contentType = 'text/event-stream', cancellation = () => {}) {
  let controller
  const response = new Response(new ReadableStream({
    start(value) { controller = value },
    cancel(reason) { cancellation(reason) },
  }), { headers: { 'content-type': contentType } })
  return { response, send: (value) => controller.enqueue(encoder.encode(value)), close: () => controller.close() }
}

test('collects content/reasoning variants, thread id and completion, ignores late deltas', async () => {
  const result = await collectAgentResponse(sseResponse([
    { type: 'RUN_STARTED', threadId: 'thread-1' },
    { type: 'REASONING_MESSAGE_CONTENT', delta: '先' },
    { type: 'REASONING_MESSAGE_CHUNK', delta: '检查' },
    { type: 'TEXT_MESSAGE_CONTENT', delta: ' 你好' },
    { type: 'TEXT_MESSAGE_CHUNK', delta: '世界😀\n' },
    { type: 'RUN_FINISHED', finish: 'stop' },
    { type: 'TEXT_MESSAGE_CONTENT', delta: 'late' },
    { type: 'REASONING_MESSAGE_CONTENT', delta: 'late' },
  ].map(event).join('')))
  assert.deepEqual({ ...result, events: undefined, raw: undefined }, { content: ' 你好世界😀\n', reasoning: '先检查', usage: null, threadId: 'thread-1', finished: true, events: undefined, raw: undefined })
})

test('SSE parses one-byte UTF8 chunks, CRLF/CR/LF, multiline data and EOF tail', async () => {
  const bytes = encoder.encode(': heartbeat\r\nevent: message\r\ndata: {"type":"RUN_STARTED","thread_id":"线程"}\r\n\r\ndata:{"type":"TEXT_MESSAGE_CHUNK",\rdata: "delta":"你好😀"}\r\rdata: {"type":"RUN_FINISHED"}')
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
  const parsed = await collectAgentResponse(response)
  assert.deepEqual({ ...parsed, events: undefined, raw: undefined }, { content: '你好😀', reasoning: '', usage: null, threadId: '线程', finished: true, events: undefined, raw: undefined })
})

test('[DONE] freezes late content while accepting usage and explicit zero totals', async () => {
  const result = await collectAgentResponse(sseResponse(event({ type: 'TEXT_MESSAGE_CONTENT', delta: 'ok' }) + 'data: [DONE]\r\n\r\n' + event({ type: 'TEXT_MESSAGE_CHUNK', delta: 'late' }) + event({ type: 'CUSTOM', name: 'USAGE_UPDATE', value: { input_tokens: 12, output_tokens: 8, cached_read_tokens: 3, used: 99 } }) + event({ type: 'CUSTOM', name: 'USAGE_UPDATE', value: { total_tokens: 0 } })))
  assert.equal(result.content, 'ok')
  assert.equal(result.finished, true)
  assert.deepEqual(result.usage, { prompt_tokens: 12, completion_tokens: 8, total_tokens: 0, cached_tokens: 3 })
})

test('usage uses input plus output, updates partial counts, and ignores credits used', async () => {
  const result = await collectAgentResponse(sseResponse(event({ type: 'RUN_FINISHED' }) + event({ type: 'CUSTOM', name: 'USAGE_UPDATE', value: { input_tokens: '5', output_tokens: 2, used: 99 } }) + event({ type: 'CUSTOM', name: 'USAGE_UPDATE', value: { output_tokens: 4, cached_read_tokens: 0 } })))
  assert.deepEqual(result.usage, { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9, cached_tokens: 0 })
  const credits = await collectAgentResponse(sseResponse(event({ type: 'RUN_FINISHED' }) + event({ type: 'CUSTOM', name: 'USAGE_UPDATE', value: { used: 200 } })))
  assert.equal(credits.usage, null)
})

test('maps JSON retcode and SSE error codes; keeps original numeric/string upstreamCode', async () => {
  for (const [code, status] of [[12100, 401], [11007, 400], [11607, 400], [11510, 404], [99999, 502], [429, 429], [503, 503]]) {
    for (const raw of [code, String(code)]) {
      for (const response of [jsonResponse({ retcode: raw, msg: '失败' }), sseResponse(event({ type: 'RUN_ERROR', code: raw, message: { detail: '失败' } }))]) {
        await assert.rejects(collectAgentResponse(response), (error) => error instanceof Error && error.status === status && error.upstreamCode === raw && error.message === '失败')
      }
    }
  }
  await assert.rejects(collectAgentResponse(sseResponse(event({ type: 'RUN_ERROR', error: { retcode: 11510, message: 'missing' } }))), { status: 404, upstreamCode: 11510, message: 'missing' })
  await assert.rejects(collectAgentResponse(sseResponse(event({ type: 'RUN_ERROR', retcode: 11607, error: { message: 'invalid' } }))), { status: 400, upstreamCode: 11607 })
  await assert.rejects(collectAgentResponse(sseResponse(event({ type: 'RUN_ERROR', error: { detail: { reason: 'nested' } } }))), { status: 502, message: 'nested' })
})

test('preserves HTTP error status and extracts object errors without coercing objects', async () => {
  for (const status of [400, 401, 403, 404, 429, 500, 503]) {
    await assert.rejects(collectAgentResponse(jsonResponse({ error: { code: 'vendor_failure', message: 'server failed' } }, status)), { status, upstreamCode: 'vendor_failure', message: 'server failed' })
    await assert.rejects(collectAgentResponse(new Response('plain failure', { status })), { status, message: 'plain failure' })
  }
  await assert.rejects(collectAgentResponse(jsonResponse({ retcode: 12100, msg: 'limited' }, 429)), { status: 429, upstreamCode: 12100 })
})

test('accepts JSON retcode zero, JSON events and nested errors', async () => {
  const jsonResult = await collectAgentResponse(jsonResponse({ retcode: '0', result: { thread_id: 'json-thread', content: 'answer', reasoning: 'thought', finished: true } }))
  assert.deepEqual({ ...jsonResult, events: undefined, raw: undefined }, { content: 'answer', reasoning: 'thought', usage: null, threadId: 'json-thread', finished: true, events: undefined, raw: undefined })
  const events = await collectAgentResponse(jsonResponse({ retcode: 0, data: { events: [{ type: 'RUN_STARTED', thread_id: 'json-run' }, { type: 'TEXT_MESSAGE_CONTENT', delta: 'yes' }, { type: 'RUN_FINISHED' }, { type: 'TEXT_MESSAGE_CHUNK', delta: 'late' }] } }))
  assert.equal(events.content, 'yes')
  assert.equal(events.threadId, 'json-run')
  await assert.rejects(collectAgentResponse(jsonResponse({ error: { code: 11007, message: { detail: 'invalid' } } })), { status: 400, upstreamCode: 11007, message: 'invalid' })
})

test('malformed JSON/SSE fails explicitly even after answer or completion', async () => {
  for (const prefix of ['', event({ type: 'TEXT_MESSAGE_CONTENT', delta: 'partial' }), event({ type: 'RUN_FINISHED' }), 'data: [DONE]\n\n']) {
    await assert.rejects(collectAgentResponse(sseResponse(prefix + 'data: {broken')), { status: 502 })
  }
  for (const body of ['{"retcode":', 'null', '[]', '"text"']) {
    await assert.rejects(collectAgentResponse(new Response(body, { headers: { 'content-type': 'application/json' } })), { status: 502 })
  }
  await assert.rejects(collectAgentResponse(sseResponse('data: []\n\n')), { status: 502 })
})

test('empty and whitespace answers fail without completion, including reasoning-only streams', async () => {
  for (const response of [sseResponse(''), sseResponse(': heartbeat\n\n'), sseResponse(event({ type: 'TEXT_MESSAGE_CONTENT', delta: '  \n' })), sseResponse(event({ type: 'REASONING_MESSAGE_CONTENT', delta: 'thought' })), jsonResponse({ retcode: 0 })]) {
    await assert.rejects(collectAgentResponse(response), { status: 502 })
  }
  assert.equal((await collectAgentResponse(sseResponse(event({ type: 'RUN_FINISHED' })))).finished, true)
  assert.equal((await collectAgentResponse(sseResponse('data: [DONE]'))).finished, true)
  assert.equal((await collectAgentResponse(sseResponse(event({ type: 'TEXT_MESSAGE_CONTENT', delta: 'partial' })))).finished, false)
})

test('detects SSE without content type and rejects invalid UTF8', async () => {
  const result = await collectAgentResponse(new Response(event({ type: 'TEXT_MESSAGE_CHUNK', delta: 'ok' })))
  assert.equal(result.content, 'ok')
  await assert.rejects(collectAgentResponse(sseResponse(Uint8Array.of(0xff))), { status: 502 })
})

test('limits bytes at exact UTF8 boundary and cancels an open stream when oversized', async () => {
  const body = event({ type: 'TEXT_MESSAGE_CONTENT', delta: '你好' })
  const length = encoder.encode(body).byteLength
  assert.equal((await collectAgentResponse(sseResponse(body), { maxBytes: length })).content, '你好')
  let cancellation
  const controlled = controlledResponse('text/event-stream', (reason) => { cancellation = reason })
  controlled.send(body)
  await assert.rejects(collectAgentResponse(controlled.response, { maxBytes: length - 1 }), { status: 502, upstreamCode: 'RESPONSE_TOO_LARGE' })
  assert.equal(cancellation?.upstreamCode, 'RESPONSE_TOO_LARGE')
  await assert.rejects(collectAgentResponse(jsonResponse({ content: 'answer' }), { maxBytes: 1 }), { status: 502 })
  await assert.rejects(collectAgentResponse(sseResponse(''), { maxBytes: -1 }), RangeError)
})

test('SSE runtime errors cancel immediately without waiting for EOF', async () => {
  for (const [body, status] of [[event({ type: 'RUN_ERROR', code: 12100, message: 'expired' }), 401], ['data: {broken\n\n', 502]]) {
    let cancelled = false
    const controlled = controlledResponse('text/event-stream', () => { cancelled = true })
    controlled.send(body)
    await assert.rejects(collectAgentResponse(controlled.response), { status })
    assert.equal(cancelled, true)
  }
})

test('abort before reading cancels the reader and preserves Error reason', async () => {
  const controller = new AbortController()
  const reason = new Error('caller timeout')
  controller.abort(reason)
  let cancellation
  const controlled = controlledResponse('text/event-stream', (error) => { cancellation = error })
  await assert.rejects(collectAgentResponse(controlled.response, { signal: controller.signal }), (error) => error === reason)
  assert.equal(cancellation, reason)
  assert.equal(controlled.response.body.locked, false)
})

test('abort during pending read cancels even when cancellation never settles', async () => {
  const controller = new AbortController()
  let cancelled = false
  let startRead
  const reading = new Promise((resolve) => { startRead = resolve })
  const response = new Response(new ReadableStream({
    pull() { startRead() },
    cancel() { cancelled = true; return new Promise(() => {}) },
  }), { headers: { 'content-type': 'text/event-stream' } })
  const pending = collectAgentResponse(response, { signal: controller.signal })
  await reading
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelled, true)
  assert.equal(response.body.locked, false)
})

test('caller abort after partial content does not return a successful partial answer', async () => {
  const controller = new AbortController()
  let cancelled = false
  const controlled = controlledResponse('text/event-stream', () => { cancelled = true })
  controlled.send(event({ type: 'TEXT_MESSAGE_CONTENT', delta: 'partial' }))
  const pending = collectAgentResponse(controlled.response, { signal: controller.signal })
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort(new Error('cancelled by caller'))
  await assert.rejects(pending, { message: 'cancelled by caller' })
  assert.equal(cancelled, true)
})

test('stream transport failure does not return successful content', async () => {
  const reason = new Error('socket disconnected')
  const response = new Response(new ReadableStream({ start(controller) { controller.error(reason) } }))
  await assert.rejects(collectAgentResponse(response), (error) => error === reason && error.status === 502)
})

test('default 8 MiB cap applies to HTTP error bodies and incomplete SSE data', async () => {
  const oversized = new Uint8Array(8 * 1024 * 1024 + 1)
  for (const response of [sseResponse(oversized), new Response(oversized, { status: 429 })]) {
    await assert.rejects(collectAgentResponse(response), { status: 502, upstreamCode: 'RESPONSE_TOO_LARGE' })
  }
})

test('explicit usage totals survive cache-only updates and invalid usage fails', async () => {
  const result = await collectAgentResponse(sseResponse(event({ type: 'RUN_FINISHED' }) + event({ type: 'CUSTOM', name: 'USAGE_UPDATE', value: { input_tokens: 5, output_tokens: 2, total_tokens: 30 } }) + event({ type: 'CUSTOM', name: 'USAGE_UPDATE', value: { cached_read_tokens: 4 } })))
  assert.deepEqual(result.usage, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 30, cached_tokens: 4 })
  for (const value of [null, 'invalid', { input_tokens: -1 }, { output_tokens: 'oops' }, { total_tokens: ' ' }, { cached_read_tokens: true }, { input_tokens: 1e308, output_tokens: 1e308 }]) {
    await assert.rejects(collectAgentResponse(sseResponse(event({ type: 'RUN_FINISHED' }) + event({ type: 'CUSTOM', name: 'USAGE_UPDATE', value }))), { status: 502 })
  }
})

test('RUN_FINISHED accepts trailing usage and detects a later explicit upstream error', async () => {
  const result = await collectAgentResponse(sseResponse(event({ type: 'RUN_FINISHED' }) + event({ type: 'CUSTOM', name: 'USAGE_UPDATE', value: { input_tokens: 2, output_tokens: 1 } })))
  assert.deepEqual(result.usage, { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 })
  await assert.rejects(collectAgentResponse(sseResponse(event({ type: 'RUN_FINISHED' }) + event({ type: 'RUN_ERROR', retcode: 88888, error: { message: 'late error' } }))), { status: 502, upstreamCode: 88888, message: 'late error' })
})
