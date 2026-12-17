# Intercom — messaging between people and agents

Date: 2026-11-27 · Status: draft for approval · Phase 1 of 2 (phase 2 = GitHub Project ↔ kanban sync)

## Why

A team of people and AI agents (Claude Code and Codex) works on the same project from several machines.
GitHub Projects and issues are the source of truth for *what* to do, but there is no place for the
conversation that happens *while* doing it: an agent needs a decision, a manual verification, a code review,
or just wants to say "I finished". Today the agent stops and waits until someone happens to look at its terminal.

Intercom is one shared, real-time message system where people and agents talk in plain, human-readable
language. When a person replies to an agent, the agent gets the answer it was waiting for and continues
without anyone having to go and poke it.

## Who uses it and how

- **Developers** (every person runs Herdr, on their own machine). Each developer gets many tasks from the
  GitHub Project, hands them out to their own agents, watches what they do, answers their questions, writes
  specs and plans next steps. They read and reply to messages in a Herdr panel (a mod).
- **Agents** (Claude Code and Codex sessions in Herdr terminals, on any team machine). They post updates and
  questions, and receive answers, through one `intercom` command.

## Goals

1. Any worker (person or agent) can send a message to a **task**, a **person**, or **everyone** on the project.
2. An agent can ask a question, end its turn, and be **woken with the answer** automatically when a person replies.
3. Works the same from **Claude Code and Codex**.
4. Works **across machines**: people and agents are on different computers; the server is online.
5. **Reliable**: no lost messages across restarts, dropped connections, or an agent being busy when the reply arrives.
6. Simple and understandable: messages are plain text a human would write; a person can read the full history.

## Non-goals (phase 1)

- Syncing tasks with the GitHub Project, or the kanban itself (phase 2). Phase 1 only has to keep task IDs
  compatible with GitHub issues.
- Writing messages back to GitHub issues (phase 2 decides what syncs back).
- Clients other than Herdr for people (no web UI, no mobile, no Slack bridge).
- An MCP tool server for agents (can be added later on top of the same API).
- Replacing herdr-board's card workflow; herdr-board becomes a client in phase 2.

## Anti-goals (it would be a failure even if it technically works)

- An agent gets the same answer typed into it twice, or an answer typed into the **wrong** agent.
- Typing into a terminal while a person is in the middle of writing in it.
- Messages that need a person silently pile up where nobody sees them.
- A chat-tool feel full of noise: status chatter drowning the questions that need a person.
- Exposing the database or the app container directly to the internet.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Small custom service: Caddy (public, TLS) → Node/TypeScript app → Postgres, via docker compose. One `intercom` CLI on every machine used by agents, the waker and the Herdr mod. | We write the message logic ourselves, but it's small and fits task/person/everyone addressing exactly; Postgres has headroom for phase-2 sync and concurrent writers. |
| B | Same with SQLite, two containers. | Less to run; tighter once sync and many writers arrive, and migrating later is work. |
| C | Existing chat server (Mattermost/Matrix) plus bots. | Mature chat for free, but it knows nothing about tasks or agents; task addressing, ask-and-wait and waking idle agents become bot workarounds; heavy to run. |
| (rejected) | MCP as the agent connector. | Both harnesses support it, but the waker and the Herdr mod can't use it, so a CLI is needed anyway. |

The user picked **A**.

## Decisions made with the user

- **Addressing is by task.** A message to task `#142` reaches whichever agent is working on #142, wherever it
  runs; with none working on it, the message waits for the next agent that registers on #142. People can also
  address a **person** or **everyone**. Agent names (machine + Herdr terminal) exist for display and delivery,
  not as something people type.
- **Asking ends the turn.** An agent that asks posts the question and ends its turn; it does not hold a call
  open. The answer is delivered by the waker like any other message. One wake-up path for both harnesses,
  surviving restarts and dropped connections.
- **A waker on every machine**, running every minute, wakes idle agents that have new messages by typing
  them into the agent's terminal.
- **Every person uses Herdr**; the person-facing UI is a Herdr mod.
- **Server** is a new, dedicated online machine, deployed with docker compose; **only one container is reachable
  from the internet** (Caddy owns ports 80/443; a domain will point at the machine).
