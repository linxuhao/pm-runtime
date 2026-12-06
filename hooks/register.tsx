// The adapter: engine events → the core. Kept thin, because the mod API is early access
// and moves between releases; the rules live in src/.
import { atom, read, update, type Register } from 'claude-code'

import { addDecision, endPlan, PmError, type Project } from '../src/core/model'
import { focusPath, renderBrief, renderLines, renderPmContext } from '../src/core/render'
import { formatTime, resolveZone, STAMP_EVERY_MS, timeLine } from '../src/core/time'
import { METHOD, TIME_RULE } from '../src/method'
import { Store, type Key } from '../src/store'
import { INIT_SPEC, runTool, SPECS, type ToolName } from '../src/tools'

const specOf = (name: ToolName) => SPECS.find(spec => spec.name === name)!
import { PANE_ID, toView, type View } from '../src/view'

const WORKER = 'pm-runtime:worker'
const REVIEWER = 'pm-runtime:reviewer'
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
/** Calls that do the work itself; reading and searching with the human is exploration. */
const WORK_TOOLS = new Set([...EDIT_TOOLS, 'Bash'])
/** Prompts typed before pm_init, kept in memory so the one that set the goal can be quoted. */
const EARLY_PROMPTS = 10
const HUMAN_ORIGINS = new Set(['composer', 'bridge', 'sdk'])

// The session's books, kept with the transcript (see src/store.ts). Literal refs: the
// validator lists every value a module reads and writes.
const PROJECT = { plugin: 'pm-runtime', key: 'project' } as const
const DECISIONS = { plugin: 'pm-runtime', key: 'decisions' } as const
const LOG = { plugin: 'pm-runtime', key: 'log' } as const
const PROMPTS = { plugin: 'pm-runtime', key: 'prompts' } as const
const RUNTIME = { plugin: 'pm-runtime', key: 'runtime' } as const
const ARCHIVE = { plugin: 'pm-runtime', key: 'archive' } as const
// Not kept with the transcript: it outlives a reload of the mod, not a new process. So a
// reload, whose conversation still holds the brief, does not send it again; a resume does.
const BRIEFED = { plugin: 'pm-runtime', key: 'briefed' } as const
/** Tools whose result may carry a newer [time]. Not Skill (an own answer after next drops a
 * skill's text), nor web tools (any hook on them stops their move to the background). */
const STAMPED = /^(Bash|Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob|Agent|mcp__pm-runtime__pm_[a-z]+)$/

// Module state: a reload starts it over, which costs one extra brief, nothing more.
const S = {
  /** Set when the conversation may have lost the brief: a session end (resume, clear), a failed compaction brief. */
  briefNext: false,
  toolsRegistered: false,
  turn: { work: 0, edits: 0, logged: false, dispatched: false },
  nudges: [] as string[],
  fired: {} as Record<string, number>,
  early: [] as { at: string; text: string }[],
  /** The tail of the queue every read-modify-write of the books runs on. */
  chain: Promise.resolve() as Promise<unknown>,
  /** The [time] lines: on or off, the human's zone, and when the model last saw one. */
  stamps: true,
  timeZone: '' as string,
  lastStampAt: 0,
}

/** The engine's clock: a test can set it, and the host's is the one that counts. */
async function clockNow($: any): Promise<number> {
  return Number(await $.clock.now().catch(() => Date.now())) || Date.now()
}

/** The current time for the model, in the human's zone; remembers that it was shown. */
function stampAt(ms: number): string {
  S.lastStampAt = ms
  return timeLine(ms, S.timeZone)
}

/**
 * Runs writes to the books one after another. A worker's report can arrive while the PM's
 * own tool call is between its load and its save; each would lose the other's change.
 * Never nest: a serial body must not call serial again.
 */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = S.chain.then(fn, fn)
  S.chain = run.catch(() => undefined)
  return run
}

function count(name: string) {
  S.fired[name] = (S.fired[name] ?? 0) + 1
}

function now() {
  return new Date().toISOString()
}

