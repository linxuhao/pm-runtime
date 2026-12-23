// The Codex hooks → the core. Codex runs one process per hook event (dist/hook.mjs), so each
// handler opens the session's files under its lock (session.ts), does one thing, and answers
// what Codex reads from stdout: context for the model, or a PreToolUse decision.

import {
  afterCompaction, countTurn, dispatchNode, isDriverWake, promptContext, recordDispatch, recordReport, rememberEarly, roundLines, turnNudges,
} from '../src/hooks'
import { TIME_RULE } from '../src/method'
import { renderBrief, renderPmContext } from '../src/render'
import { contextTimeLine, STAMP_EVERY_MS, timeLine } from '../src/time'
import {
  childRole, CODEX_TERMS, EDIT_TOOLS, METHOD, PM_TOOL, PROPOSAL_DENIAL, REVIEWER_TEXT, SPAWN_TOOL, WORK_TOOLS, WORKER_TEXT,
} from './terms'
import { codexHomeOfRollout, forkSourceOf, rolloutHeader, withSession, type HookState, type Session } from './session'

/** What Codex sends a hook on stdin (the fields this adapter reads). */
export type HookInput = {
  session_id: string
  hook_event_name: string
  transcript_path?: string | null
  turn_id?: string
  source?: string
  prompt?: string
  tool_name?: string
  tool_use_id?: string
  tool_input?: any
  tool_response?: any
  /** Set when the event is a subagent's (its thread id); session_id is then the root's. */
  agent_id?: string
  agent_type?: string
  last_assistant_message?: string | null
}

export type HookEnv = {
  /** The books' directory: $PLUGIN_DATA/sessions. */
  dir: string
  clock: () => number
  /** The human's IANA zone; the host's when empty. */
  timeZone: string
  /** Edits and commands in one turn of the main session that earn the dispatch nudge. */
  nudgeCalls: number
}

export type HookOutput = Record<string, unknown>

/** A fork's line when its books came from the thread it was forked from. */
export const FORK_LINE = '[pm] This session is a fork: its books are the plan as it stood where it was forked.'

/** SessionStart and UserPromptSubmit may carry the whole brief and the method: Codex spills context past its token limit to a file. */
export const CONTEXT_LIMIT = 20_000

const context = (event: string, parts: (string | undefined)[]): HookOutput | undefined => {
  const text = parts.filter(Boolean).join('\n\n')
  return text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : undefined
}

const iso = (env: HookEnv) => new Date(env.clock()).toISOString()

const stamp = (state: HookState, env: HookEnv): string => {
  state.lastStampAt = env.clock()
  return timeLine(state.lastStampAt, env.timeZone)
}

/** The turn's counts, started over when a new turn's event comes. */
const turnOf = (state: HookState, turnId: string | undefined): HookState['turn'] => {
  if (turnId && state.turn.id !== turnId) state.turn = { id: turnId, work: 0, edits: 0, logged: false, dispatched: false, lined: false }
  return state.turn
}

/** A spawn's text: its message, or the text items of a spawn sent as items. */
const spawnText = (input: any): string =>
  typeof input?.message === 'string'
    ? input.message
    : Array.isArray(input?.items) ? input.items.map((i: any) => (typeof i?.text === 'string' ? i.text : '')).join('\n') : ''

/**
 * The spawn's input with text appended to its message (or as one more text item), in a fresh
 * context: a worker that inherits the PM's thread (fork_context) reads the method and the [pm]
 * lines as its own, and acts as the PM (seen live: it dispatched workers of its own).
 */
const withAppended = (input: any, text: string): any => {
  if (typeof input?.message === 'string' || !Array.isArray(input?.items)) return { ...input, fork_context: false, message: `${input?.message ?? ''}\n\n${text}` }
  return { ...input, fork_context: false, items: [...input.items, { type: 'text', text }] }
}

/** What a tool response says, whether Codex hands it over as an object or as JSON text. */
const parsed = (v: unknown): any => {
  if (typeof v !== 'string') return v
  try {
    return JSON.parse(v)
  } catch {
    return v
  }
}

