import { randomUUID } from 'node:crypto'
import { LIMITS } from './constants.mjs'

export function ok(value) {
  return {
    text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  }
}

export function xsrfOf(credential) {
  return /(?:^|;\s*)TOK=([^;]+)/.exec(String(credential?.cookie ?? ''))?.[1] || ''
}

export function fail(message, code = 'ERROR', extra = {}) {
  return ok({ ok: false, error: { code, message }, ...extra })
}

export function tool(description, properties, required, execute) {
  return {
    description,
    args: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
    execute,
  }
}

export async function withTimeout(promise, ms, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function redactHeaders(headers) {
  const result = {}
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase()
    if (['authorization', 'cookie', 'set-cookie', 'x-api-key'].includes(lower)) {
      result[key] = '<redacted>'
    } else {
      result[key] = value
    }
  }
  return result
}

export function audit(namespace, action, details = {}) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    id: randomUUID(),
    namespace,
    action,
    details,
  })
  process.stderr.write(`${line}\n`)
}

export async function requestJson(fetcher, url, init = {}) {
  const doFetch = typeof fetcher === 'function' ? fetcher : globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('No fetch implementation available')
  const response = await withTimeout(
    doFetch(url, { ...init, headers: { 'User-Agent': init.userAgent || 'magpie-Document', ...(init.headers || {}) } }),
    init.timeoutMs || LIMITS.requestTimeoutMs,
    'Request timed out',
  )
  const text = await response.text()
  let body
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}: ${typeof body === 'string' ? body.slice(0, 500) : JSON.stringify(body).slice(0, 500)}`)
    error.status = response.status
    error.body = body
    error.headers = redactHeaders(Object.fromEntries(response.headers?.entries?.() || []))
    throw error
  }
  return body
}

export function parseJson(value, fallback = {}) {
  if (!value) return fallback
  try {
    return JSON.parse(String(value))
  } catch (error) {
    const parsed = JSON.parse(String(value))
    return parsed ?? fallback
  }
}
