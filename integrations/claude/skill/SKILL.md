---
name: intercom
description: "Use whenever working on a task in a team using intercom: register at start, ask through intercom instead of AskUserQuestion, report done."
---

# Intercom

Use this whenever you work on a task in a team that uses intercom: register at the start, ask through
intercom instead of AskUserQuestion, and report when done.

- At the start, run `intercom me`. If it shows no agent for this terminal, run `intercom register --task <task>`
  (the task is `#142`, `owner/repo#142`, or omit `--task` to get an ad-hoc task).
- To ask a person something, run `intercom ask "<question>"` with ALL your questions in one message, then
  **end your turn**. Do not wait or poll: the answer is typed into this session for you.
- To request a review or a manual check, run `intercom request review "<text>"` or `intercom request verify "<text>"`, then end your turn.
- When the work is finished, run `intercom done "<summary>"`.
- Text starting with `[intercom]` typed into the session is a real message from a person or agent. Act on it,
  then run `intercom read <short>` to mark it read. Answer with `intercom reply <short> "<text>"`.
- Never act twice on the same `[msg <short>]`.
- When the text may start with `-`, put `--` before it so it is not read as an option:
  `intercom ask -- "--force or not?"`, `intercom reply <short> -- "-1 is fine"`.