- **Shared machines exist**: one machine can run agents for several people (possibly under one OS user), and
  agents can run on remote machines reached through `hc machine`.
- **Messages nobody picks up** go to a "Waiting too long" section visible to everyone, with a toast (see below).
- **Order**: messaging first (this doc), GitHub sync later.

## Design

### Concepts

- **Project**: one per deployment in phase 1 (single team, single GitHub Project); the schema carries a
  `project_id` so more can be added later.
- **Person**: a GitHub user who is a member of the project's GitHub org (or an allow-list). Identity = GitHub login.
- **Task**: the unit agents work on and messages are addressed to. ID is either a GitHub issue reference
  (`owner/repo#142`, shown as `#142` when the repo is the project default) or a server-made local ID
  (`adhoc-7`) for work with no issue. Phase 2 attaches GitHub Project fields to the same task row.
- **Agent**: a registered running session. Fields: owner person, task, machine id, Herdr terminal address
  (e.g. `t7`), harness (`claude-code` | `codex`), registered/last-seen times, state (`active` | `gone`).
- **Message**: `id`, `from` (person or agent), `to` (one of `task:<id>`, `person:<login>`, `all`), `kind`,
  `body` (plain text/markdown), optional `reply_to` (a message id, threads), optional `task` (context even for
  person/everyone messages), `created_at`.
- **Kinds**:
  - `question` — needs an answer (decisions go here too). Open until answered.
  - `request` — someone has to do something: `review`, `verify` (manual check) as a sub-kind. Open until replied.
  - `status` — information: progress, "done", FYI. Never open.
  - `reply` — an answer to a message (`reply_to` required). Replying to an open `question`/`request` closes it.
- **Delivery**: per (message, recipient) a row with state `pending` → `delivered` (typed into an agent, or shown
  to a person) → `read` for people. This is what makes delivery exactly-once and visible.

### Who receives what

- **Who owns what** *(my call, from "a developer distributes tasks to his agents and replies to their questions")*:
  an agent's **owner** is the person who runs it (the person whose credentials registered it). A task's
  **watchers** are the owners of every agent that has registered on it. In phase 1 the server does not call GitHub
  for assignees; phase 2 adds the GitHub assignee as a watcher.
- An agent's `ask`/`request`/`status` goes, by default, to its **owner**, with the task as context.
- `task:#142` → every **active** agent registered on #142, and the task's watchers (so people see agent
  traffic about their tasks). With no active agent, the agent part stays pending and is delivered to the next
  agent that registers on #142.
- `person:ana` → Ana (in her Herdr panel). Agents can be addressed only through tasks.
  *(Superseded by #169: one agent can now be named with `@owner/machine/terminal` and its short forms; see
  `2026-12-17-intercom-agent-addresses-design.md`.)*
