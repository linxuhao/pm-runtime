// GENERATED from core/render.ts by scripts/sync-core.mjs. Do not edit: edit core/render.ts and run npm run sync.
// What the model reads: the per-turn [pm] lines, the full brief, and the <pm-context> block a
// worker gets. Each has a budget; test/unit/render.spec.ts measures them.

import {
  activeDecisions, children, decisionsFor, noteSection, nodeById, pathOf,
  type Decision, type PlanNode, type Project,
} from './model'

export const PM_MAX_LINES = 6
/** Temporary notes are what is in flight; the brief shows the newest lines of them. */
export const BRIEF_TEMP_LINES = 40
/** Permanent notes are durable and shown whole, except in a worker's context. */
export const CONTEXT_NOTES_CHARS = 4_000
const DECISION_CHARS = 300
const MARK: Record<PlanNode['state'], string> = {
  todo: '[ ]', doing: '[>]', review: '[?]', done: '[x]', dropped: '[-]', blocked: '[!]',
}

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`)
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

export const focusPath = (project: Project): string => {
  const top = project.focus.at(-1)
  if (!top) return '(none)'
  return pathOf(project.plan, top.node)
    .map(n => (n.detour ? `[detour] ${n.title}` : n.title))
    .join(' › ')
}

const inReview = (project: Project) => project.plan.nodes.filter(n => n.state === 'review').map(n => n.id)

/** Agent id → node, for the workers dispatched that have not reported. */
export type Workers = Readonly<Record<string, string>>

/** isWake: the lines go beside a message that is not the human's. */
export type LineFacts = { turnsSinceLog: number; nudges: readonly string[]; workers?: Workers; isWake?: boolean }

const OUTSIDE = '[pm] outside the focus? say so, and ask the human: new node, detour, or replan?'
/** What to do with a message that woke the session: the method's rule for it, in one line. */
export const WAKE_LINE = '[pm] this message is not the human\'s. Serves the focus? deal with it. Does not, but cannot wait? pm_focus detour, then pop. ' +
  'Else pm_note it. Then take up what you were doing. A change of plan? ask the human.'

/** At most PM_MAX_LINES lines, sent beside every prompt the human types and every message that wakes the session. */
export const renderLines = (project: Project, facts: LineFacts): string => {
  const top = project.focus.at(-1)
  const node = top ? nodeById(project.plan, top.node) : undefined
  const open = project.questions.filter(q => q.status === 'open').length
  const review = inReview(project)
  const out = Object.keys(facts.workers ?? {}).length
  const lines = [
    `[pm] goal: ${clip(oneLine(project.plan.goal), 160)}`,
    `[pm] focus: ${clip(focusPath(project), 200)}${top?.why ? ` (why: ${clip(oneLine(top.why), 80)})` : ''}`,
  ]
  if (node) lines.push(`[pm] ${node.id} done when: ${clip(oneLine(node.done_when ?? node.intent ?? '(not stated: agree it with the human)'), 200)}`)
  const counts = [
    review.length ? `review waiting: ${clip(review.join(', '), 60)}` : '',
    out ? `workers out: ${out}` : '',
    `open questions: ${open}`,
    `decisions in force: ${activeDecisions(project.decisions).length}`,
    `last pm_log ${facts.turnsSinceLog} turn(s) ago`,
  ].filter(Boolean)
  lines.push(`[pm] ${counts.join(' · ')}`)
  // Every nudge is shown: one line, each clipped, none dropped.
  if (facts.nudges.length) lines.push(`[pm] ${facts.nudges.map(n => clip(oneLine(n), 220)).join(' · ')}`)
  if (facts.isWake) lines.push(WAKE_LINE)
  else if (!facts.nudges.length) lines.push(OUTSIDE)
  return lines.slice(0, PM_MAX_LINES).join('\n')
}

const treeLines = (project: Project, onStack: Set<string>): string[] => {
  const out: string[] = []
  const walk = (parent: string | null, depth: number) => {
    for (const n of children(project.plan, parent)) {
      const settled = n.state === 'done' || n.state === 'dropped'
      const kids = children(project.plan, n.id)
      out.push(`${'  '.repeat(depth)}${MARK[n.state]} ${n.id} ${clip(n.title, 80)}${n.detour ? ' (detour)' : ''}${n.id === project.focus.at(-1)?.node ? '  ◀ focus' : onStack.has(n.id) ? '  ◀ on stack' : ''}`)
      // A settled subtree folds into its root, so a long plan stays short.
      if (settled && kids.length && !kids.some(k => onStack.has(k.id))) {
        out.push(`${'  '.repeat(depth + 1)}… ${kids.length} settled`)
      } else {
        walk(n.id, depth + 1)
      }
    }
  }
  walk(null, 0)
  return out
}

const decisionLine = (d: Decision) =>
  `- ${d.id}${d.node ? ` (${d.node})` : ''}: ${clip(oneLine(d.text), DECISION_CHARS)}${d.supersedes ? ` [replaces ${d.supersedes}]` : ''}`

const workerLines = (workers: Workers) => {
  const ids = Object.keys(workers)
  return ids.length ? [`Workers out, no report yet: ${ids.map(a => `${a} on ${workers[a]}`).join(', ')}`] : []
}

/**
 * The whole picture: at session start, after /clear or a resume, and after a compaction.
 * What binds comes first (focus, decisions, notes, questions); the tree, the longest part,
 * comes last.
 */
export const renderBrief = (project: Project, workers: Workers = {}): string => {
  const onStack = new Set(project.focus.map(f => f.node))
  const decisions = activeDecisions(project.decisions)
  const open = project.questions.filter(q => q.status === 'open')
  const permanent = noteSection(project.notes, 'permanent')
  const temp = noteSection(project.notes, 'temporary').split('\n').filter(l => l.trim())
  const top = project.focus.at(-1)
  const node = top ? nodeById(project.plan, top.node) : undefined
  const review = inReview(project)
  const parts = ['<pm-brief>', `Goal: ${oneLine(project.plan.goal)}`, `Current focus: ${focusPath(project)}${node ? ` (${node.id})` : ''}`]
  if (node?.intent) parts.push(`Intent: ${oneLine(node.intent)}`)
  if (node?.done_when) parts.push(`Done when: ${oneLine(node.done_when)}`)
  parts.push(`Focus stack (top is current): ${project.focus.length ? project.focus.map(f => f.node).join(' → ') : '(empty)'}`)
  if (review.length) parts.push(`Waiting for your review: ${review.join(', ')}`)
  parts.push(...workerLines(workers))
  parts.push('', `Decisions the human made (${decisions.length} in force; they bind all work):`)
  parts.push(...(decisions.length ? decisions.map(decisionLine) : ['(none yet)']))
  parts.push('', `Open questions for the human (${open.length}):`, ...(open.length ? open.map(q => `- ${q.id}${q.node ? ` (${q.node})` : ''}: ${oneLine(q.text)}`) : ['(none)']))
  if (permanent) parts.push('', 'Permanent notes (yours, not the human\'s decisions):', permanent)
  if (temp.length) {
    parts.push('', 'Temporary notes (in flight):')
    if (temp.length > BRIEF_TEMP_LINES) parts.push(`(${temp.length - BRIEF_TEMP_LINES} older lines: pm_status all: true)`)
    parts.push(...temp.slice(-BRIEF_TEMP_LINES))
  }
  parts.push('', 'Plan ([ ] todo, [>] doing, [?] review, [x] done, [-] dropped, [!] blocked):')
  parts.push(...(project.plan.nodes.length ? treeLines(project, onStack) : ['(no nodes yet: build the plan with the human, pm_plan)']))
  if (project.plan.archived) parts.push(`(${project.plan.archived} settled nodes archived: pm_status all: true)`)
  parts.push('</pm-brief>')
  return parts.join('\n')
}

/**
 * The facts appended to a worker's or reviewer's prompt. Facts only: the PM writes the brief itself.
 * time is the PM's time line (contextTimeLine), none when the time lines are off.
 */
export const renderPmContext = (project: Project, nodeId: string | undefined, time?: string): string => {
  const lines = ['<pm-context>', `Project goal: ${oneLine(project.plan.goal)}`]
  if (nodeId) {
    const node = nodeById(project.plan, nodeId)
    lines.push(`Node ${node.id}: ${node.title}`, `Path: ${pathOf(project.plan, node.id).map(n => n.title).join(' › ')}`)
    if (node.intent) lines.push(`Intent: ${oneLine(node.intent)}`)
    if (node.done_when) lines.push(`Done when: ${oneLine(node.done_when)}`)
  }
  const ds = decisionsFor(project, nodeId)
  lines.push(`Decisions in force that bind this work (${ds.length}):`, ...(ds.length ? ds.map(decisionLine) : ['(none)']))
  const qs = project.questions.filter(q => q.status === 'open' && (!q.node || q.node === nodeId))
  if (qs.length) lines.push('Questions still open with the human (do not decide these yourself):', ...qs.map(q => `- ${q.id}: ${oneLine(q.text)}`))
  const notes = noteSection(project.notes, 'permanent')
  if (notes) lines.push('Design notes the PM keeps (facts found so far, not the human\'s decisions):', clip(notes, CONTEXT_NOTES_CHARS))
  if (time) lines.push(time)
  lines.push('</pm-context>')
  return lines.join('\n')
}
