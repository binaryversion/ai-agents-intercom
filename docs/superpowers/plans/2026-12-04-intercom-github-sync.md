# Intercom GitHub Project Sync (Phase 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Issues in the GitHub Project become cards on their assignee's board; a person starts an agent on a card from a chosen machine; the card's progress flows back to GitHub as Status, a `needs-you` label and milestone comments.

**Architecture:** The phase-1 server gains a GitHub client, a 30 s poller (GitHub → tasks/cards), an outbox worker (cards → GitHub, idempotent, retried), card endpoints and start jobs. Message routes (ask/reply/status/done) and agent gone-handling drive card transitions. The per-machine waker gains a step that runs start jobs (git worktree, `hc run`, register, label). The board panel is out of scope (on hold).

**Tech Stack:** unchanged from phase 1. Server: Node 24 `.ts` (type stripping, erasable syntax only), `pg`, `ws`, `node:test`, Postgres 17. CLI: one file `cli/intercom.mjs`, Node standard library only. GitHub: GraphQL (`/graphql`) for project items and Status writes, REST for labels, comments and issue bodies.

**Spec:** `docs/superpowers/specs/2026-12-04-intercom-github-sync-design.md` (phase 2). Phase 1: `docs/superpowers/specs/2026-11-27-intercom-messaging-design.md`, plan `docs/superpowers/plans/2026-11-27-intercom-messaging.md` (its API contract still holds).

## Global Constraints

- Server dependencies stay `pg` and `ws` only. CLI stays one file on the Node standard library.
- Sync is **off** unless `INTERCOM_GITHUB_BOT_TOKEN`, `INTERCOM_GITHUB_PROJECT_OWNER` and `INTERCOM_GITHUB_PROJECT_NUMBER` are all set; with them unset every phase-1 behaviour and test is unchanged. GitHub base URL is the existing `INTERCOM_GITHUB_API_URL` (GraphQL at `<base>/graphql`).
- Poll every **30 s** (`INTERCOM_SYNC_POLL_SECONDS`, default `30`). Each poll reads all project items (100 per page) and applies only items whose item/issue `updatedAt` changed, except removal detection, which uses the full list.
- Backoff for GitHub errors (poller and outbox): 5xx, network error, or rate limit (HTTP 403/429 with `x-ratelimit-remaining: 0` or `retry-after`, or GraphQL `RATE_LIMITED`) → retry after `min(2^attempts × 5 s, 300 s)`. Any other 4xx → outbox row `failed`, card `warning` set, no retry.
- Card columns exactly: `todo`, `ready`, `running`, `needs_you`, `done`, `archived`. Done targets exactly: `none`, `local`, `draft-pr`, `pr-ready`, `merged` (default `pr-ready`). Harness: `claude-code` | `codex`.
- Status mapping, board → GitHub: `todo`→`Backlog`, `ready`→`Ready`, `running`/`needs_you`→`In progress`, `done`+(`draft-pr`|`pr-ready`)→`In review`, `done`+(`none`|`local`|`merged`)→`Done`, `archived`→no change.
- Status mapping, GitHub → board (card not `running`/`needs_you`): `Backlog`→`todo`, `Ready`→`ready`, `In progress`→`ready`, `In review`→`done`, `Done` or issue closed→`done`; issue reopened→`todo`. Card `running`/`needs_you`: column unchanged, except closed/`Done` → `done`; every such GitHub change while running sends the agent an intercom status message.
- Label name exactly `needs-you`; created in the repo if missing (color `f97316`).
- Every bot comment: first line `**<who>**` (e.g. `**ana's agent (claude-code, laptop-2)**`, `**ana (via intercom)**`, `**intercom**`), last line the hidden marker `<!-- intercom:<key> -->`.
- Comment keys: `start:<task>`, `where:<task>`, `q:<message id>`, `done:<message id>`.
- Branch for a card: `issue-<N>`. Worktree: `<repo folder>/../<repo folder name>-worktrees/issue-<N>` unless it already exists.
- A machine is "online" when it reported within the last **3 minutes**.
- Server-originated messages are sent with sender login `intercom` (kind `status`).
- Commit messages carry no attribution lines.

