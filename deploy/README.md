# Deploying intercom

Stack: Caddy (TLS, the only public service), the app, Postgres, and a nightly backup job.

## Provision

1. Create a small Linux host with Docker and the compose plugin.
2. Add a DNS A record for your domain pointing at the host.
3. Firewall: allow only inbound 22, 80 and 443. Postgres and the app are not published.
4. `cp .env.example .env` and set `INTERCOM_DOMAIN`, a strong `POSTGRES_PASSWORD`, and at least one of `INTERCOM_GITHUB_ORG` / `INTERCOM_ALLOWED_USERS`.
5. `docker compose up -d --build`
6. Check: `curl https://$INTERCOM_DOMAIN/api/v1/health` returns `{"ok":true}`.

The app runs migrations on start. Caddy obtains the certificate automatically.

## Local smoke test

Set `INTERCOM_DOMAIN=localhost` in `.env`; Caddy uses its internal CA, so use `curl -k`.

## Backups

The `backup` service writes `intercom-<timestamp>.sql.gz` to the `backups` volume daily at 02:00 UTC and keeps the newest 14.
Run one now: `docker compose exec backup /bin/sh /backup.sh once`; list: `docker compose exec backup ls /backups`.
Copy off-host: `docker compose cp backup:/backups ./backups-copy`.

## Restore

```
docker compose stop app
docker compose exec backup ls /backups            # pick a file
docker compose exec postgres psql -U intercom -d postgres -c 'DROP DATABASE intercom' -c 'CREATE DATABASE intercom'
docker compose exec backup sh -c 'gunzip -c /backups/<file>.sql.gz | psql'
docker compose start app
```

## Upgrade

```
git pull
docker compose up -d --build
```

Migrations run on app start; Postgres data and backups persist in named volumes. Never use `down -v` in production (it deletes the volumes).

## Installing the CLI on a machine

On each computer that runs agents (needs `node` and `jq`), from a checkout of this repo:

```
bash integrations/install.sh --server https://intercom.example.com --machine <name>
```

It installs `~/.local/bin/intercom` (a wrapper around `~/.local/share/intercom/intercom.mjs`), the Claude Code skill and
hooks, the Codex `AGENTS.md` section and hooks (existing hooks are kept; a `.bak-intercom` copy is made), and the waker
timer (systemd user timer or launchd), then runs `intercom setup`, `login` and `machine add` as needed. Safe to re-run.

On a remote machine reached through `hc` (the installer needs the `integrations/` and `cli/` files, so ship them over stdin):

```
tar c integrations cli/intercom.mjs | hc exec --on <machine> -i -- bash -c \
  'd=$(mktemp -d) && tar x -C "$d" && bash "$d/integrations/install.sh" --server https://intercom.example.com --machine <name>'
```

`login` there needs a GitHub token (`gh auth login` on that machine, or run `intercom login --token <t>` afterwards). Raise
`--timeout` if the first run is slow. Put `~/.local/bin` on PATH; hooks and the timer use the full path anyway.
