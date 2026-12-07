// dist/hook.mjs: every hook event. Codex runs it with the event's JSON on stdin and reads
// stdout. A failure is written to hook-errors.log in the data directory and the session goes
// on without pm-runtime for that event: a hook never stops the human's work.
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { handle, type HookInput } from './hooks'
import { dataDirOf, sessionsDir } from './session'

const read = async (): Promise<string> => {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}

const data = process.env.PLUGIN_DATA?.trim() || dataDirOf(process.env.PLUGIN_ROOT?.trim() ?? '')
let input: HookInput | undefined
try {
  input = JSON.parse(await read()) as HookInput
  if (!data) throw new Error('no plugin data directory (PLUGIN_DATA is not set)')
  const out = await handle(input, {
    dir: sessionsDir(data),
    clock: Date.now,
    timeZone: process.env.PM_RUNTIME_TIMEZONE?.trim() ?? '',
    nudgeCalls: Number(process.env.PM_RUNTIME_NUDGE_CALLS ?? 8) || 8,
  })
  if (out) process.stdout.write(JSON.stringify(out))
} catch (error) {
  const line = `${new Date().toISOString()} ${input?.hook_event_name ?? '?'} ${input?.session_id ?? '?'}: ${String((error as Error)?.stack ?? error).slice(0, 800)}\n`
  process.stderr.write(line)
  if (data) await mkdir(data, { recursive: true }).then(() => appendFile(join(data, 'hook-errors.log'), line)).catch(() => undefined)
}
