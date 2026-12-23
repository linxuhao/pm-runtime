# pm-runtime for Codex

pm-runtime keeps a long, human-led Codex session on plan: a plan tree, a focus stack with
detours, the human's decisions, dispatch to subagents, and the time on every message. It is the
same core as the Claude Code plugin (`../claude`), with a Codex adapter: a local MCP server for
the `pm_*` tools and six hooks.

Tested on Codex CLI 0.166.0 with Node 24; the plugin was also seen working on Codex 0.174.0.
The Codex TUI may update its background server by itself, so a session can run on a newer
Codex than the one these notes were tested on.

## Install

```
codex plugin marketplace add linxuhao/pm-runtime
codex plugin add pm-runtime@pm-runtime
```

From a checkout instead: `codex plugin marketplace add /path/to/pm-runtime`. To pin a release,
name its tag: `codex plugin marketplace add linxuhao/pm-runtime@pm-runtime-codex--v0.5.2`.
`codex plugin list` shows `pm-runtime@pm-runtime  installed, enabled` and the version.

Codex copies `codex/` into `$CODEX_HOME/plugins/cache/pm-runtime/pm-runtime/<version>/` and runs
it from there; the books are kept outside that folder (see below).

To update: `codex plugin marketplace upgrade pm-runtime`, then `codex plugin add
pm-runtime@pm-runtime` again (from a checkout, `git pull` there, then the `add`). Then trust
the hooks again (below).

### Trust the hooks once

Codex runs a plugin's hooks only after the human trusts them. Start `codex`; it says the hooks
need review. Open `/hooks`, look at the six pm-runtime hooks and trust them (`t` trusts all).
Codex records the trust in `config.toml` (`[hooks.state."pm-runtime@pm-runtime:hooks/hooks.json:…"]`)
against a hash of the plugin's files, so **every update of the plugin asks again** ("6 hooks are
new or changed"): trust them again.

Without trusted hooks the `pm_*` tools still work, but there is no method, no `[time]` or `[pm]`
line, no `<pm-context>` for workers, no refusal after a proposal, and quotes cannot be checked
(the hooks are what record the human's messages). `pm_status` says so when no hook has run.

`codex --dangerously-bypass-hook-trust` runs untrusted hooks; use it only for automation and
tests (the end-to-end test does).

### Options

Set in the environment Codex starts in (the hooks inherit it):

| Variable | Default | What it does |
|---|---|---|
| `PM_RUNTIME_TIMEZONE` | the host's zone | the IANA zone of the `[time]` lines, e.g. `Europe/Paris` |
| `PM_RUNTIME_NUDGE_CALLS` | `8` | edits and commands in one turn that earn the "dispatch it" nudge |

### Your model provider must keep `namespace` on tool calls

Codex 0.166 sends MCP tools and the subagent tools as namespaced tools (`mcp__pm`,
`multi_agent_v1`) and routes a call by the `namespace` field of the `function_call` the model
returns. A provider that drops that field gets "unsupported call: pm_init" for every pm_* tool
and for `spawn_agent`. ollama.com's Responses API (December 2026) drops it: the live test ran
through a small local proxy that puts it back by tool name. Check your provider before relying on
the plugin.

## Use

Tell the model what you are building; once there is a goal it calls `pm_init` and builds the
plan with you. What pm-runtime does in the session:


- **The method.** Once a plan exists, the method (how to work as the PM) comes from the
  SessionStart hook of every new or compacted context, and with `pm_init`'s result. Every session
  gets the time rule.
- **Every prompt** gets a developer message after it: `[time]` and up to six `[pm]` lines. A
  resume or a compaction brings the whole brief back, from the SessionStart hook. A
  letter that the aitelier-driver plugin delivers also gets the lines, with what to do with it, and
  is not kept as the human's words; a message of any other plugin cannot be told from a prompt. A
  `/goal` round, which no prompt starts, gets its `[pm]` lines with its first tool result. A tool
  result gets a newer `[time]` once a minute has passed. Earlier messages are never rewritten.
- **Workers.** A `spawn_agent` whose message has a line `node: n3` is a worker on n3; a line
  `review: n3` makes it a reviewer. The PreToolUse hook appends the worker's (or reviewer's)
  instructions and a `<pm-context>` block (the node, the decisions in force, the open questions)
  to the message, and sets `fork_context: false`: a worker that inherited the PM's thread took
  the method and the `[pm]` lines for its own and acted as the PM. A spawn without such a line is
  the model's own business and gets nothing. When a worker stops, its report moves the node to
  review.
