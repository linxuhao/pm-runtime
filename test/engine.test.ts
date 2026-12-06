// The adapter against the engine itself: `claude plugin test .`
// Each hook a test registers with `on` stands for the engine beneath the plugin; a call on `$`
// is answered `{ value }`, an event by its own result.
import { expect, test } from 'claude-code/testing'

const ROOT = '/work/repo'
// What the plugin last kept with the transcript, by key, as seen beneath it.
const KEPT = new Map<string, unknown>()
const kept = async (_$: any, key: string) => KEPT.get(key) as any
const T = (name: string) => `mcp__pm-runtime__${name}`

/** The engine's answers a session needs; $.state is the kit's own. */
function engine(on: any) {
  KEPT.clear()
  on('state.set', (_: any, e: any, next: any) => {
    if (e.plugin === 'pm-runtime') KEPT.set(e.key, e.value)
    return next(e)
  })
  const tools: string[] = []
  const commands: string[] = []
  on('tool.register', (_: any, e: any) => {
    tools.push(e.name)
    return { value: { name: T(e.name) } }
  })
  on('command.register', (_: any, e: any) => {
    commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text, context: e.context }))
  // Beneath the plugin: what reached the engine, and its answers.
  const seen = { agentPrompt: '' }
  on('tool.call', (_: any, e: any) => {
    if (e.tool === 'Agent') seen.agentPrompt = e.prompt
    return { result: e.tool === 'Agent' ? { agentId: 'a1', status: 'async_launched' } : {} }
  })
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'summary', toolUses: [] }] }))
  on('agent.report', (_: any, e: any) => ({ text: e.text }))
  on('turn.start', (_: any, e: any) => e)
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('tool.offer', () => ({ isOffered: true }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.version', () => ({ value: { version: '2.1.335', base: '2.1.335', builtAt: '' } }))
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return h(Text, null, 'engine')
  })
  return { tools, commands, seen }
}

const start = ($: any) => $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
const call = ($: any, name: string, input: Record<string, unknown>) => $.tool.run({ tool: T(name), ...input })
const say = ($: any, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })

async function seeded($: any, on: any) {
  const disk = engine(on)
  await start($)
  await call($, 'pm_init', { goal: 'Ship search' })
  await call($, 'pm_plan', { ops: [{ op: 'add', title: 'Search API' }, { op: 'add', title: 'ranking', parent: 'n1', done_when: 'p95 < 50ms' }] })
  await call($, 'pm_focus', { op: 'push', node: 'n2' })
  return disk
}

test('before pm_init only pm_init and /pm are registered; pm_init starts the plan and registers the rest', async ($, on) => {
  const disk = engine(on)
  await start($)
  expect(disk.tools).toEqual(['pm_init'])
  expect(disk.commands).toEqual(['pm'])
  const ran = await call($, 'pm_init', { goal: 'Ship search' })
  expect(JSON.stringify(ran)).toContain('Working as the project')
  expect((await kept($, 'project')).plan.goal).toBe('Ship search')
  expect(disk.tools).toContain('pm_focus')
})

test('the first human prompt carries the brief and the pin; the next one only the pin', async ($, on) => {
  await seeded($, on)
  const first = await say($, 'let us start')
  expect(first.context?.join('\n')).toContain('<pm-brief>')
  expect(first.context?.join('\n')).toContain('focus: Search API › ranking')
  const second = await say($, 'next')
  const ctx = second.context?.join('\n') ?? ''
  expect(ctx).not.toContain('<pm-brief>')
  expect(ctx).toContain('[pm] n2 done when: p95 < 50ms')
  expect(ctx.split('\n').length <= 6).toBe(true)
})

test('a prompt that is not the human\'s gets no pin and is not kept as a quote source', async ($, on) => {
  await seeded($, on)
  const r = await $.prompt.submit({ text: 'task done', wait: false, origin: { kind: 'task-notification' } } as any)
  expect(r.context ?? []).toEqual([])
  expect(JSON.stringify((await kept($, 'prompts')) ?? [])).not.toContain('task done')
})

test('a decision needs the human\'s own words', async ($, on) => {
  await seeded($, on)
  await say($, '就用 SQLite，不要 Postgres')
  const ok = await call($, 'pm_decide', { text: 'SQLite, not Postgres', quote: '就用SQLite，不要Postgres' })
  expect(JSON.stringify(ok)).toContain('Recorded D1')
  const bad = await call($, 'pm_decide', { text: 'use Redis', quote: 'use Redis' })
  expect(JSON.stringify(bad)).toContain('quote not found')
  expect((await kept($, 'decisions')).length).toBe(1)
})