async function getKept($: any, key: Key): Promise<unknown> {
  switch (key) {
    case 'project': return (await $.state.get(PROJECT)).value
    case 'decisions': return (await $.state.get(DECISIONS)).value
    case 'log': return (await $.state.get(LOG)).value
    case 'prompts': return (await $.state.get(PROMPTS)).value
    case 'runtime': return (await $.state.get(RUNTIME)).value
    case 'archive': return (await $.state.get(ARCHIVE)).value
  }
}

async function setKept($: any, key: Key, value: any): Promise<void> {
  switch (key) {
    case 'project': await $.state.set(PROJECT, value, { lasts: 'transcript' }); break
    case 'decisions': await $.state.set(DECISIONS, value, { lasts: 'transcript' }); break
    case 'log': await $.state.set(LOG, value, { lasts: 'transcript' }); break
    case 'prompts': await $.state.set(PROMPTS, value, { lasts: 'transcript' }); break
    case 'runtime': await $.state.set(RUNTIME, value, { lasts: 'transcript' }); break
    case 'archive': await $.state.set(ARCHIVE, value, { lasts: 'transcript' }); break
  }
}

/** A store over this dispatch's $ (a $ is not kept past its hook). */
async function ensure($: any): Promise<Store> {
  return new Store({ get: key => getKept($, key), set: (key, value) => setKept($, key, value) })
}

async function load($: any): Promise<Project | undefined> {
  const s = await ensure($)
  return (await s.exists()) ? s.load() : undefined
}

// The pane and the band draw from this mirror of the session's books.
const viewAtom = atom({ plugin: 'pm-runtime', key: 'view' } as const, null as View | null, { shape: 'view-1' })

async function publish($: any, project: Project | undefined) {
  const view = project ? toView(project) : null
  await update($, viewAtom, () => view)
}

/** One line above the prompt: the focus path and a button that opens the pane; none without a plan. */
async function drawBand($: any, props: any, ui: any) {
  const v: View | null = await read($, viewAtom)
  if (!v || props?.hasSurvey) return undefined
  const { Box, Text, Button } = ui
  const width = Math.max(20, (props?.bodyColumns ?? 80) - 12)
  const line = `pm ▸ ${v.focus}`
  return (
    <Box>
      <Text dimColor>{line.length > width ? `${line.slice(0, width - 1)}…` : line} </Text>
      <Button key="pm-open" label="plan" plain onPress={() => $.ui.open({ id: PANE_ID, title: 'pm-runtime' })} />
    </Box>
  )
}

/** The pane: goal, focus, the plan tree, decisions in force, open questions. */
async function drawPane($: any, ui: any) {
  const v: View | null = await read($, viewAtom)
  const { Box, Text } = ui
  if (!v) return <Text dimColor>No plan in this session yet.</Text>
  return (
    <Box flexDirection="column">
      <Text bold>{v.goal}</Text>
      <Text dimColor>focus: {v.focus}</Text>
      <Text> </Text>
      {v.tree.map(row => (
        <Text bold={row.isFocus} dimColor={row.mark === '✓' || row.mark === '–'}>
          {'  '.repeat(row.depth)}{row.mark} {row.label}{row.isFocus ? '  ◀' : ''}
        </Text>
      ))}
      <Text> </Text>
      <Text bold>Decisions ({v.decisions.length})</Text>
      {v.decisions.length ? v.decisions.map(d => <Text>{d}</Text>) : <Text dimColor>none yet</Text>}
      <Text> </Text>
      <Text bold>Open questions ({v.questions.length})</Text>
      {v.questions.length ? v.questions.map(q => <Text>{q}</Text>) : <Text dimColor>none</Text>}
    </Box>
  )
}

