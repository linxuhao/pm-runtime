// The session's books on DSH: a sidecar file per session, next to DSH's own data, written as an
// append-only journal. DSH keeps no plugin state that travels with a session for a plugin
// outside its repository (its plugin records are reserved, and an unknown event type makes
// the session unreadable on resume), so the books live beside the session, keyed by its id.
//
// Each line is one change of one key, numbered by revision and stamped with the event it
// belongs to: the session's event count when it was written (the event that follows it), or
// the event a hook wrote it for. Stamps never go back, so the lines before a stamp are the
// books as they stood there. A resume reopens the file. A fork (DSH's "fork from a completed
// turn") has a new id and inherits the events before its cut: it finds the session whose books
// those events had through the pointer that rode on the last [pm] message or pm_* result among
// them, and starts with that session's books as they stood at the cut.
//
// Past a size, the file is rewritten as one snapshot line; the file it replaces is kept in
// history/ (the newest few), so a fork whose cut lies before the snapshot can still be served.

import { appendFile, copyFile, mkdir, open, readdir, readFile, rename, truncate, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Backend, Key } from '../src/store'

/** One change: the whole value of a key, what an append-only list dropped and gained, or all of the books. */
export type Entry =
  | { rev: number; seq: number; key: Key; set: unknown }
  | { rev: number; seq: number; key: Key; drop: number; push: unknown[] }
  | { rev: number; seq: number; snapshot: Partial<Record<Key, unknown>> }

/** Whose books a [pm] message or a pm_* result was written from. */
export type Pointer = { pmSession: string }

/** Where a fork's books come from: that session's journal, before this event count. */
export type ForkSource = { from: string; cut: number }

/** The journal is rewritten as a snapshot past this many bytes. */
export const COMPACT_BYTES = 2 * 1024 * 1024
/** Replaced files kept for forks cut before the snapshot, newest first. */
export const KEEP_SEGMENTS = 3

export type JournalOptions = { compactBytes?: number; keepSegments?: number }

/** A session id as a file name: ids are UUIDs or plain names; anything else is escaped. */
const stemOf = (sessionId: string): string =>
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

/** The books as one journal had them before an event count, if its lines reach back that far. */
const stateBefore = (entries: Entry[], cut: number): { state: Map<Key, unknown>; rev: number; seq: number } | undefined => {
  const first = entries[0]
  // A snapshot holds changes up to its stamp: it serves only a cut after them.
  if (first && 'snapshot' in first && first.seq >= cut) return undefined
  const state = new Map<Key, unknown>()
  let rev = 0
  let seq = 0
  for (const e of entries) {
    if (e.seq >= cut) break
    apply(state, e)
    rev = e.rev
    seq = e.seq
  }
  return { state, rev, seq }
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
  /** The session's event count now. */
  readonly seqOf: () => number
  readonly options: Required<JournalOptions>
  readonly state = new Map<Key, unknown>()
  rev = 0
  /** The stamp of the last line: a new line never stamps lower. */
  lastSeq = 0
  /** Set while a hook writes for an event of its own: the lines it writes belong to that event. */
  pin: number | undefined
  bytes = 0
  /** What opening found wrong: lines a crash cut or that could not be read. */
  readonly damaged: string[] = []
  /** For a fork: the session it continues, or why its books could not be found. */
  forkedFrom: string | undefined
  lost: string | undefined
  compactions = 0

  constructor(dir: string, sessionId: string, seqOf: () => number, options: JournalOptions = {}) {
    this.dir = dir
    this.sessionId = sessionId
    this.path = fileOf(dir, sessionId)
    this.seqOf = seqOf
    this.options = { compactBytes: options.compactBytes ?? COMPACT_BYTES, keepSegments: options.keepSegments ?? KEEP_SEGMENTS }
  }

  /** Opens a session's journal: its own file, or for a fork without one, its source's books at the cut. */
  static async open(dir: string, sessionId: string, seqOf: () => number, fork?: ForkSource, options?: JournalOptions): Promise<Journal> {
    const j = new Journal(dir, sessionId, seqOf, options)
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
      const line: Entry = { rev: found.rev, seq: found.seq, snapshot: Object.fromEntries(found.state) }
      const text = `${JSON.stringify(line)}\n`
      await replaceFile(this.path, text)
      this.take(line)
      this.bytes = Buffer.byteLength(text)
      return
    }
    // Every journal of the source starts after the cut: the books there were compacted away.
    this.lost = `the books of ${fork.from} before event ${fork.cut} are no longer kept (only the newest ${this.options.keepSegments} replaced journals are)`
  }

  private take(e: Entry): void {
    apply(this.state, e)
    this.rev = Math.max(this.rev, e.rev)
    this.lastSeq = Math.max(this.lastSeq, e.seq)
  }

  /** The value now, read synchronously (the system-prompt section needs it so). */
  peek(key: Key): unknown {
    return this.state.get(key)
  }

  async get(key: Key): Promise<unknown> {
    const v = this.state.get(key)
    return v === undefined ? undefined : structuredClone(v)
  }

  async set(key: Key, value: unknown): Promise<void> {
    const before = this.state.get(key)
    const base = { rev: this.rev + 1, seq: Math.max(this.lastSeq, this.pin ?? this.seqOf()), key }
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
    const text = `${JSON.stringify({ rev: this.rev, seq: this.lastSeq, snapshot: Object.fromEntries(this.state) })}\n`
    await replaceFile(this.path, text)
    this.bytes = Buffer.byteLength(text)
    this.compactions += 1
    for (const old of (await segmentsOf(this.dir, this.sessionId)).slice(this.options.keepSegments)) await unlink(old.path).catch(() => undefined)
  }

  pointer(): Pointer {
    return { pmSession: this.sessionId }
  }
}

/** The pointer a [pm] message's source or a pm_* result's meta carries, if it is one. */
export const pointerIn = (v: unknown): Pointer | undefined => {
  const p = v as Partial<Pointer> | null | undefined
  return p && typeof p.pmSession === 'string' ? { pmSession: p.pmSession } : undefined
}

export const pointerOf = (e: { type: string; data?: any }): Pointer | undefined =>
  e.type === 'user/message' ? pointerIn(e.data?.source) : e.type === 'tool/result' ? pointerIn(e.data?.meta) : undefined

/**
 * Whose books a fork's inherited events had at its cut. The last pointer names the session
 * that wrote them; a fork point after it (DSH marks each with a tagged session/end-seed)
 * means a fork that never wrote books of its own took over there, with that session's
 * books as they stood at that point. A fork writes a pointer at its first step, so a fork
 * that has one wrote nothing before it.
 */
export const forkSource = (events: readonly { type: string; seq: number; data?: any }[], cut: number): ForkSource | undefined => {
  let forkedAt: number | undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]!
    if (e.seq >= cut) continue
    if (e.type === 'session/end-seed' && e.data?.inherited === true) {
      forkedAt = e.seq
      continue
    }
    const p = pointerOf(e)
    if (p) return { from: p.pmSession, cut: forkedAt ?? cut }
  }
  return undefined
}
