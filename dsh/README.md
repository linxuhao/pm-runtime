# pm-runtime for DSH

pm-runtime keeps a long, human-led DSH session on plan: a plan tree, a focus stack with
detours, the human's decisions, dispatch to subagents, and the time on every message. It is the
same core as the Claude Code plugin (`../claude`), with a DSH adapter.

Requires DSH `>=0.2.2-rc.5 <0.3.0` and Node 24 or later.

## Install from a checkout

```
cd dsh && npm install && npm run build      # writes dist/index.mjs
```

Then add a row to your profile's `cordis.patch.yml` (`$DSH_HOME/profiles/<profile>/`), naming the
built file:

```yaml
- insert:
    - id: pm-runtime
      name: /path/to/pm-runtime/dsh/dist/index.mjs
      config:
        timezone: Europe/Paris        # your zone; the host's when left out
```

Restart the profile. `/pm doctor` in a session shows whether the hooks fire.

| Option | Default | What it does |
|---|---|---|
| `timezone` | the host's zone | the zone of the `[time]` lines |
| `timestamps` | `true` | `[time]` lines and the time rule; set `false` if the profile mounts `dsh-time-context` |
| `dispatch_nudge_calls` | `8` | edits and commands in one turn that earn the "dispatch it" nudge |
| `stateDir` | `$DSH_HOME/pm-runtime/sessions` | where the books are kept |

## What it does in a session

- The root agent of every session gets the `pm_*` tools from the start. Before `pm_init` they
  refuse, except `pm_init` itself. Subagents never see them, and are refused if they call one.
- Once a plan exists, the system prompt carries the method (how to work as the PM), and every
  message the human types gets a `[pm]` message after it: `[time]` and up to six `[pm]` lines,
  or the whole brief when the conversation does not hold it yet. Earlier messages are never
  rewritten. A `/goal` round gets `[time]` and the `[pm]` lines too, not the brief. A tool
  result gets a newer `[time]` once a minute has passed.
- The objective of a `/goal` the human types (`/goal <objective>`, `/goal edit <objective>`) is
  kept with their messages, so a decision can quote it. `clear`, `pause`, `resume` are not.
- After a compaction, the next step carries the brief again.
- A subagent whose prompt has a line `node: n3` is a worker on n3: its first step gets the
  worker's instructions and a `<pm-context>` block (the node, the decisions in force, the open
  questions). A line `review: n3` makes it a reviewer. A child without such a line is the
  model's own business and gets nothing. A worker that completes moves its node to review.
- `pm_end` without the human's words proposes ending: it ends the turn and, as the turn stops,
  pauses a `/goal` still active, so the model really waits. The human resumes the goal with
  `/goal resume`. A goal the model completes in the proposal's step stays complete.

`/pm` verbs: `status` (default), `decide <text>`, `answer <id> <text>`, `end [summary]`, `doctor`.

## Where the books live

In a sidecar file per session, `<stateDir>/<session id>.jsonl`: an append-only journal, one line
per change, each stamped with the session event it belongs to. A resume reopens it; a last line
cut by a crash is dropped from the file at that point, and `/pm doctor` says so. Past 2 MB the
journal is rewritten as one snapshot line, and the file it replaces moves to
`<stateDir>/history/` (the newest three are kept).

A fork ("fork from a completed turn") starts with its source's books as they stood at the cut.
Each `[pm]` message and `pm_*` result carries a pointer to the session whose books it was
written from, which is how a fork finds its source; a fork's first step writes one of its own,
and the fork points DSH marks in the inherited events tell a fork of a fork where the books it
inherited stop. A fork cut before the oldest kept history starts without books, and `/pm doctor`
says so. Deleting a session's file deletes its books.

DSH keeps no plugin state with a session for a plugin outside its repository (plugin records
are reserved; an unknown event type makes the session unreadable on resume), hence the sidecar.

## Differences from the Claude Code plugin

- No band or pane: `/pm status` prints the books.
- All `pm_*` tools are registered at session start, not after `pm_init`, so the tool list does
  not change mid-session.
- Workers are identified by the `node:` line of their prompt, not by an agent type.

## Develop

From the repository root:

```
npm run sync        # after editing core/: refresh each plugin's src/
npm test            # core and DSH adapter unit tests (the DSH schema check runs when DSH is installed)
npm run test:dsh    # builds dist/, then a real DSH process with a scripted model
```

`npm run test:dsh` finds DSH at `$PM_DSH_ENTRY` (the `lib/bin.js` of a DSH install), and skips
without one. `src/` is generated from `../core`; edit `core/`, never `src/`.

## License

MIT
