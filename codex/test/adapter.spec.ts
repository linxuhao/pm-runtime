// The Codex adapter's pieces without Codex: the journal and its lock, the fork cut from a
// rollout, the hook handlers and the MCP server, against hook inputs shaped as Codex 0.166 sends
// them. Run by node with the repository's resolver: `npm test` at the root.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { handle, type HookEnv, type HookInput } from '../adapter/hooks'
import { breakStale, fileOf, historyOf, Journal, withLock } from '../adapter/journal'
import { callTool, serve, toolList, VERSION } from '../adapter/mcp'
import { codexHomeOfPlugin, codexHomeOfRollout, dataDirOf, forkSourceOf, withSession } from '../adapter/session'
import { childRole, CODEX_TERMS, METHOD, PROPOSAL_DENIAL, PROPOSAL_NO_TURN, PROPOSAL_TURN_END, REFUSAL, REVIEWER_TEXT, WORKER_TEXT } from '../adapter/terms'
import { methodText, TIME_RULE } from '../src/method'

const T0 = Date.UTC(2026, 11, 7, 9, 0)
const BASE = mkdtempSync(join(tmpdir(), 'pm-codex-unit-'))
after(() => rmSync(BASE, { recursive: true, force: true }))
const fresh = () => mkdtempSync(join(BASE, 'd-'))

// ---- a Codex session played by hand ---------------------------------------------------

const SID = '01a250b3-3e48-75b1-af86-df3f7405ed12'

const harness = () => {
  const dir = fresh()
  let now = T0
  const env: HookEnv = { dir, clock: () => now, timeZone: 'UTC', nudgeCalls: 3 }
  const hook = (input: Partial<HookInput> & { hook_event_name: string }) => handle({ session_id: SID, ...input }, env)
  const ctx = (out: any): string => out?.hookSpecificOutput?.additionalContext ?? ''
  const tool = (name: string, args: Record<string, unknown> = {}, turn = 't1', thread = SID) =>
    callTool({ name, arguments: args, _meta: { sessionId: SID, threadId: thread, 'x-codex-turn-metadata': { turn_id: turn } } }, { dir, codexHome: undefined, clock: () => now })
  const text = async (p: Promise<{ content: { text: string }[]; isError?: boolean }>) => {
    const r = await p
    return { text: r.content.map(c => c.text).join('\n'), isError: Boolean(r.isError) }
  }
  const books = () => withSession(dir, SID, async s => ({ project: await s.store.load().catch(() => undefined), rt: await s.store.runtime(), state: s.state, log: await s.store.readLog(50) }))
  return { dir, env, hook, ctx, tool, text, books, tick: (ms: number) => (now += ms) }
}

/** A session with a plan: n1 API (the focus), n2 docs. */
const planned = async () => {
  const h = harness()
  await h.hook({ hook_event_name: 'SessionStart', source: 'startup' })
  await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't1', prompt: 'ship search this week, with an API first' })
  await h.tool('pm_init', { goal: 'Ship search' })
  await h.tool('pm_plan', { ops: [{ op: 'add', title: 'API', done_when: 'tests pass' }, { op: 'add', title: 'docs' }] })
  await h.tool('pm_focus', { op: 'push', node: 'n1' })
  await h.hook({ hook_event_name: 'Stop', turn_id: 't1' })
  return h
}

// ---- terms -------------------------------------------------------------------------------

