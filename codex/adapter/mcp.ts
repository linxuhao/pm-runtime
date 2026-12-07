// The pm_* tools as a stdio MCP server. Codex starts one per process and shares it between its
// threads, so every call names its session: Codex puts the root thread's id (sessionId) and
// the calling thread's id (threadId) in the call's _meta. A call from a subagent (threadId ≠
// sessionId) is refused: the books are the PM's.

import { createInterface } from 'node:readline'

import { runPmTool } from '../src/hooks'
import { PmError } from '../src/model'
import { INIT_SPEC, SPECS, type ToolName } from '../src/tools'
import { findRollout, forkSourceOf, rolloutHeader, withSession } from './session'
import { METHOD, PROPOSAL_NO_TURN, PROPOSAL_TURN_END, REFUSAL } from './terms'

export const VERSION = '0.1.0'

export type McpDeps = {
  /** The books' directory ($CODEX_HOME/plugins/data/<plugin>-<marketplace>/sessions). */
  dir: string | undefined
  /** $CODEX_HOME, to find a fork's source rollout. */
  codexHome: string | undefined
  clock?: () => number
}

const NAMES = new Set<string>([INIT_SPEC.name, ...SPECS.map(s => s.name)])

/** The tools as Codex lists them: none needs approval (they only keep this session's books). */
export const toolList = () =>
  [INIT_SPEC, ...SPECS].map(spec => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    annotations: { readOnlyHint: spec.name === 'pm_status', destructiveHint: false, openWorldHint: false },
  }))

type CallResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const result = (text: string, isError = false): CallResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) })

/** The turn metadata Codex attaches to a call: an object, or its JSON text. */
const turnMetaOf = (meta: Record<string, any>): Record<string, any> => {
  const v = meta['x-codex-turn-metadata']
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as Record<string, any>
    } catch {
      return {}
    }
  }
  return v && typeof v === 'object' ? v : {}
}

/** One tools/call. */
export const callTool = async (params: { name?: string; arguments?: Record<string, unknown>; _meta?: Record<string, any> }, deps: McpDeps): Promise<CallResult> => {
  const name = String(params.name ?? '')
  if (!NAMES.has(name)) return result(`unknown tool ${name}`, true)
  const meta = params._meta ?? {}
  const turn = turnMetaOf(meta)
  const sessionId = String(meta.sessionId ?? turn.session_id ?? '')
  const threadId = String(meta.threadId ?? turn.thread_id ?? sessionId)
  if (!sessionId) return result('pm-runtime: this Codex build sent no session id with the call, so the books cannot be found', true)
  if (threadId !== sessionId) return result(REFUSAL, true)
  if (!deps.dir) return result('pm-runtime: the plugin\'s data directory could not be found from where Codex installed it', true)
  const input = structuredClone(params.arguments ?? {}) as Record<string, unknown>
  const clock = deps.clock ?? Date.now
  // A fork whose hooks did not run yet (not trusted): its own rollout's first line says where it was cut.
  const fork = async () => {
    if (!deps.codexHome || typeof turn.forked_from_thread_id !== 'string') return undefined
    const rollout = await findRollout(deps.codexHome, sessionId)
    const header = rollout ? await rolloutHeader(rollout) : undefined
    return header?.forkedFrom && header.ordinal !== undefined ? forkSourceOf(deps.codexHome, header.forkedFrom, header.ordinal) : undefined
  }
  const turnId = typeof turn.turn_id === 'string' ? turn.turn_id : undefined
  try {
    const text = await withSession(deps.dir, sessionId, async s => {
      let out = await runPmTool(name as ToolName, input, {
        store: s.store,
        now: new Date(clock()).toISOString(),
        workers: name === 'pm_status' ? (await s.store.runtime()).dispatches : undefined,
        pending: s.state,
        turnEnd: turnId ? PROPOSAL_TURN_END : PROPOSAL_NO_TURN,
      })
      if (name === 'pm_init') out = `${out}\n\n${METHOD}`
      // A tool cannot end a Codex turn: PreToolUse refuses every further call in this one (D10).
      if (name === 'pm_end' && !input.quote && turnId) s.state.proposedTurn = turnId
      if (name === 'pm_status' && !s.state.hookAt) {
        out += '\n\n[pm] No pm-runtime hook has run in this session, so there are no [pm] lines and no quotes to check: ' +
          'the human has to trust the plugin\'s hooks (/hooks in the Codex TUI, then trust them).'
      }
      return out
    }, { clock, fork })
    return result(text)
  } catch (error) {
    if (error instanceof PmError) return result(error.message, true)
    return result(`pm-runtime: ${String((error as Error)?.message ?? error)}`, true)
  }
}

/** Serves MCP over newline-delimited JSON-RPC on stdin/stdout. */
export const serve = (deps: McpDeps, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): void => {
  const send = (m: unknown) => output.write(`${JSON.stringify(m)}\n`)
  createInterface({ input, crlfDelay: Infinity }).on('line', line => {
    let m: { id?: string | number; method?: string; params?: any }
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    if (m.id === undefined || m.id === null) return
    const reply = (r: Promise<unknown> | unknown) =>
      Promise.resolve(r).then(
        res => send({ jsonrpc: '2.0', id: m.id, result: res }),
        error => send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String((error as Error)?.message ?? error) } }),
      )
    switch (m.method) {
      case 'initialize':
        return void reply({
          protocolVersion: m.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'pm-runtime', version: VERSION },
        })
      case 'tools/list':
        return void reply({ tools: toolList() })
      case 'tools/call':
        return void reply(callTool(m.params ?? {}, deps))
      case 'ping':
        return void reply({})
      default:
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } })
    }
  })
}
