// Pure core and tools, run by node: `npm test` (node --test). The engine-facing tests
// are test/*.test.ts, run by `claude plugin test`.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { appendNote, applyFocus, applyPlanOps, archiveSettled, emptyProject, markDone, noteSection, PmError, removeNote, type Project } from '../../core/model'
import { findQuote } from '../../core/quote'
import { PM_MAX_LINES, renderBrief, renderLines, renderPmContext } from '../../core/render'
import { PROMPT_HEAD, PROMPT_TAIL, Store, VALUE_MAX, type Backend, type Key } from '../../core/store'
import { runTool, SPECS, INIT_SPEC } from '../../core/tools'
import { CLAUDE_TERMS, methodText } from '../../core/method'

const METHOD = methodText(CLAUDE_TERMS)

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
  assert.match(renderLines(p, { turnsSinceLog: 0, nudges: [] }), /focus: Search API › ranking › \[detour\] fix flaky fixture/)
  const back = applyFocus(p, { op: 'pop' }, NOW)
  assert.match(back.message, /still doing.*Back to: Search API › ranking/s)
})

test('the [pm] lines stay within its lines and carries a nudge in place of the drift line', () => {
  const p = applyFocus(seeded(), { op: 'push', node: 'n2' }, NOW).project
  const lines = renderLines(p, { turnsSinceLog: 3, nudges: [] })
  assert.ok(lines.split('\n').length <= PM_MAX_LINES)
  assert.match(lines, /done when: p95 < 50ms/)
  assert.match(lines, /outside the focus/)
  assert.match(renderLines(p, { turnsSinceLog: 3, nudges: ['last turn changed files without a pm_log'] }), /without a pm_log/)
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
  // No time line unless the host gives one; given, it is the block's last line.
  assert.doesNotMatch(ctx, /Time:/)
  const timed = renderPmContext(p, 'n2', 'Time: 2026-12-06 10:30 Europe/Paris (UTC+01:00).')
  assert.match(timed, /\nTime: 2026-12-06 10:30 Europe\/Paris \(UTC\+01:00\)\.\n<\/pm-context>$/)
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
  assert.match(await runTool('pm_done', { node: 'n1', evidence: 'bench 41ms' }, ctx), /Popped it; the focus stack is empty/)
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
  }, /pm_note remove/)
})

// ---- v0.3.0: lessons from AItelier's driver and steward history ----------------------

test('a short quote counts only as a whole recent prompt, never inside a word or a question', () => {
  const prompts = ['token parser first', '这样可以吗？', 'eyes on the bench', '同意', 'OK.']
  assert.equal(findQuote('ok', ['token parser first']), undefined)
  assert.equal(findQuote('可以', ['这样可以吗？']), undefined)
  assert.equal(findQuote('yes', ['eyes on the bench']), undefined)
  assert.ok(findQuote('同意', prompts))
  assert.ok(findQuote('ok', prompts))
  const old = ['同意', ...Array.from({ length: 12 }, (_, i) => `later prompt number ${i}`)]
  assert.equal(findQuote('同意', old), undefined)
  assert.ok(findQuote('later prompt number 0', old))
})

test('a short quote also counts as a whole line of a recent prompt, never as part of a line', () => {
  // Seen live: the human answered two questions in one message, one per line.
  const prompts = ['goal 是一个autonomous 阶段， pm是一个long running session， 一个pm应该能包括多个goal。\nQ6 加上。']
  assert.ok(findQuote('Q6 加上。', prompts))
  assert.equal(findQuote('加上', prompts), undefined)
  assert.equal(findQuote('可以', ['第一行\n这样可以吗？']), undefined)
  assert.ok(findQuote('同意', ['看了一下\r\n同意\n下一步做 Codex']))
  const old = ['ok\nship it', ...Array.from({ length: 12 }, (_, i) => `later prompt number ${i}`)]
  assert.equal(findQuote('ok', old), undefined)
})

test('a long paste keeps its head and tail, so a decision at either end can be quoted', async () => {
  const store = new Store(memBackend())
  const long = `Decision up front: use SQLite. ${'filler '.repeat(4000)} And at the end: ship on Friday.`
  await store.rememberPrompt(long, NOW)
  const [kept] = await store.prompts()
  assert.ok(kept!.length <= PROMPT_HEAD + PROMPT_TAIL + 10)
  assert.ok(findQuote('use SQLite', [kept!]))
  assert.ok(findQuote('ship on Friday', [kept!]))
})

