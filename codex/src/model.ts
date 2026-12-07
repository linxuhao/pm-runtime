// GENERATED from core/model.ts by scripts/sync-core.mjs. Do not edit: edit core/model.ts and run npm run sync.
// The state of one project and the pure operations on it. No I/O here: the store
// (src/store.ts) keeps the books with the session, the adapter (hooks/register.tsx) wires events.

export const NODE_STATES = ['todo', 'doing', 'review', 'done', 'dropped', 'blocked'] as const
export type NodeState = (typeof NODE_STATES)[number]

export type PlanNode = {
  id: string
  title: string
  parent: string | null
  state: NodeState
  intent?: string
  done_when?: string
  /** A detour node: pushed to unblock or fix something found on the way. */
  detour?: boolean
  evidence?: string
  created_at: string
  updated_at: string
}

export type Plan = {
  version: 1
  goal: string
  nodes: PlanNode[]
  seq: number
  /** How many settled nodes were moved out to the archive to keep the books small. */
  archived?: number
}

export type FocusFrame = { node: string; why?: string; pushed_at: string }

export type Decision = {
  id: string
  at: string
  text: string
  by: 'human'
  /** The human's own words, verbatim from a prompt; absent when the human recorded it in the UI. */
  quote?: string
  node?: string
  supersedes?: string
}

export type Question = {
  id: string
  text: string
  node?: string
  status: 'open' | 'answered' | 'withdrawn'
  asked_at: string
  answer?: string
  answered_at?: string
  /** The PM's proposal to end the plan (pm_end without a quote). */
  end?: true
}

export type LogEntry = { at: string; kind: string; text: string; node?: string }

export type Project = {
  plan: Plan
  focus: FocusFrame[]
  decisions: Decision[]
  questions: Question[]
  notes: string
  /** Set once the plan has ended: the session then has no plan until pm_init starts one. */
  ended?: { at: string; summary: string; quote?: string }
}

export class PmError extends Error {}

const fail = (message: string): never => {
  throw new PmError(message)
}

export const emptyProject = (goal: string): Project => ({
  plan: { version: 1, goal: goal.trim(), nodes: [], seq: 0 },
  focus: [],
  decisions: [],
  questions: [],
  notes: '# Notes\n\n## Permanent\n\n## Temporary\n',
})

export const nodeById = (plan: Plan, id: string): PlanNode =>
  plan.nodes.find(n => n.id === id) ?? fail(`no node ${id}. ${knownIds(plan)}`)

/** For a refusal: the ids the model can use instead. */
const knownIds = (plan: Plan): string => {
  const open = plan.nodes.filter(isOpen).map(n => n.id)
  if (!open.length) return plan.nodes.length ? 'Every node is settled.' : 'The plan has no nodes yet.'
  return `Open nodes: ${open.slice(0, 20).join(', ')}${open.length > 20 ? ` (+${open.length - 20})` : ''}.`
}

export const children = (plan: Plan, id: string | null): PlanNode[] =>
  plan.nodes.filter(n => n.parent === id)

/** The titles from the root to the node: ["Search API", "ranking"]. */
export const pathOf = (plan: Plan, id: string): PlanNode[] => {
  const path: PlanNode[] = []
  for (let n: PlanNode | undefined = nodeById(plan, id); n; n = n.parent ? nodeById(plan, n.parent) : undefined) {
    path.unshift(n)
    if (path.length > 64) fail('the plan has a parent cycle')
  }
  return path
}

function isOpen(n: PlanNode): boolean {
  return n.state !== 'done' && n.state !== 'dropped'
}

// ---- plan ops ---------------------------------------------------------------

export type PlanOp =
  | { op: 'add'; title: string; parent?: string | null; intent?: string; done_when?: string; state?: NodeState }
  | { op: 'update'; id: string; title?: string; intent?: string; done_when?: string; state?: NodeState; parent?: string | null }
  | { op: 'drop'; id: string; why?: string }
  | { op: 'goal'; goal: string }

const text = (value: unknown, what: string): string =>
  typeof value === 'string' && value.trim() ? value.trim() : fail(`${what} must be a non-empty string`)

