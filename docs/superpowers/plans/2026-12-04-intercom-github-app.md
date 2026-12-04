# Intercom GitHub App Authentication Implementation Plan

> **For agentic workers:** Use subagent-driven development (recommended) or execute task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The server can do all GitHub sync work as a GitHub App installation (short-lived installation tokens minted from the App's private key), alongside the existing classic bot token, and a shared check reports whether the credential can see the project and whether its Status field fits.

**Architecture:** `config.ts` gains a credential union (`token` | `app`). A new `github-auth.ts` provides a token source (static token, or App JWT → installation discovery → cached installation token with single-flight renewal). `createGithub` asks the token source for each request and, in App mode, retries a 401 once with a fresh token. A new `github-check.ts` runs at start (logged) and by hand (`node src/github-check.ts`). Deploy mounts `deploy/secrets/`; the e2e switches to App mode.

**Tech Stack:** unchanged. Server: Node 24 `.ts` (type stripping, erasable syntax only), `pg`, `ws`, `node:test`, `node:crypto` for RS256. Postgres 17.

**Spec:** `docs/superpowers/specs/2026-12-04-intercom-github-app-design.md`. Phase 2: `docs/superpowers/specs/2026-12-04-intercom-github-sync-design.md`, plan `docs/superpowers/plans/2026-12-04-intercom-github-sync.md`.

## Global Constraints

- Server dependencies stay `pg` and `ws` only. No JWT library: sign with `crypto.sign('sha256', data, key)` and base64url.
- Sync is on when `INTERCOM_GITHUB_PROJECT_OWNER` + `INTERCOM_GITHUB_PROJECT_NUMBER` are set together with exactly one credential: `INTERCOM_GITHUB_BOT_TOKEN`, or `INTERCOM_GITHUB_APP_ID` + `INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE` (+ optional `INTERCOM_GITHUB_APP_INSTALLATION_ID`). Any partial or double configuration → `loadConfig` throws naming the variables. Nothing set → sync off.
- Bot-token mode behaviour is unchanged; every existing test keeps passing without edits other than mechanical config-shape updates.
- App JWT claims exactly: `iat` = now − 60 s, `exp` = now + 540 s, `iss` = App ID (string). Header `{"alg":"RS256","typ":"JWT"}`.
- Installation token reused until 5 minutes before its `expires_at`; at most one mint in flight per process.
- In App mode a GitHub API call answered 401 is retried exactly once after dropping the cached token. Bot mode never retries a 401.
- Mint errors: network / 5xx / rate limit → `kind: 'retry'`; 401, 403 (not rate limit), 404 → `kind: 'fatal'` with a message starting `GitHub App:`.
- Never log or return a private key, JWT or token. Error messages must not include them.
- Required Status options exactly: `Backlog`, `Ready`, `In progress`, `In review`, `Done`.
- Commit messages carry no attribution lines (no Co-Authored-By trailer).

## Review Focus

1. **Token renewal under load**: many concurrent calls at expiry → one mint, all calls get the new token. Pinned in Task 2 (`concurrent calls share one mint`).
2. **401 loop**: a 401 that persists must fail after one retry, not loop. Pinned in Task 3 (`second 401 is fatal`).
3. **Secrets in logs**: an invalid key, a failed mint or a failed check never prints the key, JWT or token. Pinned in Task 1 (`invalid key error does not contain the key`) and Task 2 (`mint error message has no token or jwt`).
4. **Config combinations**: both credentials, App ID without key, key without ID, credential without project → refused. Pinned in Task 1.
5. **Bot mode unchanged**: phase-2 tests still pass untouched in behaviour.

## API Additions

`server/src/config.ts`:
```ts
export type SyncAuth =
  | { kind: 'token'; token: string }
  | { kind: 'app'; appId: string; privateKeyPem: string; installationId: number | null };
// Config.sync: null | { auth: SyncAuth; projectOwner: string; projectNumber: number; pollSeconds: number }
```

`server/src/github-auth.ts`:
```ts
export type Installation = { id: number; account: string; accountType: 'Organization' | 'User'; permissions: Record<string, string> };
export type TokenSource = {
  mode: 'token' | 'app';
  token(): Promise<string>;              // bearer token for the next API call
  invalidate(token: string): void;       // drop the cache if it still holds this token
  app?(): Promise<{ slug: string; name: string }>;   // App mode only (GET /app with JWT)
  installation?(): Promise<Installation>;            // App mode only (permissions from the last mint)
};
export function appJwt(appId: string, privateKeyPem: string, nowMs: number): string;
export function createTokenSource(config: Config, fetchFn: typeof fetch, opts?: { now?: () => number; timeoutMs?: number }): TokenSource;
```

`server/src/github.ts`: `createGithub(config, fetchFn, opts?: { timeoutMs?: number; tokens?: TokenSource })` (default `createTokenSource(config, fetchFn)`); `ghError` and `classify` exported for `github-auth.ts`.

`server/src/github-check.ts`:
```ts
export type CheckResult = { lines: string[]; problems: number };
export async function checkGithub(config: Config, fetchFn: typeof fetch, opts?: { tokens?: TokenSource }): Promise<CheckResult>;
// run directly: loads config from process.env, prints lines, exit code 1 if problems > 0 or sync is off, else 0.
```

---

## File Structure

| File | Change |
|---|---|
| `server/src/config.ts` | credential union, validation, reads + parses the key file |
| `server/src/github-auth.ts` | new: JWT, installation discovery, token cache |
| `server/src/github.ts` | token source, 401 retry in App mode, export `ghError`/`classify` |
| `server/src/github-check.ts` | new: identity, permissions/scopes, project, Status options |
| `server/src/background.ts` | runs the check once at start (logged), passes the token source |
| `server/test/helpers.ts` | `FakeGithub` App endpoints, test key pair helper |
| `server/test/{config,github-auth,github,github-check,main}.test.ts` | tests |
| `deploy/compose.yml`, `deploy/.env.example`, `deploy/README.md`, `.gitignore`, `deploy/secrets/.gitkeep` | App variables, secrets mount, guide |
| `e2e/fake-github.mjs`, `e2e/compose.e2e.yml`, `e2e/run.sh`, `e2e/README.md` | App mode end to end |
| `README.md` | one line: sync works with a GitHub App or a bot token |

---

### Task 1: Configuration

**Files:** Modify `server/src/config.ts`, `server/src/github.ts` (read `sync.auth`; App mode throws `GitHub App mode is not wired yet` until Task 3), `server/test/helpers.ts` (`testKeyPair()` returning `{ privateKeyPem, publicKeyPem }` from `crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })`, cached per process), any test building `sync` by hand. Create `server/test/config.test.ts` if absent, else extend it.

- [ ] **Step 1: Failing tests** in `config.test.ts`:
  - bot token + project → `auth.kind === 'token'`; App ID + key file + project → `auth.kind === 'app'` with `installationId` null, or the number when set.
  - both credentials → throws naming `INTERCOM_GITHUB_BOT_TOKEN` and `INTERCOM_GITHUB_APP_ID`; App ID without key file and key file without App ID → throws naming the missing one; a credential without project owner/number → throws (existing partial-config message style); installation id not a positive integer → throws.
  - key file missing → throws `INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE: cannot read …`; key file not a private key → throws `… is not a valid private key`, and the message does **not** contain the file's content (`invalid key error does not contain the key`).
  - nothing set → `sync === null`.
- [ ] **Step 2:** Run `cd server && npm test` → new tests fail.
- [ ] **Step 3:** Implement. Read the file with `fs.readFileSync`, validate with `crypto.createPrivateKey`, store the PEM string. Update `github.ts` header to use `sync.auth.token` in token mode.
- [ ] **Step 4:** `cd server && npm test` → all pass.
- [ ] **Step 5:** Commit `feat(server): configure GitHub App credentials for project sync`.

### Task 2: Token source

**Files:** Create `server/src/github-auth.ts`, `server/test/github-auth.test.ts`. Modify `server/src/github.ts` (export `ghError`, `classify`, `GhError`), `server/test/helpers.ts` (`FakeGithub` App mode).

`FakeGithub` additions: `app = { id: '12345', slug: 'acme-intercom', name: 'Acme Intercom', publicKeyPem }` (set by tests via `useApp(publicKeyPem)`), `installations: { id, account, accountType, permissions }[]`, `tokenTtlMs` (default 1 h), `mints` counter. Routes: `GET /app`, `GET /orgs/:owner/installation`, `GET /users/:owner/installation`, `POST /app/installations/:id/access_tokens` — all require `Authorization: Bearer <JWT>` verified with `crypto.verify('sha256', …, publicKeyPem, sig)` and `iss` = app id, `iat` ≤ now, `exp` > now and `exp − iat` ≤ 600 s; otherwise 401. Minted tokens `ghs_<n>` are accepted on `/graphql` and `/repos/` like `botToken` until they expire (then 401). `GET /orgs/:owner/installation` answers 404 for user-account owners; `/users/:owner/installation` for both.

- [ ] **Step 1: Failing tests** in `github-auth.test.ts`:
  - `appJwt` header and claims exact; signature verifies with the public key.
  - token mode returns the bot token; `app()`/`installation()` undefined.
  - installation discovered via `/orgs/…/installation`; falls back to `/users/…/installation` on 404; configured id skips discovery.
  - token reused while > 5 min left; renewed when ≤ 5 min left (injected `now`).
  - `concurrent calls share one mint`: 20 parallel `token()` with an empty cache → `mints === 1`, all equal.
  - `invalidate(t)` drops the cache only when it still holds `t`.
  - mint errors: 401 (bad JWT) → fatal `GitHub App:` message mentioning the App ID / private key; 404 installation → fatal mentioning installing the App on `<owner>`; 500 → retry; `mint error message has no token or jwt` (assert the thrown message and stack contain neither).
  - `installation()` returns account, type and the permissions from the last mint.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** `cd server && npm test` → pass.
- [ ] **Step 5:** Commit `feat(server): mint and cache GitHub App installation tokens`.

### Task 3: GitHub client in App mode

**Files:** Modify `server/src/github.ts`, `server/src/background.ts`. Extend `server/test/github.test.ts`, `server/test/main.test.ts`, and add an App-mode case to one sync test and one outbox test.

- [ ] **Step 1: Failing tests:**
  - App mode: `projectItems()` and a REST write work with installation tokens (the fake rejects the bot token in App-mode tests).
  - expired installation token server-side (fake revokes it) → the call gets 401, a new token is minted, the call succeeds; exactly one retry.
  - `second 401 is fatal`: the fake answers 401 to every API call → one retry then a `fatal` GhError; `mints` ≤ 2.
  - bot mode 401 → fatal, no retry (unchanged).
  - `startBackground` in App mode starts the sync loops with a working client (one poll lands items).
  - App mode end-to-end at server level: one poll + one outbox comment against the fake, the comment author unaffected (marker search still edits, not duplicates, after a simulated crash — reuse the phase-2 test with App config).
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** `cd server && npm test` → pass.
- [ ] **Step 5:** Commit `feat(server): project sync runs as a GitHub App installation`.

### Task 4: GitHub check

**Files:** Create `server/src/github-check.ts`, `server/test/github-check.test.ts`. Modify `server/src/background.ts` (run once at start, alongside the loops; log each line prefixed `github check: `, problems as `github check: PROBLEM …`; a thrown error is logged, never crashes the server). Extend `FakeGithub` if needed (`x-oauth-scopes` header on `/user` for the bot token; configurable Status options).

Line formats (tests assert the substrings in quotes):
- bot mode: `"identity: bot <login>"`, scopes: `"PROBLEM token lacks scope <s>"`.
- App mode: `"identity: app <slug> (<name>), installation <id> on <account>"`; permissions: `"PROBLEM app permission <perm> is <got>, needs <want>"` (`issues` write, `metadata` read, `organization_projects` write when the account is an Organization).
- project: `"project: <owner>/<number> found"` or `"PROBLEM project <owner>/<number> not found or not readable"`.
- Status: `"status options: ok"`, `"PROBLEM Status field missing"`, `"PROBLEM Status option missing: <name>"`, note `"note: extra Status option: <name>"`.
- Direct run: sync off → prints `GitHub sync is not configured` and exits 1.

- [ ] **Step 1: Failing tests** covering each line above in both modes, `problems` counts, and that an extra option alone gives `problems === 0`; background logs the check at start (inject a logger).
- [ ] **Step 2:** Run → fail. **Step 3:** Implement (direct-run detection: `process.argv[1]` resolves to this file). **Step 4:** `cd server && npm test` → pass; `cd server && INTERCOM_ALLOWED_USERS=x DATABASE_URL=postgres://x node src/github-check.ts` prints the not-configured line and exits 1.
- [ ] **Step 5:** Commit `feat(server): check the GitHub credential, project and Status options`.

### Task 5: Deploy, guide and end to end

**Files:** Modify `deploy/compose.yml` (pass the three App variables; mount `./secrets:/run/intercom-secrets:ro` on `app`), `deploy/.env.example`, `deploy/README.md` (section "GitHub App (organizations)": the setup steps and permission table from the spec, the check command, how to choose between App and bot token; keep the bot section), `.gitignore` (`deploy/secrets/*`, `!deploy/secrets/.gitkeep`), create `deploy/secrets/.gitkeep`, `README.md` (one line), `e2e/fake-github.mjs` (App endpoints as in Task 2, public key read from a mounted file, installation tokens accepted like the bot token), `e2e/compose.e2e.yml` (App variables instead of the bot token; mount the per-run key directory into app and fake-github), `e2e/run.sh` (generate a key pair per run with `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048` + `openssl pkey -pubout`, into a temp dir removed on exit; run `docker compose exec app node src/github-check.ts` → must exit 0; assert app log has `github check: identity: app`), `e2e/README.md`.

- [ ] **Step 1:** Make the e2e use App mode; run `bash e2e/run.sh` → fails until fake and compose support it.
- [ ] **Step 2:** Implement until `bash e2e/run.sh` prints `E2E OK` and leaves no terminals or containers.
- [ ] **Step 3:** `cd server && npm test`, `cd cli && node --test --test-concurrency=1 test/`, `bash integrations/test/install.test.sh` → pass. `docker compose -f deploy/compose.yml config` with a sample `.env` validates.
- [ ] **Step 4:** Commit `feat: deploy and test project sync with a GitHub App`.

## After the plan (manual, with the user)

Real-GitHub run in a test organization the user controls: create the App per `deploy/README.md`, a test project with the five Status options and a test repo; run the check, then one card's flow (start, question, reply, done).
