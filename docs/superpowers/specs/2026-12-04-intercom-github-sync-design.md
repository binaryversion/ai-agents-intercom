# Intercom — GitHub Project sync and cards

Date: 2026-12-04 · Status: approved (board panel layout on hold) · Phase 2 of 2
Builds on: `2026-11-27-intercom-messaging-design.md` (phase 1, merged).

## Why

Phase 1 lets people and agents talk about a task. But the tasks themselves still live only in GitHub:
a developer has to read the GitHub Project, decide which agent works on what, start it by hand, and then
remember to move the issue on the board and tell the team what happened. The GitHub Project drifts away
from what the agents are actually doing.

Phase 2 makes the GitHub Project and the developer's Herdr board one thing: issues assigned to a developer
appear as cards, a card starts an agent, and what the agent does (started, waiting on a person, done)
flows back to the issue's Status, labels and comments, so the GitHub Project stays the source of truth.

## Goals

1. Every issue in the GitHub Project assigned to a person appears as a **card** on that person's board.
2. A developer **starts an agent** on a card, choosing one of their online machines.
3. The card's progress **syncs back** to GitHub: Status, a `needs-you` label, and milestone comments.
4. Changes made **in GitHub** (Status, assignee, body, closing) reach the card.
5. Nothing is lost or doubled across server restarts, GitHub errors and rate limits.

## Non-goals (phase 2)

- The board panel's visual design (on hold until a teammate's existing board code is evaluated; see
  "Board panel").
- Several GitHub Projects per deployment (schema keeps `project_id`; one project is configured).
- Pull requests as cards, draft project items (non-issue items) as cards.
- Auto-start (starting cards without a person pressing Start) and parallel-slot limits.
- Moving the project to a GitHub organization / GitHub App (possible later; would allow webhooks).
- Reusing code from herdr-board. Ideas are borrowed (done targets, card columns, "where we are" lines);
  code is written fresh.

## Anti-goals

- A comment posted twice, or a write lost because the server restarted mid-way.
- An edit made in GitHub silently overwritten by the board (or the reverse).
- Comment noise: every status line becoming a new comment and a notification for the whole team.
- A card running on a machine that does not have the repo, or two agents started for one Start press.
- The server's GitHub token able to do more than the bot account is allowed to.

## Decisions made with the user

| Topic | Decision |
|---|---|
| Issue ↔ card ↔ agent | **1 issue = 1 card**, worked by one agent at a time. Task id = the phase-1 issue task id. |
| What lands on a board | Project items whose **GitHub assignee** is the person. |
| Status mapping | Board columns map to the project's Status (table below), plus a **`needs-you` label** while an agent waits on a person. |
| Comments | **Milestones only**: start, each question with its answer, one "Where we are" comment edited in place, the done report. |
| Where sync runs | **The intercom server** polls GitHub and does every write (approach A). |
| GitHub identity | A **bot account** (e.g. `intercom-bot`) with a classic token. |
| Board | **Our own board**, merged with the intercom panel; ideas from herdr-board, no herdr-board code. |
| Card text | **The issue body is the card text.** Board-only settings live in intercom. |
| Which machine | **Picked on Start** from the person's online machines that have the repo. |

Approaches considered for "where sync runs": B (each machine syncs with its developer's `gh` login: no server
work, but rules on many machines, nothing syncs while laptops sleep, races between machines) and C (server
reads, machines write with personal logins: two write paths). The user picked A.

## Design

### Concepts (additions to phase 1)

- **Project**: the configured GitHub Project (`owner`, `number`), here `binaryversion` #3 "ai-agents-intercom",
  a project owned by a personal account.
- **Task** (phase 1 row) gains its GitHub side: repo (`owner/repo`), issue number, issue node id, project item
  id, title, body, assignees, Status, Priority, Size, issue state (open/closed) and GitHub's `updatedAt`.
  Task id stays `owner/repo#N` (shown as `#N` for the default repo).
