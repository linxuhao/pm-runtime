// The pm_* tools as a stdio MCP server for Antigravity. Antigravity passes the calling
// conversation's id and the root conversation's id in _meta on every tools/call:
//   "antigravity.google/conversation_id"
//   "antigravity.google/root_conversation_id"
// A call from a subagent (conversation_id !== root_conversation_id) is refused: the books
// belong to the PM session.

import { createInterface } from 'node:readline'

import { runPmTool } from '../src/hooks'
import { PmError } from '../src/model'
import { INIT_SPEC, SPECS, type ToolName } from '../src/tools'
import { withSession } from './session'
import { METHOD, PROPOSAL_NO_TURN, PROPOSAL_TURN_END, REFUSAL } from './terms'

export const VERSION = '0.5.2'

export type McpDeps = {
  /** The books' directory (<PLUGIN_DATA>/sessions). */
  dir: string | undefined
  clock?: () => number
}

const NAMES = new Set<string>([INIT_SPEC.name, ...SPECS.map(s => s.name)])

/** The tools as Antigravity lists them. */
export const toolList = () =>
  [INIT_SPEC, ...SPECS].map(spec => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    annotations: { readOnlyHint: spec.name === 'pm_status', destructiveHint: false, openWorldHint: false },
  }))

type CallResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const result = (text: string, isError = false): CallResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) })

/** Extracts (sessionId, callerId) from Antigravity's _meta (with env fallback for single-session setups). */
const callerIds = (meta: Record<string, any>): { sessionId: string; callerId: string } => {
  const convId = String(meta['antigravity.google/conversation_id'] ?? meta.threadId ?? meta.sessionId ?? '')
  const rootId = String(meta['antigravity.google/root_conversation_id'] ?? meta.sessionId ?? convId)
  return { sessionId: rootId, callerId: convId || rootId }
}

/** One tools/call. */
export const callTool = async (
  params: { name?: string; arguments?: Record<string, unknown>; _meta?: Record<string, any> },
  deps: McpDeps,
): Promise<CallResult> => {
  const name = String(params.name ?? '')
  if (!NAMES.has(name)) return result(`unknown tool ${name}`, true)
  const { sessionId, callerId } = callerIds(params._meta ?? {})
  if (!sessionId) {
    return result('pm-runtime: this Antigravity build sent no conversation id with the MCP call, so the books cannot be found', true)
  }
  if (callerId !== sessionId) return result(REFUSAL, true)
  if (!deps.dir) return result('pm-runtime: the plugin data directory could not be resolved', true)
  const input = structuredClone(params.arguments ?? {}) as Record<string, unknown>
  const clock = deps.clock ?? Date.now
  try {
    const text = await withSession(deps.dir, sessionId, async s => {
      const turnId = s.state.turn.id || undefined
      let out = await runPmTool(name as ToolName, input, {
        store: s.store,
        now: new Date(clock()).toISOString(),
        workers: name === 'pm_status' ? (await s.store.runtime()).dispatches : undefined,
        pending: s.state,
        turnEnd: turnId ? PROPOSAL_TURN_END : PROPOSAL_NO_TURN,
      })
      if (name === 'pm_init') {
        s.state.briefed = true
        out = `${out}\n\n${METHOD}`
      }
      // A tool cannot end an Antigravity turn directly: PreToolUse refuses further calls in this turn (D10).
      if (name === 'pm_end' && !input.quote && turnId) s.state.proposedTurn = turnId
      if (name === 'pm_status' && !s.state.hookAt) {
        out += '\n\n[pm] No pm-runtime hook has run in this session, so there are no [pm] lines and no quotes to check: ' +
          'verify that the pm-runtime plugin and its hooks are enabled in Antigravity.'
      }
      return out
    }, { clock })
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
