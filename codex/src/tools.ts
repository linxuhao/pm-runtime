// GENERATED from core/tools.ts by scripts/sync-core.mjs. Do not edit: edit core/tools.ts and run npm run sync.
// The tools Claude calls to keep the books. Each handler loads the session's books, applies one pure
// operation, saves, logs, and answers a short text. The adapter registers the specs and
// routes `tool.run` here.

import {
  addDecision, addQuestion, answerQuestion, appendNote, applyFocus, applyPlanOps, archiveSettled, emptyProject,
  endPlan, markDone, nodeById, openNodes, noteSection, PmError, proposeEnd, removeNote, type FocusOp, type PlanOp, type Project,
} from './model'
import { findQuote, MIN_QUOTE, SHORT_QUOTE_RECENT } from './quote'
import { BRIEF_TEMP_LINES, focusPath, renderBrief } from './render'
import { ARCHIVE_AT, projectSize, type Store } from './store'

export type ToolName =
  | 'pm_init' | 'pm_plan' | 'pm_focus' | 'pm_decide' | 'pm_ask' | 'pm_answer'
  | 'pm_note' | 'pm_log' | 'pm_done' | 'pm_status' | 'pm_end'

type Spec = { name: ToolName; description: string; inputSchema: Record<string, unknown> }

// Schemas keep to the JSON Schema subset every host validates (DSH's is the narrowest: one
// scalar type per node, enum only with a type, no minItems). What they cannot say, runTool checks.
const str = { type: 'string' }
const choice = (...values: string[]) => ({ type: 'string', enum: values })
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, required, additionalProperties: false,
})

export const INIT_SPEC: Spec = {
  name: 'pm_init',
  description:
    'Start this session\'s plan with its goal. Call it once the conversation has become a piece of work ' +
    'with a goal the human stated or agreed to, not for a one-off question. The plan lasts as long as the ' +
    'session: a resume brings it back, /clear starts without it.',
  inputSchema: obj({ goal: str }, ['goal']),
}

export const SPECS: Spec[] = [
  {
    name: 'pm_plan',
    description:
      'Change the plan tree, all ops or none. add {title, parent?, intent?, done_when?}; update {id, title?, intent?, ' +
      'done_when?, state?, parent?} (state: todo, doing, review, blocked; done goes through pm_done); drop {id, why?}; ' +
      'goal {goal}, which also needs quote: the human\'s words that changed it. Plan changes follow the human: ' +
      'propose them, then record what was agreed.',
    inputSchema: obj({
      ops: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            op: choice('add', 'update', 'drop', 'goal'),
            id: str, title: str, parent: { oneOf: [str, { type: 'null' }] }, intent: str, done_when: str,
            state: choice('todo', 'doing', 'review', 'blocked'), why: str, goal: str,
          },
          required: ['op'],
        },
      },
      quote: str,
    }, ['ops']),
  },
  {
    name: 'pm_focus',
    description:
      'Move the focus stack. push {node}: work on a plan node. detour {title, why}: a side task found on the way ' +
      '(a bug, a missing prerequisite); it becomes a node under the current focus. pop: the top is finished or ' +
      'paused, return to the one below. switch {node}: the human changed direction; clears the stack.',
    inputSchema: obj({ op: choice('push', 'detour', 'pop', 'switch'), node: str, title: str, why: str, intent: str }, ['op']),
  },
  {
    name: 'pm_decide',
    description:
      'Record a decision the HUMAN made (a choice, a rule, an approval, a rejection), right when they make it. ' +
      'quote: their own words copied verbatim from their message; it is checked against what they typed. ' +
      'Never record your own conclusions here (use pm_note). supersedes: the id of a decision this one replaces.',
    inputSchema: obj({ text: str, quote: str, node: str, supersedes: str }, ['text', 'quote']),
  },
  {
    name: 'pm_ask',
    description: 'Record a question only the human can settle, so it is not lost. Ask it in your reply too.',
    inputSchema: obj({ text: str, node: str }, ['text']),
  },
  {
    name: 'pm_answer',
    description:
      'Record the human\'s answer to an open question (quote: their words, verbatim), or withdraw it ' +
      '(withdraw: true). An answer that decides something is also recorded as a decision.',
    inputSchema: obj({ id: str, answer: str, quote: str, withdraw: { type: 'boolean' } }, ['id']),
  },
  {
    name: 'pm_note',
    description:
      'Add a line to the session\'s notes (op add, the default), or remove the one line containing text (op remove). ' +
      'permanent: design facts that stay true. temporary: what is in flight. Your own findings and conclusions go ' +
      'here, not in pm_decide. Remove lines that no longer hold.',
    inputSchema: obj({ op: choice('add', 'remove'), section: choice('permanent', 'temporary'), text: str }, ['section', 'text']),
  },
  {
    name: 'pm_log',
    description: 'One line on what this turn did and for which node. Call it in any turn that changed files.',
    inputSchema: obj({ text: str, node: str }, ['text']),
  },
  {
    name: 'pm_done',
    description:
      'Mark a node done. evidence: what shows it is done (a command and its result, a commit, a reviewer\'s ' +
      'verdict, the human\'s acceptance). Pops it from the focus stack when it is on top.',
    inputSchema: obj({ node: str, evidence: str }, ['node', 'evidence']),
  },
  {
    name: 'pm_status',
    description:
      'The full picture: goal, focus, decisions in force, open questions, notes, plan tree, recent log. all: true ' +
      'adds the history: replaced decisions, settled questions, archived nodes, every temporary note. ' +
      'Use it when the per-turn [pm] lines are not enough.',
    inputSchema: obj({ all: { type: 'boolean' }, log: { type: 'number' } }),
  },
  {
    name: 'pm_end',
    description:
      'End this session\'s plan, or propose ending it once the plan\'s goal is met. A /goal reaching its objective ' +
      'is not that: complete the goal as the host asks and go on with the plan; when it also meets the plan\'s goal, ' +
      'make both calls in one reply, this one first, then the goal\'s completion. Without quote, a proposal: write it to the human in this ' +
      'same reply, before the call (what was done, what is left open, what you suggest). The call records it as an ' +
      'open question and ENDS YOUR TURN once this reply\'s calls have run, so you wait for the human instead of going on, under a /goal too. With ' +
      'quote, the human\'s words, verbatim, agreeing to end it after your proposal, or asking to end it in their latest ' +
      'message when no proposal stands: the plan ends and the [pm] lines stop; pm_init starts ' +
      'a new plan when the human sets a new goal.',
    inputSchema: obj({ summary: str, quote: str }, ['summary']),
  },
]