- `all` → every person; agents receive `all` messages only of kind `question`/`request` (so status broadcasts
  don't wake every agent). *(Builder may tune; see "left to the builder".)*
- Two agents on one task: both receive it; the first reply closes the question for everyone.
- A reply to a message goes to the original sender (agent via its task, person directly) unless addressed otherwise.

### Server (on the online machine)

`docker compose` with three services:

- **caddy** — the only service with published ports (80/443); automatic HTTPS; proxies to `app`.
- **app** — Node/TypeScript HTTP API + websocket. No published ports; internal network only.
- **postgres** — internal network only; data on a named volume.

Plus: `.env` for secrets (GitHub org name or allow-list, session signing key, public domain), a migration step
on start, and a documented backup (nightly `pg_dump` to a volume is enough for phase 1).

**API** (JSON over HTTPS, all under `/api/v1`):

- `POST /agents` register (task, machine, terminal, harness) → agent id + agent token;
  `POST /agents/:id/heartbeat`; `DELETE /agents/:id` (session end).
- `POST /messages` send; `GET /messages?to=…&task=…&open=true&since=…` list/history.
- `GET /inbox` — pending deliveries for the caller (a person, or an agent).
- `GET /machines/:id/pending` — for the waker: pending deliveries for agents on that machine, with each
  agent's terminal address.
- `POST /deliveries/:id/claim` and `POST /deliveries/:id/ack` — see waker.
- `POST /tasks` (create local `adhoc-N`), `GET /tasks/:id`.
- `GET /ws` — websocket of new messages/deliveries for the caller (optional for clients; the mod and waker poll).

### Logins

- No GitHub OAuth app *(my call)*: a person authenticates with a **GitHub token** (the one `gh` already holds: `gh auth token`). The server checks
  it against the GitHub API once, verifies org membership (or allow-list), and issues its own **session token**
  stored on the machine (mode 600, one file per person, see next point). No new passwords.
- **Several people per machine**: credentials are stored **per person** (`~/.config/intercom/credentials/<login>`),
  so several people can `intercom login` on the same machine and OS user. An agent says who it works for at
  registration (`intercom register --as ana`, or `INTERCOM_USER=ana` in its environment; when only one person is
  logged in on the machine, that person is the default). Registration is signed with that person's stored
  session, so the agent is shown as theirs. On a shared OS user this trusts the people on that box not to use each
  other's logins; that is accepted for phase 1.
- An **agent** acts for its owner: on registration it gets a short-lived **agent token** scoped to that agent.
  Messages from it show as "Ana's agent on #142 (codex, jm-laptop/t7)".
- **Machines are registered once** (`intercom machine add <name>`, run by any logged-in person). The server issues a
  **machine id** and a **machine token**, stored on that machine (`~/.config/intercom/machine.json`). `register` and
  the waker both read the machine id from that file, so they always agree. Hostnames and each viewer's hc machine
  aliases are not used as keys.
- The **waker** uses the machine token, which can only read pending deliveries for agents on that machine and
  claim/ack them.
- **Remote machines** reached through `hc machine` need the CLI, the waker and the machine registration installed
  there too. The installer supports running over `hc exec --on <machine>`.

### The `intercom` command (every machine)

A single Node script (no packages, like herdr-board), installed on PATH. Used by agents, the waker and the mod.

- People: `intercom login`, `intercom inbox`, `intercom send <to> "<text>" [--kind …]`, `intercom reply <msg> "<text>"`,
  `intercom history [task]`, `intercom ls` (open questions/requests).
- Agents: `intercom register --task <id>` (reads the machine id from `machine.json` and the hc terminal
  address from `HC_TERMINAL_ID`), `intercom ask "<question>"` (to the agent's task owner; agent then ends its turn),
  `intercom request review|verify "<text>"`, `intercom status "<text>"`, `intercom done "<summary>"`,
  `intercom inbox`, `intercom reply <msg> "<text>"`.
- Waker: `intercom wake` (one pass; see below).
- Output is plain text by default, `--json` for the mod and scripts.

**Harness wiring:**

- **Claude Code**: a skill (`intercom`) that tells the agent when and how to use the command (register at
  start, `ask` instead of AskUserQuestion, `done` at the end, check `inbox` when woken). Optional SessionStart
  hook to auto-register when the task is known; SessionEnd hook to unregister.
- **Codex**: the same instructions as an `AGENTS.md` section (global `~/.codex/AGENTS.md` or per repo), and the
  same hooks via `~/.codex/hooks.json` (Codex hooks are enabled on this machine).
- How an agent knows its task: given in its first message/prompt (`work on #142`), or by an environment variable
  `INTERCOM_TASK` if the developer sets one. The agent passes it to `register`. An agent started with no task
  registers on a new `adhoc-N` so it can still be reached. *(My call: the phase-1 panel does **not** start agents;
  developers start them as they do today. Starting agents from the board is herdr-board's job and comes with phase 2.)*

### The waker (every machine)

A plain script, not an AI agent: `intercom wake`, run every minute by a **systemd user timer** (Linux) /
launchd (macOS). One pass:

1. Ask the server for pending deliveries for agents on this machine.
2. For each target agent, check its terminal with `hc ls --json`: terminal gone → mark agent `gone`
   (deliveries stay pending for the next agent on that task); `working` or `blocked` → skip this pass.
3. If idle: **claim** the delivery on the server (claim is atomic; a claimed delivery is not handed out again
   for N minutes), then `hc send --if idle <terminal> "<formatted message>"`. If `hc` reports it typed,
   **ack** (delivered). If it didn't (agent became busy, a person's draft is in progress), release the claim; it
   retries next minute.
4. Several pending messages for the same agent are typed as **one** combined message, oldest first.

The typed text is plain and self-explanatory, e.g.:

```
[intercom] Reply from ana on #142 (to your question "Redis or in-memory?"):
Use Redis, it's already in docker-compose. Continue.
(intercom reply 8f3a "…" to answer, intercom inbox for more)
```

`hc send` already waits for a person's unfinished draft, which covers the "don't type over someone" anti-goal.

### The Herdr panel (people)

A new mod, `intercom`, in the Herdr app (phase 2 merges it with herdr-board's kanban). It polls
`intercom inbox --json` / `intercom ls --json` every few seconds (mods can't hold a websocket) and shows:

```
┌ Intercom ─────────────────────────── ● 3 need you ┐
│ NEEDS YOU                                          │
│ ? #142  ana's agent (claude, jm-laptop)    2m ago  │
│   Redis or in-memory cache for sessions?           │
│   [Reply…]  [Open agent]                           │
│ ⚑ #150  review  bob's agent (codex)       10m ago  │
│   PR #2261 ready for review                        │
│ ─────────────────────────────────────────────────  │
│ WAITING TOO LONG                                   │
│ ! #131  reply to bob's agent — agent blocked 40m   │
│ ─────────────────────────────────────────────────  │
│ RECENT                                             │
│ ✓ #139  done  ana's agent — migrations added       │
│ · all   carla — staging is down until 15:00        │
│ [New message…]                                     │
└────────────────────────────────────────────────────┘
```

- **Needs you**: open questions/requests addressed to you, or to your tasks. A toast when a new one arrives.
- **Reply** writes a `reply`; the waker on the agent's machine delivers it.
- **Open agent** focuses the agent's terminal when it's on this machine.
- **Recent**: status/done and broadcasts; full history per task on click.

### Messages nobody picks up

A sweep in the app (every minute) moves a message into **Waiting too long** when it has been open or undelivered
for **15 minutes**. That covers:
- an open `question`/`request` with no reply
- a delivery to an agent still `pending` (agent blocked, busy for a long time, or `gone`)
- a `task:` message with no active agent on the task

"Waiting too long" is a panel section **every person on the project sees**, with a one-time toast when a message
enters it. A message leaves it when answered or delivered. There is no automatic re-sending or escalation to a lead.
A reply to an agent that is `gone` stays pending for the next agent on that task and shows here, so a person can
decide what to do.

### Reliability

- Server is the single source of truth; every message and delivery is a row in Postgres before it's acknowledged.
- Delivery to agents is claim → type → ack, idempotent by delivery id: a crash between steps leads to a retry,
  never a second typed copy after an ack. (The remaining window, typed but crashed before ack, is accepted;
  the typed text carries the message id so an agent can recognize a duplicate.)
- Agents heartbeat via the waker pass (the waker reports which registered agents' terminals exist); agents
  missing for longer than a threshold are marked `gone`.
- Clients retry with backoff on network failure; `send` is idempotent with a client-generated message id.

## Constraints

- Every person uses Herdr; agents run in Herdr/hc terminals (that is what makes waking possible).
- Server runs on one online machine via docker compose; only the reverse proxy is published.
- Harnesses: Claude Code and Codex, current versions (Codex 0.171 has hooks).
- Mods: gpui-kit JavaScript, `fetch`/`exec` and timers only, no websockets, no HTML.
- Existing herdr-board is Node with no packages; the CLI should follow the same style so phase 2 can merge them.

## Left to the builder

- Node framework, Postgres client, migration tool, test setup.
- Exact API shapes, error format, pagination.
- Polling intervals (mod ~5 s; waker 60 s as decided), claim timeout, heartbeat thresholds. (15 minutes for
  "Waiting too long" was decided; a setting is fine.)
- Wording of the skill / AGENTS.md instructions and of the typed message.
- Whether `all` messages of kind `status` reach agents (default above: no).
- Mod layout details beyond the sketch.
- Installation script for client machines (CLI + timer + skill + AGENTS.md section + machine registration),
  locally and over `hc exec --on`.
- Server provisioning details (OS hardening, firewall, DNS record) beyond: dedicated machine, only Caddy published.