test('the brief shows permanent notes, every decision in force, review waiting and workers out', () => {
  let p: Project = applyFocus(seeded(), { op: 'push', node: 'n2' }, NOW).project
  p = { ...p, notes: appendNote(appendNote(p.notes, 'permanent', 'ranking is BM25 over title+body'), 'temporary', 'bench flaky on CI') }
  for (let i = 1; i <= 45; i += 1) p.decisions.push({ id: 'D' + i, at: NOW, text: `rule ${i}`, by: 'human' })
  p.plan.nodes.find(n => n.id === 'n3')!.state = 'review'
  const brief = renderBrief(p, { a7: 'n2' })
  assert.match(brief, /ranking is BM25/)
  assert.match(brief, /bench flaky on CI/)
  assert.match(brief, /- D1: rule 1\n/)
  assert.match(brief, /- D45: rule 45/)
  assert.match(brief, /Waiting for your review: n3/)
  assert.match(brief, /a7 on n2/)
  const deeper = renderBrief(applyFocus(p, { op: 'detour', title: 'fix fixture', why: 'blocks n2' }, NOW).project)
  assert.match(deeper, /n2 ranking  ◀ on stack/)
  assert.match(deeper, /fix fixture \(detour\)  ◀ focus/)
  // What binds comes before the tree.
  assert.ok(brief.indexOf('Decisions the human made') < brief.indexOf('Plan ('))
  const lines = renderLines(p, { turnsSinceLog: 0, nudges: ['edit nudge', 'dispatch nudge'], workers: { a7: 'n2' } })
  assert.match(lines, /review waiting: n3 · workers out: 1/)
  assert.match(lines, /edit nudge · dispatch nudge/)
  assert.ok(lines.split('\n').length <= PM_MAX_LINES)
})

test('the brief of a busy session stays within a working budget', () => {
  let p: Project = seeded()
  const ops = []
  for (let i = 0; i < 60; i += 1) ops.push({ op: 'add' as const, title: `task ${i} with a realistic title of some length`, parent: 'n1', done_when: 'tests pass and the human accepts' })
  p = { ...p, plan: applyPlanOps(p.plan, ops, NOW).plan }
  for (let i = 1; i <= 60; i += 1) p.decisions.push({ id: 'D' + i, at: NOW, text: `a binding rule the human stated, number ${i}, about one line long`, by: 'human' })
  for (let i = 0; i < 20; i += 1) p = { ...p, notes: appendNote(p.notes, 'permanent', `design fact ${i}: something that stays true about the system`) }
  for (let i = 0; i < 80; i += 1) p = { ...p, notes: appendNote(p.notes, 'temporary', `in flight ${i}`) }
  const brief = renderBrief(p)
  assert.ok(brief.length < 16_000, `brief is ${brief.length} chars`)
  assert.match(brief, /40 older lines: pm_status all/)
})

test('a settled subtree leaves the plan for the archive; the focus stack and open work stay', () => {
  let p: Project = applyFocus(seeded(), { op: 'push', node: 'n3' }, NOW).project
  p = { ...p, plan: markDone(markDone(p.plan, 'n2', 'bench', NOW), 'n1', 'all done', NOW) }
  p = { ...p, plan: markDone(p.plan, 'n3', 'written', NOW) }
  const r = archiveSettled(p)
  assert.deepEqual(r.archived.map(n => n.id).sort(), ['n1', 'n2'])
  assert.deepEqual(r.project.plan.nodes.map(n => n.id), ['n3'])
  assert.equal(r.project.plan.archived, 2)
})

test('a session that outgrows the limit archives settled work instead of refusing every write', async () => {
  const backend = memBackend()
  const store = new Store(backend)
  const ctx = { store, now: NOW }
  await runTool('pm_init', { goal: 'g' }, ctx)
  const long = 'x'.repeat(900)
  for (let i = 0; i < 80; i += 1) {
    await runTool('pm_plan', { ops: [{ op: 'add', title: `t${i}`, intent: long, done_when: long }] }, ctx)
    await runTool('pm_done', { node: `n${i + 1}`, evidence: 'ok' }, ctx)
  }
  const project = backend.kept.get('project') as Project
  assert.ok(JSON.stringify(project).length < VALUE_MAX)
  assert.ok((project.plan.archived ?? 0) > 0)
  assert.ok((backend.kept.get('archive') as unknown[]).length > 0)
  assert.match(await runTool('pm_status', { all: true }, ctx), /Archived nodes/)
})

test('notes can be removed by a unique match', async () => {
  let n = appendNote(appendNote(emptyProject('g').notes, 'temporary', 'bench is flaky'), 'temporary', 'bench moved to CI')
  assert.throws(() => removeNote(n, 'temporary', 'bench'), /2 temporary note lines/)
  n = removeNote(n, 'temporary', 'flaky')
  assert.equal(noteSection(n, 'temporary'), '- bench moved to CI')
  const store = new Store(memBackend())
  await runTool('pm_init', { goal: 'g' }, { store, now: NOW })
  await runTool('pm_note', { section: 'permanent', text: 'uses BM25' }, { store, now: NOW })
  assert.match(await runTool('pm_note', { op: 'remove', section: 'permanent', text: 'BM25' }, { store, now: NOW }), /Removed/)
})

