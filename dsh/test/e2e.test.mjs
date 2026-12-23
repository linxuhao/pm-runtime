// pm-runtime on a real DSH process with a scripted model. A fixture plugin in the same process
// is both the model (an LlmAdapter answering from a script) and the human (it creates the root
// session, types messages, compacts, sets a goal, runs /pm). Every request the model gets is
// posted to this test, which checks what pm-runtime put in it.
//
// Two processes on one DSH home: the first runs pm_init → plan → [pm] lines → a worker's
// dispatch and report → a compaction and its brief → /pm decide → a goal round whose pm_end
// proposal ends the turn and pauses the goal → a last goal that also meets the plan's goal, whose
// round proposes ending and completes the goal in one step. The second resumes the session (the books come
// back) and forks it at an earlier turn (the fork's books stop at the cut).
//
//   node --test dsh/test/e2e.test.mjs        (after `node dsh/build.mjs`)
// DSH is found at $PM_DSH_ENTRY, else the AItelier host install; without one the test fails (it is
// what `npm run test:dsh` is for, so a missing DSH must not read as a pass).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ENTRY = process.env.PM_DSH_ENTRY ?? join(homedir(), '.local/share/aitelier-dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')
const PLUGIN = fileURLToPath(new URL('../dist/index.mjs', import.meta.url))

