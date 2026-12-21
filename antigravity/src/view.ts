// GENERATED from core/view.ts by scripts/sync-core.mjs. Do not edit: edit core/view.ts and run npm run sync.
// What the human sees, as data: the band and the pane in hooks/register.tsx draw from it.
import { activeDecisions, children, type Project } from './model'
import { focusPath } from './render'

export const PANE_ID = 'pm-runtime'

export type View = {
  goal: string
  focus: string
  tree: { depth: number; mark: string; label: string; isFocus: boolean }[]
  decisions: string[]
  questions: string[]
}

const MARK: Record<string, string> = { todo: '○', doing: '▶', review: '?', done: '✓', dropped: '–', blocked: '!' }

export const toView = (project: Project): View => {
  const top = project.focus.at(-1)?.node
  const tree: View['tree'] = []
  const walk = (parent: string | null, depth: number) => {
    for (const n of children(project.plan, parent)) {
      tree.push({ depth, mark: MARK[n.state] ?? '?', label: `${n.id} ${n.title}${n.detour ? ' (detour)' : ''}`, isFocus: n.id === top })
      walk(n.id, depth + 1)
    }
  }
  walk(null, 0)
  return {
    goal: project.plan.goal,
    focus: focusPath(project),
    tree,
    decisions: activeDecisions(project.decisions).slice(-12).map(d => `${d.id} ${d.text}`),
    questions: project.questions.filter(q => q.status === 'open').map(q => `${q.id} ${q.text}`),
  }
}
