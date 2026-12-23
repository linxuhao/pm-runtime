// Antigravity hooks → the core. Antigravity runs one process per hook event (dist/hook.mjs), so
// each handler opens the root session's files under its lock (session.ts), does one thing, and
// writes strict camelCase protojson to stdout.

import {
  afterCompaction, countTurn, dispatchNode, promptContext, recordDispatch, recordReport, rememberEarly, roundLines, turnNudges,
} from '../src/hooks'
import { TIME_RULE } from '../src/method'
import { renderBrief, renderPmContext } from '../src/render'
import { contextTimeLine, STAMP_EVERY_MS, timeLine } from '../src/time'
import {
  AGY_TERMS, EDIT_TOOLS, METHOD, pmToolName, PROPOSAL_DENIAL, REFUSAL, REVIEWER_TEXT, SEND_MESSAGE_TOOL, SPAWN_TOOL,
  spawnRole, WORK_TOOLS, WORKER_TEXT,
} from './terms'
import { lastAssistantText, scanTranscript, withSession, type HookState, type Session, type SpawnRecord } from './session'

/** What Antigravity sends a hook on stdin (camelCase protojson). */
export type HookInput = {
  hookEventName: string
  conversationId: string
  /** Top-level conversation ID. Differs from conversationId inside a subagent. */
  rootConversationId?: string
  workspacePaths?: string[]
  transcriptPath?: string
  artifactDirectoryPath?: string
  modelName?: string
  lastUserInput?: string
  cwd?: string
  /** PreInvocation / PostInvocation */
  invocationNum?: number
  initialNumSteps?: number
  /** PreToolUse / PostToolUse */
  stepIdx?: number
  toolCall?: {
    id?: string
    name?: string
    args?: Record<string, any>
  }
  result?: string
  error?: string
  /** Stop */
  executionNum?: number
  terminationReason?: string
  fullyIdle?: boolean
  continuationActive?: boolean
}

export type HookEnv = {
  /** The books' directory: <dataDir>/sessions. */
  dir: string
  clock: () => number
  /** The human's IANA zone; the host's when empty. */
  timeZone: string
  /** Edits and commands in one turn of the main session that earn the dispatch nudge. */
  nudgeCalls: number
}

export type HookOutput = Record<string, unknown>

const inject = (parts: (string | undefined)[]): HookOutput => {
  const text = parts.filter(Boolean).join('\n\n')
  return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {}
}

const iso = (env: HookEnv) => new Date(env.clock()).toISOString()

const stamp = (state: HookState, env: HookEnv): string => {
  state.lastStampAt = env.clock()
  return timeLine(state.lastStampAt, env.timeZone)
}

/** Extracts spawned subagent conversation IDs from invoke_subagent's PostToolUse result text. */
export const parseSpawnedIds = (resultText: string | undefined): string[] => {
  if (!resultText) return []
  const ids: string[] = []
  for (const m of resultText.matchAll(/"conversationId"\s*:\s*"([^"]+)"/g)) {
    if (m[1]) ids.push(m[1])
  }
  return ids
}

const descriptionOf = (prompt: string, role?: string): string => {
  const first = prompt.split('\n').find(l => l.trim() && !/^\s*(?:node|review):\s*n\d+\b/i.test(l))?.trim()
  return (first || role || '(no description)').slice(0, 120)
}

const sessionIdOf = (input: HookInput): string => input.rootConversationId || input.conversationId
const isChildOf = (input: HookInput): boolean =>
  Boolean(input.rootConversationId && input.conversationId && input.rootConversationId !== input.conversationId)

const open = <T>(input: HookInput, env: HookEnv, fn: (s: Session) => Promise<T>) =>
  withSession(env.dir, sessionIdOf(input), fn, { clock: env.clock })

/** One hook event. Always answers a valid Antigravity protojson object. */
export const handle = async (input: HookInput, env: HookEnv): Promise<HookOutput> => {
  const child = isChildOf(input)
  switch (input.hookEventName) {
    case 'SessionStart':
      return child ? {} : sessionStart(input, env)
    case 'PreInvocation':
      return child ? {} : preInvocation(input, env)
    case 'PreToolUse':
      return child ? childPreToolUse(input) : preToolUse(input, env)
    case 'PostToolUse':
      return child ? childPostToolUse(input, env) : postToolUse(input, env)
    case 'Stop':
      return child ? childStop(input, env) : stop(input, env)
    default:
      return {}
  }
}

// ---- SessionStart: the time rule, and the method + brief if books already exist --------

const sessionStart = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    s.state.hookAt = iso(env)
    const plan = await s.store.exists()
    const parts: (string | undefined)[] = [TIME_RULE]
    if (plan) {
      parts.push(METHOD, renderBrief(await s.store.load(), (await s.store.runtime()).dispatches))
      s.state.briefed = true
    }
    return inject(parts)
  })

// ---- PreInvocation: human prompts, wakeups, compaction recovery, and mid-turn [time] ---