// The fixture plugin: the scripted model and the driver. Markers (H1…H6) are what the human
// types; the model answers by the markers in the history, each scripted call once.
const DRIVER = String.raw`
import { createRequire } from 'node:module';
const require = createRequire(process.env.PM_E2E_DSH_ENTRY);
const { LlmAdapter, createUserMessage } = await import(require.resolve('@deepseek-ai/dsh-llm'));
// 0.3 exports it from the package itself, 0.2 from /fork.
const { buildForkSeed } = await import(require.resolve('@deepseek-ai/dsh-session')).then(m => m.buildForkSeed ? m : import(require.resolve('@deepseek-ai/dsh-session/fork')));
export const name = 'pm-e2e-driver';
export const inject = ['llm', 'agents', 'compaction', 'goals', 'commands'];
const URL_ = process.env.PM_E2E_URL, PHASE = process.env.PM_E2E_PHASE;
const post = (path, body) => fetch(URL_ + path, { method: 'POST', body: JSON.stringify(body) }).catch(() => {});
const tool = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) });
const say = text => ({ type: 'text', text });
const ROOT = 'pm-root', FORK = 'pm-fork', FORK2 = 'pm-fork2';
const opts = { provider: 'fixture', model: 'pm-model' };
export function apply(ctx) {
  const done = new Set(), said = new Set();
  const once = (key, make) => done.has(key) ? undefined : (done.add(key), make());
  const when = (text, marker, ...steps) => text.includes(marker) ? steps.reduce((b, s) => b ?? s(), undefined) : undefined;
  const first = text => PHASE === 'first'
    ? when(text, 'H1 ship search',
        () => once('init', () => tool('init', 'pm_init', { goal: 'Ship search' })),
        () => once('plan', () => tool('plan', 'pm_plan', { ops: [{ op: 'add', title: 'API', done_when: 'tests pass' }, { op: 'add', title: 'docs' }] })),
        () => once('focus', () => tool('focus', 'pm_focus', { op: 'push', node: 'n1' })),
        () => once('planned', () => say('PLANNED')))
      ?? when(text, 'H2 build the API',
        () => once('spawn', () => tool('spawn', 'subagent', { description: 'build the API', prompt: 'node: n1\nWORKER_FOR n1: build the API' })),
        () => once('dispatched', () => say('DISPATCHED')))
      ?? when(text, 'WORKER_DONE n1',
        () => once('status1', () => tool('status1', 'pm_status', {})),
        () => once('reviewed', () => say('REVIEWED')))
      ?? when(text, 'H3 after compaction', () => once('ack3', () => say('ACK3')))
      ?? when(text, 'H8 the last stretch',
        () => once('propose2', () => [say('PROPOSING'), tool('propose2', 'pm_end', { summary: 'search shipped' }), goalDone('complete2')]),
        () => once('closing', () => say('CLOSING')),
        () => once('after-close', () => say('SHOULD_NOT_RUN2')))
      ?? when(text, 'H4 finish',
        () => once('propose', () => tool('propose', 'pm_end', { summary: 'search shipped' })),
        () => once('after-end', () => say('SHOULD_NOT_RUN')))
    : when(text, 'H7 in the second fork',
        () => once('status4', () => tool('status4', 'pm_status', {})),
        () => once('forked2', () => say('FORKED2')))
      ?? when(text, 'H6 in the fork',
        () => once('status3', () => tool('status3', 'pm_status', {})),
        () => once('forked', () => say('FORKED')))
      ?? when(text, 'H5 where are we',
        () => once('status2', () => tool('status2', 'pm_status', {})),
        () => once('resumed', () => say('RESUMED')));
  let rootAgent;
  const goalDone = id => { const g = ctx.goals.get(rootAgent); return tool(id, 'update_goal', { goal_id: g.id, revision: g.revision, action: 'complete' }); };
  class Fixture extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 64000 }, defaultMaxTokens: 1024 }; }
    async *stream(options) {
      const text = JSON.stringify(options.messages);
      const tools = (options.tools ?? []).map(t => t.name);
      let answer;
      if (!tools.length) answer = say('Fixture summary of the conversation.');
      else if ([ROOT, FORK, FORK2].includes(options.sessionId)) answer = first(text) ?? say('IDLE');
      else if (text.includes('WORKER_FOR n1')) answer = say('WORKER_DONE n1: API built, tests pass');
      else answer = say('CHILD_IDLE');
      const blocks = [answer].flat();
      await post('/request', { session: options.sessionId, tools, text, answer });
      for (const [index, block] of blocks.entries()) {
        if (block.type === 'text') said.add(block.text);
        yield { type: 'block-start', index, blockType: block.type };
        if (block.type === 'text') yield { type: 'text-delta', index, text: block.text };
        else yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments };
        yield { type: 'block-end', index, block };
      }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } };
      yield { type: 'finish', reason: { kind: blocks.some(b => b.type === 'tool-call') ? 'tool-calls' : 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['fixture'], new Fixture());
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/result') void post('/result', { session: session.id, callId: event.data.message.toolCallId,
      text: event.data.message.content.map(b => b.text ?? '').join(''), meta: event.data.meta ?? null });
  });
  const human = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const until = async (ok, ms = 20000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await sleep(50); return ok(); };
  const turn = async (agent, text, marker) => { agent.followup(human(text)); await until(() => said.has(marker)); await agent.whenIdle(); };
  const run = async () => {
    await ctx.get('loader')?.await();
    const facts = {};
    if (PHASE === 'first') {
      const { agent } = await ctx.agents.create({ sessionId: ROOT, agentOptions: opts, meta: { cwd: process.cwd() } });
      rootAgent = agent;
      await turn(agent, 'H1 ship search this week, with an API first', 'PLANNED');
      await turn(agent, 'H2 build the API now', 'DISPATCHED');
      facts.reviewed = await until(() => said.has('REVIEWED'));
      await agent.whenIdle();
      const decided = await ctx.commands.execute(agent, '/pm decide use the v2 index', [], AbortSignal.timeout(10000));
      facts.decide = decided?.result;
      const compacted = await ctx.compaction.compactNow(agent, AbortSignal.timeout(30000));
      facts.compacted = compacted ? compacted.shadowedSeqs.length : null;
      await turn(agent, 'H3 after compaction, where are we?', 'ACK3');
      // A goal: its round makes the model propose ending; the proposal must stop the rounds.
      ctx.goals.create(agent, { objective: 'H4 finish the plan and wrap up' });
      if (!(await until(() => done.has('propose'), 5000))) { facts.goalRound = false; agent.followup(human('H4 finish now')); }
      else facts.goalRound = true;
      await until(() => done.has('propose'));
      await agent.whenIdle();
      await sleep(1500);
      await agent.whenIdle();
      facts.goal = ctx.goals.get(agent)?.phase;
      facts.afterEnd = said.has('SHOULD_NOT_RUN');
      // The human clears that goal and sets the last stretch: its round proposes ending and completes
      // the goal in the same step, so the goal must still be active (its revision unchanged) for the
      // completion, and the turn ends after the closing message the completion asks for.
      // Typed as /goal commands: the objective is kept as the human's words, the clear is not.
      facts.goalClear = (await ctx.commands.execute(agent, '/goal clear', [], AbortSignal.timeout(10000)))?.result?.kind;
      facts.goalSet = (await ctx.commands.execute(agent, '/goal H8 the last stretch: finish the docs, which completes the plan', [], AbortSignal.timeout(10000)))?.result?.kind;
      facts.lastRound = await until(() => said.has('CLOSING'), 10000);
      await agent.whenIdle();
      await sleep(1500);
      await agent.whenIdle();
      facts.goal2 = ctx.goals.get(agent)?.phase;
      facts.afterClose = said.has('SHOULD_NOT_RUN2');
    } else {
      const { agent } = await ctx.agents.resume({ resumeSessionId: ROOT, agentOptions: opts });
      await turn(agent, 'H5 where are we after the restart?', 'RESUMED');
      // DSH's fork from a completed turn: the turn that ended with REVIEWED, before /pm decide.
      const events = agent.session.snapshotEvents();
      const h3 = events.findIndex(e => e.type === 'user/message' && JSON.stringify(e.data).includes('H3 after compaction'));
      const boundary = events.slice(0, h3).findLast(e => e.type === 'turn/end').seq;
      const { agent: fork } = await ctx.agents.create({ sessionId: FORK, seed: buildForkSeed(events, boundary),
        inheritedEventCount: boundary + 1, meta: { cwd: process.cwd(), isSeeded: true }, agentOptions: opts });
      // A fork of the fork before it has a turn of its own: its books are the fork's, not the root's later
      // ones. A /pm status adds events to the fork without a pointer, so the second cut lies past the
      // root's D1 (written two events after the first cut).
      facts.forkStatus = (await ctx.commands.execute(fork, '/pm status', [], AbortSignal.timeout(10000)))?.result?.kind;
      const forkEvents = fork.session.snapshotEvents();
      const boundary2 = forkEvents.at(-1).seq;
      const { agent: fork2 } = await ctx.agents.create({ sessionId: FORK2, seed: buildForkSeed(forkEvents, boundary2),
        inheritedEventCount: boundary2 + 1, meta: { cwd: process.cwd(), isSeeded: true }, agentOptions: opts });
      await turn(fork, 'H6 in the fork, what is the state?', 'FORKED');
      await turn(fork2, 'H7 in the second fork, what is the state?', 'FORKED2');
      facts.forkBoundary = boundary;
      facts.fork2 = { boundary: boundary2, markers: forkEvents.filter(e => e.type === 'session/end-seed').map(e => ({ seq: e.seq, data: e.data })) };
    }
    const root = ctx.agents.get(ROOT);
    facts.doctor = (await ctx.commands.execute(root, '/pm doctor', [], AbortSignal.timeout(10000)))?.result?.text;
    await post('/done', facts);
  };
  void run().catch(error => post('/done', { error: String(error?.stack ?? error) }));
}
`

