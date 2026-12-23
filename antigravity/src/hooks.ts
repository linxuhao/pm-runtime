// GENERATED from core/hooks.ts by scripts/sync-core.mjs. Do not edit: edit core/hooks.ts and run npm run sync.
// What every host adapter's hooks do with the books, as plain functions over the Store: a
// worker's dispatch and report, the brief after a compaction, the end-of-turn nudges and the
// /pm verbs. The adapter turns its host's events into these calls, runs each write on its
// own queue, and hands the answers back to its host.

import { addDecision, endPlan, type Project } from './model'
import type { HostTerms } from './method'
import { focusPath, renderBrief, renderLines, renderPmContext } from './render'
import type { Store } from './store'
import { runTool, type ToolContext, type ToolName } from './tools'

export type AgentKind = 'worker' | 'reviewer'

/** Called with the books after a change; undefined once the plan has ended. */
type OnChange = (project: Project | undefined) => unknown

/**
 * The first words of a wake by the aitelier-driver plugin. Codex and Antigravity do not tell a
 * plugin who sent a message, so there these words do; Claude Code and DSH name the sender.
 */
const DRIVER_WAKE = /^\[driver [^\]\n]+ · [^\]\n]+\] New: \d/
export const isDriverWake = (text: string): boolean => DRIVER_WAKE.test(text.trimStart())

// ---- what an adapter holds between hooks ---------------------------------------------

/**
 * Kept in the adapter's memory, not in the books: the prompts typed before pm_init (so the
 * one that set the goal can be quoted), and the nudges waiting for the next prompt's [pm] lines.
 */
export type Pending = { early: { at: string; text: string }[]; nudges: string[] }

/** Prompts typed before pm_init that are kept. */
export const EARLY_PROMPTS = 10

export const freshPending = (): Pending => ({ early: [], nudges: [] })

/** A prompt typed while the session has no plan: kept in memory until pm_init. */
export const rememberEarly = (pending: Pending, text: string, at: string): void => {
  pending.early.push({ at, text })
  pending.early.splice(0, Math.max(0, pending.early.length - EARLY_PROMPTS))
}

/**
 * The human's words that reach the model as no prompt of theirs (a /goal's objective): kept, so a
 * decision can quote them, with the plan's prompts, or until pm_init when there is no plan yet.
 */
export const rememberWords = async (store: Store, pending: Pending, text: string, now: string): Promise<void> => {
  if (await store.exists()) await store.rememberPrompt(text, now)
  else rememberEarly(pending, text, now)
}

/**
 * A prompt the human typed while the session has a plan: kept, so a decision can quote it,
 * and answered with the block the model reads beside it: the [pm] lines, after the whole
 * brief when the conversation may not hold it (fresh). The nudges waiting are shown once.
 */
export const promptContext = async (
  store: Store,
  pending: Pending,
  prompt: { text: string; now: string; fresh: boolean },
): Promise<string> => {
  await store.rememberPrompt(prompt.text, prompt.now)
  const lines = await roundLines(store, pending)
  return prompt.fresh ? `${renderBrief(await store.load(), (await store.runtime()).dispatches)}\n${lines}` : lines
}

/**
 * The [pm] lines alone, for a round the host starts on its own (a goal loop's next round) or,
 * with isWake, for a message that is not the human's (a letter, another plugin): not the human's
 * words, so nothing is kept to quote. The nudges waiting are shown once.
 */
export const roundLines = async (store: Store, pending: Pending, isWake = false): Promise<string> => {
  const project = await store.load()
  const rt = await store.runtime()
  const lines = renderLines(project, { turnsSinceLog: rt.turns - rt.last_log_turn, nudges: pending.nudges, workers: rt.dispatches, isWake })
  pending.nudges.length = 0
  return lines
}

/**
 * Runs one pm_* tool as the main session called it. pm_init also stores the prompts typed
 * before it, and drops the nudges about an ended plan's turns.
 */
export const runPmTool = async (name: ToolName, input: Record<string, unknown>, ctx: ToolContext & { pending: Pending }): Promise<string> => {
  const out = await runTool(name, input, ctx)
  if (name === 'pm_init') {
    // The prompts typed before the plan began can be quoted too, the goal's among them.
    for (const p of ctx.pending.early.splice(0)) await ctx.store.rememberPrompt(p.text, p.at)
    ctx.pending.nudges.length = 0
  }
  return out
}

// ---- dispatch and report -------------------------------------------------------------

/** The node a dispatch serves: the one its prompt names ("node: n3") if it exists, else the focus top. */
export const dispatchNode = (project: Project, prompt: string): string | undefined => {
  const named = /\bnode:\s*(n\d+)\b/i.exec(prompt)?.[1]
  return named && project.plan.nodes.some(n => n.id === named) ? named : project.focus.at(-1)?.node
}

/** The node an earlier dispatch of this Agent tool call served, when a host resumes it. */
export const calledNode = async (store: Store, toolUseId?: string): Promise<string | undefined> =>
  toolUseId ? (await store.runtime()).calls[toolUseId] : undefined