export type ToolContext = {
  store: Store
  now: string
  onChange?: (project: Project) => unknown
  /** Agent id → node of the workers out, for pm_status. */
  workers?: Record<string, string>
  /**
   * What a pm_end proposal's reply says happens to the turn, for a host whose tools cannot end
   * one (Codex). Without it: "Your turn ends with this call: the human answers."
   */
  turnEnd?: string
}

type Input = Record<string, any>

const needQuote = async (store: Store, quote: unknown, since?: string): Promise<string> => {
  if (typeof quote !== 'string' || !quote.trim()) throw new PmError('quote is required: the human\'s own words, verbatim')
  const prompts = (await store.promptRecords()).filter(p => !since || p.at >= since).map(p => p.text)
  if (!findQuote(quote, prompts)) {
    throw new PmError(
      `quote not found in the ${prompts.length} prompts the human typed in this session. Copy their words ` +
        `exactly; a quote under ${MIN_QUOTE} letters counts only as a whole prompt among the last ` +
        `${SHORT_QUOTE_RECENT} ("ok" alone), so quote more of what they said. [pm] lines, worker reports and ` +
        'notifications are not the human. If this is your own conclusion, use pm_note; if the human decided ' +
        'outside the session, ask them to type it.',
    )
  }
  return quote.trim()
}