test('the method is in Codex words, rewrapped, and the worker texts are the Claude plugin\'s agents', () => {
  assert.ok(METHOD.startsWith('# Working as the project\'s PM (pm-runtime)'))
  assert.match(METHOD, /spawn_agent, with a message that has a line\s+"node: <id>"/)
  assert.match(METHOD, /Codex refuses every other tool call/)
  assert.match(METHOD, /in plain words, or with the pm skill/)
  assert.ok(METHOD.split('\n').every(l => l.length <= 100 || /"[^"]*"/.test(l)), 'reflowed to 100 columns')
  assert.equal(METHOD.replace(/\s+/g, ' '), methodText(CODEX_TERMS).replace(/\s+/g, ' '))
  const body = (name: string) => readFileSync(new URL(`../../claude/agents/${name}.md`, import.meta.url), 'utf8').replace(/^---\n[\s\S]*?\n---\n\n/, '').trimEnd()
  assert.equal(WORKER_TEXT, body('worker'))
  assert.equal(REVIEWER_TEXT, body('reviewer'))
})

test('childRole reads node: and review: lines only', () => {
  assert.deepEqual(childRole('node: n3\nbuild it'), { kind: 'worker', named: 'n3' })
  assert.deepEqual(childRole('check this\nreview: n2'), { kind: 'reviewer', named: 'n2' })
  assert.equal(childRole('explore the node: n3 code'), undefined)
})

// ---- where Codex keeps things ----------------------------------------------------------------

test('the data directory and $CODEX_HOME follow from where Codex installed the plugin', () => {
  assert.equal(dataDirOf('/h/.codex/plugins/cache/pm-runtime/pm-runtime/0.1.0'), '/h/.codex/plugins/data/pm-runtime-pm-runtime')
  assert.equal(dataDirOf('/h/.codex/plugins/cache/mkt/pm-runtime/0.1.0/'), '/h/.codex/plugins/data/pm-runtime-mkt')
  assert.equal(dataDirOf('/home/me/pm-runtime/codex'), undefined)
  assert.equal(codexHomeOfPlugin('/h/.codex/plugins/cache/mkt/pm-runtime/0.1.0'), '/h/.codex')
  assert.equal(codexHomeOfRollout('/h/.codex/sessions/2026/12/07/rollout-2026-12-07T12-41-38-abc.jsonl'), '/h/.codex')
})

// ---- the journal --------------------------------------------------------------------------

test('the journal appends changes, reopens, and drops a last line a crash cut', async () => {
  const dir = fresh()
  let now = T0
  const j = await Journal.open(dir, 's1', () => now)
  await j.set('project', { goal: 'a' })
  now += 5
  const one = { text: 'one '.repeat(20) }
  await j.set('log', [one])
  await j.set('log', [one, { text: 'two' }])
  const lines = readFileSync(j.path, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(l => l.at), [T0, T0 + 5, T0 + 5])
  assert.deepEqual(lines[2], { rev: 3, at: T0 + 5, key: 'log', drop: 0, push: [{ text: 'two' }] }, 'a list writes only its new tail')
  appendFileSync(j.path, '{"rev":4,"at":')
  const again = await Journal.open(dir, 's1', () => now)
  assert.deepEqual(await again.get('log'), [one, { text: 'two' }])
  assert.match(again.damaged[0]!, /cut by a crash/)
  assert.ok(readFileSync(j.path, 'utf8').endsWith('}\n'))
})

test('a fork starts with its source\'s books as they stood before the cut, also from a kept older journal', async () => {
  const dir = fresh()
  let now = T0
  const j = await Journal.open(dir, 'src', () => now, undefined, { compactBytes: 400 })
  await j.set('project', { goal: 'g', step: 1 })
  now = T0 + 1000
  await j.set('project', { goal: 'g', step: 2 })
  const f1 = await Journal.open(dir, 'fork1', () => now, { from: 'src', cut: T0 + 500 })
  assert.deepEqual(await f1.get('project'), { goal: 'g', step: 1 })
  assert.equal(f1.forkedFrom, 'src')
  // Past the size, the source is rewritten as a snapshot; the old file serves an early cut.
  now = T0 + 2000
  await j.set('archive', ['x'.repeat(500)])
  assert.equal(readFileSync(j.path, 'utf8').trim().split('\n').length, 1)
  assert.equal(readdirSync(historyOf(dir)).length, 1)
  const f2 = await Journal.open(dir, 'fork2', () => now, { from: 'src', cut: T0 + 1500 })
  assert.deepEqual(await f2.get('project'), { goal: 'g', step: 2 })
  assert.equal(await f2.get('archive'), undefined)
  // A fork's own file wins once it exists.
  const f2b = await Journal.open(dir, 'fork2', () => now, { from: 'src', cut: T0 + 99_999 })
  assert.equal(await f2b.get('archive'), undefined)
})

test('the cut is the time of the last rollout line the fork inherited', async () => {
  const home = fresh()
  const day = join(home, 'sessions', '2026', '12', '07')
  mkdirSync(day, { recursive: true })
  const line = (ordinal: number, ms: number) => JSON.stringify({ ordinal, timestamp: new Date(ms).toISOString(), type: 'event_msg', payload: {} })
  writeFileSync(join(day, 'rollout-2026-12-07T09-00-00-parent-id.jsonl'), [0, 1, 2, 3].map(i => line(i, T0 + i * 1000)).join('\n') + '\n')
  assert.deepEqual(await forkSourceOf(home, 'parent-id', 3), { from: 'parent-id', cut: T0 + 2001 })
  assert.equal(await forkSourceOf(home, 'missing', 3), undefined)
})

test('the lock runs one read-modify-write at a time across opens', async () => {
  const dir = fresh()
  await Promise.all(Array.from({ length: 12 }, () => withSession(dir, 's', async s => {
    const n = ((await s.store.backend.get('log')) as unknown[] | undefined)?.length ?? 0
    await new Promise(r => setTimeout(r, 2))
    await s.store.backend.set('log', Array.from({ length: n + 1 }, (_, i) => ({ i })))
  })))
  const j = await Journal.open(dir, 's', Date.now)
  assert.equal(((await j.get('log')) as unknown[]).length, 12)
  // A lock a crashed process left is broken once stale.
  const lock = join(dir, 'stale.lock')
  mkdirSync(lock)
  const { utimesSync } = await import('node:fs')
  utimesSync(lock, new Date(T0), new Date(T0))
  assert.equal(await withLock(lock, async () => 'ran'), 'ran')
})

// ---- the hooks ------------------------------------------------------------------------------

test('without a plan: the time rule at start, [time] on each prompt, and the prompts kept for pm_init', async () => {
  const h = harness()
  const start = h.ctx(await h.hook({ hook_event_name: 'SessionStart', source: 'startup' }))
  assert.equal(start, TIME_RULE)
  const p = h.ctx(await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't1', prompt: '我们用 v2 索引吧，先做 API' }))
  assert.equal(p, '[time] 2026-12-07 09:00 UTC (UTC+00:00)')
  // A subagent's first message is not the human's.
  assert.equal(await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 'c1', prompt: 'node: n1 x', agent_id: 'a1' }), undefined)
  const init = await h.text(h.tool('pm_init', { goal: 'Ship search' }))
  assert.match(init.text, /^Started the plan/)
  assert.ok(init.text.endsWith(METHOD))
  const d = await h.text(h.tool('pm_decide', { text: 'use the v2 index', quote: '我们用 v2 索引吧' }))
  assert.equal(d.isError, false, d.text)
  assert.equal((await h.books()).state.early.length, 0)
})

