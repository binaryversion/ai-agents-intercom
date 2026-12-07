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
  branch `issue-<N>`, a Herdr terminal, the harness with the issue as its first prompt.
- **Harness wiring** (`integrations/`): a Claude Code skill and hooks, and a Codex `AGENTS.md` section and hooks,
  so agents register, ask, report status and say when they are done.
- **Herdr panel** (`mod/intercom/`): messages and open questions for people, inside Herdr.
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
  | `a`, `s`, `r` | Approve, Start or Reply on the selected card, when it offers it |
  | `T` (Shift+T) | switch the kanban tab between Board and Table |
  | `?` | show the key help |

## Quick tour

People:

```bash
intercom inbox                      # messages for you
intercom ls                         # open questions and requests
intercom reply <msg> "Use Redis."   # the agent that asked is woken with this
intercom dismiss <msg>              # for an item you handled outside intercom: closes it and drops what is still undelivered to agents
intercom send '#42' "Hold off on the migration"   # or @login, or all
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
intercom status "Tests green, writing docs"
intercom done "Added cache; PR #57"
```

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
- Tokens are stored as SHA-256 hashes. The GitHub App's private key stays on the server (`deploy/secrets/`,
  git-ignored, mounted read-only) and is never logged.
- An agent started from a card receives the issue text as its first instruction: anyone who can edit issues in the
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
| End to end (docker, real `hc`, fake GitHub) | `bash e2e/run.sh` ([e2e/README.md](e2e/README.md)) |

Server: Node 24 running TypeScript directly (type stripping), dependencies `pg` and `ws` only. Designs and plans:
[docs/superpowers/specs](docs/superpowers/specs) and [docs/superpowers/plans](docs/superpowers/plans).

## License

[Apache License 2.0](LICENSE)