- **Card**: one row per task, holding what only the board knows:
  - column: `todo` · `ready` · `running` · `needs_you` · `done` · `archived`
  - done target: `none` · `local` · `draft-pr` · `pr-ready` · `merged` (idea from herdr-board)
  - harness (`claude-code` | `codex`), model, effort (empty = harness default)
  - machine id, terminal, agent id, branch while running
  - GitHub comment ids it owns (start, "Where we are", one per question)
  - card owner = the GitHub assignee (a person; if several assignees, each gets the card on their board and
    the first to press Start owns the run)
- **Repo map** (per machine): which local folder holds which `owner/repo`. Set with `intercom repo add
  <owner/repo> <path>`; reported to the server with each waker report so Start can offer only machines that
  have the repo.

### GitHub connection

- **Credentials**: a bot GitHub user, collaborator on the project and its repos, with a **classic** token
  (scopes `repo`, `project`, `read:org`). Projects owned by a personal account cannot be edited with
  fine-grained tokens or GitHub Apps, which is why it is classic. Config in `deploy/.env`:
  `GITHUB_BOT_TOKEN`, `GITHUB_PROJECT_OWNER`, `GITHUB_PROJECT_NUMBER`, `GITHUB_DEFAULT_REPO`.
- **Reading — poller**: every **30 s** the server queries the project with GraphQL for items changed since the
  last cursor (`updatedAt`), and every **10 min** does a full pass to catch anything missed. Personal-account
  projects have no webhooks, so polling is the only way. Budget: well under 5 % of the 5 000 points/hour limit.
  On a rate-limit or 5xx the poller backs off (doubling, capped at 5 min) and logs; it never stops.
- **Writing — outbox**: every GitHub change is a row in an `outbox` table written in the same transaction as
  the card change that caused it. A single worker sends them in order per issue, retries with backoff, and marks
  them done. Each write is idempotent:
  - Status / label: "set to X", harmless to repeat.
  - Comments: the outbox row stores the created comment id; a retry first looks for a comment carrying the
    row's hidden marker (`<!-- intercom:<outbox id> -->`) before creating one.
  - Body edits: see conflicts below.
- A write that fails with a 4xx other than rate limiting (e.g. the bot lost access) stops retrying, marks the
  row failed and shows a warning to the card owner in their panel.

### Status mapping

| Board column | → GitHub Status | GitHub Status / state | → Board column |
|---|---|---|---|
| `todo` | Backlog | Backlog | `todo` |
| `ready` | Ready | Ready | `ready` |
| `running`, `needs_you` | In progress | In progress | unchanged if `running`/`needs_you`, else `ready` |
| `done` (target `draft-pr`, `pr-ready`) | In review | In review | unchanged if running (agent told), else `done` |
| `done` (target `none`, `local`, `merged`) | Done | Done, or issue closed | `done` (a running agent gets a message) |
| `archived` | unchanged | issue reopened | `todo` |

- `needs-you` label: added when a card enters `needs_you`, removed when it leaves. The server creates the
  label in the repo if missing.
- Priority and Size are read-only on the board (shown on the card, edited in GitHub).

### Sync rules

- **GitHub wins for what GitHub owns** (title, body, assignees, Status, open/closed). The poller applies them
  to the card using the table above.
- **Assignment**: assigned to a person → card appears in their `todo` (or the column the Status maps to).
  Unassigned → card archived; if an agent runs on it, the agent and the former assignee get an intercom
  message, and the agent keeps running until a person stops it.
- **Body edits from the board**: the save carries the `updatedAt` it was based on. If GitHub's is newer, the
  save is refused and the board shows the GitHub text next to the person's draft. Otherwise the outbox writes
  the body.
- **Item removed from the project** → card archived (same handling as unassigned).
- **Persons**: GitHub logins are intercom logins (phase 1). Login access uses the existing allow-list, since a
  personal-account project has no org to check membership against.

### Card lifecycle and the agent

1. **Appears** in `todo` when assigned (or in the column its Status maps to).
2. **Approve** (person): sets done target, harness, model, effort → `ready`.
3. **Start** (person): dialog lists the person's machines that are online (waker reported in the last 3 min)
   and have the repo in their repo map. The server creates a **start job** for that machine (one per card;
   a second press while one is pending is refused) → card `running`, Status In progress, start comment.
