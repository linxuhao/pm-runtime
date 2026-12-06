// The session's books. They live with the conversation, not in the repository: the adapter
// backs this store with the engine's session state kept with the transcript, so a resume,
// a fork and a compaction carry them, a rewind puts back what stood then, and /clear starts
// without them. Two sessions on one repository never share or race on them.

import { PmError, type Decision, type LogEntry, type Project } from './core/model'

export type Key = 'project' | 'decisions' | 'log' | 'prompts' | 'runtime'

export interface Backend {
  get(key: Key): Promise<unknown>
  set(key: Key, value: unknown): Promise<void>
}

/** The engine keeps at most 100,000 characters a value; this store stays under it. */
export const VALUE_MAX = 90_000
export const LOG_KEPT = 200
export const LOG_TEXT = 400
export const PROMPT_TEXT = 4_000

/** Counters the hooks keep between turns. */
export type Runtime = {
  turns: number
  last_log_turn: number
  /** Agent id → the node it was dispatched for. */
  dispatches: Record<string, string>
}

type Saved = Omit<Project, 'decisions'>

const size = (v: unknown) => JSON.stringify(v).length

/** Keeps the newest entries whose JSON together stays under the budget. */
const newestWithin = <T>(items: readonly T[], budget: number): T[] => {
  const kept: T[] = []
  let used = 2
  for (let i = items.length - 1; i >= 0; i -= 1) {
    used += size(items[i]) + 1
    if (used > budget) break
    kept.unshift(items[i]!)
  }
  return kept
}

export class Store {
  // A plain field, not a parameter property: node's type stripping runs this file as is.
  readonly backend: Backend
  constructor(backend: Backend) {
    this.backend = backend
  }

  async exists(): Promise<boolean> {
    return (await this.backend.get('project')) != null
  }

  async load(): Promise<Project> {
    const saved = (await this.backend.get('project')) as Saved | null | undefined
    if (!saved) throw new PmError('this session has no plan yet: agree a goal with the human, then call pm_init')
    const decisions = ((await this.backend.get('decisions')) as Decision[] | null | undefined) ?? []
    return { ...saved, decisions }
  }

  /** Writes back the parts that changed. Decisions are append-only. */
  async save(before: Project | undefined, after: Project): Promise<void> {
    const { decisions, ...rest } = after
    if (before && decisions.length < before.decisions.length) throw new PmError('decisions are append-only')
    if (size(rest) > VALUE_MAX) {
      throw new PmError('the plan and notes have grown past what a session keeps: drop settled nodes or trim the temporary notes')
    }
    if (size(decisions) > VALUE_MAX) throw new PmError('too many decisions for one session: supersede or consolidate old ones')
    const { decisions: _d, ...was } = before ?? { decisions: [] }
    if (!before || size(was) !== size(rest) || JSON.stringify(was) !== JSON.stringify(rest)) await this.backend.set('project', rest)
    if (!before || decisions.length !== before.decisions.length) await this.backend.set('decisions', decisions)
  }

  async init(project: Project): Promise<void> {
    await this.save(undefined, project)
    await this.backend.set('log', [])
    await this.backend.set('runtime', { turns: 0, last_log_turn: 0, dispatches: {} } satisfies Runtime)
  }

  async log(entry: LogEntry): Promise<void> {
    const log = ((await this.backend.get('log')) as LogEntry[] | null | undefined) ?? []
    const trimmed = { ...entry, text: entry.text.length > LOG_TEXT ? `${entry.text.slice(0, LOG_TEXT - 1)}…` : entry.text }
    await this.backend.set('log', newestWithin([...log, trimmed].slice(-LOG_KEPT), VALUE_MAX))
  }

  async readLog(last: number): Promise<LogEntry[]> {
    return (((await this.backend.get('log')) as LogEntry[] | null | undefined) ?? []).slice(-last)
  }

  /** The human's own prompts, kept only to check the quote of a decision. */
  async rememberPrompt(text: string, at: string): Promise<void> {
    const prompts = ((await this.backend.get('prompts')) as { at: string; text: string }[] | null | undefined) ?? []
    await this.backend.set('prompts', newestWithin([...prompts, { at, text: text.slice(0, PROMPT_TEXT) }], VALUE_MAX))
  }

  async prompts(): Promise<string[]> {
    return (((await this.backend.get('prompts')) as { text: string }[] | null | undefined) ?? []).map(p => p.text)
  }

  async runtime(): Promise<Runtime> {
    const fresh: Runtime = { turns: 0, last_log_turn: 0, dispatches: {} }
    const r = (await this.backend.get('runtime')) as Partial<Runtime> | null | undefined
    return { ...fresh, ...(r ?? {}) }
  }

  async saveRuntime(r: Runtime): Promise<void> {
    const ids = Object.keys(r.dispatches)
    const dispatches = ids.length > 100 ? Object.fromEntries(ids.slice(-100).map(k => [k, r.dispatches[k]!])) : r.dispatches
    await this.backend.set('runtime', { ...r, dispatches })
  }
}