async function registerTools($: any) {
  if (S.toolsRegistered) return
  await $.tool.register({ name: 'pm_plan', description: specOf('pm_plan').description, inputSchema: specOf('pm_plan').inputSchema, isDeferred: false })
  await $.tool.register({ name: 'pm_focus', description: specOf('pm_focus').description, inputSchema: specOf('pm_focus').inputSchema, isDeferred: false })
  await $.tool.register({ name: 'pm_decide', description: specOf('pm_decide').description, inputSchema: specOf('pm_decide').inputSchema, isDeferred: false })
  await $.tool.register({ name: 'pm_ask', description: specOf('pm_ask').description, inputSchema: specOf('pm_ask').inputSchema, isDeferred: false })
  await $.tool.register({ name: 'pm_answer', description: specOf('pm_answer').description, inputSchema: specOf('pm_answer').inputSchema, isDeferred: false })
  await $.tool.register({ name: 'pm_note', description: specOf('pm_note').description, inputSchema: specOf('pm_note').inputSchema, isDeferred: false })
  await $.tool.register({ name: 'pm_log', description: specOf('pm_log').description, inputSchema: specOf('pm_log').inputSchema, isDeferred: false })
  await $.tool.register({ name: 'pm_done', description: specOf('pm_done').description, inputSchema: specOf('pm_done').inputSchema, isDeferred: false })
  await $.tool.register({ name: 'pm_status', description: specOf('pm_status').description, inputSchema: specOf('pm_status').inputSchema, isDeferred: false, isReadOnly: true })
  await $.tool.register({ name: 'pm_end', description: specOf('pm_end').description, inputSchema: specOf('pm_end').inputSchema, isDeferred: false })
  S.toolsRegistered = true
}

/** Serves this mod's own pm_* tools. Each is registered by name in this file, and its
 * tool.run hook names it literally, so it answers no other tool's call. */
async function runPm($: any, call: any, name: ToolName) {
  // The books are the PM's. A subagent is not offered these tools; this refuses one that calls anyway.
  if (call.agentId) {
    return { deny: 'the pm_* tools belong to the PM session; put what you found, and any proposal, in your report' }
  }
  count(`tool:${name}`)
  const s = await ensure($)
  const input = toolInput(call)
  try {
    const text = await serial(async () => {
      const out = await runTool(name, input, {
        store: s,
        now: now(),
        onChange: project => publish($, project),
        workers: name === 'pm_status' ? (await s.runtime()).dispatches : undefined,
      })
      // The prompts typed before the plan began can be quoted too, the goal's among them.
      if (name === 'pm_init') {
        for (const p of S.early.splice(0)) await s.rememberPrompt(p.text, p.at)
        // Nudges about an ended plan's turns are not the new plan's.
        S.nudges.length = 0
      }
      if (name === 'pm_log' || name === 'pm_done') {
        const rt = await s.runtime()
        await s.saveRuntime({ ...rt, last_log_turn: rt.turns })
      }
      return out
    })
    if (name === 'pm_init') {
      await registerTools($)
      return { result: `${text}\n\n${METHOD}` }
    }
    // A proposal to end waits for the human: the turn ends, and no Stop hook (a /goal's
    // evaluator) can send the model back to keep going.
    if (name === 'pm_end' && !input.quote) return { result: text, isEnd: true }
    return { result: text }
  } catch (error) {
    if (error instanceof PmError) return { deny: error.message }
    throw error
  }
}

/** A pm_* call's own arguments, without the keys the engine adds. */
function toolInput(call: object): Record<string, unknown> {
  const { tool: _t, tool_use_id: _id, agentId: _a, consent: _c, ...input } = call as Record<string, unknown>
  return input
}

/** Logs a worker's or reviewer's report and moves a completed worker's own node to review. */
async function recordReport($: any, s: Store, report: { agentId: string; subagentType: string; status: string; text: string }) {
  const rt = await s.runtime()
  // Only the agent's own dispatch says which node it served; a guess would move the wrong node.
  const node = rt.dispatches[report.agentId]
  const first = (report.text || `(${report.status}, no report)`).replace(/\s+/g, ' ').slice(0, 400)
  await s.log({ at: now(), kind: report.subagentType === WORKER ? 'report' : 'review', text: `${report.agentId} ${report.status}: ${first}${node ? '' : ' (node unknown)'}`, node })
  if (node) {
    const { [report.agentId]: _done, ...rest } = rt.dispatches
    await s.saveRuntime({ ...(await s.runtime()), dispatches: rest })
  }
  if (report.status !== 'completed') S.nudges.push(`the ${report.subagentType === WORKER ? 'worker' : 'reviewer'} ${report.agentId}${node ? ` on ${node}` : ''} ${report.status}: read what it wrote and decide with the human`)
  if (report.subagentType === WORKER && node && report.status === 'completed') {
    const project = await s.load()
    const n = project.plan.nodes.find(x => x.id === node)
    if (n && (n.state === 'doing' || n.state === 'todo')) {
      await runTool('pm_plan', { ops: [{ op: 'update', id: node, state: 'review' }] }, { store: s, now: now(), onChange: p => publish($, p) })
    }
  }
}

