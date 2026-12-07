// The session's books on Codex: a file per session in the plugin's data directory, written as
// an append-only journal. Codex keeps no plugin state with a thread, and the plugin folder
// must never be written (Codex trusts a plugin's hooks by a hash of every file in it), so the
// books live in $CODEX_HOME/plugins/data/<plugin>-<marketplace>/sessions/<session id>.jsonl.
//
// Each line is one change of one key, numbered by revision and stamped with the time it was
// written (ms; stamps never go back). A resume reopens the file. A fork (codex fork, or a
// thread forked from an earlier point) has a new id; its rollout's first line names the thread
// it came from and the rollout line it was cut before, and that line's time is the cut: the
// fork starts with the source's books as they stood then.
//
// Hooks run as separate processes beside the MCP server, so every read-modify-write takes the
// session's lock and reads the file afresh (session.ts). Past a size, the file is rewritten as
// one snapshot line; the file it replaces is kept in history/ (the newest few), so a fork whose
// cut lies before the snapshot can still be served.

import { appendFile, copyFile, mkdir, open, readdir, readFile, rename, rmdir, stat, truncate, unlink, utimes } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Backend, Key } from '../src/store'

/** One change: the whole value of a key, what an append-only list dropped and gained, or all of the books. */
export type Entry =
  | { rev: number; at: number; key: Key; set: unknown }
  | { rev: number; at: number; key: Key; drop: number; push: unknown[] }
  | { rev: number; at: number; snapshot: Partial<Record<Key, unknown>> }

/** Where a fork's books come from: that session's journal, as it stood before this time (ms). */
export type ForkSource = { from: string; cut: number }

/** The journal is rewritten as a snapshot past this many bytes. */
export const COMPACT_BYTES = 1024 * 1024
/** Replaced files kept for forks cut before the snapshot, newest first. */
export const KEEP_SEGMENTS = 3

export type JournalOptions = { compactBytes?: number; keepSegments?: number }

/** A session id as a file name: ids are UUIDs or plain names; anything else is escaped. */
export const stemOf = (sessionId: string): string =>
  /^[A-Za-z0-9_-]{1,128}$/.test(sessionId) ? sessionId : encodeURIComponent(sessionId).replace(/[%.]/g, c => (c === '%' ? '_' : '_2E'))

export const fileOf = (dir: string, sessionId: string): string => join(dir, `${stemOf(sessionId)}.jsonl`)
export const historyOf = (dir: string): string => join(dir, 'history')

/** A session's replaced journals, newest first. */
const segmentsOf = async (dir: string, sessionId: string): Promise<{ path: string; rev: number }[]> => {
  const stem = stemOf(sessionId)
  const names = await readdir(historyOf(dir)).catch(() => [] as string[])
  return names.flatMap(name => {
    const m = name.startsWith(`${stem}.r`) ? /^\.r(\d+)\.jsonl$/.exec(name.slice(stem.length)) : null
    return m ? [{ path: join(historyOf(dir), name), rev: Number(m[1]) }] : []
  }).sort((a, b) => b.rev - a.rev)
}

const apply = (state: Map<Key, unknown>, e: Entry): void => {
  if ('snapshot' in e) {
    state.clear()
    for (const [k, v] of Object.entries(e.snapshot)) state.set(k as Key, v)
  } else if ('set' in e) state.set(e.key, e.set)
  else state.set(e.key, [...(((state.get(e.key) as unknown[] | undefined) ?? []).slice(e.drop)), ...e.push])
}

/** The change from one list to the next when the next drops some head and appends a tail. */
const listDelta = (before: unknown[], after: unknown[]): { drop: number; push: unknown[] } | undefined => {
  const o = before.map(x => JSON.stringify(x))
  const n = after.map(x => JSON.stringify(x))
  for (let drop = 0; drop < o.length; drop += 1) {
    const keep = o.length - drop
    if (keep > n.length) continue
    let same = true
    for (let i = 0; i < keep && same; i += 1) same = o[drop + i] === n[i]
    if (same) return { drop, push: after.slice(keep) }
  }
  return undefined
}

/** The entries of a journal's text, and the lines that could not be read. */
const parse = (text: string): { entries: Entry[]; bad: number[] } => {
  const entries: Entry[] = []
  const bad: number[] = []
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return
    try {
      entries.push(JSON.parse(line) as Entry)
    } catch {
      bad.push(i + 1)
    }
  })
  return { entries, bad }
}