test('a prompt with a plan carries [time] and the [pm] lines; the brief after a resume or a compaction', async () => {
  const h = await planned()
  const p = h.ctx(await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't2', prompt: 'build the API now' }))
  assert.match(p, /^\[time\] 2026-12-07 09:00 UTC/)
  assert.match(p, /\[pm\] goal: Ship search\n\[pm\] focus: API\n\[pm\] n1 done when: tests pass/)
  assert.doesNotMatch(p, /<pm-brief>/)
  const resumed = h.ctx(await h.hook({ hook_event_name: 'SessionStart', source: 'resume' }))
  assert.match(resumed, /^<pm-brief>\nGoal: Ship search/)
  assert.doesNotMatch(resumed, /# The time/, 'a resumed thread holds the rules already')
  const compacted = h.ctx(await h.hook({ hook_event_name: 'SessionStart', source: 'compact' }))
  assert.ok(compacted.startsWith(`${TIME_RULE}\n\n${METHOD}\n\n<pm-brief>`))
  assert.match(compacted, /The conversation was compacted/)
  const rt = (await h.books()).rt
  assert.equal(rt.compactions, 1)
  assert.equal(rt.compaction_briefs, 1)
})

test('a spawn with a node: line gets the worker text and <pm-context>; its report moves the node to review', async () => {
  const h = await planned()
  await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't2', prompt: 'build the API now' })
  // The model's own exploration agent is not ours.
  assert.equal(await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'spawn_agent', tool_use_id: 'c0', tool_input: { message: 'look around' } }), undefined)
  const pre: any = await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'spawn_agent', tool_use_id: 'c1', tool_input: { message: 'node: n1\nbuild the API', fork_context: true, agent_type: 'worker' } })
  assert.equal(pre.hookSpecificOutput.permissionDecision, 'allow')
  const input = pre.hookSpecificOutput.updatedInput
  assert.equal(input.fork_context, false, 'a worker starts in a fresh context, not with the PM\'s thread')
  assert.equal(input.agent_type, 'worker')
  assert.ok(input.message.startsWith(`node: n1\nbuild the API\n\n${WORKER_TEXT}\n\n<pm-context>\nProject goal: Ship search\nNode n1: API`))
  // A spawn sent as items gets the block as one more text item.
  const items: any = await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'spawn_agent', tool_use_id: 'c2', tool_input: { items: [{ type: 'text', text: 'review: n1\ncheck it' }] } })
  assert.equal(items.hookSpecificOutput.updatedInput.items.length, 2)
  assert.equal(items.hookSpecificOutput.updatedInput.fork_context, false)
  assert.ok(items.hookSpecificOutput.updatedInput.items[1].text.startsWith(REVIEWER_TEXT))
  await h.hook({ hook_event_name: 'PostToolUse', turn_id: 't2', tool_name: 'spawn_agent', tool_use_id: 'c1', tool_response: '{"agent_id":"a1","nickname":"Erdos"}' })
  let b = await h.books()
  assert.equal(b.rt.dispatches.a1, 'n1')
  assert.equal(b.rt.kinds.a1, 'worker')
  assert.ok(b.state.turn.dispatched)
  await h.hook({ hook_event_name: 'SubagentStop', turn_id: 'c1t', agent_id: 'a1', agent_type: 'default', last_assistant_message: 'API built, tests pass' })
  b = await h.books()
  assert.equal(b.project!.plan.nodes.find(n => n.id === 'n1')!.state, 'review')
  assert.ok(b.log.some(l => l.kind === 'report' && l.text.includes('API built')))
  // The reviewer answered before its spawn was bound: its report counts when the spawn is.
  await h.hook({ hook_event_name: 'SubagentStop', agent_id: 'a2', last_assistant_message: 'done' })
  await h.hook({ hook_event_name: 'PostToolUse', turn_id: 't2', tool_name: 'spawn_agent', tool_use_id: 'c2', tool_response: { agent_id: 'a2' } })
  b = await h.books()
  assert.ok(b.log.some(l => l.kind === 'review' && l.text.startsWith('a2 completed: done')))
  assert.deepEqual(b.state.reports, {})
})

