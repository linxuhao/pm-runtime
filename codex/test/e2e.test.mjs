// pm-runtime on the real codex binary (0.166) with a scripted model. The test installs the plugin
// from this repository's marketplace (.agents/plugins/marketplace.json) into a throwaway
// CODEX_HOME, points codex at a mock Responses API (mock-model.mjs), and plays the human with
// `codex exec` turns: each later turn is `codex exec resume`, a resume like any other.
//
//   H1  pm_init → pm_plan → pm_focus                     the plan starts
//   H2  [time] + the brief (resume) + [pm] lines; spawn_agent with "node: n1" gets the worker's
//       text and <pm-context>; the worker's report moves n1 to review
//   H6  a fork of the session after H2: its books are the plan as it stood there
//   HC  a turn whose context fills up: Codex compacts it mid-turn, and the brief comes back
//   H3  pm_done, then a pm_end proposal; the next tool call in that turn is refused (D10)
//   H4  "yes, end it": pm_end with the human's words ends the plan
//   H5  no [pm] lines once the plan has ended
//   H7  the fork, resumed, still has its own open plan
//
// Hooks run under --dangerously-bypass-hook-trust (the human trusts them once in /hooks).
//   node --test codex/test/e2e.test.mjs        (after `node codex/build.mjs`)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { call, isCompaction, messages, msg, startMock } from './mock-model.mjs'

const REPO = fileURLToPath(new URL('../..', import.meta.url))
const CODEX = process.env.PM_CODEX_BIN ?? 'codex'

const run = (args, env, cwd) => new Promise((resolve, reject) => {
  const p = spawn(CODEX, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  p.stdout.on('data', d => (stdout += d))
  p.stderr.on('data', d => (stderr += d))
  p.on('error', reject)
  p.on('close', code => resolve({ code, stdout, stderr }))
})

/** The model's script: what it does after each human message (by its marker), one step per request. */
const SCRIPT = {
  'H1 ship search': [
    b => call(b, 'pm_init', { goal: 'Ship search' }),
    b => call(b, 'pm_plan', { ops: [{ op: 'add', title: 'API', done_when: 'tests pass' }, { op: 'add', title: 'docs' }] }),
    b => call(b, 'pm_focus', { op: 'push', node: 'n1' }),
    () => msg('PLANNED'),
  ],
  'H2 build the API': [
    b => call(b, 'spawn_agent', { message: 'node: n1\nWORKER_FOR n1: build the API', fork_context: true }),
    (b, after) => call(b, 'wait_agent', { targets: [JSON.parse(lastOutput(after)).agent_id], timeout_ms: 60000 }),
    () => msg('DISPATCHED'),
  ],
  'H6 in the fork': [b => call(b, 'pm_status', {}), () => msg('FORKED')],
  // The first answer reports a context past model_auto_compact_token_limit, so Codex compacts
  // before it samples again; the step after the compaction finds the brief and says so.
  'HC a long turn': [
    b => (devAfter(b, 'HC').includes(COMPACTED)
      ? msg('COMPACTED')
      : { items: call(b, 'pm_status', {}), usage: { input_tokens: 9000, input_tokens_details: null, output_tokens: 10, output_tokens_details: null, total_tokens: 9010 } }),
    () => msg('NOT_COMPACTED'),
  ],
  'H3 n1 is good': [
    b => call(b, 'pm_done', { node: 'n1', evidence: 'worker report: tests pass; the human accepted it' }),
    b => call(b, 'pm_plan', { ops: [{ op: 'drop', id: 'n2', why: 'docs come later' }] }),
    b => [msg('PROPOSING: the API is done and docs dropped; shall I end the plan?'), call(b, 'pm_end', { summary: 'search API shipped' })],
    b => call(b, 'exec_command', { cmd: 'echo SHOULD_NOT_RUN' }),
    () => msg('PROPOSED'),
  ],
  'yes, end it': [b => call(b, 'pm_end', { summary: 'search API shipped', quote: 'yes, end it' }), () => msg('ENDED')],
  'H5 anything else': [() => msg('NOTHING')],
  'H7 fork again': [b => call(b, 'pm_status', {}), () => msg('FORKED2')],
  'H8 untrusted fork': [b => call(b, 'pm_status', {}), () => msg('UNTRUSTED')],
}

/** The input items after the latest human message, and that message. */
const turnOf = body => {
  const input = body.input ?? []
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const it = input[i]
    if (it.type !== 'message' || it.role !== 'user') continue
    const text = (it.content ?? []).map(c => c.text ?? '').join('')
    const marker = Object.keys(SCRIPT).find(m => text.startsWith(m))
    if (marker) return { marker, after: input.slice(i + 1) }
  }
  return undefined
}

