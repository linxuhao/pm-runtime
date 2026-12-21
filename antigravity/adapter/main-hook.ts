// dist/hook.mjs: every Antigravity hook event. Antigravity runs it with the event's camelCase JSON
// on stdin and reads protojson from stdout. A failure is written to hook-errors.log in the data
// directory and `{}` is returned so a hook never blocks the human's work.
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { handle, type HookInput } from './hooks'
import { resolveDataDir, sessionsDir } from './session'

const read = async (): Promise<string> => {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}

const data = resolveDataDir()
let input: HookInput | undefined
try {
  input = JSON.parse(await read()) as HookInput
  const out = await handle(input, {
    dir: sessionsDir(data),
    clock: Date.now,
    timeZone: process.env.PM_RUNTIME_TIMEZONE?.trim() ?? '',
    nudgeCalls: Number(process.env.PM_RUNTIME_NUDGE_CALLS ?? 8) || 8,
  })
  process.stdout.write(JSON.stringify(out ?? {}))
} catch (error) {
  const line = `${new Date().toISOString()} ${input?.hookEventName ?? '?'} ${input?.conversationId ?? '?'}: ${String((error as Error)?.stack ?? error).slice(0, 800)}\n`
  process.stderr.write(line)
  await mkdir(data, { recursive: true }).then(() => appendFile(join(data, 'hook-errors.log'), line)).catch(() => undefined)
  process.stdout.write('{}')
}
