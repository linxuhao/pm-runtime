// The adapter: engine events → the core. Kept thin, because the mod API is early access
// and moves between releases; the rules live in src/.
import type { Register } from 'claude-code'

import { nodeById, PmError, type Project } from '../src/core/model'
import { focusPath, renderBrief, renderPin, renderPmContext } from '../src/core/render'
import { METHOD } from '../src/method'
import { Store, type Key } from '../src/store'
import { INIT_SPEC, runTool, SPECS, type ToolName } from '../src/tools'
import { drawBand, drawPane, PANE_ID, publishView } from '../src/ui'

const PLUGIN = 'pm-runtime'
const WORKER = `${PLUGIN}:worker`
const REVIEWER = `${PLUGIN}:reviewer`
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
const HUMAN_ORIGINS = new Set(['composer', 'bridge', 'sdk'])

// The session's books, kept with the transcript (see src/store.ts). Literal refs: the
// validator lists every value a module reads and writes.
const PROJECT = { plugin: 'pm-runtime', key: 'project' } as const
const DECISIONS = { plugin: 'pm-runtime', key: 'decisions' } as const
const LOG = { plugin: 'pm-runtime', key: 'log' } as const
const PROMPTS = { plugin: 'pm-runtime', key: 'prompts' } as const
const RUNTIME = { plugin: 'pm-runtime', key: 'runtime' } as const

// Module state: a reload starts it over, which costs one extra brief, nothing more.
const S = {
  briefNext: true,
  toolsRegistered: false,
  turn: { tools: 0, edits: 0, logged: false, dispatched: false },
  nudges: [] as string[],
  fired: {} as Record<string, number>,
  lastDispatch: {} as Record<string, string | undefined>,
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
  }
}