/** The books as one journal had them before a time, if its lines reach back that far. */
const stateBefore = (entries: Entry[], cut: number): { state: Map<Key, unknown>; rev: number; at: number } | undefined => {
  const first = entries[0]
  // A snapshot holds changes up to its stamp: it serves only a cut after them.
  if (first && 'snapshot' in first && first.at >= cut) return undefined
  const state = new Map<Key, unknown>()
  let rev = 0
  let at = 0
  for (const e of entries) {
    if (e.at >= cut) break
    apply(state, e)
    rev = e.rev
    at = e.at
  }
  return { state, rev, at }
}

/** Writes a file whole, then puts it in place: a crash leaves the old file or the new one. */
const replaceFile = async (path: string, text: string): Promise<void> => {
  const tmp = `${path}.tmp`
  const handle = await open(tmp, 'w')
  try {
    await handle.writeFile(text)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tmp, path)
}

export class Journal implements Backend {
  readonly dir: string
  readonly sessionId: string
  readonly path: string
  readonly clock: () => number
  readonly options: Required<JournalOptions>
  readonly state = new Map<Key, unknown>()
  rev = 0
  /** The stamp of the last line: a new line never stamps lower. */
  lastAt = 0
  bytes = 0
  /** What opening found wrong: lines a crash cut or that could not be read. */
  readonly damaged: string[] = []
  /** For a fork: the session it continues, or why its books could not be found. */
  forkedFrom: string | undefined
  lost: string | undefined

  constructor(dir: string, sessionId: string, clock: () => number, options: JournalOptions = {}) {
    this.dir = dir
    this.sessionId = sessionId
    this.path = fileOf(dir, sessionId)
    this.clock = clock
    this.options = { compactBytes: options.compactBytes ?? COMPACT_BYTES, keepSegments: options.keepSegments ?? KEEP_SEGMENTS }
  }

  /** Opens a session's journal: its own file, or for a fork without one, its source's books at the cut. */
  static async open(dir: string, sessionId: string, clock: () => number, fork?: ForkSource, options?: JournalOptions): Promise<Journal> {
    const j = new Journal(dir, sessionId, clock, options)
    await mkdir(dir, { recursive: true })
    if (existsSync(j.path)) await j.load()
    else if (fork && fork.from !== sessionId) await j.inherit(fork)
    return j
  }

  /** Reads the file; a last line a crash cut is dropped from the file, so the next line starts clean. */
  private async load(): Promise<void> {
    let text = await readFile(this.path, 'utf8')
    if (text && !text.endsWith('\n')) {
      const end = text.lastIndexOf('\n') + 1
      const tail = text.slice(end)
      try {
        JSON.parse(tail)
        // Whole but for its newline: it stands.
        await appendFile(this.path, '\n')
        text += '\n'
      } catch {
        await truncate(this.path, Buffer.byteLength(text.slice(0, end)))
        text = text.slice(0, end)
        this.damaged.push(`a last line cut by a crash (${Buffer.byteLength(tail)} bytes) was dropped`)
      }
    }
    const { entries, bad } = parse(text)
    if (bad.length) this.damaged.push(`unreadable line${bad.length > 1 ? 's' : ''} skipped: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ', …' : ''}`)
    for (const e of entries) this.take(e)
    this.bytes = Buffer.byteLength(text)
  }

  /** A fork's books: its source's as they stood before the cut, from its journal or a kept older one. */
  private async inherit(fork: ForkSource): Promise<void> {
    this.forkedFrom = fork.from
    const current = fileOf(this.dir, fork.from)
    const files = [...(existsSync(current) ? [current] : []), ...(await segmentsOf(this.dir, fork.from)).map(s => s.path)]
    if (!files.length) return
    for (const file of files) {
      const found = stateBefore(parse(await readFile(file, 'utf8')).entries, fork.cut)
      if (!found) continue
      if (!found.state.size) return
      const line: Entry = { rev: found.rev, at: found.at, snapshot: Object.fromEntries(found.state) }
      const text = `${JSON.stringify(line)}\n`
      await replaceFile(this.path, text)
      this.take(line)
      this.bytes = Buffer.byteLength(text)
      return
    }
    // Every journal of the source starts after the cut: the books there were compacted away.
    this.lost = `the books of ${fork.from} before ${new Date(fork.cut).toISOString()} are no longer kept (only the newest ${this.options.keepSegments} replaced journals are)`
  }

