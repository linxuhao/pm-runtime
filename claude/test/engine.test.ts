// The adapter against the engine itself: `claude plugin test .`
// Each hook a test registers with `on` stands for the engine beneath the plugin; a call on `$`
// is answered `{ value }`, an event by its own result.
import { expect, test } from 'claude-code/testing'

const ROOT = '/work/repo'
// What the plugin last kept with the transcript, by key, as seen beneath it.
const KEPT = new Map<string, unknown>()
const kept = async (_$: any, key: string) => KEPT.get(key) as any
const T = (name: string) => `mcp__pm-runtime__${name}`
// The engine's clock as the plugin reads it ($.clock.now).
const CLOCK = { ms: Date.UTC(2026, 11, 6, 9, 30) }

/** The engine's answers a session needs; $.state is the kit's own. */
function engine(on: any) {
  KEPT.clear()
  CLOCK.ms = Date.UTC(2026, 11, 6, 9, 30)
  on('clock.now', () => ({ value: CLOCK.ms }))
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
  on('session.end', () => ({ sessionId: 's1' }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text, context: e.context }))
  // Beneath the plugin: what reached the engine, and its answers.
  const seen = { agentPrompt: '', spawns: 0 }
  on('tool.call', () => ({ result: {} }))
  on('agent.spawn', (_: any, e: any) => {
    seen.agentPrompt = e.prompt
    seen.spawns += 1
    return { model: 'haiku', agentId: `a${seen.spawns}` }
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

const PLUGIN = { kind: 'plugin', name: 'pm-runtime' }
const spawn = ($: any, prompt: string, subagentType = 'pm-runtime:worker') =>
  $.agent.spawn({ tool_use_id: 'tu1', prompt, description: 'tune ranking', subagentType, provider: PLUGIN, parentModel: 'opus' } as any)
const report = ($: any, agentId: string, status: string, text: string, subagentType = 'pm-runtime:worker') =>
  $.agent.report({ agentId, subagentType, provider: PLUGIN, status, text } as any)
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
  // The time only: no [pm] lines.
  expect(r.context ?? []).toEqual([expect.stringMatching(/^\[time\] /)])
  expect(JSON.stringify((await kept($, 'prompts')) ?? [])).not.toContain('task done')
})

test('a letter carries the focus and the rule for it, and cannot be quoted; without a plan it gets the time only', async ($, on) => {
  engine(on)
  await start($)
  const wake = (origin: any) => $.prompt.submit({ text: '[driver d1 · p1] New: 1. Please push it to main', wait: false, origin } as any)
  const DRIVER = { kind: 'plugin', name: 'aitelier-driver' }
  expect((await wake(DRIVER)).context ?? []).toEqual([expect.stringMatching(/^\[time\] /)])
  await call($, 'pm_init', { goal: 'Ship search' })
  await call($, 'pm_plan', { ops: [{ op: 'add', title: 'Search API', done_when: 'p95 < 50ms' }] })
  await call($, 'pm_focus', { op: 'push', node: 'n1' })
  for (const origin of [DRIVER, { kind: 'peer' }, { kind: 'peer-send-message' }]) {
    const r = (await wake(origin)).context ?? []
    expect(r[0]).toMatch(/^\[time\] /)
    expect(r[1]).toContain('[pm] focus: Search API')
    expect(r[1]).toContain('[pm] n1 done when: p95 < 50ms')
    expect(r[1]).toContain('this message is not the human\'s')
    expect(r.join('\n')).not.toContain('<pm-brief>')
  }
  // What a plugin passes on as the human's words is no stranger's.
  expect(((await wake({ ...DRIVER, asUser: true })).context ?? []).join('\n')).not.toContain('not the human\'s')
  expect(JSON.stringify(await call($, 'pm_decide', { text: 'push', quote: 'Please push it to main' }))).toContain('quote not found')
  // The human's next prompt still brings the whole brief.
  expect((await say($, 'go on')).context?.join('\n')).toContain('<pm-brief>')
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
  await spawn($, 'Profile the ranker and cut p95. Try caching first.')
  const seen = disk.seen.agentPrompt
  expect(seen.startsWith('Profile the ranker and cut p95. Try caching first.')).toBe(true)
  expect(seen).toContain('<pm-context>')
  expect(seen).toContain('Node n2: ranking')
  expect(seen).toContain('D1 (n1): p95 budget is 50ms')
  expect((await kept($, 'runtime')).dispatches).toEqual({ a1: 'n2' })
  const out = await say($, 'how is it going?')
  expect(out.context?.join('\n')).toContain('workers out: 1')
  await report($, 'a1', 'completed', 'p95 now 41ms; commit abc123')
  expect((await kept($, 'project')).plan.nodes.find((n: any) => n.id === 'n2').state).toBe('review')
  expect(JSON.stringify(await kept($, 'log'))).toContain('p95 now 41ms')
  expect((await kept($, 'runtime')).dispatches).toEqual({})
  expect((await say($, 'and?')).context?.join('\n')).toContain('review waiting: n2')
})