async function setKept($: any, key: Key, value: any): Promise<void> {
  switch (key) {
    case 'project': await $.state.set(PROJECT, value, { lasts: 'transcript' }); break
    case 'decisions': await $.state.set(DECISIONS, value, { lasts: 'transcript' }); break
    case 'log': await $.state.set(LOG, value, { lasts: 'transcript' }); break
    case 'prompts': await $.state.set(PROMPTS, value, { lasts: 'transcript' }); break
    case 'runtime': await $.state.set(RUNTIME, value, { lasts: 'transcript' }); break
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

async function publish($: any, project: Project | undefined) {
  await publishView($, project)
}

async function registerTools($: any) {
  if (S.toolsRegistered) return
  S.toolsRegistered = true
  for (const spec of SPECS) {
    await $.tool.register({ ...spec, isDeferred: false, ...(spec.name === 'pm_status' ? { isReadOnly: true } : {}) })
  }
}

export const register: Register = (on, options) => {
  const nudgeCalls = Number((options as Record<string, unknown>)?.dispatch_nudge_calls ?? 8) || 8
  const turn = S.turn
  const nudges = S.nudges
  const fired = S.fired
  const lastDispatch = S.lastDispatch

  // ---- start -----------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    count('session.start')
    const ran = await next(e)
    S.briefNext = true
    const s = await ensure($)
    await $.tool.register({ ...INIT_SPEC, isDeferred: false })
    await $.command.register({
      name: 'pm',
      description: 'pm-runtime: status · open · decide <text> · answer <id> <text> · doctor',
      argumentHint: '[status|open|decide|answer|doctor]',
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
    if ((e as { reason?: string }).reason === 'clear') S.briefNext = true
    return next(e)
  })

  // ---- the method, the pin and the brief ----------------------------------------

  on('prompt.compose', async ($, e, next) => {
    const ran = await next(e)
    // The main thread offers Agent; a worker does not. Workers get <pm-context>, not the PM method.
    if (!e.tools.includes('Agent')) return ran
    if (!(await (await ensure($)).exists())) return ran
    count('prompt.compose')
    return { sections: [...ran.sections, { id: `${PLUGIN}:method`, text: METHOD, scope: 'session' as const }] }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || !HUMAN_ORIGINS.has(e.origin?.kind)) return next(e)
    count('prompt.submit')
    const s = await ensure($)
    if (!(await s.exists())) return next(e)
    await s.rememberPrompt(e.text, now())
    const project = await s.load()
    const rt = await s.runtime()
    const pin = renderPin(project, { turnsSinceLog: rt.turns - rt.last_log_turn, nudges })
    nudges.length = 0
    const block = S.briefNext ? `${renderBrief(project)}\n${pin}` : pin
    S.briefNext = false
    return next({ ...e, context: [...(e.context ?? []), block] })
  })

  on('session.compact', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId || e.trigger === 'precompute' || !ran.messages) return ran
    count('session.compact')
    const project = await load($).catch(() => undefined)
    if (!project) return ran
    const brief = `${renderBrief(project)}\n[pm] The conversation was compacted. The brief above is current; the method still applies.`
    return { ...ran, messages: [...ran.messages, { role: 'user' as const, text: brief, toolUses: [] }] }
  })

  // ---- tools ---------------------------------------------------------------------

  const TOOL_NAMES = new Set<string>([INIT_SPEC, ...SPECS].map(s => s.name))
  on('tool.run', { tool: /^mcp__pm-runtime__pm_[a-z]+$/ }, async ($, e, next) => {
      const name = String(e.tool).replace(`mcp__${PLUGIN}__`, '') as ToolName
      if (!TOOL_NAMES.has(name)) return next(e)
      count(`tool:${name}`)
      const s = await ensure($)
      const { tool: _t, tool_use_id: _id, agentId: _a, consent: _c, ...input } = e as Record<string, unknown>
      try {
        const text = await runTool(name, input, {
          store: s,
          now: now(),
          onChange: project => publish($, project),
        })
        if (name === 'pm_init') {
          await registerTools($)
          return { result: { ok: true }, content: [{ type: 'text' as const, text: `${text}\n\n${METHOD}` }] }
        }
        if (name === 'pm_log' || name === 'pm_done') {
          const rt = await s.runtime()
          await s.saveRuntime({ ...rt, last_log_turn: rt.turns })
        }
        return { result: { ok: true }, content: [{ type: 'text' as const, text }] }
      } catch (error) {
        if (error instanceof PmError) return { deny: error.message }
        throw error
      }
    })

  // Workers report in prose; the PM keeps the books.
  on('tool.offer', async ($, e, next) => {
    const ev = e as { agentId?: string; tool?: string; name?: string }
    const name = ev.tool ?? ev.name ?? ''
    if (ev.agentId && name.startsWith(`mcp__${PLUGIN}__`)) return { isOffered: false }
    return next(e)
  })

  // Counts the main session's work for the end-of-turn check, and appends <pm-context> to a dispatch.
  on('tool.call', async ($, e, next) => {
    const input = e as Record<string, unknown>
    if (!e.agentId) {
      turn.tools += 1
      if (EDIT_TOOLS.has(String(e.tool))) turn.edits += 1
      if (/__pm_(log|done)$/.test(String(e.tool))) turn.logged = true
    }
    if (e.tool !== 'Agent') return next(e)
    const type = String(input.subagent_type ?? '')
    if (type !== WORKER && type !== REVIEWER) return next(e)
    const project = await load($).catch(() => undefined)
    if (!project) return next(e)
    count('dispatch')
    const prompt = String(input.prompt ?? '')
    const named = /\bnode:\s*(n\d+)\b/i.exec(prompt)?.[1]
    let node = named ?? project.focus.at(-1)?.node
    try {
      if (node) nodeById(project.plan, node)
    } catch {
      node = project.focus.at(-1)?.node
    }
    if (!e.agentId) turn.dispatched = true
    lastDispatch[type] = node
    const ran = await next({ ...e, prompt: `${prompt}\n\n${renderPmContext(project, node)}` } as typeof e)
    const agentId = (ran as { result?: { agentId?: string; agent_id?: string } }).result?.agentId
      ?? (ran as { result?: { agent_id?: string } }).result?.agent_id
    const s = await ensure($)
    if (agentId && node) {
      const rt = await s.runtime()
      await s.saveRuntime({ ...rt, dispatches: { ...rt.dispatches, [agentId]: node } })
    }
    await s.log({ at: now(), kind: type === WORKER ? 'dispatch' : 'review-dispatch', text: String(input.description ?? ''), node })
    return ran
  }).catch(($, e, next) => (next.called ? next(e) : next(e)))

  on('agent.report', async ($, e, next) => {
    const ran = await next(e)
    if (e.subagentType !== WORKER && e.subagentType !== REVIEWER) return ran
    count('agent.report')
    const s = await ensure($)
    if (!(await s.exists())) return ran
    const rt = await s.runtime()
    const node = rt.dispatches[e.agentId] ?? lastDispatch[e.subagentType]
    const first = (e.text || `(${e.status}, no report)`).replace(/\s+/g, ' ').slice(0, 400)
    await s.log({ at: now(), kind: e.subagentType === WORKER ? 'report' : 'review', text: `${e.status}: ${first}`, node })
    if (e.subagentType === WORKER && node && e.status === 'completed') {
      const project = await s.load()
      const n = project.plan.nodes.find(x => x.id === node)
      if (n && (n.state === 'doing' || n.state === 'todo')) {
        await runTool('pm_plan', { ops: [{ op: 'update', id: node, state: 'review' }] }, { store: s, now: now(), onChange: p => publish($, p) })
      }
    }
    return ran
  })

  // ---- the end-of-turn check: nudges, never blocks --------------------------------

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) Object.assign(turn, { tools: 0, edits: 0, logged: false, dispatched: false })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId) return ran
    const s = await ensure($)
    if (!(await s.exists())) return ran
    count('turn.complete')
    const rt = await s.runtime()
    await s.saveRuntime({ ...rt, turns: rt.turns + 1, ...(turn.logged ? { last_log_turn: rt.turns + 1 } : {}) })
    if (turn.edits > 0 && !turn.logged) nudges.push('your last turn changed files without a pm_log: record what it served.')
    if (turn.tools >= nudgeCalls && !turn.dispatched) {
      const project = await s.load().catch(() => undefined)
      nudges.push(
        `your last turn made ${turn.tools} tool calls in the main session${project ? ` on ${focusPath(project)}` : ''}: ` +
          'work of that size goes to a pm-runtime:worker, unless it was exploration with the human.',
      )
    }
    return ran
  })

  // ---- what the human sees ---------------------------------------------------------

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => drawBand($, e, next))
  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => drawPane($, e))

  on('command.run', { command: 'pm' }, async ($, e) => {
    const s = await ensure($)
    const [verb = 'status', ...rest] = e.args.trim().split(/\s+/).filter(Boolean)
    const arg = e.args.trim().slice(verb.length).trim()
    if (verb === 'doctor') {
      const version = await $.session.version().catch(() => undefined)
      const lines = [
        `pm-runtime doctor`,
        `Claude Code: ${version?.version ?? 'unknown'}`,
        `plan in this session: ${(await s.exists()) ? 'yes' : 'no (pm_init starts one)'}`,
        `tools registered: ${S.toolsRegistered ? 'all' : 'pm_init only'}`,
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
      const id = `D${project.decisions.length + 1}`
      await s.save(project, { ...project, decisions: [...project.decisions, { id, at: now(), text: arg, by: 'human' }] })
      await s.log({ at: now(), kind: 'decision', text: `${id}: ${arg}` })
      await publish($, await s.load())
      return { text: `Recorded ${id}: ${arg}`, context: [`The human recorded decision ${id} themselves: ${arg}`] }
    }
    if (verb === 'answer' && rest.length >= 2) {
      const id = rest[0]!
      const answer = arg.slice(id.length).trim()
      const project = await s.load()
      const q = project.questions.find(x => x.id === id)
      if (!q || q.status !== 'open') return { text: `${id} is not an open question.` }
      const questions = project.questions.map(x => (x.id === id ? { ...x, status: 'answered' as const, answer, answered_at: now() } : x))
      await s.save(project, { ...project, questions })
      await s.log({ at: now(), kind: 'answer', text: `${id}: ${answer}` })
      await publish($, await s.load())
      return { text: `Answered ${id}.`, context: [`The human answered ${id} (${q.text}): ${answer}`] }
    }
    return { text: renderBrief(await s.load()) }
  })
}
