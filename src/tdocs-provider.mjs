import { randomUUID } from 'node:crypto'
import { API_BASE, MODELS, PROVIDER, PROVIDER_NAME, USER_AGENT } from './constants.mjs'
import { parseJson } from './util.mjs'

const ICON = ['data', 'image/svg+xml'].join(':') + ',' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1E7BFF"/><path d="M18 19h28v7H25v8h18v7H25v11h-7z" fill="white"/></svg>',
)

function credentialOf(auth) {
  const raw = auth?.access ?? auth?.key ?? auth?.token ?? auth?.accessToken
  if (!raw) return null
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(String(raw))
    if (parsed && typeof parsed === 'object' && parsed.cookie) return parsed
  } catch {}
  return { cookie: String(raw) }
}

function xsrfOf(credential) {
  return /(?:^|;\s*)TOK=([^;]+)/.exec(String(credential?.cookie ?? ''))?.[1] || ''
}

function headersOf(credential) {
  return {
    accept: 'application/json, text/plain, text/event-stream',
    origin: API_BASE,
    referer: `${API_BASE}/`,
    'user-agent': USER_AGENT,
    cookie: String(credential?.cookie ?? ''),
    'content-type': 'application/json',
    'x-xsrf-token': xsrfOf(credential),
  }
}

async function post(fetcher, path, body, credential, signal) {
  const xsrf = xsrfOf(credential)
  const url = new URL(path, API_BASE)
  url.searchParams.set('xsrf', xsrf)
  const doFetch = typeof fetcher === 'function' ? fetcher : globalThis.fetch
  return doFetch(url, {
    method: 'POST',
    headers: headersOf(credential),
    body: JSON.stringify({ ...body, xsrf }),
    signal,
  })
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((part) => part?.text || '').join('')
  return String(content ?? '')
}

function promptOf(messages) {
  const list = Array.isArray(messages) ? messages : []
  const systems = list.filter((message) => message.role === 'system').map((message) => textOfContent(message.content))
  const lastUser = [...list].reverse().find((message) => message.role === 'user')
  const user = textOfContent(lastUser?.content)
  return [systems.length ? `System: ${systems.join('\n\n')}` : '', user].filter(Boolean).join('\n\n')
}

function chatBody(prompt, model) {
  const id = String(model ?? '').split('/').pop()
  const body = {
    thread_id: '',
    messages: [{ role: 'user', content_parts: [{ type: 'text', text: prompt }] }],
    contexts: [{ channel: 'home', params: JSON.stringify({ channel: 'home', fileId: '' }) }],
  }
  if (MODELS[id]) body.model = { model_id: id === 'hy4-flash-free' ? 'auto' : id }
  return body
}

function parseEvents(text) {
  let content = ''
  let reasoning = ''
  let usage = null
  let error = ''
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const raw = line.slice(5).trim()
    if (!raw || raw === '[DONE]') continue
    let event
    try {
      event = JSON.parse(raw)
    } catch {
      continue
    }
    if (event.type === 'TEXT_MESSAGE_CONTENT' || event.type === 'TEXT_MESSAGE_CHUNK') content += String(event.delta ?? '')
    else if (event.type === 'REASONING_MESSAGE_CONTENT' || event.type === 'REASONING_MESSAGE_CHUNK') reasoning += String(event.delta ?? '')
    else if (event.type === 'RUN_ERROR') error = String(event.message ?? event.error ?? '上游运行失败')
    else if (event.name === 'USAGE_UPDATE' && event.value) {
      usage = {
        prompt_tokens: Number(event.value.input_tokens ?? 0),
        completion_tokens: Number(event.value.output_tokens ?? 0),
        total_tokens: Number(event.value.used ?? 0),
      }
    }
  }
  return { content, reasoning, usage, error }
}