const preInvocation = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    s.state.hookAt = iso(env)
    const inv = input.invocationNum ?? 0
    const numSteps = input.initialNumSteps ?? -1
    const plan = await s.store.exists()

    // Scan new transcript steps to distinguish real human prompts from subagent wakeups and
    // detect compaction/checkpoint steps.
    const scanned = await scanTranscript(input.transcriptPath, s.state.lastScannedStep)
    let userPrompts: string[] = []
    let compacted = false
    let isWoken = false
    if (scanned) {
      s.state.lastScannedStep = scanned.maxStep
      userPrompts = scanned.userPrompts
      compacted = scanned.compacted
      isWoken = scanned.isWoken
    } else if (inv === 0 && input.lastUserInput && (input.lastUserInput !== s.state.lastUserInput || s.state.turn.id === '')) {
      userPrompts = [input.lastUserInput]
    }
    if (numSteps >= 0 && s.state.lastInitialNumSteps >= 0 && numSteps < s.state.lastInitialNumSteps) {
      compacted = true
    }
    if (numSteps >= 0) s.state.lastInitialNumSteps = numSteps
    if (typeof input.lastUserInput === 'string') s.state.lastUserInput = input.lastUserInput

    const parts: (string | undefined)[] = []

    // Compaction happened: re-inject rules + full brief before the very next model call.
    if (compacted && plan) {
      parts.push(TIME_RULE, METHOD, await afterCompaction(s.store))
      s.state.briefed = true
    }

    if (inv === 0) {
      const turnId = numSteps >= 0 ? `s${numSteps}` : `t${env.clock()}`
      s.state.turn = { id: turnId, work: 0, edits: 0, logged: false, dispatched: false, lined: true }
      s.state.proposedTurn = undefined

      if (userPrompts.length) {
        const now = iso(env)
        const time = stamp(s.state, env)
        if (!plan) {
          for (const text of userPrompts) rememberEarly(s.state, text, now)
          parts.push(time)
        } else {
          // Record any earlier prompts in the batch first, then render context on the newest.
          for (const text of userPrompts.slice(0, -1)) await s.store.rememberPrompt(text, now)
          const fresh = !s.state.briefed
          const block = await promptContext(s.store, s.state, { text: userPrompts.at(-1)!, now, fresh })
          s.state.briefed = true
          parts.push(time, block)
        }
      } else {
        // Wakeup from a letter, a subagent/background task or /goal continuation: no new human prompt.
        if (env.clock() - s.state.lastStampAt >= STAMP_EVERY_MS) parts.push(stamp(s.state, env))
        if (plan) parts.push(await roundLines(s.store, s.state, isWoken))
      }
      return inject(parts)
    }

    // Follow-up model call within the same turn: only refresh [time] once a minute has passed.
    if (env.clock() - s.state.lastStampAt >= STAMP_EVERY_MS) parts.push(stamp(s.state, env))
    return inject(parts)
  })

// ---- PreToolUse: subagent pm_* refusal, pm_end proposal gate, and <pm-context> ---------

const childPreToolUse = (input: HookInput): HookOutput => {
  const name = input.toolCall?.name ?? ''
  if (pmToolName(name, input.toolCall?.args)) {
    return { decision: 'deny', reason: REFUSAL }
  }
  return {}
}

const preToolUse = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    const tc = input.toolCall
    const name = tc?.name ?? ''
    if (s.state.proposedTurn && s.state.proposedTurn === s.state.turn.id) {
      return { decision: 'deny', reason: PROPOSAL_DENIAL }
    }
    if (name !== SPAWN_TOOL || !tc?.id || !(await s.store.exists())) return {}
    const args = tc.args ?? {}
    const project = await s.store.load()
    const time = contextTimeLine(env.clock(), env.timeZone)

    // Single subagent call: { TypeName, Role, Prompt, ... }
    if (typeof args.Prompt === 'string') {
      const role = spawnRole(args.TypeName, args.Prompt)
      if (!role) return {}
      const named = role.named && project.plan.nodes.some(n => n.id === role.named) ? role.named : undefined
      const node = role.kind === 'worker' ? dispatchNode(project, args.Prompt) : named ?? project.focus.at(-1)?.node
      const record: SpawnRecord = { node, kind: role.kind, description: descriptionOf(args.Prompt, args.Role) }
      s.state.spawns[tc.id] = [record]
      const ctxBlock = renderPmContext(project, node, time)
      const added = role.bundledAgent
        ? ctxBlock
        : `${role.kind === 'worker' ? WORKER_TEXT : REVIEWER_TEXT}\n\n${ctxBlock}`
      return { decision: 'allow', overwrite: { Prompt: `${args.Prompt}\n\n${added}` } }
    }

    // Batch subagent call: { Subagents: [{ TypeName, Role, Prompt, ... }, ...] }
    if (Array.isArray(args.Subagents)) {
      const records: SpawnRecord[] = []
      let changed = false
      const updated = args.Subagents.map((spec: any) => {
        if (!spec || typeof spec.Prompt !== 'string') return spec
        const role = spawnRole(spec.TypeName, spec.Prompt)
        if (!role) return spec
        changed = true
        const named = role.named && project.plan.nodes.some(n => n.id === role.named) ? role.named : undefined
        const node = role.kind === 'worker' ? dispatchNode(project, spec.Prompt) : named ?? project.focus.at(-1)?.node
        records.push({ node, kind: role.kind, description: descriptionOf(spec.Prompt, spec.Role) })
        const ctxBlock = renderPmContext(project, node, time)
        const added = role.bundledAgent
          ? ctxBlock
          : `${role.kind === 'worker' ? WORKER_TEXT : REVIEWER_TEXT}\n\n${ctxBlock}`
        return { ...spec, Prompt: `${spec.Prompt}\n\n${added}` }
      })
      if (!changed) return {}
      s.state.spawns[tc.id] = records
      return { decision: 'allow', overwrite: { Subagents: updated } }
    }

    return {}
  })

