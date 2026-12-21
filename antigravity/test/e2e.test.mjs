// End-to-end test on the real `agy` binary:
// 1. `agy plugin validate --strict ./antigravity` passes with zero errors and warnings.
// 2. A real Antigravity session in a temporary workspace with the plugin loaded runs hooks
//    and MCP tools (pm_init, pm_plan, pm_decide with quote check, pm_status), writes the
//    session journal cleanly, and leaves no hook-errors.log.
//
// Run: npm run test:antigravity (needs `agy` on PATH; set PM_E2E_KEEP=1 to keep the temp dir).
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = new URL('../..', import.meta.url).pathname
const PLUGIN = join(ROOT, 'antigravity')
const WORK = mkdtempSync(join(tmpdir(), 'pm-agy-e2e-'))
after(() => {
  if (!process.env.PM_E2E_KEEP) rmSync(WORK, { recursive: true, force: true })
  else console.error(`kept e2e dir: ${WORK}`)
})

test('agy plugin validate --strict passes with zero errors and warnings', () => {
  const out = execFileSync('agy', ['plugin', 'validate', '--strict', PLUGIN], { encoding: 'utf8' })
  assert.match(out, /Validation passed/)
  assert.match(out, /skills 1 · agents 2 · rules 0 · hooks 1 · mcpServers 1/)
})

test('real agy session runs hooks, quote-checked pm_decide, and persists session books', () => {
  const ws = join(WORK, 'ws')
  const dataDir = join(WORK, 'data')
  mkdirSync(join(ws, '.git'), { recursive: true })
  mkdirSync(join(ws, '.agents', 'plugins'), { recursive: true })
  cpSync(PLUGIN, join(ws, '.agents', 'plugins', 'pm-runtime'), { recursive: true })

  const prompt = [
    'We must keep the API stateless and use SQLite for local storage.',
    'Do these steps in order using the pm-runtime MCP tools:',
    '1. Call pm_init with goal "Build stateless API".',
    '2. Call pm_plan to add one node titled "Core API" with done_when "unit tests pass".',
    '3. Call pm_focus to push n1.',
    '4. Call pm_decide with text "Keep API stateless and use SQLite" and quote "keep the API stateless and use SQLite for local storage".',
    '5. Call pm_status and reply concisely with the recorded decision ID.',
  ].join('\n')

  const r = spawnSync(
    'agy',
    ['--no-server', '--dangerously-skip-permissions', '--model', 'Gemini Hydrogen (Low)', '-p', prompt],
    {
      cwd: ws,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, PM_RUNTIME_DATA_DIR: dataDir, PM_RUNTIME_TIMEZONE: 'UTC' },
    },
  )
  assert.equal(r.status, 0, `agy failed (status=${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`)
  assert.equal(existsSync(join(dataDir, 'hook-errors.log')), false, `hook-errors.log should not exist: ${existsSync(join(dataDir, 'hook-errors.log')) ? readFileSync(join(dataDir, 'hook-errors.log'), 'utf8') : ''}`)

  const sessions = join(dataDir, 'sessions')
  assert.ok(existsSync(sessions), 'sessions dir was created')
  const journals = readdirSync(sessions).filter(f => f.endsWith('.jsonl'))
  const hookStates = readdirSync(sessions).filter(f => f.endsWith('.hook.json'))
  assert.equal(journals.length, 1, `expected 1 journal, got ${journals.join(', ')}`)
  assert.equal(hookStates.length, 1, `expected 1 hook state, got ${hookStates.join(', ')}`)

  const journalText = readFileSync(join(sessions, journals[0]), 'utf8')
  assert.match(journalText, /Build stateless API/)
  assert.match(journalText, /Core API/)
  assert.match(journalText, /Keep API stateless/)
  assert.match(journalText, /keep the API stateless and use SQLite for local storage/)

  const hookState = JSON.parse(readFileSync(join(sessions, hookStates[0]), 'utf8'))
  assert.ok(hookState.hookAt, 'hooks recorded hookAt')
  assert.ok(hookState.lastStampAt > 0, 'hooks stamped [time]')
})
