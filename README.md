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
  `Search API › ranking › [detour] fix flaky fixture`), the done-when, and counts. The last
  line asks Claude to say so when a request falls outside the focus, and to ask you whether
  it is a new node, a detour or a change of plan.
- The first prompt of a session, and the first after `/clear` or a resume, carries the full
  brief. A compaction ends with the brief too, so the plan and the decisions survive it.
- The method (how to work as the PM) is one system-prompt section, sent only once the
  session has a plan.
- When Claude dispatches a worker, it writes the brief in its own words. pm-runtime
  appends a `<pm-context>` block with the node, the decisions in force and the open
  questions. These are facts, not a procedure: the worker chooses its own approach and
  reports in prose. Its report moves the node to *review*, and Claude checks the work
  before marking the node done.
- Nudges, never blocks. If a turn changed files without a `pm_log`, the next prompt says
  so. A turn that made many tool calls in the main session gets a suggestion to dispatch.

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
| `/pm doctor` | the Claude Code version, the project root, and which hooks fired |

The band above the prompt shows the focus path. Its **plan** button opens the pane.

Tools Claude calls: `pm_init`, `pm_plan`, `pm_focus` (push, detour, pop, switch),
`pm_decide`, `pm_ask`, `pm_answer`, `pm_note`, `pm_log`, `pm_done` (needs evidence),
`pm_status`. Agent types: `pm-runtime:worker` and `pm-runtime:reviewer`.

Option: `dispatch_nudge_calls` (default 8) sets how many tool calls one main-session turn
makes before the dispatch suggestion. Set it in the config menu, or under `pluginConfigs`
in settings.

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
prompts roll over. If the plan and notes outgrow it, the tools say so and ask Claude to drop
settled nodes or trim the temporary notes.

pm-runtime makes **no network requests and no model calls** of its own, and sends nothing
anywhere. Its state is in the session's transcript on your disk, like the rest of the
conversation.

## Develop

```
npm test                    # the pure core, under node
claude plugin test .        # the hooks against the engine
claude plugin validate .
```

`src/core/` holds the rules (the state model, the focus stack, rendering, the quote check)
and does no I/O. `hooks/register.ts` is a thin adapter from engine events to the core. The
adapter is the part to change when the mod API moves. `DESIGN.md` has the reasoning.

## License

MIT