// ---- PostToolUse: turn counters, spawn binding, and subagent send_message capture ------

const childPostToolUse = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    const tc = input.toolCall
    if (tc?.name === SEND_MESSAGE_TOOL && tc.args?.Recipient === sessionIdOf(input) && typeof tc.args?.Message === 'string') {
      s.state.childMessages[input.conversationId] = tc.args.Message.trim()
    }
    return {}
  })

const postToolUse = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    const tc = input.toolCall
    const name = tc?.name ?? ''
    const turn = s.state.turn
    const pm = pmToolName(name, tc?.args)
    if (WORK_TOOLS.has(name)) turn.work += 1
    if (EDIT_TOOLS.has(name)) turn.edits += 1
    if (pm === 'pm_log' || pm === 'pm_done') turn.logged = true
    if (name === SPAWN_TOOL) turn.dispatched = true

    const plan = await s.store.exists()
    const spawns = tc?.id ? s.state.spawns[tc.id] : undefined
    if (spawns && tc?.id) {
      delete s.state.spawns[tc.id]
      const agentIds = parseSpawnedIds(input.result)
      if (plan && agentIds.length) {
        const count = Math.min(spawns.length, agentIds.length)
        for (let i = 0; i < count; i += 1) {
          const spawn = spawns[i]!
          const agentId = agentIds[i]!
          await recordDispatch(
            s.store,
            { agentId, toolUseId: tc.id, node: spawn.node, kind: spawn.kind, description: spawn.description },
            iso(env),
          )
          const early = s.state.reports[agentId]
          if (early) {
            delete s.state.reports[agentId]
            const nudge = await recordReport(
              s.store,
              { agentId, kind: spawn.kind, status: early.status, text: early.text },
              { now: iso(env) },
            )
            if (nudge) s.state.nudges.push(nudge)
          }
        }
      }
    }
    return {}
  })

// ---- Stop: subagent report recording, and main-session end-of-turn nudges --------------

export const REPORTS_KEPT = 10
export const REPORT_WAIT_MS = 10 * 60_000

const keepReport = (state: HookState, agentId: string, text: string, status: string, now: number): void => {
  const kept = Object.entries(state.reports).filter(([, r]) => now - (r.at ?? 0) < REPORT_WAIT_MS)
  state.reports = Object.fromEntries([...kept, [agentId, { text, status, at: now }] as const].slice(-REPORTS_KEPT))
}

const childStop = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    const agentId = input.conversationId
    if (!agentId || !(await s.store.exists())) return {}
    // Ignore intermediate pauses while the subagent itself still has background work running.
    if (input.fullyIdle === false) return {}
    const sent = s.state.childMessages[agentId]
    delete s.state.childMessages[agentId]
    const text = (sent || (await lastAssistantText(input.transcriptPath))).trim()
    const reason = input.terminationReason ?? ''
    const status = reason === 'ERROR'
      ? 'failed'
      : reason === 'USER_CANCELED'
        ? 'stopped'
        : text ? 'completed' : 'ended without a report'
    const rt = await s.store.runtime()
    if (!rt.dispatches[agentId] && rt.served[agentId]) {
      await recordDispatch(s.store, { agentId, kind: rt.kinds[agentId] ?? 'worker', description: 'ran again' }, iso(env))
    } else if (!rt.dispatches[agentId]) {
      if (Object.keys(s.state.spawns).length) keepReport(s.state, agentId, text, status, env.clock())
      return {}
    }
    const kind = (await s.store.runtime()).kinds[agentId] ?? 'worker'
    const nudge = await recordReport(s.store, { agentId, kind, status, text }, { now: iso(env) })
    if (nudge) s.state.nudges.push(nudge)
    return {}
  })

const stop = (input: HookInput, env: HookEnv) =>
  open(input, env, async s => {
    if (!(await s.store.exists())) return {}
    const turn = s.state.turn
    if (!turn.id || s.state.lastCountedTurnId === turn.id) return {}
    s.state.lastCountedTurnId = turn.id
    await countTurn(s.store, turn.logged)
    s.state.nudges.push(...(await turnNudges(s.store, turn, env.nudgeCalls, AGY_TERMS)))
    return {}
  })
