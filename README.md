# intercom

Messaging between people and AI coding agents (Claude Code and Codex), across machines, tied to the issues in a
GitHub Project.

An agent working on an issue can ask a person a question, end its turn, and be **woken with the answer** when the
person replies, without anyone going back to its terminal. Issues assigned to a person show up as **cards**; a card
starts an agent on one of that person's machines, and what the agent does flows back to GitHub as the issue's
Status, a `needs-you` label and a few milestone comments.

## How it works

```
 developer machines (Herdr)                      server (docker compose)              GitHub
┌──────────────────────────────┐   HTTPS   ┌───────────────────────────────┐
│ Claude Code / Codex agents   │◄─────────►│ Caddy (TLS, only public port) │
│   └─ intercom CLI + hooks    │           │ app: Node, API + live updates │◄──────► Project (Status)
│ waker (every minute)         │           │   ├─ poller (30 s)            │  App /   Issues (labels,
│   └─ types replies into idle │           │   └─ outbox (retried writes)  │  bot     comments, body)
│      agents, starts cards    │           │ Postgres + nightly backups    │  token
│ Herdr panel for people       │           └───────────────────────────────┘
└──────────────────────────────┘
```

- **Server** (`server/`, `deploy/`): stores messages, agents, machines and cards; keeps cards and the GitHub
  Project in step (polls every 30 s by default; every write to GitHub goes through a retried, idempotent outbox).
- **`intercom` CLI** (`cli/intercom.mjs`, one file, Node standard library only): used by people, agents, the waker
  and the panel.
