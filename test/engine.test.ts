// The adapter against the engine itself: `claude plugin test .`
// Each hook a test registers with `on` stands for the engine beneath the plugin; a call on `$`
// is answered `{ value }`, an event by its own result.
import { expect, test } from 'claude-code/testing'

const ROOT = '/work/repo'
const T = (name: string) => `mcp__pm-runtime__${name}`

/** An in-memory disk and the engine's answers a session needs. */
function engine(on: any) {
  const files = new Map<string, string>()
  const tools: string[] = []
  const commands: string[] = []
  const enoent = (path: string) => ({ deny: `ENOENT: no such file: ${path}` })
  on('session.cwd', () => ({ value: ROOT }))
  on('vcs.detect', () => ({ vcs: 'git', root: ROOT, mainRoot: ROOT, revision: null, branch: 'main', defaultBranch: 'main', remote: null }))
  on('fs.read', (_: any, e: any) => (files.has(e.path) ? { value: files.get(e.path) } : enoent(e.path)))
  on('fs.write', (_: any, e: any) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.rename', (_: any, e: any) => {
    if (!files.has(e.from)) return enoent(e.from)
    files.set(e.to, files.get(e.from)!)
    files.delete(e.from)
    return { value: undefined }
  })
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
  return { files, tools, commands, seen }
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

test('without .pm/ only pm_init and /pm are registered; pm_init creates .pm/ and the rest of the tools', async ($, on) => {
  const disk = engine(on)
  await start($)
  expect(disk.tools).toEqual(['pm_init'])
  expect(disk.commands).toEqual(['pm'])
  const ran = await call($, 'pm_init', { goal: 'Ship search' })
  expect(JSON.stringify(ran)).toContain('Working as the project')
  expect(disk.files.has(`${ROOT}/.pm/plan.json`)).toBe(true)
  expect(disk.files.get(`${ROOT}/.pm/.gitignore`)).toBe('runtime/\n')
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
  const disk = await seeded($, on)
  const r = await $.prompt.submit({ text: 'task done', wait: false, origin: { kind: 'task-notification' } } as any)
  expect(r.context ?? []).toEqual([])
  expect(disk.files.get(`${ROOT}/.pm/runtime/prompts.jsonl`) ?? '').not.toContain('task done')
})

test('a decision needs the human\'s own words', async ($, on) => {
  const disk = await seeded($, on)
  await say($, '就用 SQLite，不要 Postgres')
  const ok = await call($, 'pm_decide', { text: 'SQLite, not Postgres', quote: '就用SQLite，不要Postgres' })
  expect(JSON.stringify(ok)).toContain('Recorded D1')
  const bad = await call($, 'pm_decide', { text: 'use Redis', quote: 'use Redis' })
  expect(JSON.stringify(bad)).toContain('quote not found')
  expect(disk.files.get(`${ROOT}/.pm/decisions.jsonl`)!.trim().split('\n').length).toBe(1)
})

test('editing .pm/ state by hand is refused', async ($, on) => {
  await seeded($, on)
  const r = await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/.pm/plan.json`, old_string: 'a', new_string: 'b' } as any)
  expect(JSON.stringify(r)).toContain('pm_* tools')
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
  expect(disk.files.get(`${ROOT}/.pm/plan.json`)).toContain('"state": "review"')
  expect(disk.files.get(`${ROOT}/.pm/log.jsonl`)).toContain('p95 now 41ms')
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