function completion(model, { content, reasoning, usage }) {
  const message = { role: 'assistant', content }
  if (reasoning) message.reasoning_content = reasoning
  return {
    id: `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: String(model ?? 'hy4-flash-free'),
    choices: [{ index: 0, message, finish_reason: 'stop' }],
    usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

function streamResponse(model, payload) {
  const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
  const chunk = (delta, finishReason = null) => `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: String(model ?? 'hy4-flash-free'),
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
  let body = ''
  if (payload.reasoning) body += chunk({ reasoning_content: payload.reasoning })
  if (payload.content) body += chunk({ content: payload.content })
  body += chunk({}, 'stop')
  if (payload.usage) {
    body += `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: String(model ?? 'hy4-flash-free'), choices: [], usage: payload.usage })}\n\n`
  }
  body += 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

export function createTdocsProvider({ fetcher, options = {} } = {}) {
  const base = String(options.api || API_BASE).replace(/\/+$/, '')
  return {
    provider: PROVIDER,
    name: PROVIDER_NAME,
    website: API_BASE,
    icon: ICON,
    models: () => MODELS,
    methods: [
      {
        type: 'oauth',
        label: 'Browser sign-in',
        labels: { zh: '浏览器登录' },
        async authorize(_inputs, opts = {}) {
          return {
            url: `${API_BASE}/desktop`,
            method: 'code',
            opened: false,
            instructions: opts?.noOpen
              ? 'Open this link, sign in, then paste the full cookie JSON here.'
              : 'Magpie opens the Tencent Docs sign-in page. After signing in, paste the cookie JSON from the existing TDocs plugin.',
            async callback(value) {
              const raw = String(value ?? '').trim()
              if (!raw) return { type: 'failed', error: 'No credential was provided.' }
              try {
                const parsed = JSON.parse(raw)
                if (!parsed?.cookie) throw new Error('cookie is missing')
                return { type: 'success', access: JSON.stringify(parsed), accountId: parsed.uid || 'Tencent Docs' }
              } catch {
                if (raw.includes('=')) return { type: 'success', access: JSON.stringify({ cookie: raw }), accountId: 'Tencent Docs' }
                return { type: 'failed', error: 'Paste cookie JSON or a cookie string containing TOK=.' }
              }
            },
          }
        },
      },
      {
        type: 'api',
        label: 'Cookie JSON',
        labels: { zh: 'Cookie / Cookie JSON' },
        placeholder: '{"cookie":"TOK=...","uid":"...","uidKey":"..."}',
        keyAsked: true,
        async authorize(inputs = {}) {
          const raw = String(inputs?.key || inputs?.token || '').trim()
          if (!raw) throw new Error('Cookie JSON is required')
          if (raw.includes('=') && !raw.startsWith('{')) return { type: 'api', access: JSON.stringify({ cookie: raw }), accountId: 'Tencent Docs' }
          const parsed = JSON.parse(raw)
          if (!parsed?.cookie) throw new Error('cookie is missing')
          return { type: 'api', access: JSON.stringify(parsed), accountId: parsed.uid || 'Tencent Docs' }
        },
      },
    ],
    async refresh(auth) {
      return auth && typeof auth === 'object' ? { ...auth } : auth
    },
    async usage(getAuth) {
      const auth = await getAuth()
      const credential = credentialOf(auth)
      if (!credential) return { error: '腾讯文档未登录' }
      try {
        const response = await post(fetcher, '/v2/vipcenter/aitoken/get-v2', {}, credential)
        const body = parseJson(await response.text(), {})
        if (Number(body?.retcode ?? 0) !== 0) return { error: body?.msg || '登录已过期' }
        const result = body?.result ?? {}
        const remainingText = result.combinedBalanceAvailable
          ? (result.combinedRemainingDisplay || String(result.combinedRemaining ?? ''))
          : result.documentRemainingDisplay
        const remaining = Number(String(remainingText ?? '').replace(/[^\d.-]/g, ''))
        const total = Number(String(result.documentTotalDisplay ?? '').replace(/[^\d.-]/g, ''))
        const windows = []
        const addWindow = (name, balanceText, grantText) => {
          const balance = Number(String(balanceText ?? '').replace(/[^\d.-]/g, ''))
          const grant = Number(String(grantText ?? '').replace(/[^\d.-]/g, ''))
          if (!Number.isFinite(balance)) return
          const window = { name, balance, balanceText: String(balanceText || ''), unit: '积分' }
          if (Number.isFinite(grant) && grant > 0) {
            window.limit = grant
            window.remaining = balance
            window.used = Math.max(0, grant - balance)
          }
          windows.push(window)
        }
        addWindow('会员积分', result.documentIdentity?.remainingDisplay, result.documentIdentity?.cycleGrantDisplay)
        addWindow('扩容包积分', result.documentPurchased?.remainingDisplay, result.documentPurchased?.cycleGrantDisplay)
        addWindow('任务积分', result.documentTask?.remainingDisplay, result.documentTask?.cycleGrantDisplay)
        const display = String((result.combinedBalanceAvailable ? result.combinedRemainingDisplay : result.documentRemainingDisplay) || '')
        return {
          windows,
          balance: display,
          plan: result.documentVipLevel === 1 ? '免费版' : result.documentVipLevel === 2 ? '文档会员' : result.documentVipLevel === 3 ? '文档超级会员' : result.documentVipLevel === 4 ? '文档超级会员Plus' : '',
          used: Number.isFinite(total) && Number.isFinite(remaining) ? Math.max(0, total - remaining) : 0,
          limit: Number.isFinite(total) ? total : 0,
          remaining: Number.isFinite(remaining) ? remaining : 0,
        }
      } catch (error) {
        return { error: error.message }
      }
    },
    async loader(getAuth) {
      return {
        baseURL: base,
        apiKey: 'no-auth',
        headers: {},
        async fetch(input, init = {}) {
          const request = input instanceof Request ? input : new Request(input, init)
          const url = new URL(request.url)
          if (url.pathname.endsWith('/models')) {
            return new Response(JSON.stringify({ object: 'list', data: Object.values(MODELS) }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (!url.pathname.endsWith('/chat/completions')) {
            return new Response(JSON.stringify({ error: { message: `Unsupported endpoint: ${url.pathname}` } }), { status: 404, headers: { 'content-type': 'application/json' } })
          }
          const auth = await getAuth()
          const credential = credentialOf(auth)
          if (!credential) {
            return new Response(JSON.stringify({ error: { message: '腾讯文档未登录', type: 'authentication_error' } }), { status: 401, headers: { 'content-type': 'application/json' } })
          }
          const body = await request.json()
          const prompt = promptOf(body?.messages)
          if (!prompt) {
            return new Response(JSON.stringify({ error: { message: 'No user message' } }), { status: 400, headers: { 'content-type': 'application/json' } })
          }
          try {
            const response = await post(fetcher, '/api/v6/agentgateway/chat', chatBody(prompt, body?.model), credential, request.signal)
            const text = await response.text()
            if (!response.ok) {
              return new Response(JSON.stringify({ error: { message: `HTTP ${response.status}: ${text.slice(0, 500)}` } }), { status: response.status, headers: { 'content-type': 'application/json' } })
            }
            let jsonError = null
            try {
              const json = JSON.parse(text)
              if (json?.retcode && Number(json.retcode) !== 0) jsonError = json.msg || `retcode ${json.retcode}`
            } catch {}
            if (jsonError) {
              return new Response(JSON.stringify({ error: { message: jsonError, type: 'authentication_error' } }), { status: 401, headers: { 'content-type': 'application/json' } })
            }
            const parsed = parseEvents(text)
            if (parsed.error) return new Response(JSON.stringify({ error: { message: parsed.error } }), { status: 502, headers: { 'content-type': 'application/json' } })
            if (body?.stream === false) return new Response(JSON.stringify(completion(body?.model, parsed)), { status: 200, headers: { 'content-type': 'application/json' } })
            return streamResponse(body?.model, parsed)
          } catch (error) {
            return new Response(JSON.stringify({ error: { message: error.message } }), { status: 502, headers: { 'content-type': 'application/json' } })
          }
        },
      }
    },
  }
}
