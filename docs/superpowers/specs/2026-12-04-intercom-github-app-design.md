# Intercom — GitHub App authentication for project sync

Date: 2026-12-04 · Status: approved · Builds on phase 2 (`2026-12-04-intercom-github-sync-design.md`, merged)

## Why

Phase 2 makes the server act on GitHub (read the project, write Status, labels, comments and issue bodies) as a
**bot user with a classic token**. That is the only option for a project owned by a personal account, but for a
customer whose project belongs to a GitHub **organization** (first one: syncroPro, server `intercom.syncro.pro`) a
**GitHub App** is better:

- no extra GitHub user to create, license and keep the password of;
- permissions are exact (issues and projects only) instead of a classic token's broad `repo` scope;
- tokens are short-lived (1 hour) and minted from a private key the customer holds;
- actions show on GitHub as `<app-name>[bot]`;
- it is the base for webhooks later.

The customer must have it working before the syncroPro deployment.

## Goals

1. The server can authenticate to GitHub as a GitHub App installation, for every GitHub read and write the sync does.
2. The classic bot token keeps working (personal-account projects, such as binaryversion #3, need it).
3. A deployer can check, before and after start, that the App (or token) can see the project and that the project's
   Status field has the options intercom needs.
4. A syncroPro admin can set it up from the deploy guide alone.

## Non-goals

- Logging people in with the App (developers keep logging in with their own `gh` token, checked against the org).
- Webhooks (the 30 s poller stays; webhooks are a later feature).
- A public, binaryversion-owned App shared by customers. **Each customer creates its own App** in its own
  organization; its private key never leaves the customer's server.
- An App manifest / one-click App creation flow (possible later).

## Decisions made with the user

| Topic | Decision |
|---|---|
| App scope | Server work only: installation tokens replace the bot token for all sync reads and writes. |
| Webhooks | Later. Polling stays. |
| Bot token | Kept. Exactly one of App or bot token is configured. |
| App owner | Each customer creates its own App in its own organization. |

## Design

### Configuration

Sync is on when the project is configured and exactly one credential is:

| Variable | Bot-token mode | App mode |
|---|---|---|
| `INTERCOM_GITHUB_PROJECT_OWNER`, `INTERCOM_GITHUB_PROJECT_NUMBER` | required | required |
| `INTERCOM_GITHUB_BOT_TOKEN` | required | must be empty |
| `INTERCOM_GITHUB_APP_ID` | empty | required (numeric App ID or the App's client ID) |
| `INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE` | empty | required: path to the App's `.pem` |
| `INTERCOM_GITHUB_APP_INSTALLATION_ID` | empty | optional: found from the project owner when empty |

- Both credentials set, an App variable without the other, or project variables without a credential → the server
  refuses to start with a message naming the variables. None set → sync off, exactly as today.
- The private key is read and parsed (Node `crypto.createPrivateKey`) at start; an unreadable or invalid key stops
  the start with a clear message. The key is never logged.
- Deploy: `deploy/secrets/` is mounted read-only into the app container at `/run/intercom-secrets/`, and git-ignored.
  The guide uses `INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE=/run/intercom-secrets/github-app.pem`.

### Tokens

A **token source** gives the GitHub client the bearer token for each request:

- **Bot-token mode**: the configured token, always.
- **App mode**:
  1. **App JWT** (RS256, signed with `node:crypto`): `iat` = now − 60 s, `exp` = now + 9 min, `iss` = App ID.
     A fresh one per use (cheap; avoids clock-edge expiry).
  2. **Installation id**: the configured one, else `GET /orgs/{owner}/installation` with the JWT, falling back to
     `GET /users/{owner}/installation` on 404. Cached for the process.
  3. **Installation token**: `POST /app/installations/{id}/access_tokens` with the JWT → `{ token, expires_at,
     permissions }`. Cached and reused until 5 minutes before `expires_at`.
  4. Concurrent requests that need a new token share **one** in-flight mint.
  5. A GitHub API call that gets **HTTP 401** in App mode drops the cached token, mints a new one and retries the
     call **once**. A second 401 is an error as today (fatal).
- Mint errors use the existing error classes: network errors, 5xx and rate limits → `retry` (the poller and outbox
  back off as today); 401/403/404 (bad key, wrong App ID, App not installed on the owner, installation suspended)
  → `fatal`, with a message starting `GitHub App:` that says what to check. A fatal mint error in the poller is
  logged and retried with backoff (an admin may fix the installation without restarting); in the outbox the row
  stays pending and is retried with backoff (a credential problem is not a problem with that write, so no queued
  write is lost while the admin fixes it). A 4xx on the API call itself keeps the existing fatal path.

### GitHub client

`createGithub` takes the token source instead of reading `config.sync.token`. Nothing else in the client, the poller
or the outbox changes: query shapes, error classification, comment markers (idempotency uses the hidden marker, not
the comment author, so the author changing to `<app>[bot]` is safe), labels and Status writes stay the same.

### GitHub check

A check that both modes share, run:

- **at server start**, once, alongside the first poll: its findings are logged (`github check: …` lines; problems as
  `github check: PROBLEM …`). It never stops the server.
- **by hand**: `docker compose exec app node src/github-check.ts` prints the same lines and exits 1 when there is a
  problem, 0 otherwise.

It reports:

1. **Identity**: bot mode → the bot login (`GET /user`). App mode → App slug and name (`GET /app` with the JWT), the
   installation id and the account it is installed on.
2. **Permissions** (App mode, from the installation token's `permissions`): problem if `issues` is not `write`,
   `metadata` is missing, or `organization_projects` is not `write` (when the owner is an organization). Bot mode:
   the token's scopes from the `x-oauth-scopes` header: problem if `repo` or `project` is missing.
3. **Project**: problem if `owner`/`number` is not found or not readable.
4. **Status field**: problem if it is missing or any of `Backlog`, `Ready`, `In progress`, `In review`, `Done` is not
   an option (exact names); extra options are listed as a note, not a problem.

### Setting up the App (deploy guide, for the customer's org admin)

1. Organization **Settings → Developer settings → GitHub Apps → New GitHub App**. Name e.g. `syncropro-intercom`;
   homepage URL the intercom server; **Webhook: Active unticked**.
2. Permissions:

   | Where | Permission | Access |
   |---|---|---|
   | Repository | Issues | Read and write |
   | Repository | Metadata | Read-only (mandatory) |
   | Organization | Projects | Read and write |

3. "Where can this GitHub App be installed?" → **Only on this account**. Create.
4. Note the **App ID**; **Generate a private key** (downloads a `.pem`).
5. **Install App** → the organization → the repositories whose issues are in the project (or all).
6. On the server: copy the `.pem` to `deploy/secrets/github-app.pem` (`chmod 600`), set the variables, `docker compose
   up -d`, then `docker compose exec app node src/github-check.ts` → no problems.

## Testing

- **Server tests** with `FakeGithub` extended with the App endpoints (`GET /app`, `GET /orgs|users/{owner}/installation`,
  `POST /app/installations/{id}/access_tokens`), verifying the JWT signature with a test key pair generated in the test
  (`crypto.generateKeyPairSync`), plus `expires_at` control and installation-token checks on API calls:
  config validation (each bad combination, invalid key file); JWT claims and signature; installation discovery
  (org, user fallback, configured id); token reuse and renewal 5 min before expiry; one mint for concurrent calls;
  401 → new token → one retry, second 401 fatal; mint errors classed retry/fatal with `GitHub App:` messages; the check's
  findings in both modes (missing permission, missing project, wrong Status options, extra option note).
- **End to end**: `e2e/run.sh` switches to App mode (the mode customers use): a key pair is generated per run, the fake
  GitHub verifies the JWT and issues installation tokens, the manual check is run and must exit 0, and the existing card
  flow must pass unchanged. Bot-token mode stays covered by the server tests.
- **Real GitHub (manual, part of done)**: in a test organization the user controls, create the App per the guide with
  a test project and repo; run the check, then one card's flow (start, question, reply, done) against it.

## Constraints

- Phase-1 and phase-2 constraints stand: server dependencies `pg` and `ws` only (JWT signing with `node:crypto`), Node
  type stripping, only Caddy published.
- Bot-token mode behaviour and its tests are unchanged.
- No private key or token is ever logged or returned by an API.
