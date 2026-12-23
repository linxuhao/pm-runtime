// The DSH adapter's pieces against fake DSH objects: the sidecar journal, the fork pointer,
// the refusal for subagents, the goal pause, the per-step messages, dispatch and report.
// Run by node with the repository's resolver: `npm test` at the root.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, appendFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

import { forkSource, Journal, fileOf, historyOf } from '../adapter/journal'
import { FORK_LINE, METHOD, PmRuntime, REFUSAL, SOURCE_KIND, type DshAgent, type DshEvent, type DshMessage, type DshSession, type GoalView } from '../adapter/runtime'
import { childRole, DSH_TERMS, REVIEWER_TEXT, WORKER_TEXT } from '../adapter/terms'
import { methodText } from '../src/method'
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

const setup = (over: { goals?: GoalView; stateDir?: string; timestamps?: boolean; timezone?: string } = {}) => {
  const clock = { ms: T0 }
  const goal = { view: over.goals, paused: [] as unknown[] }
  const pm = new PmRuntime({
    config: { stateDir: over.stateDir ?? dir(), timezone: over.timezone ?? 'UTC', timestamps: over.timestamps },
    clock: () => clock.ms,
    goals: () => ({ get: () => goal.view, pause: (_a, ref) => { goal.paused.push(ref); goal.view = { ...goal.view!, phase: 'paused' } } }),
  })
  const root = session('root')
  const a = agent(root)
  /** One step: the hook's own decision, then the message it appended (if any) lands in the log. */
  const step = async (who: DshAgent, messages: DshMessage[], n = 1, claimed = messages) => {
    const d: any = await pm.preStep({ agent: who, step: n, messages: claimed }, async () => ({ kind: 'enter', messages }))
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
  const again = await Journal.open(d, 'sess-1', () => 9)
  assert.equal(again.rev, 3)
  assert.deepEqual(await again.get('project'), { plan: 1 })
  assert.deepEqual([((await again.get('log')) as any[]).at(-1).text, ((await again.get('log')) as any[]).length], ['new', 50])
  // A copy of what is read: changing it changes nothing kept.
  ;((await again.get('project')) as any).plan = 2
  assert.deepEqual(again.peek('project'), { plan: 1 })
})

test('a last line a crash cut is dropped from the file and shown; the next write starts clean and survives a reopen', async () => {
  const d = dir()
  const j = await Journal.open(d, 's', () => 1)
  await j.set('project', { v: 1 })
  appendFileSync(fileOf(d, 's'), '{"rev":2,"seq":2,"key":"pro')
  const j2 = await Journal.open(d, 's', () => 3)
  assert.deepEqual(j2.damaged, ['a last line cut by a crash (27 bytes) was dropped'])
  assert.deepEqual(j2.peek('project'), { v: 1 })
  await j2.set('project', { v: 2 })
  const j3 = await Journal.open(d, 's', () => 4)
  assert.deepEqual(j3.peek('project'), { v: 2 })
  assert.deepEqual(j3.damaged, [])
  assert.equal(readFileSync(fileOf(d, 's'), 'utf8').trim().split('\n').length, 2)
  // A last line whole but for its newline stands, and the next line goes after it.
  appendFileSync(fileOf(d, 's'), JSON.stringify({ rev: 3, seq: 5, key: 'decisions', set: ['d1'] }))
  const j4 = await Journal.open(d, 's', () => 6)
  await j4.set('project', { v: 3 })
  const j5 = await Journal.open(d, 's', () => 7)
  assert.deepEqual([j5.peek('decisions'), j5.peek('project'), j5.damaged], [['d1'], { v: 3 }, []])
  // The runtime shows it in /pm doctor.
  appendFileSync(fileOf(d, 'root'), '{"rev":1,"seq":0,"key":"pro')
  const { pm, a } = setup({ stateDir: d })
  await pm.agentCreated(a)
  assert.match((await pm.command({ agent: a, rawInput: 'doctor' })).text, /books damaged at open: a last line cut by a crash \(27 bytes\) was dropped/)
})

const msg = (seq: number, pmSession: string): DshEvent => ({ type: 'user/message', seq, data: { source: { kind: SOURCE_KIND, pmSession } } })
const marker = (seq: number): DshEvent => ({ type: 'session/end-seed', seq, data: { inherited: true } })

