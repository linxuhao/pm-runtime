// GENERATED from core/store.ts by scripts/sync-core.mjs. Do not edit: edit core/store.ts and run npm run sync.
// The session's books. They live with the conversation, not in the repository: the adapter
// backs this store with the engine's session state kept with the transcript, so a resume,
// a fork and a compaction carry them, a rewind puts back what stood then, and /clear starts
// without them. Two sessions on one repository never share or race on them.

import { PmError, type Decision, type LogEntry, type PlanNode, type Project } from './model'

export type Key = 'project' | 'decisions' | 'log' | 'prompts' | 'runtime' | 'archive'

export interface Backend {
  get(key: Key): Promise<unknown>
  set(key: Key, value: unknown): Promise<void>
}

/** The engine keeps at most 100,000 characters a value; this store stays under it. */
export const VALUE_MAX = 90_000
export const LOG_KEPT = 200
export const LOG_TEXT = 400
/** A long paste keeps its head and its tail; a decision is usually typed at one end. */
export const PROMPT_HEAD = 8_000
export const PROMPT_TAIL = 4_000
/** Past this size, settled work leaves the plan for the archive. */
export const ARCHIVE_AT = 60_000

/** Counters the hooks keep between turns. */
export type Runtime = {
  turns: number
  last_log_turn: number
  /** Agent id → the node it was dispatched for, until the agent reports. */
  dispatches: Record<string, string>
  /** Agent id → its node, after it reported: an agent that resumes keeps serving that node. */
  served: Record<string, string>
  /** Agent tool call id → the node it was dispatched for: a resumed spawn of that call keeps it. */
  calls: Record<string, string>
  /** Agent id → what it was dispatched as, kept past its report: a host that cannot tell again on a resume reads it here. */
  kinds: Record<string, 'worker' | 'reviewer'>
  /** Compactions of the main conversation seen, and briefs appended to them. */
  compactions: number
  compaction_briefs: number
}

const freshRuntime = (): Runtime => ({ turns: 0, last_log_turn: 0, dispatches: {}, served: {}, calls: {}, kinds: {}, compactions: 0, compaction_briefs: 0 })

/** The newest 100 entries of a map kept in the runtime. */
const newest100 = <T>(m: Record<string, T>): Record<string, T> => {
  const ids = Object.keys(m)
  return ids.length > 100 ? Object.fromEntries(ids.slice(-100).map(k => [k, m[k]!])) : m
}

type Saved = Omit<Project, 'decisions'>

const size = (v: unknown) => JSON.stringify(v).length

/** The size the limit counts: the project without its decisions, which are kept apart. */
export const projectSize = ({ decisions: _d, ...rest }: Project): number => size(rest)

const keepEnds = (text: string): string =>
  text.length <= PROMPT_HEAD + PROMPT_TAIL ? text : `${text.slice(0, PROMPT_HEAD)}\n[…]\n${text.slice(-PROMPT_TAIL)}`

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

  /** Whether the session has a plan in force; an ended one counts as none. */
  async exists(): Promise<boolean> {
    const saved = (await this.backend.get('project')) as Saved | null | undefined
    return saved != null && !saved.ended
  }

  /** The plan that ended, while no new one has started. */
  async ended(): Promise<Project['ended']> {
    const saved = (await this.backend.get('project')) as Saved | null | undefined
    return saved?.ended
  }

  async load(): Promise<Project> {
    const saved = (await this.backend.get('project')) as Saved | null | undefined
    if (!saved) throw new PmError('this session has no plan yet: agree a goal with the human, then call pm_init')
    if (saved.ended) throw new PmError(`this session's plan ended (${saved.ended.summary}). pm_init starts a new one when the human sets a new goal`)
    const decisions = ((await this.backend.get('decisions')) as Decision[] | null | undefined) ?? []
    return { ...saved, decisions }
  }

  /** Writes back the parts that changed. Decisions are append-only. */
  async save(before: Project | undefined, after: Project): Promise<void> {
    const { decisions, ...rest } = after
    if (before && decisions.length < before.decisions.length) throw new PmError('decisions are append-only')
    if (size(rest) > VALUE_MAX) {
      throw new PmError(
        'the plan and notes have grown past what a session keeps, even with settled work archived. Remove ' +
          'note lines that no longer hold (pm_note remove), or drop nodes that will not be done.',
      )
    }
    if (size(decisions) > VALUE_MAX) {
      throw new PmError(`the decision log is full for this session (${decisions.length} decisions): tell the human; nothing more can be recorded here`)
    }
    const { decisions: _d, ...was } = before ?? { decisions: [] }
    if (!before || size(was) !== size(rest) || JSON.stringify(was) !== JSON.stringify(rest)) await this.backend.set('project', rest)
    if (!before || decisions.length !== before.decisions.length) await this.backend.set('decisions', decisions)
  }

  async init(project: Project): Promise<void> {
    await this.save(undefined, project)
    await this.backend.set('log', [])
    await this.backend.set('runtime', freshRuntime())
    if (((await this.backend.get('archive')) as unknown[] | null | undefined)?.length) await this.backend.set('archive', [])
  }

  /** Keeps settled nodes that left the plan; the oldest go first when the archive is full. */
  async archive(nodes: readonly PlanNode[]): Promise<void> {
    const kept = ((await this.backend.get('archive')) as PlanNode[] | null | undefined) ?? []
    await this.backend.set('archive', newestWithin([...kept, ...nodes], VALUE_MAX))
  }

  async archived(): Promise<PlanNode[]> {
    return ((await this.backend.get('archive')) as PlanNode[] | null | undefined) ?? []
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
    await this.backend.set('prompts', newestWithin([...prompts, { at, text: keepEnds(text) }], VALUE_MAX))
  }

  async prompts(): Promise<string[]> {
    return (await this.promptRecords()).map(p => p.text)
  }

  async promptRecords(): Promise<{ at: string; text: string }[]> {
    return ((await this.backend.get('prompts')) as { at: string; text: string }[] | null | undefined) ?? []
  }

  async runtime(): Promise<Runtime> {
    const r = (await this.backend.get('runtime')) as Partial<Runtime> | null | undefined
    return { ...freshRuntime(), ...(r ?? {}) }
  }

  async saveRuntime(r: Runtime): Promise<void> {
    await this.backend.set('runtime', { ...r, dispatches: newest100(r.dispatches), served: newest100(r.served), calls: newest100(r.calls), kinds: newest100(r.kinds) })
  }
}