const optText = (value: unknown, what: string): string | undefined =>
  value === undefined ? undefined : text(value, what)

const state = (value: unknown): NodeState =>
  (NODE_STATES as readonly unknown[]).includes(value) ? (value as NodeState) : fail(`state must be one of ${NODE_STATES.join(', ')}`)

/** Applies a batch of plan ops, all or none. Returns the new plan and the ids it added. */
export const applyPlanOps = (plan: Plan, ops: readonly PlanOp[], now: string): { plan: Plan; added: string[] } => {
  if (!Array.isArray(ops) || ops.length === 0) fail('ops must be a non-empty list')
  const next: Plan = structuredClone(plan)
  const added: string[] = []
  for (const op of ops) {
    switch (op?.op) {
      case 'goal':
        next.goal = text(op.goal, 'goal')
        break
      case 'add': {
        const parent = op.parent ?? null
        if (parent !== null) nodeById(next, parent)
        next.seq += 1
        const node: PlanNode = {
          id: 'n' + next.seq,
          title: text(op.title, 'title'),
          parent,
          state: op.state === undefined ? 'todo' : state(op.state),
          created_at: now,
          updated_at: now,
        }
        const intent = optText(op.intent, 'intent')
        const doneWhen = optText(op.done_when, 'done_when')
        if (intent) node.intent = intent
        if (doneWhen) node.done_when = doneWhen
        next.nodes.push(node)
        added.push(node.id)
        break
      }
      case 'update': {
        const node = nodeById(next, op.id)
        if (op.title !== undefined) node.title = text(op.title, 'title')
        if (op.intent !== undefined) node.intent = text(op.intent, 'intent')
        if (op.done_when !== undefined) node.done_when = text(op.done_when, 'done_when')
        if (op.state !== undefined) {
          const to = state(op.state)
          if (to === 'done') fail(`mark ${node.id} done with pm_done, which takes the evidence`)
          node.state = to
        }
        if (op.parent !== undefined) {
          if (op.parent !== null) {
            nodeById(next, op.parent)
            if (pathOf(next, op.parent).some(p => p.id === node.id)) fail(`${node.id} cannot move under its own descendant`)
          }
          node.parent = op.parent
        }
        node.updated_at = now
        break
      }
      case 'drop': {
        const node = nodeById(next, op.id)
        node.state = 'dropped'
        if (op.why) node.evidence = `dropped: ${op.why}`
        node.updated_at = now
        break
      }
      default:
        fail(`${JSON.stringify((op as { op?: unknown })?.op)} is not one of add, update, drop or goal`)
    }
  }
  return { plan: next, added }
}

export const markDone = (plan: Plan, id: string, evidence: string, now: string): Plan => {
  const next = structuredClone(plan)
  const node = nodeById(next, id)
  node.evidence = text(evidence, 'evidence')
  node.state = 'done'
  node.updated_at = now
  return next
}

/**
 * Moves every settled subtree that the focus stack does not touch out of the plan. The
 * size limit counts what is kept, so finished work must leave or nothing new fits.
 */
export const archiveSettled = (project: Project): { project: Project; archived: PlanNode[] } => {
  const onStack = new Set(project.focus.map(f => f.node))
  const memo = new Map<string, boolean>()
  const quiet = (n: PlanNode): boolean => {
    const seen = memo.get(n.id)
    if (seen !== undefined) return seen
    const ok = !isOpen(n) && !onStack.has(n.id) && children(project.plan, n.id).every(quiet)
    memo.set(n.id, ok)
    return ok
  }
  const archived = project.plan.nodes.filter(quiet)
  if (!archived.length) return { project, archived }
  const gone = new Set(archived.map(n => n.id))
  const plan = { ...project.plan, nodes: project.plan.nodes.filter(n => !gone.has(n.id)), archived: (project.plan.archived ?? 0) + archived.length }
  return { project: { ...project, plan }, archived }
}

// ---- focus stack --------------------------------------------------------------

export type FocusOp =
  | { op: 'push'; node: string; why?: string }
  | { op: 'detour'; title: string; why: string; intent?: string }
  | { op: 'pop' }
  | { op: 'switch'; node: string; why?: string }