- **Waker** (`intercom wake`, a systemd user timer or launchd job): once a minute it types pending replies into
  agents that are idle (never over a person's unfinished typing), and runs card start jobs: a git worktree on
  branch `issue-<N>`, a Herdr terminal, the harness with the team's start prompt for that harness (see Settings) as its first prompt.
- **Harness wiring** (`integrations/`): a Claude Code skill and hooks, and a Codex `AGENTS.md` section and hooks,
  so agents register, ask, report status and say when they are done.
- **Herdr panel** (`mod/intercom/`): messages and open questions for people, inside Herdr.
  The panel reads the server through the CLI every 5 s (Messages) and 10 s (the board), each read at most 2 tries
  of 5 s (`--fast`). A read that has not ended after 90 s is given up and a new one starts, and after a sleep the
  panel reads again at once. When it has had no good read for 20 s it says so ("not updated for 40s, retrying…",
  with the error, if any) and keeps trying; **↻** in the panel header (and on the kanban) reads again now.
  The panel's groups (Messages and Board) fold when you click their header; the panel remembers which are folded.
  **Open board** in the panel opens a kanban tab with six columns: NEEDS YOU and RUNNING (agents), then Ready,
  In progress, In review and Done, which follow the card's GitHub Project Status. Backlog cards are not on the kanban;
  approve them from the panel's Board view. Toasts and opening agent tabs come from the side panel, so keep the panel running (it can be collapsed) when working from the kanban tab. The Approve form offers the provider, model and effort lists the server keeps, and the server refuses a value not in them; to add a model, edit `server/src/catalog.ts` and redeploy the server.
  Cards show assignee initials, the time in the current column (`⟶ 3d`), sub-issue progress (`2/5` with a bar) and a ✓ with a muted title once the issue is closed.
  The Done column shows only cards that entered it today; older ones are in a folded "Archive (N)" well at its bottom that pages in 30 at a time with "Earlier". Migration 007 gives existing cards `col_since` from their `updated_at` once, so right after the deploy the time in column is approximate.
  The kanban header shows when GitHub was last synced (or the last sync error), and **↻ Fetch now** (or `intercom sync`) asks the server to sync at once.
  Clicking a card's title opens an issue drawer (a pane on the right of the kanban, or in place of the list in the side panel; Esc or the back button closes it) with the GitHub description, comments and timeline as markdown, the card's actions, and a comment box; it is read from GitHub on demand and refreshed every minute while open.
  The board header (and the side panel's Board view) has Assignee, Label and Repo filters, each a searchable multi-select with counts (Label also offers No labels), and a Sort menu (board order, updated, created, number, title; ascending or descending, applied within each column); the choices are remembered per login.
  The kanban header has a Board | Table switch (also Shift+T, remembered): the table lists the same filtered cards, one row per card, a click on a column header sorts by it (a second click reverses; Shift+click goes back to the board's Sort menu), and a row opens the issue drawer.
  Keys on the board (kanban tab and side panel Board view; they do nothing while a text box has the keyboard):

  | Key | Does |
  | --- | --- |
  | arrows, `j` `k` `h` `l` | move the selection between cards and columns |
  | Enter, `o` | open the selected card's issue drawer |
  | Esc | close the drawer, open menu or form |
  | `/` | focus the text filter |
  | `g` | open the card on GitHub |
  | `a`, `s`, `r` | Approve, Start or Reply on the selected card, when it offers it (Reply answers the card's open question) |
  | `T` (Shift+T) | switch the kanban tab between Board and Table |
  | `?` | show the key help |

## Settings and the Maestro

Some settings are team-wide and kept on the server. Edit them from the panel's **Settings** view (beside Messages and
Board: Save, or Reset to go back to the default; each shows "default" or who changed it and when, and how many changes
it has had) or with `intercom config`. Every set and reset is kept in a history (`intercom config history <key>`), and
the server logs one line per write with the key, the person and the length, never the text.

| Key | What it is | Default |
| --- | --- | --- |
| `start_prompt.claude-code` | the first prompt of a card's agent in Claude Code | `/factory-lead {issues}` |
| `start_prompt.codex` | the first prompt of a card's agent in Codex | the issue title, body and done target, and how to use intercom |
| `maestro_prompt` | the Maestro's standing instructions | [`server/src/maestro-default.md`](server/src/maestro-default.md) |

The Claude Code default runs the `/factory-lead` skill: it must be installed on every machine that starts cards with
Claude Code, or set a different start prompt.

The start prompts are templates. The placeholders are `{issues}` (`#42`), `{number}` (`42`), `{repo}` (`owner/name`),
`{title}`, `{body}` (the issue text) and `{target}` (the done target); other text in braces is left as it is.
The server fills them when a machine takes the start job; an older server sends no prompt and the CLI uses its
built-in one.

```bash
intercom config                                    # every setting, with who changed it
intercom config get start_prompt.codex [--json]
intercom config set start_prompt.claude-code '/factory-lead {issues}'
intercom config set maestro_prompt - < maestro.md  # - reads stdin; or --file <path>
intercom config set -- start_prompt.codex '--x  y' # a value that starts with --: put -- before the key
intercom config reset maestro_prompt               # back to the default
intercom config history maestro_prompt [--json]    # every set and reset, newest first
```

Words after the key are joined with one space; for text whose spacing or line breaks matter, use `-` (stdin) or
`--file`.

**Maestro**: `intercom maestro [--as login] claude|codex [harness args...]` starts Claude Code or Codex with the
Maestro prompt as a standing instruction (Claude Code: `--append-system-prompt <text>`; Codex:
`-c developer_instructions=...`). The Maestro conducts its Herdr Space: it watches the Space's agents with `hc`,
answers routine questions, starts and approves cards when asked, nudges stuck agents, summarises, and leaves decisions
to people.

- **Its own identity.** The Maestro is an intercom agent, registered by the harness's session hook like a card's
  agent: `intercom maestro` gives it one ad-hoc task per person and Space (made once, remembered in
  `~/.config/intercom/maestro-tasks.json`). Its `status`, `reply`, `send` and `ask` come from "ana's agent on
  adhoc-7 (...)", not from the person. Approving, starting and archiving cards stay a person's acts on the server.
  With several people logged in on the machine and no `--as`, or outside an hc terminal, it runs without an identity
  (and says so).
- **The prompt** is cached in `~/.config/intercom/maestro.md` (mode 600). The cache is used when the server cannot be
  reached or answers 5xx (a proxy's 502/503), after at most two tries of 5 s. A server older than the settings answers
  404: that is an error, not a reason to use the cache.
- **Other agents.** The Maestro can message agents anywhere by address (`intercom agents`, `intercom send @tN`,
  `intercom ask --to @machine/tN`; see Addresses below). Outside its own Space it only sends intercom messages, and only
  when a person asked it to coordinate there; everything else stays inside its Space. It prefers `intercom send` over
  `hc send` for registered agents.
- **A customised `maestro_prompt` does not get new defaults.** A team that changed it keeps its own text when the
  default changes (as it did for agent addresses): compare it with `intercom config get maestro_prompt` and
  [`server/src/maestro-default.md`](server/src/maestro-default.md), and merge the new parts by hand.

The installer adds **Claude Maestro** and **Codex Maestro** to Herdr's new-agent menu: when the Herdr home
(`$HERDR_APP_HOME` or `~/.config/herdr-app`) exists, it merges two entries into its `programs.json` (made when
missing; every other entry and key is kept; re-running updates only these two; a symlinked `programs.json` stays a
link, and the file it points to keeps its mode). `--no-herdr-programs` skips this. If `programs.json` is not valid
JSON it is left alone, and the installer prints the entries to add by hand:

```json
"claude-maestro": { "name": "Claude Maestro", "icon": "icons/claude.svg", "run": ["intercom", "maestro", "claude"] },
"codex-maestro":  { "name": "Codex Maestro",  "icon": "icons/codex.svg",  "run": ["intercom", "maestro", "codex"] }
```

Herdr's `icons/` folder may not have these files: then the entry is written without `icon` (and should be added by
hand without it too). Herdr starts `run` as a program on PATH, so `~/.local/bin` must be on the PATH of your login
shell; the installer warns when it is not. If Herdr rejects the file, it keeps the last good one and writes why to
`programs.error` beside it; the installer prints that file when it is newer than its write.

## Quick tour

People:

```bash
intercom inbox                      # messages for you
intercom ls                         # open questions and requests: those waiting on you, and those you or your agents asked others
intercom reply <msg> "Use Redis."   # the agent that asked is woken with this; your own copy of <msg> is marked read
intercom dismiss [--silent] <msg>   # "mark replied": for an item you handled outside intercom; closes it, drops what is still undelivered to agents, and tells the agent that asked (unless --silent)
intercom send '#42' "Hold off on the migration"   # or @login, or all; inside a registered agent's terminal this sends as that agent (add --as <login> to send as yourself)
intercom board                      # your cards from the GitHub Project
intercom approve '#42' [--target T] [--harness H] [--model M] [--effort E]   # done target, harness, model, effort
intercom start '#42' --machine laptop-2   # one of your online machines that has the repo
intercom issue '#42' [--json]         # the GitHub issue with its comments and timeline (what the board's drawer shows)
intercom comment '#42' "Looks good"   # a GitHub comment on the issue, marked "(via intercom)"; long text: --file <path>, or - to read stdin
intercom archive [--keep] '#42'      # archiving a started card also removes its terminal and worktree on that machine when safe (branch kept); --keep skips this
```

Agents (told how by the skill / `AGENTS.md`):

```bash
intercom register --task '#42'
intercom ask "Redis or in-memory cache?"   # then end the turn; the answer is typed in later
intercom ask "Cache?" --option "Redis" --option "In-memory"   # proposed answers: the person picks one or writes another
intercom status "Tests green, writing docs"
intercom done "Added cache; PR #57"
intercom dismiss <short>                   # the person answered in this session: close the question
```

**Mark replied.** When a question was answered somewhere else (often in the agent's own terminal), mark it replied
instead of answering it again: **Mark replied** on its Needs you row, in its Respond drawer, or on its needs-you card
(and the issue drawer), or `intercom dismiss <msg>`. That closes the question. When the person who marks it is not the
agent, and the agent that asked is still running, it gets one reply: "Marked as answered outside intercom: no reply
will come through intercom…" (`--silent`, or `{ "notify": false }` in the API, skips it; the panel always tells). The
card follows as it does for an answer: its GitHub question comment gets "marked this as answered outside intercom",
and once no agent question is open and an agent still works on it, it goes back to running and loses `needs-you`.
✕ on WAITING ON OTHERS and WAITING TOO LONG does the same, so it also tells an agent that asked. An agent can
mark only its own questions, from its terminal; that tells nobody.

**Options.** `intercom ask`, `intercom request` and `intercom send --kind question|request` take `--option <text>`,
repeated (at most 10, each non-empty and at most 200 characters; the server refuses more). They are stored with the
message and returned in its JSON as `options` (an empty list when none). In the Herdr panel, **Respond** is the one
way to answer a message from the Messages list: each item under Needs you has a Respond button, and so does each item
under For you. It opens a drawer with the whole message, its task, who sent it and from where, the thread
so far, the proposed options as buttons, and a free-text box. Clicking an option picks it (it does not send); Send
posts the picked option, the text, or the option with the text as a note under it. That is the same as
`intercom reply <msg> <text>` (and it closes the question); Esc or ✕ closes the drawer. Answering a For you item sends
a reply to its sender and, once sent, marks the item read. A replied item leaves the list as soon as the reply is sent
(it comes back if the server still lists it a minute later). If a send fails, the text stays where it was typed and an
error line with **Retry** stays above the list until it is retried or dismissed; a retry, or Send pressed again on the
same text, never posts the message twice: the panel passes `--client-id <id>` (one per composed message) to
`intercom reply` and `intercom send`, and the server keeps one message per sender and client id. Board cards keep their own **Reply…** box (and the `r` key)
for the card's open question.
`intercom ls` shows the options after a needs-you item.

**Addresses: agents messaging agents.** Any agent can be named, on any machine, so agents (and the Maestro) can work
together through intercom:

| Address | Means |
| --- | --- |
| `@ana/laptop/t3` | the agent in terminal t3 of machine laptop, run by ana (an agent's full address) |
| `@laptop/t3` | that terminal on that machine, whoever runs it |
| `@t3` | terminal t3 on your own machine |
| `@issue-42`, `@adhoc-7` | the agent working on #42 (any repo) or adhoc-7 |
| `agent:1f3a9c2e` | one agent by id (8+ hex digits); used when a machine name has characters an address cannot hold |
| `@ana` | the person ana: a login always wins over a terminal with that name |

```bash
intercom agents                     # who can be addressed (alias: who); --here, --mine, --task '#42', --json
intercom whoami                     # your own address, the one others write to (`intercom me` shows it too)
intercom send @laptop/t3 "I changed the users schema, rebase before you push"
intercom ask --to @m1/t8 "Is the payments API frozen?"   # then end the turn; the answer is typed in later
intercom request review --to @ana/laptop/t3 "PR #57 touches your module"
```

The server resolves an address when the message is sent: exactly one active agent (not you) must match, else it
answers with what is unknown, or with the candidates when several match (use a longer address or `agent:<id>`). The
message goes to that agent only; its context is that agent's task unless `--task` says otherwise; replies come back to
whoever asked. Messages between agents never move cards or write to GitHub. An agent may send at most 60 messages an
hour to agents (`INTERCOM_AGENT_MSGS_PER_HOUR`), and a reply thread stops after 8 agent messages in a row with no
person in it (`INTERCOM_AGENT_CHAIN_MAX`); people are never limited. New machine names must be letters, digits, `.`,
`_` or `-`.

Text that starts with `--` is read as a flag. Put `--` before such text: `intercom ask -- "--force no longer works, why?"`.

## Getting started

1. **Server** (commands run on the server): a small Linux VM with Docker and a DNS name (with Cloudflare: DNS only, not proxied). Follow [deploy/README.md](deploy/README.md): `.env`,
   `docker compose up -d --build`, health check, backups.
2. **GitHub Project sync** (optional, on the server): connect one GitHub Project, either with a **GitHub App** (projects owned by
   an organization; recommended) or a **bot account's classic token** (projects owned by a personal account).
   Setup and the `github-check` command are in [deploy/README.md](deploy/README.md#github-project-sync-on-the-server).
3. **Each developer machine** (commands run on that machine, never on the server; needs `node`, `jq`, Herdr's `hc`, and Claude Code and/or Codex; `gh` logged in as
   yourself, or run `intercom login --token <github-token>` after installing):
   ```bash
   git clone https://github.com/binaryversion/ai-agents-intercom.git && cd ai-agents-intercom
   bash integrations/install.sh --server https://intercom.example.com --machine <name>
   intercom repo add <owner>/<repo> ~/code/<repo>
   ```

People log in with their own GitHub account; who may use a server is set by `INTERCOM_GITHUB_ORG` (members of an
organization) and/or `INTERCOM_ALLOWED_USERS`.

## Security notes

- Only Caddy is published; the app and Postgres are on internal networks.
- Any agent on a server can message any agent on it (`@machine/terminal`), as `task:` and `all` already allowed: the
  server is the trust boundary. Agents are told that another agent's message is a colleague's request, not their
  person's order. Agent-to-agent traffic is rate-limited (see Addresses above).
- Tokens are stored as SHA-256 hashes. The GitHub App's private key stays on the server (`deploy/secrets/`,
  git-ignored, mounted read-only) and is never logged.
- An agent started from a card receives the issue text as its first instruction (through the start prompt's
  `{title}` and `{body}`, when the template uses them): anyone who can edit issues in the
  connected project can steer those agents. Connect projects whose writers you trust.
- A card's worktree is created on branch `issue-<N>` from the current HEAD of the repo checkout registered with
  `intercom repo add` (not from the default branch): keep that checkout on the branch you want agents to start from.
- The card's model and effort are checked by the server against its catalog (`server/src/catalog.ts`) when they are
  approved, then passed to the harness (`--effort` for Claude Code, a `model_reasoning_effort` override for Codex). If a
  harness drops a model the catalog still lists, the harness exits at start and the card shows a failed start; update
  the catalog and redeploy the server.
- Archiving a card whose start is in progress does not stop the agent that start creates. Cleanup never kills a running
  harness: the agent is only surfaced, as a "left: ... still runs ..." warning on the archived card.
- The first time Claude Code runs in a new worktree it may stop at its "trust this folder" prompt. Open the agent's
  Herdr tab and answer it once; the agent then continues with the issue as its prompt.

## Development

| What | Command |
|---|---|
| Test database (once; reused by server and CLI tests) | `docker run -d --name intercom-testdb -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:17-alpine` |
| Server tests | `cd server && npm test` |
| CLI tests | `cd cli && node --test --test-concurrency=1 test/` |
| Installer test | `bash integrations/test/install.test.sh` |
| Mod tests | `for f in mod/intercom/test/*.test.mjs; do node "$f"; done` |
| End to end (docker, real `hc`, fake GitHub) | `bash e2e/run.sh` ([e2e/README.md](e2e/README.md)) |

Server: Node 24 running TypeScript directly (type stripping), dependencies `pg` and `ws` only. Designs and plans:
[docs/superpowers/specs](docs/superpowers/specs) and [docs/superpowers/plans](docs/superpowers/plans).

## License

[Apache License 2.0](LICENSE)
