// The DSH adapter: DSH's hooks → the core. Each method below is one hook; index.ts wires them
// to the cordis context. The rules live in src/ (the vendored core); this file only says
// where DSH keeps what, and when.

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  calledNode, compactionBrief, countCompaction, countCompactionBrief, countTurn, dispatchNode, freshPending, promptContext, recordDispatch,
  recordReport, rememberEarly, rememberWords, roundLines, runCommand, runPmTool, turnNudges, workerCompactionContext, type Pending, type TurnCounts,
} from '../src/hooks'
import { methodText, reflow, TIME_RULE } from '../src/method'
import { PmError } from '../src/model'
import { renderPmContext } from '../src/render'
import { Store } from '../src/store'
import { contextTimeLine, formatTime, resolveZone, STAMP_EVERY_MS, timeLine } from '../src/time'
import { INIT_SPEC, SPECS, type ToolName } from '../src/tools'
import { forkSource, Journal, pointerOf, type JournalOptions, type Pointer } from './journal'
import { childRole, DSH_TERMS, EDIT_TOOLS, REVIEWER_TEXT, SUBAGENT_TOOLS, WORK_TOOLS, WORKER_TEXT } from './terms'

/** The method in DSH's words, rewrapped around them: the same text on every request once a plan exists. */
export const METHOD = reflow(methodText(DSH_TERMS))
/** The source kind of every message this plugin adds. */
export const SOURCE_KIND = 'pm-runtime'
export const REFUSAL = 'the pm_* tools belong to the PM session; put what you found, and any proposal, in your report'
/** The system-prompt sections go late, after DSH's own tool sections. */
export const SECTION_ORDER = 9500

// ---- the parts of DSH this adapter touches, as it uses them ----------------------------

export type DshEvent = { type: string; seq: number; data?: any }
export type DshSession = {
  readonly id: string
  readonly header: { origin?: string; parentSession?: string; isSeeded?: boolean }
  readonly inheritedEventCount?: number
  readonly seq: number
  snapshotEvents(from?: number, to?: number): readonly DshEvent[]
  append?(type: string, data: unknown, options?: unknown): unknown
}
export type DshMessage = { readonly id: string; readonly role: 'user'; readonly content: readonly { type: string; text?: string }[]; readonly source?: any }
export type DshAgent = { readonly id: string; readonly session: DshSession; readonly ctx?: any; inject?(m: DshMessage): void }
export type GoalView = { id: string; revision: number; phase: string }
export type Goals = { get(agent: DshAgent): GoalView | undefined; pause(agent: DshAgent, ref: { id: string; revision: number }): unknown }
type Decision = { kind: string; messages?: DshMessage[] }

export type Config = {
  /** [time] lines and the time rule; off when a profile mounts dsh-time-context instead. */
  timestamps?: boolean
  /** The human's IANA zone; the host's when empty. */
  timezone?: string
  /** Edits and commands in one turn of the main session that earn the dispatch nudge. */
  dispatch_nudge_calls?: number
  /** Where the books are kept; default $DSH_HOME/pm-runtime/sessions (~/.dsh when unset). */
  stateDir?: string
}

/** A fork's first [pm] message when it has nothing else to say: it carries the pointer to its own books. */
export const FORK_LINE = '[pm] This session is a fork: its books are the plan as it stood where it was forked.'

export const stateDirOf = (config: Config, env: Record<string, string | undefined> = process.env): string =>
  config.stateDir?.trim() || join(env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'pm-runtime', 'sessions')

const deepFreeze = <T>(v: T): T => {
  if (v && typeof v === 'object') {
    for (const x of Object.values(v)) deepFreeze(x)
    Object.freeze(v)
  }
  return v
}

/** A user-role message as DSH's createUserMessage makes it: a fresh id, frozen. */
export const userMessage = (text: string, source: Record<string, unknown>): DshMessage =>
  deepFreeze({ id: randomUUID(), role: 'user' as const, content: [{ type: 'text', text }], source: structuredClone(source) })

