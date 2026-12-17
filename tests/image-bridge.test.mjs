import test from 'node:test'
import assert from 'node:assert/strict'
import { createImageBridge, imageOfPart, decodeDataUrl, imageTagOf, imageMimeOf, uploadImage, isImagePart } from '../src/image-bridge.mjs'
import { messageText, isLocalTask } from '../src/agent-loop.mjs'
import { TDocsProPlugin } from '../index.mjs'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`
const credential = { cookie: 'TOK=abc123; uid=y' }

function uploadResponse(url = 'https://docimg.example/up.png') {
  return new Response(JSON.stringify({ retcode: 0, height: 4, width: 4, size: PNG_BYTES.length, url }), { status: 200, headers: { 'content-type': 'application/json' } })
}

test('imageOfPart recognizes OpenAI image_url and Anthropic image shapes', () => {
  assert.deepEqual(imageOfPart({ type: 'image_url', image_url: { url: 'https://x/a.png' } }), { url: 'https://x/a.png', mimeType: '' })
  assert.deepEqual(imageOfPart({ type: 'image_url', image_url: 'https://x/b.jpg' }), { url: 'https://x/b.jpg', mimeType: '' })
  assert.deepEqual(imageOfPart({ type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'QUJD' } }), { url: 'data:image/webp;base64,QUJD', mimeType: 'image/webp' })
  assert.deepEqual(imageOfPart({ type: 'image', source: { type: 'url', url: 'https://x/c.png' } }), { url: 'https://x/c.png', mimeType: '' })
  assert.equal(imageOfPart({ type: 'text', text: 'hi' }), null)
  assert.equal(imageOfPart({ type: 'image_url', image_url: {} }), null)
  assert.equal(isImagePart({ type: 'image_url' }), true)
  assert.equal(isImagePart({ type: 'text' }), false)
})

test('decodeDataUrl requires base64 and non-empty bytes', () => {
  const decoded = decodeDataUrl(DATA_URL)
  assert.equal(decoded.mimeType, 'image/png')
  assert.deepEqual(decoded.bytes, PNG_BYTES)
  assert.equal(decodeDataUrl('https://x/a.png'), null)
  assert.throws(() => decodeDataUrl('data:image/png,notbase64'), (e) => e.status === 400)
  assert.throws(() => decodeDataUrl('data:image/png;base64,'), (e) => e.status === 400)
})

test('imageTagOf escapes attribute values and imageMimeOf reads extension', () => {
  assert.equal(imageTagOf('https://x/a.png', 'image/png'), '<docs-ai-image filename="image" mime-type="image/png">https://x/a.png</docs-ai-image>')
  assert.ok(imageTagOf('https://x/a', 'image/"<>&').includes('&quot;&lt;&gt;&amp;'))
  assert.equal(imageMimeOf('https://x/a.JPG?w=1'), 'image/jpeg')
  assert.equal(imageMimeOf('https://x/a'), 'image/png')
})

test('inline uploads a data URL once, caches by bytes, and inlines http URLs without upload', async () => {
  let uploads = 0
  const fetcher = async (url) => {
    assert.ok(String(url).includes('/v1/image/upload'))
    uploads += 1
    return uploadResponse()
  }
  const bridge = createImageBridge({ fetcher })
  const messages = [{ role: 'user', content: [{ type: 'text', text: '看图：' }, { type: 'image_url', image_url: { url: DATA_URL } }] }]
  const first = await bridge.inline(messages, { credential })
  assert.equal(uploads, 1)
  assert.equal(first[0].content[1].type, 'text')
  assert.equal(first[0].content[1].text, '<docs-ai-image filename="image" mime-type="image/png">https://docimg.example/up.png</docs-ai-image>')
  assert.equal(first[0].content[0].text, '看图：')
  // same bytes again -> cache hit, no second upload, identical rendered text (incremental thread stability)
  const second = await bridge.inline(messages, { credential })
  assert.equal(uploads, 1)
  assert.deepEqual(second, first)
  // public http(s) URL -> zero upload
  const http = await bridge.inline([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/cat.jpg' } }] }], { credential })
  assert.equal(uploads, 1)
  assert.ok(http[0].content[0].text.includes('https://x/cat.jpg'))
  assert.ok(http[0].content[0].text.includes('mime-type="image/jpeg"'))
})

test('inline preserves multiple image order and leaves non-image parts for 415', async () => {
  const bridge = createImageBridge({ fetcher: async () => uploadResponse() })
  const messages = [{ role: 'user', content: [
    { type: 'text', text: 'A' },
    { type: 'image_url', image_url: { url: 'https://x/1.png' } },
    { type: 'text', text: 'B' },
    { type: 'image_url', image_url: { url: 'https://x/2.webp' } },
  ] }]
  const out = await bridge.inline(messages, { credential })
  assert.equal(out[0].content[0].text, 'A')
  assert.ok(out[0].content[1].text.includes('https://x/1.png'))
  assert.equal(out[0].content[2].text, 'B')
  assert.ok(out[0].content[3].text.includes('https://x/2.webp'))
  // a non-image attachment passes through untouched and messageText still rejects it with 415
  const file = [{ role: 'user', content: [{ type: 'file', file: { filename: 'a.pdf' } }] }]
  const unchanged = await bridge.inline(file, { credential })
  assert.deepEqual(unchanged, file)
  assert.throws(() => messageText(file[0].content), (e) => e.status === 415)
  // malformed image part is a clear 400
  await assert.rejects(bridge.inline([{ role: 'user', content: [{ type: 'image_url', image_url: {} }] }], { credential }), (e) => e.status === 400)
  // string content and non-array messages are returned as-is
  assert.equal(await bridge.inline('plain', { credential }), 'plain')
  const strMsg = [{ role: 'user', content: 'hello' }]
  assert.deepEqual(await bridge.inline(strMsg, { credential }), strMsg)
})

test('uploadImage sends multipart without hand-written content-type and maps errors', async () => {
  let seen
  const ok = await uploadImage(PNG_BYTES, 'image/png', { credential, fetcher: async (url, init) => { seen = { url: String(url), init }; return uploadResponse('https://docimg.example/z.png') } })
  assert.equal(ok, 'https://docimg.example/z.png')
  assert.ok(seen.url.includes('usage=5') && seen.url.includes('xsrf=abc123'))
  assert.ok(seen.init.body instanceof FormData)
  assert.equal(seen.init.headers['content-type'], undefined)
  assert.equal(seen.init.headers.cookie, 'TOK=abc123; uid=y')
  await assert.rejects(uploadImage(PNG_BYTES, 'image/png', { credential: { cookie: 'uid=y' }, fetcher: async () => uploadResponse() }), (e) => e.status === 401)
  await assert.rejects(uploadImage(PNG_BYTES, 'image/png', { credential, fetcher: async () => new Response(JSON.stringify({ retcode: 12100, msg: 'no auth' }), { status: 200, headers: { 'content-type': 'application/json' } }) }), (e) => e.status === 401)
  await assert.rejects(uploadImage(PNG_BYTES, 'image/png', { credential, fetcher: async () => new Response(JSON.stringify({ retcode: 0 }), { status: 200, headers: { 'content-type': 'application/json' } }) }), (e) => e.status === 502)
  await assert.rejects(uploadImage(PNG_BYTES, 'image/png', { credential, fetcher: async () => new Response('boom', { status: 500 }) }), (e) => e.status === 500)
})

test('isLocalTask no longer fires on image/CDN URLs but still fires on drive paths and keywords', () => {
  const urlMsg = [{ role: 'user', content: `请描述这张截图。<docs-ai-image filename="image" mime-type="image/png">https://docimg10.docs.qq.com/image/pPPm.png?w=871&h=527</docs-ai-image>` }]
  assert.equal(isLocalTask(urlMsg), false)
  assert.equal(isLocalTask([{ role: 'user', content: '看看 https://example.com/a.png 这张图' }]), false)
  assert.equal(isLocalTask([{ role: 'user', content: '列出本机目录 D:\\test' }]), true)
  assert.equal(isLocalTask([{ role: 'user', content: '读取 C:/x.txt' }]), true)
  assert.equal(isLocalTask([{ role: 'user', content: '把文本写入本机文件' }]), true)
})