test('a worker\'s <pm-context> ends with the time in the PM\'s zone', async () => {
  const h = await planned()
  h.env.timeZone = 'Europe/Paris'
  const pre: any = await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'spawn_agent', tool_use_id: 'c1', tool_input: { message: 'node: n1\nbuild the API' } })
  assert.ok(pre.hookSpecificOutput.updatedInput.message.endsWith('\nTime: 2026-12-07 10:00 Europe/Paris (UTC+01:00). Write times in this zone; for a fresh one: TZ=Europe/Paris date\n</pm-context>'))
})

test('reports that never bind are kept a few, for minutes; a worker that stops again after its report is logged again', async () => {
  const h = await planned()
  await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't2', prompt: 'build the API now' })
  await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'spawn_agent', tool_use_id: 'c1', tool_input: { message: 'node: n1\nbuild the API' } })
  // A spawn waits to be bound: stops of agents that are not its child are kept, a few and not for long.
  await h.hook({ hook_event_name: 'SubagentStop', agent_id: 'old', last_assistant_message: 'stale' })
  h.tick(11 * 60_000)
  for (let i = 0; i < 12; i += 1) await h.hook({ hook_event_name: 'SubagentStop', agent_id: `x${i}`, last_assistant_message: 'not ours' })
  let b = await h.books()
  assert.deepEqual(Object.keys(b.state.reports), ['x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'x8', 'x9', 'x10', 'x11'])
  await h.hook({ hook_event_name: 'PostToolUse', turn_id: 't2', tool_name: 'spawn_agent', tool_use_id: 'c1', tool_response: { agent_id: 'a1' } })
  await h.hook({ hook_event_name: 'SubagentStop', agent_id: 'a1', last_assistant_message: 'API built' })
  // The PM sent it more work, and it stopped again: it still serves n1, and its second report is in the log.
  await h.hook({ hook_event_name: 'SubagentStop', agent_id: 'a1', last_assistant_message: 'and the docs fixed' })
  b = await h.books()
  assert.ok(b.log.some(l => l.kind === 'resume' && l.node === 'n1' && l.text.startsWith('a1 ')))
  assert.ok(b.log.some(l => l.kind === 'report' && l.node === 'n1' && l.text.includes('and the docs fixed')))
  assert.equal(b.rt.dispatches.a1, undefined)
  assert.equal(b.rt.served.a1, 'n1')
})