const textOf = (m: DshMessage): string => m.content.map(b => (b.type === 'text' ? b.text ?? '' : '')).join('\n')
export const isChild = (s: DshSession): boolean => s.header.origin === 'subagent'
/**
 * The objective a DSH /goal sets: "/goal <objective>" or "/goal edit <objective>". None for a bare
 * /goal (show) or a control word (clear, pause, resume) filling the whole input, as dsh-command-goal parses it.
 */
const goalObjective = (args: string): string | undefined => {
  const input = args.trim()
  if (/^(clear|pause|resume|edit)?$/i.test(input)) return undefined
  return /^edit\s/i.test(input) ? input.slice(4).trim() : input
}

/** Messages that are input to the main session (beside the human's): a goal round, a child's settlement or message. */
const INPUT_KINDS = new Set(['user', 'goal', 'subagent-settled', 'agent-message'])

/**
 * Whether a message of another plugin's opened the turn (a letter). Only what the turn took from the
 * inbox counts: a plugin may also add a message of its own to a step that something else brought.
 */
const isWoken = (payload: { messages?: readonly DshMessage[]; step?: number }): boolean => {
  const kinds = (payload.messages ?? []).map(m => m.source?.kind ?? 'user').filter(k => k !== SOURCE_KIND)
  return payload.step === 1 && kinds.length > 0 && !kinds.some(k => INPUT_KINDS.has(k))
}

/** One root session's books and what the hooks keep for it in memory. */
export class Books {
  readonly session: DshSession
  readonly journal: Journal
  readonly store: Store
  readonly pending: Pending = freshPending()
  readonly turn: TurnCounts = { work: 0, edits: 0, logged: false, dispatched: false }
  /** The tail of the queue every read-modify-write of the books runs on. */
  chain: Promise<unknown> = Promise.resolve()
  lastStampAt = 0
  /** The seq of the last successful compaction (0: none), and the one the last brief was for. */
  epoch = 0
  briefedEpoch: number | undefined
  /** A brief built for this epoch and on its way into the log. */
  queuedEpoch: number | undefined
  /** Whether this session's events carry a pointer to its own books (a fork's first step writes one). */
  pointed = false
  /** A pm_end proposal in this turn: an active goal is paused when the turn stops. */
  pauseGoalAtStop = false
  /** Children seen, and children that compacted. */
  readonly checked = new Set<string>()
  readonly compactedChildren = new Set<string>()
  /** Recent subagent tool calls, to pair a child with the call that started it. */
  spawns: { callId: string; prompt: string; description: string }[] = []

  constructor(session: DshSession, journal: Journal) {
    this.session = session
    this.journal = journal
    this.store = new Store(journal)
    for (const e of session.snapshotEvents()) this.observe(e)
  }

  get id(): string {
    return this.session.id
  }

  /** Whether a plan is in force, read synchronously for the system prompt. */
  hasPlan(): boolean {
    const p = this.journal.peek('project') as { ended?: unknown } | null | undefined
    return p != null && !p.ended
  }

  pointer(): Pointer {
    return this.journal.pointer()
  }

  /**
   * Runs writes one after another: a report can arrive between a tool's load and its save.
   * Never nest. at: the event the writes belong to, when a hook writes for one; else they
   * belong to the event that follows them.
   */
  serial<T>(fn: () => Promise<T>, at?: number): Promise<T> {
    const step = async () => {
      this.journal.pin = at
      try {
        return await fn()
      } finally {
        this.journal.pin = undefined
      }
    }
    const run = this.chain.then(step, step)
    this.chain = run.catch(() => undefined)
    return run
  }

  observe(e: DshEvent): void {
    if (pointerOf(e)?.pmSession === this.id) this.pointed = true
    if (e.type === 'compaction/end' && !e.data?.error) this.epoch = e.seq
    if (e.type === 'user/message' && e.data?.source?.kind === SOURCE_KIND && typeof e.data.source.pmEpoch === 'number') {
      this.briefedEpoch = e.data.source.pmEpoch
    }
  }