4. **Waker on that machine** (next pass, ≤ 1 min) takes the start job:
   - creates a git worktree on branch `issue-<N>` (reused if it exists) next to the repo folder,
   - opens a Herdr terminal there and starts the harness with a first prompt holding the issue title and body,
     the done target, and the instruction to register with `intercom register --task <id>`,
   - acks the job with the terminal id; a failure (no repo, hc error) moves the card to `needs_you` with the
     reason.
5. **Ask** (agent, phase-1 `intercom ask`/`request`): card → `needs_you`, label on, one comment with the
   question. **Reply** (person): the answer is added to that same comment, card → `running`, label off. The
   phase-1 waker types the answer into the agent as today.
6. **Status lines** (agent, `intercom status`): the card's "Where we are" comment is edited in place (one
   comment, no new notifications after the first).
7. **Done** (agent, `intercom done`): done report comment (with the PR link when there is one), card `done`,
   Status per the table.
8. **Archive** (person): card `archived`; the worktree and branch are left for the person to clean.
9. **Agent gone** without done (phase-1 gone detection): card → `needs_you` with "agent stopped before done";
   the person can Start again.

Every bot comment starts with who it really is from, e.g. **ana's agent (claude-code, laptop-2)** or
**ana (via intercom)**, and ends with the hidden marker.

### Server changes

- Migration: GitHub columns on `tasks`; new tables `cards`, `outbox`, `start_jobs`, `machine_repos`,
  `sync_state` (poll cursor).
- Background loops in the app process: poller (30 s / 10 min) and outbox worker; both run once per process,
  guarded by a Postgres advisory lock so a second app container would not double them.
- API (exact shapes left to the plan):
  - `GET /board` — the caller's cards with task fields (for the panel).
  - `POST /cards/:task/approve`, `/start` (machine id), `/archive`, `PATCH /cards/:task/body` (with base `updatedAt`).
  - `GET /machines/:id/jobs`, `POST /jobs/:id/ack` — for the waker.
  - Waker report gains the machine's repo map.
- Existing message routes call into the card rules: ask/request/reply/status/done on a task with a card update
  the card and enqueue outbox rows.
- GitHub assignees become task watchers (phase 1 deferred this).

### CLI and waker changes

- `intercom repo add|rm|ls` (repo map, stored in `~/.config/intercom/repos.json`).
- `intercom board` (text view of your cards), `intercom approve|start|archive <task>` for use without the panel.
- `intercom wake` gains step 0: fetch start jobs for this machine and run them (worktree, `hc` terminal,
  harness launch, ack). Starts wait for the next waker pass (≤ 1 min); an always-connected waker for instant
  starts is a later option.

### Board panel (on hold)

Our own Herdr panel, merged with the phase-1 intercom panel: columns per card state, cards with id, title,
Priority/Size, Needs you highlighted with toasts, an Approve/Start dialog (target, harness, model, effort,
machine), and the card's messages. Its layout and interaction design wait on evaluating a teammate's existing
board code; the API above is what it will use, so server and CLI work can proceed first.

### Testing

- Server tests with a **fake GitHub GraphQL/REST server** (extends the phase-1 `FakeGithub`): mapping table
  in both directions, assignment and unassignment, body conflict, outbox idempotency across a simulated crash,
  rate-limit backoff, removed item.
- CLI tests with the fake hc for start jobs (worktree, terminal, ack, failure → `needs_you`).
- End-to-end (extends `e2e/run.sh`): assign an issue in the fake GitHub → card appears → approve and start →
  fake agent asks → person replies → agent done → check Status, label and comments at each step.

## Constraints

- Phase-1 constraints stand (Node with type stripping, `pg` + `ws` only on the server, CLI on the standard
  library only, Herdr mod with exec/fetch/timers only, only Caddy published).
- The app container needs outbound HTTPS to `api.github.com` (phase 1 already has the egress network).
- No herdr-board code is copied.
- Licence: Apache 2.0.

## Left to the builder

- GraphQL query shapes, pagination, exact API shapes and error codes.
- Comment wording (keep it short and human).
- Worktree location convention (default: `<repo>/../<repo-name>-worktrees/issue-<N>`).
- How the first prompt is passed to each harness (argument vs typed in after start).
- Poll intervals within: changes ≤ 30 s, full pass ≤ 10 min.