/** A tool output's text: Codex sends an MCP result as content items, a builtin's as a string. */
const outputText = it => (typeof it.output === 'string' ? it.output : (it.output ?? []).map(c => c.text ?? '').join('\n'))
const lastOutput = after => {
  const out = after.filter(i => i.type === 'function_call_output').at(-1)
  const text = outputText(out)
  return text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
}

/** The last line of the brief SessionStart(compact) adds. */
const COMPACTED = '[pm] The conversation was compacted.'

const answer = ({ body, child }) => {
  if (child) return msg('WORKER_DONE n1: API built, tests pass')
  if (isCompaction(body)) return msg('SUMMARY: the plan Ship search; n1 API is in review.')
  const turn = turnOf(body)
  if (!turn) return msg('IDLE')
  const k = turn.after.filter(i => i.type === 'function_call').length
  const step = SCRIPT[turn.marker][k]
  return step ? step(body, turn.after) : msg('IDLE')
}

/** The developer messages Codex added after the latest human message of a request (hook context). */
const devAfter = (body, marker) => {
  const input = body.input ?? []
  const i = input.findLastIndex(it => it.type === 'message' && it.role === 'user' && (it.content ?? []).some(c => (c.text ?? '').startsWith(marker)))
  return input.slice(i + 1).filter(it => it.type === 'message' && it.role === 'developer').flatMap(it => it.content.map(c => c.text ?? '')).join('\n')
}

/** Every file under a folder, with a hash of its bytes: what Codex's hook trust hashes. */
const filesOf = (dir, prefix = '') => readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(e =>
  e.isDirectory()
    ? filesOf(join(dir, e.name), `${prefix}${e.name}/`)
    : [`${prefix}${e.name} ${createHash('sha256').update(readFileSync(join(dir, e.name))).digest('hex')}`])

const outputsOf = body => (body.input ?? []).filter(i => i.type === 'function_call_output').map(outputText)

