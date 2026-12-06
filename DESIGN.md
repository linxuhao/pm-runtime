# pm-runtime — design r1

A Claude Code mod that turns a long, human-led session into a small project-management
runtime. The human leads. The main session keeps the plan, the focus and the human's
decisions. Subagents do the content work. Claude operates the system itself through tools;
the human never has to type a command (they can, and can see everything in a pane).

Status: r3, 2026-12-06. Approved by the owner; v0.1.0 kept the books in `.pm/` files, v0.2.0
keeps them with the session. Edited in place; no
addendum files.

## 1. Problem

In very long Claude Code sessions the agent forgets the overall design and plan and
over-focuses on local detail. Three causes:

1. **Compaction drops the plan.** Context that hooks injected earlier is summarized away.
2. **Attention dilution without compaction.** The plan written at turn 20 sits under
   hundreds of thousands of tokens of local detail by turn 300; recency wins.
3. **No step-back moment.** Nothing makes the agent ask "does this serve the plan?". Drift is
   a chain of reasonable detours (doing X, found bug Y, fixing Y touched Z...) that nobody
   unwinds.

The AItelier driver does not drift much. That is not because it is smarter. It keeps its own
context to plan, decisions and review, dispatches content work to workers, and checks
continuation. This mod carries that method over to a session where a human leads.

## 2. Goals and non-goals

Goals:

- The plan, the current focus and the human's decisions are in front of the model on every
  turn, and survive compaction, `/clear` and resume, at a small token cost.
- Detours are explicit and are unwound: a focus stack, not a single "current task".
- Decisions the human made are recorded when they are made, are attributed, and bind later
  work, including subagents' work.
- The main session stays a PM: content work goes to subagents with fresh context, so the
  main context holds plan, decisions and review results rather than file dumps.
- Claude does all the bookkeeping itself; the human only leads and decides.

Non-goals:

- **No autonomy.** No goal pursuit and no "keep going" pressure; the human sets the pace.
- **No connection to AItelier**, and no state shared between sessions. The books belong to
  one session (§4).
- No dependency graph, frozen plans, predicates, gates or multi-director coordination.
  A plan here changes whenever the human says so.
- No rigid procedures for workers. See §6: the system guarantees facts, not steps.

## 3. Roles

| Role | Who | Holds | Does |
|---|---|---|---|
| Lead | the human | direction, decisions | asks, decides, approves plan changes |
| PM | the main session | plan, focus stack, decisions, review results | talks with the human, keeps the books, dispatches, reviews, does small and interactive work itself |
| Worker | a subagent (fresh context) | one dispatched piece of work | does it its own way, reports what it did, what it found and what should change |
| Reviewer | a subagent, optional | the plan, decisions, diff and report | judges a worker's result against the node's intent, without anchoring on the PM's view |

**The dispatch rule is a default, not a wall.** Work with a clear intent and more than a
few tool calls (implementing, investigating, running and fixing tests) is dispatched.
Exploration done with the human turn by turn, and one-line changes, stay in the main
session. Otherwise the human feels a layer in the way. The mod nudges and does not block
(§7).

## 4. State: the session's books

