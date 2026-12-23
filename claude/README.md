# pm-runtime

pm-runtime keeps a long Claude Code session on plan while a human leads it.

In very long sessions Claude forgets the overall design and over-focuses on local detail:
compaction drops the plan, and by turn 300 the plan from turn 20 is buried under file dumps.
pm-runtime gives the session a small project-management runtime that **Claude operates
itself**:

- **a plan tree** of nodes, each with an intent and a done-when;
- **a focus stack**: a side task found on the way is an explicit *detour* that pops back to
  where you were;
- **the human's decisions**, recorded when they are made, each with a verbatim quote of the
  human's words (checked against what the human typed), and binding all later work;
- **open questions** only the human can settle;
- **dispatch**: content work goes to a `pm-runtime:worker` subagent with fresh context, so
  the main session keeps the plan, the human and review in its context, not file dumps.

You lead and decide. Claude keeps the books with the `pm_*` tools. You never have to type a
command.

## How it keeps the plan in front of Claude

- Every prompt you type carries at most 6 `[pm]` lines: the goal, the focus path (for example
  `Search API › ranking › [detour] fix flaky fixture`), the done-when, and counts (nodes
  waiting for review, workers out, open questions, decisions). The last line asks Claude to
  say so when a request falls outside the focus, and to ask you whether it is a new node, a
  detour or a change of plan.
- A message that wakes the session and is not yours (a letter that aitelier-driver delivers,
  another plugin's message, another session's) carries the same lines. Its last line says what to
  do with it: deal with it if it serves the focus, a detour if it cannot wait, else a note, then
  back to the work. It never counts as your words.
- The first prompt of a session, and the first after a resume (not after a reload of the mod), carries the full brief:
  focus, every decision in force, open questions, Claude's permanent notes, then the plan
  tree. A compaction ends with the brief, the last log lines and your last prompt, so the
  plan and the decisions survive it. If that ever fails, your next prompt carries the brief.
- The method (how to work as the PM) is one system-prompt section, sent only once the
  session has a plan.
- When Claude dispatches a worker, it writes the brief in its own words. pm-runtime
  appends a `<pm-context>` block with the node, the decisions in force and the open
  questions. These are facts, not a procedure: the worker chooses its own approach and
  reports in prose. Its report moves its own node to *review*, and Claude checks the work
  before marking the node done. Workers cannot touch the books.
- Nudges, never blocks. If a turn changed files without a `pm_log`, the next prompt says
  so. A turn that made many edits and commands in the main session gets a suggestion to
  dispatch. A worker that failed or was stopped is flagged too.
- A decision quotes your words: a prompt you typed, or the objective of a `/goal` you set. A
  short quote ("ok", "同意") counts only when it was the whole of one of your recent prompts,
  or a whole line of one, and changing the goal needs your words as well. A passing "don't …
  yet" is kept as a note, not a decision.
- Every message carries the time in your timezone (`[time] 2026-12-06 17:30 Asia/Shanghai
  (UTC+08:00)`). In a long turn a tool result (Bash, Read, edits, searches, agents) carries a
  newer one, at most once a minute.
  Claude begins each reply with it, and does not guess the time. This works with or without a plan.
- A `/goal` is a stretch of autonomous work inside the plan: when it is met, Claude marks the
  goal complete and the plan goes on. When the plan's own goal looks met, Claude proposes
  ending the plan with `pm_end`. That call ends its turn, so it waits for your answer instead
  of looping (under `/goal` too). The plan ends on your words typed after that proposal, when
  you ask in your latest prompt to end it, or when you type `/pm end`.
- Nothing pm-runtime adds rewrites what was already sent, so the prompt cache holds (see
  DESIGN §14).

## Install

At the prompt of a terminal session:

```
/plugin install pm-runtime --marketplace linxuhao/pm-runtime
```

From a shell:

```
claude plugin install pm-runtime --marketplace linxuhao/pm-runtime
```

In the desktop app, click **+** next to the prompt box, then **Plugins**. Choose **Add
marketplace**, enter `linxuhao/pm-runtime`, then choose **Add plugin**.

To update: `claude plugin update pm-runtime@pm-runtime`, then restart Claude Code.

pm-runtime is a mod: a hooks module for Claude Code's function-hooks runtime. It needs a
Claude Code build that has that runtime (developed against 2.1.334 and 2.1.335). The API is
early access, so run `/pm doctor` after an update to see which hooks fired.

## Use

Tell Claude what you are building. Once there is a goal, Claude calls `pm_init`, which
starts this session's plan. It then builds the first plan with you. From then on, talk as
usual.

| You type | What happens |
|---|---|
| `/pm` | the full brief: goal, plan tree, focus stack, decisions, open questions |
| `/pm open` | a pane beside the chat with the live plan |
| `/pm decide <text>` | records a decision yourself (no quote needed) |
| `/pm answer <id> <text>` | answers an open question |
| `/pm end [summary]` | ends this session's plan |
| `/pm doctor` | the Claude Code version, which hooks fired, whether every compaction got its brief, the time and zone in use, and the prompt cache (warm or cold, the cause of the latest miss) |

The band above the prompt shows the focus path. Its **plan** button opens the pane.

Tools Claude calls: `pm_init`, `pm_plan`, `pm_focus` (push, detour, pop, switch),
`pm_decide`, `pm_ask`, `pm_answer`, `pm_note`, `pm_log`, `pm_done` (needs evidence),
`pm_status`, `pm_end`. Agent types: `pm-runtime:worker` and `pm-runtime:reviewer`.

Options, set in the config menu or under `pluginConfigs` in settings:

| Option | Default | |
|---|---|---|
| `timezone` | the zone of the machine Claude Code runs on | your IANA zone, such as `Asia/Shanghai` or `Europe/Paris`. Set it when Claude Code runs somewhere else than where you sit: the desktop app over SSH, a server, a container. The plugin runs where Claude Code runs, and cannot see your device's zone |
| `timestamps` | `true` | the `[time]` lines and the rule to begin each reply with them |
| `dispatch_nudge_calls` | 8 | tool calls in one main-session turn before the dispatch suggestion |

## What differs on this host

The same core runs on DSH and Codex (see the repository's README). On Claude Code:

- The band above the prompt and the pane (`/pm open`) show the plan; DSH and Codex print it.
- `/pm` is a real command; on Codex it is a skill (`$pm`).
- Workers and reviewers are agent types (`pm-runtime:worker`, `pm-runtime:reviewer`); on DSH
  and Codex they are marked by a `node:` / `review:` line in the spawn's prompt.
- The `pm_*` tools other than `pm_init` appear once a plan exists; on DSH and Codex they are
  there from the start and refuse before `pm_init`.
- The books are kept in Claude Code's session state, so a rewind puts back the plan as it
  stood (on Codex it does not). DSH and Codex keep them in a journal file per session.
- A `pm_end` proposal ends the turn itself; under `/goal`, the goal waits with it.
- Limits: the mod API is early access, and an update of Claude Code can move it (`/pm doctor`
  shows which hooks fired). Each kept value stays under the engine's 100,000-character limit
  (see "What it stores").

## What each hook does

All of them are in `hooks/register.tsx`. None blocks your work, changes a permission mode or
reads anything outside the session. When there is no plan, only the `[time]` lines and the
`pm_init` tool remain.

| Hook | What it does | What it changes |
|---|---|---|
| `session.start` | registers `pm_init` and `/pm`; with a plan, the other `pm_*` tools | nothing in the conversation |
| `session.load` | after a resume, offers the tools again and marks that the next prompt carries the brief | nothing |
| `session.end` | marks that the next session's first prompt carries the brief | nothing |
| `prompt.compose` | main session only: adds two static system-prompt sections, the time rule (when `timestamps` is on) and, with a plan, the PM method | appends sections; never rewrites the existing ones |
| `prompt.submit` | keeps your prompt, and a `/goal`'s condition (to check decision quotes) | appends to the prompt's context: the `[time]` line, and with a plan the `[pm]` lines, or the full brief at the start of a session; a letter or another plugin's message gets the `[pm]` lines too. The text is unchanged |
| `session.compact` | after a compaction, re-adds what it dropped | appends one message: the brief, the last log lines and your last prompt (for a worker: its node's facts) |
| `tool.run` | one hook per `pm_*` tool, each naming its own tool: runs it; refuses it to subagents. It answers no other tool's call | a `pm_end` proposal ends the turn, so Claude waits for you |
| `tool.offer` | hides the `pm_*` tools from subagents | which tools a subagent is offered |
| `tool.call` | main session: counts edits and commands for the end-of-turn nudges | Bash, Read, Edit, Write, Grep, Glob, Agent and `pm_*` results get a newer `[time]` line, at most once a minute. The result itself is unchanged |
| `agent.spawn` | `pm-runtime:worker` and `pm-runtime:reviewer` only: remembers which node the agent serves | appends a `<pm-context>` block (node, decisions in force, open questions) to the brief Claude wrote. Other agents are untouched |
| `agent.report` | logs a worker's or reviewer's report; moves a finished worker's node to *review* | the books only |
| `turn.start`, `turn.complete` | count the turn's work; queue a nudge for the next prompt (no `pm_log`, or many edits without a worker) | nothing in the turn itself |
| `ui.render` `AbovePrompt` | draws the focus band above the prompt | adds one row |
| `ui.render` `Pane` | draws the pm pane that `/pm open` opens | its own pane only |
| `command.run` `pm` | answers `/pm` and its verbs | its own command only |

## What it stores, and where

The plan belongs to **the session**, not to the repository. pm-runtime makes one long session
stronger. It is not a project tracker shared between sessions. The books (plan, focus stack,
decisions, questions, notes, a log of up to 200 lines, and the prompts you typed, which are
used only to check decision quotes) are kept with the conversation, in Claude Code's session
state:

- a resume or a fork brings them back, and a compaction carries them;
- a rewind puts back the plan as it stood at that point;
- `/clear` and a new session start without a plan.

Two sessions in one repository, or two people's sessions, never share a plan or overwrite
each other's. Nothing is written into your repository.

Each kept value stays under the engine's limit of 100,000 characters. The log and the kept
prompts roll over. When the plan grows large, finished and dropped work moves to an archive
(`pm_status all` lists it), so the limit counts only what is live.

pm-runtime makes **no network requests and no model calls** of its own, and sends nothing
anywhere. Its state is in the session's transcript on your disk, like the rest of the
conversation.

## Develop

This plugin lives in the `claude/` folder of the
[pm-runtime repository](https://github.com/linxuhao/pm-runtime). From the repository root:

```
npm test                         # the vendored core matches core/, then the pure core's unit tests
claude plugin test ./claude      # the hooks against the engine
claude plugin validate ./claude
```

The rules (the state model, the focus stack, rendering, the quote check) live in the
repository's `core/` and do no I/O. `src/` here is a generated copy of `core/`: edit
`core/` and run `npm run sync`, never `src/`. `hooks/register.tsx` is a thin adapter from
engine events to the core. The adapter is the part to change when the mod API moves.
`DESIGN.md` at the repository root has the reasoning.

## License

MIT