export type FocusResult = { project: Project; message: string }

/** Push a plan node, push a new detour node under the current focus, pop back, or switch the whole stack to one node. */
export const applyFocus = (project: Project, op: FocusOp, now: string): FocusResult => {
  const p: Project = structuredClone(project)
  const top = p.focus.at(-1)
  const label = (id: string) => pathOf(p.plan, id).map(n => n.title).join(' › ')
  const activate = (id: string) => {
    const n = nodeById(p.plan, id)
    if (n.state === 'todo') {
      n.state = 'doing'
      n.updated_at = now
    }
  }
  switch (op?.op) {
    case 'push': {
      nodeById(p.plan, op.node)
      if (p.focus.some(f => f.node === op.node)) fail(`${op.node} is already on the focus stack; pop back to it instead`)
      p.focus.push({ node: op.node, why: op.why, pushed_at: now })
      activate(op.node)
      return { project: p, message: `Focus: ${label(op.node)}` }
    }
    case 'detour': {
      const parent = top?.node ?? null
      const { plan, added } = applyPlanOps(p.plan, [{ op: 'add', title: op.title, parent, intent: op.intent, state: 'doing' }], now)
      p.plan = plan
      const id = added[0]!
      nodeById(p.plan, id).detour = true
      p.focus.push({ node: id, why: text(op.why, 'why'), pushed_at: now })
      const back = top ? ` When it is done, pop back to: ${label(top.node)}.` : ''
      return { project: p, message: `Detour ${id}: ${label(id)}.${back}` }
    }
    case 'pop': {
      if (!top) fail('the focus stack is empty')
      p.focus.pop()
      const left = nodeById(p.plan, top!.node)
      const warn = isOpen(left) && left.state !== 'review' ? ` (${left.id} is still ${left.state}: mark it with pm_done or pm_plan)` : ''
      const now_ = p.focus.at(-1)
      return { project: p, message: `Popped ${left.id}${warn}. ${now_ ? `Back to: ${label(now_.node)}` : 'The focus stack is empty: ask the human what is next.'}` }
    }
    case 'switch': {
      nodeById(p.plan, op.node)
      p.focus = [{ node: op.node, why: op.why, pushed_at: now }]
      activate(op.node)
      return { project: p, message: `Focus switched to: ${label(op.node)} (stack cleared)` }
    }
    default:
      return fail('op must be push, detour, pop or switch')
  }
}

// ---- decisions and questions ----------------------------------------------------

export const activeDecisions = (decisions: readonly Decision[]): Decision[] => {
  const replaced = new Set(decisions.map(d => d.supersedes).filter(Boolean))
  return decisions.filter(d => !replaced.has(d.id))
}

export const addDecision = (
  project: Project,
  input: { text: string; quote?: string; node?: string; supersedes?: string },
  now: string,
): Decision => {
  if (input.node) nodeById(project.plan, input.node)
  if (input.supersedes && !project.decisions.some(d => d.id === input.supersedes)) fail(`no decision ${input.supersedes}`)
  const d: Decision = { id: 'D' + (project.decisions.length + 1), at: now, text: text(input.text, 'text'), by: 'human' }
  if (input.quote) d.quote = input.quote
  if (input.node) d.node = input.node
  if (input.supersedes) d.supersedes = input.supersedes
  return d
}

export const addQuestion = (project: Project, input: { text: string; node?: string }, now: string): Question => {
  if (input.node) nodeById(project.plan, input.node)
  const q: Question = { id: 'Q' + (project.questions.length + 1), text: text(input.text, 'text'), status: 'open', asked_at: now }
  if (input.node) q.node = input.node
  return q
}

// ---- ending -------------------------------------------------------------------

/** The open nodes, for an ending proposal: the human sees what would be left. */
export const openNodes = (plan: Plan): PlanNode[] => plan.nodes.filter(isOpen)