/** One DSH process on `home` for one phase; resolves with what the model saw and the driver found. */
async function runPhase(dir, phase, server) {
  const port = server.address().port
  server.seen = { requests: [], results: [], done: undefined }
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER'].filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]))
  const proc = spawn(process.execPath, [ENTRY, '--profile', 'e2e'], {
    cwd: dir,
    env: { ...env, TZ: 'UTC', DSH_HOME: join(dir, 'home'), DSH_PERMISSION_MODE: 'danger-full-access',
      PM_E2E_DSH_ENTRY: ENTRY, PM_E2E_URL: `http://127.0.0.1:${port}`, PM_E2E_PHASE: phase },
  })
  let output = ''
  proc.stdout.on('data', c => (output += c))
  proc.stderr.on('data', c => (output += c))
  const deadline = Date.now() + 120_000
  while (!server.seen.done && Date.now() < deadline && proc.exitCode === null) await new Promise(r => setTimeout(r, 100))
  if (proc.exitCode === null) {
    proc.kill('SIGTERM')
    await once(proc, 'exit')
  }
  return { ...server.seen, output }
}

test('pm-runtime on a real DSH: plan, [pm] lines, a worker, compaction, pm_end with a goal, resume and fork', { timeout: 300_000 }, async () => {
  if (!existsSync(ENTRY)) throw new Error(`no DSH at ${ENTRY}: install DSH or set PM_DSH_ENTRY to its lib/bin.js`)
  if (!existsSync(PLUGIN)) throw new Error(`build the plugin first: node dsh/build.mjs (${PLUGIN} missing)`)
  const dir = await mkdtemp(join(tmpdir(), 'pm-dsh-e2e-'))
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}
    if (req.url === '/request') server.seen.requests.push(body)
    else if (req.url === '/result') server.seen.results.push(body)
    else if (req.url === '/done') server.seen.done = body
    res.end('{}')
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const books = join(dir, 'books')
  try {
    const profile = join(dir, 'home/profiles/e2e')
    await mkdir(profile, { recursive: true })
    await writeFile(join(dir, 'driver.mjs'), DRIVER)
    await writeFile(join(profile, 'package.json'), JSON.stringify({ private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }))
    await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
      { id: 'hmr', disabled: true },
      { id: 'tool-subagent', config: { provider: 'spawn', toolName: 'subagent', agentOptions: { provider: 'fixture', model: 'worker-model' } } },
      { insert: [
        { id: 'pm-e2e-driver', name: join(dir, 'driver.mjs') },
        { id: 'pm-runtime', name: PLUGIN, config: { stateDir: books, timezone: 'UTC' } },
      ] },
    ]))

    // ---- the first process -------------------------------------------------------------
    const one = await runPhase(dir, 'first', server)
    const fail = what => `${what}\n--- driver: ${JSON.stringify(one.done)}\n--- DSH output (tail):\n${one.output.slice(-3000)}`
    assert.ok(one.done && !one.done.error, fail('the first phase did not finish'))
    // A hook that failed is swallowed (the step goes on) and shown by /pm doctor: none may have.
    assert.match(one.done.doctor, /hook failures: none/, fail('a pm-runtime hook failed'))
    const root = one.requests.filter(r => r.session === 'pm-root')
    const after = marker => root.find(r => r.text.includes(marker))
    const result = id => one.results.find(r => r.callId === id)

    // The root offers every pm_* tool from its first request; the method arrives with the plan.
    assert.deepEqual(root[0].tools.filter(n => n.startsWith('pm_')).sort(),
      ['pm_answer', 'pm_ask', 'pm_decide', 'pm_done', 'pm_end', 'pm_focus', 'pm_init', 'pm_log', 'pm_note', 'pm_plan', 'pm_status'])
    assert.match(root[0].text, /\[time\] \d{4}-\d\d-\d\d \d\d:\d\d UTC \(UTC\+00:00\)/, fail('no [time] on the first message'))
    assert.match(root[0].text, /# The time \(pm-runtime\)/, fail('no time rule in the system prompt'))
    assert.doesNotMatch(root[0].text, /Working as the project's PM/, 'the method comes only with a plan')
    assert.match(result('init').text, /^Started the plan\.[\s\S]*# Working as the project's PM/)
    assert.deepEqual(Object.keys(result('init').meta ?? {}).sort(), ['pmSession'], 'a pm_* result carries the books pointer')
    // The human's next message: the brief (the first since the plan began) and the [pm] lines.
    const h2 = after('H2 build the API')
    assert.match(h2.text, /<pm-brief>[\s\S]*Goal: Ship search[\s\S]*<\/pm-brief>\\n\[pm\] goal: Ship search\\n\[pm\] focus: API/, fail('H2 has no brief and lines'))
    assert.match(h2.text, /Working as the project's PM \(pm-runtime\)/, fail('no method section once planned'))
    assert.match(h2.text, /\[pm\] n1 done when: tests pass/)

    // The worker: its own request carries the worker text and <pm-context>, and no pm_* tool.
    const worker = one.requests.find(r => r.session !== 'pm-root' && r.text.includes('WORKER_FOR n1'))
    assert.ok(worker, fail('the worker never ran'))
    assert.match(worker.text, /You are a worker on a project[\s\S]*<pm-context>[\s\S]*Node n1: API[\s\S]*Done when: tests pass[\s\S]*<\/pm-context>/)
    assert.match(worker.text, /\(none\)\\nTime: \d{4}-\d\d-\d\d \d\d:\d\d UTC \(UTC\+00:00\)\. Write times in this zone; for a fresh one: TZ=UTC date\\n<\/pm-context>/, 'the time in the PM\'s zone')
    assert.deepEqual(worker.tools.filter(n => n.startsWith('pm_')), [])
    assert.doesNotMatch(worker.text, /Working as the project's PM/, 'the method is the root\'s')
    // Its report moved the node to review before the PM looked.
    assert.ok(one.done.reviewed, fail('the PM never saw the report'))
    assert.match(result('status1').text, /\[\?\] n1 API/, fail('the report did not move n1 to review'))
    assert.match(result('status1').text, /report n1: .* completed: WORKER_DONE n1: API built, tests pass/)

    // /pm decide records the human's decision directly.
    assert.deepEqual(one.done.decide, { kind: 'success', text: 'Recorded D1: use the v2 index' })

    // The compaction: the next step carries the brief again, after the summary.
    assert.ok(one.done.compacted > 0, fail(`nothing compacted: ${one.done.compacted}`))
    const h3 = after('H3 after compaction')
    assert.match(h3.text, /<\/compacted-summary>[\s\S]*H3 after compaction[\s\S]*<pm-brief>[\s\S]*Waiting for your review: n1[\s\S]*\[pm\] The conversation was compacted/, fail('no brief after the compaction'))
    assert.match(h3.text, /The human recorded decision D1 themselves: use the v2 index/, 'the /pm decide notice reached the model')

    // pm_end: the goal round's proposal ends the turn, and the goal is paused, so no round follows.
    assert.ok(one.done.goalRound, fail('the goal never started a round'))
    assert.match(result('propose').text, /^Proposed ending as Q1\.[\s\S]*\/goal resume/)
    assert.equal(one.done.afterEnd, false, 'the model was asked to go on after pm_end')
    assert.equal(one.done.goal, 'paused')
    assert.equal(root.filter(r => r.text.includes('"propose"') && !r.text.includes('H8 the last stretch')).length, 0, 'no request after the pm_end proposal in its turn')

    // The last goal: pm_end proposes, then update_goal completes it in the same step; the goal ends
    // complete (not paused), the closing step runs, and nothing after it.
    assert.deepEqual([one.done.goalClear, one.done.goalSet], ['success', 'success'], fail('a /goal command failed'))
    // The /goal objective the human typed is kept with their prompts, so a decision can quote it; /goal clear is not.
    const prompts = readFileSync(join(books, 'pm-root.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
      .filter(l => l.key === 'prompts').flatMap(l => [...(l.set ?? []), ...(l.push ?? [])]).map(p => p.text)
    assert.ok(prompts.includes('H8 the last stretch: finish the docs, which completes the plan'), fail(`the /goal objective is not among the prompts: ${JSON.stringify(prompts)}`))
    assert.ok(!prompts.includes('clear'), 'a /goal clear was kept as the human\'s words')
    assert.match(one.done.doctor, /goal-objective: 1\b/)
    assert.match(result('propose2').text, /^Proposed ending as Q1\./)
    assert.doesNotMatch(result('complete2').text, /stale|cannot|error/i, fail(`update_goal failed: ${result('complete2').text}`))
    assert.ok(one.done.lastRound, fail('the last goal\'s round never reached its closing message'))
    assert.equal(one.done.goal2, 'complete', fail('the last goal is not complete'))
    assert.equal(one.done.afterClose, false, 'the model was asked to go on after the closing message')
    assert.match(root.find(r => r.text.includes('"complete2"'))?.text ?? '', /<goal_complete>/, 'the closing step had the goal-complete notice')
    assert.equal(root.filter(r => r.text.includes('"complete2"')).length, 1, 'one step after the proposal: the closing message')

    // ---- the second process: resume, then a fork ----------------------------------------------
    const two = await runPhase(dir, 'resume', server)
    const fail2 = what => `${what}\n--- driver: ${JSON.stringify(two.done)}\n--- DSH output (tail):\n${two.output.slice(-3000)}`
    assert.ok(two.done && !two.done.error, fail2('the second phase did not finish'))
    assert.match(two.done.doctor, /hook failures: none/, fail2('a pm-runtime hook failed'))
    const h5 = two.requests.find(r => r.session === 'pm-root' && r.text.includes('H5 where are we'))
    assert.ok(h5.tools.includes('pm_status'), 'the resumed root has the tools again')
    assert.match(h5.text, /\[pm\] review waiting: n1 · open questions: 1 · decisions in force: 1/, fail2('the resumed session lost its books'))
    const resumed = two.results.find(r => r.callId === 'status2').text
    assert.match(resumed, /\[\?\] n1 API/)
    assert.match(resumed, /D1: use the v2 index/)
    assert.match(resumed, /Q1: .*search shipped/)
    // The fork from the turn that ended with REVIEWED: the books as they stood then.
    const forked = two.results.find(r => r.session === 'pm-fork' && r.callId === 'status3')
    assert.ok(forked, fail2('the fork never ran pm_status'))
    assert.match(forked.text, /\[\?\] n1 API/)
    assert.doesNotMatch(forked.text, /D1|Q1/, 'the fork has books from after its cut')
    // The fork of the fork, cut before the fork wrote anything: the fork's books, not the root's D1 from after the first cut.
    const forked2 = two.results.find(r => r.session === 'pm-fork2' && r.callId === 'status4')
    assert.ok(forked2, fail2('the second fork never ran pm_status'))
    assert.match(forked2.text, /\[\?\] n1 API/)
    assert.doesNotMatch(forked2.text, /D1|Q1/, fail2('the second fork has the root\'s books from after the first cut'))
    assert.ok(two.done.fork2.markers.some(m => m.seq === two.done.forkBoundary + 1 && m.data?.inherited === true), fail2('DSH did not mark the fork point'))
    const d1 = JSON.parse(readFileSync(join(books, 'pm-root.jsonl'), 'utf8').trim().split('\n').find(l => l.includes('"key":"decisions"') && l.includes('D1')))
    assert.ok(d1.seq < two.done.fork2.boundary + 1, `the root's D1 (stamp ${d1.seq}) lies inside the second fork's cut (${two.done.fork2.boundary + 1}), so this checks the fork point`)
    const files = (await readdir(books)).sort()
    assert.deepEqual(files, ['pm-fork.jsonl', 'pm-fork2.jsonl', 'pm-root.jsonl'])
    assert.ok(readFileSync(join(books, 'pm-fork.jsonl'), 'utf8').length < readFileSync(join(books, 'pm-root.jsonl'), 'utf8').length)
  } finally {
    server.closeAllConnections()
    await new Promise(r => server.close(r))
    if (!process.env.PM_E2E_KEEP) await rm(dir, { recursive: true, force: true })
    else console.log(`kept ${dir}`)
  }
})
