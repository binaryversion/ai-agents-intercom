# Intercom Archive Cleanup Implementation Plan

> **For agentic workers:** Use subagent-driven development (recommended) or execute task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Archiving a started card queues a cleanup job for its machine; the machine's waker removes the card's `hc` terminal and git worktree when safe, keeps the branch, and reports what it left.

**Architecture:** New `cleanup_jobs` table and two machine routes on the server (`cards.ts`, `app.ts`). The waker (`cli/intercom.mjs`) fetches and runs cleanup jobs before start jobs in each pass. `intercom archive --keep` skips the cleanup.

**Tech Stack:** Node 24 type stripping, `pg`, `node:test`; CLI on the standard library; fake `hc` (`cli/test/fake-hc.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-06-intercom-archive-cleanup-design.md` (issue #71, approved).

## Global Constraints

- Server: `pg` + `ws` only. CLI: standard library only.
- Nothing is ever forced: no `git worktree remove --force`, no branch deletion, no `git clean`.
- A terminal is touched only when its `intercom.agent` label equals the job's `agentId` **and** it does not run a harness (its program is a shell per `isShell`, or `hc get` reports `state: "finished"`). Everything else is `left: …`.
- Outcome strings exactly: `removed`, `gone`, `left: <why>`.
- Warning text on the card exactly `cleanup: ` + the `left: …` parts joined by `; ` (terminal part first).
- Job timeout: a `taken` job older than 10 minutes (`JOB_TIMEOUT_MINUTES`) goes back to `pending`; pending jobs never expire.
- Commit messages carry no attribution lines (no Co-Authored-By trailer). No personal data (home paths, people's user or machine names) in code, comments, tests or commit messages; fixtures like `laptop-2`, `t7`, `ana`.

## Review Focus

1. **Never destroys work**: no forced worktree removal; branch kept; a terminal of another agent or still running a harness is left. Pinned in Task 2 tests.
2. **Restart safety**: `startCard` fails pending cleanups of the task; the waker runs cleanups before start jobs. Pinned in Task 1 and Task 2 tests.
3. **Machine scoping**: a machine fetches and acks only its own cleanup jobs (404 otherwise). Pinned in Task 1.

## File Structure

- Task 1: create `server/migrations/004_cleanup_jobs.sql`; modify `server/src/cards.ts`, `server/src/app.ts`, `server/test/helpers.ts` (TABLES), `server/test/cards.test.ts`.
- Task 2: modify `cli/intercom.mjs`, `cli/test/fake-hc.mjs` only if a needed behaviour is missing, add `cli/test/cleanup.test.mjs`; README line for `archive --keep`.

---

### Task 1: Server — cleanup jobs

Migration `004_cleanup_jobs.sql`:

```sql
CREATE TABLE cleanup_jobs (
  id uuid PRIMARY KEY,
  task text NOT NULL REFERENCES tasks(id),
  machine_id uuid NOT NULL REFERENCES machines(id),
  terminal text,
  agent_id uuid,
  branch text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','taken','done','failed')),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  taken_at timestamptz
);
CREATE INDEX cleanup_jobs_machine ON cleanup_jobs(machine_id, state);
```

Add `cleanup_jobs` to `TABLES` in `server/test/helpers.ts` (first in the list).

`cards.ts`:

- `archiveCard(db, auth, task, defaultRepo = null, keep = false)`: after the existing checks and start-job failing, when `!keep && card.machine_id && card.branch`, insert a cleanup job `{ id: randomUUID(), task, machine_id, terminal: card.terminal, agent_id: card.agent_id, branch: card.branch }`. Same transaction.
- `startCard`: in its transaction, before inserting the start job: `UPDATE cleanup_jobs SET state = 'failed', error = 'card restarted' WHERE task = $1 AND state = 'pending'`.
- `export type CleanupInfo = { id, task, repo, number, terminal, agentId, branch }`.
- `export async function machineCleanups(db, machineId): Promise<CleanupInfo[]>`: first `UPDATE cleanup_jobs SET state = 'pending', taken_at = NULL WHERE state = 'taken' AND taken_at < now() - make_interval(mins => JOB_TIMEOUT_MINUTES)`; then take the machine's pending jobs as `machineJobs` does (`FOR UPDATE SKIP LOCKED`, joined to `tasks` for repo and number), ordered by `created_at, id`.
- `export async function ackCleanup(db, machineId, id, result: { ok?, terminal?, worktree?, error? })`: non-UUID id or a job of another machine → 404 `no such job`; `ok` not boolean → 400. In a transaction locking the job row: already `done`/`failed` → no-op. `ok: true` → `done`; collect the `terminal` and `worktree` strings that start with `left: ` and, when any, `UPDATE cards SET warning = 'cleanup: ' || parts.join('; ')`. `ok: false` → `failed` with `error` (string, else `cleanup failed`) and the card warning `cleanup: <error>`.

`app.ts`:

- `POST /api/v1/cards/:task/archive` passes `req.body?.keep === true`.
- `GET /api/v1/machines/:id/cleanups` (machine, `ownMachine`, `syncOn()`) → `{ cleanups }`.
- `POST /api/v1/cleanups/:id/ack` (machine, `machineOnly`, `syncOn()`) → 204.

- [ ] **Step 1: Failing tests** in `server/test/cards.test.ts`: archive of a started card queues one job with terminal, agent id and branch; `keep: true` queues none; archive of a never-started card queues none; restart (start after archive is impossible on an archived card, so: insert a pending cleanup for the task directly, then start) fails the pending cleanup with `card restarted`; fetch marks taken and returns the fields; a second fetch returns nothing; a job taken 11 minutes ago (set `taken_at` in SQL) comes back; ack ok with `left: x` sets the warning `cleanup: left: x`; ack ok with removed/gone leaves the warning; ack `ok:false` → failed + warning; retried ack is a no-op; another machine's token gets 404 on ack; non-UUID id 404.
- [ ] **Step 2:** `cd server && node --test --test-concurrency=1 test/cards.test.ts` → fails. **Step 3:** implement. **Step 4:** `cd server && npm test` → all pass.
- [ ] **Step 5:** Commit `feat(server): cleanup jobs on archive`.

### Task 2: Waker runs cleanup jobs; `archive --keep`

`cli/intercom.mjs`:

- Extract `worktreePath(repoDir, number)` (the path `ensureWorktree` builds) and use it in both.
- `async function runCleanup(machine, job)` → `{ terminal, worktree }` outcome strings:
  - terminal: `job.terminal` null → `gone`. Else `hc get <terminal> --json`: not found (non-zero exit) → `gone`; label `intercom.agent` ≠ `job.agentId` → `left: <terminal> belongs to another agent`; state not `finished` and the program (`status.app`, or the `agent` field of `hc ls --json` for that address, as `revive` reads it) is not a shell → `left: <terminal> still runs <program>`; else `hc kill`, `hc rm` → `removed`, and delete `agents/<terminal>.json` when its `agentId` is the job's.
  - worktree: no checkout of `job.repo` in `repos.json`, or `worktreePath` does not exist → `gone`; else `git worktree remove <path>` (no force): status 0 → `removed`, else `left: ` + first line of stderr; then `git worktree prune` in the checkout.
- `async function cleanupJobs(machine)`: fetch `GET /machines/:id/cleanups` (errors handled like `startJobs`: exit code 2 rethrown, 404/409 quiet, others logged); for each job: `refreshLock()`, run, log `wake: cleaned <task>: terminal <t>, worktree <w>`, ack `{ ok: true, ... }`; a thrown error acks `{ ok: false, error }`. Unsent acks go to `unacked-cleanups.json` and are resent at the start of `cleanupJobs` (same shape as `flushJobAcks`, its own file and route).
- `wakePass`: `await cleanupJobs(machine)` right before `await startJobs(machine)`.
- `archive`: add `keep` to `BOOLEAN_FLAGS`; usage `intercom archive [--keep] <task>`; body `{ keep: true }` with `--keep`, else `{}`; after printing the card (text mode), when `card.machine` and not `--keep`, print `cleanup queued on <machine name>`.

- [ ] **Step 1: Failing tests** `cli/test/cleanup.test.mjs` (reuse the setup of `startjobs.test.mjs`: start a card, wake, mark the agent gone or unregister it so archive is allowed, archive, wake): terminal with the label and a finished program → killed and removed, agent file deleted; terminal labelled for another agent → left, untouched; terminal still running the harness → left; terminal missing → gone; clean worktree → removed, branch `issue-142` still exists; dirty worktree (an untracked file) → left and the card warning starts with `cleanup:`; `archive --keep` → no job; cleanup runs before a start job in the same pass (a pending cleanup and a start job for the same task on this machine: the new worktree exists after the pass); an ack that fails (fault proxy, as the start-job test does) is resent next pass.
- [ ] **Step 2:** run → fail. **Step 3:** implement. **Step 4:** `node --test --test-concurrency=1 cli/test/` and `cd server && npm test` → pass.
- [ ] **Step 5:** README: in the CLI command list, `intercom archive [--keep] <task>` with one line on the cleanup. Commit `feat(cli): waker cleans up archived cards' terminal and worktree`.

### Manual check (after deploy and installer re-run on the agent machine)

Archive a done card started on the agent machine; within a minute its `issue-<N>` terminal and worktree are gone, the branch remains, and its Herdr tab closes on the Mac.
