// Codex's words for the method, and what the adapter recognises in a Codex session.

import { methodText, reflow, type HostTerms } from '../src/method'

/**
 * The method in Codex's terms, without line breaks: the adapter rewraps it (reflow). Codex
 * plugins ship no agent roles, so a worker is an ordinary spawn_agent child whose message
 * names its node on a line of its own ("node: n3"); a reviewer's names it as "review: n3".
 * Only such a spawn gets <pm-context>, so the model's own exploration agents do not move
 * nodes to review. A tool cannot end a Codex turn: after a pm_end proposal the adapter
 * refuses every further tool call in that turn instead. Codex has no plugin slash commands,
 * so the human ends a plan by telling the agent, in plain words or through the plugin's pm
 * skill ("$pm end" in the composer).
 */
export const CODEX_TERMS: HostTerms = {
  worker: 'worker (spawn_agent with a "node: <id>" line)',
  dispatch: 'spawn_agent, with a message that has a line "node: <id>"',
  nameNode: 'Name the node that way even when it is the current focus: only a message that names its node gets the block.',
  isolation: 'each get their own checkout (a git worktree you create first, named in the message)',
  review: 'a spawn_agent whose message has a line "review: <id>"',
  goalLoop: ' (Codex refuses every other tool call for the rest of that turn, so finish your reply there; a /goal that is still active goes on until the human pauses it with /goal pause)',
  goal: 'A /goal',
  endCommand: 'their own request to end it (in plain words, or with the pm skill)',
  assistant: 'Codex',
}

/** The method in Codex's words, rewrapped around them: sent by SessionStart and in pm_init's reply. */
export const METHOD = reflow(methodText(CODEX_TERMS))

export const REFUSAL = 'the pm_* tools belong to the PM session; put what you found, and any proposal, in your report'

/**
 * What a pm_end proposal's reply says of the turn, in place of the core's "Your turn ends with this
 * call": a tool cannot end a Codex turn. With the call's turn known, PreToolUse refuses every
 * further call in it (D10); without, nothing does.
 */
export const PROPOSAL_TURN_END =
  'Codex cannot end the turn from a tool, so every further tool call in this turn is refused (completing a /goal ' +
  'excepted): finish your reply to the human now; they answer next.'
export const PROPOSAL_NO_TURN = 'Codex cannot end the turn from a tool: finish your reply to the human now; they answer next.'

/** The refusal PreToolUse gives after a proposal (D10). */
export const PROPOSAL_DENIAL =
  'pm-runtime: you proposed ending the plan (pm_end) in this turn, so no more tool calls run in it. ' +
  'End your reply now; the human answers next.'

/** The tools that edit files, and those that do the work itself, as Codex hooks name them. */
export const EDIT_TOOLS = new Set(['apply_patch'])
export const WORK_TOOLS = new Set([...EDIT_TOOLS, 'shell', 'local_shell', 'exec_command', 'write_stdin'])
export const SPAWN_TOOL = 'spawn_agent'
/** The MCP server's name in .mcp.json: Codex names its tools mcp__pm__<tool> in hooks. */
export const SERVER = 'pm'
export const PM_TOOL = /^mcp__pm__(pm_[a-z]+)$/

/** What a spawn message says it is: a worker on "node: n3", a reviewer on "review: n3", else nothing of ours. */
export const childRole = (message: string): { kind: 'worker' | 'reviewer'; named: string } | undefined => {
  const review = /^\s*review:\s*(n\d+)\b/im.exec(message)?.[1]
  if (review) return { kind: 'reviewer', named: review }
  const node = /^\s*node:\s*(n\d+)\b/im.exec(message)?.[1]
  return node ? { kind: 'worker', named: node } : undefined
}

// The instructions a worker and a reviewer get with their <pm-context>: the same words as the
// Claude Code plugin's agents (claude/agents/*.md, below their front matter). A unit test keeps
// the two equal.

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
