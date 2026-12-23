// The Antigravity adapter's pieces without agy: journal, transcript scanning, hook handlers,
// and the MCP server against camelCase protojson hook inputs shaped as Antigravity sends them.
// Run by node with the repository's resolver: `npm test` at the root.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { handle, parseSpawnedIds, type HookEnv, type HookInput } from '../adapter/hooks'
import { callTool, serve, toolList, VERSION } from '../adapter/mcp'
import { lastAssistantText, resolveDataDir, scanTranscript, unwrapUserRequest, withSession } from '../adapter/session'
import {
  AGY_TERMS, childRole, METHOD, pmToolName, PROPOSAL_DENIAL, PROPOSAL_NO_TURN, PROPOSAL_TURN_END, REFUSAL, REVIEWER_TEXT,
  spawnRole, WORKER_TEXT,
} from '../adapter/terms'
import { methodText, TIME_RULE } from '../src/method'

const T0 = Date.UTC(2026, 11, 21, 9, 0)
const BASE = mkdtempSync(join(tmpdir(), 'pm-agy-unit-'))
after(() => rmSync(BASE, { recursive: true, force: true }))
const fresh = () => mkdtempSync(join(BASE, 'd-'))

const ROOT = 'a0113fe7-d5ab-4bdf-abfb-9b9895b474df'

