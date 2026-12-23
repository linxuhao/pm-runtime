# Changelog

## 0.5.2 (2026-12-23)

- **DSH 0.3.** The DSH plugin accepts DSH 0.3 (tested on 0.3.0-rc.4), which refused it for its
  declared range only. DSH 0.2.2 goes on working. The other plugins are unchanged.

## 0.5.1 (2026-12-23)

- **Letters keep the focus.** A message that wakes the session and is not yours (a letter that the
  aitelier-driver plugin delivers, another plugin's message, on Claude Code another session's) now
  carries the goal, the focus and what to do with it: deal with it if it serves the focus, a
  detour if it cannot wait, else a note, and then back to the work.
- **A letter is not your word (Codex).** Codex hands a delivered letter over as a prompt, and its
  text was kept as yours, so a decision could quote it. It no longer is.
- **Work with a tracker of its own.** The method says that AItelier's State DAG, or an issue
  tracker, decides which tasks there are and when one is done; a node only names the task's id.
- **Antigravity.** The plugin for the Antigravity CLI is part of this release.

## 0.5.0 (2026-12-07)

pm-runtime now runs on three hosts from one repository.

- **DSH and Codex.** New plugins for DSH (`pm-runtime-dsh`, installed with `dsh plugin add`)
  and the Codex CLI (from this repository's Codex marketplace), beside the Claude Code plugin.
  They share one core, so the plan, the focus stack, the decisions, the quote check, the
  `[time]` lines and the method are the same on each; each host's README says what differs.
  On Codex, trust the plugin's hooks once in `/hooks`.
- **`/goal` inside a plan.** A goal is a stretch of autonomous work in the plan, and a plan can
  have several. A goal that is met is marked complete and the plan goes on; only when the
  plan's own goal is met does the model propose ending the plan (on Claude Code and DSH the
  proposal also pauses a goal still running).
- **One worker, one node.** The method tells the PM to give each worker a single node.
- **Short quotes.** A short reply ("ok", "同意") counts as a decision's quote when it is a whole
  line of one of your recent messages, not only the whole message.
- **Ending a plan.** When you ask to end the plan and no proposal is waiting, `pm_end` can end
  it at once with the words of your latest message.
- **Quoting a `/goal`.** The objective you type after `/goal` counts as your words, so a
  decision can quote it (Claude Code and DSH; Codex does not show it to plugins).
- **Temporary instructions.** "Don't … yet" and the like are kept as notes, not as decisions.
- **Workers see your time zone.** A worker's or reviewer's `<pm-context>` carries the time in
  the PM's zone and how to read the clock in it, so their reports use the same times as you.

The Claude Code plugin goes from 0.4.4 to 0.5.0; the DSH and Codex plugins start at 0.5.0.

## 0.4.4 and earlier

The Claude Code plugin only. See the git tags `pm-runtime--v0.1.0` to `pm-runtime--v0.4.4`
and `DESIGN.md` §13 and §14.
