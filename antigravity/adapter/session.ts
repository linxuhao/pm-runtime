// Where an Antigravity session's files live, how one process at a time opens them (books +
// HookState under a per-session lock), and how Antigravity's transcript_full.jsonl is read to
// distinguish real human prompts from subagent wakeups, detect compaction, and read a subagent's
// final response when it stopped without send_message.

import { existsSync } from 'node:fs'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { isDriverWake } from '../src/hooks'
import { Store } from '../src/store'
import { fileOf, Journal, stemOf, withLock, type JournalOptions } from './journal'

export type SpawnRecord = { node?: string; kind: 'worker' | 'reviewer'; description: string }

/**
 * Kept between hook processes, not in the books: the prompts typed before pm_init and the
 * nudges for the next [pm] lines (the core's Pending), the current turn's counters, when the
 * model last saw a [time], transcript scan cursors, spawns waiting to bind, early subagent
 * reports, captured subagent send_message reports, and a pm_end proposal's turn.
 */
export type HookState = {
  early: { at: string; text: string }[]
  nudges: string[]
  turn: { id: string; work: number; edits: number; logged: boolean; dispatched: boolean; lined: boolean }
  lastStampAt: number
  lastScannedStep: number
  lastInitialNumSteps: number
  lastUserInput: string
  briefed: boolean
  lastCountedTurnId: string
  /** invoke_subagent toolCall.id → what it was dispatched as (or array for batch calls). */
  spawns: Record<string, SpawnRecord[]>
  /** Subagent conversationId → a report that came before PostToolUse bound the spawn. */
  reports: Record<string, { text: string; status: string; at: number }>
  /** Subagent conversationId → latest message sent to the parent via send_message. */
  childMessages: Record<string, string>
  /** The turn in which the model proposed ending: every further tool call in it is refused (D10). */
  proposedTurn?: string
  /** When a hook last ran for this session: none means hooks are disabled or not loaded. */
  hookAt?: string
}

export const freshState = (): HookState => ({
  early: [],
  nudges: [],
  turn: { id: '', work: 0, edits: 0, logged: false, dispatched: false, lined: false },
  lastStampAt: 0,
  lastScannedStep: -1,
  lastInitialNumSteps: -1,
  lastUserInput: '',
  briefed: false,
  lastCountedTurnId: '',
  spawns: {},
  reports: {},
  childMessages: {},
})

export type Session = { id: string; dir: string; journal: Journal; store: Store; state: HookState }

const stateOf = (dir: string, sessionId: string) => join(dir, `${stemOf(sessionId)}.hook.json`)
const lockOf = (dir: string, sessionId: string) => join(dir, `${stemOf(sessionId)}.lock`)

export const hasBooks = (dir: string, sessionId: string): boolean => existsSync(fileOf(dir, sessionId))

/**
 * Opens one session's books and hook state under its lock, runs fn, and writes the state back
 * if it changed.
 */
export const withSession = async <T>(
  dir: string,
  sessionId: string,
  fn: (s: Session) => Promise<T>,
  options: { clock?: () => number; journal?: JournalOptions } = {},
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
    const journal = await Journal.open(dir, sessionId, options.clock ?? Date.now, undefined, options.journal)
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

// ---- where Antigravity keeps things ---------------------------------------------------

/**
 * Plugin data directory: PM_RUNTIME_DATA_DIR override (tests), else Antigravity's PLUGIN_DATA
 * (set automatically for installed plugins), else a shared fallback under ~/.gemini/config so
 * workspace-loaded plugins (where PLUGIN_DATA is unset) still share one directory between hooks
 * and the MCP server.
 */
export const resolveDataDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.PM_RUNTIME_DATA_DIR?.trim()
  || env.PLUGIN_DATA?.trim()
  || join(env.ANTIGRAVITY_GEMINI_DIR?.trim() || join(homedir(), '.gemini'), 'config', 'plugin-data', 'pm-runtime')

/** The books' directory inside the plugin's data directory. */
export const sessionsDir = (dataDir: string): string => join(dataDir, 'sessions')

// ---- reading Antigravity's transcript -------------------------------------------------

/** Strips Antigravity's <USER_REQUEST> / <ADDITIONAL_METADATA> wrappers from a USER_INPUT step. */
export const unwrapUserRequest = (content: string): string => {
  const req = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content)
  if (req) return req[1]!.trim()
  return content.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim()
}

export type TranscriptScan = {
  maxStep: number
  userPrompts: string[]
  compacted: boolean
  /** The driver plugin sent a message: a letter, not a subagent's settlement. */
  isWoken: boolean
}

const COMPACTION_TYPE = /COMPACT|CHECKPOINT|SUMMARY/i

/**
 * Reads steps newer than afterStep from Antigravity's transcript JSONL: collects genuine human
 * USER_INPUT steps (distinct from subagent wakeups or /goal rounds) and detects compaction steps.
 */
export const scanTranscript = async (transcriptPath: string | undefined, afterStep: number): Promise<TranscriptScan | undefined> => {
  if (!transcriptPath || !existsSync(transcriptPath)) return undefined
  const raw = await readFile(transcriptPath, 'utf8').catch(() => '')
  if (!raw) return undefined
  let maxStep = afterStep
  const userPrompts: string[] = []
  let compacted = false
  let isWoken = false
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const idx = typeof entry.step_index === 'number' ? entry.step_index : -1
    if (idx <= afterStep) continue
    if (idx > maxStep) maxStep = idx
    const type = typeof entry.type === 'string' ? entry.type : ''
    const source = typeof entry.source === 'string' ? entry.source : ''
    if (type === 'USER_INPUT' && (!source || source === 'USER_EXPLICIT')) {
      const content = typeof entry.content === 'string' ? unwrapUserRequest(entry.content) : ''
      if (content) userPrompts.push(content)
    } else if (COMPACTION_TYPE.test(type)) {
      compacted = true
    } else if (type === 'SYSTEM_MESSAGE' && typeof entry.content === 'string') {
      // Antigravity's own frame stands before the text that was sent.
      const sent = entry.content.split(' content=')
      if (sent.length > 1 && isDriverWake(sent.slice(1).join(' content='))) isWoken = true
    }
  }
  return { maxStep, userPrompts, compacted, isWoken }
}

/** Reads the last non-empty PLANNER_RESPONSE content from a subagent's transcript as a fallback report. */
export const lastAssistantText = async (transcriptPath: string | undefined): Promise<string> => {
  if (!transcriptPath || !existsSync(transcriptPath)) return ''
  const raw = await readFile(transcriptPath, 'utf8').catch(() => '')
  let last = ''
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line) as Record<string, unknown>
      if (entry.type === 'PLANNER_RESPONSE' && typeof entry.content === 'string' && entry.content.trim()) {
        last = entry.content.trim()
      }
    } catch {
      // ignore truncated line
    }
  }
  return last
}
