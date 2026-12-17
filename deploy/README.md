# Deploying intercom

Stack: Caddy (TLS, the only public service), the app, Postgres, and a nightly backup job.

## Where each command runs

| Where | What | Sections |
|---|---|---|
| **The server** (one Linux host with Docker), in the `deploy/` folder of a checkout of this repo | `docker compose …`, `.env`, the GitHub App key, `github-check`, backups, upgrades | Provision, Backups, Restore, Upgrade, GitHub Project sync |
| **Each developer machine** (every computer that runs agents or shows the Herdr panel), in a checkout of this repo | `integrations/install.sh`, `intercom repo add`, `intercom login` | Installing the CLI on a machine |
| **Your DNS provider** | the A record for the domain | Provision, step 2 |

The installer needs `node` and never runs on the server (unless the server is also a developer machine). The server
never needs `node` on the host: the app runs in its container.

## Provision (on the server)

1. Create a small Linux host with Docker and the compose plugin.
2. Add a DNS A record for your domain pointing at the host. With Cloudflare, set the record to **DNS only** (grey
   cloud), not Proxied: behind the proxy, Let's Encrypt cannot reach Caddy and no certificate is issued (Caddy logs
   show the ACME challenge failing). Keep it DNS only; the proxy is not needed in front of Caddy.
3. Firewall: allow only inbound 22, 80 and 443. Postgres and the app are not published.
4. `cp .env.example .env` and set `INTERCOM_DOMAIN`, a strong `POSTGRES_PASSWORD`, and at least one of `INTERCOM_GITHUB_ORG` / `INTERCOM_ALLOWED_USERS`.
5. `docker compose up -d --build`
6. Check: `curl https://$INTERCOM_DOMAIN/api/v1/health` returns `{"ok":true}`.

The app runs migrations on start. Caddy obtains the certificate automatically.

## Local smoke test

Set `INTERCOM_DOMAIN=localhost` in `.env`; Caddy uses its internal CA, so use `curl -k`.

## Backups (on the server)

The `backup` service writes `intercom-<timestamp>.sql.gz` to the `backups` volume daily at 02:00 UTC and keeps the newest 14.
Run one now: `docker compose exec backup /bin/sh /backup.sh once`; list: `docker compose exec backup ls /backups`.
Copy off-host: `docker compose cp backup:/backups ./backups-copy`.

## Restore (on the server)

```
docker compose stop app
docker compose exec backup ls /backups            # pick a file
docker compose exec postgres psql -U intercom -d postgres -c 'DROP DATABASE intercom' -c 'CREATE DATABASE intercom'
docker compose exec backup sh -c 'gunzip -c /backups/<file>.sql.gz | psql'
docker compose start app
```

## Upgrade

On the server, in the checkout:

```
git pull
cd deploy && docker compose up -d --build
```

Migrations run on app start; Postgres data and backups persist in named volumes. Never use `down -v` in production (it deletes the volumes).

The Approve form offers the provider, model and effort lists the server keeps, and the server refuses a value not in them; to add a model, edit `server/src/catalog.ts` and redeploy the server.

Then on each developer machine, in its checkout: `git pull` and re-run the installer (next section) so the CLI,
hooks, waker and panel match the server.

## Installing the CLI on a machine (on each developer machine, not the server)

On each computer that runs agents or shows the Herdr panel (needs `node` and `jq`), from a checkout of this repo:

```
bash integrations/install.sh --server https://intercom.example.com --machine <name>
```

It installs `~/.local/bin/intercom` (a wrapper around `~/.local/share/intercom/intercom.mjs`), the Claude Code skill and
hooks, the Codex `AGENTS.md` section and hooks (existing hooks are kept; a `.bak-intercom` copy is made), and the waker
timer (systemd user timer or launchd), then runs `intercom setup`, `login` and `machine add` as needed. Safe to re-run.
It records your shell's PATH for agents started from cards; re-run it after installing Claude Code or Codex elsewhere.

On a remote machine reached through `hc` (the installer needs the `integrations/`, `cli/` and panel files, so ship them over stdin):