/** Where a fork's books come from: its rollout's first line names the source and the cut. */
const forkFrom = (input: HookInput) => async () => {
  const path = input.transcript_path
  const home = path ? codexHomeOfRollout(path) : undefined
  if (!path || !home) return undefined
  const header = await rolloutHeader(path)
  return header?.forkedFrom && header.ordinal !== undefined ? forkSourceOf(home, header.forkedFrom, header.ordinal) : undefined
}

const open = <T>(input: HookInput, env: HookEnv, fn: (s: Session) => Promise<T>) =>
  withSession(env.dir, input.session_id, fn, { clock: env.clock, fork: forkFrom(input) })

/** One hook event. Answers what goes to stdout, or undefined for nothing. */
export const handle = async (input: HookInput, env: HookEnv): Promise<HookOutput | undefined> => {
  const child = Boolean(input.agent_id)
  switch (input.hook_event_name) {
    case 'SessionStart':
      return child ? undefined : sessionStart(input, env)
    case 'UserPromptSubmit':
      // A subagent's first message is its brief, not the human's words.
      return child ? undefined : userPrompt(input, env)
    case 'PreToolUse':
      return child ? undefined : preToolUse(input, env)
    case 'PostToolUse':
      return child ? undefined : postToolUse(input, env)
    case 'SubagentStop':
      return subagentStop(input, env)
    case 'Stop':
      return child ? undefined : stop(input, env)
    default:
      return undefined
  }
}

// ---- SessionStart: the time rule and the method, the brief on a resume or after a compaction ----

const sessionStart = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    s.state.hookAt = iso(env)
    const source = input.source ?? 'startup'
    const plan = await s.store.exists()
    // A new context window (a new thread, or a compacted one) holds neither rule nor method.
    const fresh = source !== 'resume' && source !== 'fork'
    const parts = [fresh ? TIME_RULE : undefined]
    if (plan && fresh) parts.push(METHOD)
    if (plan && source === 'compact') parts.push(await afterCompaction(s.store))
    else if (plan && source !== 'fork') parts.push(renderBrief(await s.store.load(), (await s.store.runtime()).dispatches))
    if (source === 'fork' && s.journal.forkedFrom) parts.push(s.journal.lost ? `[pm] This session is a fork; ${s.journal.lost}.` : plan ? FORK_LINE : undefined)
    return context('SessionStart', parts)
  })

// ---- UserPromptSubmit: [time], and the [pm] lines (after the brief when it is due) ----

const userPrompt = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    s.state.hookAt = iso(env)
    turnOf(s.state, input.turn_id).lined = true
    const time = stamp(s.state, env)
    const text = input.prompt ?? ''
    const plan = await s.store.exists()
    // A letter comes in as a prompt like any other: its words are not the human's, so none are kept.
    if (isDriverWake(text)) return context('UserPromptSubmit', [time, plan ? await roundLines(s.store, s.state, true) : undefined])
    if (!plan) {
      rememberEarly(s.state, text, iso(env))
      return context('UserPromptSubmit', [time])
    }
    const block = await promptContext(s.store, s.state, { text, now: iso(env), fresh: false })
    return context('UserPromptSubmit', [time, block])
  })

// ---- PreToolUse: the refusal after a proposal (D10), and a worker's <pm-context> ----

const preToolUse = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    const name = input.tool_name ?? ''
    if (s.state.proposedTurn && s.state.proposedTurn === input.turn_id) {
      // Completing the goal goes with the proposal in one reply (D7): the only call that still runs.
      const completesGoal = name === 'update_goal' && parsed(input.tool_input)?.status === 'complete'
      if (!completesGoal) {
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PROPOSAL_DENIAL } }
      }
    }
    if (name !== SPAWN_TOOL || !input.tool_use_id || !(await s.store.exists())) return undefined
    const toolInput = parsed(input.tool_input) ?? {}
    const message = spawnText(toolInput)
    const role = childRole(message)
    // Only a spawn that names its node is ours: the model's own exploration agents move nothing.
    if (!role) return undefined
    const project = await s.store.load()
    const named = project.plan.nodes.some(n => n.id === role.named) ? role.named : undefined
    const node = role.kind === 'worker' ? dispatchNode(project, message) : named ?? project.focus.at(-1)?.node
    const description = message.split('\n').find(l => l.trim() && !childRole(l))?.trim().slice(0, 120) || '(no description)'
    s.state.spawns[input.tool_use_id] = { node, kind: role.kind, description }
    const added = `${role.kind === 'worker' ? WORKER_TEXT : REVIEWER_TEXT}\n\n${renderPmContext(project, node, contextTimeLine(env.clock(), env.timeZone))}`
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: withAppended(toolInput, added) } }
  })

