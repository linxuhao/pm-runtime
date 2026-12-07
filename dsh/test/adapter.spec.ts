// The DSH adapter's pieces against fake DSH objects: the sidecar journal, the fork pointer,
// the refusal for subagents, the goal pause, the per-step messages, dispatch and report.
// Run by node with the repository's resolver: `npm test` at the root.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, appendFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

import { Journal, lastPointer, fileOf } from '../adapter/journal'
import { METHOD, PmRuntime, REFUSAL, SOURCE_KIND, type DshAgent, type DshEvent, type DshMessage, type DshSession, type GoalView } from '../adapter/runtime'
import { childRole, DSH_TERMS, REVIEWER_TEXT, WORKER_TEXT } from '../adapter/terms'
import { INIT_SPEC, SPECS } from '../src/tools'

const T0 = Date.UTC(2026, 11, 7, 9, 0)
const BASE = mkdtempSync(join(tmpdir(), 'pm-dsh-unit-'))
after(() => rmSync(BASE, { recursive: true, force: true }))
const dir = () => mkdtempSync(join(BASE, 'books-'))

// ---- fakes ---------------------------------------------------------------------------

type FakeSession = DshSession & { events: DshEvent[] }
const session = (id: string, header: DshSession['header'] = {}, events: DshEvent[] = [], inheritedEventCount = 0): FakeSession => {
  const s: FakeSession = {
    id, header, inheritedEventCount, events,
    get seq() { return s.events.length },
    snapshotEvents: (from = 0, to = s.events.length) => s.events.slice(from, to),
    append: (type, data) => { s.events.push({ type, seq: s.events.length, data }) },
  }
  return s
}

type Registered = { tools: any[]; sections: any[] }
const agent = (s: DshSession): DshAgent & { reg: Registered; injected: DshMessage[] } => {
  const reg: Registered = { tools: [], sections: [] }
  const injected: DshMessage[] = []
  return {
    id: s.id, session: s, reg, injected,
    ctx: { tools: { register: (d: any) => reg.tools.push(d) }, systemPrompt: { section: (x: any) => reg.sections.push(x) } },
    inject: m => injected.push(m),
  }
}

