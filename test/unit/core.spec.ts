// Pure core and tools, run by node: `npm test` (node --test). The engine-facing tests
// are test/*.test.ts, run by `claude plugin test`.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { appendNote, applyFocus, applyPlanOps, emptyProject, noteSection, PmError } from '../../src/core/model'
import { findQuote } from '../../src/core/quote'
import { PIN_MAX_LINES, renderBrief, renderPin, renderPmContext } from '../../src/core/render'
import { Store, VALUE_MAX, type Backend, type Key } from '../../src/store'
import { runTool } from '../../src/tools'

const NOW = '2026-12-06T02:00:00Z'

export const memBackend = (): Backend & { kept: Map<Key, unknown> } => {
  const kept = new Map<Key, unknown>()
  return {
    kept,
    get: async k => structuredClone(kept.get(k)),
    set: async (k, v) => {
      if (JSON.stringify(v).length > 100_000) throw new Error('the engine refuses a value over 100,000 characters')
      kept.set(k, structuredClone(v))
    },
  }
}

const seeded = () => {
  const { plan } = applyPlanOps(emptyProject('Ship search').plan, [
    { op: 'add', title: 'Search API' },
    { op: 'add', title: 'ranking', parent: 'n1', done_when: 'p95 < 50ms on the bench' },
    { op: 'add', title: 'docs' },
  ], NOW)
  return { ...emptyProject('Ship search'), plan }
}

test('plan ops are all or none', () => {
  const p = seeded()
  assert.throws(() => applyPlanOps(p.plan, [{ op: 'add', title: 'x' }, { op: 'update', id: 'n99', title: 'y' }], NOW), PmError)
  assert.equal(p.plan.nodes.length, 3)
})

test('done goes through pm_done, and a node cannot move under its own descendant', () => {
  const p = seeded()
  assert.throws(() => applyPlanOps(p.plan, [{ op: 'update', id: 'n2', state: 'done' as never }], NOW), /pm_done/)
  assert.throws(() => applyPlanOps(p.plan, [{ op: 'update', id: 'n1', parent: 'n2' }], NOW), /descendant/)
})

test('a detour goes under the current focus and popping returns to it', () => {
  let p = applyFocus(seeded(), { op: 'push', node: 'n2' }, NOW).project
  assert.equal(p.plan.nodes.find(n => n.id === 'n2')?.state, 'doing')
  const d = applyFocus(p, { op: 'detour', title: 'fix flaky fixture', why: 'blocks n2 tests' }, NOW)
  p = d.project
  assert.match(d.message, /pop back to: Search API › ranking/)
  const detour = p.plan.nodes.at(-1)!
  assert.deepEqual([detour.parent, detour.detour, p.focus.length], ['n2', true, 2])
  assert.match(renderPin(p, { turnsSinceLog: 0, nudges: [] }), /focus: Search API › ranking › \[detour\] fix flaky fixture/)
  const back = applyFocus(p, { op: 'pop' }, NOW)
  assert.match(back.message, /still doing.*Back to: Search API › ranking/s)
})

test('the pin stays within its lines and carries a nudge in place of the drift line', () => {
  const p = applyFocus(seeded(), { op: 'push', node: 'n2' }, NOW).project
  const pin = renderPin(p, { turnsSinceLog: 3, nudges: [] })
  assert.ok(pin.split('\n').length <= PIN_MAX_LINES)
  assert.match(pin, /done when: p95 < 50ms/)
  assert.match(pin, /outside the focus/)
  assert.match(renderPin(p, { turnsSinceLog: 3, nudges: ['last turn changed files without a pm_log'] }), /without a pm_log/)
})

test('quotes are matched loosely on form and strictly on words', () => {
  const prompts = ['好的，就用 SQLite，不要 Postgres。', 'ok let us go']
  assert.ok(findQuote('就用SQLite, 不要Postgres', prompts))
  assert.ok(findQuote('"OK, let us go"', prompts))
  assert.equal(findQuote('use Postgres', prompts), undefined)
  assert.equal(findQuote('。', prompts), undefined)
})

