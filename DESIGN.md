# pm-runtime — design r5

A Claude Code mod that turns a long, human-led session into a small project-management
runtime. The human leads. The main session keeps the plan, the focus and the human's
decisions. Subagents do the content work. Claude operates the system itself through tools;
the human never has to type a command (they can, and can see everything in a pane).

Status: r5, 2026-12-06. Approved by the owner; v0.1.0 kept the books in `.pm/` files, v0.2.0
keeps them with the session. r4 (v0.3.0) ports the lessons of AItelier's driver and steward
history (§13). r5 (v0.4.0) adds the time on every message, `pm_end`, and the prompt-cache
rules (§14). v0.5.0 runs it on three hosts, Claude Code, DSH and Codex, from one core (§15).
Edited in place; no addendum files.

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
| `prompts` | the human's own prompts, newest kept within the budget, for the quote check; a paste over 12,000 characters keeps its first 8,000 and last 4,000 |
| `runtime` | turn counters, the agents dispatched and not yet reported (agent id → node), compactions seen and briefs appended |
| `archive` | settled nodes moved out of the plan, oldest dropped first when full |

Rules:

- **Written only through the tools.** The model sees the books only as the pin, the brief and
  tool answers. There is no file to hand-edit.
- **A decision carries a verbatim `quote` from a human prompt.** `pm_decide` checks the
  quote against the prompts kept from `prompt.submit` (only human origins: composer, bridge,
  sdk) and refuses one that does not match. "The human decided X" can then never be the
  model's invention. The human can record a decision without a quote through `/pm decide`.
  A quote under 6 letters (after folding case, width, spaces and punctuation) counts only
  as a whole prompt among the last 10: "ok" must not match "token", nor "可以" the question
  "这样可以吗？". Prompts typed before `pm_init` are kept in memory (the last 10) and join
  the books at `pm_init`, so the prompt that set the goal can be quoted. The objective of a
  `/goal` the human types is their words too, though no prompt hook sees it as a prompt: Claude
  Code's reaches `prompt.submit` as the command's arguments, DSH's as its `command/run` event,
  and each is kept the same way, the command left as typed. A control word (`/goal clear`,
  `pause`, `resume`) or a bare `/goal` is not. Codex's objective reaches no hook.
- **The goal is the human's.** A `pm_plan` `goal` op needs a `quote` too, and the log keeps
  the old goal (AItelier `fd14d026c6`: a mandate must not change without a trace).
- **The limit counts live books, not history** (AItelier `7a0fa0a0f9`: a node cap that
  counted 962 verified rows refused even the revise an owner asked for). Past 60,000
  characters, every write moves the settled subtrees the focus stack does not touch to
  `archive`, so dropping or finishing work frees room. `pm_note remove` deletes a note line.
  Only if live books still exceed the value does a write fail, and the refusal names those
  two ways out. The log and the prompts roll over.
- A session without a plan stays inactive: no injection, no method section, and only
  `pm_init` is registered. Claude proposes it when the conversation turns into a piece of
  work. `pm_init` registers the other tools and answers with the method text, because the
  system prompt of a running thread does not change until the next compaction. A resume that
  brings the books back registers them again.