The plan belongs to the session, not to the repository (owner, 2026-12-06: "we enhance the
session's capacity; limit it to the current session"). Two people's sessions in one repository
usually do different things, so a shared plan would only make them fight over one focus
stack.

The books are kept in the engine's session state with `lasts: "transcript"`. A resume or a
fork brings them back; a compaction carries them; a rewind puts back what stood at that point;
`/clear` and a new session start without them. There are no files, so no locking, no
worktree split and no merge conflicts. One value per key, each kept under the engine's limit
of 100,000 characters (256 values and 400,000 characters per plugin):

| Key | Content |
|---|---|
| `project` | `plan` (`goal`; `nodes[]`: `{ id, title, parent, state, intent, done_when?, detour?, evidence? }`, `state` ∈ todo, doing, review, done, dropped, blocked), `focus` (the stack: `[{ node, why, pushed_at }]`, top = current), `questions`, `notes` (Markdown in *Permanent* and *Temporary* sections) |
| `decisions` | append-only: `{ id, at, text, by: "human", quote?, node?, supersedes? }` |
| `log` | the last 200 bookkeeping events, each up to 400 characters: turn summaries, dispatches, reports, reviews |
| `prompts` | the human's own prompts, newest first within the budget, for the quote check |
| `runtime` | turn counters and the dispatched agents |

Rules:

- **Written only through the tools.** The model sees the books only as the pin, the brief and
  tool answers. There is no file to hand-edit.
- **A decision carries a verbatim `quote` from a human prompt.** `pm_decide` checks the
  quote against the prompts kept from `prompt.submit` (only human origins: composer, bridge,
  sdk) and refuses one that does not match. "The human decided X" can then never be the
  model's invention. The human can record a decision without a quote through `/pm decide`.
- If the plan and notes outgrow a value, the tools refuse the write and ask Claude to drop
  settled nodes or trim the temporary notes. The log and the prompts roll over.
- A session without a plan stays inactive: no injection, no method section, and only
  `pm_init` is registered. Claude proposes it when the conversation turns into a piece of
  work. `pm_init` registers the other tools and answers with the method text, because the
  system prompt of a running thread does not change until the next compaction. A resume that
  brings the books back registers them again.
- Subagents are not offered the `pm_*` tools (`tool.offer`). Workers report in prose, and the
  PM keeps the books.

## 5. The tools Claude calls

Registered with `$.tool.register`, `isDeferred: false`, so they are always in the tool list.
Kept few and coarse; each tool description is a short paragraph.

| Tool | Does |
|---|---|
| `pm_init(goal)` | starts the session's plan with the goal; the first plan is built with the human through `pm_plan` |
| `pm_plan(ops[])` | add, retitle, move, re-intent, drop or block nodes; an atomic batch |
| `pm_focus(op)` | `push` a plan node or a **detour** (with `why`); `pop` back; `switch`. A pop names what the session returns to |
| `pm_decide(text, quote, node?, supersedes?)` | records a human decision (§4) |
| `pm_ask(text, node?)` / `pm_answer(id, answer, quote)` | open questions to the human and their answers; an answer may become a decision |
| `pm_note(section, text)` | appends to Permanent or Temporary; Temporary is trimmed with the human's consent, not by age |
| `pm_log(text, node?)` | one line: what this turn did and for which node |
| `pm_done(node, evidence)` | `review` → `done`; evidence is required (a command and its result, a commit, a reviewer's verdict) |
| `pm_status()` | the full brief, the same text §6 injects after compaction |

There is no `pm_dispatch` tool. Dispatch goes through the ordinary Agent tool (§6), so
background runs, `SendMessage`, worktree isolation and the agents view all keep working.

## 6. Context delivery

Three channels, each with a size budget measured in the tests.

**a. Method: the system prompt.** `prompt.compose` appends one `session`-scope section of
about 40 lines on how to work as a PM: when to push a detour, when to record a decision,
when to dispatch, what a report must contain. Static text, so the prompt cache holds.

**b. Per turn: focus pin.** At `prompt.submit` the mod adds one `context` block of at most 6
lines:

```
[pm] goal: <one line>
[pm] focus: 3 Search API › 3.2 ranking › [detour] fix flaky fixture (why: blocks 3.2 tests)
[pm] done when: <intent / done_when of the top node>
[pm] open questions: 2 · decisions in force: 14 · last pm_log 7 turns ago
[pm] if this request falls outside the focus, say so and ask: new node, detour, or replan?
```

The last line carries the collaborative part. Claude does not decide alone that something
is off-plan. It names the drift and lets the human choose.

**c. After start, a resume and compaction: the full brief.** The first human prompt of a
process, and the first after a resume, carries the brief in place of the pin: the goal, a
compressed tree, the focus stack, the decisions in force (the last 30, with the count and
`pm_status` for the rest), the open questions and the Temporary notes. At `session.compact`
the mod appends the same brief as the last message of the compacted conversation, so the
model reads it on the very next request, even when the compaction came mid-turn. `/clear`
starts a session without a plan, so it has no brief. The engine tests cover both paths.

**d. Subagents: binding context, not a procedure.** The PM writes the worker's prompt in its
own words: intent, suggested approach, what to watch for. Writing a good brief for the
situation is exactly where the model's judgement matters, so the mod does not template it.
A `tool.call` hook on the Agent tool, for the `pm-runtime:worker` and
`pm-runtime:reviewer` types, **appends** a fenced block of facts the PM might forget:

```
<pm-context>
node 3.2 "ranking": intent ... ; done when ...
path: goal › 3 Search API › 3.2
decisions in force that touch this node or are global: D4 ..., D9 ..., D12 ...
open questions on this node: Q3 ...
</pm-context>
```

It appends and never rewrites the PM's text. The node is the current focus unless the
prompt names `node: <id>`.

The worker definition (`agents/worker.md`) states constraints, not steps:

- Decisions in `<pm-context>` bind you. If one looks wrong, say so in your report; do not
  route around it.
- The approach is yours. Adapt to what you find. The intent and the done-when describe
  what success means, not how to get there.
- If you find the node itself is wrong (the wrong problem, a missing prerequisite, a
  cheaper path that changes the plan), stop and report that, rather than finishing the
  wrong thing.
- Report in prose: what you did; the evidence (commands and results, commits); surprises;
  proposed plan changes and questions for the human. No fixed form.

An `agent.report` hook logs each report to `log.jsonl` and moves the node to `review`. It
passes the report on unchanged. Proposals in the report go to the PM, who takes them to the
human. They are never applied automatically.

## 7. Bookkeeping and drift checks

- **End-of-turn check (nudge, not block).** At `turn.complete`: if the main session called
  Edit, Write or NotebookEdit during the turn and no `pm_log` or `pm_done` ran, the next
  prompt's pin carries "your last turn changed files without a pm_log" in place of its drift
  line. This
  is more robust than a blocking Stop hook. Plugin Stop hooks have broken across Claude
  Code releases (cc-sessions is pinned to 2.0.8), and the human sets the pace anyway.
- **Dispatch nudge.** If the main session made more than N edit or Bash calls on one node
  in a turn (N = 8 by default), the next turn's pin adds: "this looks like node work:
  dispatch it?". It never blocks.
- **Drift review, on demand.** `/pm review`, or the PM calling the reviewer type: a fresh
  context gets the plan, the decisions and `git diff` since the focus was pushed, and
  answers whether the work drifted from the focus or contradicts a decision. A periodic
  `$.model.fork` check costs tokens on every run, so it is deferred to phase 3 and off by
  default.

## 8. What the human sees

- **Pane** (`$.ui.open`): the plan tree with states, the focus stack, decisions, open
  questions and the last log lines. Live; it redraws from a `$.state` view of the books.
  Buttons: answer a question, record a decision, pop the focus.
- **Band above the prompt:** one line with the focus path.
- **`/pm` command:** `status`, `decide <text>`, `answer <id> <text>`, `review`, `doctor`.
  Every edit made by the human through the pane or a command is recorded `by: "human"`
  with no quote needed.
- **`/pm doctor`:** checks that each hook fired in this session (the mod's own invocation
  counters) and reports the Claude Code version. This guards against the failure where the
  existing postcompact hook silently did nothing for 9 days, and the failure where plugin
  hooks broke across releases.

## 9. Code layout

```
pm-runtime/
  .claude-plugin/plugin.json, marketplace.json
  hooks/hooks.json                 { "modules": ["./register.ts"] }
  hooks/register.ts                thin adapter: events → core calls, $.fs I/O
  src/core/*.ts                    pure: state model, validation, focus stack, brief and pin
                                   rendering, quote check. No `$`, unit-tested
  src/ui/*.tsx                     pane and band
  agents/worker.md, reviewer.md
  types/index.d.ts                 the $.state contract
  test/*.test.ts                   `claude plugin test`
  DESIGN.md, README.md
```

The core is kept apart from the adapter because the mod API is early access and moves
between releases. A port to classic settings hooks would rewrite only the adapter.

## 10. Phases

| Phase | Delivers | Verified by |
|---|---|---|
| 0. Spike | the risky API assumptions: `tool.call` rewrite of an Agent prompt, `prompt.submit` context, `session.compact` and the append after it, `agent.report`, `$.fs` atomic write | one throwaway mod, each assumption a passing `claude plugin test` plus one live session check |
| 1. Core + tools | the state model, the tools, the quote check | unit tests on the core; tool tests |
| 2. Context | method section, per-turn pin, brief after compaction, `/pm doctor` | tests measuring pin ≤ 6 lines and brief size; a live session forced through `/compact` keeps the focus and decisions |
| 3. Dispatch | worker and reviewer types, `<pm-context>` injection, `agent.report` logging, nudges | a test that the PM's prompt is kept and the block appended; a live dispatch |
| 4. UI | pane, band, `/pm` commands | UI tests on terminal and desktop surfaces |
| 5. Dogfood | use it on a real long session (this repo first) | the owner's verdict; then a marketplace repo |

## 11. Owner decisions

Approved by the owner 2026-12-06, with every proposed default:

1. The end-of-turn check is a nudge, never a block (§7).
2. Claude records a decision itself when the human states one, with the quote check (§4),
   and says in one line that it recorded it. The human does not confirm each one.
3. ~~`.pm/` committed to git~~. Superseded the same day (v0.2.0): the books belong to the
   session, not the repository (§4).
4. The dispatch nudge fires at N = 8 tool calls on one node in one turn. It is a `userConfig`
   option.

## 12. Distribution

There is no central store to upload to. A marketplace is any git repository that holds
`.claude-plugin/marketplace.json`. This repository is its own marketplace, with one entry
whose `source` is `./`. Others install it with:

- `/plugin install pm-runtime --marketplace <owner>/pm-runtime` at a terminal session's
  prompt, or `claude plugin install pm-runtime --marketplace <owner>/pm-runtime` from a shell
- in the desktop app: + next to the prompt box → Plugins → Add marketplace → Add plugin

Releases are git tags made by `claude plugin tag`, and users take them with
`claude plugin update`. The hooks module needs a Claude Code build with the mod runtime.
The README states the minimum version, and `/pm doctor` reports the running one.