- **Subagents get no `pm_*` tools.** Codex shares one MCP server between a session's threads; a
  call from a subagent thread is refused.
- **Ending.** `pm_end` without the human's words proposes ending. A tool cannot end a Codex turn,
  so the PreToolUse hook refuses every further tool call in that turn (completing a `/goal` with
  `update_goal` excepted, so a goal met with the plan is completed in the same reply). The model
  ends its reply; the human answers; `pm_end` with their words ends the plan and the `[pm]` lines
  stop.

### In place of `/pm`

Codex plugins have no slash commands. The plugin ships a `pm` skill: mention it (`$pm`, from the
`$` skill list, where it shows as `pm-runtime:pm`) with a verb:

- `$pm` or `$pm status`: the books.
- `$pm end [summary]`: end the plan now, in your words.
- `$pm decide <text>`: record a decision.
- `$pm answer <id> <text>`: answer an open question.

Asking in plain words works too ("end the plan", "that's a decision: …").

## Where the books live

In `$CODEX_HOME/plugins/data/pm-runtime-pm-runtime/sessions/`, one journal per session,
`<session id>.jsonl`, never inside the plugin's folder (a file there would change the hash the
hook trust is checked against). Each line is stamped with the time it was written; past 1 MB the
journal is rewritten as one snapshot line and the old file moves to `history/` (the newest three
are kept). `<session id>.hook.json` holds the hooks' per-turn counters; every Codex session gets
one, plan or not. A hook that fails writes `hook-errors.log` next to `sessions/` and lets the turn
go on.

A fork (`/fork`, or "fork from here") starts with its source's books as they stood at the cut:
the fork's rollout names its source thread and the ordinal it was cut at, and the journal keeps
the lines written before that rollout line's time. A fork whose hooks have not run yet finds its
source the same way from the MCP server.

## What differs on this host

- No band, pane or `/pm` command: the `pm` skill instead.
- `pm_end` cannot end the turn; the tool calls after it in the same turn are refused instead.
- No plugin-side `/goal` pause: Codex lets no plugin pause a goal. A goal completed with the
  proposal ends with it; a goal still active goes on until the human types `/goal pause`.
- No agent types: workers and reviewers are told apart by the `node:` / `review:` line of the
  spawn message, and always start in a fresh context. Nothing is installed in `~/.codex/agents`.
- The hooks must be trusted in `/hooks`, again after each update.

### Known limits

- **Esc-Esc (rewind) does not rewind the books.** Codex keeps the session id and starts a new
  rollout segment at the chosen prompt; the books keep everything recorded after it. If you
  rewind past a `pm_*` call, say what to undo (or re-plan).
- **A resume repeats the brief.** The TUI may resume a thread when you switch threads; each
  resume carries the brief again.
- **`/clear` starts without the books.** It starts a new thread with a new id and an empty
  history, so the plan is not there (a new plan starts with `pm_init`). The thread you cleared
  keeps its books: `codex resume` reopens it with them.
- **A `/goal` objective cannot be quoted.** Codex gives it to the model as the thread's goal, not
  as a prompt, and no hook sees it; on Claude Code and DSH a decision can quote it. If a decision
  rests on those words, type them as a message.
- **Multi-agent v2** (`features.multi_agent_v2`) is not supported: only the v1 `spawn_agent`
  is recognized.
- The provider must return `namespace` on tool calls (above).

## Develop

From the repository root:

```
npm run sync          # after editing core/: refresh each plugin's src/
npm run build:codex   # esbuild: codex/dist/mcp.mjs and codex/dist/hook.mjs (committed)
npm test              # includes the Codex adapter's unit tests and a check that dist/ is built
npm run test:codex    # the real codex binary against a scripted model (needs codex on PATH)
```

`npm run test:codex` installs the plugin from this repository into a temporary `CODEX_HOME`
and runs `codex exec` with `--dangerously-bypass-hook-trust`; `PM_E2E_KEEP=1` keeps the
temporary directory. One of its turns reports a large token usage, so Codex compacts mid-turn
and the test checks that the brief comes back after the compaction. `src/` is generated from `../core`; edit `core/`, never `src/`. After
changing the adapter, rebuild `dist/` and commit it.

## License

MIT