// ---- PostToolUse: the turn's counts, a spawn's agent, a goal round's [pm] lines, a newer [time] ----

const postToolUse = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    const name = input.tool_name ?? ''
    const turn = turnOf(s.state, input.turn_id)
    const pm = PM_TOOL.exec(name)?.[1]
    if (WORK_TOOLS.has(name)) turn.work += 1
    if (EDIT_TOOLS.has(name)) turn.edits += 1
    if (pm === 'pm_log' || pm === 'pm_done') turn.logged = true
    if (name === SPAWN_TOOL) turn.dispatched = true
    const plan = await s.store.exists()
    const spawn = input.tool_use_id ? s.state.spawns[input.tool_use_id] : undefined
    if (spawn && input.tool_use_id) {
      delete s.state.spawns[input.tool_use_id]
      const agentId = parsed(input.tool_response)?.agent_id
      if (plan && typeof agentId === 'string') {
        await recordDispatch(s.store, { agentId, toolUseId: input.tool_use_id, node: spawn.node, kind: spawn.kind, description: spawn.description }, iso(env))
        // A child that answered before its spawn was bound: its report counts now.
        const early = s.state.reports[agentId]
        if (early) {
          delete s.state.reports[agentId]
          const nudge = await recordReport(s.store, { agentId, kind: spawn.kind, status: 'completed', text: early.text }, { now: iso(env) })
          if (nudge) s.state.nudges.push(nudge)
        }
      }
    }
    const parts: string[] = []
    // A turn no prompt started (a /goal round) gets its [pm] lines with its first tool result.
    if (plan && !turn.lined && pm !== 'pm_init') {
      parts.push(await roundLines(s.store, s.state))
    }
    turn.lined = true
    if (env.clock() - s.state.lastStampAt >= STAMP_EVERY_MS) parts.push(stamp(s.state, env))
    return context('PostToolUse', parts)
  })

// ---- SubagentStop: a worker's or reviewer's report moves its node to review ----

/** Reports waiting for their spawn to be bound: a few, for minutes (one binds within seconds or never). */
export const REPORTS_KEPT = 10
export const REPORT_WAIT_MS = 10 * 60_000

const keepReport = (state: HookState, agentId: string, text: string, now: number): void => {
  const kept = Object.entries(state.reports).filter(([, r]) => now - (r.at ?? 0) < REPORT_WAIT_MS)
  state.reports = Object.fromEntries([...kept, [agentId, { text, at: now }] as const].slice(-REPORTS_KEPT))
}

const subagentStop = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    const agentId = input.agent_id
    if (!agentId || !(await s.store.exists())) return undefined
    const text = (input.last_assistant_message ?? '').trim()
    const rt = await s.store.runtime()
    if (!rt.dispatches[agentId] && rt.served[agentId]) {
      // It reported before and ran again (the PM sent it more work): it still serves its node.
      await recordDispatch(s.store, { agentId, kind: rt.kinds[agentId] ?? 'worker', description: 'ran again' }, iso(env))
    } else if (!rt.dispatches[agentId]) {
      // Its spawn is not bound yet (PostToolUse comes after a child that answered at once).
      if (Object.keys(s.state.spawns).length) keepReport(s.state, agentId, text, env.clock())
      return undefined
    }
    const kind = (await s.store.runtime()).kinds[agentId] ?? 'worker'
    const nudge = await recordReport(s.store, { agentId, kind, status: text ? 'completed' : 'ended without a report', text }, { now: iso(env) })
    if (nudge) s.state.nudges.push(nudge)
    return undefined
  })

// ---- Stop: the end-of-turn check, nudges for the next prompt, never a block ----

const stop = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    if (!(await s.store.exists())) return undefined
    const turn = turnOf(s.state, input.turn_id)
    await countTurn(s.store, turn.logged)
    s.state.nudges.push(...(await turnNudges(s.store, turn, env.nudgeCalls, CODEX_TERMS)))
    return undefined
  })
