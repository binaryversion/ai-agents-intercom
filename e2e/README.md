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
6. The agent runs `done`. The message is in `recent` for both ana and bob.

## Prerequisites

- Docker with the compose plugin; ports 80 and 443 free on this computer.
- `hc` (herdr-core) running, plus `node` (>= 18), `jq`, `curl`.
- Network access for the first run (it builds the app image and pulls `caddy`, `postgres` and `node` images).

## Running

```
bash e2e/run.sh
```

It takes about 30–60 seconds. On exit, success or failure, it kills and removes the hc terminal it created (and no other),
runs `docker compose -p intercom-e2e … down -v`, and removes its temporary dirs. It never reads or writes
`~/.config/intercom`.
