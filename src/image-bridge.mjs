import { createHash } from 'node:crypto'
import { API_BASE, USER_AGENT } from './constants.mjs'
import { xsrfOf, withTimeout } from './util.mjs'

const IMAGE_MIME_DEFAULT = 'image/png'
const IMAGE_MIME_BY_EXTENSION = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml' })
const IMAGE_EXTENSION_BY_MIME = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/svg+xml': 'svg' })

function requestError(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

function escapeAttribute(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function imageMimeOf(url) {
  const match = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(String(url))
  return IMAGE_MIME_BY_EXTENSION[String(match?.[1] ?? '').toLowerCase()] ?? IMAGE_MIME_DEFAULT
}

export function imageTagOf(url, mimeType) {
  return `<docs-ai-image filename="image" mime-type="${escapeAttribute(mimeType || IMAGE_MIME_DEFAULT)}">${url}</docs-ai-image>`
}

export function decodeDataUrl(url) {
  if (!/^data:/i.test(url)) return null
  const comma = url.indexOf(',')
  if (comma < 0) return null
  const header = url.slice(5, comma)
  if (!/;base64/i.test(header)) throw requestError('图片 data URL 必须是 base64', 400)
  const mimeType = header.split(';')[0].trim().toLowerCase() || IMAGE_MIME_DEFAULT
  const bytes = Buffer.from(url.slice(comma + 1), 'base64')
  if (bytes.length === 0) throw requestError('图片内容为空', 400)
  return { mimeType, bytes }
}

export function imageOfPart(part) {
  if (part?.type === 'image_url') {
    const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
    if (typeof url === 'string' && url.trim()) return { url: url.trim(), mimeType: '' }
    return null
  }
  if (part?.type === 'image' && part.source && typeof part.source === 'object') {
    const source = part.source
    const mimeType = String(source.media_type ?? '').trim().toLowerCase()
    if (source.type === 'base64' && typeof source.data === 'string') return { url: `data:${mimeType || IMAGE_MIME_DEFAULT};base64,${source.data}`, mimeType }
    if (source.type === 'url' && typeof source.url === 'string' && source.url.trim()) return { url: source.url.trim(), mimeType }
  }
  return null
}

export function isImagePart(part) {
  return !!part && (part.type === 'image_url' || part.type === 'image')
}

function imageFileNameOf(mimeType) {
  return `image.${IMAGE_EXTENSION_BY_MIME[mimeType] ?? 'png'}`
}

export async function uploadImage(bytes, mimeType, { credential, fetcher, signal } = {}) {
  const mime = String(mimeType ?? '').trim().toLowerCase() || IMAGE_MIME_DEFAULT
  const tok = xsrfOf(credential)
  if (!tok) throw requestError('登录 Cookie 缺少 TOK（XSRF）；请重新导入有效凭据', 401)
  const url = new URL('/v1/image/upload', API_BASE)
  url.searchParams.set('usage', '5')
  url.searchParams.set('xsrf', tok)
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: mime }), imageFileNameOf(mime))
  const doFetch = typeof fetcher === 'function' ? fetcher : globalThis.fetch
  let response
  try {
    response = await doFetch(url, { method: 'POST', headers: { accept: 'application/json', origin: API_BASE, referer: `${API_BASE}/`, 'user-agent': USER_AGENT, cookie: String(credential?.cookie ?? '') }, body: form, signal })
  } catch (error) {
    if (error?.name === 'AbortError') throw requestError('请求已取消', 499)
    throw requestError(`图片上传连接失败：${error?.message ?? error}`, 502)
  }
  const raw = await withTimeout(response.text(), 15000, '图片上传响应超时')
  let payload = null
  try { payload = JSON.parse(raw) } catch {}
  if (!response.ok) throw requestError(`图片上传 HTTP ${response.status}: ${raw.slice(0, 200)}`, response.status)
  if (payload && payload.retcode !== undefined && Number(payload.retcode) !== 0) throw requestError(payload.msg || payload.retmsg || '图片上传失败', Number(payload.retcode) === 12100 ? 401 : 502)
  const imageUrl = String(payload?.url ?? payload?.result?.url ?? '').trim()
  if (!imageUrl) throw requestError('图片上传没有返回 url', 502)
  return imageUrl
}

// 无原生图片通道：data URL 先上传拿 CDN URL，再与公网 http(s) URL 一样内联成
// <docs-ai-image> 标记，由官网服务端工具下载并识别（AS7）。按字节哈希缓存上传结果，
// 保证多轮重发同一图片时渲染文本稳定，增量 thread 前缀匹配不被破坏。
export function createImageBridge({ fetcher } = {}) {
  const cache = new Map()
  async function resolveImage(image, { credential, signal }) {
    const url = String(image?.url ?? '').trim()
    if (!url) throw requestError('图片缺少地址', 400)
    const lower = url.toLowerCase()
    if (lower.startsWith('http://') || lower.startsWith('https://')) return imageTagOf(url, image.mimeType || imageMimeOf(url))
    const data = decodeDataUrl(url)
    if (!data) throw requestError('图片只支持 http(s) 链接或 data URL', 400)
    const mime = image.mimeType || data.mimeType
    const key = createHash('sha256').update(data.bytes).update(mime).digest('hex')
    let cached = cache.get(key)
    if (cached === undefined) {
      cached = await uploadImage(data.bytes, mime, { credential, fetcher, signal })
      cache.set(key, cached)
      while (cache.size > 256) cache.delete(cache.keys().next().value)
    } else {
      cache.delete(key)
      cache.set(key, cached)
    }
    return imageTagOf(cached, mime)
  }
  return {
    async inline(messages, { credential, signal } = {}) {
      if (!Array.isArray(messages)) return messages
      let changed = false
      const out = []
      for (const message of messages) {
        if (!message || typeof message !== 'object' || !Array.isArray(message.content)) { out.push(message); continue }
        let partsChanged = false
        const parts = []
        for (const part of message.content) {
          if (isImagePart(part)) {
            const image = imageOfPart(part)
            if (!image) throw requestError('图片格式不受支持', 400)
            parts.push({ type: 'text', text: await resolveImage(image, { credential, signal }) })
            partsChanged = true
          } else {
            parts.push(part)
          }
        }
        if (partsChanged) { out.push({ ...message, content: parts }); changed = true }
        else out.push(message)
      }
      return changed ? out : messages
    },
  }
}