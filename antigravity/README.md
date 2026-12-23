# pm-runtime for Antigravity

pm-runtime keeps a long, human-led Antigravity session on plan: a plan tree, a focus stack
with detours, the human's decisions, dispatch to subagents, and the time on every message.
It runs on the same core as the Claude Code, DSH and Codex plugins, with an Antigravity
adapter: a local stdio MCP server for the `pm_*` tools (all 11 eager-loaded), five lifecycle
hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`), bundled
`pm-worker` and `pm-reviewer` subagent templates, and a `/pm` skill.

Tested on Antigravity CLI `1.6.1` (compatible with Antigravity App `v2.38.0+` and CLI
`v1.5.22+`, which send `rootConversationId` and `PostToolUse` tool results) with Node 22+.

## Install

From a local checkout:

```bash
agy plugin validate --strict ./antigravity
agy plugin install ./antigravity
```

Or install directly from GitHub:

```bash
agy plugin install https://github.com/linxuhao/pm-runtime/tree/main/antigravity
```

Verify with `agy plugin list`.

### Prerequisites & options

- `node` (Node 22+) must be on `PATH`.
- Optional environment variables inherited by the hooks:

| Variable | Default | What it does |
|---|---|---|
| `PM_RUNTIME_TIMEZONE` | the host's zone | IANA timezone for `[time]` lines, e.g. `Europe/Paris` |
| `PM_RUNTIME_NUDGE_CALLS` | `8` | edits and commands in one turn that earn the dispatch nudge |
| `PM_RUNTIME_DATA_DIR` | `$PLUGIN_DATA` | override where session books are stored |

## Use

Tell Antigravity what you are building; once there is a goal it calls `pm_init` and builds the
plan with you. What pm-runtime does in the session:

- **The method.** `SessionStart` sends the time rule (and the method + full brief if the
  session already has books); `pm_init` returns the method inline.
- **Every human prompt** (`PreInvocation` reading `transcriptPath` to distinguish real
  `USER_INPUT` turns from subagent wakeups and `/goal` rounds) gets `[time]` and up to six
  `[pm]` lines. In a long turn, a follow-up model call gets a fresh `[time]` once a minute has
  passed. A letter that the aitelier-driver plugin wakes the session with gets the same lines and one
  on how to deal with it; its words do not count as the human's. When a compaction/checkpoint step appears in the transcript, the next `PreInvocation`
  re-injects the full brief, rules, and last log lines.
- **Workers and reviewers.** Dispatch with `invoke_subagent` using `TypeName: "pm-worker"` or
  `TypeName: "pm-reviewer"` (or put a `node: n3` / `review: n3` line in any subagent's
  `Prompt`). `PreToolUse` appends `<pm-context>` (node intent, done-when, binding decisions,
  open questions, permanent notes, and time in the PM's zone) via `overwrite`. When the
  subagent finishes (`send_message` to the parent and/or `Stop`), its report is logged and a
  completed worker's node moves to `review`.
- **Subagents get no `pm_*` tools.** Both `PreToolUse` (when `conversationId !== rootConversationId`)
  and the MCP server (`_meta["antigravity.google/conversation_id"] !== _meta["antigravity.google/root_conversation_id"]`)
  refuse calls from subagents.
- **Ending.** `pm_end` without a quote proposes ending; `PreToolUse` refuses every further
  tool call in that turn so the model finishes its reply and waits for the human.
- **`/pm` skill.** Invoke `/pm`, `/pm status`, `/pm decide <text>`, `/pm answer <id> <text>`,
  or `/pm end [summary]` directly in chat.

## Where the books live

In `$PLUGIN_DATA/sessions/` (for installed plugins) or `~/.gemini/config/plugin-data/pm-runtime/sessions/`
(for workspace-loaded plugins), one append-only `<rootConversationId>.jsonl` journal and
`<rootConversationId>.hook.json` hook state per conversation, protected by a per-session lock.

## What differs on this host

- No custom always-on UI band or pane: use `/pm` or `pm_status`.
- `pm_end` cannot terminate a turn directly from the MCP tool; `PreToolUse` refuses further
  tool calls in that turn instead.
- Antigravity does not emit a dedicated `PostCompact` hook event; compaction recovery detects
  checkpoint/compaction steps (or trajectory step resets) from `transcriptPath` on the next
  `PreInvocation`.
- Rewinding a conversation does not rewind the external journal file; tell the agent what to
  undo or replan if you rewind past a `pm_*` call.

## Develop

From the repository root:

```bash
npm run sync                 # after editing core/: refresh each plugin's src/
npm run build:antigravity    # esbuild: antigravity/dist/mcp.mjs and antigravity/dist/hook.mjs (committed)
npm test                     # unit tests + sync check + bundle check
npm run test:antigravity     # validate --strict + real agy CLI e2e test
```

## License

MIT