const human = (text: string): DshMessage => ({ id: 'm', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

const setup = (over: { goals?: GoalView } = {}) => {
  const clock = { ms: T0 }
  const goal = { view: over.goals, paused: [] as unknown[] }
  const pm = new PmRuntime({
    config: { stateDir: dir(), timezone: 'UTC' },
    clock: () => clock.ms,
    goals: () => ({ get: () => goal.view, pause: (_a, ref) => { goal.paused.push(ref); goal.view = { ...goal.view!, phase: 'paused' } } }),
  })
  const root = session('root')
  const a = agent(root)
  /** One step: the hook's own decision, then the message it appended (if any) lands in the log. */
  const step = async (who: DshAgent, messages: DshMessage[]) => {
    const d: any = await pm.preStep({ agent: who }, async () => ({ kind: 'enter', messages }))
    const added = d.messages.slice(messages.length) as DshMessage[]
    const s = who.session as FakeSession
    for (const m of d.messages) emit(s, 'user/message', m)
    return added
  }
  const emit = (s: FakeSession, type: string, data: unknown) => {
    const e = { type, seq: s.events.length, data }
    s.events.push(e)
    pm.sessionEvent(s, e)
  }
  const call = (name: string, args: Record<string, unknown>, who: DshAgent = a, ended = { n: 0 }) =>
    pm.runPm(name as any, args, { agent: who, concludeTurn: () => { ended.n += 1 } })
  return { pm, root, a, step, emit, call, clock, goal }
}

const text = (m: DshMessage) => m.content.map(b => b.text).join('')

// ---- the sidecar journal ----------------------------------------------------------------

test('the journal keeps each change as one line, reopens to the same books, and writes a log append as its delta', async () => {
  const d = dir()
  let seq = 3
  const j = await Journal.open(d, 'sess-1', () => seq)
  await j.set('project', { plan: 1 })
  const log = Array.from({ length: 50 }, (_, i) => ({ at: 't', kind: 'k', text: `line ${i} ${'x'.repeat(100)}` }))
  await j.set('log', log)
  seq = 7
  await j.set('log', [...log.slice(1), { at: 't', kind: 'k', text: 'new' }])
  const lines = readFileSync(fileOf(d, 'sess-1'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(lines.length, 3)
  assert.deepEqual(lines.map(l => [l.rev, l.seq, l.key]), [[1, 3, 'project'], [2, 3, 'log'], [3, 7, 'log']])
  assert.deepEqual([lines[2].drop, lines[2].push.length], [1, 1])
  assert.ok(JSON.stringify(lines[2]).length < 200, 'the append is written as its delta, not the whole log')
  // A line cut by a crash is skipped; what came before stands.
  appendFileSync(fileOf(d, 'sess-1'), '{"rev":4,"seq":8,"key":"proj')
  const again = await Journal.open(d, 'sess-1', () => 9)
  assert.equal(again.rev, 3)
  assert.deepEqual(await again.get('project'), { plan: 1 })
  assert.equal(((await again.get('log')) as any[]).at(-1).text, 'new')
  assert.equal(((await again.get('log')) as any[]).length, 50)
  // A value read is a copy: changing it changes nothing kept.
  ;((await again.get('project')) as any).plan = 2
  assert.deepEqual(again.peek('project'), { plan: 1 })
})

test('a fork copies its source\'s journal up to the cut, found through the last pointer it inherited', async () => {
  const d = dir()
  let seq = 0
  const parent = await Journal.open(d, 'parent', () => seq)
  seq = 2; await parent.set('project', { v: 'at 2' })
  seq = 5; await parent.set('decisions', ['d1'])
  seq = 9; await parent.set('project', { v: 'at 9, after the cut' })
  const events: DshEvent[] = [
    { type: 'user/message', seq: 3, data: { source: { kind: SOURCE_KIND, pmSession: 'parent', ledgerRev: 1 } } },
    { type: 'tool/result', seq: 5, data: { meta: { pmSession: 'parent', ledgerRev: 2 } } },
    { type: 'assistant/message', seq: 6, data: {} },
  ]
  const from = lastPointer(events)
  assert.deepEqual(from, { pmSession: 'parent', ledgerRev: 2 })
  // The fork inherited events 0..6 (inheritedEventCount 7): entries written up to then come along.
  const fork = await Journal.open(d, 'fork', () => 8, { from: from!, cut: 7 })
  assert.deepEqual(fork.peek('project'), { v: 'at 2' })
  assert.deepEqual(fork.peek('decisions'), ['d1'])
  await fork.set('project', { v: 'the fork\'s own' })
  // The fork writes its own file; the source is untouched, and a reopen keeps the fork's copy.
  assert.deepEqual((await Journal.open(d, 'parent', () => 10)).peek('project'), { v: 'at 9, after the cut' })
  assert.deepEqual((await Journal.open(d, 'fork', () => 10, { from: from!, cut: 7 })).peek('project'), { v: 'the fork\'s own' })
  assert.equal(lastPointer([{ type: 'user/message', seq: 0, data: { source: { kind: 'user' } } }]), undefined)
})

test('a forked root session opens with its source\'s books through the runtime', async () => {
  const { pm, a, step, call, root } = setup()
  await step(a, [human('Ship search, please')])
  await call('pm_init', { goal: 'Ship search' })
  await call('pm_plan', { ops: [{ op: 'add', title: 'API' }] })
  const [msg] = await step(a, [human('go on')])
  assert.equal(msg!.source.pmSession, 'root')
  // DSH's fork: the inherited prefix, the seed marker, a new id, no parentSession.
  const forked = session('fork1', { isSeeded: true }, [...root.events.map(e => ({ ...e }))], root.events.length)
  forked.events.push({ type: 'session/end-seed', seq: forked.events.length, data: { inherited: true } })
  const fa = agent(forked)
  await pm.agentCreated(fa)
  assert.equal(fa.reg.tools.length, 11)
  const status = await pm.runPm('pm_status', {}, { agent: fa })
  assert.match(status.text, /Goal: Ship search[\s\S]*n1 API/)
  assert.equal(status.pm.pmSession, 'fork1')
  assert.equal(pm.fired.fork, 1)
})

// ---- tools: the root gets them, a subagent is refused ----------------------------------------

test('the root agent gets all eleven pm_* tools and both sections at creation; a subagent gets none', async () => {
  const { pm, a } = setup()
  await pm.agentCreated(a)
  assert.deepEqual(a.reg.tools.map(t => t.name), [INIT_SPEC.name, ...SPECS.map(s => s.name)])
  assert.deepEqual(a.reg.sections.map(s => s.name), ['pm-runtime:time', 'pm-runtime:method'])
  const method = a.reg.sections[1]
  assert.equal(method.text(), '', 'no method without a plan')
  const child = agent(session('kid', { origin: 'subagent', parentSession: 'root' }))
  await pm.agentCreated(child)
  assert.deepEqual(child.reg.tools, [])
  await pm.runPm('pm_init', { goal: 'Ship search' }, { agent: a })
  assert.equal(method.text(), METHOD)
})

test('a subagent calling a pm_* tool is refused; without a plan only pm_init works', async () => {
  const { a, call } = setup()
  const child = agent(session('kid', { origin: 'subagent', parentSession: 'root' }))
  await assert.rejects(call('pm_log', { text: 'x' }, child), { message: REFUSAL })
  await assert.rejects(call('pm_plan', { ops: [] }), /no plan yet/)
  const init = await call('pm_init', { goal: 'Ship search' })
  assert.ok(init.text.startsWith('Started the plan.') && init.text.endsWith(METHOD.slice(-60)))
  assert.deepEqual(init.pm, { pmSession: 'root', ledgerRev: (await call('pm_status', {})).pm.ledgerRev })
  void a
})

test('the tool definitions keep to DSH\'s schema subset and render the text; the pointer rides in meta', async t => {
  const { pm } = setup()
  const def = pm.toolDefinition(SPECS.find(s => s.name === 'pm_plan')!)
  assert.deepEqual(def.output.render(undefined, { text: 'Plan updated.', pm: { pmSession: 'r', ledgerRev: 3 } }), [{ type: 'text', text: 'Plan updated.' }])
  assert.deepEqual(def.output.presentationMeta(undefined, { text: 'x', pm: { pmSession: 'r', ledgerRev: 3 } }), { pmSession: 'r', ledgerRev: 3 })
  const entry = process.env.PM_DSH_ENTRY ?? join(process.env.HOME ?? '', '.local/share/aitelier-dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')
  if (!existsSync(entry)) return t.skip(`no DSH at ${entry}`)
  const { assertSupportedJsonSchema } = await import(createRequire(entry).resolve('@deepseek-ai/dsh-tools'))
  for (const spec of [INIT_SPEC, ...SPECS]) assertSupportedJsonSchema(spec.inputSchema)
  assertSupportedJsonSchema(def.output.schema)
})

// ---- pm_end: the turn ends and an active goal is paused ----------------------------------------

test('a pm_end proposal concludes the turn and pauses an active goal; agreeing ends the plan', async () => {
  const { a, step, call, goal } = setup({ goals: { id: 'g1', revision: 4, phase: 'active' } })
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  const ended = { n: 0 }
  const proposal = await call('pm_end', { summary: 'all shipped' }, a, ended)
  assert.equal(ended.n, 1)
  assert.deepEqual(goal.paused, [{ id: 'g1', revision: 4 }])
  assert.match(proposal.text, /^Proposed ending as Q1\.[\s\S]*\/goal resume/)
  // A goal already paused, or none, is left alone.
  await call('pm_end', { summary: 'again' }, a, ended)
  assert.deepEqual([ended.n, goal.paused.length], [2, 1])
  await step(a, [human('yes, we are done here')])
  const end = await call('pm_end', { summary: 'all shipped', quote: 'yes, we are done here' }, a, ended)
  assert.equal(ended.n, 2, 'ending with the human\'s words does not end the turn')
  assert.match(end.text, /^The plan has ended/)
})

// ---- the per-step messages ---------------------------------------------------------------------

test('a human message gets [time]; with a plan the brief first, then [pm] lines; never a rewrite of earlier messages', async () => {
  const { a, step, call, clock } = setup()
  const [t0] = await step(a, [human('Can we ship search this week?')])
  assert.equal(text(t0!), '[time] 2026-12-07 09:00 UTC (UTC+00:00)')
  await call('pm_init', { goal: 'Ship search' })
  // The prompt typed before pm_init can be quoted.
  await call('pm_decide', { text: 'this week', quote: 'ship search this week' })
  await call('pm_plan', { ops: [{ op: 'add', title: 'API', done_when: 'p95 < 50ms' }] })
  await call('pm_focus', { op: 'push', node: 'n1' })
  clock.ms += 120_000
  const [first] = await step(a, [human('start with the API')])
  assert.match(text(first!), /^\[time\] 2026-12-07 09:02 UTC \(UTC\+00:00\)\n<pm-brief>[\s\S]*<\/pm-brief>\n\[pm\] goal: Ship search\n/)
  assert.equal(first!.source.form, 'snapshot')
  assert.equal(first!.source.pmEpoch, 0)
  const [second] = await step(a, [human('and then?')])
  assert.ok(!text(second!).includes('<pm-brief>'))
  assert.match(text(second!), /\[pm\] n1 done when: p95 < 50ms/)
  assert.equal(second!.source.form, 'notice')
  assert.ok(second!.source.ledgerRev > first!.source.ledgerRev - 1)
  // A step with only tool results gets nothing; a goal round gets the time only.
  assert.deepEqual(await step(a, []), [])
  const [round] = await step(a, [{ id: 'g', role: 'user', content: [{ type: 'text', text: 'continue the goal' }], source: { kind: 'goal' } }])
  assert.match(text(round!), /^\[time\] [^\n]+$/)
})

test('after a compaction the next step carries the brief, counted, and the human\'s next words get lines only', async () => {
  const { pm, a, root, step, call, emit } = setup()
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  await step(a, [human('first')])
  emit(root, 'compaction/end', { turn: 2 })
  const [after] = await step(a, [])
  assert.match(text(after!), /^<pm-brief>[\s\S]*\[pm\] The conversation was compacted\./)
  assert.equal(after!.source.pmEpoch, root.events.findLast(e => e.type === 'compaction/end')!.seq)
  const [next] = await step(a, [human('go on')])
  assert.ok(!text(next!).includes('<pm-brief>'))
  const doctor = await pm.command({ agent: a, rawInput: ' doctor' })
  assert.match(doctor.text, /compactions: 1, with the brief appended: 1/)
  // A failed compaction changes nothing.
  emit(root, 'compaction/end', { turn: 3, error: 'no' })
  assert.deepEqual(await step(a, []), [])
})

test('a compaction that retried its request (no pre-step) appends the brief before the request, once', async () => {
  const { pm, a, root, step, call, emit } = setup()
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  await step(a, [human('first')])
  emit(root, 'compaction/end', { turn: 2 })
  const config = { model: 'm' }
  assert.equal(await pm.beforeRequest({ agent: a }, async () => config), config)
  const appended = root.events.at(-1)!
  assert.equal(appended.type, 'user/message')
  assert.match(text(appended.data), /^<pm-brief>[\s\S]*The conversation was compacted/)
  pm.sessionEvent(root, appended)
  const n = root.events.length
  await pm.beforeRequest({ agent: a }, async () => config)
  assert.deepEqual(await step(a, []), [])
  assert.equal(root.events.length, n + 0, 'the brief is not appended twice')
})

test('a tool result carries a newer [time] once a minute has passed since the model last saw one', async () => {
  const { pm, a, step, clock } = setup()
  await step(a, [human('hello')])
  const accept = async () => ({ kind: 'accept' })
  const ok = { content: [{ type: 'text', text: 'ok' }] }
  assert.deepEqual(await pm.postExecute({ agent: a }, ok, accept), { kind: 'accept' })
  clock.ms += 61_000
  const d = await pm.postExecute({ agent: a }, ok, accept)
  assert.deepEqual(d.content, [{ type: 'text', text: 'ok' }, { type: 'text', text: '[time] 2026-12-07 09:01 UTC (UTC+00:00)' }])
  clock.ms += 61_000
  assert.deepEqual(await pm.postExecute({ agent: a }, { ...ok, isError: true }, accept), { kind: 'accept' })
  const child = agent(session('kid', { origin: 'subagent', parentSession: 'root' }))
  assert.deepEqual(await pm.postExecute({ agent: child }, ok, accept), { kind: 'accept' })
})

// ---- dispatch and report ---------------------------------------------------------------------

test('a child whose prompt names its node gets the worker text and <pm-context>; its report moves the node to review', async () => {
  const { pm, a, root, step, call, emit } = setup()
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  await call('pm_plan', { ops: [{ op: 'add', title: 'API', intent: 'serve queries' }, { op: 'add', title: 'docs' }] })
  await call('pm_focus', { op: 'push', node: 'n2' })
  emit(root, 'tool/call', { callId: 'call-7', name: 'subagent', arguments: JSON.stringify({ description: 'build the API', prompt: 'node: n1\nBuild the query API.' }) })
  const kid = agent(session('kid', { origin: 'subagent', parentSession: 'root' }))
  const [ctx] = await step(kid, [human('node: n1\nBuild the query API.')])
  assert.ok(text(ctx!).startsWith(WORKER_TEXT))
  assert.match(text(ctx!), /<pm-context>[\s\S]*Node n1: API[\s\S]*Intent: serve queries[\s\S]*<\/pm-context>$/)
  // Only its first step; an exploration child without a node line gets nothing.
  assert.deepEqual(await step(kid, [human('more')]), [])
  const scout = agent(session('scout', { origin: 'subagent', parentSession: 'root' }))
  assert.deepEqual(await step(scout, [human('look around the repo')]), [])
  const rt = await pm.books.get('root')!.store.runtime()
  assert.deepEqual([rt.dispatches, rt.calls], [{ kid: 'n1' }, { 'call-7': 'n1' }])
  await pm.subagentEnd({ id: 'scout', parentSessionId: 'root', stopReason: 'completed' })
  await pm.subagentEnd({ id: 'kid', parentSessionId: 'root', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'API built, tests pass' }] })
  const status = await call('pm_status', {})
  assert.match(status.text, /\[\?\] n1 API/)
  assert.match(status.text, /report n1: kid completed: API built, tests pass/)
  assert.doesNotMatch(status.text, /scout/)
  // It runs again (a follow-up message): it keeps its node.
  pm.subagentStart({ id: 'kid', parentSessionId: 'root' })
  await pm.books.get('root')!.chain
  assert.deepEqual((await pm.books.get('root')!.store.runtime()).dispatches, { kid: 'n1' })
})

test('a reviewer gets the reviewer text; a child that did not complete leaves a nudge for the next prompt', async () => {
  const { pm, a, step, call } = setup()
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  await call('pm_plan', { ops: [{ op: 'add', title: 'API' }] })
  const rev = agent(session('rev', { origin: 'subagent', parentSession: 'root' }))
  const [ctx] = await step(rev, [human('review: n1\nCheck the API work.')])
  assert.ok(text(ctx!).startsWith(REVIEWER_TEXT))
  const w = agent(session('w2', { origin: 'subagent', parentSession: 'root' }))
  await step(w, [human('node: n1\nTry again.')])
  await pm.subagentEnd({ id: 'w2', parentSessionId: 'root', stopReason: 'error' })
  await pm.subagentEnd({ id: 'rev', parentSessionId: 'root', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Verdict: done' }] })
  const [lines] = await step(a, [human('what now?')])
  assert.match(text(lines!), /\[pm\] the worker w2 on n1 error: read what it wrote/)
  assert.match((await call('pm_status', {})).text, /\[ \] n1 API/, 'a reviewer\'s report and a failed worker move nothing')
})

test('a child that compacted gets its node\'s facts again at its next step', async () => {
  const { pm, a, step, call, emit } = setup()
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  await call('pm_plan', { ops: [{ op: 'add', title: 'API' }] })
  const kidSession = session('kid', { origin: 'subagent', parentSession: 'root' })
  const kid = agent(kidSession)
  await step(kid, [human('node: n1\nBuild it.')])
  emit(kidSession, 'compaction/end', { turn: 1 })
  const [again] = await step(kid, [])
  assert.match(text(again!), /^<pm-context>[\s\S]*Node n1: API[\s\S]*Your context was compacted/)
  void pm
})

// ---- turns and /pm ----------------------------------------------------------------------

test('a turn that edited without a pm_log, or worked long without a dispatch, is nudged at the next prompt', async () => {
  const { pm, a, root, step, call, emit } = setup()
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  emit(root, 'turn/start', { turn: 3 })
  for (let i = 0; i < 8; i += 1) pm.toolResult({ agent: a, name: i % 2 ? 'edit' : 'bash' })
  emit(root, 'turn/end', { turn: 3, reason: 'completed' })
  await pm.books.get('root')!.chain
  const [lines] = await step(a, [human('next')])
  assert.match(text(lines!), /changed files without a pm_log/)
  assert.match(text(lines!), /goes to a subagent whose prompt names its node, so your context keeps the plan/)
  emit(root, 'turn/start', { turn: 4 })
  pm.toolResult({ agent: a, name: 'edit' })
  await call('pm_log', { text: 'edited the API' })
  emit(root, 'turn/end', { turn: 4, reason: 'completed' })
  await pm.books.get('root')!.chain
  const [quiet] = await step(a, [human('next')])
  assert.doesNotMatch(text(quiet!), /without a pm_log/)
})

test('/pm prints the books, records a human decision, and tells the model through an injected message', async () => {
  const { pm, a, step, call } = setup()
  const none = await pm.command({ agent: a, rawInput: '' })
  assert.match(none.text, /No plan in this session yet\. Ask the agent to start one/)
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  assert.match((await pm.command({ agent: a, rawInput: ' status' })).text, /^<pm-brief>/)
  const decided = await pm.command({ agent: a, rawInput: ' decide no new dependencies' })
  assert.deepEqual(decided, { kind: 'success', text: 'Recorded D1: no new dependencies' })
  assert.equal(a.injected.length, 1)
  assert.equal(text(a.injected[0]!), 'The human recorded decision D1 themselves: no new dependencies')
  assert.equal(a.injected[0]!.source.kind, SOURCE_KIND)
  const child = agent(session('kid', { origin: 'subagent', parentSession: 'root' }))
  assert.equal((await pm.command({ agent: child, rawInput: '' })).kind, 'error')
})

// ---- the words ----------------------------------------------------------------------------

test('the DSH method names DSH\'s tools and none of Claude Code\'s', () => {
  for (const word of ['Agent tool', 'subagent_type', 'pm-runtime:worker', 'pm-runtime:reviewer', 'isolation:', 'Claude']) {
    assert.ok(!METHOD.includes(word), `still says ${word}`)
  }
  assert.match(METHOD, /goes to a subagent: the subagent tool, with a prompt that has a line\n {2}"node: <id>"\./)
  assert.match(METHOD, /\/goal resume/)
  assert.equal(DSH_TERMS.endCommand, 'their /pm end')
  assert.deepEqual(childRole('Build it.\nnode: n12\n'), { kind: 'worker', named: 'n12' })
  assert.deepEqual(childRole('review: n3'), { kind: 'reviewer', named: 'n3' })
  assert.equal(childRole('the node: n3 is mentioned in passing'), undefined)
})

test('the worker and reviewer texts are the Claude Code plugin\'s agents, word for word', () => {
  const body = (name: string) => readFileSync(new URL(`../../claude/agents/${name}.md`, import.meta.url), 'utf8').replace(/^---\n[\s\S]*?\n---\n\n/, '').trimEnd()
  assert.equal(WORKER_TEXT, body('worker'))
  assert.equal(REVIEWER_TEXT, body('reviewer'))
})
