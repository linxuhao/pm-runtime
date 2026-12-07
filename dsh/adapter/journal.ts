// The session's books on DSH: a sidecar file per session, next to DSH's own data, written as an
// append-only journal. DSH keeps no plugin state that travels with a session for a plugin
// outside its repository (its plugin records are reserved, and an unknown event type makes
// the session unreadable on resume), so the books live beside the session, keyed by its id.
//
// Each line is one change of one key, numbered by revision and stamped with the session's
// event count when it was written. A resume reopens the file. A fork (DSH's "fork from a
// completed turn") has a new id: it finds the session it came from through the pointer that
// rode on the last [pm] message or pm_* result it inherited, and copies that session's
// journal up to the cut, so the fork starts with the books as they stood there.

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Backend, Key } from '../src/store'

/** One change: the whole value of a key, or what an append-only list dropped and gained. */
export type Entry =
  | { rev: number; seq: number; key: Key; set: unknown }
  | { rev: number; seq: number; key: Key; drop: number; push: unknown[] }

/** Where a [pm] message or a pm_* result says the books stood: whose journal, at which revision. */
export type Pointer = { pmSession: string; ledgerRev: number }

/** A session id as a file name: ids are UUIDs or plain names; anything else is escaped. */
export const fileOf = (dir: string, sessionId: string): string =>
  join(dir, `${/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) ? sessionId : encodeURIComponent(sessionId).replace(/%/g, '_')}.jsonl`)

const apply = (state: Map<Key, unknown>, e: Entry): void => {
  if ('set' in e) state.set(e.key, e.set)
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

const parse = (text: string): Entry[] =>
  text.split('\n').filter(l => l.trim()).flatMap(l => {
    try {
      return [JSON.parse(l) as Entry]
    } catch {
      // A line cut by a crash mid-write: what came before it still stands.
      return []
    }
  })

export class Journal implements Backend {
  readonly path: string
  /** The session's event count now: each entry records it, so a fork knows what it inherited. */
  readonly seqOf: () => number
  readonly state = new Map<Key, unknown>()
  rev = 0

  constructor(path: string, seqOf: () => number) {
    this.path = path
    this.seqOf = seqOf
  }

  /** Opens a session's journal: its own file, or for a fork without one, its source's up to the cut. */
  static async open(dir: string, sessionId: string, seqOf: () => number, fork?: { from: Pointer; cut: number }): Promise<Journal> {
    const j = new Journal(fileOf(dir, sessionId), seqOf)
    await mkdir(dir, { recursive: true })
    if (existsSync(j.path)) {
      for (const e of parse(await readFile(j.path, 'utf8'))) j.take(e)
    } else if (fork && fork.from.pmSession !== sessionId) {
      const source = fileOf(dir, fork.from.pmSession)
      const inherited = existsSync(source) ? parse(await readFile(source, 'utf8')).filter(e => e.seq <= fork.cut) : []
      if (inherited.length) {
        await appendFile(j.path, inherited.map(e => JSON.stringify(e)).join('\n') + '\n')
        for (const e of inherited) j.take(e)
      }
    }
    return j
  }

  private take(e: Entry): void {
    apply(this.state, e)
    this.rev = Math.max(this.rev, e.rev)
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
    const base = { rev: this.rev + 1, seq: this.seqOf(), key }
    // The log and the prompts grow at the tail and drop at the head: write only the change.
    const delta = Array.isArray(before) && Array.isArray(value) ? listDelta(before, value) : undefined
    const entry: Entry = delta && JSON.stringify(delta).length < JSON.stringify(value).length
      ? { ...base, ...delta }
      : { ...base, set: value }
    await appendFile(this.path, `${JSON.stringify(entry)}\n`)
    this.take(structuredClone(entry))
  }

  pointer(sessionId: string): Pointer {
    return { pmSession: sessionId, ledgerRev: this.rev }
  }
}

/** The pointer a [pm] message's source or a pm_* result's meta carries, if it is one. */
export const pointerIn = (v: unknown): Pointer | undefined => {
  const p = v as Partial<Pointer> | null | undefined
  return p && typeof p.pmSession === 'string' && typeof p.ledgerRev === 'number' ? { pmSession: p.pmSession, ledgerRev: p.ledgerRev } : undefined
}

/** The last pointer among a fork's inherited events: the session whose books it continues. */
export const lastPointer = (events: readonly { type: string; data?: any }[]): Pointer | undefined => {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]!
    const p = e.type === 'user/message' ? pointerIn(e.data?.source) : e.type === 'tool/result' ? pointerIn(e.data?.meta) : undefined
    if (p) return p
  }
  return undefined
}
