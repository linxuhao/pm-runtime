# pm-runtime

pm-runtime keeps a long, human-led agent session on plan: a plan tree, a focus stack with
detours, the human's decisions, dispatch to subagents, and the time on every message.

This repository holds one shared core and a thin adapter per host:

| Folder | What it is |
|---|---|
| [`claude/`](claude/README.md) | The Claude Code plugin. Install, use and develop it: see [claude/README.md](claude/README.md). |
| [`dsh/`](dsh/README.md) | The DSH plugin (`pm-runtime-dsh`): see [dsh/README.md](dsh/README.md). |
| `core/` | The host-independent rules: the state model, the focus stack, rendering, the quote check, the tools and the method text. No I/O. |
| `scripts/sync-core.mjs` | Copies `core/` into each plugin's `src/` (a plugin installed from a marketplace gets only its own folder). |
| `DESIGN.md` | The reasoning. |

An adapter for Codex is planned.

## Install the Claude Code plugin

```
claude plugin install pm-runtime --marketplace linxuhao/pm-runtime
```

or `/plugin install pm-runtime --marketplace linxuhao/pm-runtime` at a session's prompt.

## Develop

```
npm run sync                     # after editing core/: refresh each plugin's copy
npm test                         # copies match core/, then the core's and the DSH adapter's unit tests
npm run test:dsh                 # the DSH plugin on a real DSH process (needs npm install in dsh/)
claude plugin test ./claude
claude plugin validate ./claude
```

Edit `core/`, never a plugin's `src/`: those files are generated, and `npm test` fails while
a copy differs from `core/`.

## License

MIT