```
tar c integrations cli/intercom.mjs mod/intercom | hc exec --on <machine> -i -- bash -c \
  'd=$(mktemp -d) && tar x -C "$d" && bash "$d/integrations/install.sh" --server https://intercom.example.com --machine <name>'
```

Then tell the machine where each repo lives, so a card can be started there:
`intercom repo add owner/repo ~/code/repo` (`intercom repo ls` shows the map, `intercom repo rm owner/repo` removes
an entry). The map is reported to the server with the waker's next report.

`login` there needs a GitHub token (`gh auth login` on that machine, or run `intercom login --token <t>` afterwards). Raise
`--timeout` if the first run is slow. Put `~/.local/bin` on PATH; hooks and the timer use the full path anyway.

The installer pins the absolute paths of `node` and `hc` into the wrapper (`INTERCOM_HC`), because the systemd user
manager's PATH has no `~/.local/bin`. If `hc` moves, re-run the installer.

## GitHub Project sync (on the server)

Optional. With it, issues in a GitHub Project become cards on their assignee's board (`intercom board`), and a
card's progress flows back as Status, a `needs-you` label and milestone comments. The server needs a GitHub
credential to read and write the project, the issues, labels and comments. There are two kinds; configure exactly one.

| | GitHub App | Bot token |
|---|---|---|
| Use when | the project is owned by an **organization** | the project is owned by a **personal account** (GitHub Apps cannot access those) |
| Credential | an App you create in the organization, installed on it; the server mints 1-hour tokens from the App's private key | a classic personal access token of a bot user |
| Permissions | exact: Issues, Projects, Metadata | broad: scopes `repo`, `project`, `read:org` |
| Extra GitHub user | no | yes (the bot) |
| Actions appear as | `<app-name>[bot]` | the bot user |

Sync is off when none of the GitHub variables below is set. It is on when the project (`INTERCOM_GITHUB_PROJECT_OWNER` and
`INTERCOM_GITHUB_PROJECT_NUMBER`) and exactly one credential are set. **Any partial setting stops the server from
starting**, with a message naming the missing variables: both credentials, half an App configuration (an App ID without a
key file or the other way round), a credential without the project, the project without a credential, or a project number
that is not a whole number. Leave unused variables empty, not half filled.

Things to know when sync is on:

- **Rate budget.** Each poll costs one GraphQL request per 100 project items, plus the queued writes. At the default
  30 s a small project uses about 5 percent of GitHub's hourly rate limit; every further 100 items, or a shorter
  `INTERCOM_SYNC_POLL_SECONDS`, costs proportionally more. The item query also reads each issue's labels (no extra request). Label colours cost one more
  request per repo when it is first seen, then at most one every 10 minutes per repo, or sooner when an issue carries a label
  the repo had not shown yet. A repo that cannot be read is not tried again for 10 minutes. The server backs off on its own when GitHub limits it.
- **Fetch now.** The kanban header shows when GitHub was last synced, and its **↻ Fetch now** button (or `intercom sync`)
  makes the server poll at once instead of waiting for the next poll; the server allows one such poll every 10 s.
- **The issue text is untrusted input to an agent.** A card's first prompt contains the issue title and body; anyone who
  can edit the issue can steer the agent. Only connect projects whose writers you trust.
- **Editing a body from the panel** is refused with a conflict when the issue changed on GitHub since you opened it. That
  includes changes intercom makes itself (a comment, a label), so a card that was just started or asked a question may ask
  you to reload the body first; nothing is lost, the reply carries the current body.
- **A done card's follow-up question** only becomes a comment on the issue. It does not move the card or add the
  needs-you label, because GitHub already considers the work finished.

The project needs a single-select field `Status` with the options **Backlog, Ready, In progress, In review, Done**
(exact names; see "Rename the default Status options" below).

### GitHub App (organizations)

Done once by an organization owner (called `acme` below; use your own names).

1. In the organization: **Settings, Developer settings, GitHub Apps, New GitHub App**. Name it, for example,
   `acme-intercom`. Homepage URL: the address of your intercom server. **Untick Webhook, Active** (intercom polls).