test('D10: after a pm_end proposal every further tool call in that turn is refused, completing a goal excepted', async () => {
  const h = await planned()
  await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't2', prompt: 'wrap up' })
  const proposal = await h.text(h.tool('pm_end', { summary: 'search shipped' }, 't2'))
  // One account of the turn: Codex's, in place of the core's "Your turn ends with this call".
  assert.equal(proposal.text, `Proposed ending as Q1. ${PROPOSAL_TURN_END} If they agree, pm_end with their words as quote; if not, pm_answer withdraw and go on.`)
  assert.doesNotMatch(proposal.text, /Your turn ends/)
  const denied: any = await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'exec_command', tool_use_id: 'x', tool_input: { cmd: 'ls' } })
  assert.deepEqual(denied, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PROPOSAL_DENIAL } })
  assert.ok(await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'mcp__pm__pm_status', tool_use_id: 'y', tool_input: {} }))
  assert.equal(await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'update_goal', tool_use_id: 'z', tool_input: { status: 'complete' } }), undefined)
  assert.ok(await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'update_goal', tool_use_id: 'z2', tool_input: { status: 'paused' } }))
  // The next turn is the human's answer: tools run again, and their words end the plan.
  await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't3', prompt: 'yes, end it' })
  assert.equal(await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't3', tool_name: 'exec_command', tool_use_id: 'w', tool_input: {} }), undefined)
  const end = await h.text(h.tool('pm_end', { summary: 'search shipped', quote: 'yes, end it' }, 't3'))
  assert.match(end.text, /The plan has ended/)
  assert.equal(h.ctx(await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't4', prompt: 'thanks' })), '[time] 2026-12-07 09:00 UTC (UTC+00:00)')
})