/** Runs one tool and answers its text. Throws PmError for a refusal the model should read. */
export const runTool = async (name: ToolName, input: Input, ctx: ToolContext): Promise<string> => {
  const { store, now } = ctx
  if (name === 'pm_init') {
    if (await store.exists()) throw new PmError('this session already has a plan; use pm_status')
    const project = emptyProject(String(input.goal ?? ''))
    if (!project.plan.goal) throw new PmError('goal must be a non-empty string')
    await store.init(project)
    await store.log({ at: now, kind: 'init', text: project.plan.goal })
    await ctx.onChange?.(project)
    return 'Started the plan. Next: build the first plan with the human (pm_plan), then pm_focus push the node to start on.'
  }
  const before = await store.load()
  let after: Project = before
  let reply: string
  let log: { kind: string; text: string; node?: string } | undefined
  switch (name) {
    case 'pm_plan': {
      const ops = parseOps(input.ops)
      // The goal is the human's mandate: changing it takes their words, and the old one is logged.
      if (ops.some(o => o?.op === 'goal')) await needQuote(store, input.quote)
      const { plan, added } = applyPlanOps(before.plan, ops, now)
      after = { ...before, plan }
      reply = `Plan updated.${added.length ? ` Added ${added.join(', ')}.` : ''}`
      const goal = plan.goal !== before.plan.goal ? ` goal was: ${before.plan.goal}` : ''
      log = { kind: 'plan', text: `${ops.map(o => JSON.stringify(o)).join(' ')}${goal}` }
      break
    }
    case 'pm_focus': {
      const r = applyFocus(before, input as FocusOp, now)
      after = r.project
      reply = r.message
      log = { kind: 'focus', text: r.message, node: after.focus.at(-1)?.node }
      break
    }
    case 'pm_decide': {
      const quote = await needQuote(store, input.quote)
      const d = addDecision(before, { text: input.text, quote, node: input.node, supersedes: input.supersedes }, now)
      after = { ...before, decisions: [...before.decisions, d] }
      reply = `Recorded ${d.id}. Tell the human in one line that you recorded it.`
      log = { kind: 'decision', text: `${d.id}: ${d.text}`, node: d.node }
      break
    }
    case 'pm_ask': {
      const q = addQuestion(before, input as { text: string; node?: string }, now)
      after = { ...before, questions: [...before.questions, q] }
      reply = `Recorded ${q.id}.`
      log = { kind: 'question', text: `${q.id}: ${q.text}`, node: q.node }
      break
    }
    case 'pm_answer': {
      const withdraw = input.withdraw === true
      // An answer does not end the plan, and a settled proposal would leave pm_end nothing to end.
      const asked = before.questions.find(q => q.id === String(input.id))
      if (asked?.end && !withdraw) {
        throw new PmError(
          `${asked.id} is the proposal to end the plan; an answer does not settle it. If the human agreed, ` +
            `pm_end with the human's words as quote ends the plan; if they want to go on, pm_answer ${asked.id} withdraw: true.`,
        )
      }
      if (!withdraw) await needQuote(store, input.quote)
      after = { ...before, questions: answerQuestion(before.questions, String(input.id), input.answer, now, withdraw) }
      reply = withdraw ? `Withdrew ${input.id}.` : `Recorded the answer to ${input.id}. If it decides something, pm_decide it too.`
      log = { kind: 'answer', text: `${input.id}: ${withdraw ? 'withdrawn' : input.answer}` }
      break
    }
    case 'pm_note': {
      const section = input.section === 'permanent' ? 'permanent' : input.section === 'temporary' ? 'temporary' : undefined
      if (!section) throw new PmError('section must be permanent or temporary')
      if (input.op === 'remove') {
        after = { ...before, notes: removeNote(before.notes, section, String(input.text ?? '')) }
        reply = 'Removed.'
      } else {
        after = { ...before, notes: appendNote(before.notes, section, String(input.text ?? '')) }
        reply = 'Noted.'
      }
      break
    }
    case 'pm_log': {
      if (input.node) nodeById(before.plan, input.node)
      const text = String(input.text ?? '').trim()
      if (!text) throw new PmError('text must be a non-empty string')
      reply = 'Logged.'
      log = { kind: 'turn', text, node: input.node ?? before.focus.at(-1)?.node }
      break
    }
    case 'pm_done': {
      const plan = markDone(before.plan, String(input.node), String(input.evidence ?? ''), now)
      after = { ...before, plan }
      // The last open node is where the plan's goal is usually met: the ending rule is said there (D7).
      const last = openNodes(plan).length === 0
      let popped = ''
      if (after.focus.at(-1)?.node === input.node) {
        after = applyFocus(after, { op: 'pop' }, now).project
        popped = after.focus.length ? ` Popped it; back to: ${focusPath(after)}.` : ' Popped it; the focus stack is empty: ask the human what is next.'
      }
      reply = `${input.node} is done.${popped}`
      if (last) {
        reply += ' No node is open now: if the plan\'s goal is met, propose ending (pm_end) in your next reply; if a /goal is ' +
          'met with it, complete the goal in that same reply, after the pm_end call: both run before your turn ends.'
      }
      log = { kind: 'done', text: `${input.node}: ${input.evidence}`, node: input.node }
      break
    }
    case 'pm_status': {
      const recent = await store.readLog(typeof input.log === 'number' ? Math.max(0, Math.min(50, input.log)) : 8)
      const parts = [renderBrief(before, ctx.workers)]
      if (input.all === true) parts.push(...(await history(store, before)))
      if (recent.length) parts.push('', 'Recent log:', ...recent.map(l => `- ${l.at.slice(0, 16)} ${l.kind}${l.node ? ` ${l.node}` : ''}: ${l.text}`))
      return parts.join('\n')
    }
    case 'pm_end': {
      const summary = String(input.summary ?? '').trim()
      if (input.quote === undefined || input.quote === '') {
        const r = proposeEnd(before, summary, now)
        after = r.project
        reply = `Proposed ending as ${r.question.id}. ${ctx.turnEnd ?? 'Your turn ends with this call: the human answers.'} ` +
          'If they agree, pm_end with their words as quote; if not, pm_answer withdraw and go on.'
        log = { kind: 'end-proposal', text: `${r.question.id}: ${summary}` }
        break
      }
      // Ending is final for these books: it answers the latest proposal, in words typed after it.
      // A proposal already answered still counts (books from before pm_answer refused it); a withdrawn one does not.
      // With none standing, the human's own request ends it: words from their latest prompt only.
      const proposal = before.questions.findLast(q => q.end)
      let quote: string
      if (proposal && proposal.status !== 'withdrawn') quote = await needQuote(store, input.quote, proposal.asked_at)
      else {
        const latest = (await store.promptRecords()).at(-1)?.text
        if (typeof input.quote !== 'string' || latest === undefined || !findQuote(input.quote, [latest])) {
          throw new PmError('propose first: pm_end without quote, in a reply that tells the human; end it when they answer. ' +
            'Without a proposal, only the human\'s latest message asking to end the plan ends it, quoted verbatim')
        }
        quote = input.quote.trim()
      }
      after = endPlan(before, summary, now, quote)
      reply = 'The plan has ended; the [pm] lines stop. Tell the human in one line. pm_init starts a new plan ' +
        'only when they set a new goal. If a /goal is still set, they can clear it with /goal clear.'
      log = { kind: 'end', text: `${summary} (the human: ${quote})` }
      break
    }
    default:
      throw new PmError(`unknown tool ${name}`)
  }
  // Settled work leaves the plan once the books grow, so the limit counts what is live.
  if (after !== before && projectSize(after) > ARCHIVE_AT) {
    const r = archiveSettled(after)
    if (r.archived.length) {
      await store.archive(r.archived)
      after = r.project
      reply += ` (${r.archived.length} settled nodes moved to the archive to keep the books small)`
    }
  }
  await store.save(before, after)
  if (log) await store.log({ at: now, ...log })
  // A turn that logged is not nudged for a missing pm_log.
  if (name === 'pm_log' || name === 'pm_done') {
    const rt = await store.runtime()
    await store.saveRuntime({ ...rt, last_log_turn: rt.turns })
  }
  if (after !== before) await ctx.onChange?.(after)
  return name === 'pm_focus' || name === 'pm_plan' ? `${reply}\nNow: ${focusPath(after)}` : reply
}