## Review Focus

1. **Server restarts between creating a GitHub comment and recording its id** → the retry must edit that comment, not post a second one. Pinned in Task 4 (`comment_upsert after crash finds marker and edits`).
2. **Someone edits the issue on GitHub while a person edits the card** → the board save is refused, nothing overwritten. Pinned in Task 5 (`body save with stale base is refused with conflict`).
3. **Start pressed twice, or two assignees press Start** → one start job, one agent. Pinned in Task 5 (`second start while a job is open is refused`).
4. **Issue closed on GitHub while its agent runs** → card `done`, agent told, agent not killed. Pinned in Task 3 (`closing a running card's issue moves it to done and messages the agent`).
5. **Start job on a machine whose repo folder is missing or not a git repo** → job failed, card `needs_you` with the reason, no terminal left behind. Pinned in Task 7 (`start job with missing repo fails and reports`).

---

## File Structure

```
server/
  migrations/003_github_sync.sql   task GitHub columns, cards, gh_comments, outbox, start_jobs, machine_repos, sync_state
  src/config.ts                    + sync settings
  src/github.ts                    GitHub client: graphql(), rest(), error classification
  src/mapping.ts                   pure Status ↔ column rules
  src/sync.ts                      poller: fetch project items → tasks/cards
  src/outbox.ts                    enqueue helpers + worker
  src/cards.ts                     card actions, board query, message/agent hooks, start jobs
  src/app.ts                       + routes
  src/messages.ts, src/agents.ts   call card hooks
  src/main.ts                      start poller + outbox worker when sync is on
  test/helpers.ts                  FakeGithub gains project/issues/comments/labels + graphql
  test/{mapping,github,sync,outbox,cards,hooks}.test.ts
cli/
  intercom.mjs                     + repo, board, approve, start, archive; wake runs start jobs
  test/fake-hc.mjs                 + run --bg --json
  test/{repos,board,startjobs}.test.mjs
deploy/.env.example, deploy/README.md       + sync settings, bot account setup
integrations/claude/skill/SKILL.md, integrations/codex/AGENTS.intercom.md   + done targets, status lines
e2e/fake-github.mjs, e2e/run.sh             + project flow
```

## API Additions (all tasks use this)

Base `/api/v1`, same auth and error format as phase 1. New error code: `conflict` (already in the list) for stale body saves and duplicate starts; `sync_off` (HTTP 409) when card routes are called with sync disabled.

`Card` JSON:
```json
{ "task": "#142", "repo": "binaryversion/ai-agents-intercom", "number": 142, "title": "…", "body": "…",
  "url": "https://github.com/…/issues/142", "assignees": ["ana"], "status": "In progress", "priority": "P1", "size": "M",
  "issueState": "open", "ghUpdatedAt": "ISO",
  "column": "running", "doneTarget": "pr-ready", "harness": "claude-code", "model": null, "effort": null,
  "machine": { "id": "uuid", "name": "laptop-2" } , "terminal": "t7", "agentId": "uuid|null",
  "branch": "issue-142", "warning": null, "job": { "id": "uuid", "state": "pending" } }
```

