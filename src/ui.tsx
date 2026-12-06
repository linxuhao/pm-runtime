// What the human sees: one line above the prompt, and a pane with the whole picture.
import { atom, read, update } from 'claude-code'

import { activeDecisions, children, type Project } from './core/model'
import { focusPath } from './core/render'

export const PANE_ID = 'pm-runtime'

// The pane and the band draw from this; `.pm/` stays the source of truth.
const viewAtom = atom({ plugin: 'pm-runtime', key: 'view' } as const, null as View | null, { shape: 'view-1' })

export type View = {
  goal: string
  focus: string
  tree: { depth: number; mark: string; label: string; isFocus: boolean }[]
  decisions: string[]
  questions: string[]
}

const MARK: Record<string, string> = { todo: '○', doing: '▶', review: '?', done: '✓', dropped: '–', blocked: '!' }

export const toView = (project: Project): View => {
  const stack = new Set(project.focus.map(f => f.node))
  const top = project.focus.at(-1)?.node
  const tree: View['tree'] = []
  const walk = (parent: string | null, depth: number) => {
    for (const n of children(project.plan, parent)) {
      tree.push({ depth, mark: MARK[n.state] ?? '?', label: `${n.id} ${n.title}${n.detour ? ' (detour)' : ''}`, isFocus: n.id === top || (stack.has(n.id) && false) })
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

export async function publishView($: any, project: Project | undefined) {
  const view = project ? toView(project) : null
  await update($, viewAtom, () => view)
}

export async function drawBand($: any, e: any, next: any) {
  const v: View | null = await read($, viewAtom)
  if (!v || e.props?.hasSurvey) return next(e)
  const { Box, Text, Button } = $.ui.resolve(e)
  const width = Math.max(20, (e.props?.bodyColumns ?? 80) - 12)
  const line = `pm ▸ ${v.focus}`
  return (
    <Box>
      <Text dimColor>{line.length > width ? `${line.slice(0, width - 1)}…` : line} </Text>
      <Button key="pm-open" label="plan" plain onPress={() => $.ui.open({ id: PANE_ID, title: 'pm-runtime' })} />
    </Box>
  )
}

export async function drawPane($: any, e: any) {
  const v: View | null = await read($, viewAtom)
  const { Box, Text } = $.ui.resolve(e)
  if (!v) return <Text dimColor>No .pm/ in this project yet.</Text>
  return (
    <Box flexDirection="column">
      <Text bold>{v.goal}</Text>
      <Text dimColor>focus: {v.focus}</Text>
      <Text> </Text>
      {v.tree.map(row => (
        <Text bold={row.isFocus} dimColor={row.mark === '✓' || row.mark === '–'}>
          {'  '.repeat(row.depth)}{row.mark} {row.label}{row.isFocus ? '  ◀' : ''}
        </Text>
      ))}
      <Text> </Text>
      <Text bold>Decisions ({v.decisions.length})</Text>
      {v.decisions.length ? v.decisions.map(d => <Text>{d}</Text>) : <Text dimColor>none yet</Text>}
      <Text> </Text>
      <Text bold>Open questions ({v.questions.length})</Text>
      {v.questions.length ? v.questions.map(q => <Text>{q}</Text>) : <Text dimColor>none</Text>}
    </Box>
  )
}