test('notes append into their section', () => {
  let n = emptyProject('g').notes
  n = appendNote(n, 'permanent', 'search uses BM25')
  n = appendNote(n, 'temporary', 'bench is flaky')
  assert.equal(noteSection(n, 'permanent'), '- search uses BM25')
  assert.equal(noteSection(n, 'temporary'), '- bench is flaky')
})

test('pm-context carries the node, the binding decisions and the open questions, nothing procedural', () => {
  const p = seeded()
  p.decisions.push(
    { id: 'D1', at: NOW, text: 'no Postgres', by: 'human' },
    { id: 'D2', at: NOW, text: 'docs in English', by: 'human', node: 'n3' },
    { id: 'D3', at: NOW, text: 'p95 budget is 50ms', by: 'human', node: 'n1' },
  )
  p.questions.push({ id: 'Q1', text: 'which bench?', node: 'n2', status: 'open', asked_at: NOW })
  const ctx = renderPmContext(p, 'n2')
  assert.match(ctx, /Node n2: ranking/)
  assert.match(ctx, /D1/)
  assert.match(ctx, /D3/)
  assert.doesNotMatch(ctx, /D2/)
  assert.match(ctx, /Q1: which bench/)
})

test('tools: init, plan, focus, decide with a real quote, refuse an invented one, done', async () => {
  const backend = memBackend()
  const store = new Store(backend)
  const ctx = { store, now: NOW }
  await assert.rejects(runTool('pm_status', {}, ctx), /pm_init/)
  await runTool('pm_init', { goal: 'Ship search' }, ctx)
  await runTool('pm_plan', { ops: [{ op: 'add', title: 'Search API' }] }, ctx)
  assert.match(await runTool('pm_focus', { op: 'push', node: 'n1' }, ctx), /Now: Search API/)
  await store.rememberPrompt('Let us use SQLite, not Postgres.', NOW)
  assert.match(await runTool('pm_decide', { text: 'SQLite, not Postgres', quote: 'use SQLite, not Postgres' }, ctx), /D1/)
  await assert.rejects(runTool('pm_decide', { text: 'use Redis', quote: 'use Redis' }, ctx), /quote not found/)
  await assert.rejects(runTool('pm_done', { node: 'n1', evidence: ' ' }, ctx), /evidence/)
  assert.match(await runTool('pm_done', { node: 'n1', evidence: 'bench 41ms' }, ctx), /still on top/)
  assert.equal((backend.kept.get('decisions') as unknown[]).length, 1)
  const status = await runTool('pm_status', {}, ctx)
  assert.match(status, /\[x\] n1 Search API/)
  assert.match(status, /D1: SQLite, not Postgres/)
  assert.match(status, /Recent log:/)
})

test('the brief folds a settled subtree', () => {
  let p = seeded()
  p.plan.nodes.find(n => n.id === 'n1')!.state = 'done'
  p.plan.nodes.find(n => n.id === 'n2')!.state = 'done'
  const brief = renderBrief(p)
  assert.match(brief, /\[x\] n1 Search API\n  … 1 settled/)
  assert.doesNotMatch(brief, /ranking/)
})

test('the kept values stay under the engine\'s per-value limit', async () => {
  const backend = memBackend()
  const store = new Store(backend)
  await runTool('pm_init', { goal: 'g' }, { store, now: NOW })
  for (let i = 0; i < 400; i += 1) await store.rememberPrompt('x'.repeat(3000), NOW)
  for (let i = 0; i < 400; i += 1) await store.log({ at: NOW, kind: 'turn', text: 'y'.repeat(1000) })
  assert.ok(JSON.stringify(backend.kept.get('prompts')).length <= VALUE_MAX)
  assert.ok(JSON.stringify(backend.kept.get('log')).length <= VALUE_MAX)
  assert.equal((await store.prompts()).length > 0, true)
  const big = 'z'.repeat(2000)
  await assert.rejects(async () => {
    for (let i = 0; i < 60; i += 1) await runTool('pm_note', { section: 'temporary', text: big }, { store, now: NOW })
  }, /trim the temporary notes/)
})
