# Intercom — Clean up a card's worktree and terminal on archive

Date: 2026-12-06 · Status: approved · Issue #71

## Why

Starting a card makes two things on the chosen machine: a git worktree `<repo>-worktrees/issue-<N>` on branch
`issue-<N>`, and an `hc` terminal named `issue-<N>` running the harness. Archiving the card leaves both behind. After
a few cards the machine holds dead shells and stale worktrees that people remove by hand.

## Goals

1. Archiving a card that was started on a machine queues a **cleanup job** for that machine. The machine's waker runs
   it on its next pass, even if the machine was off when the card was archived.
2. The cleanup removes the card's terminal and its worktree, but only when it is safe (below). Anything it cannot
   remove safely is left alone and the reason is recorded.
3. The branch `issue-<N>` is **kept**: it may hold commits or back a pull request.
4. No change for people who archive from the panel or the CLI: same button, same command.

## Non-goals

- Deleting branches, local or on GitHub.
- Cleaning up cards archived before this change (a one-off by hand; the steps go in the PR).
- Closing the Herdr tab of the agent: removing the terminal is expected to close its pane; the Mac check confirms it.
- Cleaning up when the GitHub sync archives a card (issue unassigned or closed). Only a person's archive queues a
  cleanup.

## Decisions to confirm with the user

| Topic | Proposal |
|---|---|
| Default | Cleanup **on** for every archive of a started card. `intercom archive --keep <task>` skips it. The panel's Archive always cleans up. |
| Uncommitted changes | The worktree is left in place (`git worktree remove` without `--force` refuses a dirty tree). Nothing is ever forced. |
| Terminal still running the harness | Left alone. Archive already refuses while the agent is active; a harness that runs unregistered is someone's work. |
| Where failures show | The card's `warning` (`cleanup: …`), the waker log, and `intercom archive` prints `cleanup queued on <machine>`. |

## Design

### Server

New table (migration `004_cleanup_jobs.sql`):

```
cleanup_jobs(id uuid pk, task text → tasks, machine_id uuid → machines, terminal text null, agent_id uuid null,
             branch text not null, state pending|taken|done|failed, error text null, created_at, taken_at)
```

- `archiveCard`: when the card has a `machine_id` and a `branch`, and the request did not ask to keep, insert a
  `pending` cleanup job with the card's `terminal`, `agent_id` and `branch`, in the same transaction.
  The body of `POST /cards/:task/archive` takes `{ keep: true }` to skip it.
- `startCard`: fails every `pending` cleanup job of the task (`error = 'card restarted'`), so a restart never loses its
  new worktree to an old cleanup. A `taken` cleanup on the same machine finishes before the waker fetches start jobs
  (the waker runs cleanups first in each pass, under its lock).
- `GET /api/v1/machines/:id/cleanups` (machine token): marks the machine's pending jobs `taken` and returns
  `[{ id, task, repo, number, terminal, agentId, branch }]`. A job `taken` for more than 10 minutes goes back to
  `pending` (the waker died mid-job); pending jobs never expire.
- `POST /api/v1/cleanups/:id/ack` `{ ok, terminal: "removed"|"gone"|"left: <why>", worktree: "removed"|"gone"|"left: <why>" }`:
  `done` when `ok`, else `failed` with `error`. Any `left: …` part sets the card's `warning` to `cleanup: <parts>`.
  A retried ack is a no-op.
- Older wakers never call these endpoints: their jobs wait, harmless, until the machine runs the new CLI.

### Waker (`cli/intercom.mjs`)

Each wake pass: flush, **cleanups**, start jobs, agents (as today). For each cleanup job:

1. **Terminal** (when the job has one): `hc get <terminal> --json`.
   - missing → `gone`;
   - its `intercom.agent` label is not the job's `agentId` → `left: <terminal> belongs to another agent` (addresses
     are reused, so a terminal is only touched while it still carries this card's label);
   - it runs a harness (not a shell, not finished) → `left: <terminal> still runs <program>`;
   - else `hc kill`, `hc rm` → `removed`; also delete `agents/<terminal>.json` when it names the job's agent.
2. **Worktree**: the path `ensureWorktree` uses, from the repo's checkout in `repos.json`.
   - no checkout of the repo here, or the path does not exist → `gone`;
   - `git worktree remove <path>` (no `--force`) → `removed`; on failure → `left: <git's first line>`
     (uncommitted or untracked changes);
   - then `git worktree prune`.
3. Ack with `ok: true` and both parts. An exception (server error, `hc` missing) acks `ok: false` with the message;
   an ack that cannot be sent is kept and resent like start-job acks.

### CLI

- `intercom archive [--keep] <task>`: sends `{ keep: true }` with `--keep`; prints `cleanup queued on <machine>` when
  the card had a machine and `--keep` was not given.
- The panel's Archive is unchanged (no `--keep`).

### Code layout

- `server/migrations/004_cleanup_jobs.sql`; `server/src/cards.ts` (`archiveCard` keep flag, `startCard` cancel,
  `machineCleanups`, `ackCleanup`); `server/src/app.ts` (two routes).
- `cli/intercom.mjs`: `runCleanup(machine, job)`, `cleanupJobs(machine)` called from `wakePass` before `startJobs`;
  `archive --keep`; the worktree path helper shared with `ensureWorktree`.

### Testing

- Server: archive of a started card queues one job with terminal, agent and branch; `keep` queues none; a card never
  started queues none; restart fails the pending job; fetch marks taken and returns the fields; stale taken returns
  to pending; ack done, ack with `left` sets the warning, retried ack is a no-op; another machine's token gets 404.
- CLI (fake `hc`, temp git repo): terminal with the label and a shell → killed and removed; label of another agent →
  left; still running the harness → left; missing → gone; clean worktree → removed and branch kept; dirty worktree →
  left; cleanups run before start jobs in a pass; failed ack is resent.
- Manual: archive a done card started on the agent machine; on the next wake its `issue-<N>` terminal and worktree are gone,
  the branch remains, and the Herdr tab on the Mac closes.
