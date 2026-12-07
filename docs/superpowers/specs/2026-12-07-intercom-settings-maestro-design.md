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
```

`server/src/settings.ts`:

- `DEFAULTS`: the known keys and their defaults, in code. A key without a row has its default.
  - `start_prompt.claude-code`: `/factory-lead {issues}`
  - `start_prompt.codex`: today's built-in prompt as a template (`Work on GitHub issue {repo}#{number}: {title}. ...`)
  - `maestro_prompt`: the text of `server/src/maestro-default.md`, read once at load.
- `readSettings(db)` → `{ [key]: { value, default, isDefault, updatedBy, updatedAt } }` (`updatedBy`/`updatedAt` null
  for a default).
- `writeSetting(db, login, key, value)`: unknown key → 400 `bad_request`; value not a string or null → 400; longer
  than 20,000 characters → 400. `null`, an empty or blank string, or a value equal to the default deletes the row
  (reset); otherwise an upsert.
- `renderStartPrompt(template, job)` replaces, in one pass, `{issues}` (`#N`), `{number}`, `{repo}`, `{title}`,
  `{body}` (empty when null) and `{target}`; any other brace text is left as it is. Values put in are not scanned
  again, so an issue body with `{title}` in it stays as written.

Routes:

- `GET /api/v1/settings` (person, machine) → the object above.
- `PUT /api/v1/settings/:key` `{ value }` (person) → the updated entry.

Start jobs (`machineJobs`) carry `prompt`: the job's harness template rendered for it. A harness with no template key
gets no `prompt`.

## CLI

- The start uses `job.prompt` when present, else the built-in `firstPrompt(job)` (an older server).
- `intercom config [get [key]] [--json]`, `intercom config set <key> <value|->` (`-` reads stdin;
  `--file <path>` reads a file, used by the panel since Herdr's `exec` cannot pass stdin),
  `intercom config reset <key>`.
- `intercom maestro claude|codex [args...]`: `GET /settings` as the person (or the machine when no person is logged
  in); writes `maestro_prompt` to `INTERCOM_HOME/maestro.md` (mode 600) on success. When the server cannot be
  reached (exit code 2) it uses that cached file; with no cache it fails. A 4xx (e.g. not logged in) is an error, not
  a reason to use the cache.
  - Claude Code: `claude --append-system-prompt-file <cache> ...args`.
  - Codex: `codex -c developer_instructions=<TOML string> ...args`. `developer_instructions` was found in the
    codex 0.174.0 binary (`strings`) and checked with `codex debug prompt-input -c developer_instructions="..."`:
    the text shows up as a `developer` message ahead of the session's other developer context.
  - The harness binary comes from `INTERCOM_HARNESS_CMD_CLAUDE_CODE` / `INTERCOM_HARNESS_CMD_CODEX` or `claude` /
    `codex` on PATH. Node cannot replace its process, so it spawns the harness with inherited stdio, forwards
    SIGINT/SIGTERM/SIGHUP, and exits with the child's code. `INTERCOM_MAESTRO_DRY_RUN=1` prints the argv as JSON
    instead (tests).

## Maestro default prompt

`server/src/maestro-default.md`: role, tools (`hc ls/get/read/wait/send`, intercom commands), duties, limits. Plain,
short, imperative.

## Panel

A third tab, Settings, beside Messages and Board, drawn by `mod/intercom/settings-view.js` (`SettingsView`). One
Textarea per key (Maestro taller), its label and help (placeholders listed for the start prompts), a status line
("default" or "changed by X, date"), Save and Reset. Loaded with `intercom config get --json` when the tab opens and
after each save; saved through a private temp file and `intercom config set <key> --file <path>`; reset with
`intercom config reset <key>`. The TextareaStates are made in `init` (never in render). A loaded value does not
overwrite a box the person has edited and not saved.

## Installer and Herdr's menu

Herdr's `programs.json` (`$HERDR_APP_HOME` or `~/.config/herdr-app`) sits on top of its built-in program table;
entries with `run` are in the new-agent menu. When the Herdr home exists (and `--no-herdr-programs` is not given),
the installer merges, with node:

- `claude-maestro`: `{ name: "Claude Maestro", icon: "icons/claude.svg", run: ["intercom","maestro","claude"] }`
- `codex-maestro`: `{ name: "Codex Maestro", icon: "icons/codex.svg", run: ["intercom","maestro","codex"] }`

`icon` only when the file is in `<home>/icons/`. A missing file is made as `{"programs":{}}` first; every other key and
entry is kept; our two keys are replaced whole. Written to a temp file and renamed; not rewritten when nothing
changed. Invalid JSON (or a non-object `programs`): left untouched, with a warning that prints the two entries.
Afterwards, a `programs.error` newer than `programs.json` is printed, and a warning is printed when a login shell
cannot find `intercom` on PATH.

(Revised during the work: first planned as printed instructions only, until the file's format was confirmed.)

## Tests

Server: get, put, reset, unknown key, too long, agent 403, rendering, a start job with `prompt`. CLI: config
get/set/stdin/file/reset; a start that uses `job.prompt`; maestro argv for both harnesses, the cache, and the
unreachable server with and without a cache. Installer: settings-view.js installed; programs.json made from nothing, merged
keeping other entries and keys, idempotent, invalid JSON untouched, programs.error shown, --no-herdr-programs.
