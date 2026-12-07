// DSH's words for the method, and what the adapter recognises in a DSH session.

import type { HostTerms } from '../src/method'

/**
 * The method in DSH's terms, without line breaks: the adapter rewraps the method (reflow). A worker is an ordinary `subagent` child whose prompt names its
 * node on a line of its own ("node: n3"); a reviewer's names it as "review: n3". Only a child
 * whose prompt names a node gets <pm-context>, so the model's own exploration children do not
 * move nodes to review.
 */
export const DSH_TERMS: HostTerms = {
  worker: 'subagent whose prompt names its node',
  dispatch: 'the subagent tool, with a prompt that has a line "node: <id>"',
  nameNode: 'Name the node that way even when it is the current focus: only a prompt that names its node gets the block.',
  isolation: 'each get their own checkout (a git worktree, given as the subagent\'s cwd)',
  review: 'a subagent whose prompt has a line "review: <id>"',
  goalLoop: ' (an active goal is paused as the turn ends; the human resumes it with /goal resume)',
  goal: 'A goal (/goal)',
  endCommand: 'their /pm end',
  assistant: 'the agent',
}

/** The tools that edit files, and those that do the work itself, in DSH's catalog. */
export const EDIT_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
export const WORK_TOOLS = new Set([...EDIT_TOOLS, 'bash', 'pwsh'])
/** DSH's delegation tools (tool-subagent's default name, and its fork variant). */
export const SUBAGENT_TOOLS = new Set(['subagent', 'subagent_fork'])

/** What a child's brief says it is: a worker on "node: n3", a reviewer on "review: n3", else nothing of ours. */
export const childRole = (brief: string): { kind: 'worker' | 'reviewer'; named: string } | undefined => {
  const review = /^\s*review:\s*(n\d+)\b/im.exec(brief)?.[1]
  if (review) return { kind: 'reviewer', named: review }
  const node = /^\s*node:\s*(n\d+)\b/im.exec(brief)?.[1]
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
