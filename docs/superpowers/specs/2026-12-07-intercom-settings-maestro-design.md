# Settings: start prompts and the Maestro (#140, #141)

Status: approved.

## Goal

- The first prompt a card's agent gets is a team-wide template per harness, kept on the server and editable by
  people (default for Claude Code: `/factory-lead {issues}`; for Codex: today's built-in prompt).
- A "Maestro" session (Claude Code or Codex) starts with a standing, team-wide prompt that makes it the conductor of
  its Herdr Space.
- Both are edited from a new Settings view in the panel and from `intercom config`.

## Server

Migration `009_settings.sql`:

```sql
CREATE TABLE settings (key text PRIMARY KEY, value text NOT NULL, updated_by text, updated_at timestamptz NOT NULL DEFAULT now());
-- append-only; value null for a reset
CREATE TABLE settings_history (id bigserial PRIMARY KEY, key text NOT NULL, value text,
  action text NOT NULL CHECK (action IN ('set','reset')), by_login text NOT NULL, at timestamptz NOT NULL DEFAULT now());
```

`server/src/settings.ts`:

- `DEFAULTS`: the known keys and their defaults, in code. A key without a row has its default.
  - `start_prompt.claude-code`: `/factory-lead {issues}` (needs that skill on every machine that starts cards)
  - `start_prompt.codex`: today's built-in prompt as a template (`Work on GitHub issue {repo}#{number}: {title}. ...`)
  - `maestro_prompt`: the text of `server/src/maestro-default.md`, read once at load.
- `readSettings(db)` → `{ [key]: { value, default, isDefault, updatedBy, updatedAt, changes } }` (`updatedBy`/
  `updatedAt` null for a default; `changes`: the key's history length).
- `writeSetting(db, login, key, value)`: unknown key → 400 `bad_request`; value missing, or not a string or null →
  400; longer than 20,000 characters → 400. `null`, an empty or blank string, or a value equal to the default deletes
  the row (reset); otherwise an upsert. In the same transaction a `settings_history` row is added (set or reset). One
  log line per write: `settings: <key> set|reset by <login> (<n> chars)`, never the value.
- `settingHistory(db, key)`: newest first, at most 100.
- `startTemplates(db)`: every harness's template, read by `machineJobs` before it claims jobs.
- `renderStartPrompt(template, job)` replaces, in one pass, `{issues}` (`#N`), `{number}`, `{repo}`, `{title}`,
  `{body}` (empty when null) and `{target}`; any other brace text is left as it is. Values put in are not scanned
  again, so an issue body with `{title}` in it stays as written.

Routes:

- `GET /api/v1/settings` (person, machine) → the object above.
- `PUT /api/v1/settings/:key` `{ value }` (person) → the updated entry.
- `GET /api/v1/settings/:key/history` (person) → `{ history: [{ action, value, by, at }] }`.

Start jobs (`machineJobs`) carry `prompt`: the job's harness template rendered for it. A harness with no template key
gets no `prompt`.

## CLI

- The start uses `job.prompt` when present, else the built-in `firstPrompt(job)` (an older server).
- `intercom config [get [key]] [--json]`, `intercom config set <key> <value|->` (`-` reads stdin;
  `--file <path>` reads a file, used by the panel since Herdr's `exec` cannot pass stdin; `--` before the key for a
  value that starts with `--`), `intercom config reset <key>`, `intercom config history <key> [--json]`.
- `intercom send` from an agent's terminal is sent by that agent (as `reply` already was).
- `intercom maestro [--as login] claude|codex [args...]` (everything after the harness goes to it untouched):
  - The person: `--as`, `INTERCOM_USER`, or the only login. Several logins and no `--as`: none (the machine token
    reads the prompt).
  - The prompt: `GET /settings` (5 s, at most 2 attempts), written to `INTERCOM_HOME/maestro.md` (mode 600). When the
    server cannot be reached or answers 5xx, the cached file is used; with no cache it fails (exit 2). A 404 (a
    server older than the settings) or another 4xx is an error.
  - Identity: the Maestro is an agent registered by the harness's SessionStart hook, as card agents are. The CLI sets
    `INTERCOM_TASK` (an ad-hoc task, `POST /tasks`, one per person and Space, kept in `maestro-tasks.json`) and
    `INTERCOM_USER` for the harness. The Space is the part of `hc get $HC_TERMINAL_ID`'s `where` before ` / `. With
    no person, outside an hc terminal, or when the task cannot be made, it runs without an identity and says so.
    Task ids must be `#N`, `owner/repo#N` or `adhoc-N` (`normalizeTask`), so a `maestro-<space>` id was not possible
    without a server change; the local map gives the same stability.
  - Claude Code: `claude --append-system-prompt <text> ...args`.
  - Codex: `codex -c developer_instructions=<TOML string> ...args`. `developer_instructions` was found in the
    codex 0.174.0 binary (`strings`) and checked with `codex debug prompt-input -c developer_instructions="..."`:
    the text shows up as a `developer` message ahead of the session's other developer context.
  - The harness binary comes from `INTERCOM_HARNESS_CMD_CLAUDE_CODE` / `INTERCOM_HARNESS_CMD_CODEX` or `claude` /
    `codex` on PATH. The CLI replaces its process with the harness (`process.execve`, Node 22.15+/23.11+); on an
    older Node it spawns the harness with inherited stdio, ignores SIGINT (the terminal sends it to the harness),
    forwards SIGTERM/SIGHUP and exits with the child's code. `INTERCOM_MAESTRO_DRY_RUN=1` prints the argv and the
    added environment as JSON instead (tests).

## Maestro default prompt

`server/src/maestro-default.md`: role, tools (`hc ls/get/read/wait/send`, intercom commands), duties, limits. Plain,
short, imperative.

## Panel

A third tab, Settings, beside Messages and Board, drawn by `mod/intercom/settings-view.js` (`SettingsView`). One
Textarea per key (Maestro taller), its label and help (placeholders listed for the start prompts), a status line
("default" or "changed by X, date", plus the number of past changes), Save and Reset. Loaded with `intercom config get --json` when the tab opens and
after each save (a load asked for while one runs is run once more after it); saved through a private temp file and `intercom config set <key> --file <path>`; reset with
`intercom config reset <key>`. The TextareaStates are made in `init` (never in render). A loaded value does not
overwrite a box the person has edited and not saved.

## Installer and Herdr's menu

Herdr's `programs.json` (`$HERDR_APP_HOME` or `~/.config/herdr-app`) sits on top of its built-in program table;
entries with `run` are in the new-agent menu. When the Herdr home exists (and `--no-herdr-programs` is not given),
the installer merges, with node:

- `claude-maestro`: `{ name: "Claude Maestro", icon: "icons/claude.svg", run: ["intercom","maestro","claude"] }`
- `codex-maestro`: `{ name: "Codex Maestro", icon: "icons/codex.svg", run: ["intercom","maestro","codex"] }`

`icon` only when the file is in `<home>/icons/`. A missing file is made as `{"programs":{}}` first; every other key and
entry is kept; our two keys are replaced whole. Written to a temp file beside the real file (a symlink is resolved and stays a link), with its mode, then renamed (the temp file is removed on failure); not rewritten when nothing
changed. Invalid JSON (or a non-object `programs`): left untouched, with a warning that prints the two entries.
Afterwards, a `programs.error` newer than `programs.json` is printed, and a warning is printed when a login shell
cannot find `intercom` on PATH.

(Revised during the work: first planned as printed instructions only, until the file's format was confirmed.)

## Tests

Server: get, put, reset, unknown key, too long, agent 403, rendering, a start job with `prompt`. CLI: config
get/set/stdin/file/reset; a start that uses `job.prompt`; maestro argv for both harnesses, the cache, and the
unreachable server with and without a cache. Installer: settings-view.js installed; programs.json made from nothing, merged
keeping other entries and keys, idempotent, invalid JSON untouched, programs.error shown, --no-herdr-programs.
