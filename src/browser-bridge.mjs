import { LIMITS } from './constants.mjs'
import { audit, fail, ok, requestJson, tool } from './util.mjs'

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function createBrowserBridgeTools({ fetcher } = {}) {
  const open = tool(
    'Fetch an http(s) URL and return title, final URL, and visible text. Scripts and styles are stripped.',
    {
      url: { type: 'string', minLength: 1, description: 'http:// or https:// URL.' },
      wait_ms: { type: 'number', minimum: 0, maximum: 30000, description: 'Optional render wait in milliseconds.' },
    },
    ['url'],
    async ({ url, wait_ms: waitMs = 0 } = {}) => {
      try {
        const target = new URL(String(url))
        if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Only http(s) URLs are allowed')
        if (waitMs) await new Promise((resolve) => setTimeout(resolve, Math.min(Number(waitMs), 30000)))
        const doFetch = typeof fetcher === 'function' ? fetcher : globalThis.fetch
        if (typeof doFetch !== 'function') throw new Error('No fetch implementation available')
        const response = await doFetch(target, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MagpieTdocsPro/1.0)' },
          signal: AbortSignal.timeout(LIMITS.requestTimeoutMs),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const html = await response.text()
        const fullText = stripHtml(html)
        const text = fullText.slice(0, LIMITS.browserTextChars)
        const title = stripHtml(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
        audit('browser', 'open', { url: target.toString(), finalUrl: response.url, chars: text.length })
        return ok({
          ok: true,
          url: target.toString(),
          finalUrl: response.url || target.toString(),
          title,
          text,
          truncated: fullText.length > LIMITS.browserTextChars,
        })
      } catch (error) {
        return fail(error?.message || String(error), 'BROWSER_FAILED')
      }
    },
  )

  return {
    browser_open: open,
    browser_read: tool(
      'Fetch a public http(s) URL and return extracted visible text. No cookies or local files are used.',
      { url: { type: 'string', minLength: 1, description: 'http:// or https:// URL.' } },
      ['url'],
      async ({ url } = {}) => {
        const parsed = JSON.parse((await open.execute({ url, wait_ms: 0 })).text)
        if (!parsed.ok) return fail(parsed.error?.message || 'Browser read failed', parsed.error?.code || 'BROWSER_FAILED')
        audit('browser', 'read', { url: parsed.finalUrl, chars: parsed.text.length })
        return ok({ ok: true, url: parsed.finalUrl, title: parsed.title, text: parsed.text, truncated: parsed.truncated })
      },
    ),
    http_json: tool(
      'Perform an authenticated JSON HTTP request against a trusted provider endpoint using Magpie-managed credentials.',
      {
        url: { type: 'string', minLength: 1, description: 'http(s) URL.' },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'HTTP method (default GET).' },
        headers: { type: 'object', description: 'Additional headers; Authorization and Cookie are ignored.' },
        body: { type: 'string', description: 'UTF-8 request body.' },
      },
      ['url'],
      async ({ url, method = 'GET', headers = {}, body } = {}) => {
        try {
          const target = new URL(String(url))
          if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Only http(s) URLs are allowed')
          const safeHeaders = {}
          for (const [key, value] of Object.entries(headers || {})) {
            if (!['authorization', 'cookie', 'set-cookie'].includes(key.toLowerCase())) safeHeaders[key] = value
          }
          const payload = await requestJson(fetcher, target, {
            method: String(method).toUpperCase(),
            headers: safeHeaders,
            body: body ? String(body) : undefined,
          })
          audit('http', 'json', { url: target.toString(), method })
          return ok({ ok: true, data: payload })
        } catch (error) {
          return fail(error?.message || String(error), 'HTTP_FAILED', { status: error?.status })
        }
      },
    ),
  }
}