/** The PM proposes ending: one open question, reused while it stands. */
export const proposeEnd = (project: Project, summary: string, now: string): { project: Project; question: Question } => {
  const standing = project.questions.find(q => q.end && q.status === 'open')
  const open = openNodes(project.plan)
  const left = open.length ? ` Still open: ${open.slice(0, 10).map(n => `${n.id} ${n.title}`).join(', ')}${open.length > 10 ? ` (+${open.length - 10})` : ''}.` : ''
  const asked = `End this plan? ${text(summary, 'summary')}${left}`
  if (standing) {
    const question = { ...standing, text: asked, asked_at: now }
    return { project: { ...project, questions: project.questions.map(q => (q.id === standing.id ? question : q)) }, question }
  }
  const question: Question = { ...addQuestion(project, { text: asked }, now), end: true }
  return { project: { ...project, questions: [...project.questions, question] }, question }
}

/** Ends the plan; an open ending proposal is answered by it. */
export const endPlan = (project: Project, summary: string, now: string, quote?: string): Project => ({
  ...project,
  ended: { at: now, summary: text(summary, 'summary'), ...(quote ? { quote } : {}) },
  questions: project.questions.map(q => (q.end && q.status === 'open' ? { ...q, status: 'answered' as const, answer: quote ?? summary, answered_at: now } : q)),
})

export const answerQuestion = (questions: readonly Question[], id: string, answer: string | undefined, now: string, withdraw = false): Question[] => {
  const q = questions.find(x => x.id === id) ?? fail(`no question ${id}`)
  if (q.status !== 'open') fail(`${id} is already ${q.status}`)
  const settled: Question = withdraw
    ? { ...q, status: 'withdrawn', answered_at: now }
    : { ...q, status: 'answered', answer: text(answer, 'answer'), answered_at: now }
  return questions.map(x => (x.id === id ? settled : x))
}

/** The decisions that bind work on a node: global ones and those on the node or its ancestors. */
export const decisionsFor = (project: Project, nodeId?: string): Decision[] => {
  const onPath = new Set(nodeId ? pathOf(project.plan, nodeId).map(n => n.id) : [])
  return activeDecisions(project.decisions).filter(d => !d.node || onPath.has(d.node))
}

// ---- notes -----------------------------------------------------------------------

/** Appends a line to the Permanent or Temporary section of notes.md, creating the section if it is missing. */
export const appendNote = (notes: string, section: 'permanent' | 'temporary', line: string): string => {
  const heading = section === 'permanent' ? '## Permanent' : '## Temporary'
  const entry = `- ${text(line, 'text').replace(/\n+/g, ' ')}`
  const lines = notes.split('\n')
  const start = lines.findIndex(l => l.trim() === heading)
  if (start === -1) return `${notes.trimEnd()}\n\n${heading}\n\n${entry}\n`
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l))
  if (end === -1) end = lines.length
  while (end > start + 1 && lines[end - 1]!.trim() === '') end -= 1
  lines.splice(end, 0, entry)
  return lines.join('\n').replace(/\n*$/, '\n')
}

/** Removes the one line of a section that contains `match`. */
export const removeNote = (notes: string, section: 'permanent' | 'temporary', match: string): string => {
  const m = text(match, 'match')
  const heading = section === 'permanent' ? '## Permanent' : '## Temporary'
  const lines = notes.split('\n')
  const start = lines.findIndex(l => l.trim() === heading)
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l))
  if (end === -1) end = lines.length
  const hits = start === -1 ? [] : lines.map((l, i) => i).filter(i => i > start && i < end && lines[i]!.startsWith('- ') && lines[i]!.includes(m))
  if (hits.length !== 1) fail(`${hits.length} ${section} note lines contain that text; give text that matches exactly one`)
  lines.splice(hits[0]!, 1)
  return lines.join('\n')
}

export const noteSection = (notes: string, section: 'permanent' | 'temporary'): string => {
  const heading = section === 'permanent' ? '## Permanent' : '## Temporary'
  const lines = notes.split('\n')
  const start = lines.findIndex(l => l.trim() === heading)
  if (start === -1) return ''
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l))
  if (end === -1) end = lines.length
  return lines.slice(start + 1, end).join('\n').trim()
}
