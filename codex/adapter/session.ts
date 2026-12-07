// Where a Codex session's files live, and how one process at a time opens them: the books (a
// journal, journal.ts) and what the hooks keep between their processes (HookState). The MCP
// server and every hook process go through withSession, which holds the session's lock.

import { createReadStream, existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { Store } from '../src/store'
import { fileOf, Journal, stemOf, withLock, type ForkSource, type JournalOptions } from './journal'

/**
 * Kept between hook processes, not in the books (a fork starts without it): the prompts
 * typed before pm_init and the nudges for the next [pm] lines (the core's Pending), the turn's
 * counts, when the model last saw a [time], the spawns not yet bound to an agent, a pm_end
 * proposal's turn, when a hook last ran, and whether a fork's books were looked for.
 */
export type HookState = {
  early: { at: string; text: string }[]
  nudges: string[]
  turn: { id: string; work: number; edits: number; logged: boolean; dispatched: boolean; lined: boolean }
  lastStampAt: number
  /** spawn_agent call id → what it was dispatched as, until PostToolUse names its agent. */
  spawns: Record<string, { node?: string; kind: 'worker' | 'reviewer'; description: string }>
  /** Agent id → a report that came before its spawn was bound (a child that answered at once), and when (ms). */
  reports: Record<string, { text: string; at: number }>
  /** The turn in which the model proposed ending: every further tool call in it is refused (D10). */
  proposedTurn?: string
  /** When a hook last ran for this session: none means the hooks are not trusted yet. */
  hookAt?: string
  /**
   * A fork's source was found and its books at the cut taken: whatever they held (none, when the
   * source had no plan then) is final, so the source's rollout is not read again on every call.
   */
  forkTaken?: boolean
}

export const freshState = (): HookState => ({
  early: [], nudges: [], turn: { id: '', work: 0, edits: 0, logged: false, dispatched: false, lined: false },
  lastStampAt: 0, spawns: {}, reports: {},
})

export type Session = { id: string; dir: string; journal: Journal; store: Store; state: HookState }

const stateOf = (dir: string, sessionId: string) => join(dir, `${stemOf(sessionId)}.hook.json`)
const lockOf = (dir: string, sessionId: string) => join(dir, `${stemOf(sessionId)}.lock`)

export const hasBooks = (dir: string, sessionId: string): boolean => existsSync(fileOf(dir, sessionId))

/**
 * Opens one session's books and hook state under its lock, runs fn, and writes the state back
 * if it changed. fork: where a fork's books come from, used only while it has none of its own.
 */
export const withSession = async <T>(
  dir: string,
  sessionId: string,
  fn: (s: Session) => Promise<T>,
  options: { clock?: () => number; fork?: () => Promise<ForkSource | undefined>; journal?: JournalOptions } = {},
): Promise<T> => {
  await mkdir(dir, { recursive: true })
  return withLock(lockOf(dir, sessionId), async () => {
    const path = stateOf(dir, sessionId)
    const raw = existsSync(path) ? await readFile(path, 'utf8').catch(() => '') : ''
    let state = freshState()
    try {
      if (raw) state = { ...state, ...(JSON.parse(raw) as Partial<HookState>) }
    } catch {
      // A state file a crash cut: start the hook state over; the books are not in it.
    }
    const fork = !hasBooks(dir, sessionId) && !state.forkTaken && options.fork ? await options.fork().catch(() => undefined) : undefined
    const journal = await Journal.open(dir, sessionId, options.clock ?? Date.now, fork, options.journal)
    if (fork) state.forkTaken = true
    const result = await fn({ id: sessionId, dir, journal, store: new Store(journal), state })
    const text = JSON.stringify(state)
    if (text !== raw) {
      const handle = await open(`${path}.tmp`, 'w')
      try {
        await handle.writeFile(text)
      } finally {
        await handle.close()
      }
      await rename(`${path}.tmp`, path)
    }
    return result
  })
}

// ---- where Codex keeps things ---------------------------------------------------------

/**
 * The plugin's data directory, from its installed folder: Codex installs a plugin into
 * $CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version> and gives hooks
 * $CODEX_HOME/plugins/data/<plugin>-<marketplace> as PLUGIN_DATA. The MCP server gets no such
 * variable, so it finds the same directory from its own folder.
 */
export const dataDirOf = (pluginRoot: string): string | undefined => {
  const m = /^(.*)\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+\/?$/.exec(pluginRoot)
  return m ? join(m[1]!, 'plugins', 'data', `${m[3]}-${m[2]}`) : undefined
}

/** $CODEX_HOME, from the plugin's installed folder. */
export const codexHomeOfPlugin = (pluginRoot: string): string | undefined =>
  /^(.*)\/plugins\/cache\/[^/]+\/[^/]+\/[^/]+\/?$/.exec(pluginRoot)?.[1]

/** $CODEX_HOME, from a rollout's path ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-….jsonl). */
export const codexHomeOfRollout = (transcriptPath: string): string | undefined =>
  /^(.*)\/sessions\/\d{4}\/\d{2}\/\d{2}\/[^/]+$/.exec(transcriptPath)?.[1]

/** The books' directory inside the plugin's data directory. */
export const sessionsDir = (dataDir: string): string => join(dataDir, 'sessions')

/** A rollout's first line: the thread's id, and for a fork, where it was cut from. */
export const rolloutHeader = async (path: string): Promise<{ id?: string; forkedFrom?: string; ordinal?: number } | undefined> => {
  const lines = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      const p = (JSON.parse(line) as { payload?: Record<string, unknown> }).payload ?? {}
      return {
        id: typeof p.id === 'string' ? p.id : undefined,
        forkedFrom: typeof p.forked_from_id === 'string' ? p.forked_from_id : undefined,
        ordinal: typeof p.forked_from_ordinal_exclusive === 'number' ? p.forked_from_ordinal_exclusive : undefined,
      }
    }
    return undefined
  } finally {
    lines.close()
  }
}

/** A thread's rollout under $CODEX_HOME/sessions (its file name ends with the thread id). */
export const findRollout = async (codexHome: string, threadId: string): Promise<string | undefined> => {
  const root = join(codexHome, 'sessions')
  const walk = async (dir: string): Promise<string | undefined> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      const path = join(dir, e.name)
      if (e.isDirectory()) {
        const found = await walk(path)
        if (found) return found
      } else if (e.name.endsWith(`-${threadId}.jsonl`)) return path
    }
    return undefined
  }
  return walk(root)
}

/**
 * Where a fork's books come from: the source thread's books as they stood when the last line the
 * fork inherited (ordinal cut-1 of the source's rollout) was written.
 */
export const forkSourceOf = async (codexHome: string, from: string, ordinalExclusive: number): Promise<ForkSource | undefined> => {
  const rollout = await findRollout(codexHome, from)
  if (!rollout) return undefined
  let last: number | undefined
  let index = 0
  const lines = createInterface({ input: createReadStream(rollout, 'utf8'), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.trim()) continue
    try {
      const d = JSON.parse(line) as { ordinal?: number; timestamp?: string }
      const ordinal = typeof d.ordinal === 'number' ? d.ordinal : index
      if (ordinal >= ordinalExclusive) break
      const at = Date.parse(d.timestamp ?? '')
      if (Number.isFinite(at)) last = at
    } catch {
      // A line a crash cut: the fork cannot be after it.
    }
    index += 1
  }
  return last === undefined ? undefined : { from, cut: last + 1 }
}
