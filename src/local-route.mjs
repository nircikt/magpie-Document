// 确定性本地路由：能从用户消息里解析出唯一明确目标时，直接在本机执行并把真实结果说清楚，
// 完全不经过上游——零 token、零延迟、也不受上游人设影响。
//
// 设计抄自本机技能 magpie-plugin 的 K23「本地指令路由的安全闸门清单」，七道闸门全部保留：
//   1 长度  2 领域词（在线文档/腾讯文档相关一律交还模型）  3 动词必须句首或礼貌前缀后
//   4 单目标（多目标/未闭合引号 → null）  5 工具必须真实存在  6 工具结果回合不路由  7 参数清洗，绝不 eval
// 与 musicbuddy 的差别：那边是合成 tool_calls 交回宿主执行；这里是插件自己执行（本插件的动作本来就在本机跑），
// 所以只挑**只读且结果可完整陈述**的意图（读文件、列目录、白名单命令），写/改/删一律交还模型。

const MAX_CHARS = 160
const QUESTION = /[?？]|吗|嘛|呢|能否|能不能|可否|是否|可不可以/
const COMPOUND = /(?:然后|接着|之后|并且|还要|顺便|再(?:把|读|列|看|运|执|写|改|删)|总结|分析|改写|翻译|润色|对比|比较|解释|为什么|如何|怎么|方案|报告|整改|优化|美化|排版|整理成|做成)/i
const ONLINE = /腾讯文档|在线文档|云端|官网|小程序|docs\.qq\.com/
const POLITE = '(?:请|麻烦|帮我|帮忙|给我|能不能帮我|可以帮我)?'
const QUOTES = /^[\s"'`“”‘’《》]+|[\s"'`“”‘’《》]+$/g

// 只放行只读、输出确定的命令；其余（含管道、重定向、&&、;、$()）一律交还模型。
const SHELL_FIRST_WORD = new Set(['dir', 'ls', 'get-childitem', 'gci', 'type', 'cat', 'get-content', 'gc', 'test-path', 'echo', 'whoami', 'hostname', 'ver', 'pwd', 'get-date', 'ipconfig'])
const SHELL_DANGEROUS = /[|;&><`]|\$\(|\$\{/

function cleanTarget(raw) {
  let trimmed = stripQualifier(String(raw ?? '').replace(QUOTES, '').replace(/[。．，,；;、!！：:]+$/g, '').trim())
  // 「D:\work 这个目录」里的「这个目录」不是路径的一部分
  const dirSuffix = /\s*(?:这个|那个)?(?:目录|文件夹)$/.exec(trimmed)
  if (dirSuffix && dirSuffix.index > 0) trimmed = trimmed.slice(0, dirSuffix.index).trim()
  trimmed = trimmed.replace(/\s*(?:这个|那个)$/g, '').trim()
  if (!trimmed || /^\s*$/.test(trimmed)) return ''
  const drivePaths = trimmed.match(/(?<![A-Za-z])[A-Za-z]:[\\/]/g) ?? []
  if (drivePaths.length > 1) return ''
  return trimmed
}

// 「读一下 D:\a.txt 的前两行」里的「的前两行」不是路径的一部分；只裁掉明确的量词尾巴，不碰路径里的空格。
function stripQualifier(value) {
  let out = String(value)
  const de = out.search(/\s+的(?![\\/])/)
  if (de > 0) out = out.slice(0, de)
  out = out.replace(/\s*(?:前|后|头|尾|开头|结尾)\s*(?:\d+|[一二三四五六七八九十百]+)?\s*(?:行|字节|字符|个字符|部分)?\s*$/, '')
  out = out.replace(/\s*(?:内容|全文|全部|文本|整个文件)\s*$/, '')
  return out.trim()
}

function isDirectoryish(target) {
  return /[\\/]$/.test(target) || /^(?:[A-Za-z]:)?[\\/]?$/.test(target) || /(?:目录|文件夹|盘)$/.test(target) || /^(?:\$env:[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%)$/.test(target)
}

function looksLikePath(target) {
  // 环境变量开头的路径也算（`$env:USERPROFILE\.gitconfig`、`%APPDATA%\x`），不必知道真实用户名
  if (/^(?:\$env:[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%)[\\/]/.test(target)) return true
  return /(?<![A-Za-z])[A-Za-z]:[\\/]|^\\\\|^[\\/]|^\.{1,2}[\\/]|^~[\\/]/.test(target) || /^\S+\.\w{1,6}$/.test(target)
}

// 返回 { name, arguments, promptless: true } 或 null。
export function resolveLocalRoute({ text, actions, cwd }) {
  const message = String(text ?? '').trim()
  if (!message || message.length > MAX_CHARS) return null
  if (QUESTION.test(message) || COMPOUND.test(message) || ONLINE.test(message)) return null

  const candidates = []
  // 目标在前的说法先判（更具体）：「<路径> 里写的啥」「<路径> 下有什么」「把 <路径> 读给我听」
  const tailRead = new RegExp(`^${POLITE}\\s*(?:看看|看一下|看下|查看|瞧瞧)?\\s*(.+?)\\s*(?:里面|里)?\\s*(?:是)?(?:写的|写了|内容是|内容为)\\s*(?:啥|什么|什么内容|哪些内容|啥内容)?\\s*[。!！]*$`, 'i').exec(message)
  if (tailRead) candidates.push({ name: 'file_read', raw: tailRead[1], expectDir: false })
  const baReading = /^把\s*(.+?)\s*(?:读|念)(?:给我听|给我看|一下|一读)?\s*[。!！]*$/.exec(message)
  if (baReading) candidates.push({ name: 'file_read', raw: baReading[1], expectDir: false })
  const tailList = new RegExp(`^${POLITE}\\s*(?:看看|看一下|看下|查看|瞧瞧|列一下|列出)?\\s*(.+?)\\s*(?:下面|下|里面|里|中)?\\s*(?:都)?(?:有|放着|装了)\\s*(?:什么|啥|哪些东西|哪些文件|哪些|啥东西)\\s*[?？]*$`, 'i').exec(message)
  if (tailList) candidates.push({ name: 'file_list', raw: tailList[1], expectDir: true })
  const readMatch = new RegExp(`^${POLITE}\\s*(?:读取|读一下|读给我听|读|打开|查看一下|查看|看下|看一下|看看|瞧瞧|显示|cat)\\s+(.+)$`, 'i').exec(message)
  if (readMatch) candidates.push({ name: 'file_read', raw: readMatch[1], expectDir: false })
  const listMatch = new RegExp(`^${POLITE}\\s*(?:列出|列一下|列举|列)\\s*(?:一下)?\\s*(.+?)\\s*(?:下|里|中)?\\s*(?:的)?\\s*(?:所有|全部)?\\s*(?:文件|目录|文件夹|内容|条目|列表)?\\s*$`, 'i').exec(message)
  if (listMatch) candidates.push({ name: 'file_list', raw: listMatch[1], expectDir: true })
  const peekMatch = new RegExp(`^${POLITE}\\s*(?:看看|看一下|查看|瞧瞧)\\s*(.+?)\\s*(?:下|里|中)?\\s*(?:有(?:什么|哪些|啥)|的(?:文件|目录|内容|东西))`, 'i').exec(message)
  if (peekMatch) candidates.push({ name: 'file_list', raw: peekMatch[1], expectDir: true })
  const shellMatch = new RegExp(`^${POLITE}\\s*(?:运行|执行|跑)\\s*(?:一下)?\\s*(?:命令)?\\s*(.+)$`, 'i').exec(message)
  if (shellMatch) candidates.push({ name: 'shell_exec', raw: shellMatch[1], shell: true })

  for (const candidate of candidates) {
    if (!actions || !Object.hasOwn(actions, candidate.name)) continue
    const target = cleanTarget(candidate.raw)
    if (!target) continue
    if (candidate.shell) {
      const [first = ''] = target.split(/\s+/)
      if (!SHELL_FIRST_WORD.has(first.toLowerCase())) continue
      if (SHELL_DANGEROUS.test(target)) continue
      return { name: 'shell_exec', arguments: { command: target } }
    }
    // 目录意图和文件意图分开判：列目录不接受明显是文件的路径，读文件不接受目录形状的路径
    if (candidate.expectDir === true && /\.[A-Za-z0-9]{1,6}$/.test(target) && !/目录|文件夹/.test(target)) continue
    if (candidate.expectDir === false && isDirectoryish(target) && !looksLikePath(target)) continue
    if (!looksLikePath(target) && !isDirectoryish(target)) continue
    return { name: candidate.name, arguments: { path: target } }
  }
  return null
}

function clip(value, limit) {
  const text = String(value ?? '')
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…（已截断，原文 ${text.length} 字符）`
}

const CODE_HINTS = {
  ENOENT: '路径不存在',
  EACCES: '没有访问权限',
  EPERM: '操作不被允许',
  EISDIR: '这是目录，不是文件',
  ENOTDIR: '这不是目录',
  SIZE_LIMIT: '文件超过大小上限',
  NOT_A_FILE: '不是普通文件',
}

// 只用真实执行结果陈述，不补任何推断。
export function routeAnswer({ route, outcome }) {
  const action = route.name
  if (!outcome || outcome.ok !== true) {
    const code = outcome?.error?.code ?? outcome?.code ?? 'LOCAL_ACTION_FAILED'
    const message = CODE_HINTS[code] ?? outcome?.error?.message ?? outcome?.message ?? '本机执行失败'
    return `本机${action === 'file_list' ? '列目录' : action === 'file_read' ? '读文件' : '执行命令'}失败：${code} — ${message}`
  }
  if (action === 'file_read') {
    const body = clip(outcome.content ?? '', 12000)
    return `已读取 ${outcome.path}（${outcome.bytes} 字节）：\n\n${body}`
  }
  if (action === 'file_list') {
    const entries = Array.isArray(outcome.entries) ? outcome.entries : []
    const shown = entries.slice(0, 200).map((entry) => `${entry.type === 'directory' ? '[目录]' : entry.type === 'file' ? '[文件]' : `[${entry.type}]`} ${entry.name}`)
    const more = entries.length > shown.length ? `\n…另有 ${entries.length - shown.length} 项未列出` : ''
    return `已列出 ${outcome.path}（${entries.length} 项${outcome.truncated ? '，已达上限' : ''}）：\n${shown.join('\n')}${more}`
  }
  if (action === 'shell_exec') {
    const stdout = clip(outcome.stdout ?? '', 8000)
    const stderr = clip(outcome.stderr ?? '', 2000)
    const parts = [`已执行：${route.arguments.command}`, `退出码 ${outcome.exitCode ?? 0}`, stdout ? `输出：\n${stdout}` : '输出：（空）']
    if (stderr) parts.push(`stderr：\n${stderr}`)
    return parts.join('\n')
  }
  return `已执行 ${action}。`
}