| Method & path | Token | Body | Returns |
|---|---|---|---|
| `GET /board` | person | | `{ cards: [Card], machines: [{ id, name, online, repos: [string] }] }` cards whose assignees include the caller, not `archived`; machines created by the caller |
| `POST /cards/:task/approve` | person (assignee) | `{ doneTarget?, harness?, model?, effort? }` | `Card` (column `ready`) |
| `POST /cards/:task/start` | person (assignee) | `{ machineId }` | `Card` (column `running`, job pending); `409 conflict` if a job is pending/taken; `400` if machine offline or lacks the repo |
| `POST /cards/:task/archive` | person (assignee) | | `Card` |
| `PATCH /cards/:task/body` | person (assignee) | `{ body, baseUpdatedAt }` | `Card`; `409 conflict` with `{ error, current: { body, ghUpdatedAt } }` if GitHub is newer |
| `GET /machines/:id/jobs` | machine | | `{ jobs: [{ id, task, repo, number, title, body, doneTarget, harness, model, effort, owner }] }` pending jobs, marked `taken` |
| `POST /jobs/:id/ack` | machine | `{ ok: true, terminal, agentId }` or `{ ok: false, error }` | `204` |
| `POST /machines/:id/report` | machine | phase-1 body + `repos?: [string]` | phase-1 response |

`:task` is URL-encoded (`%23142` or `owner%2Frepo%23142`).

---

### Task 1: Schema, config and the GitHub fake

**Files:**
- Create: `server/migrations/003_github_sync.sql`, `server/test/github-fake.test.ts`
- Modify: `server/src/config.ts`, `server/test/helpers.ts` (`TABLES`, `FakeGithub`), `deploy/.env.example`

**Interfaces:**
- Produces:
  - `Config` gains `sync: null | { token: string; projectOwner: string; projectNumber: number; pollSeconds: number }` from `INTERCOM_GITHUB_BOT_TOKEN`, `INTERCOM_GITHUB_PROJECT_OWNER`, `INTERCOM_GITHUB_PROJECT_NUMBER`, `INTERCOM_SYNC_POLL_SECONDS`. Partially set → `loadConfig` throws naming the missing variables.
  - Schema (`003_github_sync.sql`):
    - `tasks` + `repo text, issue_number int, issue_node_id text, item_id text UNIQUE, title text, body text, assignees text[] NOT NULL DEFAULT '{}', status text, priority text, size text, issue_state text, gh_updated_at timestamptz, in_project boolean NOT NULL DEFAULT false`
    - `cards(task text PK REFERENCES tasks, col text NOT NULL CHECK (col IN ('todo','ready','running','needs_you','done','archived')), done_target text NOT NULL DEFAULT 'pr-ready' CHECK (...5 targets), harness text NOT NULL DEFAULT 'claude-code' CHECK (harness IN ('claude-code','codex')), model text, effort text, machine_id uuid REFERENCES machines, terminal text, agent_id uuid REFERENCES agents, branch text, warning text, updated_at timestamptz NOT NULL DEFAULT now())` (`col`, because `column` is reserved)
    - `gh_comments(key text PK, task text NOT NULL REFERENCES tasks, comment_id text, body text NOT NULL)`
    - `outbox(id bigserial PK, task text NOT NULL REFERENCES tasks, op text NOT NULL CHECK (op IN ('set_status','add_label','remove_label','comment_upsert','set_body')), args jsonb NOT NULL, state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','failed')), attempts int NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now(), last_error text, created_at timestamptz NOT NULL DEFAULT now())`, index `(state, next_at)` and `(task, id)`
    - `start_jobs(id uuid PK, task text NOT NULL REFERENCES tasks, machine_id uuid NOT NULL REFERENCES machines, requested_by text NOT NULL, state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','taken','done','failed')), terminal text, error text, created_at timestamptz NOT NULL DEFAULT now(), taken_at timestamptz)`, unique partial index on `(task) WHERE state IN ('pending','taken')`
    - `machine_repos(machine_id uuid REFERENCES machines ON DELETE CASCADE, repo text, PRIMARY KEY (machine_id, repo))`; `machines` + `last_report_at timestamptz`
    - `sync_state(key text PK, value jsonb NOT NULL)`
  - `FakeGithub` gains an in-memory project and issues, and handlers for exactly the calls Tasks 2–4 make:
    - `addIssue({ repo, number, title, body, assignees, state?, status?, priority?, size? }): Issue` (also adds it to the project), `removeFromProject(repo, number)`, `setIssue(repo, number, patch)` (bumps `updatedAt`), `issue(repo, number)`, `comments(repo, number)`, `labels(repo, number)`, `failNext(pathPrefix, status, headers?)` (one-shot injected error), `calls: { method, path }[]`
    - GraphQL `POST /graphql`: the project-items query and `updateProjectV2ItemFieldValue` (Status, Bearer token must equal the bot token)
    - REST: `GET/POST /repos/:o/:r/issues/:n/comments`, `PATCH /repos/:o/:r/issues/comments/:id`, `POST /repos/:o/:r/issues/:n/labels`, `DELETE /repos/:o/:r/issues/:n/labels/:name`, `GET/POST /repos/:o/:r/labels`, `PATCH /repos/:o/:r/issues/:n`
  - `resetDb` truncates the new tables too.

