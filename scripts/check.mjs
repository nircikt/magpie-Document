// 发布前自检 —— 动态 import 真调用 + 契约真值断言 + 全源码扫描 + 编码纪律
// 用法：node scripts/check.mjs   （退出码 0 = 全过）
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url)) + '/..'
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const problems = []
const ok = []
const check = (cond, label) => (cond ? ok : problems).push(label)

// 1. manifest
check(pkg.type === 'module', 'package.json type=module')
check(pkg.main === pkg.exports?.['.'], 'main 与 exports["."] 指向同一入口')
check(!!pkg.magpie?.name, 'magpie.name 存在（显示名）')
check(!!pkg.magpie?.providers && Object.keys(pkg.magpie.providers).length > 0, 'magpie.providers 非空')
check((pkg.engines?.node ?? '') !== '', 'engines.node 已声明')
check(/^[A-Za-z0-9@/._-]+$/.test(pkg.name), 'package name 是 ASCII slug（可含大小写）')
check(Array.isArray(pkg.files) && pkg.files.includes('tests/'), 'files 含 tests/（装机后可跑回归）')
check(Array.isArray(pkg.files) && pkg.files.includes('scripts/check.mjs'), 'files 含 scripts/check.mjs 自检')
check(!(pkg.files ?? []).some((f) => f.includes('verify-release')), '发布工具 verify-release 不入包')

// 2. 图标真检查（本插件用 PNG data URI）
const icon = pkg.magpie?.icon ?? ''
if (icon.startsWith('data:image/png;base64,')) {
  const bytes = Buffer.from(icon.split(',')[1], 'base64')
  check(bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47, 'PNG 图标可解码且魔数正确')
} else {
  check(icon.startsWith('data:image/svg+xml') || icon.startsWith('https://'), '图标是 data:image 或 https')
}

// 3. 动态 import + 真值断言
const pid = Object.keys(pkg.magpie.providers)[0]
const entryUrl = new URL(pkg.main ?? './index.mjs', `file://${root}/`).href
const mod = await import(entryUrl)
const factories = Object.entries(mod).filter(([, v]) => typeof v === 'function')
check(factories.length === 1, `入口只导出一个插件工厂（发现 ${factories.length}）`)
const hooks = await factories[0][1]({}, { fetch: globalThis.fetch })
check(typeof hooks.config === 'function' && !!hooks.auth && typeof hooks.provider === 'object' && typeof hooks.provider.models === 'function', '返回 config/auth/provider 钩子')
check(hooks.auth?.provider === pid, 'auth.provider 与 magpie.providers id 一致')
check(hooks.provider?.id === pid, 'provider.id 与 magpie.providers 一致')
check(hooks.tool === undefined, 'provider-only：不注册宿主 tool 钩子')

const cfg = {}
await hooks.config(cfg)
const models = cfg.provider?.[pid]?.models ?? {}
check(Object.keys(models).length > 0, 'config 未登录也有静态模型')
for (const [id, m] of Object.entries(models)) {
  check(typeof m.id === 'string' && !!m.id, `模型 ${id} 有字符串 id`)
  check(!!m.name, `模型 ${id} 有 name`)
  check(typeof m.capabilities?.input?.image === 'boolean', `模型 ${id} capabilities.input.image 是布尔`)
  check(m.capabilities?.input?.image === true, `模型 ${id} 声明图片输入（图片桥接已实现）`)
  check(typeof m.capabilities?.output?.text === 'boolean', `模型 ${id} capabilities.output.text 是布尔`)
  check(m.capabilities?.output?.image === false, `模型 ${id} 不声明图片输出`)
  check(typeof m.tool_call === 'boolean' || typeof m.toolcall === 'boolean', `模型 ${id} 顶层有工具能力字段`)
  check(!('apiId' in m), `模型 ${id} 无过时字段 apiId`)
}
const pm = hooks.provider.models()
check(Object.keys(pm ?? {}).length > 0, 'provider.models 非空')
check('toolcall' in (Object.values(pm)[0] ?? {}), '动态模型顶层用 toolcall')
for (const [id, m] of Object.entries(pm)) {
  check(!!m.api?.id, `动态模型 ${id} 有 api.id（上游 id，config 静态层按设计剥离 api 由 relay 映射）`)
  check(m.capabilities?.input?.image === true, `动态模型 ${id} 声明图片输入`)
}
const loader = await hooks.auth.loader(async () => ({ access: JSON.stringify({ cookie: 'TOK=check' }) }))
check(typeof loader.baseURL === 'string' && typeof loader.fetch === 'function', 'loader 至少给 baseURL+fetch')

// 3.5 图片桥运行时自检（stub 注入，真调用）
{
  const { createImageBridge } = await import(new URL('src/image-bridge.mjs', entryUrl))
  const credential = { cookie: 'TOK=check' }
  let uploads = 0
  const bridge = createImageBridge({ fetcher: async () => { uploads += 1; return new Response(JSON.stringify({ retcode: 0, url: 'https://docimg.example/check.png' }), { status: 200, headers: { 'content-type': 'application/json' } }) } })
  // 真实 PNG 魔数：图片桥现在按字节嗅探类型，伪造的 3 字节 data URL 会被拒绝。
  const dataUrl = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')}`
  const out = await bridge.inline([{ role: 'user', content: [{ type: 'image_url', image_url: { url: dataUrl } }] }], { credential })
  check(uploads === 1 && out[0].content[0].text.includes('https://docimg.example/check.png'), 'data URL 上传一次并内联 CDN URL')
  await bridge.inline([{ role: 'user', content: [{ type: 'image_url', image_url: { url: dataUrl } }] }], { credential })
  check(uploads === 1, '同字节图片缓存命中，不重复上传')
  await bridge.inline([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/a.png' } }] }], { credential })
  check(uploads === 1, '公网 http(s) URL 零上传')
}

// 4. 全源码扫描
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage'])
const sourceFiles = []
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (!SKIP_DIRS.has(name)) walk(p) }
    else if (name.endsWith('.mjs')) sourceFiles.push(p)
  }
}
walk(root)
const forbidden = [[/D:\\DSH/, '本机路径 D:\\DSH'], [/C:\\Users\\/, '本机路径 C:\\Users'], [/sk-[A-Za-z0-9]{20,}/, '疑似真 API key'], [/eyJ[A-Za-z0-9_-]{20,}/, '疑似 JWT']]
for (const file of sourceFiles) {
  const text = readFileSync(file, 'utf8')
  for (const [re, label] of forbidden) check(!re.test(text), `${file.replace(root, '.')} 无 ${label}`)
}

// 5. 编码纪律
const TEXT_EXT = ['.mjs', '.js', '.md', '.json', '.html']
const textFiles = []
function walkText(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (!SKIP_DIRS.has(name)) walkText(p) }
    else if (TEXT_EXT.some((e) => name.endsWith(e))) textFiles.push(p)
  }
}
walkText(root)
for (const file of textFiles) {
  const rel = file.replace(root, '.').replace(/\\/g, '/')
  const text = readFileSync(file, 'utf8')
  check(!text.includes('\uFFFD'), `${rel} 无 U+FFFD`)
  check(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text), `${rel} 无控制字符`)
}

console.log('PASS:')
ok.forEach((x) => console.log('  ✓', x))
if (problems.length) {
  console.log('\nFAIL:')
  problems.forEach((x) => console.log('  ✗', x))
  process.exit(1)
}
console.log(`\n全部 ${ok.length} 项通过。`)
