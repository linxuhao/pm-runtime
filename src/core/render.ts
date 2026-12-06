// What the model reads: the per-turn pin, the full brief, and the <pm-context> block a
// worker gets. Each has a budget; test/unit/render.spec.ts measures them.

import {
  activeDecisions, children, decisionsFor, noteSection, nodeById, pathOf,
  type Decision, type PlanNode, type Project,
} from './model'

export const PIN_MAX_LINES = 6
export const BRIEF_DECISIONS = 30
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

export type PinFacts = { turnsSinceLog: number; nudges: readonly string[] }

/** At most PIN_MAX_LINES lines, sent beside every prompt the human types. */
export const renderPin = (project: Project, facts: PinFacts): string => {
  const top = project.focus.at(-1)
  const node = top ? nodeById(project.plan, top.node) : undefined
  const open = project.questions.filter(q => q.status === 'open').length
  const lines = [
    `[pm] goal: ${clip(oneLine(project.plan.goal), 160)}`,
    `[pm] focus: ${clip(focusPath(project), 200)}${top?.why ? ` (why: ${clip(oneLine(top.why), 80)})` : ''}`,
  ]
  if (node) lines.push(`[pm] ${node.id} done when: ${clip(oneLine(node.done_when ?? node.intent ?? '(not stated: agree it with the human)'), 200)}`)
  lines.push(
    `[pm] open questions: ${open} · decisions in force: ${activeDecisions(project.decisions).length} · last pm_log ${facts.turnsSinceLog} turn(s) ago`,
  )
  const nudge = facts.nudges[0]
  lines.push(
    nudge
      ? `[pm] ${clip(nudge, 240)}`
      : '[pm] if this request is outside the focus, say so and ask: new node, detour, or replan?',
  )
  return lines.slice(0, PIN_MAX_LINES).join('\n')
}

const treeLines = (project: Project, onStack: Set<string>): string[] => {
  const out: string[] = []
  const walk = (parent: string | null, depth: number) => {
    for (const n of children(project.plan, parent)) {
      const settled = n.state === 'done' || n.state === 'dropped'
      const kids = children(project.plan, n.id)
      out.push(`${'  '.repeat(depth)}${MARK[n.state]} ${n.id} ${clip(n.title, 80)}${n.detour ? ' (detour)' : ''}${onStack.has(n.id) ? '  ◀ focus' : ''}`)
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
  `- ${d.id}${d.node ? ` (${d.node})` : ''}: ${oneLine(d.text)}${d.supersedes ? ` [replaces ${d.supersedes}]` : ''}`

/** The whole picture: at session start, after /clear or a resume, and after a compaction. */
export const renderBrief = (project: Project): string => {
  const onStack = new Set(project.focus.map(f => f.node))
  const decisions = activeDecisions(project.decisions)
  const shown = decisions.slice(-BRIEF_DECISIONS)
  const open = project.questions.filter(q => q.status === 'open')
  const temp = noteSection(project.notes, 'temporary')
  const top = project.focus.at(-1)
  const node = top ? nodeById(project.plan, top.node) : undefined
  const parts = [
    '<pm-brief>',
    `Goal: ${oneLine(project.plan.goal)}`,
    '',
    'Plan ([ ] todo, [>] doing, [?] review, [x] done, [-] dropped, [!] blocked):',
    ...(project.plan.nodes.length ? treeLines(project, onStack) : ['(no nodes yet: build the plan with the human, pm_plan)']),
    '',
    `Focus stack (top is current): ${project.focus.length ? project.focus.map(f => f.node).join(' → ') : '(empty)'}`,
    `Current: ${focusPath(project)}`,
  ]
  if (node) {
    if (node.intent) parts.push(`Intent: ${oneLine(node.intent)}`)
    if (node.done_when) parts.push(`Done when: ${oneLine(node.done_when)}`)
  }
  parts.push('', `Decisions the human made (${decisions.length} in force; they bind all work):`)
  if (decisions.length > shown.length) parts.push(`(${decisions.length - shown.length} older ones: pm_status with all: true)`)
  parts.push(...(shown.length ? shown.map(decisionLine) : ['(none yet)']))
  parts.push('', `Open questions for the human (${open.length}):`, ...(open.length ? open.map(q => `- ${q.id}${q.node ? ` (${q.node})` : ''}: ${oneLine(q.text)}`) : ['(none)']))
  if (temp) parts.push('', 'Temporary notes:', temp)
  parts.push('</pm-brief>')
  return parts.join('\n')
}

export const renderAllDecisions = (project: Project): string =>
  activeDecisions(project.decisions).map(decisionLine).join('\n') || '(none)'

/** The facts appended to a worker's or reviewer's prompt. Facts only: the PM writes the brief itself. */
export const renderPmContext = (project: Project, nodeId: string | undefined): string => {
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
  lines.push('</pm-context>')
  return lines.join('\n')
}