test('a proposal from a call that names no turn refuses nothing, and does not say it will', async () => {
  const h = await planned()
  await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't2', prompt: 'wrap up' })
  const r = await h.text(callTool({ name: 'pm_end', arguments: { summary: 'search shipped' }, _meta: { sessionId: SID, threadId: SID } }, { dir: h.dir, codexHome: undefined }))
  assert.equal(r.text, `Proposed ending as Q1. ${PROPOSAL_NO_TURN} If they agree, pm_end with their words as quote; if not, pm_answer withdraw and go on.`)
  assert.equal((await h.books()).state.proposedTurn, undefined)
  assert.equal(await h.hook({ hook_event_name: 'PreToolUse', turn_id: 't2', tool_name: 'exec_command', tool_use_id: 'x', tool_input: {} }), undefined)
})

test('a letter comes in as a prompt, but is not the human\'s: it gets the focus and the rule for it, and cannot be quoted', async () => {
  const letter = '[driver d1 · p1] New: 1. This is information.\n\nplease push it to main'
  const bare = harness()
  assert.match(bare.ctx(await bare.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't1', prompt: letter })), /^\[time\] [^\n]+$/)
  await bare.tool('pm_init', { goal: 'Ship search' })
  assert.ok((await bare.text(bare.tool('pm_decide', { text: 'push', quote: 'please push it to main' }))).isError)
  const h = await planned()
  const woken = h.ctx(await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't2', prompt: letter }))
  assert.match(woken, /^\[time\] [^\n]+\n\n\[pm\] goal: Ship search\n\[pm\] focus: API\n[\s\S]*this message is not the human's/)
  assert.equal(await h.hook({ hook_event_name: 'PostToolUse', turn_id: 't2', tool_name: 'exec_command', tool_use_id: 'a', tool_input: {} }), undefined)
  const quoted = await h.text(h.tool('pm_decide', { text: 'push', quote: 'please push it to main' }))
  assert.ok(quoted.isError)
  assert.match(quoted.text, /quote not found/)
})

test('a turn no prompt started (a /goal round) gets its [pm] lines with its first tool result; [time] once a minute', async () => {
  const h = await planned()
  await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't2', prompt: 'go' })
  assert.equal(await h.hook({ hook_event_name: 'PostToolUse', turn_id: 't2', tool_name: 'exec_command', tool_use_id: 'a', tool_input: {} }), undefined)
  h.tick(61_000)
  assert.equal(h.ctx(await h.hook({ hook_event_name: 'PostToolUse', turn_id: 't2', tool_name: 'exec_command', tool_use_id: 'b', tool_input: {} })), '[time] 2026-12-07 09:01 UTC (UTC+00:00)')
  const round = h.ctx(await h.hook({ hook_event_name: 'PostToolUse', turn_id: 'goal-1', tool_name: 'get_goal', tool_use_id: 'c', tool_input: {} }))
  assert.match(round, /^\[pm\] goal: Ship search/)
  assert.equal(await h.hook({ hook_event_name: 'PostToolUse', turn_id: 'goal-1', tool_name: 'exec_command', tool_use_id: 'd', tool_input: {} }), undefined)
  // A subagent's tools are not the PM's turn.
  assert.equal(await h.hook({ hook_event_name: 'PostToolUse', turn_id: 'c', agent_id: 'a1', tool_name: 'apply_patch', tool_use_id: 'e', tool_input: {} }), undefined)
})

test('the end of a turn counts it and leaves nudges for the next prompt', async () => {
  const h = await planned()
  await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't2', prompt: 'fix it here' })
  for (const [i, name] of ['apply_patch', 'exec_command', 'exec_command'].entries()) {
    await h.hook({ hook_event_name: 'PostToolUse', turn_id: 't2', tool_name: name, tool_use_id: `u${i}`, tool_input: {} })
  }
  await h.hook({ hook_event_name: 'Stop', turn_id: 't2' })
  const next = h.ctx(await h.hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't3', prompt: 'and now?' }))
  assert.match(next, /changed files without a pm_log/)
  assert.match(next, /made 3 edits and commands in the main session on API: work of that size goes to a worker \(spawn_agent/)
  assert.equal((await h.books()).rt.turns, 2)
})

