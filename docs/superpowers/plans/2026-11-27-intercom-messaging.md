# Intercom Messaging (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A shared message server plus an `intercom` command, a per-machine waker and a Herdr panel, so people and Claude Code / Codex agents on different machines can ask, answer and notify each other, and idle agents are woken with their answers.

**Architecture:** One online machine runs docker compose: Caddy (the only published container, auto-HTTPS) → Node/TypeScript app (HTTP API + websocket) → Postgres. Every team machine has one no-package Node script, `intercom`, used by people, agents, the per-minute waker (systemd user timer / launchd) and the Herdr mod. The waker types pending messages into idle agents' hc terminals with `hc send --if idle`.

**Tech Stack:** Server: Node 24 running `.ts` directly (native type stripping, erasable syntax only: no `enum`, no `namespace`, no parameter properties), `pg`, `ws`, `node:test`. DB: Postgres 17. Proxy: Caddy 2. Client: Node ≥ 18, standard library only. Panel: Herdr mod (gpui-kit JS).

**Spec:** `docs/superpowers/specs/2026-11-27-intercom-messaging-design.md` (read it before any task).

## Global Constraints

- Only the `caddy` service publishes ports (80, 443). `app` and `postgres` have no `ports:` and sit on an internal network.
- Client script `cli/intercom.mjs` is a single file, Node standard library only (same style as herdr-board).
- Server dependencies are limited to `pg` and `ws` (plus nothing at runtime beyond Node).
- Message kinds: `question`, `request` (subkind `review` | `verify`), `status` (subkind `done` allowed), `reply`.
- Addresses: `task:<id>`, `person:<login>`, `all`. Task ids: `owner/repo#N` (shown as `#N` when `owner/repo` equals `INTERCOM_DEFAULT_REPO`) or `adhoc-N`.
- Agents receive `all` messages only when kind is `question` or `request`.
- "Waiting too long" threshold: 15 minutes (env `INTERCOM_STALE_MINUTES`, default `15`).
- Waker runs every 60 s. Agent marked `gone` when its machine has not reported it for 10 minutes (`INTERCOM_AGENT_GONE_MINUTES`, default `10`). Claim lease: 2 minutes.
- Login uses the GitHub token from `gh auth token`; no GitHub OAuth app. Membership: `INTERCOM_GITHUB_ORG` member, or login listed in `INTERCOM_ALLOWED_USERS` (comma-separated). At least one must be set or the app refuses to start.
- Client files live in `INTERCOM_HOME` (default `~/.config/intercom`), all written mode 600: `config.json`, `credentials/<login>.json`, `machine.json`, `agents/<terminal>.json`.
- Installing must **merge** into existing `~/.claude/settings.json` and `~/.codex/hooks.json` hooks (herdr's SessionStart hooks are already there) and never replace them.
- Commit messages carry no attribution lines.

## Review Focus

1. **Terminal address reused by a new program** (agent ended, `t7` now runs a shell or another agent) → the waker must not type into it. Pinned by the terminal-label check in Task 9 (`wake skips terminal whose intercom.agent label differs`).
2. **Agent goes away with an undelivered reply** → the reply must reach the next agent that registers on the task, not vanish. Pinned in Task 4 (`register binds unbound task deliveries`) and Task 5 (`gone agent's pending deliveries become unbound`).
3. **Network drop while sending** → retrying `intercom send` must not create two messages. Pinned in Task 4 (`same clientId returns existing message`) and Task 7 (CLI reuses clientId across retries).
4. **Two agents racing to answer / two wakers or overlapping waker runs** → one claim wins, nothing typed twice. Pinned in Task 5 (`concurrent claim: only one succeeds`).
5. **Installer run twice or on a machine with existing hooks** → no duplicated hooks, herdr hooks preserved. Pinned in Task 10 (`install is idempotent and keeps existing hooks`).

---

## File Structure

```
server/
  package.json                 scripts: start, test; deps pg, ws
  Dockerfile
  migrations/001_init.sql
  src/config.ts                env → Config
  src/db.ts                    pool, migrate(), tx()
  src/http.ts                  tiny router, JSON helpers, auth middleware, error format
  src/auth.ts                  GitHub check, token issue/verify (person/agent/machine)
  src/tasks.ts                 task id parsing/normalising, adhoc ids
  src/agents.ts                register, heartbeat, unregister, gone handling
  src/messages.ts              send (routing → deliveries), reply/close, read queries
  src/deliveries.ts            inbox, claim/ack/release, machine report
  src/overview.ts              needsYou / waiting / recent
  src/sweep.ts                 periodic: mark agents gone
  src/ws.ts                    websocket push of new deliveries
  src/app.ts                   buildApp(config) → { server, close }
  src/main.ts                  entry: migrate, listen, start sweep
  test/helpers.ts              test DB reset, fake GitHub, startTestApp()
  test/*.test.ts
deploy/
  compose.yml  Caddyfile  .env.example  backup.sh  README.md
cli/
  intercom.mjs
  test/helpers.mjs             start server, temp INTERCOM_HOME, fake hc on PATH
  test/fake-hc.mjs
  test/*.test.mjs
integrations/
  claude/skill/SKILL.md
  codex/AGENTS.intercom.md
  systemd/intercom-wake.service  systemd/intercom-wake.timer
  launchd/pro.intercom.wake.plist
  install.sh
  test/install.test.sh
mod/intercom/
  mod.json  main.js
```

## API Contract (all tasks use this)

Base `/api/v1`. JSON bodies. Auth: `Authorization: Bearer <token>`. Token prefixes: person `icp_`, agent `ica_`, machine `icm_`. Server stores only SHA-256 of tokens. Errors: HTTP status + `{ "error": { "code": string, "message": string } }`; codes used: `unauthorized`, `forbidden`, `not_found`, `bad_request`, `conflict`, `ambiguous`.

Message JSON (`Msg`):
```json
{ "id": "uuid", "short": "8f3a1c2e", "clientId": "string|null",
  "from": { "kind": "person|agent", "login": "ana", "agentId": "uuid|null",
            "harness": "claude-code|codex|null", "machine": "jm-laptop|null", "machineId": "uuid|null", "terminal": "t7|null",
            "label": "ana's agent on #142 (codex, jm-laptop/t7)" },
  "to": "task:#142", "kind": "question", "subkind": null, "body": "…",
  "task": "#142|null", "replyTo": "uuid|null",
  "createdAt": "ISO", "closedAt": "ISO|null", "closedBy": "login|null" }
```
`from.label` for a person is the login. Task ids in responses use the short form when possible.

| Method & path | Token | Body / query | Returns |
|---|---|---|---|
| `POST /login` | none | `{ githubToken }` | `{ login, token }` (person, 90-day expiry) |
| `GET /me` | any | | `{ kind, login, agentId?, machineId? }` |
| `POST /machines` | person | `{ name }` | `{ id, name, token }` (machine token, no expiry) |
| `GET /machines/:id/agents` | machine | | `{ agents: [{ id, terminal, harness }] }` active agents on it |
| `POST /machines/:id/report` | machine | `{ seen: [{ agentId, status }], gone: [agentId] }` | `{ deliveries: [{ agentId, terminal, items: [{ deliveryId, msg: Msg, inReplyTo: Msg|null }] }] }` for seen agents with `status == "idle"`, items oldest first, excluding claimed |
| `POST /tasks` | person/agent | `{}` | `{ id: "adhoc-N" }` |
| `POST /agents` | person | `{ task, machineId, terminal, harness }` | `{ id, token, task }` (agent token, 24 h sliding expiry) |
| `DELETE /agents/:id` | agent | | `204` |
| `POST /messages` | person/agent | `{ clientId, to?, kind, subkind?, body, task?, replyTo? }` | `201 Msg` (`200 Msg` if clientId already used by this sender) |
| `GET /messages/:idOrShort` | person/agent | | `Msg`; `ambiguous`/`not_found` |
| `GET /messages?task=&since=&limit=` | person | | `{ messages: [Msg] }` newest first, limit ≤ 200 default 50 |
| `GET /inbox` | person/agent | | `{ items: [{ deliveryId, msg: Msg }] }` caller's not-yet-read/delivered |
| `POST /deliveries/claim` | machine | `{ ids }` | `{ claimed: [id] }` |
| `POST /deliveries/ack` | machine | `{ ids }` | `204` |
| `POST /deliveries/release` | machine | `{ ids }` | `204` |
| `POST /deliveries/read` | person/agent | `{ ids }` | `204` |
| `GET /overview` | person | | `{ needsYou: [Msg], waiting: [{ msg: Msg, reason }], recent: [Msg] }` |
| `GET /ws` | person/agent | upgrade | frames `{ "type": "delivery", "item": { deliveryId, msg } }` |

Defaults when an agent sends without `to`: `to = person:<owner>`, `task = <agent's task>`. A `reply` without `to` goes to the original sender (see Task 4).

---

### Task 1: Server skeleton, database, test harness

**Files:**
- Create: `server/package.json`, `server/src/config.ts`, `server/src/db.ts`, `server/src/http.ts`, `server/src/app.ts`, `server/src/main.ts`, `server/migrations/001_init.sql`, `server/test/helpers.ts`, `server/test/app.test.ts`, `.gitignore`

**Interfaces:**
- Produces:
  - `loadConfig(env: Record<string,string|undefined>): Config` with `{ databaseUrl, port (default 8080), githubApiUrl (env `INTERCOM_GITHUB_API_URL`, default https://api.github.com), githubOrg|null, allowedUsers: string[], defaultRepo|null, staleMinutes, agentGoneMinutes }`; throws if neither org nor allowed users.
  - `createDb(url): Db` with `query(sql, params)`, `tx<T>(fn: (c) => Promise<T>): Promise<T>`, `migrate(): Promise<void>` (applies `migrations/*.sql` in name order, tracked in `schema_migrations`), `close()`.
  - `Router` in `http.ts`: `route(method, pattern, handler)` with `:param` segments; `handler(req: Req) => Promise<{ status, body? }>`; `Req = { params, query, body, auth: Auth|null }`; `HttpError(status, code, message)`.
  - `buildApp(config, deps?: { db?, fetch? }): Promise<{ server: http.Server, db: Db, close(): Promise<void> }>`.
  - Test helpers: `startTestApp(overrides?): Promise<{ url, db, close, github: FakeGithub }>`; `resetDb(db)` truncates all tables; `FakeGithub.addUser(token, login, { member: boolean })`.

Schema (`001_init.sql`): tables
- `persons(login PK, created_at)`
- `tokens(hash PK, kind CHECK in ('person','agent','machine'), login, agent_id NULL, machine_id NULL, expires_at NULL, last_used_at)`
- `machines(id uuid PK, name, created_by, created_at)`
- `tasks(id text PK, created_at)` ; `adhoc_seq` sequence
- `agents(id uuid PK, owner, task REFERENCES tasks, machine_id REFERENCES machines, terminal, harness, state CHECK in ('active','gone'), registered_at, last_seen_at)`
- `messages(id uuid PK, client_id, sender_login, sender_agent_id NULL, to_addr, kind, subkind NULL, body, task NULL, reply_to NULL, created_at, closed_at NULL, closed_by NULL, UNIQUE(sender_login, sender_agent_id, client_id))` (use `NULLS NOT DISTINCT`)
- `deliveries(id uuid PK, message_id, recipient_login NULL, recipient_agent_id NULL, recipient_task NULL, state CHECK in ('pending','delivered','read'), claimed_until NULL, created_at, delivered_at NULL)`; a person delivery has `recipient_login`; an agent delivery has `recipient_task` and `recipient_agent_id` (NULL = unbound, waiting for an agent on that task).

- [ ] **Step 1: Start a test Postgres and write the failing test** `server/test/app.test.ts`: `GET /api/v1/health` returns `200 { ok: true }`; unknown route returns `404` with `error.code == "not_found"`; `loadConfig({DATABASE_URL:'x'})` throws mentioning `INTERCOM_GITHUB_ORG`.
  Test DB: `docker run -d --name intercom-testdb -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:17-alpine`; helpers read `TEST_DATABASE_URL` default `postgres://postgres:test@localhost:55432/postgres`.
- [ ] **Step 2: Run** `cd server && npm test` → FAIL (modules missing).
- [ ] **Step 3: Implement** config, db (with `pg` Pool), router, `buildApp` with `/health`, migration file, helpers. `npm test` = `node --test --test-concurrency=1 test/`.
- [ ] **Step 4: Run** `npm test` → PASS. Also `node -e "import('./src/db.ts')"` loads (confirms type stripping works).
- [ ] **Step 5: Commit** `feat(server): skeleton, schema, test harness`.

### Task 2: Logins and machines

**Files:**
- Create: `server/src/auth.ts`, `server/test/auth.test.ts`
- Modify: `server/src/app.ts` (routes `/login`, `/me`, `/machines`), `server/src/http.ts` (auth middleware)

**Interfaces:**
- Consumes: Task 1 `Db`, `Router`, `Config`, `FakeGithub`.
- Produces: `issueToken(db, kind, { login, agentId?, machineId?, ttlHours? }): Promise<string>`; `authenticate(db, header): Promise<Auth|null>` with `Auth = { kind: 'person'|'agent'|'machine', login, agentId?, machineId? }` (agent tokens: refreshes `expires_at = now()+24h` on use); `requireAuth(req, ...kinds): Auth` throws 401/403.

- [ ] **Step 1: Failing tests** in `auth.test.ts`:
  - `login with member GitHub token returns icp_ token` (org mode: fake `GET /user` → `{login:'ana'}`, `GET /orgs/acme/members/ana` → 204).
  - `login of non-member is 403 forbidden`; `allowed-users mode accepts listed login without org call`.
  - `invalid GitHub token is 401`.
  - `GET /me with person token returns {kind:'person', login:'ana'}`; `expired or unknown token is 401`.
  - `POST /machines returns icm_ token; GET /me with it returns kind machine and machineId`.
  - `machine token cannot POST /messages (403)`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** using `config.githubApiUrl` and injected `fetch`; tokens are `prefix + base64url(32 random bytes)`, stored as sha256 hex.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(server): GitHub-token login, sessions, machine registration`.

### Task 3: Tasks and agent registration

**Files:**
- Create: `server/src/tasks.ts`, `server/src/agents.ts`, `server/test/agents.test.ts`
- Modify: `server/src/app.ts`

**Interfaces:**
- Consumes: Task 2 `requireAuth`, `issueToken`.
- Produces:
  - `normalizeTask(input: string, defaultRepo: string|null): string` — `#142` → `<defaultRepo>#142` (bad_request if no default repo), `owner/repo#142` unchanged, `adhoc-7` unchanged, anything else bad_request. `displayTask(id, defaultRepo): string` (inverse short form).
  - `ensureTask(c, id)`; `createAdhoc(c): Promise<string>` (`adhoc-` + nextval).
  - `registerAgent(db, auth, { task, machineId, terminal, harness }): Promise<{ id, token, task }>` — upserts task; marks any other **active** agent with the same `(machine_id, terminal)` as gone first (terminal reuse); binds unbound deliveries (Task 4 creates them; until then the bind is a no-op UPDATE).
  - `markGone(c, agentIds: string[])` — sets `state='gone'` and unbinds their `pending` deliveries (`recipient_agent_id = NULL`, `claimed_until = NULL`).
  - `watchers(c, task): Promise<string[]>` — distinct owners of all agents ever registered on the task.

- [ ] **Step 1: Failing tests:**
  - `normalizeTask` table: `('#142','acme/api')→'acme/api#142'`, `('acme/web#3',null)→'acme/web#3'`, `('adhoc-7',null)→'adhoc-7'`, `('#142',null)` throws, `('hello',…)` throws; `displayTask('acme/api#142','acme/api')→'#142'`.
  - `POST /tasks returns adhoc-1 then adhoc-2`.
  - `POST /agents with person token returns ica_ token and task in short form`; harness not in `claude-code|codex` → 400; unknown machineId → 404.
  - `registering on same machine+terminal marks previous agent gone`.
  - `DELETE /agents/:id with that agent's token → 204 and state gone`; with another agent's token → 403.
  - `watchers returns both owners when ana and bob registered agents on #142`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(server): tasks and agent registration`.

### Task 4: Sending messages and routing

**Files:**
- Create: `server/src/messages.ts`, `server/test/messages.test.ts`
- Modify: `server/src/app.ts`, `server/src/agents.ts` (bind on register)

**Interfaces:**
- Consumes: Task 3 `normalizeTask`, `watchers`, `markGone`.
- Produces: `sendMessage(db, auth, input): Promise<{ msg: Msg, created: boolean }>`; `toMsg(row, defaultRepo): Msg`; `getMessage(db, idOrShort): Msg` (short = first 8 hex of uuid without dashes, prefix ≥ 4 chars accepted; `ambiguous` 409 if several); `listMessages(db, { task?, since?, limit })`.

Routing (one transaction; creates `deliveries` rows; never a delivery to the sender itself):
- `to = task:T` → one agent delivery per **active** agent on T (bound), or one **unbound** agent delivery on T if none active; plus person deliveries to `watchers(T)`.
- `to = person:L` → person delivery to L (L must exist in `persons`, else 404).
- `to = all` → person deliveries to every person; if kind ∈ {question, request} also one bound delivery per active agent (any task).
- `kind = reply`: requires `replyTo`; if `to` omitted, target = original sender: agent sender → agent delivery to that agent if active, else unbound on the original message's task; person sender → person delivery. If the replied-to message is `question`/`request` and open, set `closed_at`, `closed_by`.
- Agent sender without `to` → `to = person:<owner>`, `task` defaults to the agent's task.
- `clientId` required; repeat from the same sender returns the existing message with `created=false` and creates no deliveries.
- Validation: kind/subkind pairs per Global Constraints; body non-empty, ≤ 20 000 chars.

- [ ] **Step 1: Failing tests:**
  - `agent question without to goes to its owner with task set` (delivery for ana; `msg.to == 'person:ana'`, `msg.task == '#142'`).
  - `task message reaches both active agents and both watchers`.
  - `task message with no active agent is unbound; register binds unbound task deliveries` (register a new agent on the task afterwards → delivery's `recipient_agent_id` = new agent).
  - `all status reaches persons only; all question also reaches active agents`.
  - `reply closes open question; second reply does not change closedBy`.
  - `reply to agent that is gone becomes unbound on the question's task`.
  - `same clientId returns existing message` (status 200, one message row, deliveries unchanged).
  - `GET /messages/<short> resolves; 4-char prefix shared by two messages → 409 ambiguous`.
  - `body over 20000 chars → 400`; `request with subkind 'deploy' → 400`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(server): messages, routing, replies`.

### Task 5: Inbox, waker report, claim/ack

**Files:**
- Create: `server/src/deliveries.ts`, `server/src/sweep.ts`, `server/test/deliveries.test.ts`
- Modify: `server/src/app.ts`, `server/src/main.ts` (start sweep every 60 s)

**Interfaces:**
- Consumes: Task 3 `markGone`; Task 4 `toMsg`.
- Produces: `inbox(db, auth)`; `machineAgents(db, machineId)`; `machineReport(db, machineId, { seen, gone })` (updates `last_seen_at` for seen, `markGone(gone)`, returns grouped idle deliveries with `inReplyTo` filled for replies); `claim(db, machineId, ids)` (atomic `UPDATE … WHERE state='pending' AND (claimed_until IS NULL OR claimed_until < now()) AND agent belongs to machine RETURNING id`, lease 2 min); `ack`, `release`, `markRead(db, auth, ids)`; `sweepOnce(db, config)` marks active agents with `last_seen_at < now() - agentGoneMinutes` gone.
- Person inbox = person deliveries in `pending`; reading sets `read`. Agent inbox = its bound deliveries in `pending` or `delivered` not yet `read` (agents call `inbox` after being woken and then `read`).

- [ ] **Step 1: Failing tests:**
  - `report returns idle agent's pending items oldest first; working agent's are withheld`.
  - `claimed items are not returned again until lease expires` (set `claimed_until` in the past → returned again).
  - `concurrent claim: only one succeeds` (two `claim` calls in parallel on same ids → union of `claimed` has each id once).
  - `ack sets delivered; acked items never returned by report`.
  - `release makes items claimable immediately`.
  - `machine cannot claim deliveries of another machine's agent` (claimed empty).
  - `gone agent's pending deliveries become unbound` (via report `gone`, and via `sweepOnce` after `last_seen_at` set 11 min ago).
  - `person inbox lists pending; read removes them`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(server): inbox, waker report, delivery claims`.

### Task 6: Overview, waiting too long, websocket

**Files:**
- Create: `server/src/overview.ts`, `server/src/ws.ts`, `server/test/overview.test.ts`
- Modify: `server/src/app.ts`, `server/src/messages.ts` (emit to ws after commit)

**Interfaces:**
- Consumes: Task 4/5 functions.
- Produces: `overview(db, auth, config): { needsYou, waiting, recent }`; `attachWs(server, db): { notify(delivery) }`.
  - `needsYou`: open `question`/`request` messages with a person delivery to the caller (any state), oldest first.
  - `waiting` (all persons, computed at query time, threshold `staleMinutes`): open question/request older than threshold → `reason: "no answer for Nm"`; message with an agent delivery not `delivered` older than threshold → `"not delivered: agent busy or blocked"` if bound to an active agent, `"no agent on <task>"` if unbound. One entry per message, first matching reason in that order.
  - `recent`: latest 50 messages that are `status` or sent `to all`, newest first.

- [ ] **Step 1: Failing tests:** `needsYou lists open question for ana, not after reply`; `waiting shows 16-minute-old unanswered question with reason 'no answer for 16m'` (insert with backdated `created_at`); `waiting shows unbound task reply as 'no agent on #142'`; `delivered item leaves waiting`; `recent excludes questions`; `ws client authenticated as ana receives delivery frame for message to person:ana` (use `ws` client in test).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS (whole suite).
- [ ] **Step 5: Commit** `feat(server): overview, waiting-too-long, websocket push`.

### Task 7: Deployment (docker compose)

**Files:**
- Create: `server/Dockerfile`, `deploy/compose.yml`, `deploy/Caddyfile`, `deploy/.env.example`, `deploy/backup.sh`, `deploy/README.md`

Decisions: services `caddy` (`caddy:2-alpine`, ports `80:80`, `443:443`, volumes `caddy_data`, `caddy_config`, networks `public` + `internal`), `app` (build `../server`, `node:24-alpine`, runs migrations then listens on 8080, `internal` only, `restart: unless-stopped`, healthcheck `/api/v1/health`), `postgres` (`postgres:17-alpine`, volume `pgdata`, `internal` only, network `internal: true`), `backup` (`postgres:17-alpine`, loop: `pg_dump` nightly at 02:00 into volume `backups`, keep 14 files). Caddyfile: `{$INTERCOM_DOMAIN} { reverse_proxy app:8080 }` (websocket passes through). `.env.example` lists `INTERCOM_DOMAIN, POSTGRES_PASSWORD, INTERCOM_GITHUB_ORG, INTERCOM_ALLOWED_USERS, INTERCOM_DEFAULT_REPO, INTERCOM_STALE_MINUTES, INTERCOM_AGENT_GONE_MINUTES`. README: provisioning (DNS A record, firewall only 22/80/443), `docker compose up -d`, restore from backup, upgrade.

- [ ] **Step 1: Verify exposure rule:** `cd deploy && cp .env.example .env && docker compose config --format json | jq '[.services | to_entries[] | select(.value.ports) | .key]'` → `["caddy"]`.
- [ ] **Step 2: Local smoke:** set `INTERCOM_DOMAIN=localhost`, `docker compose up -d --build`, then `curl -sk https://localhost/api/v1/health` → `{"ok":true}`; `nc -z localhost 5432` and `nc -z localhost 8080` both fail (not published).
- [ ] **Step 3: Backup smoke:** `docker compose exec backup /backup.sh once && docker compose exec backup ls /backups` → one `.sql.gz`.
- [ ] **Step 4:** `docker compose down -v`. **Commit** `feat(deploy): compose with caddy as the only public service`.

### Task 8: CLI for people

**Files:**
- Create: `cli/intercom.mjs`, `cli/test/helpers.mjs`, `cli/test/people.test.mjs`

**Interfaces:**
- Consumes: API Contract; `startTestApp` from `server/test/helpers.ts` (tests import it; Node 24 strips types).
- Produces (commands; every command accepts `--json`; exit 0 ok, 1 usage/API error with the server message on stderr, 2 network unreachable after retries):
  - `intercom setup <server-url>` → writes `config.json { server }`.
  - `intercom login [--token T]` → token from `--token`, else `gh auth token`; saves `credentials/<login>.json { login, token }`.
  - `intercom machine add <name>` → `machine.json { id, name, token }`; refuses if exists unless `--force`.
  - `intercom send <to> <text> [--kind k] [--sub s] [--task t]` (`to` accepts `#142`, `adhoc-3`, `owner/repo#1`, `@ana`, `all`; default kind `status`).
  - `intercom reply <msg> <text>`, `intercom inbox`, `intercom read <deliveryId…>`, `intercom ls` (= `/overview`), `intercom history [task]`.
  - `intercom me` → server, logged-in people, machine `{id,name}` if registered, and this terminal's agent registration if `agents/$HC_TERMINAL_ID.json` exists (`--json`: `{ server, people, machine, agent }`).
  - Identity choice for person commands: `--as <login>`, else `INTERCOM_USER`, else the only file in `credentials/`, else error `several people are logged in here: use --as <login>`.
  - HTTP helper `api(method, path, body, token)`: 3 retries with 0.5/1/2 s backoff on network errors and 5xx; a `send`/`reply`/`ask` generates one `clientId` (uuid) before the first attempt and reuses it on retries.
  - Plain-text rendering: one line per message, `<short> <task|to> <kind> <from.label> <age> — <first line of body>`.

- [ ] **Step 1: Failing tests** (`INTERCOM_HOME` temp dir per test, server from `startTestApp`, `--token` with fake GitHub):
  - `login writes credentials file mode 600`.
  - `two logins then send without --as fails with several people message; with --as works`.
  - `send '#142' creates a task message`; `send @ana` → `to person:ana`.
  - `send retried after first attempt times out creates one message` (test server hook drops the first response after commit).
  - `ls --json returns needsYou/waiting/recent`.
  - `unreachable server exits 2`.
- [ ] **Step 2: Run** `node --test cli/test/` → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(cli): setup, login, machine add, send, reply, inbox, ls, history`.

### Task 9: CLI for agents, and the waker

**Files:**
- Modify: `cli/intercom.mjs`
- Create: `cli/test/fake-hc.mjs`, `cli/test/agent.test.mjs`, `cli/test/wake.test.mjs`

**Interfaces:**
- Consumes: Task 8 helpers; API Contract.
- Produces:
  - `intercom register [--task T] [--as L] [--harness h]` — terminal from `HC_TERMINAL_ID` (error if unset: `not inside an hc terminal`); task from `--task`, else `INTERCOM_TASK`, else `POST /tasks` (adhoc); harness from `--harness`, else `hc ls --json` entry `agent` for this terminal; saves `agents/<terminal>.json { agentId, token, task, owner }`; then `hc label <terminal> intercom.agent=<agentId>`. Prints `registered as <label>`. `--quiet`: no output and exit 0 on any failure (used by hooks).
  - Agent commands read `agents/$HC_TERMINAL_ID.json`: `ask <text>` (kind question), `request review|verify <text>`, `status <text>`, `done <text>` (status/done), `inbox`, `read`, `reply`, `unregister` (DELETE, removes file and label; `--quiet` never fails). `ask` prints `Question sent (<short>). End your turn now; the answer will be typed here.`
  - `intercom wake` (one pass, machine token):
    1. `GET /machines/:id/agents`.
    2. `hc ls --json` → status by address; for each agent: terminal missing → gone; else `hc get <t> --json` → `labels["intercom.agent"]` ≠ agentId → gone; else seen with `status`.
    3. `POST /machines/:id/report`; for each agent group: `claim` ids → `hc send --if idle <terminal> <text>` with the claimed items combined → exit 0: `ack`; non-zero: `release`.
    4. Never throws on one agent's failure; logs one line per agent to stderr; exit 0 unless the server is unreachable (exit 2).
  - Typed text format (`formatDelivery(items) → string`), one block per item, oldest first:
    ```
    [intercom] Reply from ana on #142 (to your question "Redis or in-memory?") [msg 8f3a1c2e]:
    Use Redis, it's already in docker-compose. Continue.
    ```
    Non-reply: `[intercom] <Kind> from <from.label> on <task|all> [msg <short>]:` then body. Footer once: `(answer with: intercom reply <short> "…"; more: intercom inbox)`.
  - `fake-hc.mjs`: reads/writes a JSON state file (`FAKE_HC_STATE`) with terminals `{address, agent, status, labels}`; supports `ls --json`, `get <t> --json`, `label <t> k=v`, `send --if idle <t> <text>` (exit 1 when status ≠ idle; appends sends to state). Tests put a `hc` shim first on `PATH`.

- [ ] **Step 1: Failing tests:**
  - `register outside hc terminal fails with 'not inside an hc terminal'`.
  - `register without task creates adhoc and labels terminal`.
  - `ask from agent shows in owner's ls needsYou`.
  - `wake types reply into idle agent and acks; second wake types nothing`.
  - `wake leaves working agent's message pending and types it once agent is idle`.
  - `wake combines two pending messages into one send, oldest first`.
  - `wake skips terminal whose intercom.agent label differs` (and server marks agent gone; message becomes unbound).
  - `wake marks agent gone when terminal missing`.
  - `hc send failure releases claim; next wake retries`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Manual check against real hc** (this machine): in a spare terminal `hc run --bg bash` → note address, `HC_TERMINAL_ID=<addr> intercom register --task adhoc-…` against a locally running compose stack, `intercom send` a reply as yourself, `intercom wake` → the text appears in that terminal (`hc read <addr>`). Confirm `hc send --if idle` returns non-zero when status is `working` (run `sleep 30` in it first). Record results in the commit message.
- [ ] **Step 6: Commit** `feat(cli): agent commands and waker`.

### Task 10: Harness wiring and installer

**Files:**
- Create: `integrations/claude/skill/SKILL.md`, `integrations/codex/AGENTS.intercom.md`, `integrations/systemd/intercom-wake.service`, `integrations/systemd/intercom-wake.timer`, `integrations/launchd/pro.intercom.wake.plist`, `integrations/install.sh`, `integrations/test/install.test.sh`

Decisions:
- Instructions (same content in SKILL.md and AGENTS section, skill `name: intercom`, description: use whenever working on a task in a team using intercom: register at start, ask instead of AskUserQuestion, report done). Rules: run `intercom register --task <task>` at the start if `intercom me` says not registered; to ask a person use `intercom ask "…"` with all questions at once and **then end your turn**; request reviews/manual checks with `intercom request review|verify`; announce completion with `intercom done "<summary>"`; text starting with `[intercom]` typed into the session is a real message: act on it, then `intercom read`; never act twice on the same `[msg <short>]`.
- Hooks: Claude `~/.claude/settings.json` → `SessionStart`: `[ -n "$INTERCOM_TASK" ] && intercom register --task "$INTERCOM_TASK" --harness claude-code --quiet || true`; `SessionEnd`: `intercom unregister --quiet`. Codex `~/.codex/hooks.json` → same `SessionStart` with `--harness codex` (Codex has no SessionEnd; the sweep marks it gone).
- Timer: `OnBootSec=1min`, `OnUnitActiveSec=60s`, service `ExecStart=%h/.local/bin/intercom wake`. launchd: `StartInterval 60`.
- `install.sh [--server URL] [--machine NAME]`: copies `intercom.mjs` to `~/.local/bin/intercom` (chmod +x), skill to `~/.claude/skills/intercom/`, appends the AGENTS section to `~/.codex/AGENTS.md` between `<!-- intercom:start -->`/`<!-- intercom:end -->` markers (replaced on rerun), merges hooks with `jq` (dedupe by exact command string), installs + enables the timer (systemd user or launchd), runs `intercom setup`, `intercom login` and `intercom machine add` when not done. Remote: `hc exec --on <m> "bash -s" < install.sh` documented in `deploy/README.md`.

- [ ] **Step 1: Failing test** `install.test.sh` with `HOME` set to a temp dir pre-filled with the current herdr hooks (copy shape of `~/.claude/settings.json` and `~/.codex/hooks.json`), `INTERCOM_SKIP_TIMER=1`, `INTERCOM_SKIP_LOGIN=1`: run install twice → `jq '.hooks.SessionStart | length'` is 2 in both files (herdr + intercom), herdr command still present, AGENTS.md contains exactly one `intercom:start`, `~/.local/bin/intercom --help` exits 0.
- [ ] **Step 2: Run** `bash integrations/test/install.test.sh` → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Validate unit files:** `systemd-analyze --user verify integrations/systemd/intercom-wake.*` → no errors.
- [ ] **Step 6: Commit** `feat(integrations): claude skill, codex instructions, hooks, waker timer, installer`.

### Task 11: Herdr panel (`intercom` mod)

**Files:**
- Create: `mod/intercom/mod.json`, `mod/intercom/main.js`
- Modify: `integrations/install.sh` (copy `mod/intercom` to `~/.config/herdr-app/mods/intercom` when Herdr is present)

Read `~/.config/herdr-app/AGENTS.md` and `herdr.d.ts` first; use herdr-board's `mods/herdr-board/main.js` as a reference for `exec`, timers and forms.

Decisions: data only via `exec("intercom", ["ls","--json"])` every 5 s and `exec("intercom", ["reply", short, text])` / `["send", to, text, "--kind", kind]`; sections and row format as in the spec sketch (Needs you, Waiting too long, Recent, New message); header shows the Needs-you count; toast (app toast command) when a Needs-you or Waiting id appears that is not in `localStorage` seen ids; **Open agent** focuses the agent's terminal when `from.machine` equals this machine's `machine.json` name (read once via `exec("intercom", ["me","--json"])`), otherwise the button is hidden; an `exec` failure shows a one-line error row with the stderr text instead of clearing the list.

- [ ] **Step 1:** `herdr-app check mod/intercom` → passes.
- [ ] **Step 2: In the app:** install the mod, with a local stack + a registered test agent: an `intercom ask` appears in Needs you within 5 s with a toast; Reply → `intercom wake` types it into the agent; the row leaves Needs you; stop the server → error row shown, list kept.
- [ ] **Step 3: Commit** `feat(mod): intercom panel for Herdr`.

### Task 12: End-to-end check across two "machines"

**Files:**
- Create: `e2e/run.sh`, `e2e/README.md`

Decisions: uses the compose stack from Task 7 (`INTERCOM_DOMAIN=localhost`, `INTERCOM_ALLOWED_USERS=ana,bob`, app pointed at a fake GitHub container or `GITHUB_API_URL` to a tiny stub service in the e2e compose override) and two `INTERCOM_HOME` dirs (`machine-a` for ana with a real hc terminal running `bash`, `machine-b` for bob), real `hc`.

- [ ] **Step 1: Write** `run.sh`: ana registers machine-a and an agent on `adhoc-N` in a real hc terminal; agent `ask`s; assert the question is in ana's `ls --json` `needsYou` and not in bob's; ana replies; `intercom wake` for machine-a; assert `hc read <t>` contains `[intercom] Reply from ana`; bob sends `all` question → agent receives on next wake; agent `done` → appears in `recent`.
- [ ] **Step 2: Run** `bash e2e/run.sh` → prints `E2E OK`.
- [ ] **Step 3: Commit** `test: end-to-end messaging across two machines`.