2. Permissions:

   | Where | Permission | Access |
   |---|---|---|
   | Repository | Issues | Read and write |
   | Repository | Metadata | Read-only (mandatory) |
   | Organization | Projects | Read and write |

3. "Where can this GitHub App be installed?": **Only on this account**. Click **Create GitHub App**.
4. On the App's page note the **App ID**, then **Generate a private key**. A `.pem` file downloads. It is a secret:
   anyone with it can act as the App.
5. **Install App**, choose the organization, then select the repositories whose issues are in the project (or all
   repositories).
6. Copy the `.pem` to the server (for example `scp acme-intercom.*.private-key.pem server:`), then on the server,
   from the `deploy/` directory:
   ```
   mv ~/acme-intercom.*.private-key.pem secrets/github-app.pem
   chmod 600 secrets/github-app.pem
   sudo chown 1000 secrets/github-app.pem
   ```
   (`chown` to another uid needs root; without `sudo`, run it as root.)
   The app container runs as the user `node` (uid 1000) and must be able to read the key; `deploy/secrets/` is mounted
   read-only at `/run/intercom-secrets/` and its contents are git-ignored. Then set in `deploy/.env`:
   ```
   INTERCOM_GITHUB_APP_ID=<the App ID>
   INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE=/run/intercom-secrets/github-app.pem
   INTERCOM_GITHUB_PROJECT_OWNER=acme
   INTERCOM_GITHUB_PROJECT_NUMBER=<number in the project URL>
   INTERCOM_SYNC_POLL_SECONDS=30
   ```
   `INTERCOM_GITHUB_APP_INSTALLATION_ID` is optional (a positive integer, digits only); the server finds the installation of the project owner itself. It is refused together with a bot token.
   Leave `INTERCOM_GITHUB_BOT_TOKEN` empty.
7. `docker compose up -d`, then run the check (below).
   After replacing the key file or changing the App ID later, run `docker compose restart app`: the server reads the
   key only at start. Each poll also logs `sync: N items`; errors show as
   `github sync failed ...` or `outbox failed ...`.

Developers still log in with their own GitHub token (`gh auth login`); the App is only the server's own identity.
If the server's credential is broken (wrong key, App uninstalled), cards stay as they are and queued writes to GitHub
wait and are retried with backoff, so nothing is lost while you fix it; no restart is needed after fixing the
installation. One exception: if the App's permissions are reduced, writes made before its current token expires (up to an
hour) may fail with a warning on the card; restore the permission and start the card again if needed.

### Bot token (personal-account projects)

1. Create a GitHub user for the bot (a normal account, not your own).
2. Invite it as a collaborator with write access to every repo whose issues are in the project, and to the project
   itself (admin or write). Accept the invitations as the bot.
3. As the bot, create a **classic** personal access token with scopes `repo`, `project` and `read:org`. A project
   owned by a personal account cannot be edited with fine-grained tokens or GitHub Apps.
4. Set in `deploy/.env` (sync stays off unless the project and the token are all set):
   ```
   INTERCOM_GITHUB_BOT_TOKEN=<classic token>
   INTERCOM_GITHUB_PROJECT_OWNER=<user or org that owns the project>
   INTERCOM_GITHUB_PROJECT_NUMBER=<number in the project URL>
   INTERCOM_SYNC_POLL_SECONDS=30
   ```
   People of a personal-account project log in through `INTERCOM_ALLOWED_USERS` (no org needed).
5. `docker compose up -d`, then run the check (below) and look at `docker compose logs app`.

### Check the setup

```
docker compose run --rm app node src/github-check.ts
```

This starts a one-off container, so it works even when the server itself cannot start (for example a missing key
makes the app container restart in a loop; `docker compose logs app` then shows the same one-line reason). It prints
what the server sees and exits 0 when there are no problems, 1 otherwise (also when sync is not configured or the
configuration is invalid). The server runs the same check once at start and logs it as `github check: ...` lines
(problems as `github check: PROBLEM ...`); it never stops the server. Run it after every change to the App, the project or
the `.env`.