// ---- the MCP server -----------------------------------------------------------------------

test('the MCP server lists 11 tools that need no approval, and refuses a subagent', async () => {
  const tools = toolList()
  assert.equal(tools.length, 11)
  assert.ok(tools.every(t => t.annotations.destructiveHint === false && t.annotations.openWorldHint === false))
  const h = await planned()
  const child = await h.text(h.tool('pm_status', {}, 't2', 'child-thread'))
  assert.deepEqual(child, { text: REFUSAL, isError: true })
  const status = await h.text(h.tool('pm_status'))
  assert.match(status.text, /^<pm-brief>/)
  assert.doesNotMatch(status.text, /No pm-runtime hook has run/)
  // Without hooks (not trusted yet), pm_status says so.
  const bare = harness()
  await bare.tool('pm_init', { goal: 'x' })
  assert.match((await bare.text(bare.tool('pm_status'))).text, /No pm-runtime hook has run in this session/)
  const none = await callTool({ name: 'pm_status', arguments: {} }, { dir: h.dir, codexHome: undefined })
  assert.ok(none.isError)
})

test('the MCP server speaks newline-delimited JSON-RPC', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  serve({ dir: fresh(), codexHome: undefined }, input, output)
  const replies: any[] = []
  output.on('data', d => replies.push(...String(d).split('\n').filter(Boolean).map(l => JSON.parse(l))))
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pm_init', arguments: { goal: 'g' }, _meta: { sessionId: 's', threadId: 's' } } })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'nope' })}\n`)
  for (let i = 0; i < 100 && replies.length < 4; i += 1) await new Promise(r => setTimeout(r, 10))
  const byId = Object.fromEntries(replies.map(r => [r.id, r]))
  assert.equal(byId[1].result.serverInfo.name, 'pm-runtime')
  assert.equal(byId[2].result.tools.length, 11)
  assert.match(byId[3].result.content[0].text, /^Started the plan/)
  assert.equal(byId[4].error.code, -32601)
})

test('a fork\'s first hook gives it the books of where it was cut', async () => {
  const h = await planned()
  const home = fresh()
  const day = join(home, 'sessions', '2026', '12', '07')
  mkdirSync(day, { recursive: true })
  // The parent's rollout: its lines were written after its books (the cut takes them all).
  writeFileSync(join(day, `rollout-x-${SID}.jsonl`), `${JSON.stringify({ ordinal: 0, timestamp: new Date(T0 + 10).toISOString(), payload: { id: SID } })}\n`)
  const forkRollout = join(day, 'rollout-y-fork-1.jsonl')
  writeFileSync(forkRollout, `${JSON.stringify({ ordinal: 1, timestamp: new Date(T0 + 20).toISOString(), payload: { id: 'fork-1', forked_from_id: SID, forked_from_ordinal_exclusive: 1 } })}\n`)
  const out: any = await handle({ session_id: 'fork-1', hook_event_name: 'SessionStart', source: 'fork', transcript_path: forkRollout }, h.env)
  assert.match(out.hookSpecificOutput.additionalContext, /This session is a fork/)
  const forked = await withSession(h.dir, 'fork-1', async s => s.store.load())
  assert.equal(forked.plan.goal, 'Ship search')
  assert.ok(readFileSync(fileOf(h.dir, 'fork-1'), 'utf8').includes('"snapshot"'))
})

