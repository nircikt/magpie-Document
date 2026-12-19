import { createHash } from 'node:crypto'
import { API_BASE, LIMITS, USER_AGENT } from './constants.mjs'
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
  // 地址正文也要转义：否则外部传入的 URL 可以闭合标记、注入伪 <docs-ai-image> 块。
  return `<docs-ai-image filename="image" mime-type="${escapeAttribute(mimeType || IMAGE_MIME_DEFAULT)}">${escapeAttribute(url)}</docs-ai-image>`
}

// 只按真实字节判类型：扩展名与客户端声明的 MIME 都不可信。
export function sniffImageMime(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString('latin1'))) return 'image/gif'
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp'
  return undefined
}

const SUPPORTED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'])

export function decodeDataUrl(url) {
  if (!/^data:/i.test(url)) return null
  const comma = url.indexOf(',')
  if (comma < 0) return null
  const header = url.slice(5, comma)
  if (!/;base64/i.test(header)) throw requestError('图片 data URL 必须是 base64', 400)
  const mimeType = header.split(';')[0].trim().toLowerCase() || IMAGE_MIME_DEFAULT
  const bytes = Buffer.from(url.slice(comma + 1), 'base64')
  if (bytes.length === 0) throw requestError('图片内容为空', 400)
  if (bytes.length > LIMITS.imageBytes) throw requestError(`图片超过 ${LIMITS.imageBytes} 字节上限`, 413)
  // 以真实字节为准：声明 image/svg+xml 或伪装的文本一律拒绝。
  const sniffed = sniffImageMime(bytes)
  if (!sniffed || !SUPPORTED_IMAGE_MIME.has(sniffed)) throw requestError('仅支持 PNG/JPEG/GIF/WebP/BMP 图片', 415)
  return { mimeType: sniffed || mimeType, bytes }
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
// <docs-ai-image> 标记，由官网服务端工具下载并识别（AS7）。按「账号 + 字节哈希」缓存上传结果，
// 保证多轮重发同一图片时渲染文本稳定，增量 thread 前缀匹配不被破坏。
export function createImageBridge({ fetcher, cacheEntries = LIMITS.imageCacheEntries, cacheTtlMs = LIMITS.imageCacheTtlMs, uploadConcurrency = 2 } = {}) {
  const cache = new Map()
  const inflight = new Map()
  const limiter = createUploadLimiter(Math.max(1, uploadConcurrency))
  const identityOf = (credential) => createHash('sha256').update(String(credential?.cookie ?? '')).digest('hex').slice(0, 16)
  const readCache = (key) => {
    const hit = cache.get(key)
    if (!hit) return undefined
    if (Date.now() - hit.at > cacheTtlMs) {
      cache.delete(key)
      return undefined
    }
    cache.delete(key)
    cache.set(key, hit)
    return hit.url
  }
  const writeCache = (key, url) => {
    cache.set(key, { url, at: Date.now() })
    while (cache.size > cacheEntries) cache.delete(cache.keys().next().value)
  }
  async function resolveImage(image, { credential, signal }) {
    const url = String(image?.url ?? '').trim()
    if (!url) throw requestError('图片缺少地址', 400)
    const lower = url.toLowerCase()
    if (lower.startsWith('http://') || lower.startsWith('https://')) return imageTagOf(url, image.mimeType || imageMimeOf(url))
    const data = decodeDataUrl(url)
    if (!data) throw requestError('图片只支持 http(s) 链接或 data URL', 400)
    const mime = data.mimeType
    // 缓存与去重都按账号隔离：A 账号上传得到的 CDN URL 不能拿去给 B 账号引用。
    const key = `${identityOf(credential)}:${createHash('sha256').update(data.bytes).update(mime).digest('hex')}`
    const cached = readCache(key)
    if (cached !== undefined) return imageTagOf(cached, mime)
    let shared = inflight.get(key)
    if (!shared) {
      shared = (async () => {
        const release = await limiter.acquire()
        try {
          signal?.throwIfAborted()
          return await uploadImage(data.bytes, mime, { credential, fetcher, signal })
        } finally {
          release()
        }
      })()
      inflight.set(key, shared)
      // 发起方负责写缓存与清理；搭车方不因自身取消污染共享结果。
      shared.then((uploaded) => writeCache(key, uploaded), () => {}).finally(() => inflight.delete(key))
    }
    if (!signal) return imageTagOf(await shared, mime)
    if (signal.aborted) throw requestError('请求已取消', 499)
    let onAbort
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(requestError('请求已取消', 499))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return imageTagOf(await Promise.race([shared, aborted]), mime)
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
  return {
    async inline(messages, { credential, signal } = {}) {
      if (!Array.isArray(messages)) return messages
      let changed = false
      const out = []
      for (const message of messages) {
        if (!message || typeof message !== 'object' || !Array.isArray(message.content)) { out.push(message); continue }
        // 同一条消息里的多张图并发解析：不再逐张串行等上传往返。
        const parts = await Promise.all(message.content.map(async (part) => {
          if (!isImagePart(part)) return part
          const image = imageOfPart(part)
          if (!image) throw requestError('图片格式不受支持', 400)
          return { type: 'text', text: await resolveImage(image, { credential, signal }) }
        }))
        const partsChanged = parts.some((part, index) => part !== message.content[index])
        if (partsChanged) { out.push({ ...message, content: parts }); changed = true }
        else out.push(message)
      }
      return changed ? out : messages
    },
  }
}

// 同一账号的图片上传并发上限：多图消息不再全部排在一条队列里。
function createUploadLimiter(limit) {
  let active = 0
  const queue = []
  return {
    acquire() {
      if (active < limit) {
        active += 1
        return Promise.resolve(() => {
          active -= 1
          const next = queue.shift()
          if (next) next()
        })
      }
      return new Promise((resolve) => {
        queue.push(() => resolve(() => {
          active -= 1
          const next = queue.shift()
          if (next) next()
        }))
      })
    },
  }
}
