import { API_BASE, MODELS, PROVIDER, PROVIDER_NAME } from './constants.mjs'
import { parseJson, requestJson } from './util.mjs'
import { randomBytes } from 'node:crypto'

function keyOf(auth) {
  if (typeof auth === 'string') return auth
  return auth?.key || auth?.token || auth?.accessToken || auth?.access || auth?.credentials?.access || ''
}

function headersOf(auth) {
  const key = keyOf(auth)
  return {
    Authorization: key ? `Bearer ${key}` : '',
    'Content-Type': 'application/json',
  }
}

function toResponse(body) {
  if (body && typeof body === 'object' && Array.isArray(body.choices)) return body
  const content = typeof body === 'string' ? body : JSON.stringify(body?.choices?.[0]?.message?.content ?? body)
  return {
    id: `tdocs-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'tdocs-ai',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

export function createTdocsProvider({ fetcher, options = {} } = {}) {
  const base = String(options.api || API_BASE).replace(/\/+$/, '')
  return {
    provider: PROVIDER,
    name: '腾讯文档',
    icon: "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2064%2064%22%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2214%22%20fill%3D%22%231E7BFF%22%2F%3E%3Cpath%20d%3D%22M18%2019h28v7H25v8h18v7H25v11h-7z%22%20fill%3D%22white%22%2F%3E%3C%2Fsvg%3E",
    models: () => MODELS.map((model) => ({ ...model })),
    methods: [
      {
        type: 'oauth',
        label: 'Browser sign-in',
        labels: { zh: '浏览器登录' },
        async authorize(_inputs, opts = {}) {
          const url = new URL('https://docs.qq.com/')
          url.searchParams.set('from', 'magpie')
          url.searchParams.set('state', randomBytes(16).toString('hex'))
          return {
            type: 'oauth',
            url: url.toString(),
            method: 'code',
            opened: false,
            instructions: opts?.noOpen
              ? 'Open the printed Tencent Docs link, sign in, then paste the callback link or session token here.'
              : 'Magpie opens the Tencent Docs sign-in page. If it does not open, use --no-open and paste the callback link or session token.',
            async callback(value, callbackOpts = {}) {
              const raw = String(value ?? '').trim()
              if (!raw) return { type: 'failed', error: 'No callback link or session token was provided.' }
              let key = raw
              try {
                const parsed = new URL(raw)
                key = parsed.searchParams.get('token') || parsed.searchParams.get('session')
                  || parsed.searchParams.get('access_token') || parsed.hash.replace(/^#/, '')
              } catch {}
              if (!key) return { type: 'failed', error: 'The callback did not contain a token. Paste the full callback URL or the session token.' }
              return {
                type: 'success',
                access: key,
                refresh: '',
                expires: 0,
                accountId: `tdocs-${key.slice(-8)}`,
              }
            },
          }
        },
      },
      {
        type: 'api',
        label: 'API key',
        labels: { zh: 'API Key' },
        placeholder: 'tdocs_...',
        keyAsked: true,
        async authorize(inputs = {}) {
          const key = String(inputs?.key || inputs?.token || '').trim()
          if (!key) throw new Error('API key is required')
          return { type: 'api', key, accountId: `tdocs-${key.slice(-8)}`, method: 'api' }
        },
      },
    ],
    async refresh(auth) {
      return auth && typeof auth === 'object' ? { ...auth } : auth
    },
    async usage(getAuth) {
      const auth = await getAuth()
      if (!keyOf(auth)) return { error: 'TDocs Pro is not signed in' }
      try {
        const body = await requestJson(fetcher, `${base}/usage`, { headers: headersOf(auth) })
        return {
          used: Number(body?.used ?? body?.usedTokens ?? 0),
          limit: Number(body?.limit ?? body?.quota ?? 0),
          remaining: Number(body?.remaining ?? Math.max(0, Number(body?.limit ?? 0) - Number(body?.used ?? 0))),
        }
      } catch (error) {
        return { error: error.message }
      }
    },
    async loader(getAuth) {
      return {
        baseURL: base,
        async fetch(input, init = {}) {
          const url = new URL(typeof input === 'string' ? input : input.url)
          if (url.pathname.endsWith('/models')) {
            return new Response(JSON.stringify({ object: 'list', data: MODELS.map((model) => ({ ...model })) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
          }
          const auth = await getAuth()
          if (!keyOf(auth)) {
            return new Response(JSON.stringify({ error: { message: 'TDocs Pro is not signed in', type: 'authentication_error' } }), { status: 401, headers: { 'Content-Type': 'application/json' } })
          }
          const method = String(init.method || 'GET').toUpperCase()
          const body = init.body ? parseJson(init.body, init.body) : undefined
          try {
            const data = await requestJson(fetcher, url, {
              method,
              headers: { ...headersOf(auth), ...(init.headers || {}) },
              body: body ? JSON.stringify(body) : undefined,
              signal: init.signal,
            })
            return new Response(JSON.stringify(toResponse(data)), { status: 200, headers: { 'Content-Type': 'application/json' } })
          } catch (error) {
            return new Response(JSON.stringify({ error: { message: error.message, code: error?.status } }), { status: error?.status || 502, headers: { 'Content-Type': 'application/json' } })
          }
        },
      }
    },
  }
}