/** The compaction brief: the books, the last few log lines, and the human's last words. */
async function compactionBrief(s: Store, project: Project): Promise<string> {
  const rt = await s.runtime()
  const parts = [renderBrief(project, rt.dispatches)]
  const recent = await s.readLog(5)
  if (recent.length) parts.push('Last log lines:', ...recent.map(l => `- ${l.at.slice(0, 16)} ${l.kind}${l.node ? ` ${l.node}` : ''}: ${l.text}`))
  const last = (await s.promptRecords()).at(-1)
  if (last) parts.push(`The human's last prompt (${last.at.slice(0, 16)}): ${last.text.length > 1500 ? `${last.text.slice(0, 1499)}…` : last.text}`)
  parts.push('[pm] The conversation was compacted. The brief above is current; the method still applies.')
  return parts.join('\n')
}

export const register: Register = (on, options) => {
  const opts = (options ?? {}) as Record<string, unknown>
  const nudgeCalls = Number(opts.dispatch_nudge_calls ?? 8) || 8
  S.stamps = opts.timestamps !== false
  S.timeZone = typeof opts.timezone === 'string' ? opts.timezone.trim() : ''
  const turn = S.turn
  const nudges = S.nudges
  const fired = S.fired

  // ---- start -----------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    count('session.start')
    const ran = await next(e)
    // A new session (or a reload) offers the tools anew.
    S.toolsRegistered = false
    S.early.length = 0
    const s = await ensure($)
    await $.tool.register({ name: 'pm_init', description: INIT_SPEC.description, inputSchema: INIT_SPEC.inputSchema, isDeferred: false })
    await $.command.register({
      name: 'pm',
      description: 'pm-runtime: status · open · decide <text> · answer <id> <text> · end [summary] · doctor',
      argumentHint: '[status|open|decide|answer|end|doctor]',
    })
    const project = (await s.exists()) ? await s.load().catch(() => undefined) : undefined
    if (project) await registerTools($)
    await publish($, project)
    return ran
  })

  on('session.load', async ($, e, next) => {
    count('session.load')
    const ran = await next(e)
    S.briefNext = true
    // A resume brings the kept books back: offer the tools again if they came.
    const project = await load($).catch(() => undefined)
    if (project) await registerTools($)
    await publish($, project)
    return ran
  })

  on('session.end', async ($, e, next) => {
    // A resume or a /clear follows: the conversation that comes may not hold the brief.
    S.briefNext = true
    return next(e)
  })

  // ---- the method, the [pm] lines and the brief ----------------------------------------

  on('prompt.compose', async ($, e, next) => {
    const ran = await next(e)
    // The main thread offers Agent; a worker does not. Workers get <pm-context>, not the PM method.
    if (!e.tools.includes('Agent')) return ran
    // Both sections are static text, so the system prompt changes only when a plan starts or ends.
    const sections = [...ran.sections]
    if (S.stamps) sections.push({ id: 'pm-runtime:time', text: TIME_RULE, scope: 'session' as const })
    if (await (await ensure($)).exists()) {
      count('prompt.compose')
      sections.push({ id: 'pm-runtime:method', text: METHOD, scope: 'session' as const })
    }
    return { sections }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    // Every message the model gets as a user turn carries the time; it is new text, never a rewrite.
    const time = S.stamps ? [stampAt(await clockNow($))] : []
    const withTime = { ...e, context: [...(e.context ?? []), ...time] }
    if (!HUMAN_ORIGINS.has(e.origin?.kind)) return next(time.length ? withTime : e)
    count('prompt.submit')
    const s = await ensure($)
    if (!(await s.exists())) {
      S.early.push({ at: now(), text: e.text })
      S.early.splice(0, Math.max(0, S.early.length - EARLY_PROMPTS))
      return next(time.length ? withTime : e)
    }
    const fresh = S.briefNext || (await $.state.get(BRIEFED)).value !== true
    const block = await serial(async () => {
      await s.rememberPrompt(e.text, now())
      const project = await s.load()
      const rt = await s.runtime()
      const lines = renderLines(project, { turnsSinceLog: rt.turns - rt.last_log_turn, nudges, workers: rt.dispatches })
      nudges.length = 0
      return fresh ? `${renderBrief(project, rt.dispatches)}\n${lines}` : lines
    })
    if (fresh) await $.state.set(BRIEFED, true)
    S.briefNext = false
    return next({ ...e, context: [...withTime.context, block] })
  })

  on('session.compact', async ($, e, next) => {
    const ran = await next(e)
    if (e.trigger === 'precompute' || !ran.messages) return ran
    const s = await ensure($)
    if (!(await s.exists().catch(() => false))) return ran
    // A worker that compacts gets its node's facts back; it was told them only once.
    if (e.agentId) {
      const node = (await s.runtime()).dispatches[e.agentId]
      if (!node) return ran
      const project = await s.load()
      const text = `${renderPmContext(project, project.plan.nodes.some(n => n.id === node) ? node : undefined)}\n[pm] Your context was compacted; the facts above still bind your work.`
      count('session.compact:worker')
      return { ...ran, messages: [...ran.messages, { role: 'user' as const, text, toolUses: [] }] }
    }
    // Main conversation: whatever goes wrong here, the next prompt carries the brief instead.
    S.briefNext = true
    try {
      const text = await serial(async () => {
        const rt = await s.runtime()
        await s.saveRuntime({ ...rt, compactions: rt.compactions + 1 })
        const brief = await compactionBrief(s, await s.load())
        await s.saveRuntime({ ...(await s.runtime()), compaction_briefs: rt.compaction_briefs + 1 })
        return brief
      })
      S.briefNext = false
      await $.state.set(BRIEFED, true)
      count('session.compact')
      return { ...ran, messages: [...ran.messages, { role: 'user' as const, text, toolUses: [] }] }
    } catch {
      return ran
    }
  })

  // ---- tools ---------------------------------------------------------------------

  // Each tool's hook names it: a hook answers only its own tool, never another's call.
  on('tool.run', { tool: 'mcp__pm-runtime__pm_init' }, async ($, e) => runPm($, e, 'pm_init'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_plan' }, async ($, e) => runPm($, e, 'pm_plan'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_focus' }, async ($, e) => runPm($, e, 'pm_focus'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_decide' }, async ($, e) => runPm($, e, 'pm_decide'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_ask' }, async ($, e) => runPm($, e, 'pm_ask'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_answer' }, async ($, e) => runPm($, e, 'pm_answer'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_note' }, async ($, e) => runPm($, e, 'pm_note'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_log' }, async ($, e) => runPm($, e, 'pm_log'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_done' }, async ($, e) => runPm($, e, 'pm_done'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_status' }, async ($, e) => runPm($, e, 'pm_status'))
  on('tool.run', { tool: 'mcp__pm-runtime__pm_end' }, async ($, e) => runPm($, e, 'pm_end'))

  // Workers report in prose; the PM keeps the books.
  on('tool.offer', async ($, e, next) => {
    const ev = e as { agentId?: string; tool?: string; name?: string }
    const name = ev.tool ?? ev.name ?? ''
    if (ev.agentId && name.startsWith('mcp__pm-runtime__')) return { isOffered: false }
    return next(e)
  })

  // Counts the main session's work for the end-of-turn check, and keeps the time fresh in a
  // long turn: a result carries a newer [time] once a minute has passed since the last one.
  on('tool.call', { tool: STAMPED }, async ($, e, next) => {
    if (e.agentId) return next(e)
    if (WORK_TOOLS.has(String(e.tool))) turn.work += 1
    if (EDIT_TOOLS.has(String(e.tool))) turn.edits += 1
    if (/__pm_(log|done)$/.test(String(e.tool))) turn.logged = true
    if (e.tool === 'Agent') turn.dispatched = true
    const ran = await next(e)
    if (!S.stamps || ran.deny) return ran
    const at = await clockNow($)
    if (at - S.lastStampAt < STAMP_EVERY_MS) return ran
    return { ...ran, context: [...(ran.context ?? []), stampAt(at)] } as typeof ran
  })

  // A worker or reviewer gets the PM's own prompt with <pm-context> appended, and is
  // remembered by its agent id until it reports.
  on('agent.spawn', async ($, e, next) => {
    if (e.subagentType !== WORKER && e.subagentType !== REVIEWER) return next(e)
    const project = await load($).catch(() => undefined)
    if (!project) return next(e)
    count('dispatch')
    const named = /\bnode:\s*(n\d+)\b/i.exec(e.prompt)?.[1]
    const node = named && project.plan.nodes.some(n => n.id === named) ? named : project.focus.at(-1)?.node
    const ran = await next({ ...e, prompt: `${e.prompt}\n\n${renderPmContext(project, node)}` })
    if (ran.deny) return ran
    const s = await ensure($)
    await serial(async () => {
      if (ran.agentId && node) {
        const rt = await s.runtime()
        await s.saveRuntime({ ...rt, dispatches: { ...rt.dispatches, [ran.agentId]: node } })
      }
      await s.log({ at: now(), kind: e.subagentType === WORKER ? 'dispatch' : 'review-dispatch', text: `${ran.agentId ?? '?'} ${e.description}`, node })
    })
    return ran
  }).catch(($, e, next) => next(e))

  on('agent.report', async ($, e, next) => {
    const ran = await next(e)
    if (e.subagentType !== WORKER && e.subagentType !== REVIEWER) return ran
    count('agent.report')
    const s = await ensure($)
    if (!(await s.exists())) return ran
    await serial(() => recordReport($, s, e))
    return ran
  })

  // ---- the end-of-turn check: nudges, never blocks --------------------------------

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) Object.assign(turn, { work: 0, edits: 0, logged: false, dispatched: false })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId) return ran
    const s = await ensure($)
    if (!(await s.exists())) return ran
    count('turn.complete')
    await serial(async () => {
      const rt = await s.runtime()
      await s.saveRuntime({ ...rt, turns: rt.turns + 1, ...(turn.logged ? { last_log_turn: rt.turns + 1 } : {}) })
    })
    if (turn.edits > 0 && !turn.logged) nudges.push('your last turn changed files without a pm_log: record what it served.')
    if (turn.work >= nudgeCalls && !turn.dispatched) {
      const project = await s.load().catch(() => undefined)
      nudges.push(
        `your last turn made ${turn.work} edits and commands in the main session${project ? ` on ${focusPath(project)}` : ''}: ` +
          'work of that size goes to a pm-runtime:worker, so your context keeps the plan.',
      )
    }
    return ran
  })

  // ---- what the human sees ---------------------------------------------------------

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => (await drawBand($, e.props, $.ui.resolve(e))) ?? next(e))
  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => drawPane($, $.ui.resolve(e)))

  on('command.run', { command: 'pm' }, async ($, e) => {
    try {
      return await serial(() => pmCommand($, e.args))
    } catch (error) {
      if (error instanceof PmError) return { text: `pm: ${error.message}` }
      throw error
    }
  })
}

