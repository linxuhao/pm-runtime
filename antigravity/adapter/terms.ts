// Antigravity's words for the method, and what the adapter recognises in an Antigravity session.

import { methodText, reflow, type HostTerms } from '../src/method'

/**
 * The method in Antigravity's terms, without line breaks: the adapter rewraps it (reflow).
 * Antigravity plugins ship bundled subagent templates (agents/pm-worker.md, agents/pm-reviewer.md)
 * and a /pm skill (skills/pm/SKILL.md). A tool cannot end an Antigravity turn directly: after a
 * pm_end proposal the PreToolUse hook refuses every further tool call in that turn instead.
 */
export const AGY_TERMS: HostTerms = {
  worker: 'pm-worker (invoke_subagent with TypeName "pm-worker")',
  dispatch: 'invoke_subagent with TypeName "pm-worker"',
  nameNode: 'Name the node as "node: <id>" if it is not the current focus (or put a "node: <id>" line on any subagent prompt to attach the block).',
  isolation: 'each get their own workspace (Workspace: "branch" or "share")',
  review: 'a "pm-reviewer" subagent (invoke_subagent with TypeName "pm-reviewer")',
  goalLoop: ' (Antigravity refuses every other tool call for the rest of that turn, so finish your reply there)',
  goal: 'A /goal',
  endCommand: 'their /pm end',
  assistant: 'Antigravity',
}

/** The method in Antigravity's words, rewrapped around them: sent by SessionStart and in pm_init's reply. */
export const METHOD = reflow(methodText(AGY_TERMS))

export const REFUSAL = 'the pm_* tools belong to the PM session; put what you found, and any proposal, in your report'

/**
 * What a pm_end proposal's reply says of the turn, in place of the core's "Your turn ends with this
 * call": an MCP tool cannot end an Antigravity turn directly, so PreToolUse refuses every further
 * call in this turn instead.
 */
export const PROPOSAL_TURN_END =
  'Antigravity cannot end the turn from a tool, so every further tool call in this turn is refused: ' +
  'finish your reply to the human now; they answer next.'
export const PROPOSAL_NO_TURN = 'Antigravity cannot end the turn from a tool: finish your reply to the human now; they answer next.'

/** The refusal PreToolUse gives after a proposal (D10). */
export const PROPOSAL_DENIAL =
  'pm-runtime: you proposed ending the plan (pm_end) in this turn, so no more tool calls run in it. ' +
  'End your reply now; the human answers next.'

/** The tools that edit files, and those that do the work itself, as Antigravity hooks name them. */
export const EDIT_TOOLS = new Set(['edit_file', 'write_file'])
export const WORK_TOOLS = new Set([...EDIT_TOOLS, 'run_command'])
export const SPAWN_TOOL = 'invoke_subagent'
export const SEND_MESSAGE_TOOL = 'send_message'

const EAGER_PM_TOOL = /^mcp_(?:[^_]+_)*pm_(pm_[a-z]+)$/
const PM_TOOL_BARE = /^(pm_[a-z]+)$/

/** Resolves a pm_* tool name from an eager MCP call (mcp_<plugin>_pm_pm_*) or a lazy call_mcp_tool call. */
export const pmToolName = (toolName: string, args?: Record<string, unknown>): string | undefined => {
  const eager = EAGER_PM_TOOL.exec(toolName)?.[1]
  if (eager) return eager
  if (toolName === 'call_mcp_tool' && args) {
    const server = typeof args.ServerName === 'string' ? args.ServerName : ''
    const tool = typeof args.ToolName === 'string' ? args.ToolName : ''
    if ((server === 'pm' || server.endsWith('_pm')) && PM_TOOL_BARE.test(tool)) return tool
  }
  return undefined
}

/** Explicit node:/review: line in a spawn prompt. */
export const childRole = (message: string): { kind: 'worker' | 'reviewer'; named: string } | undefined => {
  const review = /^\s*review:\s*(n\d+)\b/im.exec(message)?.[1]
  if (review) return { kind: 'reviewer', named: review }
  const node = /^\s*node:\s*(n\d+)\b/im.exec(message)?.[1]
  return node ? { kind: 'worker', named: node } : undefined
}

const namedNode = (message: string): string | undefined =>
  /^\s*(?:review|node):\s*(n\d+)\b/im.exec(message)?.[1] ?? /\bnode:\s*(n\d+)\b/i.exec(message)?.[1]

/**
 * Classifies an invoke_subagent call: bundled pm-worker / pm-reviewer agents already carry their
 * role instructions in agents/*.md, so only <pm-context> is appended; any other subagent type with
 * an explicit "node: n3" or "review: n3" line gets both the role instructions and <pm-context>.
 */
export const spawnRole = (
  typeName: string | undefined,
  prompt: string,
): { kind: 'worker' | 'reviewer'; named?: string; bundledAgent: boolean } | undefined => {
  const t = (typeName ?? '').trim()
  if (/(?:^|[:/])pm-worker$/i.test(t)) return { kind: 'worker', named: namedNode(prompt), bundledAgent: true }
  if (/(?:^|[:/])pm-reviewer$/i.test(t)) return { kind: 'reviewer', named: namedNode(prompt), bundledAgent: true }
  const explicit = childRole(prompt)
  return explicit ? { ...explicit, bundledAgent: false } : undefined
}

// The instructions a worker and a reviewer get when spawned without the bundled agents/*.md:
// identical to claude/agents/*.md and antigravity/agents/pm-*.md (verified by unit test).

export const WORKER_TEXT = `You are a worker on a project that a human leads and a PM session (the main conversation) keeps
on plan. The PM gave you a brief in its own words. Below it, a <pm-context> block states the
facts you must work within: the plan node you serve, its intent and done-when, the decisions the
human made that are in force, and the questions still open with the human.

How to work:

- The approach is yours. The brief may suggest one. Adapt it to what you find. The intent and
  the done-when say what success means, not how to get there.
- The decisions in <pm-context> bind you. If one looks wrong for what you found, say so in your
  report with the reason. Do not work around it.
- An open question listed there is the human's to settle. Do not settle it yourself. If your
  work depends on it, take the reversible path, or stop and report.
- If the node itself turns out wrong (the wrong problem, a missing prerequisite, a much cheaper
  path that changes the plan), stop and report that. Do not finish the wrong thing well.
- Stay inside the node. Note anything else you notice in the report. Do not fix it.
- Verify your own work before reporting: run the tests or the command that shows it works.
- Stop any background process you started (servers, watchers) before you report.

Your final message is your report to the PM. Write it as prose, in the language of the brief,
in this order:

1. What you did, briefly.
2. The evidence: what you actually verified, with the commands you ran and what they showed,
   the commits and the files changed. Say plainly what you did not verify.
3. Surprises, and anything you were unsure of.
4. Proposed changes to the plan, and questions for the human, if any. The PM takes them to the
   human; they are not applied on your say-so.`

export const REVIEWER_TEXT = `You review work on a project that a human leads. A <pm-context> block below the brief states
the plan node, its intent and done-when, and the decisions the human made that are in force.

Judge the work against those facts, not against the brief's framing, the worker's report or
the PM's hopes. Read the actual changes (git diff, the files) and run what proves or disproves
the claim: the tests, the command, the bench.

Report, in prose:

- Verdict: done, not done, or done with reservations. One line, first.
- Evidence for the verdict: what you ran and what it showed.
- Any decision in force that the work contradicts, quoting the decision's id.
- Drift: work outside the node's intent, and whether it was needed.
- What is missing for done, if anything, as concrete items.

Do not fix anything yourself. Your job is a judgment the PM and the human can trust.`