/** A model sometimes sends the ops list as a JSON string. */
const parseOps = (ops: unknown): PlanOp[] => {
  if (typeof ops === 'string') {
    try {
      return JSON.parse(ops) as PlanOp[]
    } catch {
      throw new PmError('ops must be a list of op objects')
    }
  }
  return ops as PlanOp[]
}

/** pm_status all: what the brief leaves out. */
const history = async (store: Store, p: Project): Promise<string[]> => {
  const out: string[] = []
  const replaced = new Set(p.decisions.map(d => d.supersedes).filter(Boolean))
  const old = p.decisions.filter(d => replaced.has(d.id))
  if (old.length) out.push('', 'Replaced decisions:', ...old.map(d => `- ${d.id}: ${d.text}`))
  const settled = p.questions.filter(q => q.status !== 'open')
  if (settled.length) out.push('', 'Settled questions:', ...settled.map(q => `- ${q.id} (${q.status}): ${q.text}${q.answer ? ` → ${q.answer}` : ''}`))
  const archived = await store.archived()
  if (archived.length) out.push('', `Archived nodes (${archived.length}):`, ...archived.map(n => `- ${n.id} [${n.state}] ${n.title}${n.evidence ? ` — ${n.evidence}` : ''}`))
  // The brief shows the newest temporary lines; the rest only here.
  const temp = noteSection(p.notes, 'temporary').split('\n').filter(l => l.trim())
  if (temp.length > BRIEF_TEMP_LINES) out.push('', 'Older temporary notes:', ...temp.slice(0, -BRIEF_TEMP_LINES))
  return out
}