test('a fork takes its source\'s books before the cut: a write at the cut\'s own count belongs to the next event and stays out', async () => {
  const d = dir()
  let seq = 0
  const parent = await Journal.open(d, 'parent', () => seq)
  seq = 2; await parent.set('project', { v: 'at 2' })
  seq = 5; await parent.set('decisions', ['d1'])
  // A hook writing for the turn/end at seq 6 (the count is already 7): it belongs to event 6.
  seq = 7; parent.pin = 6; await parent.set('runtime', { turns: 1 }); parent.pin = undefined
  // Written when the count was 7, before event 7: a /pm decide between turns. A fork cut after event 6 never saw it.
  await parent.set('decisions', ['d1', 'd2'])
  seq = 9; await parent.set('project', { v: 'at 9, after the cut' })
  const events: DshEvent[] = [msg(3, 'parent'), { type: 'tool/result', seq: 5, data: { meta: { pmSession: 'parent' } } }, { type: 'turn/end', seq: 6 }]
  const from = forkSource(events, 7)
  assert.deepEqual(from, { from: 'parent', cut: 7 })
  const fork = await Journal.open(d, 'fork', () => 8, from)
  assert.deepEqual([fork.peek('project'), fork.peek('decisions'), fork.peek('runtime')], [{ v: 'at 2' }, ['d1'], { turns: 1 }])
  await fork.set('project', { v: 'the fork\'s own' })
  // The fork writes its own file; the source is untouched, and a reopen keeps the fork's books.
  assert.deepEqual((await Journal.open(d, 'parent', () => 10)).peek('project'), { v: 'at 9, after the cut' })
  assert.deepEqual((await Journal.open(d, 'fork', () => 10, from)).peek('project'), { v: 'the fork\'s own' })
  assert.equal(forkSource([{ type: 'user/message', seq: 0, data: { source: { kind: 'user' } } }], 1), undefined)
  // A stamp never goes back: a hook's write for an earlier event after a later write keeps the later stamp.
  const j = await Journal.open(d, 'mono', () => 9)
  await j.set('project', 1)
  j.pin = 4; await j.set('project', 2)
  assert.deepEqual(readFileSync(fileOf(d, 'mono'), 'utf8').trim().split('\n').map(l => JSON.parse(l).seq), [9, 9])
})

test('a fork of a fork that wrote no books of its own gets the middle fork\'s books at its cut, not its grandparent\'s later ones', async () => {
  const d = dir()
  let seq = 0
  const root = await Journal.open(d, 'root', () => seq)
  seq = 2; await root.set('project', { v: 'root at 2' })
  seq = 12; await root.set('project', { v: 'root at 12, after the middle fork' })
  // The middle fork was cut at 5 (its marker is event 5), wrote nothing and emitted no pointer up to its own event 14.
  const middle = [msg(3, 'root'), marker(5), { type: 'turn/end', seq: 9 }]
  const from = forkSource(middle, 15)
  assert.deepEqual(from, { from: 'root', cut: 5 })
  assert.deepEqual((await Journal.open(d, 'second', () => 16, from)).peek('project'), { v: 'root at 2' })
  // Once the middle fork has its own pointer, it is the source, up to the second fork's cut.
  assert.deepEqual(forkSource([...middle, msg(10, 'middle')], 15), { from: 'middle', cut: 15 })
  // A marker before the pointer is history: the pointer's session already had those books.
  assert.deepEqual(forkSource([marker(1), msg(3, 'root')], 8), { from: 'root', cut: 8 })
})

