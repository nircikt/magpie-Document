#!/usr/bin/env node
// 真机问句回归语料工具。
//   node scripts/corpus.mjs check                       断言全部语料（等价于 tests/doc-corpus.test.mjs）
//   node scripts/corpus.mjs add "<问句>" "<expect>"      追加一条路由语料；expect = upstream 或 route:<动作名>:<path|command>
//   node scripts/corpus.mjs add-narrative "<句子>" <true|false>   追加一条“编造叙述”语料
// 语料文件在 tests/corpus/，一行一条 JSON，按出现顺序保存；真机漏一条就加一条。

import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLocalActions } from '../src/local-actions.mjs'
import { resolveLocalRoute } from '../src/local-route.mjs'
import { looksLikeFabricatedNarrative } from '../src/agent-loop.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const corpusDir = path.join(here, '..', 'tests', 'corpus')
const routingFile = path.join(corpusDir, 'routing.jsonl')
const narrativeFile = path.join(corpusDir, 'narratives.jsonl')

const load = (file) => {
  try {
    return readFileSync(file, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}
const append = (file, row) => appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')

function check() {
  const actions = createLocalActions({ cwd: process.cwd() })
  const failures = []
  for (const { text, expect } of load(routingFile)) {
    const route = resolveLocalRoute({ text, actions })
    if (expect === 'upstream') {
      if (route) failures.push({ text, expect, got: `route:${route.name}` })
      continue
    }
    const match = expect.match(/^route:([a-z_]+):([\s\S]*)$/)
    if (!match) { failures.push({ text, expect, got: 'unparsable expectation' }); continue }
    const [, name, payload] = match
    const got = route ? `${route.name}:${route.arguments.path ?? route.arguments.command}` : 'upstream'
    if (!route || route.name !== name || (route.arguments.path ?? route.arguments.command) !== payload) failures.push({ text, expect, got })
  }
  for (const { text, fabricated } of load(narrativeFile)) {
    const got = looksLikeFabricatedNarrative(text)
    if (got !== fabricated) failures.push({ text, expect: `fabricated=${fabricated}`, got: `fabricated=${got}` })
  }
  const routing = load(routingFile).length
  const narratives = load(narrativeFile).length
  if (failures.length === 0) {
    console.log(`语料全绿：routing ${routing} 条，narratives ${narratives} 条`)
    return 0
  }
  for (const failure of failures) console.log(`FAIL  ${failure.text}\n  expect ${failure.expect}\n  got    ${failure.got}`)
  console.log(`\n${failures.length} 条失败 / routing ${routing}，narratives ${narratives}`)
  return 1
}

const [command, ...rest] = process.argv.slice(2)
if (command === 'check') process.exit(check())
if (command === 'add') {
  const [text, expect] = rest
  if (!text || !expect || !/^upstream$|^route:[a-z_]+:[\s\S]+$/.test(expect)) {
    console.error('用法：node scripts/corpus.mjs add "<问句>" "upstream|route:<动作名>:<path|command>"')
    process.exit(2)
  }
  const rows = load(routingFile)
  if (rows.some((row) => row.text === text)) { console.log('已有相同问句，未重复追加'); process.exit(0) }
  append(routingFile, { text, expect })
  console.log(`已追加：${text} → ${expect}`)
  process.exit(check())
}
if (command === 'add-narrative') {
  const [text, flag] = rest
  if (!text || (flag !== 'true' && flag !== 'false')) {
    console.error('用法：node scripts/corpus.mjs add-narrative "<句子>" true|false')
    process.exit(2)
  }
  const rows = load(narrativeFile)
  if (rows.some((row) => row.text === text)) { console.log('已有相同句子，未重复追加'); process.exit(0) }
  append(narrativeFile, { text, fabricated: flag === 'true' })
  console.log(`已追加：${text} → fabricated=${flag}`)
  process.exit(check())
}
console.error('用法：node scripts/corpus.mjs check | add "<问句>" "<expect>" | add-narrative "<句子>" true|false')
process.exit(2)
