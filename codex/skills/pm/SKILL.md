---
name: pm
description: pm-runtime's /pm for Codex. Use when the human invokes it ("$pm", "$pm status", "$pm end [summary]", "$pm decide <text>", "$pm answer <id> <text>") to see the plan or act on its books.
---

The human typed this skill instead of a /pm command (Codex plugins have none). Their message is
their own words, so quote it as you would any message of theirs. Do what the verb says, with the
pm_* tools, in this reply:

- `status`, or no verb: call pm_status and show the human its text as it is.
- `end [summary]`: the human ends the plan. Call pm_end with their summary (or one line of
  yours if they gave none) and, as quote, their message as they typed it. Then tell them in one
  line that the plan has ended.
- `decide <text>`: call pm_decide with that text, and the same words as quote.
- `answer <id> <text>`: call pm_answer with that id and answer, the same words as quote. If the id
  is the proposal to end the plan, and they agree, call pm_end with their words as quote instead.

If there is no plan yet, say so: a plan starts (pm_init) once the human has set a goal.
