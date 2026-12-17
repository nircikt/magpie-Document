import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLocalActions } from '../src/local-actions.mjs'
import { resolveLocalRoute } from '../src/local-route.mjs'
import { looksLikeFabricatedNarrative } from '../src/agent-loop.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const readCorpus = (name) => readFileSync(path.join(here, 'corpus', name), 'utf8')
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => JSON.parse(line))

const actions = createLocalActions({ cwd: here })

test('routing corpus: every real-world phrasing keeps its verdict', () => {
  for (const { text, expect } of readCorpus('routing.jsonl')) {
    const route = resolveLocalRoute({ text, actions })
    if (expect === 'upstream') {
      assert.equal(route, null, `expected upstream: ${text}`)
      continue
    }
    const [, name, payload] = expect.match(/^route:([a-z_]+):([\s\S]*)$/)
    assert.ok(route, `expected ${name} route: ${text}`)
    assert.equal(route.name, name, text)
    assert.equal(route.arguments.path ?? route.arguments.command, payload, text)
  }
})

test('narrative corpus: fabrications are recognised, honest answers are not', () => {
  for (const { text, fabricated } of readCorpus('narratives.jsonl')) {
    assert.equal(looksLikeFabricatedNarrative(text), fabricated, text)
  }
})