async function pmCommand($: any, args: string): Promise<{ text: string; context?: string[] }> {
    const s = await ensure($)
    const fired = S.fired
    const [verb = 'status', ...rest] = args.trim().split(/\s+/).filter(Boolean)
    const arg = args.trim().slice(verb.length).trim()
    if (verb === 'doctor') {
      const version = await $.session.version().catch(() => undefined)
      const lines = [
        `pm-runtime doctor`,
        `Claude Code: ${version?.version ?? 'unknown'}`,
        `plan in this session: ${(await s.exists()) ? 'yes' : 'no (pm_init starts one)'}`,
        `tools registered: ${S.toolsRegistered ? 'all' : 'pm_init only'}`,
        `time lines: ${S.stamps ? `on, ${formatTime(await clockNow($), S.timeZone)}${S.timeZone && resolveZone(S.timeZone) !== S.timeZone ? ` (unknown zone "${S.timeZone}": the host's instead)` : S.timeZone ? '' : ' (the host\'s zone: set the timezone option to yours)'}` : 'off'}`,
        await (async () => {
          const pc = (await $.session.usage().catch(() => undefined))?.promptCache
          if (!pc) return 'prompt cache: no reading yet'
          return `prompt cache: ${pc.isWarm ? 'warm' : 'cold'}, ttl ${pc.ttl}, last miss: ${pc.lastMissCauses?.length ? pc.lastMissCauses.join(', ') : 'none seen'}`
        })(),
        ...((await s.exists()) ? [await (async () => {
          const rt = await s.runtime()
          const miss = rt.compactions - rt.compaction_briefs
          return `compactions: ${rt.compactions}, with the brief appended: ${rt.compaction_briefs}${miss > 0 ? ` (${miss} missed: the next prompt carried it instead)` : ''}`
        })()] : []),
        'hooks fired since this load:',
        ...Object.entries(fired).sort().map(([k, v]) => `  ${k}: ${v}`),
        Object.keys(fired).length ? '' : '  (none yet)',
        'A hook that never fires after a few turns means this Claude Code build changed the API: report it.',
      ]
      return { text: lines.join('\n') }
    }
    if (!(await s.exists())) return { text: 'No plan in this session yet. Ask Claude to start one (pm_init) once there is a goal.' }
    if (verb === 'open') {
      await $.ui.open({ id: PANE_ID, title: 'pm-runtime' })
      return { text: 'Opened the pm pane.' }
    }
    if (verb === 'decide' && arg) {
      const project = await s.load()
      const d = addDecision(project, { text: arg }, now())
      await s.save(project, { ...project, decisions: [...project.decisions, d] })
      await s.log({ at: now(), kind: 'decision', text: `${d.id}: ${arg}` })
      await publish($, await s.load())
      return { text: `Recorded ${d.id}: ${arg}`, context: [`The human recorded decision ${d.id} themselves: ${arg}`] }
    }
    if (verb === 'end') {
      const project = await s.load()
      const summary = arg || 'ended by the human with /pm end'
      await s.save(project, endPlan(project, summary, now()))
      await s.log({ at: now(), kind: 'end', text: `${summary} (/pm end)` })
      await publish($, undefined)
      return {
        text: 'Ended this session\'s plan. The [pm] lines stop; a new goal starts a new one.',
        context: [`The human ended the plan with /pm end${arg ? `: ${arg}` : ''}. Start a new plan (pm_init) only when they set a new goal.`],
      }
    }
    if (verb === 'answer' && rest.length >= 2) {
      const id = rest[0]!
      const answer = arg.slice(id.length).trim()
      const project = await s.load()
      const q = project.questions.find(x => x.id === id)
      if (!q || q.status !== 'open') return { text: `${id} is not an open question.` }
      if (q.end) {
        // Ending takes the human's words: keep them as a prompt, so the PM can quote them.
        await s.rememberPrompt(answer, now())
        return { text: `Passed your answer on. /pm end ends the plan directly.`, context: [`The human answered the ending proposal ${id}: ${answer}. If they agree, pm_end with their words as quote; if not, pm_answer ${id} withdraw and go on.`] }
      }
      const questions = project.questions.map(x => (x.id === id ? { ...x, status: 'answered' as const, answer, answered_at: now() } : x))
      await s.save(project, { ...project, questions })
      await s.log({ at: now(), kind: 'answer', text: `${id}: ${answer}` })
      await publish($, await s.load())
      return { text: `Answered ${id}.`, context: [`The human answered ${id} (${q.text}): ${answer}`] }
    }
    return { text: renderBrief(await s.load(), (await s.runtime()).dispatches) }
}