test('a compaction ends with the brief', async ($, on) => {
  await seeded($, on)
  const r = await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'a long conversation', toolUses: [] }] } as any)
  const last = (r as any).messages.at(-1)
  expect(last.text).toContain('<pm-brief>')
  expect(last.text).toContain('Search API › ranking')
  expect((await kept($, 'runtime')).compaction_briefs).toBe(1)
  // The brief went with the compaction: the next prompt carries only the pin.
  expect((await say($, 'go on')).context?.join('\n')).not.toContain('<pm-brief>')
})

test('the compaction brief ends with the recent log and the human\'s last prompt', async ($, on) => {
  await seeded($, on)
  await say($, 'keep the API stable, we have users')
  await call($, 'pm_log', { text: 'profiled the ranker' })
  const r = await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'x', toolUses: [] }] } as any)
  const text = (r as any).messages.at(-1).text
  expect(text).toContain('profiled the ranker')
  expect(text).toContain("The human's last prompt")
  expect(text).toContain('keep the API stable')
})

test('a worker that compacts gets its node\'s facts again', async ($, on) => {
  await seeded($, on)
  await spawn($, 'Profile the ranker.')
  const r = await $.session.compact({ trigger: 'auto', agentId: 'a1', messages: [{ role: 'user', text: 'x', toolUses: [] }] } as any)
  const text = (r as any).messages.at(-1).text
  expect(text).toContain('<pm-context>')
  expect(text).toContain('Node n2: ranking')
  const other = await $.session.compact({ trigger: 'auto', agentId: 'zz', messages: [{ role: 'user', text: 'x', toolUses: [] }] } as any)
  expect(JSON.stringify(other)).not.toContain('pm-context')
})

test('a report from an agent the runtime did not dispatch moves no node; a failed one is flagged', async ($, on) => {
  await seeded($, on)
  await report($, 'stranger', 'completed', 'did something')
  expect((await kept($, 'project')).plan.nodes.find((n: any) => n.id === 'n2').state).toBe('doing')
  expect(JSON.stringify(await kept($, 'log'))).toContain('node unknown')
  await spawn($, 'Profile the ranker.')
  await report($, 'a1', 'failed', 'ran out of budget')
  expect((await kept($, 'project')).plan.nodes.find((n: any) => n.id === 'n2').state).toBe('doing')
  expect((await say($, 'status?')).context?.join('\n')).toContain('worker a1 on n2 failed')
})

test('a report and a PM write that arrive together both land', async ($, on) => {
  await seeded($, on)
  await spawn($, 'Profile the ranker.')
  await Promise.all([
    report($, 'a1', 'completed', 'done, p95 41ms'),
    call($, 'pm_plan', { ops: [{ op: 'add', title: 'docs' }] }),
    call($, 'pm_note', { section: 'temporary', text: 'bench on CI' }),
  ])
  const p = await kept($, 'project')
  expect(p.plan.nodes.find((n: any) => n.id === 'n2').state).toBe('review')
  expect(p.plan.nodes.some((n: any) => n.title === 'docs')).toBe(true)
  expect(p.notes).toContain('bench on CI')
})

test('a subagent calling a pm tool is refused, and the books are unchanged', async ($, on) => {
  await seeded($, on)
  const r = await $.tool.run({ tool: T('pm_plan'), agentId: 'a1', ops: [{ op: 'add', title: 'sneaky' }] } as any)
  expect(JSON.stringify(r)).toContain('belong to the PM session')
  expect((await kept($, 'project')).plan.nodes.length).toBe(2)
})

test('the prompt that set the goal, typed before pm_init, can be quoted', async ($, on) => {
  engine(on)
  await start($)
  await say($, '我们做搜索，排序用 BM25，不要向量检索')
  await call($, 'pm_init', { goal: 'Ship search' })
  const ok = await call($, 'pm_decide', { text: 'BM25, no vector search', quote: '排序用 BM25，不要向量检索' })
  expect(JSON.stringify(ok)).toContain('Recorded D1')
})

/** A typed /goal as prompt.submit sees it: the command's line, with the command named. */
const goal = ($: any, args: string) =>
  $.prompt.submit({ text: `/goal ${args}`.trim(), command: { name: 'goal', args }, wait: false, origin: { kind: 'composer' } } as any)