const harness = () => {
  const dir = fresh()
  const transcript = join(dir, 'transcript_full.jsonl')
  let now = T0
  let stepSeq = 0
  const env: HookEnv = { dir, clock: () => now, timeZone: 'UTC', nudgeCalls: 3 }
  const appendStep = (entry: Record<string, unknown>) => {
    const line = JSON.stringify({ step_index: stepSeq++, ...entry }) + '\n'
    writeFileSync(transcript, line, { flag: 'a' })
    return stepSeq
  }
  const userStep = (text: string) =>
    appendStep({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` })
  const hook = (input: Partial<HookInput> & { hookEventName: string }) =>
    handle({ conversationId: ROOT, rootConversationId: ROOT, transcriptPath: transcript, ...input }, env)
  const injected = (out: any): string =>
    (out?.injectSteps ?? []).map((s: any) => s?.systemMessage?.systemMessage ?? '').filter(Boolean).join('\n\n')
  const tool = (name: string, args: Record<string, unknown> = {}, convId = ROOT) =>
    callTool(
      {
        name,
        arguments: args,
        _meta: { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': ROOT },
      },
      { dir, clock: () => now },
    )
  const text = async (p: Promise<{ content: { text: string }[]; isError?: boolean }>) => {
    const r = await p
    return { text: r.content.map(c => c.text).join('\n'), isError: Boolean(r.isError) }
  }
  const books = () =>
    withSession(dir, ROOT, async s => ({
      project: await s.store.load().catch(() => undefined),
      rt: await s.store.runtime(),
      state: s.state,
      log: await s.store.readLog(50),
    }))
  return { dir, transcript, env, appendStep, userStep, hook, injected, tool, text, books, tick: (ms: number) => (now += ms) }
}

/** A session with a plan: n1 API (the focus), n2 docs. */
const planned = async () => {
  const h = harness()
  await h.hook({ hookEventName: 'SessionStart' })
  const n = h.userStep('ship search this week, with an API first')
  await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: n, lastUserInput: 'ship search this week, with an API first' })
  await h.tool('pm_init', { goal: 'Ship search' })
  await h.tool('pm_plan', { ops: [{ op: 'add', title: 'API', done_when: 'tests pass' }, { op: 'add', title: 'docs' }] })
  await h.tool('pm_focus', { op: 'push', node: 'n1' })
  await h.hook({ hookEventName: 'Stop', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' })
  return h
}

// ---- terms & manifest invariants ------------------------------------------------------

test('method is in Antigravity words, reflowed, and worker/reviewer texts match both Claude and Antigravity agents', () => {
  assert.ok(METHOD.startsWith('# Working as the project\'s PM (pm-runtime)'))
  assert.match(METHOD, /invoke_subagent with TypeName "pm-worker"/)
  assert.match(METHOD, /Workspace:\s+"branch"\s+or\s+"share"/)
  assert.match(METHOD, /Antigravity refuses every other tool\s+call/)
  assert.ok(METHOD.split('\n').every(l => l.length <= 100 || /"[^"]*"/.test(l)), 'reflowed to 100 columns')
  assert.equal(METHOD.replace(/\s+/g, ' '), methodText(AGY_TERMS).replace(/\s+/g, ' '))

  const body = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/^---\n[\s\S]*?\n---\n\n/, '').trimEnd()
  assert.equal(WORKER_TEXT, body('../../claude/agents/worker.md'))
  assert.equal(REVIEWER_TEXT, body('../../claude/agents/reviewer.md'))
  assert.equal(WORKER_TEXT, body('../agents/pm-worker.md'))
  assert.equal(REVIEWER_TEXT, body('../agents/pm-reviewer.md'))
})

test('pmToolName, spawnRole, childRole, parseSpawnedIds and resolveDataDir', () => {
  assert.equal(pmToolName('mcp_pm-runtime_pm_pm_init'), 'pm_init')
  assert.equal(pmToolName('mcp_pm_pm_log'), 'pm_log')
  assert.equal(pmToolName('call_mcp_tool', { ServerName: 'pm-runtime_pm', ToolName: 'pm_done' }), 'pm_done')
  assert.equal(pmToolName('call_mcp_tool', { ServerName: 'other', ToolName: 'pm_done' }), undefined)
  assert.equal(pmToolName('run_command'), undefined)

  assert.deepEqual(spawnRole('pm-worker', 'build the API'), { kind: 'worker', named: undefined, bundledAgent: true })
  assert.deepEqual(spawnRole('pm-runtime:pm-worker', 'node: n2\nbuild it'), { kind: 'worker', named: 'n2', bundledAgent: true })
  assert.deepEqual(spawnRole('pm-reviewer', 'review: n1\ncheck it'), { kind: 'reviewer', named: 'n1', bundledAgent: true })
  assert.deepEqual(spawnRole('self', 'node: n3\nbuild it'), { kind: 'worker', named: 'n3', bundledAgent: false })
  assert.deepEqual(spawnRole('research', 'review: n2\ncheck it'), { kind: 'reviewer', named: 'n2', bundledAgent: false })
  assert.equal(spawnRole('research', 'explore the node: n3 code'), undefined)
  assert.equal(childRole('explore the node: n3 code'), undefined)

  assert.deepEqual(
    parseSpawnedIds('Created the following subagent:\n{\n  "conversationId": "7fe70e11-d419-4ac2-87a7-7f501019d34e"\n}'),
    ['7fe70e11-d419-4ac2-87a7-7f501019d34e'],
  )
  assert.equal(resolveDataDir({ PM_RUNTIME_DATA_DIR: '/tmp/override', PLUGIN_DATA: '/tmp/data' }), '/tmp/override')
  assert.equal(resolveDataDir({ PLUGIN_DATA: '/tmp/data' }), '/tmp/data')
  assert.equal(resolveDataDir({ ANTIGRAVITY_GEMINI_DIR: '/tmp/gem' }), '/tmp/gem/config/plugin-data/pm-runtime')
})

test('unwrapUserRequest, scanTranscript and lastAssistantText read Antigravity transcripts cleanly', async () => {
  assert.equal(unwrapUserRequest('<USER_REQUEST>\nhello world\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>'), 'hello world')
  const dir = fresh()
  const tp = join(dir, 'transcript_full.jsonl')
  writeFileSync(tp, [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nfirst prompt\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'subagent wakeup' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'working on it' }),
    JSON.stringify({ step_index: 3, type: 'CHECKPOINT', source: 'SYSTEM', content: 'compacted summary' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'final answer' }),
  ].join('\n') + '\n')
  const first = await scanTranscript(tp, -1)
  assert.deepEqual(first, { maxStep: 4, userPrompts: ['first prompt'], compacted: true, isWoken: false })
  const again = await scanTranscript(tp, 4)
  assert.deepEqual(again, { maxStep: 4, userPrompts: [], compacted: false, isWoken: false })
  assert.equal(await lastAssistantText(tp), 'final answer')
})

// ---- lifecycle hooks ------------------------------------------------------------------

test('without a plan: SessionStart sends TIME_RULE, PreInvocation keeps early prompts for pm_init, subagents get nothing', async () => {
  const h = harness()
  const start = h.injected(await h.hook({ hookEventName: 'SessionStart' }))
  assert.equal(start, TIME_RULE)

  const n = h.userStep('我们用 v2 索引吧，先做 API')
  const p = h.injected(await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: n, lastUserInput: '我们用 v2 索引吧，先做 API' }))
  assert.equal(p, '[time] 2026-12-21 09:00 UTC (UTC+00:00)')

  // Subagent SessionStart and PreInvocation receive empty {}.
  assert.deepEqual(await h.hook({ hookEventName: 'SessionStart', conversationId: 'sub-1' }), {})
  assert.deepEqual(await h.hook({ hookEventName: 'PreInvocation', conversationId: 'sub-1', invocationNum: 0, initialNumSteps: 0 }), {})

  const init = await h.text(h.tool('pm_init', { goal: 'Ship search' }))
  assert.match(init.text, /^Started the plan/)
  assert.ok(init.text.endsWith(METHOD))
  const d = await h.text(h.tool('pm_decide', { text: 'use the v2 index', quote: '我们用 v2 索引吧' }))
  assert.equal(d.isError, false, d.text)
  assert.equal((await h.books()).state.early.length, 0)
})

test('with a plan: human prompt gets [time] + [pm] pin; wakeup gets roundLines without duplicating prompt; compaction re-injects brief', async () => {
  const h = await planned()
  const n2 = h.userStep('build the API now')
  const p = h.injected(await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: n2, lastUserInput: 'build the API now' }))
  assert.match(p, /^\[time\] 2026-12-21 09:00 UTC/)
  assert.match(p, /\[pm\] goal: Ship search\n\[pm\] focus: API\n\[pm\] n1 done when: tests pass/)
  assert.doesNotMatch(p, /<pm-brief>/)

  // Follow-up invocation within the same turn: quiet before 1 min, fresh [time] after 1 min.
  const nFollow1 = h.appendStep({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: '' })
  assert.equal(h.injected(await h.hook({ hookEventName: 'PreInvocation', invocationNum: 1, initialNumSteps: nFollow1 })), '')
  h.tick(61_000)
  const nFollow2 = h.appendStep({ type: 'GENERIC', source: 'MODEL', content: 'tool result' })
  assert.equal(h.injected(await h.hook({ hookEventName: 'PreInvocation', invocationNum: 2, initialNumSteps: nFollow2 })), '[time] 2026-12-21 09:01 UTC (UTC+00:00)')

  // Subagent wakeup (SYSTEM_MESSAGE only, no new USER_INPUT): emits roundLines and does NOT record lastUserInput again.
  const nWake = h.appendStep({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'subagent replied' })
  const promptsBefore = (await h.books()).project ? (await withSession(h.dir, ROOT, s => s.store.promptRecords())).length : 0
  const wake = h.injected(await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: nWake, lastUserInput: 'build the API now' }))
  assert.match(wake, /^\[pm\] goal: Ship search/)
  assert.doesNotMatch(wake, /not the human's/)
  // A letter, in the frame Antigravity gives a message sent to the conversation.
  const nLetter = h.appendStep({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T00:02:51Z sender=c1 priority=MESSAGE_PRIORITY_HIGH content=[driver d1 · p1] New: 1. This is information.' })
  const letter = h.injected(await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: nLetter, lastUserInput: 'build the API now' }))
  assert.match(letter, /\[pm\] focus: API\n[\s\S]*this message is not the human's/)
  const promptsAfter = (await withSession(h.dir, ROOT, s => s.store.promptRecords())).length
  assert.equal(promptsAfter, promptsBefore, 'wakeup must not duplicate human prompt')

  // Compaction step in transcript: PreInvocation re-injects TIME_RULE + METHOD + full compaction brief.
  const nComp = h.appendStep({ type: 'CHECKPOINT', source: 'SYSTEM', content: 'summary' })
  const comp = h.injected(await h.hook({ hookEventName: 'PreInvocation', invocationNum: 1, initialNumSteps: nComp }))
  assert.ok(comp.startsWith(`${TIME_RULE}\n\n${METHOD}\n\n<pm-brief>`))
  assert.match(comp, /The conversation was compacted/)
  const rt = (await h.books()).rt
  assert.equal(rt.compactions, 1)
  assert.equal(rt.compaction_briefs, 1)
})

test('invoke_subagent gets <pm-context> via overwrite; send_message + Stop moves worker node to review', async () => {
  const h = await planned()
  h.env.timeZone = 'Europe/Paris'
  const n2 = h.userStep('build the API now')
  await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: n2, lastUserInput: 'build the API now' })

  // Model's own research subagent without node:/review: is untouched.
  assert.deepEqual(
    await h.hook({ hookEventName: 'PreToolUse', toolCall: { id: 'c0', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Scout', Prompt: 'look around' } } }),
    {},
  )

  // Bundled pm-worker gets <pm-context> directly (without duplicating WORKER_TEXT).
  const preWorker: any = await h.hook({
    hookEventName: 'PreToolUse',
    toolCall: { id: 'c1', name: 'invoke_subagent', args: { TypeName: 'pm-worker', Role: 'API Worker', Prompt: 'build the API' } },
  })
  assert.equal(preWorker.decision, 'allow')
  assert.ok(preWorker.overwrite.Prompt.startsWith('build the API\n\n<pm-context>\nProject goal: Ship search\nNode n1: API'))
  assert.ok(preWorker.overwrite.Prompt.endsWith('\nTime: 2026-12-21 10:00 Europe/Paris (UTC+01:00). Write times in this zone; for a fresh one: TZ=Europe/Paris date\n</pm-context>'))
  assert.doesNotMatch(preWorker.overwrite.Prompt, /You are a worker on a project/, 'bundled pm-worker already carries its instructions')

  // Generic subagent with explicit review: n1 gets REVIEWER_TEXT + <pm-context>.
  const preRev: any = await h.hook({
    hookEventName: 'PreToolUse',
    toolCall: { id: 'c2', name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Reviewer', Prompt: 'review: n1\ncheck it' } },
  })
  assert.ok(preRev.overwrite.Prompt.includes(REVIEWER_TEXT))
  assert.ok(preRev.overwrite.Prompt.includes('Node n1: API'))

  // Bind c1 -> sub-w1 via PostToolUse result.
  await h.hook({
    hookEventName: 'PostToolUse',
    toolCall: { id: 'c1', name: 'invoke_subagent', args: { TypeName: 'pm-worker', Prompt: 'build the API' } },
    result: 'Created the following subagent:\n{\n  "conversationId": "sub-w1"\n}',
  })
  let b = await h.books()
  assert.equal(b.rt.dispatches['sub-w1'], 'n1')
  assert.equal(b.rt.kinds['sub-w1'], 'worker')
  assert.ok(b.state.turn.dispatched)

  // Subagent cannot call pm_* tools via PreToolUse.
  const denied: any = await h.hook({
    hookEventName: 'PreToolUse',
    conversationId: 'sub-w1',
    toolCall: { id: 'sc1', name: 'mcp_pm-runtime_pm_pm_done', args: { node: 'n1', evidence: 'x' } },
  })
  assert.deepEqual(denied, { decision: 'deny', reason: REFUSAL })

  // Subagent sends its report via send_message and stops -> node n1 moves to review.
  await h.hook({
    hookEventName: 'PostToolUse',
    conversationId: 'sub-w1',
    toolCall: { id: 'sc2', name: 'send_message', args: { Recipient: ROOT, Message: 'API built, tests pass' } },
    result: 'Message sent',
  })
  await h.hook({
    hookEventName: 'Stop',
    conversationId: 'sub-w1',
    fullyIdle: true,
    terminationReason: 'NO_TOOL_CALL',
  })
  b = await h.books()
  assert.equal(b.project!.plan.nodes.find(n => n.id === 'n1')!.state, 'review')
  assert.ok(b.log.some(l => l.kind === 'report' && l.text.includes('API built, tests pass')))

  // Early reviewer report before PostToolUse binds c2 -> flushed once c2 binds.
  await h.hook({
    hookEventName: 'PostToolUse',
    conversationId: 'sub-r1',
    toolCall: { id: 'sr1', name: 'send_message', args: { Recipient: ROOT, Message: 'Verdict: done' } },
    result: 'Message sent',
  })
  await h.hook({ hookEventName: 'Stop', conversationId: 'sub-r1', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' })
  await h.hook({
    hookEventName: 'PostToolUse',
    toolCall: { id: 'c2', name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'review: n1\ncheck it' } },
    result: '{"conversationId":"sub-r1"}',
  })
  b = await h.books()
  assert.ok(b.log.some(l => l.kind === 'review' && l.text.startsWith('sub-r1 completed: Verdict: done')))
  assert.deepEqual(b.state.reports, {})
})

test('D10: after a pm_end proposal every further tool call in that turn is refused until the next turn', async () => {
  const h = await planned()
  const n2 = h.userStep('wrap up')
  await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: n2, lastUserInput: 'wrap up' })
  const proposal = await h.text(h.tool('pm_end', { summary: 'search shipped' }))
  assert.equal(
    proposal.text,
    `Proposed ending as Q1. ${PROPOSAL_TURN_END} If they agree, pm_end with their words as quote; if not, pm_answer withdraw and go on.`,
  )
  assert.deepEqual(
    await h.hook({ hookEventName: 'PreToolUse', toolCall: { id: 'x', name: 'run_command', args: { CommandLine: 'ls' } } }),
    { decision: 'deny', reason: PROPOSAL_DENIAL },
  )

  // Next human turn clears proposedTurn; human's words end the plan.
  const n3 = h.userStep('yes, end it')
  await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: n3, lastUserInput: 'yes, end it' })
  assert.deepEqual(
    await h.hook({ hookEventName: 'PreToolUse', toolCall: { id: 'y', name: 'run_command', args: { CommandLine: 'ls' } } }),
    {},
  )
  const end = await h.text(h.tool('pm_end', { summary: 'search shipped', quote: 'yes, end it' }))
  assert.match(end.text, /The plan has ended/)
  const n4 = h.userStep('thanks')
  assert.equal(
    h.injected(await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: n4, lastUserInput: 'thanks' })),
    '[time] 2026-12-21 09:00 UTC (UTC+00:00)',
  )
})

test('a proposal before any PreInvocation (no turn id) does not claim tools will be refused', async () => {
  const h = harness()
  await h.tool('pm_init', { goal: 'g' })
  const r = await h.text(h.tool('pm_end', { summary: 'done' }))
  assert.equal(
    r.text,
    `Proposed ending as Q1. ${PROPOSAL_NO_TURN} If they agree, pm_end with their words as quote; if not, pm_answer withdraw and go on.`,
  )
})

test('Stop counts a turn once and leaves nudges for the next human prompt', async () => {
  const h = await planned()
  const n2 = h.userStep('fix it here')
  await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: n2, lastUserInput: 'fix it here' })
  for (const [i, name] of ['edit_file', 'run_command', 'run_command'].entries()) {
    await h.hook({ hookEventName: 'PostToolUse', toolCall: { id: `u${i}`, name, args: {} } })
  }
  // Two Stop events for the same turn (e.g. fullyIdle: false then true) only count once.
  await h.hook({ hookEventName: 'Stop', fullyIdle: false, terminationReason: 'NO_TOOL_CALL' })
  await h.hook({ hookEventName: 'Stop', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' })
  assert.equal((await h.books()).rt.turns, 2)

  const n3 = h.userStep('and now?')
  const next = h.injected(await h.hook({ hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: n3, lastUserInput: 'and now?' }))
  assert.match(next, /changed files without a pm_log/)
  assert.match(next, /made 3 edits and commands in the main session on API: work of that size goes to a pm-worker/)
})

// ---- MCP server & config invariants ---------------------------------------------------

test('MCP server lists 11 tools, refuses subagents, speaks JSON-RPC, and matches plugin.json & mcp_config.json', async () => {
  const tools = toolList()
  assert.equal(tools.length, 11)
  assert.ok(tools.every(t => t.annotations.destructiveHint === false && t.annotations.openWorldHint === false))

  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, manifest.version)

  const mcpConfig = JSON.parse(readFileSync(new URL('../mcp_config.json', import.meta.url), 'utf8'))
  const eagerTools = mcpConfig.mcpServers.pm.tools
  for (const t of tools) {
    assert.equal(eagerTools[t.name]?.eager, true, `${t.name} must be eager in mcp_config.json`)
  }

  const h = await planned()
  assert.deepEqual(await h.text(h.tool('pm_status', {}, 'child-conv')), { text: REFUSAL, isError: true })
  const status = await h.text(h.tool('pm_status'))
  assert.match(status.text, /^<pm-brief>/)
  assert.doesNotMatch(status.text, /No pm-runtime hook has run/)

  const bare = harness()
  await bare.tool('pm_init', { goal: 'x' })
  assert.match((await bare.text(bare.tool('pm_status'))).text, /No pm-runtime hook has run in this session/)

  // JSON-RPC wire check
  const input = new PassThrough()
  const output = new PassThrough()
  serve({ dir: fresh() }, input, output)
  const replies: any[] = []
  output.on('data', d => replies.push(...String(d).split('\n').filter(Boolean).map(l => JSON.parse(l))))
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
  input.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'pm_init',
      arguments: { goal: 'g' },
      _meta: { 'antigravity.google/conversation_id': 's', 'antigravity.google/root_conversation_id': 's' },
    },
  })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'nope' })}\n`)
  for (let i = 0; i < 100 && replies.length < 4; i += 1) await new Promise(r => setTimeout(r, 10))
  const byId = Object.fromEntries(replies.map(r => [r.id, r]))
  assert.equal(byId[1].result.serverInfo.name, 'pm-runtime')
  assert.equal(byId[2].result.tools.length, 11)
  assert.match(byId[3].result.content[0].text, /^Started the plan/)
  assert.equal(byId[4].error.code, -32601)
})
