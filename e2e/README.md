# End-to-end check

`bash e2e/run.sh` runs intercom end to end on one computer, the way two people and an agent would use it. It prints
`E2E OK` on success and exits non-zero with `E2E FAILED: <what>` at the first failed check.

## What it covers

- The real deployment stack (`deploy/compose.yml`: Caddy, app, Postgres) as compose project `intercom-e2e`, served
  at `https://localhost` through Caddy. `compose.e2e.yml` adds a fake GitHub API (`fake-github.mjs`: token `gh-ana`
  is ana, `gh-bob` is bob), and the app runs with `INTERCOM_ALLOWED_USERS=ana,bob`.
- TLS is verified: the CLI trusts Caddy's local root certificate (copied out of the container) through
  `NODE_EXTRA_CA_CERTS`.
- Two "machines" are two temporary `INTERCOM_HOME` dirs: `machine-a` (ana) and `machine-b` (bob). Each runs
  `setup`, `login --token`, `machine add`.
- The agent is a real hc terminal (`hc run --bg bash`) running `fake-agent.mjs`, a stand-in harness that reports
  its status to hc (OSC 7501) as a coding agent does, naming itself `claude-code` (the harness it registers with):
  `idle` at start, `working` while text is typed, then `done`.
  A plain bash shell reports no status, so the waker would never type into it. Agent commands run with
  `HC_TERMINAL_ID` set to that terminal, as if run inside it.

The flow:

1. The agent registers on a new `adhoc-N` task, and the terminal gets its `intercom.agent` label.
2. The agent `ask`s a question. It is in ana's `ls --json` `needsYou`, and not in bob's.
3. ana replies (the question leaves her `needsYou`). Nothing is on the agent's screen yet. `intercom wake` on
   machine-a types it: `hc read` shows `[intercom] Reply from ana` and the reply text.
4. bob sends a question to `all`. After the agent's turn ends, the next wake types
   `[intercom] Question from bob on all` into the terminal.
5. ana sends a question to the agent's task and the agent answers with `intercom reply`: the reply is in ana's
   `inbox --json` (the panel's "For you" list reads the same inbox).
6. Agent addresses (#169): bob's agent runs in a second hc terminal on machine-b. Its `whoami` is
   `@bob/machine-b/<terminal>` and `intercom agents` lists it. ana's agent runs `ask --to @machine-b/<terminal>`; the
   question is not in bob's `needsYou`; `intercom wake` on machine-b types it into bob's agent (with the
   `intercom send @ana/machine-a/...` hint); bob's agent replies and the wake on machine-a types the answer into ana's
   agent. The second terminal is removed on exit.
7. The agent runs `done`. The message is in `recent` for both ana and bob.

## GitHub Project flow

`fake-github.mjs` also serves the project (GraphQL `ProjectItems`/`SetStatus`, REST comments, labels, issues, same
shapes as the server tests' `FakeGithub`) for project `acme/1`; `compose.e2e.yml` turns sync
on with a 2 s poll **as a GitHub App** (the mode customers use). `run.sh` generates an RSA key pair per run
(`openssl genpkey`, in a temp dir removed on exit) and mounts it into the app (`/run/intercom-secrets/github-app.pem`)
and the fake. The fake serves `GET /app`, `GET /orgs|users/:owner/installation` and `POST /app/installations/:id/access_tokens`,
verifies the App JWT (RS256, claims) against the public key, issues 1-hour installation tokens and accepts only those on
`/graphql` and `/repos`. Before the card flow, `docker compose exec app node src/github-check.ts` must exit 0 and the
app log must contain `github check: identity: app`. Control routes: `POST /_test/issues`, `GET /_test/issues/:owner/:repo/:number` (run.sh reaches
them with `compose exec`). The waker's agent command is `INTERCOM_HARNESS_CMD_CLAUDE_CODE=node e2e/fake-agent.mjs`,
so no real Claude starts. Steps, on machine-a with a local git repo registered as `acme/widgets`:

7. Issue #7 assigned to ana appears on her board as `todo` (not on bob's).
8. `approve '#7' --target local` and `start --machine machine-a` (short form, the stack sets `INTERCOM_DEFAULT_REPO`),
   then `wake`: a second hc terminal runs in the `issue-7` worktree, labelled with the agent id; GitHub Status is `In progress` with a start comment.
9. The agent asks: GitHub has the `needs-you` label and the question comment.
10. ana replies: the comment holds the answer, the label is gone, the card is `running`.
11. The agent runs `done`: card `done`, Status `Done`, done comment; exactly 3 comments on #7.

The script kills and removes that second terminal too (found from the board), and no other.

## Prerequisites

- Docker with the compose plugin; ports 80 and 443 free on this computer.
- `hc` (herdr-core) running, plus `node` (>= 18), `jq`, `curl`, `openssl`.
- Network access for the first run (it builds the app image and pulls `caddy`, `postgres` and `node` images).

## Running

```
bash e2e/run.sh
```

It takes about 30–60 seconds. On exit, success or failure, it kills and removes the hc terminal it created (and no other),
runs `docker compose -p intercom-e2e … down -v`, and removes its temporary dirs. It never reads or writes
`~/.config/intercom`.

The fake GitHub here (`e2e/fake-github.mjs`) is a hand-kept, smaller copy of `FakeGithub` in `server/test/helpers.ts`. When the server starts using a new GitHub route or field, add it to both.