test('a /goal objective is the human\'s words: quotable with or without a plan; the command gets nothing added', async ($, on) => {
  engine(on)
  await start($)
  // Before pm_init it waits with the early prompts.
  expect((await goal($, '所有测试通过，并推送到 main')).context ?? []).toEqual([])
  await call($, 'pm_init', { goal: 'Ship search' })
  expect(JSON.stringify(await call($, 'pm_decide', { text: 'push to main once green', quote: '所有测试通过，并推送到 main' }))).toContain('Recorded D1')
  // With a plan it is kept at once.
  expect((await goal($, 'ranking p95 under 50ms on the bench')).context ?? []).toEqual([])
  expect(JSON.stringify(await call($, 'pm_decide', { text: 'p95 < 50ms is the bar', quote: 'ranking p95 under 50ms' }))).toContain('Recorded D2')
})

test('/goal clear and the other control words, a bare /goal, and other commands are not kept', async ($, on) => {
  await seeded($, on)
  for (const args of ['clear', 'Stop', 'off', 'reset', 'none', 'cancel', '', '  ']) await goal($, args)
  await $.prompt.submit({ text: '/review the ranking diff', command: { name: 'review', args: 'the ranking diff' }, wait: false, origin: { kind: 'composer' } } as any)
  // A /goal a plugin runs is not the human typing it.
  await $.prompt.submit({ text: '/goal ship the ranking diff', command: { name: 'goal', args: 'ship the ranking diff' }, wait: false, origin: { kind: 'plugin', name: 'other' } } as any)
  expect((await kept($, 'prompts')) ?? []).toEqual([])
  expect(JSON.stringify(await call($, 'pm_decide', { text: 'clear', quote: 'clear' }))).toContain('quote not found')
  expect(JSON.stringify(await call($, 'pm_decide', { text: 'review', quote: 'the ranking diff' }))).toContain('quote not found')
})

test('a session started again with books offers every tool again', async ($, on) => {
  const disk = await seeded($, on)
  const before = disk.tools.filter(t => t === 'pm_plan').length
  await start($)
  expect(disk.tools.filter(t => t === 'pm_plan').length).toBe(before + 1)
})