  takeSpawn(brief: string): { callId: string; description: string } | undefined {
    const i = this.spawns.findIndex(s => s.prompt && brief.includes(s.prompt.trim().slice(0, 400)))
    return i < 0 ? undefined : this.spawns.splice(i, 1)[0]
  }
}

export type Deps = {
  config?: Config
  /** The goal service, when the profile mounts dsh-goal. */
  goals?: () => Goals | undefined
  warn?: (line: string) => void
  /** The clock; tests set it. */
  clock?: () => number
  /** When a journal is rewritten as a snapshot, and how many replaced ones are kept; tests set them. */
  journal?: JournalOptions
}

export class PmRuntime {
  readonly dir: string
  readonly stamps: boolean
  readonly timeZone: string
  readonly nudgeCalls: number
  readonly books = new Map<string, Books>()
  readonly fired: Record<string, number> = {}
  /** The last hook failures, kept for /pm doctor: a failing hook is swallowed so the step goes on. */
  readonly failures: string[] = []
  private readonly deps: Deps
  private readonly opening = new Map<string, Promise<Books>>()

  constructor(deps: Deps = {}) {
    const config = deps.config ?? {}
    this.deps = deps
    this.dir = stateDirOf(config)
    this.stamps = config.timestamps !== false
    this.timeZone = typeof config.timezone === 'string' ? config.timezone.trim() : ''
    this.nudgeCalls = Number(config.dispatch_nudge_calls ?? 8) || 8
  }

  private now(): number {
    return this.deps.clock?.() ?? Date.now()
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }

  private count(name: string): void {
    this.fired[name] = (this.fired[name] ?? 0) + 1
  }

  private warn(where: string, error: unknown): void {
    const line = `${where}: ${String((error as Error)?.message ?? error).slice(0, 300)}`
    this.failures.splice(0, Math.max(0, this.failures.length - 4))
    this.failures.push(`${this.iso().slice(0, 16)} ${line}`)
    this.deps.warn?.(`pm-runtime: ${where}: ${String((error as Error)?.stack ?? error).slice(0, 600)}`)
  }

  private stampAt(books: Books, ms: number): string {
    books.lastStampAt = ms
    return timeLine(ms, this.timeZone)
  }

  /** The time line a worker's <pm-context> carries, in the PM's zone; none when the time lines are off. */
  private contextTime(): string | undefined {
    return this.stamps ? contextTimeLine(this.now(), this.timeZone) : undefined
  }

  /** The books of a root session: its journal, or for a fork, its source's up to the cut. */
  open(session: DshSession): Promise<Books> {
    const live = this.books.get(session.id)
    if (live && live.session === session) return Promise.resolve(live)
    const pending = this.opening.get(session.id)
    if (pending) return pending
    const cut = session.header.isSeeded ? session.inheritedEventCount ?? 0 : 0
    const from = cut > 0 ? forkSource(session.snapshotEvents(0, cut), cut) : undefined
    const opened = Journal.open(this.dir, session.id, () => session.seq, from, this.deps.journal).then(journal => {
      const books = new Books(session, journal)
      this.books.set(session.id, books)
      this.opening.delete(session.id)
      if (journal.forkedFrom) this.count('fork')
      if (journal.lost) this.warn('fork', new Error(journal.lost))
      return books
    })
    opened.catch(() => this.opening.delete(session.id))
    this.opening.set(session.id, opened)
    return opened
  }

  // ---- agent/created: the root agent gets the tools and the sections ------------------------