- Subagents are not offered the `pm_*` tools (`tool.offer`), and `tool.run` refuses a call
  that comes from one anyway. Workers report in prose, and the PM keeps the books.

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
| `pm_note(section, text, op?)` | adds a line to Permanent or Temporary, or (`op: remove`) removes the one line containing `text` |
| `pm_log(text, node?)` | one line: what this turn did and for which node |
| `pm_done(node, evidence)` | `review` → `done`; evidence is required (a command and its result, a commit, a reviewer's verdict) |
| `pm_status(all?, log?)` | the full brief plus recent log lines; `all` adds the history: replaced decisions, settled questions, archived nodes, every temporary note |
| `pm_end(summary, quote?)` | without `quote`, a proposal to end: one open question, and the turn ends (§14); with the human's words, the plan ends |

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
[pm] focus: Search API › ranking › [detour] fix flaky fixture (why: blocks n2 tests)
[pm] n5 done when: <done_when, else intent, of the top node>
[pm] review waiting: n3, n4 · workers out: 1 · open questions: 2 · decisions in force: 14 · last pm_log 7 turns ago
[pm] outside the focus? say so, and ask the human: new node, detour, or replan?
```

A message that is not the human's but wakes the session (another plugin's, such as a letter that
aitelier-driver delivers; on Claude Code also another session's) carries the same lines, and its
last one says what to do with it: deal with it when it serves the focus, a detour when it cannot
wait, else a note; then back, and the human for a change of plan. Without them the turn most
likely to drift was the one that saw no focus. Such a message is never kept as the human's words,
so a letter cannot be quoted as a decision. Claude Code and DSH name the sender; Codex and
Antigravity do not, so there a letter is known by the driver plugin's first words, and another
plugin's message is not told apart. Books of the work itself stay where they are: a node names
the task's id in its tracker (AItelier's State DAG), and the tracker says when the task is done;
pm_done only closes the node.

When there are nudges, the last line carries all of them, joined, in place of the drift
line; none is dropped (AItelier `416970d154`: nothing cut silently). The drift line carries
the collaborative part. Claude does not decide alone that something
is off-plan. It names the drift and lets the human choose.

**c. After start, a resume and compaction: the full brief.** The first human prompt of a
process, and the first after a resume, carries the brief in place of the pin. What binds
comes first and the longest part last (AItelier: placement mattered more than size; an
index behind a 24k-character table was missed for a day): the goal, the current focus with
its intent and done-when, the focus stack, the nodes waiting for review, the workers out,
**every decision in force** (each clipped to 300 characters), the open questions, **the
Permanent notes, whole**, the newest 40 Temporary note lines (with a count of the rest), and
then the tree with settled subtrees folded. Durable content is never capped; only
in-flight content is (AItelier 2026-09-17: 66 durable notes were written and never shown
again, so facts were re-derived five times in one session). A test holds a busy session's
brief (60 nodes, 60 decisions, 100 notes) under 16,000 characters.

At `session.compact` the mod appends the brief, the last 5 log lines and the human's last
prompt as the last message of the compacted conversation, so the model reads it on the very
next request, even when the compaction came mid-turn. If that fails for any reason, the next
human prompt carries the brief instead, and `runtime` counts compactions against briefs
appended, which `/pm doctor` shows (AItelier: a postcompact hook's output was silently
dropped for 9 days). A worker's own compaction gets its `<pm-context>` again. `/clear`
starts a session without a plan, so it has no brief. The engine tests cover these paths.

**d. Subagents: binding context, not a procedure.** The PM writes the worker's prompt in its
own words: intent, suggested approach, what to watch for. Writing a good brief for the
situation is exactly where the model's judgement matters, so the mod does not template it.
An `agent.spawn` hook, for the `pm-runtime:worker` and `pm-runtime:reviewer` types,
**appends** a fenced block of facts the PM might forget. `agent.spawn` resolves the agent
type and answers the new agent's id, so each report maps to its own dispatch:

```
<pm-context>
node 3.2 "ranking": intent ... ; done when ...
path: goal › 3 Search API › 3.2
decisions in force that touch this node or are global: D4 ..., D9 ..., D12 ...
open questions on this node: Q3 ...
design notes the PM keeps (the Permanent notes, up to 4,000 characters)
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

An `agent.report` hook logs each report and, for a completed worker, moves its node to
`review`. The node comes only from that agent's own dispatch: a report the runtime cannot map
is logged as "node unknown" and moves nothing (AItelier `d74a309ffa`: a fallback that guessed
the owner silenced real failures). A failed or stopped run becomes a nudge on the next pin.
The report passes on unchanged. Proposals in it go to the PM, who takes them to the human.
They are never applied automatically.

## 7. Bookkeeping and drift checks

- **End-of-turn check (nudge, not block).** At `turn.complete`: if the main session called
  Edit, Write or NotebookEdit during the turn and no `pm_log` or `pm_done` ran, the next
  prompt's pin carries "your last turn changed files without a pm_log" in place of its drift
  line. This
  is more robust than a blocking Stop hook. Plugin Stop hooks have broken across Claude
  Code releases (cc-sessions is pinned to 2.0.8), and the human sets the pace anyway.
- **Dispatch nudge.** If the main session made N or more edit and Bash calls in a turn
  without dispatching (N = 8 by default), the next turn's pin says that work of that size
  goes to a worker. Reading and searching do not count: that is exploration with the human.
  It never blocks.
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
pm-runtime/                        the repository: a marketplace and a monorepo
  .claude-plugin/marketplace.json  one entry, pm-runtime, whose source is ./claude
  core/*.ts                        host-independent, the source of truth: the state model,
                                   validation, focus stack, brief and pin rendering, quote
                                   check (model, render, quote, time); the store and its
                                   Backend interface (store); the tools (tools); the method
                                   text (method); what the pane and band show (view).
                                   No `$`, no I/O, unit-tested
  scripts/sync-core.mjs            copies core/ into each plugin's src/; --check fails on drift
  test/unit/*.spec.ts              the core's unit tests (`npm test`)
  claude/                          the Claude Code plugin, self-contained
    .claude-plugin/plugin.json, icon.png
    hooks/hooks.json               { "modules": ["./register.tsx"] }
    hooks/register.tsx             thin adapter: events → core calls, $.state I/O
    src/*.ts                       generated copy of core/, never edited by hand
    agents/worker.md, reviewer.md
    types/index.d.ts               the $.state contract
    test/*.test.ts                 `claude plugin test ./claude`
    README.md, LICENSE, package.json, tsconfig.json
  dsh/                             the DSH plugin (npm name pm-runtime-dsh), self-contained
    adapter/*.ts                   thin adapter: DSH (cordis) events → core calls, sidecar journal
    src/*.ts                       generated copy of core/
    dist/index.mjs                 esbuild bundle of adapter/ + src/, committed
    cordis.patch.yml               the bundle layer that mounts it in a profile
  .agents/plugins/marketplace.json the Codex marketplace: one entry, pm-runtime, source ./codex
  codex/                           the Codex plugin, self-contained
    .codex-plugin/plugin.json, .mcp.json, hooks/hooks.json, skills/pm/SKILL.md
    adapter/*.ts                   thin adapter: an MCP server for the pm_* tools, six hooks
    src/*.ts                       generated copy of core/
    dist/mcp.mjs, dist/hook.mjs    esbuild bundles, committed
  DESIGN.md, README.md, CHANGELOG.md, LICENSE, package.json
```

The core is kept apart from the adapter because the mod API is early access and moves
between releases, and because the DSH and Codex adapters (§15) run on the same core. A plugin
installed from a marketplace gets only its own folder, so it cannot import `../core`: each
plugin carries a copy that `scripts/sync-core.mjs` writes and `npm test` checks. A port to
another host rewrites only the adapter.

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
   option. (v0.3.0 counts edits and Bash calls only.)

## 12. Distribution

There is no central store to upload to. A marketplace is any git repository that holds
`.claude-plugin/marketplace.json`. This repository is its own marketplace, with one entry
whose `source` is `./claude`. Others install it with:

- `/plugin install pm-runtime --marketplace <owner>/pm-runtime` at a terminal session's
  prompt, or `claude plugin install pm-runtime --marketplace <owner>/pm-runtime` from a shell
- in the desktop app: + next to the prompt box → Plugins → Add marketplace → Add plugin

Releases are git tags made by `claude plugin tag`, and users take them with
`claude plugin update`. The DSH and Codex plugins install from the same repository (§15). The hooks module needs a Claude Code build with the mod runtime.
The README states the minimum version, and `/pm doctor` reports the running one.

## 13. Lessons ported from AItelier (v0.3.0)

Two dry runs read AItelier's driver, DSH director and steward commit history against v0.2.0
and named where the same failures would recur. What changed, with the AItelier evidence:

| Failure class | AItelier evidence | v0.3.0 |
|---|---|---|
| Durable facts written, never shown again | postcompact hook header, 2026-09-17 | Permanent notes whole in the brief and `<pm-context>` (§6c, §6d) |
| Injection fails silently | the same hook, 9 days dropped | brief falls back to the next prompt; compactions vs briefs in `/pm doctor` (§6c) |
| A size cap that counts history | `7a0fa0a0f9` | archive of settled subtrees; `pm_note remove` (§4) |
| Weak attribution of approvals | `9c1046f863`, `9e1b858327` | short quotes only as whole recent prompts; head+tail of long pastes; pre-init prompts (§4) |
| Mandate changed without a trace | `fd14d026c6`, `9582644e0f` | goal change needs a quote, old goal logged (§4) |
| A fallback guessing the owner | `d74a309ffa` | reports map only through their own dispatch, at `agent.spawn` (§6d) |
| Old binding rules out of view | `a783c1b32d` | every decision in force in the brief (§6c) |
| Something cut silently | `416970d154` | all nudges shown (§6b) |
| Prompt names tools that are not there | `ec34e89449` | a test that every `pm_*` in the method is registered; tools re-registered at each start |

Live dogfooding in the author's session then found one more: the tools answered
`{ result: object, content }`, which the engine refuses for a plugin tool (its output schema
is a string or blocks), so every `pm_*` call errored for the model while its write had
already happened. The test kit does not validate that shape; a test now checks that every
tool answers plain text.

Also seen live: kept values join the transcript once per turn, as the hooks left them
(engine semantics). A crash in the middle of a long turn loses that turn's book changes; a
resume brings back the books as of the last finished turn.

Not ported: wake echo, continuation checks, dormancy and round caps (pm-runtime has no
autonomous loop), and compare-and-set on the books (one session's hooks; revisit if lost
updates appear).

## 14. Time, ending, and the prompt cache (v0.4.0)

**The time.** The engine does not know the human's timezone (the session may run on a
server in UTC while the human is elsewhere), so it is the `timezone` option, an IANA name;
left empty, the host's zone. Every message the model gets as a user turn (the human's, a
notification's) carries `[time] 2026-12-06 17:30 Asia/Shanghai (UTC+08:00)` as `prompt.submit`
context, plan or no plan. In a long turn, a main-session tool result carries a newer one
(`tool.call` context) once a minute has passed since the model last saw one. Only the common
tools' results do (Bash, Read, the edit tools, Grep, Glob, Agent, the pm tools): an own answer
after `next(e)` drops a Skill's text, and any hook on the web tools stops their move to the
background, so a reply written
an hour into a turn still has the real time. A static system section (`pm-runtime:time`) tells
the model to begin each reply with the latest `[time]` and never to estimate one. Lesson from
this session: the model guessed times in its own progress notes and was wrong by up to nine
minutes. The hooks read `$.clock.now()`, so the engine's clock, which a test can set, is the
one that counts. `timestamps: false` turns all of it off.

**Ending.** `pm_end(summary)` without a quote is a proposal. It records one open question,
`End this plan? <summary> Still open: …`, and the tool answers `isEnd: true`: the turn ends
once the reply's calls have their results, and no Stop hook, including a `/goal` evaluator,
can send the model back. So the model writes its proposal to the human in the same reply and
then waits, instead of looping on a goal it believes is met. The human's agreement is
quote-checked like a decision (`pm_end` with `quote`): against a standing proposal, only in
words typed after it was asked, so an old "looks good" cannot end the books. With no proposal
standing, a human who asks to end the plan is taken at their word, but only in their latest
prompt (D8): the model need not propose and wait for a second "yes". An
answer given through `/pm answer` on the proposal is kept as a prompt, so it can be quoted. Or
the human types `/pm end`. When the last `/goal` also meets the plan's goal, the model proposes
ending and completes the goal in the same step (D7): a host that forbids tools after a goal's
completion would otherwise leave no step for the proposal. An ended
plan counts as none: `exists()` is false, `load()` refuses, the pin, the method section, the
compaction brief and dispatch context stop, and `pm_init` starts clean books (archive too).
The tools stay registered, so the tool list does not change.

**The brief after a reload.** A reload of the mod restarts its module state, and v0.3 sent the
full brief again on the next prompt, though the conversation still held it (seen while
developing: the human asked why the long block came back). A `briefed` flag in plain
`$.state`, which outlives a reload but not a process, now decides: a reload sends no brief; a
new process (a resume), a session end (resume or `/clear` inside a process) and a failed
compaction brief do.

**The prompt cache.** A miss re-sends the whole conversation, so pm-runtime must never change
what was already sent. The rules:

- Everything per-turn (the time, the pin, the brief, nudges) is new context on the new message
  or tool result, never a rewrite of earlier messages.
- System sections are static text. They change only when a plan starts or ends (the method),
  which is twice a plan, not every turn.
- Tools are registered once (all of them at `pm_init` or when a session with books starts) and
  never unregistered.

Measured on this session's transcript (2026-12-06), counting a prefix loss when a request
read fewer cached tokens than the previous request had cached: 262 main-thread requests
across mod reloads, `pm_init`, dispatches and the dogfood, and **no loss outside the 3
compactions**. `/pm doctor` prints the engine's own reading (`$.session.usage().promptCache`):
warm or cold, the TTL, and the causes of the latest miss (`system_prompt_changed`,
`tools_changed`, `messages_rewritten`, …), so a regression shows up without a transcript
analysis.

## 15. Multiple hosts (v0.5.0+)

One core, thin adapters, one repository. The core (`core/`) holds every rule and does
no I/O; each adapter maps its host's events to core calls and keeps the books where its host
allows. Each plugin folder carries a generated copy of the core, because each host installs
only the plugin's own folder.

| | Claude Code | DSH | Codex | Antigravity |
|---|---|---|---|---|
| Shape | a mod: hooks module (`register.tsx`) | a cordis plugin, bundled to `dist/index.mjs` | an MCP server (`pm_*` tools) and six command hooks, bundled to `dist/` | an MCP server (11 eager `pm_*` tools), five command hooks, bundled subagents and `/pm` skill, bundled to `dist/` |
| The books | the session's own state (`$.state`) | a journal per session, `$DSH_HOME/pm-runtime/sessions/` | a journal per session, `$CODEX_HOME/plugins/data/…/sessions/` | a journal per session, `$PLUGIN_DATA/sessions/` |
| Workers | agent types `pm-runtime:worker` / `reviewer` | a `node:` / `review:` line in the spawn prompt | the same line in the `spawn_agent` message | bundled `pm-worker` / `pm-reviewer` subagents (or `node:` / `review:` on any `invoke_subagent` prompt) |
| The method | a system-prompt section | a system-prompt section | the SessionStart hook's context | `SessionStart` + `PreInvocation` `injectSteps` |
| `pm_end` proposal | ends the turn | ends the turn; pauses an active `/goal` as the turn stops | refuses the turn's further tool calls (a tool cannot end a Codex turn) | refuses the turn's further tool calls via `PreToolUse` |
| `/pm` | a command, band and pane | a command | a skill (`$pm`) | a skill (`/pm`) |
| Install | Claude marketplace (`.claude-plugin/`) | `dsh plugin add` (pnpm) from GitHub or a checkout | Codex marketplace (`.agents/plugins/`) | `agy plugin install ./antigravity` or from GitHub |

The rules that differ by host are stated in each host's method text and README; the decisions
(§11) bind all four. Release numbers move together: 0.5.0 is the first
release of the DSH and Codex plugins and the Claude plugin's next.