test('pm-runtime on codex: plan, [pm] lines, a worker, the D10 refusal, ending, resume and fork', { timeout: 600_000 }, async t => {
  const version = await run(['--version'], process.env).catch(() => undefined)
  assert.ok(version?.stdout.includes('0.166'), `codex 0.166 is needed (got ${version?.stdout.trim() ?? 'no codex'}); set PM_CODEX_BIN`)
  const base = await mkdtemp(join(tmpdir(), 'pm-codex-e2e-'))
  const mock = await startMock(answer)
  t.after(() => mock.close())
  // PM_E2E_KEEP=1 keeps the throwaway CODEX_HOME and the requests the model got, to look at.
  t.after(() => (process.env.PM_E2E_KEEP ? writeFile(join(base, 'requests.json'), JSON.stringify(mock.requests, null, 1)).then(() => console.log(`kept ${base}`)) : rm(base, { recursive: true, force: true })))
  const home = join(base, 'home')
  const work = join(base, 'work')
  await mkdir(home)
  await mkdir(work)
  const env = { ...process.env, CODEX_HOME: home, PM_RUNTIME_TIMEZONE: 'UTC' }
  delete env.OPENAI_API_KEY
  delete env.CODEX_API_KEY

  // Install the plugin as a user would: the repository is the marketplace.
  assert.equal((await run(['plugin', 'marketplace', 'add', REPO], env)).code, 0)
  const added = await run(['plugin', 'add', 'pm-runtime@pm-runtime'], env)
  assert.equal(added.code, 0, added.stderr)
  const data = join(home, 'plugins', 'data', 'pm-runtime-pm-runtime', 'sessions')
  const installed = join(home, 'plugins', 'cache', 'pm-runtime', 'pm-runtime')
  const pluginFiles = filesOf(installed)
  assert.ok(pluginFiles.some(f => f.includes('dist/hook.mjs')))

  const common = [
    '--json', '--skip-git-repo-check', '--dangerously-bypass-hook-trust',
    '-c', 'model_provider="mock"', '-c', 'model="mock-model"',
    '-c', `model_providers.mock={name="mock",base_url="http://127.0.0.1:${mock.port}/v1",wire_api="responses"}`,
    // The mock reports 11 tokens a response, except where HC reports more.
    '-c', 'model_auto_compact_token_limit=5000',
  ]
  const exec = async (args, marker, { trusted = true } = {}) => {
    const from = mock.requests.length
    const flags = trusted ? common : common.filter(f => f !== '--dangerously-bypass-hook-trust')
    const r = await run(['exec', ...args.slice(0, -1), ...flags, args.at(-1)], env, work)
    const events = r.stdout.split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
    const thread = events.find(e => e.type === 'thread.started')?.thread_id
    const said = events.filter(e => e.item?.type === 'agent_message').map(e => e.item.text)
    assert.equal(r.code, 0, `codex exec ${marker}: ${r.stderr.slice(-2000)}`)
    return { thread, said, requests: mock.requests.slice(from), events }
  }
  const books = id => {
    const state = {}
    for (const line of readFileSync(join(data, `${id}.jsonl`), 'utf8').split('\n').filter(Boolean)) {
      const e = JSON.parse(line)
      if (e.snapshot) Object.assign(state, e.snapshot)
      else if ('set' in e) state[e.key] = e.set
      else state[e.key] = [...(state[e.key] ?? []).slice(e.drop), ...e.push]
    }
    return state
  }
  const node = (id, n) => books(id).project.plan.nodes.find(x => x.id === n)

  // H1: the plan starts.
  const h1 = await exec(['H1 ship search: an API first, then docs'], 'H1')
  const root = h1.thread
  assert.ok(root)
  assert.deepEqual(h1.said, ['PLANNED'])
  const first = h1.requests[0].body
  assert.match(messages(first).filter(m => m.role === 'developer').map(m => m.text).join('\n'), /# The time \(pm-runtime\)/, 'SessionStart adds the time rule')
  assert.match(devAfter(first, 'H1'), /^\[time\] \d{4}-\d\d-\d\d \d\d:\d\d UTC/, 'the prompt carries [time]')
  const initOut = outputsOf(h1.requests[1].body).join('\n')
  assert.match(initOut, /Started the plan/)
  assert.match(initOut, /# Working as the project's PM \(pm-runtime\)/, 'pm_init answers the method')
  assert.match(initOut, /spawn_agent, with a message that has a line\s+"node: <id>"/, 'in Codex words')
  assert.equal(books(root).project.plan.goal, 'Ship search')
  assert.deepEqual(books(root).project.focus.map(f => f.node), ['n1'])

  // H2: a resume carries the brief; the prompt the [pm] lines; the worker its <pm-context>.
  const h2 = await exec(['resume', root, 'H2 build the API now'], 'H2')
  assert.deepEqual(h2.said, ['DISPATCHED'])
  const req2 = h2.requests.find(r => !r.child).body
  const dev2 = messages(req2).filter(m => m.role === 'developer').map(m => m.text).join('\n')
  assert.match(dev2, /<pm-brief>\nGoal: Ship search/, 'SessionStart(resume) brings the brief back')
  const ctx2 = devAfter(req2, 'H2')
  assert.match(ctx2, /^\[time\] /)
  assert.match(ctx2, /\[pm\] goal: Ship search/)
  assert.match(ctx2, /\[pm\] focus: API/)
  assert.match(ctx2, /\[pm\] n1 done when: tests pass/)
  const childReq = h2.requests.find(r => r.child)
  assert.ok(childReq, 'the worker ran')
  const brief = messages(childReq.body).filter(m => m.role === 'user').map(m => m.text).join('\n')
  assert.match(brief, /^node: n1\nWORKER_FOR n1: build the API\n\nYou are a worker on a project/m)
  assert.match(brief, /<pm-context>\nProject goal: Ship search\nNode n1: API/)
  assert.match(brief, /\nTime: \d{4}-\d\d-\d\d \d\d:\d\d UTC \(UTC\+00:00\)\. Write times in this zone; for a fresh one: TZ=UTC date\n<\/pm-context>/, 'the time in the PM\'s zone')
  assert.ok(!messages(childReq.body).some(m => /\[pm\] goal|H1 ship search/.test(m.text)), 'a worker starts fresh: not the PM\'s thread, no [pm] lines')
  assert.equal(node(root, 'n1').state, 'review', 'the report moved n1 to review')
  assert.ok(books(root).log.some(l => l.kind === 'report' && /WORKER_DONE n1/.test(l.text)))

  // H6: a fork after H2 starts with the books as they stood there.
  const h6 = await exec(['fork', root, 'H6 in the fork, where are we?'], 'H6')
  const fork = h6.thread
  assert.ok(fork && fork !== root)
  assert.deepEqual(h6.said, ['FORKED'])
  assert.match(outputsOf(h6.requests.at(-1).body).at(-1), /\[\?\] n1 API/, 'the fork has the books at its cut')
  assert.ok(existsSync(join(data, `${fork}.jsonl`)))

  // HC: the context fills mid-turn; Codex compacts it, and SessionStart(compact) brings the brief back.
  const hc = await exec(['resume', root, 'HC a long turn'], 'HC')
  assert.ok(hc.requests.some(r => isCompaction(r.body)), 'Codex asked for a summary: it compacted')
  assert.deepEqual(hc.said.at(-1), 'COMPACTED')
  const afterCompact = devAfter(hc.requests.at(-1).body, 'HC')
  assert.match(afterCompact, /<pm-brief>\nGoal: Ship search/, 'the brief after the compaction')
  assert.match(afterCompact, /The human's last prompt \(.{16}\): HC a long turn/)
  assert.equal(books(root).runtime.compactions, 1)
  assert.equal(books(root).runtime.compaction_briefs, 1)

  // H3: done, a proposal to end, and the next tool call in that turn refused.
  const h3 = await exec(['resume', root, 'H3 n1 is good; drop the docs for now'], 'H3')
  assert.deepEqual(h3.said, ['PROPOSING: the API is done and docs dropped; shall I end the plan?', 'PROPOSED'])
  const outs3 = outputsOf(h3.requests.at(-1).body)
  assert.match(outs3.find(o => /Proposed ending as/.test(o)), /every further tool call in this turn is refused/)
  assert.match(outs3.at(-1), /you proposed ending the plan \(pm_end\) in this turn, so no more tool calls run in it/, 'D10: refused')
  assert.ok(!outs3.at(-1).includes('SHOULD_NOT_RUN\n'), 'the command did not run')
  assert.equal(node(root, 'n1').state, 'done')
  assert.ok(books(root).project.questions.some(q => q.end && q.status === 'open'))

  // H4: the human's words end it.
  const h4 = await exec(['resume', root, 'yes, end it'], 'H4')
  assert.deepEqual(h4.said, ['ENDED'])
  assert.match(devAfter(h4.requests[0].body, 'yes, end it'), /\[pm\] goal: Ship search/, 'the plan was still open at the prompt')
  assert.match(outputsOf(h4.requests.at(-1).body).at(-1), /The plan has ended/)
  assert.equal(books(root).project.ended.summary, 'search API shipped')

  // H5: an ended plan sends no [pm] lines.
  const h5 = await exec(['resume', root, 'H5 anything else?'], 'H5')
  assert.deepEqual(h5.said, ['NOTHING'])
  const ctx5 = devAfter(h5.requests[0].body, 'H5')
  assert.match(ctx5, /^\[time\] /)
  assert.doesNotMatch(ctx5, /\[pm\]/)

  // H7: the fork keeps its own books: still open, n2 not dropped.
  const h7 = await exec(['resume', fork, 'H7 fork again'], 'H7')
  assert.deepEqual(h7.said, ['FORKED2'])
  const status7 = outputsOf(h7.requests.at(-1).body).at(-1)
  assert.match(status7, /\[ \] n2 docs/)
  assert.ok(!books(fork).project.ended)

  // H8: a fork whose hooks are not trusted: the MCP server finds its books from its rollout alone.
  const h8 = await exec(['fork', root, 'H8 untrusted fork'], 'H8', { trusted: false })
  assert.deepEqual(h8.said, ['UNTRUSTED'])
  assert.doesNotMatch(devAfter(h8.requests[0].body, 'H8'), /\[time\]/, 'no hook ran')
  assert.match(outputsOf(h8.requests.at(-1).body).at(-1), /this session's plan ended \(search API shipped\)/)

  // Nothing failed in a hook, and the plugin folder was never written (hook trust hashes it).
  assert.ok(!existsSync(join(home, 'plugins', 'data', 'pm-runtime-pm-runtime', 'hook-errors.log')),
    existsSync(join(home, 'plugins', 'data', 'pm-runtime-pm-runtime', 'hook-errors.log')) ? readFileSync(join(home, 'plugins', 'data', 'pm-runtime-pm-runtime', 'hook-errors.log'), 'utf8') : '')
  assert.deepEqual(filesOf(installed), pluginFiles)
})
