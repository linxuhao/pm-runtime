// `.pm/` on disk. The only writer is this store; the hooks reach the disk through the
// small Fs interface below, so the store runs the same under the engine ($.fs) and in
// node's unit tests.

import { PmError, type Decision, type LogEntry, type Project, type Question } from './core/model'

export interface Fs {
  /** The file's text, or undefined when it does not exist. */
  read(path: string): Promise<string | undefined>
  /** Replaces the file whole (atomically where the host can), creating directories. */
  write(path: string, text: string): Promise<void>
}

export const PM_DIR = '.pm'
export const FILES = {
  plan: 'plan.json',
  focus: 'focus.json',
  decisions: 'decisions.jsonl',
  questions: 'questions.json',
  notes: 'notes.md',
  log: 'log.jsonl',
  prompts: 'runtime/prompts.jsonl',
  runtime: 'runtime/state.json',
  gitignore: '.gitignore',
} as const

export const PROMPTS_KEPT = 200
export const LOG_KEPT = 2000

/** Counters the hooks keep between turns. Git-ignored; losing it costs a nudge, nothing more. */
export type Runtime = {
  turns: number
  last_log_turn: number
  /** Agent id → the node it was dispatched for. */
  dispatches: Record<string, string>
}

const parseJson = <T>(text: string, file: string): T => {
  try {
    return JSON.parse(text) as T
  } catch {
    throw new PmError(`.pm/${file} is not valid JSON; fix or restore it (git) before going on`)
  }
}

const parseLines = <T>(text: string | undefined, file: string): T[] =>
  (text ?? '')
    .split('\n')
    .filter(l => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l) as T
      } catch {
        throw new PmError(`.pm/${file} line ${i + 1} is not valid JSON`)
      }
    })

export class Store {
  // Plain fields, not parameter properties: node's type stripping runs this file as is.
  readonly fs: Fs
  readonly root: string
  constructor(fs: Fs, root: string) {
    this.fs = fs
    this.root = root
  }

  path(file: string): string {
    return `${this.root.replace(/\/+$/, '')}/${PM_DIR}/${file}`
  }

  async exists(): Promise<boolean> {
    return (await this.fs.read(this.path(FILES.plan))) !== undefined
  }

  async load(): Promise<Project> {
    const plan = await this.fs.read(this.path(FILES.plan))
    if (plan === undefined) throw new PmError('this project has no .pm/ yet: agree a goal with the human, then call pm_init')
    const focus = await this.fs.read(this.path(FILES.focus))
    const questions = await this.fs.read(this.path(FILES.questions))
    return {
      plan: parseJson(plan, FILES.plan),
      focus: focus ? parseJson(focus, FILES.focus) : [],
      decisions: parseLines<Decision>(await this.fs.read(this.path(FILES.decisions)), FILES.decisions),
      questions: questions ? parseJson<Question[]>(questions, FILES.questions) : [],
      notes: (await this.fs.read(this.path(FILES.notes))) ?? '',
    }
  }

  /** Writes back the parts that changed. Decisions are append-only: an existing line is never rewritten. */
  async save(before: Project | undefined, after: Project): Promise<void> {
    const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`
    if (!before || json(before.plan) !== json(after.plan)) await this.fs.write(this.path(FILES.plan), json(after.plan))
    if (!before || json(before.focus) !== json(after.focus)) await this.fs.write(this.path(FILES.focus), json(after.focus))
    if (!before || json(before.questions) !== json(after.questions)) await this.fs.write(this.path(FILES.questions), json(after.questions))
    if (!before || before.notes !== after.notes) await this.fs.write(this.path(FILES.notes), after.notes)
    const had = before?.decisions.length ?? 0
    if (after.decisions.length < had) throw new PmError('decisions are append-only')
    if (!before || after.decisions.length > had) {
      const existing = (await this.fs.read(this.path(FILES.decisions))) ?? ''
      const added = after.decisions.slice(had).map(d => JSON.stringify(d)).join('\n')
      await this.fs.write(this.path(FILES.decisions), `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${added}${added ? '\n' : ''}`)
    }
  }

  async init(project: Project): Promise<void> {
    await this.save(undefined, project)
    await this.fs.write(this.path(FILES.gitignore), 'runtime/\n')
    await this.fs.write(this.path(FILES.log), '')
  }

  async log(entry: LogEntry): Promise<void> {
    await this.appendCapped(FILES.log, JSON.stringify(entry), LOG_KEPT)
  }

  async readLog(last: number): Promise<LogEntry[]> {
    return parseLines<LogEntry>(await this.fs.read(this.path(FILES.log)), FILES.log).slice(-last)
  }

  async rememberPrompt(text: string, at: string): Promise<void> {
    await this.appendCapped(FILES.prompts, JSON.stringify({ at, text }), PROMPTS_KEPT)
  }

  async prompts(): Promise<string[]> {
    const raw = await this.fs.read(this.path(FILES.prompts))
    return parseLines<{ text: string }>(raw, FILES.prompts).map(p => p.text)
  }

  async runtime(): Promise<Runtime> {
    const raw = await this.fs.read(this.path(FILES.runtime))
    const fresh: Runtime = { turns: 0, last_log_turn: 0, dispatches: {} }
    if (!raw) return fresh
    try {
      return { ...fresh, ...JSON.parse(raw) }
    } catch {
      return fresh
    }
  }

  async saveRuntime(r: Runtime): Promise<void> {
    await this.fs.write(this.path(FILES.runtime), `${JSON.stringify(r)}\n`)
  }

  private async appendCapped(file: string, line: string, keep: number): Promise<void> {
    const existing = ((await this.fs.read(this.path(file))) ?? '').split('\n').filter(l => l.trim())
    existing.push(line)
    await this.fs.write(this.path(file), `${existing.slice(-keep).join('\n')}\n`)
  }
}
