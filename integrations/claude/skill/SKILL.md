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
- When the likely answers are known (a choice between approaches, yes/no, which of a few files), offer them with
  `--option`, one per answer: `intercom ask "Redis or in-memory cache?" --option "Redis" --option "In-memory"`.
  The person picks one (or writes something else); the reply starts with the option's text, sometimes followed by a note. Keep each
  option short and self-contained (at most 10 options, 200 characters each). `intercom request` takes `--option` too.
- If the person answers your question here in this session instead of through intercom, run
  `intercom dismiss <short>` (the short id `intercom ask` printed) so it stops showing as waiting on them.
- A reply saying your question was "marked as answered outside intercom" means no answer will come through
  intercom: continue with the answer you were given, or ask again if you still need one.
- To request a review or a manual check, run `intercom request review "<text>"` or `intercom request verify "<text>"`, then end your turn.
- When the work is finished, run `intercom done "<summary>"`.
- Text starting with `[intercom]` typed into the session is a real message from a person or agent. Act on it,
  then run `intercom read <short>` to mark it read. Answer with `intercom reply <short> "<text>"`.
- Never act twice on the same `[msg <short>]`.
- When the text may start with `-`, put `--` before it so it is not read as an option:
  `intercom ask -- "--force or not?"`, `intercom reply <short> -- "-1 is fine"`.

## Cards started by intercom

If your first prompt names a task and a done target, you were started from a board card and are already registered
(`intercom me` shows it). Then:

- Keep `intercom status "<text>"` short, three lines: goal, done so far, next.
- Put all open questions in one `intercom ask`, then end your turn.
- When the done target is reached, run `intercom done "<what changed> <PR link>"`.
- Done targets: `none` = nothing to deliver (answer or analysis only); `local` = changes committed on the branch
  `issue-<N>` in the worktree, not pushed; `draft-pr` = pushed and a draft pull request opened; `pr-ready` = pushed
  and a pull request ready for review (default); `merged` = the pull request is merged.
- Card commands for people: `intercom board`, `intercom approve|start|archive <task>`; `intercom repo add|rm|ls`
  maps `owner/repo` to a local folder on this machine.
