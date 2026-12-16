import { API_BASE, MODELS, PROVIDER, PROVIDER_NAME } from './constants.mjs'
import { parseJson, requestJson } from './util.mjs'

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
    name: PROVIDER_NAME,
    website: 'https://docs.qq.com/',
    icon: ';base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMiIgaGVpZ2h0PSIzMiIgdmlld0JveD0iMCAwIDMyIDMyIj48cmVjdCB3aWR0aD0iMzIiIGhlaWdodD0iMzIiIHJ4PSI4IiBmaWxsPSIjMTU4M2Y2Ii8+PHBhdGggZD0iTTkgOWh6IiBmaWxsPSIjZmZmIi8+PC9zdmc+',
    models: () => MODELS.map((model) => ({ ...model })),
    methods: [
      {
        type: 'oauth',
        label: 'Browser sign-in',
        labels: { zh: '浏览器登录' },
        async authorize(_inputs, opts = {}) {
          return {
            type: 'oauth',
            key: `tdocs-browser-${Date.now()}`,
            accountId: `tdocs-${Date.now()}`,
            method: 'browser',
            instruction: opts?.noOpen ? 'Open the TDocs sign-in page and paste the session token into this plugin.' : 'Sign in through the TDocs page opened by Magpie.',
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