- [ ] **Step 1: Failing tests** in `server/test/github-fake.test.ts` and `server/test/app.test.ts`:
  - `config: sync is null when no sync variables are set`
  - `config: partial sync settings throw and name the missing variables`
  - `migration 003 applies on a phase-1 database` (migrate twice, no error; `cards` exists)
  - `fake github: project query returns added issues with Status field values` (graphql through `fetch`)
  - `fake github: failNext returns the injected status once`
- [ ] **Step 2:** Run `cd server && npm test` → new tests fail.
- [ ] **Step 3:** Implement the config, migration and fake. The GraphQL fake matches the query by operation name (`ProjectItems`, `SetStatus`) rather than parsing GraphQL.
- [ ] **Step 4:** `cd server && npm test` → all pass (79 phase-1 + new).
- [ ] **Step 5:** Commit `feat(server): schema, config and GitHub fake for project sync`.

### Task 2: GitHub client and the Status mapping

**Files:**
- Create: `server/src/github.ts`, `server/src/mapping.ts`, `server/test/github.test.ts`, `server/test/mapping.test.ts`

**Interfaces:**
- Produces:
  - `type GhError = Error & { kind: 'retry' | 'fatal'; status: number; retryAfterMs: number | null }`
  - `createGithub(config: Config, fetchFn: typeof fetch): Github` with
    - `graphql<T>(operationName: string, query: string, variables: object): Promise<T>`
    - `rest<T>(method: string, path: string, body?: object): Promise<T>`
    - `projectItems(): Promise<ProjectItem[]>`: all pages of the configured project (works for a user or an organization owner via `repositoryOwner(login:)`), only items whose content is an `Issue`
    - `ProjectItem = { itemId, projectId, issueNodeId, repo, number, title, body, url, state: 'open'|'closed', assignees: string[], status: string|null, priority: string|null, size: string|null, updatedAt: string }` (`updatedAt` = later of item and issue)
    - `statusField(): Promise<{ fieldId: string; options: Record<string, string> }>` (option name → id, cached per process)
  - `mapping.ts` (pure):
    - `type Column = 'todo'|'ready'|'running'|'needs_you'|'done'|'archived'`
    - `statusForCard(col: Column, doneTarget: string): string | null` (board → GitHub table)
    - `columnFromGithub(cur: Column | null, gh: { status: string|null; state: 'open'|'closed' }, prevState: 'open'|'closed'|null): { col: Column; tellAgent: string | null }` (GitHub → board table; `cur` null = new card; `tellAgent` is the message text when the card is running/needs_you)

- [ ] **Step 1: Failing tests:**
  - `mapping: statusForCard covers every column and target` (table-driven from Global Constraints)
  - `mapping: columnFromGithub for a new card and an idle card` (each Status, closed, reopened)
  - `mapping: running card keeps its column on In review, moves to done on close, and tells the agent`
  - `github: projectItems pages through more than 100 items`
  - `github: 5xx and rate-limit responses are kind retry with retryAfterMs`, `404 is kind fatal`
  - `github: graphql errors array becomes a GhError` (`RATE_LIMITED` → retry)
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Run `cd server && npm test` → pass.
- [ ] **Step 5:** Commit `feat(server): GitHub client and Status mapping`.