test('a worker dispatch keeps the PM\'s prompt and appends <pm-context>; its report moves the node to review', async ($, on) => {
  const disk = await seeded($, on)
  await say($, 'p95 budget is 50ms, final')
  await call($, 'pm_decide', { text: 'p95 budget is 50ms', quote: 'p95 budget is 50ms', node: 'n1' })
  await $.tool.call({ tool: 'Agent', description: 'tune ranking', prompt: 'Profile the ranker and cut p95. Try caching first.', subagent_type: 'pm-runtime:worker' } as any)
  const seen = disk.seen.agentPrompt
  expect(seen.startsWith('Profile the ranker and cut p95. Try caching first.')).toBe(true)
  expect(seen).toContain('<pm-context>')
  expect(seen).toContain('Node n2: ranking')
  expect(seen).toContain('D1 (n1): p95 budget is 50ms')
  await $.agent.report({ agentId: 'a1', subagentType: 'pm-runtime:worker', provider: { kind: 'plugin', name: 'pm-runtime' }, status: 'completed', text: 'p95 now 41ms; commit abc123' } as any)
  expect((await kept($, 'project')).plan.nodes.find((n: any) => n.id === 'n2').state).toBe('review')
  expect(JSON.stringify(await kept($, 'log'))).toContain('p95 now 41ms')
})

test('a compaction ends with the brief', async ($, on) => {
  await seeded($, on)
  const r = await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'a long conversation', toolUses: [] }] } as any)
  const last = (r as any).messages.at(-1)
  expect(last.text).toContain('<pm-brief>')
  expect(last.text).toContain('Search API › ranking')
})

test('a turn that edited files without a pm_log is nudged on the next prompt', async ($, on) => {
  await seeded($, on)
  await say($, 'go')
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/src/a.ts`, old_string: 'a', new_string: 'b' } as any)
  await $.turn.complete({ turnId: 't1', answer: 'edited', reason: 'end' } as any)
  const next = await say($, 'and now?')
  expect(next.context?.join('\n')).toContain('without a pm_log')
})

const PRESENTATION = { isFullscreen: false, columns: 100 }
const pm = ($: any, args: string) => $.command.run({ command: 'pm', args, origin: { kind: 'composer' }, presentation: PRESENTATION })

test('workers are not offered the pm tools; the main session is', async ($, on) => {
  await seeded($, on)
  const worker = await $.tool.offer({ tool: T('pm_plan'), provider: { kind: 'plugin', name: 'pm-runtime' }, for: 'list', agentId: 'a1', subagentType: 'pm-runtime:worker' } as any)
  expect(worker.isOffered).toBe(false)
  const main = await $.tool.offer({ tool: T('pm_plan'), provider: { kind: 'plugin', name: 'pm-runtime' }, for: 'list' } as any)
  expect(main.isOffered).toBe(true)
  const other = await $.tool.offer({ tool: 'Read', provider: { kind: 'engine' }, for: 'list', agentId: 'a1', subagentType: 'pm-runtime:worker' } as any)
  expect(other.isOffered).toBe(true)
})

test('/pm prints the brief, records a human decision without a quote, and answers a question', async ($, on) => {
  await seeded($, on)
  await call($, 'pm_ask', { text: 'which bench?', node: 'n2' })
  const status = await pm($, '')
  expect(status.text).toContain('<pm-brief>')
  const d = await pm($, 'decide no Postgres')
  expect(d.text).toContain('Recorded D1')
  expect((await kept($, 'decisions'))[0]).toEqual(expect.objectContaining({ text: 'no Postgres', by: 'human' }))
  const a = await pm($, 'answer Q1 the nightly one')
  expect(a.text).toContain('Answered Q1')
  expect((await kept($, 'project')).questions[0].answer).toBe('the nightly one')
  const doctor = await pm($, 'doctor')
  expect(doctor.text).toContain('plan in this session: yes')
})

test('the band shows the focus path and the pane the plan, on every surface', async ($, on) => {
  await seeded($, on)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const band = await $.ui.mount({
      plugin: 'pm-runtime', surface, component: 'AbovePrompt', requestId: 'band',
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} },
    } as any)
    expect((await band.find({ type: 'Text', text: /pm ▸ Search API › ranking/ }))).toBeTruthy()
    await band.unmount()
    const pane = await $.ui.mount({
      plugin: 'pm-runtime', surface, component: 'Pane', requestId: 'pm-runtime',
      props: { title: 'pm-runtime', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
    } as any)
    expect((await pane.find({ type: 'Text', text: /n2 ranking/ }))).toBeTruthy()
    await pane.unmount()
  }
})