test('past its size the journal is rewritten as one snapshot; the replaced file is kept, so a fork cut before it is still served', async () => {
  const d = dir()
  let seq = 0
  const opts = { compactBytes: 600, keepSegments: 2 }
  const j = await Journal.open(d, 'big', () => seq, undefined, opts)
  for (let i = 1; i <= 30; i += 1) {
    seq = i
    await j.set('project', { v: i, pad: 'x'.repeat(60) })
  }
  assert.ok(j.compactions >= 3, `compacted ${j.compactions} times`)
  const lines = readFileSync(fileOf(d, 'big'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.ok('snapshot' in lines[0], 'the file starts with a snapshot')
  assert.ok(lines.length < 10)
  // A reopen reads the snapshot and the lines after it.
  const again = await Journal.open(d, 'big', () => 31, undefined, opts)
  assert.deepEqual([(again.peek('project') as any).v, again.rev], [30, 30])
  // Only the newest replaced files are kept.
  const kept = readdirSync(historyOf(d)).filter(n => n.startsWith('big.r'))
  assert.equal(kept.length, 2)
  // A fork cut after the snapshot is served from the journal; one cut in a kept file, from it; one older, is lost and says so.
  const snapAt = lines[0].seq
  assert.equal(((await Journal.open(d, 'f-new', () => 40, { from: 'big', cut: 30 }, opts)).peek('project') as any).v, 29)
  const oldest = Math.min(...kept.map(n => JSON.parse(readFileSync(join(historyOf(d), n), 'utf8').split('\n')[0]!).seq))
  const mid = await Journal.open(d, 'f-mid', () => 40, { from: 'big', cut: oldest + 1 }, opts)
  assert.equal((mid.peek('project') as any).v, oldest)
  assert.ok(snapAt > oldest)
  const lost = await Journal.open(d, 'f-lost', () => 40, { from: 'big', cut: 2 }, opts)
  assert.equal(lost.peek('project'), undefined)
  assert.match(lost.lost!, /before event 2 are no longer kept/)
  // The journal's history does not grow its own replaced files into a fork's.
  assert.ok(!existsSync(fileOf(d, 'f-lost')))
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

test('a fork\'s first step carries a pointer to its own books, even with nothing else to say', async () => {
  const { pm, a, step, call, root, emit } = setup({ timestamps: false })
  await step(a, [human('Ship search, please')])
  emit(root, 'tool/result', { meta: (await call('pm_init', { goal: 'Ship search' })).pm })
  const forked = session('fork1', { isSeeded: true }, [...root.events.map(e => ({ ...e }))], root.events.length)
  forked.events.push({ type: 'session/end-seed', seq: forked.events.length, data: { inherited: true } })
  const fa = agent(forked)
  await pm.agentCreated(fa)
  // A step with only tool results: nothing else to say.
  const [first] = await step(fa, [])
  assert.equal(text(first!), FORK_LINE)
  assert.equal(first!.source.pmSession, 'fork1')
  assert.deepEqual(await step(fa, []), [], 'once is enough')
  // The source itself had its pointer from pm_init: it says nothing extra.
  assert.deepEqual(await step(a, []), [])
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
  assert.deepEqual(init.pm, { pmSession: 'root' })
  void a
})

test('the tool definitions keep to DSH\'s schema subset and render the text; the pointer rides in meta', async t => {
  const { pm } = setup()
  const def = pm.toolDefinition(SPECS.find(s => s.name === 'pm_plan')!)
  assert.deepEqual(def.output.render(undefined, { text: 'Plan updated.', pm: { pmSession: 'r' } }), [{ type: 'text', text: 'Plan updated.' }])
  assert.deepEqual(def.output.presentationMeta(undefined, { text: 'x', pm: { pmSession: 'r' } }), { pmSession: 'r' })
  const entry = process.env.PM_DSH_ENTRY ?? join(process.env.HOME ?? '', '.local/share/aitelier-dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')
  if (!existsSync(entry)) return t.skip(`no DSH at ${entry}`)
  const { assertSupportedJsonSchema } = await import(createRequire(entry).resolve('@deepseek-ai/dsh-tools'))
  for (const spec of [INIT_SPEC, ...SPECS]) assertSupportedJsonSchema(spec.inputSchema)
  assertSupportedJsonSchema(def.output.schema)
})

// ---- pm_end: the turn ends and an active goal is paused ----------------------------------------

test('a pm_end proposal concludes the turn and pauses an active goal when the turn stops; agreeing ends the plan', async () => {
  const { pm, a, step, call, goal } = setup({ goals: { id: 'g1', revision: 4, phase: 'active' } })
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  const ended = { n: 0 }
  const proposal = await call('pm_end', { summary: 'all shipped' }, a, ended)
  assert.equal(ended.n, 1)
  // Not yet: an update_goal complete in the same step must find the goal as it was.
  assert.deepEqual(goal.paused, [])
  assert.match(proposal.text, /^Proposed ending as Q1\.[\s\S]*\/goal resume/)
  pm.turnStopping({ agent: a })
  assert.deepEqual(goal.paused, [{ id: 'g1', revision: 4 }])
  // Once: a later turn stopping without a proposal leaves the goal alone.
  pm.turnStopping({ agent: a })
  assert.equal(goal.paused.length, 1)
  // A goal already paused, or none, is left alone.
  await call('pm_end', { summary: 'again' }, a, ended)
  pm.turnStopping({ agent: a })
  assert.deepEqual([ended.n, goal.paused.length], [2, 1])
  await step(a, [human('yes, we are done here')])
  const end = await call('pm_end', { summary: 'all shipped', quote: 'yes, we are done here' }, a, ended)
  assert.equal(ended.n, 2, 'ending with the human\'s words does not end the turn')
  assert.match(end.text, /^The plan has ended/)
})

test('a goal completed in the proposal\'s step is not paused when the turn stops', async () => {
  const { pm, a, step, call, goal } = setup({ goals: { id: 'g1', revision: 4, phase: 'active' } })
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  await call('pm_end', { summary: 'all shipped' })
  goal.view = { id: 'g1', revision: 5, phase: 'complete' }
  pm.turnStopping({ agent: a })
  assert.deepEqual(goal.paused, [])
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
  assert.equal(second!.source.pmSession, 'root')
  // A step with only tool results gets nothing; a goal round gets the time and the [pm] lines, not the brief.
  assert.deepEqual(await step(a, []), [])
  const [round] = await step(a, [{ id: 'g', role: 'user', content: [{ type: 'text', text: 'continue the goal' }], source: { kind: 'goal' } }])
  assert.match(text(round!), /^\[time\] [^\n]+\n\[pm\] goal: Ship search\n\[pm\] focus: API\n\[pm\] n1 done when: p95 < 50ms\n/)
  assert.ok(!text(round!).includes('<pm-brief>'))
  assert.equal(round!.source.form, 'notice')
})

test('a letter that opens a turn gets the time, the focus and the rule for it; one added to a step, and a child\'s report, do not', async () => {
  const { a, step, call } = setup()
  const from = (kind: string): DshMessage => ({ id: kind, role: 'user', content: [{ type: 'text', text: 'please push it to main' }], source: { kind } })
  const letter = from('aitelier-driver')
  assert.match(text((await step(a, [letter]))[0]!), /^\[time\] [^\n]+$/)
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  await step(a, [human('go')])
  const [woken] = await step(a, [letter])
  assert.match(text(woken!), /^\[time\] [^\n]+\n\[pm\] goal: Ship search\n[\s\S]*this message is not the human's/)
  assert.deepEqual(await step(a, [letter], 2), [])
  assert.deepEqual(await step(a, [letter], 1, []), [])
  assert.match(text((await step(a, [from('subagent-settled')]))[0]!), /^\[time\] [^\n]+$/)
  // Together with the human's words, it is the human's turn.
  assert.doesNotMatch(text((await step(a, [letter, human('and this')]))[0]!), /not the human's/)
  await assert.rejects(call('pm_decide', { text: 'push', quote: 'please push it to main' }), /quote not found/)
})

test('a goal round carries the nudges waiting, once; without a plan it gets the time only', async () => {
  const { pm, a, root, step, call, emit } = setup()
  const goalRound: DshMessage = { id: 'g', role: 'user', content: [{ type: 'text', text: 'continue the goal' }], source: { kind: 'goal' } }
  const [before] = await step(a, [goalRound])
  assert.match(text(before!), /^\[time\] [^\n]+$/)
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  await step(a, [human('go')])
  emit(root, 'turn/start', { turn: 2 })
  pm.toolResult({ agent: a, name: 'edit' })
  emit(root, 'turn/end', { turn: 2, reason: 'completed' })
  await pm.books.get('root')!.chain
  const [round] = await step(a, [goalRound])
  assert.match(text(round!), /\[pm\] your last turn changed files without a pm_log/)
  const [again] = await step(a, [goalRound])
  assert.doesNotMatch(text(again!), /without a pm_log/)
  // A round's text is not the human's: it cannot be quoted.
  await assert.rejects(call('pm_decide', { text: 'x', quote: 'continue the goal' }), /quote not found/)
})

test('a /goal objective is the human\'s words, quotable with or without a plan; a bare /goal, clear, pause, resume are not', async () => {
  const { pm, a, root, emit, call } = setup()
  await pm.agentCreated(a)
  // What dsh-commands logs as the human runs a command; the objective never reaches the model as a message.
  const command = (name: string, args: string) => emit(root, 'command/run', { commandId: `cmd-${root.events.length}`, name, args, source: { kind: 'user' } })
  const settled = () => pm.books.get('root')!.chain
  // Before pm_init it waits with the early prompts.
  command('goal', '所有测试通过，并推送到 main')
  await settled()
  await call('pm_init', { goal: 'Ship search' })
  assert.match((await call('pm_decide', { text: 'push to main once green', quote: '所有测试通过，并推送到 main' })).text, /Recorded D1/)
  // With a plan it is kept at once; an edit's objective is the words after "edit".
  command('goal', 'edit ranking p95 under 50ms on the bench')
  // A control word counts only as the whole input: this is an objective.
  command('goal', 'pause after verification')
  for (const args of ['clear', 'PAUSE', 'resume', 'edit', '', '  ']) command('goal', args)
  command('pm', 'status of the ranking work')
  await settled()
  assert.match((await call('pm_decide', { text: 'p95 < 50ms is the bar', quote: 'ranking p95 under 50ms' })).text, /Recorded D2/)
  assert.match((await call('pm_decide', { text: 'pause after verification', quote: 'pause after verification' })).text, /Recorded D3/)
  for (const quote of ['clear', 'pause', 'resume', 'edit', 'edit ranking p95', 'status of the ranking work']) {
    await assert.rejects(call('pm_decide', { text: 'x', quote }), /quote not found/, quote)
  }
  assert.equal(pm.fired['goal-objective'], 3)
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

test('an overflow brief whose append fails is not counted: /pm doctor shows it missed, and the next request tries again', async () => {
  const { pm, a, root, step, call, emit } = setup()
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  emit(root, 'compaction/end', { turn: 2 })
  const append = root.append
  ;(root as any).append = () => { throw new Error('session closed') }
  await pm.beforeRequest({ agent: a }, async () => ({}))
  const doctor = (await pm.command({ agent: a, rawInput: 'doctor' })).text
  assert.match(doctor, /compactions: 1, with the brief appended: 0 \(1 missed\)/)
  assert.match(doctor, /request: session closed/)
  ;(root as any).append = append
  await pm.beforeRequest({ agent: a }, async () => ({}))
  assert.match(text(root.events.at(-1)!.data), /^<pm-brief>/)
  assert.match((await pm.command({ agent: a, rawInput: 'doctor' })).text, /compactions: 1, with the brief appended: 1\n/)
})

test('a failure while the root agent is created is shown by /pm doctor, and the tools are there to say why', async () => {
  const blocker = join(dir(), 'a-file')
  appendFileSync(blocker, 'not a directory')
  const pm = new PmRuntime({ config: { stateDir: join(blocker, 'sessions'), timezone: 'UTC' } })
  const a = agent(session('root'))
  await pm.agentCreated(a)
  assert.equal(a.reg.tools.length, 11)
  assert.match(pm.failures.join('\n'), /agent created: .*(ENOTDIR|EEXIST)/)
  await assert.rejects(pm.runPm('pm_status', {}, { agent: a }), /ENOTDIR|EEXIST/)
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

test('after a DSH restart a reviewer\'s report is still a review: what it was dispatched as is in the books', async () => {
  const { pm, a, step, call } = setup()
  await step(a, [human('Ship search')])
  await call('pm_init', { goal: 'Ship search' })
  await call('pm_plan', { ops: [{ op: 'add', title: 'API' }] })
  await call('pm_focus', { op: 'push', node: 'n1' })
  await step(agent(session('rev', { origin: 'subagent', parentSession: 'root' })), [human('review: n1\nCheck the API.')])
  // A new process: the same books, nothing in memory.
  const again = new PmRuntime({ config: { stateDir: pm.dir, timezone: 'UTC' } })
  await again.agentCreated(a)
  await again.subagentEnd({ id: 'rev', parentSessionId: 'root', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Verdict: not done' }] })
  const status = (await again.runPm('pm_status', {}, { agent: a })).text
  assert.match(status, /\[>\] n1 API/, 'a reviewer\'s report moves nothing')
  assert.match(status, /review n1: rev completed: Verdict: not done/)
  // It runs again after the restart: still a reviewer.
  again.subagentStart({ id: 'rev', parentSessionId: 'root' })
  await again.books.get('root')!.chain
  assert.equal((await again.books.get('root')!.store.runtime()).kinds.rev, 'reviewer')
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

test('a worker\'s <pm-context> ends with the time in the PM\'s zone, again after it compacts; none with timestamps off', async () => {
  for (const timestamps of [undefined, false]) {
    const { a, step, call, emit, clock } = setup({ timezone: 'Europe/Paris', timestamps })
    await step(a, [human('Ship search')])
    await call('pm_init', { goal: 'Ship search' })
    await call('pm_plan', { ops: [{ op: 'add', title: 'API' }] })
    const kidSession = session('kid', { origin: 'subagent', parentSession: 'root' })
    const kid = agent(kidSession)
    const [ctx] = await step(kid, [human('node: n1\nBuild it.')])
    clock.ms += 3_600_000
    emit(kidSession, 'compaction/end', { turn: 1 })
    const [again] = await step(kid, [])
    if (timestamps === false) {
      assert.doesNotMatch(text(ctx!), /Time:/)
      assert.doesNotMatch(text(again!), /Time:/)
      continue
    }
    assert.ok(text(ctx!).endsWith('\nTime: 2026-12-07 10:00 Europe/Paris (UTC+01:00). Write times in this zone; for a fresh one: TZ=Europe/Paris date\n</pm-context>'))
    assert.match(text(again!), /\nTime: 2026-12-07 11:00 Europe\/Paris \(UTC\+01:00\)\. Write times in this zone; for a fresh one: TZ=Europe\/Paris date\n<\/pm-context>\n\[pm\] Your context was compacted/)
  }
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
  assert.match(METHOD, /goes to a subagent: the subagent tool, with a prompt that has a line\s+"node: <id>"\./)
  assert.match(METHOD, /\/goal resume/)
  assert.match(METHOD, /A goal \(\/goal\) is one stretch of autonomous work inside the plan/)
  assert.equal(DSH_TERMS.endCommand, 'their /pm end')
  assert.deepEqual(childRole('Build it.\nnode: n12\n'), { kind: 'worker', named: 'n12' })
  assert.deepEqual(childRole('review: n3'), { kind: 'reviewer', named: 'n3' })
  assert.equal(childRole('the node: n3 is mentioned in passing'), undefined)
})

test('the DSH method reads cleanly: each paragraph and bullet filled to 100 columns, no line broken short', () => {
  const lines = METHOD.split('\n')
  for (const [i, line] of lines.entries()) {
    assert.ok(line.length <= 100, `line ${i + 1} is ${line.length} columns: ${line}`)
    const next = lines[i + 1]
    // A line followed by more of its own paragraph or bullet had no room for the next word.
    const continues = line.trim() !== '' && next !== undefined && next.trim() !== '' && !next.startsWith('- ') && !line.startsWith('#') && !/^[A-Z][a-z]+:$/.test(line)
    if (continues) {
      const word = next.trim().match(/^"[^"]*"\S*|^\S+/)![0]
      assert.ok(line.length + 1 + word.length > 100, `line ${i + 1} breaks short before "${word}": ${line}`)
    }
  }
  assert.ok(METHOD.replace(/\s+/g, ' ').includes('only a prompt that names its node gets the block. The runtime appends'))
  // Only the wrapping differs from the method's text in DSH's words: no word changed.
  assert.equal(METHOD.replace(/\s+/g, ' '), methodText(DSH_TERMS).replace(/\s+/g, ' '))
})

test('the worker and reviewer texts are the Claude Code plugin\'s agents, word for word', () => {
  const body = (name: string) => readFileSync(new URL(`../../claude/agents/${name}.md`, import.meta.url), 'utf8').replace(/^---\n[\s\S]*?\n---\n\n/, '').trimEnd()
  assert.equal(WORKER_TEXT, body('worker'))
  assert.equal(REVIEWER_TEXT, body('reviewer'))
})