  private take(e: Entry): void {
    apply(this.state, e)
    this.rev = Math.max(this.rev, e.rev)
    this.lastAt = Math.max(this.lastAt, e.at)
  }

  /** The value now, read synchronously. */
  peek(key: Key): unknown {
    return this.state.get(key)
  }

  async get(key: Key): Promise<unknown> {
    const v = this.state.get(key)
    return v === undefined ? undefined : structuredClone(v)
  }

  async set(key: Key, value: unknown): Promise<void> {
    const before = this.state.get(key)
    const base = { rev: this.rev + 1, at: Math.max(this.lastAt, this.clock()), key }
    // The log and the prompts grow at the tail and drop at the head: write only the change.
    const delta = Array.isArray(before) && Array.isArray(value) ? listDelta(before, value) : undefined
    const entry: Entry = delta && JSON.stringify(delta).length < JSON.stringify(value).length
      ? { ...base, ...delta }
      : { ...base, set: value }
    const line = `${JSON.stringify(entry)}\n`
    await appendFile(this.path, line)
    this.take(structuredClone(entry))
    this.bytes += Buffer.byteLength(line)
    if (this.bytes > this.options.compactBytes) await this.compact()
  }

  /** Rewrites the journal as one snapshot; the file it replaces goes to history/, the oldest beyond the kept few leave. */
  async compact(): Promise<void> {
    const history = historyOf(this.dir)
    await mkdir(history, { recursive: true })
    const kept = join(history, `${stemOf(this.sessionId)}.r${this.rev}.jsonl`)
    await copyFile(this.path, `${kept}.tmp`)
    await rename(`${kept}.tmp`, kept)
    const text = `${JSON.stringify({ rev: this.rev, at: this.lastAt, snapshot: Object.fromEntries(this.state) })}\n`
    await replaceFile(this.path, text)
    this.bytes = Buffer.byteLength(text)
    for (const old of (await segmentsOf(this.dir, this.sessionId)).slice(this.options.keepSegments)) await unlink(old.path).catch(() => undefined)
  }
}

// ---- the session's lock ----------------------------------------------------------------

/** A lock older than this is a crashed holder's: it is broken. A live holder touches it more often. */
export const STALE_LOCK_MS = 15_000
const LOCK_WAIT_MS = 10_000
const TOUCH_MS = STALE_LOCK_MS / 3

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** How long ago a path was last touched; 0 when it is gone. */
const ageOf = (path: string): Promise<number> => stat(path).then(s => Date.now() - s.mtimeMs, () => 0)

/**
 * Removes a stale lock, one breaker at a time: under a second lock (path.break), the lock is
 * looked at again before it goes, so a breaker that came second finds the first one's new,
 * fresh lock and leaves it. The guard is held for a moment only; one older than a stale lock
 * is a breaker's that crashed.
 */
export const breakStale = async (path: string): Promise<void> => {
  const guard = `${path}.break`
  try {
    await mkdir(guard)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if ((await ageOf(guard)) > STALE_LOCK_MS) await rmdir(guard).catch(() => undefined)
    return
  }
  try {
    if ((await ageOf(path)) > STALE_LOCK_MS) await rmdir(path).catch(() => undefined)
  } finally {
    await rmdir(guard).catch(() => undefined)
  }
}

/**
 * Runs fn holding the lock at path (a directory: mkdir is atomic). The MCP server and each
 * hook process take it around every read-modify-write of one session's files. While fn runs,
 * the lock is touched, so a slow holder's lock never looks stale.
 */
export const withLock = async <T>(path: string, fn: () => Promise<T>): Promise<T> => {
  const end = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      await mkdir(path)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if ((await ageOf(path)) > STALE_LOCK_MS) await breakStale(path)
      else if (Date.now() > end) throw new Error(`pm-runtime: the books are locked (${path}); another process holds them`)
      else await sleep(15 + Math.random() * 20)
    }
  }
  const touch = setInterval(() => {
    const now = new Date()
    utimes(path, now, now).catch(() => undefined)
  }, TOUCH_MS)
  touch.unref()
  try {
    return await fn()
  } finally {
    clearInterval(touch)
    await rmdir(path).catch(() => undefined)
  }
}