/**
 * Remembers which node an agent serves, until it reports, and logs the dispatch. An agent
 * that was dispatched before (a host may raise a spawn again when it resumes one) keeps the
 * node it was dispatched for, whatever the new prompt says. Answers the node it serves.
 */
export const recordDispatch = async (
  store: Store,
  dispatch: { agentId?: string; toolUseId?: string; node?: string; kind: AgentKind; description: string },
  now: string,
): Promise<string | undefined> => {
  const { agentId, toolUseId } = dispatch
  const rt = await store.runtime()
  const prior = agentId ? (rt.dispatches[agentId] ?? rt.served[agentId]) : undefined
  const node = prior ?? dispatch.node
  if (agentId && node) {
    await store.saveRuntime({
      ...rt,
      dispatches: { ...rt.dispatches, [agentId]: node },
      calls: toolUseId ? { ...rt.calls, [toolUseId]: node } : rt.calls,
      kinds: { ...rt.kinds, [agentId]: (prior && rt.kinds[agentId]) || dispatch.kind },
    })
  }
  const kind = prior ? 'resume' : dispatch.kind === 'worker' ? 'dispatch' : 'review-dispatch'
  await store.log({ at: now, kind, text: `${agentId ?? '?'} ${dispatch.description}`, node })
  return node
}

/** A worker's or reviewer's final report. status is 'completed' when it finished its work. */
export type Report = { agentId: string; kind: AgentKind; status: string; text: string }

/**
 * Logs a worker's or reviewer's report and moves a completed worker's own node to review.
 * Answers a nudge for the PM when the agent did not complete.
 */
export const recordReport = async (
  store: Store,
  report: Report,
  ctx: { now: string; onChange?: OnChange },
): Promise<string | undefined> => {
  const rt = await store.runtime()
  // Only the agent's own dispatch says which node it served; a guess would move the wrong node.
  const node = rt.dispatches[report.agentId]
  const first = (report.text || `(${report.status}, no report)`).replace(/\s+/g, ' ').slice(0, 400)
  await store.log({ at: ctx.now, kind: report.kind === 'worker' ? 'report' : 'review', text: `${report.agentId} ${report.status}: ${first}${node ? '' : ' (node unknown)'}`, node })
  if (node) {
    const { [report.agentId]: _done, ...rest } = rt.dispatches
    const now_ = await store.runtime()
    await store.saveRuntime({ ...now_, dispatches: rest, served: { ...now_.served, [report.agentId]: node } })
  }
  if (report.kind === 'worker' && node && report.status === 'completed') {
    const project = await store.load()
    const n = project.plan.nodes.find(x => x.id === node)
    if (n && (n.state === 'doing' || n.state === 'todo')) {
      await runTool('pm_plan', { ops: [{ op: 'update', id: node, state: 'review' }] }, { store, now: ctx.now, onChange: ctx.onChange })
    }
  }
  if (report.status === 'completed') return undefined
  return `the ${report.kind} ${report.agentId}${node ? ` on ${node}` : ''} ${report.status}: read what it wrote and decide with the human`
}

// ---- compaction ------------------------------------------------------------------------

/** The compaction brief: the books, the last few log lines, and the human's last words. */
export const compactionBrief = async (store: Store, project: Project): Promise<string> => {
  const rt = await store.runtime()
  const parts = [renderBrief(project, rt.dispatches)]
  const recent = await store.readLog(5)
  if (recent.length) parts.push('Last log lines:', ...recent.map(l => `- ${l.at.slice(0, 16)} ${l.kind}${l.node ? ` ${l.node}` : ''}: ${l.text}`))
  const last = (await store.promptRecords()).at(-1)
  if (last) parts.push(`The human's last prompt (${last.at.slice(0, 16)}): ${last.text.length > 1500 ? `${last.text.slice(0, 1499)}…` : last.text}`)
  parts.push('[pm] The conversation was compacted. The brief above is current; the method still applies.')
  return parts.join('\n')
}

/** Counts a compaction of the main conversation. */
export const countCompaction = async (store: Store): Promise<void> => {
  const rt = await store.runtime()
  await store.saveRuntime({ ...rt, compactions: rt.compactions + 1 })
}

/** Counts a compaction brief that reached the conversation: a count behind the compactions shows one that was missed. */
export const countCompactionBrief = async (store: Store): Promise<void> => {
  const rt = await store.runtime()
  await store.saveRuntime({ ...rt, compaction_briefs: rt.compaction_briefs + 1 })
}

/**
 * The main conversation compacted: counts it and answers the brief to append. The brief is
 * counted only once built, so a count behind the compactions shows a brief that was missed.
 */
export const afterCompaction = async (store: Store): Promise<string> => {
  await countCompaction(store)
  const brief = await compactionBrief(store, await store.load())
  await countCompactionBrief(store)
  return brief
}

/**
 * A worker compacted: its node's facts again, which it was told only once, with the time now
 * (contextTimeLine, none when the time lines are off). None for an agent not dispatched.
 */