Healthy output with an App:
```
identity: app acme-intercom (Acme Intercom), installation 777 on acme
project: acme/1 found
status options: ok
```
(a bot token shows `identity: bot <login>` instead). A line `note: extra Status option: <name>` is only information.

Every problem line starts with `PROBLEM `; the table below lists the text after it.

| PROBLEM line | Meaning and fix |
|---|---|
| `GitHub App: ...` (first line, nothing else follows) | The server could not act as the App. The message says what to check: the key file does not match the App (wrong key or App ID), the App is not installed on the project owner (install it, step 5), or the installation is suspended. |
| `app permission issues is ... , needs write` | The App's Issues permission is missing or read-only. Fix it in the App's settings (step 2) and **accept the new permissions** on the installation (organization settings, Installed GitHub Apps, Configure). |
| `app permission metadata is missing, needs read` | Metadata permission missing (step 2). |
| `app permission organization_projects is ... , needs write` | Organization Projects permission missing or read-only (step 2); accept the new permissions on the installation. Only checked for organization owners. |
| `token lacks scope repo` / `token lacks scope project` | Bot token: create the classic token again with the scopes `repo`, `project`, `read:org`. |
| `identity: GET /user answered HTTP ...` | Bot token is wrong, expired or revoked. |
| `project acme/1 not found or not readable (...)` | `INTERCOM_GITHUB_PROJECT_OWNER` or `INTERCOM_GITHUB_PROJECT_NUMBER` is wrong, or the credential cannot see the project: the App's installation does not cover the organization, or the bot is not a collaborator on the project. |
| `Status field missing` | The project has no single-select field named `Status`. Add it. |
| `Status option missing: <name>` | The Status field lacks that option (exact spelling and case). See below. |

If the check stops at once, its one line says why (for example `cannot read /run/intercom-secrets/github-app.pem`:
the file is missing from `deploy/secrets/`, or not readable by uid 1000).

### Rename the default Status options

A new GitHub Project has a Status field with the options **Todo, In Progress, Done**. intercom needs exactly
**Backlog, Ready, In progress, In review, Done** (note `In progress` with a lower-case p). In the project:
**Settings** (the three dots at the top right, then Settings) **, Fields, Status**, then rename `Todo` to `Backlog`,
rename `In Progress` to `In progress`, add `Ready` and `In review`, and keep `Done`. Put them in that order if you like.
Renaming keeps the items that already have the option. Run the check again: `status options: ok`.

## Archive cleanup

Archiving a started card queues a cleanup on its machine: the terminal and a clean worktree are removed, never a running
harness, and the branch stays. If the archive happens while a machine is still starting the card's agent, the machine's
late "started" answer queues the cleanup. If that answer says the start failed, or the job expires, no cleanup is queued
for a worktree the start may have created; remove it by hand (`git worktree remove`).

## Agents messaging agents

Agents can message one another by address (`@machine/terminal`, see the main README). Two optional variables in `.env`
limit that traffic; people are never limited:

- `INTERCOM_AGENT_MSGS_PER_HOUR` (default 60): messages one agent may send to agents in a rolling hour (HTTP 429
  `rate_limited` beyond it).
- `INTERCOM_AGENT_CHAIN_MAX` (default 8): agent messages in a row, in one reply thread, with no person in it (HTTP 429
  `loop_suspected` beyond it).

Deploy order for this feature: redeploy the server first (migration `011_agent_addresses.sql` runs on start), then
re-run `integrations/install.sh` on each machine. An older CLI keeps working; an older server answers agent addresses
with an error the new CLI explains.

## Tokens

- Person tokens (from `intercom login`) last 90 days; then run `intercom login` again on that computer.
- Machine tokens (from `intercom machine add`) do not expire.
- Agent tokens last 24 hours from their last use.
- Phase 1 has no revocation command. To cut off a token, delete its row from the `tokens` table (only SHA-256 hashes
  are stored; filter by `login`, `kind` or `machine_id`), or remove the person from `INTERCOM_ALLOWED_USERS` / the
  GitHub org so they cannot log in again.