test('a fork whose source had no books then looks for them once, not on every hook and call', async () => {
  const dir = fresh()
  let looked = 0
  const fork = async () => {
    looked += 1
    return { from: 'parent-without-books', cut: T0 }
  }
  for (let i = 0; i < 3; i += 1) await withSession(dir, 'fork-2', async s => assert.equal(await s.store.exists(), false), { fork })
  assert.equal(looked, 1)
  // A fork's source that could not be told (no rollout yet) is looked for again.
  let unknown = 0
  for (let i = 0; i < 2; i += 1) await withSession(dir, 'fork-3', async () => undefined, { fork: async () => void (unknown += 1) })
  assert.equal(unknown, 2)
  // Through the hooks: the first one takes the (empty) books of the source and says so in the hook state.
  const home = fresh()
  const day = join(home, 'sessions', '2026', '12', '07')
  mkdirSync(day, { recursive: true })
  writeFileSync(join(day, 'rollout-x-planless.jsonl'), `${JSON.stringify({ ordinal: 0, timestamp: new Date(T0).toISOString(), payload: { id: 'planless' } })}\n`)
  const forkRollout = join(day, 'rollout-y-fork-4.jsonl')
  writeFileSync(forkRollout, `${JSON.stringify({ ordinal: 1, timestamp: new Date(T0 + 20).toISOString(), payload: { id: 'fork-4', forked_from_id: 'planless', forked_from_ordinal_exclusive: 1 } })}\n`)
  const env: HookEnv = { dir, clock: () => T0 + 30, timeZone: 'UTC', nudgeCalls: 3 }
  await handle({ session_id: 'fork-4', hook_event_name: 'SessionStart', source: 'fork', transcript_path: forkRollout }, env)
  assert.equal(await withSession(dir, 'fork-4', async s => s.state.forkTaken), true)
})

test('the lock holds across processes: appends from several node processes are all kept, none torn', async () => {
  const { spawn } = await import('node:child_process')
  const dir = fresh()
  const procs = 4
  const each = 40
  const child = join(import.meta.dirname, 'lock-child.ts')
  const resolver = join(import.meta.dirname, '..', '..', 'test', 'unit', 'resolve.mjs')
  const codes = await Promise.all(Array.from({ length: procs }, (_, p) => new Promise<number | null>(done => {
    const c = spawn(process.execPath, ['--import', resolver, child, dir, 'shared', `p${p}`, String(each)], { stdio: ['ignore', 'ignore', 'inherit'] })
    c.on('exit', done)
  })))
  assert.deepEqual(codes, Array(procs).fill(0))
  const j = await Journal.open(dir, 'shared', Date.now)
  assert.deepEqual(j.damaged, [], 'no torn or unreadable line')
  const texts = ((await j.get('log')) as { text: string }[]).map(l => l.text)
  const nudges = await withSession(dir, 'shared', async s => s.state.nudges)
  for (const kept of [texts, nudges]) {
    assert.equal(kept.length, procs * each)
    for (let p = 0; p < procs; p += 1) {
      // Each process's own writes, all of them, in its order.
      assert.deepEqual(kept.filter(t => t.startsWith(`p${p}-`)), Array.from({ length: each }, (_, i) => `p${p}-${i}`))
    }
  }
  // It compacted on the way (a small limit), and nothing was lost to it.
  assert.ok(readdirSync(historyOf(dir)).length > 0)
})

test('breaking a stale lock looks again under a guard: a breaker that comes late leaves the new holder\'s lock', async () => {
  const { utimesSync } = await import('node:fs')
  const dir = fresh()
  const lock = join(dir, 'race.lock')
  // Two waiters saw the lock stale. The first broke it and holds a new one; the second breaks only now.
  mkdirSync(lock)
  await breakStale(lock)
  assert.ok(readdirSync(dir).includes('race.lock'), 'a fresh lock stays')
  // While another breaker holds the guard, nothing is broken; a guard left by a crash goes once stale.
  utimesSync(lock, new Date(T0), new Date(T0))
  mkdirSync(`${lock}.break`)
  await breakStale(lock)
  assert.deepEqual(readdirSync(dir).sort(), ['race.lock', 'race.lock.break'])
  utimesSync(`${lock}.break`, new Date(T0), new Date(T0))
  await breakStale(lock)
  await breakStale(lock)
  assert.deepEqual(readdirSync(dir), [])
})

test('the MCP server reports the version in plugin.json', () => {
  const manifest = JSON.parse(readFileSync(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, manifest.version)
})
