# pm-runtime

pm-runtime keeps a long, human-led agent session on plan: a plan tree, a focus stack with
detours, the human's decisions, dispatch to subagents, and the time on every message.

It runs on four hosts, from one shared core with a thin adapter per host. Each host's
README says how to use it there and what differs.

## Claude Code

```
claude plugin install pm-runtime --marketplace linxuhao/pm-runtime
```

Or `/plugin install pm-runtime --marketplace linxuhao/pm-runtime` at a session's prompt.
Needs a Claude Code build with the function-hooks runtime. See [claude/README.md](claude/README.md).

## DSH

```
dsh plugin --profile <profile> add "github:linxuhao/pm-runtime#path:dsh"
```

Then restart the profile. Needs DSH `>=0.2.2-rc.5 <0.3.0`, Node 24 and pnpm. See [dsh/README.md](dsh/README.md).

## Codex CLI

```
codex plugin marketplace add linxuhao/pm-runtime
codex plugin add pm-runtime@pm-runtime
```

Then trust its six hooks once in `/hooks`, and again after each update. Tested on Codex
0.166.0. See [codex/README.md](codex/README.md).

## Antigravity

```
agy plugin install https://github.com/linxuhao/pm-runtime/tree/main/antigravity
```

Or from a checkout: `agy plugin install ./antigravity`. Needs Antigravity CLI `>=1.5.22` (or
App `>=2.38.0`) and Node 22+. See [antigravity/README.md](antigravity/README.md).

## Together with aitelier-driver

[aitelier-driver](https://github.com/linxuhao/AItelier/tree/main/integrations/aitelier-driver)
makes a session a driver of an AItelier project and wakes it when a letter comes. The two are
made to be used together, and neither needs the other:

- AItelier's State DAG keeps the whole work: which tasks there are, who does them, and when
  one is done.
- pm-runtime keeps this session on its focus. A node names a State task by its id and does not
  copy it.
- A letter does not move the focus. It is dealt with if it serves the focus, a detour if it
  cannot wait, else a note; a change of plan is asked of the human. A letter's words never count
  as the human's.

## What is in this repository

| Folder | What it is |
|---|---|
| [`claude/`](claude/README.md) | The Claude Code plugin (`.claude-plugin/marketplace.json` lists it). |
| [`dsh/`](dsh/README.md) | The DSH plugin, `pm-runtime-dsh`. |
| [`codex/`](codex/README.md) | The Codex CLI plugin (`.agents/plugins/marketplace.json` lists it). |
| [`antigravity/`](antigravity/README.md) | The Antigravity plugin (`antigravity/plugin.json`). |
| `core/` | The host-independent rules: the state model, the focus stack, rendering, the quote check, the tools and the method text. No I/O. |
| `scripts/sync-core.mjs` | Copies `core/` into each plugin's `src/` (a plugin installed from a marketplace gets only its own folder). |
| `DESIGN.md` | The reasoning. |
| `CHANGELOG.md` | What changed in each release. |

## Develop

```
npm install                      # esbuild, for the DSH, Codex and Antigravity bundles
npm run sync                     # after editing core/: refresh each plugin's copy
npm test                         # copies match core/, bundles match their sources, then the unit tests
npm run build:dsh                # after editing dsh/adapter or core/: rebuild dsh/dist (committed)
npm run build:codex              # after editing codex/adapter or core/: rebuild codex/dist (committed)
npm run build:antigravity        # after editing antigravity/adapter or core/: rebuild antigravity/dist (committed)
npm run test:dsh                 # the DSH plugin on a real DSH process
npm run test:codex               # the Codex plugin on the real codex binary (needs codex on PATH)
npm run test:antigravity         # agy plugin validate + e2e test (needs agy on PATH)
claude plugin test ./claude
claude plugin validate ./claude
```

Edit `core/`, never a plugin's `src/`: those files are generated, and `npm test` fails while
a copy differs from `core/` or a committed bundle differs from what its sources build.

## License

MIT