export const workerCompactionContext = async (store: Store, agentId: string, time?: string): Promise<string | undefined> => {
  const node = (await store.runtime()).dispatches[agentId]
  if (!node) return undefined
  const project = await store.load()
  return `${renderPmContext(project, project.plan.nodes.some(n => n.id === node) ? node : undefined, time)}\n[pm] Your context was compacted; the facts above still bind your work.`
}

// ---- the end of a turn ----------------------------------------------------------------

/** What the main session did in one turn: edits and commands, edits alone, a pm_log, a dispatch. */
export type TurnCounts = { work: number; edits: number; logged: boolean; dispatched: boolean }

/** Counts a finished turn of the main session, and whether it logged. */
export const countTurn = async (store: Store, logged: boolean): Promise<void> => {
  const rt = await store.runtime()
  await store.saveRuntime({ ...rt, turns: rt.turns + 1, ...(logged ? { last_log_turn: rt.turns + 1 } : {}) })
}

/** The nudges a finished turn earns, for the next prompt's [pm] lines. They never block. */
export const turnNudges = async (store: Store, turn: TurnCounts, nudgeCalls: number, terms: HostTerms): Promise<string[]> => {
  const out: string[] = []
  if (turn.edits > 0 && !turn.logged) out.push('your last turn changed files without a pm_log: record what it served.')
  if (turn.work >= nudgeCalls && !turn.dispatched) {
    const project = await store.load().catch(() => undefined)
    out.push(
      `your last turn made ${turn.work} edits and commands in the main session${project ? ` on ${focusPath(project)}` : ''}: ` +
        `work of that size goes to a ${terms.worker}, so your context keeps the plan.`,
    )
  }
  return out
}

// ---- /pm -------------------------------------------------------------------------------

/** text is shown to the human; context, if any, goes to the model with their next turn. */
export type CommandReply = { text: string; context?: string[] }

/**
 * The /pm verbs that need only the books: status (the default), decide <text>,
 * answer <id> <text>, end [summary]. The adapter answers its own verbs (open, doctor) first.
 */
export const runCommand = async (
  store: Store,
  args: string,
  ctx: { now: string; terms: HostTerms; onChange?: OnChange },
): Promise<CommandReply> => {
  const { now } = ctx
  const [verb = 'status', ...rest] = args.trim().split(/\s+/).filter(Boolean)
  const arg = args.trim().slice(verb.length).trim()
  if (!(await store.exists())) {
    const ended = await store.ended()
    return {
      text: ended
        ? `This session's plan has ended (${ended.summary}). A new goal starts a new plan: ask ${ctx.terms.assistant} to start one (pm_init).`
        : `No plan in this session yet. Ask ${ctx.terms.assistant} to start one (pm_init) once there is a goal.`,
    }
  }
  if (verb === 'decide' && arg) {
    const project = await store.load()
    const d = addDecision(project, { text: arg }, now)
    await store.save(project, { ...project, decisions: [...project.decisions, d] })
    await store.log({ at: now, kind: 'decision', text: `${d.id}: ${arg}` })
    await ctx.onChange?.(await store.load())
    return { text: `Recorded ${d.id}: ${arg}`, context: [`The human recorded decision ${d.id} themselves: ${arg}`] }
  }
  if (verb === 'end') {
    const project = await store.load()
    const summary = arg || 'ended by the human with /pm end'
    await store.save(project, endPlan(project, summary, now))
    await store.log({ at: now, kind: 'end', text: `${summary} (/pm end)` })
    await ctx.onChange?.(undefined)
    return {
      text: 'Ended this session\'s plan. The [pm] lines stop; a new goal starts a new one.',
      context: [`The human ended the plan with /pm end${arg ? `: ${arg}` : ''}. Start a new plan (pm_init) only when they set a new goal.`],
    }
  }
  if (verb === 'answer' && rest.length >= 2) {
    const id = rest[0]!
    const answer = arg.slice(id.length).trim()
    const project = await store.load()
    const q = project.questions.find(x => x.id === id)
    if (!q || q.status !== 'open') return { text: `${id} is not an open question.` }
    if (q.end) {
      // Ending takes the human's words: keep them as a prompt, so the PM can quote them.
      await store.rememberPrompt(answer, now)
      return { text: `Passed your answer on. /pm end ends the plan directly.`, context: [`The human answered the ending proposal ${id}: ${answer}. If they agree, pm_end with their words as quote; if not, pm_answer ${id} withdraw and go on.`] }
    }
    const questions = project.questions.map(x => (x.id === id ? { ...x, status: 'answered' as const, answer, answered_at: now } : x))
    await store.save(project, { ...project, questions })
    await store.log({ at: now, kind: 'answer', text: `${id}: ${answer}` })
    await ctx.onChange?.(await store.load())
    return { text: `Answered ${id}.`, context: [`The human answered ${id} (${q.text}): ${answer}`] }
  }
  return { text: renderBrief(await store.load(), (await store.runtime()).dispatches) }
}