test('the goal changes only with the human\'s words, and the old goal is logged', async () => {
  const store = new Store(memBackend())
  const ctx = { store, now: NOW }
  await runTool('pm_init', { goal: 'Ship search' }, ctx)
  await assert.rejects(runTool('pm_plan', { ops: [{ op: 'goal', goal: 'Ship search and ads' }] }, ctx), /quote is required/)
  await store.rememberPrompt('let us widen it: search and ads together', NOW)
  await runTool('pm_plan', { ops: [{ op: 'goal', goal: 'Ship search and ads' }], quote: 'search and ads together' }, ctx)
  assert.match(JSON.stringify(await store.readLog(1)), /goal was: Ship search/)
})

test('refusals name the ids that exist, and a stringified ops list is accepted', async () => {
  const store = new Store(memBackend())
  const ctx = { store, now: NOW }
  await runTool('pm_init', { goal: 'g' }, ctx)
  await runTool('pm_plan', { ops: JSON.stringify([{ op: 'add', title: 'a' }, { op: 'add', title: 'b' }]) }, ctx)
  await assert.rejects(runTool('pm_focus', { op: 'push', node: 'n9' }, ctx), /no node n9\. Open nodes: n1, n2/)
})

test('the method and the agents name only tools the runtime registers', () => {
  const names = new Set([INIT_SPEC, ...SPECS].map(s => s.name))
  for (const m of METHOD.matchAll(/\bpm_[a-z]+/g)) assert.ok(names.has(m[0] as never), `METHOD names ${m[0]}`)
  assert.match(METHOD, /pm-runtime:worker/)
  assert.match(METHOD, /pm-runtime:reviewer/)
})

test('ending: a proposal is one open question listing what is left; ending answers it', async () => {
  const { proposeEnd, endPlan } = await import('../../core/model')
  let p = emptyProject('Ship search')
  p = { ...p, plan: applyPlanOps(p.plan, [{ op: 'add', title: 'API' }, { op: 'add', title: 'docs' }], NOW).plan }
  p = { ...p, plan: markDone(p.plan, 'n1', 'tests pass', NOW) }
  const first = proposeEnd(p, 'API shipped', NOW)
  assert.equal(first.question.text, 'End this plan? API shipped Still open: n2 docs.')
  const again = proposeEnd(first.project, 'API shipped; docs later', NOW)
  assert.equal(again.project.questions.length, 1)
  assert.equal(again.question.id, first.question.id)
  const ended = endPlan(again.project, 'API shipped', NOW, '好的，结束吧')
  assert.deepEqual(ended.ended, { at: NOW, summary: 'API shipped', quote: '好的，结束吧' })
  assert.equal(ended.questions[0]!.status, 'answered')
  assert.throws(() => proposeEnd(p, '  ', NOW), PmError)
})

test('a pm_end proposal says the turn ends with it, unless the host supplies what happens to the turn', async () => {
  const propose = async (turnEnd?: string) => {
    const store = new Store(memBackend())
    await runTool('pm_init', { goal: 'Ship search' }, { store, now: NOW })
    return runTool('pm_end', { summary: 'shipped' }, { store, now: NOW, turnEnd })
  }
  // Claude Code and DSH: the call ends the turn; the words stay as they were.
  assert.equal(await propose(), 'Proposed ending as Q1. Your turn ends with this call: the human answers. ' +
    'If they agree, pm_end with their words as quote; if not, pm_answer withdraw and go on.')
  assert.equal(await propose('Finish your reply now.'), 'Proposed ending as Q1. Finish your reply now. ' +
    'If they agree, pm_end with their words as quote; if not, pm_answer withdraw and go on.')
})

test('an ended plan is no plan: exists is false, load refuses, init starts clean', async () => {
  const { endPlan } = await import('../../core/model')
  const store = new Store(memBackend())
  await store.init(emptyProject('Ship search'))
  await store.archive([{ id: 'n9', title: 'old', state: 'done', parent: null } as any])
  await store.save(await store.load(), endPlan(await store.load(), 'shipped', NOW))
  assert.equal(await store.exists(), false)
  await assert.rejects(store.load(), /plan ended \(shipped\)/)
  await store.init(emptyProject('Next'))
  assert.equal((await store.load()).plan.goal, 'Next')
  assert.deepEqual(await store.archived(), [])
})