### Task 3: Poller (GitHub → tasks and cards)

**Files:**
- Create: `server/src/sync.ts`, `server/test/sync.test.ts`

**Interfaces:**
- Consumes: `createGithub`, `columnFromGithub`, `ensureTask`, `sendMessage` (as `{ kind: 'person', login: 'intercom' }`).
- Produces:
  - `syncOnce(db: Db, gh: Github, config: Config): Promise<{ changed: number; removed: number }>`
  - `startSync(db, gh, config): { stop(): void }`: runs `syncOnce` every `pollSeconds`, never overlapping, guarded by `pg_try_advisory_lock(727275)` held on a dedicated connection; on a `retry` error waits `retryAfterMs` or the backoff from Global Constraints.
  - Per item (task id `normalizeTask(`${repo}#${number}`)` stored in full form):
    - upsert the task's GitHub columns and `in_project = true`
    - card missing and issue open → insert with `col` from `columnFromGithub(null, …)`
    - card present and `gh_updated_at` changed → apply `columnFromGithub`; when `tellAgent` and the card has an active agent, send `tellAgent` to `task:<id>`
    - assignees changed: a login removed while the card is `running`/`needs_you` → message to that person and to `task:<id>`; no assignees left → card `archived` unless running/needs_you
  - Items no longer in the project → `in_project = false`, card `archived` (running/needs_you: messages as above, column unchanged).
  - Card changes made by the poller never enqueue Status writes back (no echo).
  - New card for an issue whose Status is empty → enqueue nothing; the Status is set the first time the board changes the card.

- [ ] **Step 1: Failing tests** (fake GitHub + DB):
  - `sync: assigned issue becomes a todo card with its fields`
  - `sync: Status Ready on GitHub moves an idle card to ready`
  - `sync: closing a running card's issue moves it to done and messages the agent`
  - `sync: unchanged items do not touch cards` (`updated_at` unchanged)
  - `sync: unassigned card is archived; running card stays and assignee is told`
  - `sync: item removed from the project archives the card`
  - `sync: reopened issue goes back to todo`
  - `sync: poller makes no outbox rows`
  - `sync: rate-limited poll backs off and the next poll succeeds`
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(server): poll the GitHub Project into tasks and cards`.

### Task 4: Outbox (cards → GitHub)

**Files:**
- Create: `server/src/outbox.ts`, `server/test/outbox.test.ts`

**Interfaces:**
- Produces (all `enqueue*` take a transaction client so they commit with the card change):
  - `enqueueStatus(c, task, status: string)`; skipped when the task's current `status` already equals it
  - `enqueueLabel(c, task, name: string, on: boolean)`
  - `setComment(c, task, key: string, body: string)`: upserts `gh_comments(key)` with the full new body (first line `**who**`, marker added by the worker) and enqueues `comment_upsert { key }`
  - `appendComment(c, task, key, text)`: appends to the stored body, then as `setComment`
  - `enqueueBody(c, task, body: string)`
  - `outboxOnce(db, gh): Promise<number>`: takes due `pending` rows, oldest first, at most one per task in flight; per op:
    - `set_status`: `updateProjectV2ItemFieldValue` with the option id from `statusField()`; unknown option name → `fatal`
    - `add_label`: ensure label `needs-you` exists (create on 404 / 422 already-exists is fine), then add; `remove_label`: 404 counts as done
    - `comment_upsert`: body = stored body + `\n\n<!-- intercom:<key> -->`; known `comment_id` → PATCH; else list the issue's comments, find the marker → PATCH and store the id; else POST and store the id. Coalesce: several pending rows for one key → send once.
    - `set_body`: `PATCH issues/:n { body }`, then store the returned `updated_at` in `tasks.gh_updated_at`
    - success → `done`; `retry` → `attempts+1`, `next_at` per backoff; `fatal` → `failed`, `last_error`, card `warning = "GitHub refused: <message>"`
  - `startOutbox(db, gh, everyMs = 2000)`, advisory lock `727276`.

- [ ] **Step 1: Failing tests:**
  - `outbox: set_status writes the option id to the project item`
  - `outbox: needs-you label is created when missing, removed idempotently`
  - `outbox: comment_upsert creates once and then edits the same comment`
  - `outbox: comment_upsert after crash finds marker and edits` (POST done in the fake, `comment_id` cleared in the DB, run again → 1 comment, edited)
  - `outbox: rows for one task are sent in order; a retry delays only that task`
  - `outbox: 403 without rate-limit headers marks failed and sets the card warning`
  - `outbox: set_body stores GitHub's new updatedAt`
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(server): outbox worker for GitHub writes`.

### Task 5: Card actions, board and start jobs (server)

**Files:**
- Create: `server/src/cards.ts`, `server/test/cards.test.ts`
- Modify: `server/src/app.ts`, `server/src/deliveries.ts` (`machineReport` stores `repos`, `last_report_at`)

**Interfaces:**
- Consumes: outbox `enqueue*`, `statusForCard`, `registerMachine`'s machines table.
- Produces (routes per API Additions):
  - `board(db, login, config): Promise<{ cards: Card[]; machines: MachineInfo[] }>`
  - `approveCard(db, auth, task, opts)`, `startCard(db, auth, task, machineId)`, `archiveCard(db, auth, task)`, `saveBody(db, auth, task, body, baseUpdatedAt)`: assignee only (`403 forbidden` otherwise); each column change enqueues `enqueueStatus(statusForCard(...))` in the same transaction
  - `startCard`: machine must be the caller's, online, with the repo in `machine_repos` → insert `start_jobs`, card `running` with `machine_id`, `branch = issue-<N>`, `setComment(start:<task>, "**<login> (via intercom)**\nStarted on <machine> with <harness>, target <doneTarget>.")`
  - `machineJobs(db, machineId)`: pending → `taken` (`taken_at = now()`), returns job details; a job `taken` for more than 10 minutes counts as failed (`error = "start timed out"`) on the next call
  - `ackJob(db, machineId, jobId, result)`: ok → `done`, card `terminal`, `agent_id`; not ok → `failed`, card `needs_you`, `warning = error`, Status write, label on
  - routes return `409 sync_off` when `config.sync` is null

- [ ] **Step 1: Failing tests:**
  - `board: lists the caller's assigned cards and machines with online flag and repos`
  - `approve sets target/harness and moves to ready with a Status write`
  - `start: offline machine or missing repo is 400`
  - `start creates one job and a start comment; second start while a job is open is refused`
  - `non-assignee cannot approve, start, archive or edit`
  - `body save with stale base is refused with conflict` (returns current GitHub body)
  - `body save with current base enqueues set_body`
  - `jobs: machine gets its pending job once; failed ack moves the card to needs_you`
  - `card routes answer sync_off when sync is not configured`
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(server): card actions, board and start jobs`.

### Task 6: Messages and agents drive cards

**Files:**
- Create: `server/test/hooks.test.ts`
- Modify: `server/src/cards.ts` (hook functions), `server/src/messages.ts`, `server/src/agents.ts`

**Interfaces:**
- Produces, in `cards.ts`, called inside the existing transactions only when the task has a card (no-ops otherwise, so phase-1 tests stay green):
  - `onMessage(c, msg: { id, kind, subkind, task, senderLabel, body, replyTo, closedQuestionId })`:
    - agent `question` / `request` → card `needs_you`, label on, `setComment(q:<msg id>, "**<senderLabel>** asks:\n\n<body>")`
    - `reply` that closes a question/request with a card comment → `appendComment(q:<orig id>, "\n\n**<replier> answered:**\n\n<body>")`; if no other open question/request on the task → card `running`, label off
    - agent `status` without subkind → `setComment(where:<task>, "**<senderLabel>**\nWhere we are:\n\n<body>")` (replaces the text; edited in place)
    - agent `status` subkind `done` → card `done`, Status per target, label off, `setComment(done:<msg id>, "**<senderLabel>** finished:\n\n<body>")`
  - `onAgentRegistered(c, agentId, task)`: card present → `agent_id`, `machine_id`, `terminal` set; card `todo`/`ready`/`done` → `running`
  - `onAgentsGone(c, agentIds)`: a card whose `agent_id` is gone and `col` is `running` → `needs_you`, `warning = "agent stopped before done"`, label on
  - GitHub assignees are added to the phase-1 watcher set (`watchers()` returns the union).

- [ ] **Step 1: Failing tests:**
  - `agent question on a card task: needs_you, label, question comment`
  - `reply closing the question appends the answer and returns the card to running`
  - `two open questions: card stays needs_you until both are answered`
  - `status lines edit one where-we-are comment`
  - `done moves to done with In review for pr-ready and Done for local`
  - `agent gone while running moves the card to needs_you with a warning`
  - `registering on a card task links the agent and moves ready to running`
  - `messages on tasks without a card change nothing in cards or outbox`
  - `assignee is a watcher and receives agent traffic on the task`
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** `npm test` → all green, phase-1 tests included.
- [ ] **Step 5:** Commit `feat(server): messages and agent lifecycle drive cards`.

### Task 7: CLI repos, board commands and start jobs in the waker

**Files:**
- Modify: `cli/intercom.mjs`, `cli/test/fake-hc.mjs` (`run --bg --json [--name X] [--cwd D] <cmd...>` → `{ address }`, records `runs: [{ cwd, name, cmd }]`, adds a terminal with `agent` = first word of cmd mapped `claude`→`claude-code`, status `idle`)
- Create: `cli/test/repos.test.mjs`, `cli/test/board.test.mjs`, `cli/test/startjobs.test.mjs`

**Interfaces:**
- Consumes: API Additions routes; phase-1 `api()`, `hc()`, `writeJson`, `agentFile`, label key `intercom.agent`, person credentials `credentials/<login>.json`.
- Produces:
  - `intercom repo add <owner/repo> <path>` (path must be a git work tree: `git -C <path> rev-parse --is-inside-work-tree`), `repo rm <owner/repo>`, `repo ls [--json]`; stored in `INTERCOM_HOME/repos.json` (mode 600)
  - waker report sends `repos: Object.keys(repos.json)`
  - `intercom board [--json]` (cards grouped by column, one line each: `#142  needs_you  title  [laptop-2/t7]`), `intercom approve <task> [--target T] [--harness H] [--model M] [--effort E]`, `intercom start <task> --machine <name|id>`, `intercom archive <task>`
  - `wakePass` step 0, before phase-1 work, also when there are no agents: `GET /machines/:id/jobs`; per job:
    1. repo folder from `repos.json`; missing/not git → ack `{ ok:false, error }`
    2. worktree: reuse if present, else `git -C <repo> worktree add -B issue-<N> <wt>` (branch reused if it exists: `git worktree add <wt> issue-<N>`)
    3. `hc run --bg --json --no-notify --name "<task> <title, ≤40 chars>" --cwd <wt> <harness command> <first prompt>`; `claude-code` → `claude`, `codex` → `codex`; `--model` passed when set. Env `INTERCOM_HARNESS_CMD_CLAUDE_CODE` / `INTERCOM_HARNESS_CMD_CODEX` replace the command (tests and e2e point them at the stand-in agent; never start a real harness in tests)
    4. register with the job owner's person credentials (`POST /agents`), write the agent file, set label `intercom.agent=<id>`, ack `{ ok:true, terminal, agentId }`
    5. any failure after the terminal exists → `hc kill` + `hc rm` it, ack not ok
  - First prompt (single argument): `Work on GitHub issue <task>: <title>.\n\n<body>\n\nDone target: <target>. You are registered with intercom on <task>; use intercom status for progress, intercom ask when you need a person, intercom done when the target is reached.`

- [ ] **Step 1: Failing tests:**
  - `repo add rejects a folder that is not a git work tree`; `repo add/ls/rm round-trip`
  - `wake report includes the repo list`
  - `board prints cards grouped by column`; `approve and start call the server`
  - `start job creates the worktree, runs the harness in it, registers and labels`
  - `start job reuses an existing worktree and branch`
  - `start job with missing repo fails and reports` (no `hc run` call)
  - `start job whose registration fails removes the terminal and reports`
- [ ] **Step 2:** Run `node --test --test-concurrency=1 cli/test/` → fail. **Step 3:** Implement. **Step 4:** Run → all pass.
- [ ] **Step 5:** Commit `feat(cli): repos, board commands and start jobs in the waker`.

### Task 8: Wiring, deployment and agent instructions

**Files:**
- Modify: `server/src/main.ts`, `deploy/.env.example`, `deploy/compose.yml` (pass the new variables), `deploy/README.md`, `integrations/claude/skill/SKILL.md`, `integrations/codex/AGENTS.intercom.md`
- Create: `server/test/main.test.ts`

**Interfaces:**
- `main.ts`: when `config.sync` is set, `startSync` and `startOutbox` with `createGithub(config, fetch)`; both stopped on shutdown.
- README section "GitHub Project sync": create the bot user, invite it to the repos (write) and the project (admin or write), classic token with `repo`, `project`, `read:org`, the four variables, how to check it (`docker compose logs app` shows `sync: N items`).
- Skill / AGENTS: an agent started from a card keeps `intercom status` short (three lines: goal, done, next), asks all open questions in one `intercom ask`, and calls `intercom done` with what changed and the PR link once the done target is reached; the done target meanings (table from the spec).

- [ ] **Step 1: Failing test** `main: sync loops start only when sync is configured` (import a `startBackground(app, config, deps)` helper extracted from `main.ts`).
- [ ] **Step 2:** Run → fail. **Step 3:** Implement and write the docs. **Step 4:** `cd server && npm test` and `bash integrations/test/install.test.sh` → pass.
- [ ] **Step 5:** Commit `feat: run project sync in production, document bot setup and agent targets`.

### Task 9: End-to-end project flow

**Files:**
- Modify: `e2e/fake-github.mjs` (same project/issues/comments/labels/graphql surface as the server's `FakeGithub`, plus `POST /_test/issues` and `GET /_test/issues/:o/:r/:n` control routes), `e2e/run.sh`, `e2e/compose.e2e.yml`, `e2e/README.md`

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1:** Extend `run.sh` after the phase-1 checks, with a local git repo registered via `intercom repo add` on machine A:
  1. create issue #7 assigned to `ana` in the fake → within 40 s `intercom board` on A shows `#7 todo`
  2. `intercom approve #7 --target local`, `intercom start #7 --machine a` → `intercom wake` on A → an hc terminal runs in the `issue-7` worktree, labelled with the agent id, fake GitHub Status `In progress` and a start comment
  3. the stand-in agent asks a question → fake GitHub has the `needs-you` label and a question comment
  4. ana replies → the comment holds the answer, label gone, card `running`
  5. stand-in agent `intercom done` → card `done`, Status `Done`, done comment
  6. at the end, fake GitHub has exactly 3 comments on #7 (start, question, done)
- [ ] **Step 2:** Run `bash e2e/run.sh` → prints `E2E OK`.
- [ ] **Step 3:** Commit `test(e2e): GitHub Project flow end to end`.