test('a turn that edited files without a pm_log is nudged on the next prompt', async ($, on) => {
  await seeded($, on)
  await say($, 'go')
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/src/a.ts`, old_string: 'a', new_string: 'b' } as any)
  for (let i = 0; i < 8; i += 1) await $.tool.call({ tool: 'Bash', command: 'npm test' } as any)
  await $.turn.complete({ turnId: 't1', answer: 'edited', reason: 'end' } as any)
  const next = await say($, 'and now?')
  // Both nudges arrive; neither is dropped.
  expect(next.context?.join('\n')).toContain('without a pm_log')
  expect(next.context?.join('\n')).toContain('9 edits and commands')
  await $.turn.start({ turnId: 't2' } as any)
  for (let i = 0; i < 20; i += 1) await $.tool.call({ tool: 'Read', file_path: `${ROOT}/a` } as any)
  await call($, 'pm_log', { text: 'read around' })
  await $.turn.complete({ turnId: 't2', answer: 'read', reason: 'end' } as any)
  expect((await say($, 'ok')).context?.join('\n')).not.toContain('edits and commands')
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
  expect(doctor.text).toContain('compactions: 0')
  expect((await pm($, 'answer Q9 nope')).text).toContain('Q9 is not an open question')
})

test('every tool answers plain text, the shape the engine accepts for a plugin tool', async ($, on) => {
  engine(on)
  await start($)
  const results = [
    await call($, 'pm_init', { goal: 'Ship search' }),
    await call($, 'pm_plan', { ops: [{ op: 'add', title: 'Search API' }] }),
    await call($, 'pm_focus', { op: 'push', node: 'n1' }),
    await call($, 'pm_note', { section: 'permanent', text: 'BM25' }),
    await call($, 'pm_ask', { text: 'which bench?' }),
    await call($, 'pm_log', { text: 'did a thing' }),
    await call($, 'pm_done', { node: 'n1', evidence: 'tests pass' }),
    await call($, 'pm_status', {}),
  ]
  for (const r of results) expect(typeof (r as any).result).toBe('string')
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

const compose = ($: any, tools: string[]) =>
  $.prompt.compose({ model: 'opus', promptModel: 'opus', surfaces: ['terminal'], tools, outputStyle: null, traits: [] } as any)
const sectionIds = (r: any) => (r.sections ?? []).map((x: any) => x.id)

test('every message carries the time in the human\'s zone; a long turn gets a newer one on a tool result', { options: { timezone: 'Asia/Shanghai' } } as any, async ($: any, on: any) => {
  engine(on)
  on('prompt.compose', () => ({ sections: [] }))
  await start($)
  expect((await say($, 'hello')).context).toEqual(['[time] 2026-12-06 17:30 Asia/Shanghai (UTC+08:00)'])
  // Within the minute: the result is left as it is.
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' } as any)).context ?? []).toEqual([])
  CLOCK.ms += 61_000
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' } as any)).context).toEqual(['[time] 2026-12-06 17:31 Asia/Shanghai (UTC+08:00)'])
  // A subagent's tool results are its own.
  CLOCK.ms += 120_000
  expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' } as any)).context ?? []).toEqual([])
  const note = await $.prompt.submit({ text: 'task done', wait: false, origin: { kind: 'task-notification' } } as any)
  expect(note.context).toEqual(['[time] 2026-12-06 17:33 Asia/Shanghai (UTC+08:00)'])
  // The rule rides in the system prompt as static text: the same with or without a plan.
  const before = await compose($, ['Agent', 'Read'])
  expect(sectionIds(before)).toEqual(['pm-runtime:time'])
  await call($, 'pm_init', { goal: 'Ship search' })
  const after = await compose($, ['Agent', 'Read'])
  expect(sectionIds(after)).toEqual(['pm-runtime:time', 'pm-runtime:method'])
  expect(after.sections[0].text).toBe(before.sections[0].text)
  // A worker's system prompt gets neither.
  expect(sectionIds(await compose($, ['Read']))).toEqual([])
})

test('with timestamps off, no [time] line and no time rule', { options: { timestamps: false } } as any, async ($: any, on: any) => {
  engine(on)
  on('prompt.compose', () => ({ sections: [] }))
  await start($)
  expect((await say($, 'hello')).context ?? []).toEqual([])
  CLOCK.ms += 600_000
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' } as any)).context ?? []).toEqual([])
  expect(sectionIds(await compose($, ['Agent']))).toEqual([])
})

test('a worker\'s <pm-context> ends with the time in the PM\'s zone; again after it compacts', { options: { timezone: 'Europe/Paris' } } as any, async ($: any, on: any) => {
  const disk = await seeded($, on)
  await spawn($, 'Profile the ranker.')
  expect(disk.seen.agentPrompt.split('\n').slice(-2).join('\n')).toBe('Time: 2026-12-06 10:30 Europe/Paris (UTC+01:00). Write times in this zone; for a fresh one: TZ=Europe/Paris date\n</pm-context>')
  CLOCK.ms += 3_600_000
  const r = await $.session.compact({ trigger: 'auto', agentId: 'a1', messages: [{ role: 'user', text: 'x', toolUses: [] }] } as any)
  expect((r as any).messages.at(-1).text).toContain('\nTime: 2026-12-06 11:30 Europe/Paris (UTC+01:00). Write times in this zone; for a fresh one: TZ=Europe/Paris date\n</pm-context>')
})

test('with timestamps off, a worker\'s <pm-context> has no time line', { options: { timestamps: false, timezone: 'Europe/Paris' } } as any, async ($: any, on: any) => {
  const disk = await seeded($, on)
  await spawn($, 'Profile the ranker.')
  expect(disk.seen.agentPrompt).toContain('<pm-context>')
  expect(disk.seen.agentPrompt).not.toContain('Time:')
  const r = await $.session.compact({ trigger: 'auto', agentId: 'a1', messages: [{ role: 'user', text: 'x', toolUses: [] }] } as any)
  expect((r as any).messages.at(-1).text).not.toContain('Time:')
})

test('pm_end without a quote proposes and ends the turn; the human\'s words end the plan', async ($, on) => {
  await seeded($, on)
  const proposed = await call($, 'pm_end', { summary: 'search shipped' })
  expect(proposed.isEnd).toBe(true)
  expect(proposed.result).toContain('Proposed ending as Q1')
  // Proposed again: the same question, brought up to date.
  await call($, 'pm_end', { summary: 'search shipped, docs too' })
  const asked = (await kept($, 'project')).questions
  expect(asked.length).toBe(1)
  expect(asked[0].text).toContain('search shipped, docs too')
  expect(asked[0].text).toContain('Still open: n1 Search API, n2 ranking')
  expect((await say($, 'ok')).context?.join('\n')).toContain('open questions: 1')
  // Ending takes the human's words, typed after the proposal.
  expect((await call($, 'pm_end', { summary: 'done', quote: 'yes, end it' })).deny).toContain('quote not found')
  await say($, '可以结束了，谢谢')
  const ended = await call($, 'pm_end', { summary: 'search shipped', quote: '可以结束了，谢谢' })
  expect(ended.isEnd).toBeUndefined()
  expect(ended.result).toContain('The plan has ended')
  const project = await kept($, 'project')
  expect(project.ended.quote).toBe('可以结束了，谢谢')
  expect(project.questions[0].status).toBe('answered')
  // No plan in force: the time stays, the [pm] lines stop, the books refuse.
  const next = await say($, 'something else')
  expect(next.context).toEqual([expect.stringMatching(/^\[time\] /)])
  expect((await call($, 'pm_status', {})).deny).toContain('plan ended (search shipped)')
  expect((await call($, 'pm_plan', { ops: [{ op: 'add', title: 'x' }] })).deny).toContain('plan ended')
  // A new goal starts a fresh plan.
  await say($, 'next: ranking v2')
  expect((await call($, 'pm_init', { goal: 'Ship ranking v2' })).result).toContain('Started the plan')
  const fresh = await kept($, 'project')
  expect(fresh.plan.goal).toBe('Ship ranking v2')
  expect(fresh.ended).toBeUndefined()
  expect(fresh.questions).toEqual([])
  expect(await kept($, 'decisions')).toEqual([])
})

test('/pm end ends the plan for the human, no quote needed', async ($, on) => {
  await seeded($, on)
  await call($, 'pm_end', { summary: 'search shipped' })
  const r = await pm($, 'end shipped, thanks')
  expect(r.text).toContain('Ended this session')
  expect(r.context?.[0]).toContain('/pm end: shipped, thanks')
  const project = await kept($, 'project')
  expect(project.ended.summary).toBe('shipped, thanks')
  expect(project.questions[0].status).toBe('answered')
  expect((await pm($, 'status')).text).toContain('plan has ended (shipped, thanks)')
})

test('ending needs a standing proposal and words typed after it, or the human\'s latest prompt asking for it', async ($, on) => {
  await seeded($, on)
  await say($, 'all good, we are finished here')
  await say($, 'is the bench green?')
  // No proposal yet: the human's earlier words do not end the books.
  expect((await call($, 'pm_end', { summary: 'done', quote: 'we are finished here' })).deny).toContain('propose first')
  await call($, 'pm_end', { summary: 'search shipped' })
  // Words from before the proposal do not answer it.
  expect((await call($, 'pm_end', { summary: 'done', quote: 'we are finished here' })).deny).toContain('quote not found')
  expect((await kept($, 'project')).ended).toBeUndefined()
  // An answer through /pm answer is passed on, and can then be quoted.
  const r = await pm($, 'answer Q1 yes, wrap it up')
  expect(r.context?.[0]).toContain('answered the ending proposal Q1')
  // pm_answer does not settle the proposal: it points to pm_end, which still ends it after.
  expect((await call($, 'pm_answer', { id: 'Q1', answer: 'agreed', quote: 'yes, wrap it up' })).deny).toContain('pm_end with the human\'s words as quote')
  expect((await call($, 'pm_end', { summary: 'done', quote: 'yes, wrap it up' })).result).toContain('The plan has ended')
})

test('with no proposal, the human\'s latest prompt asking to end the plan ends it in one call', async ($, on) => {
  await seeded($, on)
  await say($, 'we\'re done, end the plan')
  expect((await call($, 'pm_end', { summary: 'search shipped', quote: 'we\'re done, end the plan' })).result).toContain('The plan has ended')
  expect((await kept($, 'project')).ended?.quote).toBe('we\'re done, end the plan')
})

test('a reload of the mod does not send the brief again; a new session does', async ($, on) => {
  await seeded($, on)
  expect((await say($, 'first')).context?.join('\n')).toContain('<pm-brief>')
  expect((await say($, 'second')).context?.join('\n')).not.toContain('<pm-brief>')
  await start($)
  expect((await say($, 'after a reload')).context?.join('\n')).not.toContain('<pm-brief>')
  await $.session.end({ reason: 'resume' } as any)
  expect((await say($, 'after a resume')).context?.join('\n')).toContain('<pm-brief>')
})

test('a skill\'s result is not stamped, so its text is not dropped', async ($, on) => {
  engine(on)
  await start($)
  await say($, 'hello')
  CLOCK.ms += 600_000
  expect((await $.tool.call({ tool: 'Skill', skill: 'x' } as any)).context ?? []).toEqual([])
  expect((await $.tool.call({ tool: 'Read', file_path: '/a' } as any)).context).toEqual([expect.stringMatching(/^\[time\] /)])
})