test('end-to-end: image_url request uploads then chats with inline marker, answer returns 200', async () => {
  const encoder = new TextEncoder()
  const sse = (events) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  let uploads = 0
  let prompt = ''
  const fetcher = async (url, init) => {
    const u = String(url)
    if (u.includes('/v1/image/upload')) { uploads += 1; return uploadResponse('https://docimg.example/e2e.png') }
    const body = JSON.parse(init.body)
    prompt = body.messages[0].content_parts[0].text
    return sse([{ type: 'RUN_STARTED', threadId: 't-img' }, { type: 'TEXT_MESSAGE_CONTENT', delta: '红色三角形' }, { type: 'RUN_FINISHED' }, '[DONE]'])
  }
  const plugin = await TDocsProPlugin({}, { fetch: fetcher })
  const loader = await plugin.auth.loader(async () => ({ access: JSON.stringify(credential) }))
  const response = await loader.fetch('https://docs.qq.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-document-session-id': 'img-session' },
    body: JSON.stringify({ model: 'hy4-flash-free', stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: '这是什么形状？' }, { type: 'image_url', image_url: { url: DATA_URL } }] }] }),
  })
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.choices[0].message.content, '红色三角形')
  assert.equal(uploads, 1)
  assert.ok(prompt.includes('docs-ai-image') && prompt.includes('https://docimg.example/e2e.png'), 'inline marker reaches the upstream prompt')
  assert.ok(prompt.includes('这是什么形状？'))
  assert.ok(!prompt.includes('document_action'), 'image Q&A stays in ordinary answer mode, not local execution')
  // capabilities now declare image input
  assert.equal(plugin.provider.models()['hy4-flash-free'].capabilities.input.image, true)
  assert.equal(plugin.provider.models()['hy4-flash-free'].capabilities.output.image, false)
})