  async agentCreated(agent: DshAgent): Promise<void> {
    if (isChild(agent.session)) return
    this.count('agent/created')
    const session = agent.session
    try {
      const scope = agent.ctx
      if (scope) {
        // All of them now, so the tool list never changes mid-session; the others refuse until pm_init.
        for (const spec of [INIT_SPEC, ...SPECS]) scope.tools.register(this.toolDefinition(spec))
        if (this.stamps) scope.systemPrompt.section({ name: 'pm-runtime:time', order: SECTION_ORDER, interpolate: false, text: TIME_RULE })
        // Static text while a plan exists: the system prompt changes only when one starts or ends.
        scope.systemPrompt.section({
          name: 'pm-runtime:method', order: SECTION_ORDER + 1, interpolate: false,
          text: () => (this.books.get(session.id)?.hasPlan() ? METHOD : ''),
        })
      }
      // The books open after the tools are in place: a failure here leaves tools that say why.
      await this.open(session)
    } catch (error) {
      this.warn('agent created', error)
    }
  }

  toolDefinition(spec: { name: ToolName; description: string; inputSchema: Record<string, unknown> }) {
    return {
      name: spec.name,
      description: spec.description,
      parameters: spec.inputSchema,
      output: {
        // The text goes to the model; the pointer rides in the result's meta, so a fork finds the books.
        schema: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            pm: { type: 'object', properties: { pmSession: { type: 'string' } }, required: ['pmSession'] },
          },
          required: ['text'],
        },
        render: (_args: unknown, value: any) => [{ type: 'text', text: String(value?.text ?? '') }],
        presentationMeta: (_args: unknown, value: any) => value?.pm ?? null,
      },
      execute: (args: unknown, exec: any) => this.runPm(spec.name, args, exec),
    }
  }

  /** A pm_* call. Throws an Error the model reads for a refusal. */
  async runPm(name: ToolName, args: unknown, exec: { agent?: DshAgent; concludeTurn?: () => void }): Promise<{ text: string; pm: Pointer }> {
    const agent = exec.agent
    // The books are the PM's. A subagent is not offered these tools; this refuses one that calls anyway.
    if (!agent || isChild(agent.session)) throw new Error(REFUSAL)
    this.count(`tool:${name}`)
    const books = await this.open(agent.session)
    const input = structuredClone((args ?? {}) as Record<string, unknown>)
    if (name === 'pm_log' || name === 'pm_done') books.turn.logged = true
    let text: string
    try {
      text = await books.serial(async () => runPmTool(name, input, {
        store: books.store,
        now: this.iso(),
        workers: name === 'pm_status' ? (await books.store.runtime()).dispatches : undefined,
        pending: books.pending,
      }))
    } catch (error) {
      if (error instanceof PmError) throw new Error(error.message)
      throw error
    }
    if (name === 'pm_init') text = `${text}\n\n${METHOD}`
    // The result's meta carries the pointer into this session's events.
    books.pointed = true
    // A proposal to end waits for the human: the turn ends, and an active goal stops sending
    // the model back (paused, so the human can resume it). Paused when the turn stops, not now:
    // the last goal, which also meets the plan's goal, is completed in this same step, and a pause
    // now would change its revision under that completion.
    if (name === 'pm_end' && !input.quote) {
      exec.concludeTurn?.()
      books.pauseGoalAtStop = true
      if (this.goalActive(agent)) {
        text += '\nIf the session\'s goal is still active when this turn ends, it is paused while the human answers; ' +
          'then tell them /goal resume continues it.'
      }
    }
    return { text, pm: books.pointer() }
  }

  goalActive(agent: DshAgent): boolean {
    try {
      return this.deps.goals?.()?.get(agent)?.phase === 'active'
    } catch {
      return false
    }
  }

  /** agent/turn-stopping: after a pm_end proposal, pauses the session's goal if it is still active. */
  turnStopping(payload: { agent: DshAgent }): void {
    const agent = payload.agent
    const books = isChild(agent.session) ? undefined : this.books.get(agent.session.id)
    if (!books?.pauseGoalAtStop) return
    books.pauseGoalAtStop = false
    try {
      const goals = this.deps.goals?.()
      const view = goals?.get(agent)
      if (!goals || view?.phase !== 'active') return
      goals.pause(agent, { id: view.id, revision: view.revision })
      this.count('goal-paused')
    } catch (error) {
      this.warn('goal pause', error)
    }
  }

  // ---- agent/pre-step: [time], the [pm] lines, the brief, and a worker's <pm-context> -----------

  async preStep(payload: { agent: DshAgent; signal?: AbortSignal; messages?: readonly DshMessage[]; step?: number }, next: () => Promise<Decision>): Promise<Decision> {
    const decision = await next()
    if (decision.kind !== 'enter' || payload.signal?.aborted) return decision
    try {
      const add = isChild(payload.agent.session) ? await this.childStep(payload.agent, decision) : await this.rootStep(payload.agent, decision, isWoken(payload))
      return add ? { ...decision, messages: [...(decision.messages ?? []), add] } : decision
    } catch (error) {
      // A failure here never stops the step: it goes on without the [pm] message.
      this.warn('pre-step', error)
      return decision
    }
  }

  private async rootStep(agent: DshAgent, decision: Decision, woken: boolean): Promise<DshMessage | undefined> {
    const books = await this.open(agent.session)
    const messages = (decision.messages ?? []).filter(m => m.source?.kind !== SOURCE_KIND)
    const human = messages.filter(m => (m.source?.kind ?? 'user') === 'user')
    const input = messages.some(m => INPUT_KINDS.has(m.source?.kind ?? 'user'))
    const parts: string[] = []
    let brief: number | undefined
    // Every message the model gets as input carries the time; it is new text, never a rewrite.
    if ((input || woken) && this.stamps) parts.push(this.stampAt(books, this.now()))
    const plan = books.hasPlan()
    // After a compaction the brief comes back at the next step, whatever brought it.
    if (plan && books.epoch > 0 && books.briefedEpoch !== books.epoch && books.queuedEpoch !== books.epoch) {
      // Counted as it goes out with the step's messages.
      parts.push(await books.serial(async () => {
        const text = await compactionBrief(books.store, await books.store.load())
        await countCompactionBrief(books.store)
        return text
      }))
      brief = books.epoch
      this.count('compaction-brief')
    }
    if (human.length) {
      this.count('prompt')
      const texts = human.map(textOf)
      if (!plan) {
        for (const t of texts) rememberEarly(books.pending, t, this.iso())
      } else {
        // The whole brief when this compaction epoch has none yet (a new plan, a session that never had it).
        const fresh = brief === undefined && books.briefedEpoch !== books.epoch && books.queuedEpoch !== books.epoch
        parts.push(await books.serial(async () => {
          for (const t of texts.slice(0, -1)) await books.store.rememberPrompt(t, this.iso())
          return promptContext(books.store, books.pending, { text: texts.at(-1)!, now: this.iso(), fresh })
        }))
        if (fresh) brief = books.epoch
      }
    } else if (plan && messages.some(m => m.source?.kind === 'goal')) {
      // A goal round: the model orients itself from the [pm] lines, as on a human's turn; the brief is the human's.
      parts.push(await books.serial(() => roundLines(books.store, books.pending)))
    } else if (plan && woken) {
      this.count('wake')
      parts.push(await books.serial(() => roundLines(books.store, books.pending, true)))
    }
    // A fork's first step carries a pointer to its own books, so a fork of it finds them.
    if (!parts.length && !books.pointed && books.journal.rev > 0) parts.push(FORK_LINE)
    if (!parts.length) return undefined
    if (brief !== undefined) books.queuedEpoch = brief
    return this.message(books, parts.join('\n'), brief)
  }

  /** A [pm] message: its source carries where the books stood, and for a brief, its epoch. */
  private message(books: Books, text: string, brief?: number): DshMessage {
    books.pointed = true
    return userMessage(text, {
      kind: SOURCE_KIND,
      form: brief === undefined ? 'notice' : 'snapshot',
      summary: text.split('\n')[0]!.slice(0, 200),
      ...books.pointer(),
      ...(brief === undefined ? {} : { pmEpoch: brief }),
    })
  }

  /** A child of a planned root: at its first step, a worker or reviewer gets its role and <pm-context>. */
  private async childStep(agent: DshAgent, decision: Decision): Promise<DshMessage | undefined> {
    const parent = agent.session.header.parentSession
    const books = parent ? this.books.get(parent) : undefined
    if (!books || !books.hasPlan()) return undefined
    const id = agent.session.id
    // A child that compacted gets its node's facts again; it was told them once.
    if (books.compactedChildren.delete(id)) {
      const text = await books.serial(() => workerCompactionContext(books.store, id, this.contextTime()))
      if (!text) return undefined
      this.count('child-compaction')
      return userMessage(text, { kind: SOURCE_KIND, form: 'snapshot', summary: '<pm-context> after compaction', ...books.pointer() })
    }
    if (books.checked.has(id)) return undefined
    books.checked.add(id)
    const brief = (decision.messages ?? []).map(textOf).join('\n')
    const role = childRole(brief)
    if (!role) return undefined
    const text = await books.serial(async () => {
      const rt = await books.store.runtime()
      // Dispatched before (this process restarted, or its run resumed): it already has its context.
      if (rt.dispatches[id] || rt.served[id]) return undefined
      const project = await books.store.load()
      const spawn = books.takeSpawn(brief)
      const named = project.plan.nodes.some(n => n.id === role.named) ? role.named : undefined
      const node = (await calledNode(books.store, spawn?.callId)) ?? (role.kind === 'worker' ? dispatchNode(project, brief) : named ?? project.focus.at(-1)?.node)
      const description = spawn?.description || brief.split('\n').find(l => l.trim() && !childRole(l))?.trim().slice(0, 120) || '(no description)'
      await recordDispatch(books.store, { agentId: id, toolUseId: spawn?.callId, node, kind: role.kind, description }, this.iso())
      return `${role.kind === 'worker' ? WORKER_TEXT : REVIEWER_TEXT}\n\n${renderPmContext(await books.store.load(), node, this.contextTime())}`
    })
    if (!text) return undefined
    this.count('dispatch')
    return userMessage(text, { kind: SOURCE_KIND, form: 'snapshot', summary: `<pm-context> for a ${role.kind}`, ...books.pointer() })
  }

  // ---- agent/request: a compaction that retried the request (no pre-step) gets its brief ------

  async beforeRequest(payload: { agent: DshAgent }, next: () => Promise<unknown>): Promise<unknown> {
    const config = await next()
    const agent = payload.agent
    const books = isChild(agent.session) ? undefined : this.books.get(agent.session.id)
    if (!books || !books.hasPlan() || books.epoch === 0 || books.briefedEpoch === books.epoch || books.queuedEpoch === books.epoch) return config
    try {
      const epoch = books.epoch
      const text = await books.serial(async () => compactionBrief(books.store, await books.store.load()))
      if (!agent.session.append) throw new Error('this DSH session has no append: the brief waits for the next step')
      await agent.session.append('user/message', this.message(books, text, epoch), { surfaceOp: 'append' })
      // Counted only once it is in the conversation: a failed append shows as a missed brief.
      books.queuedEpoch = epoch
      await books.serial(() => countCompactionBrief(books.store))
      this.count('compaction-brief:request')
    } catch (error) {
      this.warn('request', error)
    }
    return config
  }

  // ---- tools/post-execute: a newer [time] on a tool result, once a minute -------------------

  async postExecute(exec: { agent?: DshAgent }, result: { isError?: boolean; content?: unknown[] }, next: () => Promise<any>): Promise<any> {
    const decision = await next()
    if (!this.stamps || !exec.agent || isChild(exec.agent.session) || result?.isError) return decision
    if (decision?.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    const books = this.books.get(exec.agent.session.id)
    if (!books) return decision
    const at = this.now()
    if (at - books.lastStampAt < STAMP_EVERY_MS) return decision
    return { ...decision, content: [...(decision.content ?? result.content ?? []), { type: 'text', text: this.stampAt(books, at) }] }
  }

  // ---- tools/result: what the main session's turn did ---------------------------------------

  toolResult(exec: { agent?: DshAgent; name: string }): void {
    if (!exec.agent || isChild(exec.agent.session)) return
    const books = this.books.get(exec.agent.session.id)
    if (!books) return
    if (WORK_TOOLS.has(exec.name)) books.turn.work += 1
    if (EDIT_TOOLS.has(exec.name)) books.turn.edits += 1
    if (SUBAGENT_TOOLS.has(exec.name)) books.turn.dispatched = true
  }

  // ---- session/event: compactions, turns, briefs in the log, subagent calls -------------------

  sessionEvent(session: DshSession, event: DshEvent): void {
    if (isChild(session)) {
      const books = session.header.parentSession ? this.books.get(session.header.parentSession) : undefined
      if (books && event.type === 'compaction/end' && !event.data?.error) books.compactedChildren.add(session.id)
      return
    }
    const books = this.books.get(session.id)
    if (!books || books.session !== session) return
    books.observe(event)
    if (event.type === 'compaction/end' && !event.data?.error) {
      this.count('compaction')
      // Counted when it happens; its brief counts when it reaches the conversation.
      void books.serial(async () => {
        if (await books.store.exists()) await countCompaction(books.store)
      }, event.seq).catch(error => this.warn('compaction', error))
    }
    // A /goal reaches the model as no message of the human's (DSH logs the command, it never enters a
    // request): its objective is kept here, so a decision can quote it.
    const objective = event.type === 'command/run' && event.data?.name === 'goal' && typeof event.data.args === 'string' ? goalObjective(event.data.args) : undefined
    if (objective) {
      this.count('goal-objective')
      void books.serial(() => rememberWords(books.store, books.pending, objective, this.iso()), event.seq).catch(error => this.warn('goal objective', error))
    }
    if (event.type === 'turn/start') {
      Object.assign(books.turn, { work: 0, edits: 0, logged: false, dispatched: false })
      books.pauseGoalAtStop = false
    }
    if (event.type === 'tool/call' && SUBAGENT_TOOLS.has(event.data?.name)) {
      try {
        const args = JSON.parse(event.data.arguments ?? '{}') as { prompt?: unknown; description?: unknown }
        books.spawns = [...books.spawns, { callId: String(event.data.callId), prompt: String(args.prompt ?? ''), description: String(args.description ?? '') }].slice(-20)
      } catch {
        // Unparseable arguments: the child is paired without its call.
      }
    }
    if (event.type === 'turn/end') {
      // The end-of-turn check: nudges for the next prompt, never a block.
      const turn = { ...books.turn }
      // Its writes belong to the turn/end event: a fork cut there inherits them.
      void books.serial(async () => {
        if (!(await books.store.exists())) return
        this.count('turn/end')
        await countTurn(books.store, turn.logged)
        books.pending.nudges.push(...(await turnNudges(books.store, turn, this.nudgeCalls, DSH_TERMS)))
      }, event.seq).catch(error => this.warn('turn end', error))
    }
  }

  // ---- subagent/start and subagent/end: a child's run and its report -------------------------

  subagentStart(info: { id: string; parentSessionId: string }): void {
    const books = this.books.get(info.parentSessionId)
    if (!books) return
    // A child that reported and runs again keeps the node it was dispatched for.
    void books.serial(async () => {
      if (!(await books.store.exists())) return
      const rt = await books.store.runtime()
      if (!rt.served[info.id] || rt.dispatches[info.id]) return
      this.count('subagent/resume')
      await recordDispatch(books.store, { agentId: info.id, kind: rt.kinds[info.id] ?? 'worker', description: 'runs again' }, this.iso())
    }).catch(error => this.warn('subagent start', error))
  }

  subagentEnd(info: { id: string; parentSessionId: string; stopReason: string; lastAssistantMessage?: readonly { type: string; text?: string }[] }): Promise<void> {
    const books = this.books.get(info.parentSessionId)
    if (!books) return Promise.resolve()
    // Queued at once, so a pm_* call the report wakes reads the books after it.
    return books.serial(async () => {
      if (!(await books.store.exists())) return
      const rt = await books.store.runtime()
      if (!rt.dispatches[info.id]) return
      this.count('subagent/end')
      const text = (info.lastAssistantMessage ?? []).map(b => (b.type === 'text' ? b.text ?? '' : '')).join('\n').trim()
      // What it was dispatched as is in the books: it holds across a restart of DSH.
      const nudge = await recordReport(books.store, { agentId: info.id, kind: rt.kinds[info.id] ?? 'worker', status: info.stopReason, text }, { now: this.iso() })
      if (nudge) books.pending.nudges.push(nudge)
    }).catch(error => this.warn('subagent end', error))
  }

  // ---- /pm --------------------------------------------------------------------------------

  async command(invocation: { agent: DshAgent; rawInput: string }): Promise<{ kind: 'success' | 'error'; text: string }> {
    const agent = invocation.agent
    if (isChild(agent.session)) return { kind: 'error', text: 'pm: /pm belongs to the main session, not a subagent' }
    this.count('command')
    const books = await this.open(agent.session)
    const args = invocation.rawInput.trim()
    const [verb = 'status'] = args.split(/\s+/).filter(Boolean)
    if (verb === 'doctor') return { kind: 'success', text: await this.doctor(books) }
    try {
      const reply = await books.serial(() => runCommand(books.store, args, { now: this.iso(), terms: DSH_TERMS }))
      // What the model must know rides with its next turn; it does not wake the agent.
      if (reply.context?.length) {
        agent.inject?.(userMessage(reply.context.join('\n'), { kind: SOURCE_KIND, form: 'notice', summary: reply.context[0]!.slice(0, 200), ...books.pointer() }))
      }
      return { kind: 'success', text: reply.text }
    } catch (error) {
      if (error instanceof PmError) return { kind: 'error', text: `pm: ${error.message}` }
      throw error
    }
  }

  async doctor(books: Books): Promise<string> {
    const plan = await books.store.exists()
    const rt = plan ? await books.store.runtime() : undefined
    const miss = rt ? rt.compactions - rt.compaction_briefs : 0
    return [
      'pm-runtime doctor (DSH)',
      `plan in this session: ${plan ? 'yes' : 'no (pm_init starts one)'}`,
      `books: ${books.journal.path} (revision ${books.journal.rev}, ${books.journal.bytes} bytes${books.journal.compactions ? `, rewritten as a snapshot ${books.journal.compactions} time(s) since this process started` : ''})`,
      ...(books.journal.forkedFrom ? [`forked from: ${books.journal.forkedFrom}${books.journal.lost ? ` (${books.journal.lost})` : ''}`] : []),
      ...(books.journal.damaged.length ? [`books damaged at open: ${books.journal.damaged.join('; ')}`] : []),
      `time lines: ${this.stamps ? `on, ${formatTime(this.now(), this.timeZone)}${this.timeZone && resolveZone(this.timeZone) !== this.timeZone ? ` (unknown zone "${this.timeZone}": the host's instead)` : this.timeZone ? '' : ' (the host\'s zone: set the timezone option to yours)'}` : 'off'}`,
      ...(rt ? [`compactions: ${rt.compactions}, with the brief appended: ${rt.compaction_briefs}${miss > 0 ? ` (${miss} missed)` : ''}`] : []),
      this.failures.length ? `hook failures (the step went on without pm-runtime): ${this.failures.length}` : 'hook failures: none',
      ...this.failures.map(f => `  ${f}`),
      'hooks fired since this process started:',
      ...Object.entries(this.fired).sort().map(([k, v]) => `  ${k}: ${v}`),
      Object.keys(this.fired).length ? '' : '  (none yet)',
      'A hook that never fires after a few turns means this DSH build changed the API: report it.',
    ].join('\n')
  }
}
