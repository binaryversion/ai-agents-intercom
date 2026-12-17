#!/usr/bin/env bash
# End-to-end check: the compose stack behind Caddy (https://localhost), two "machines" (two INTERCOM_HOME dirs),
# ana's agent in a real hc terminal, bob on the other machine. Prints `E2E OK` on success; exits non-zero on the
# first failed assertion. Tears everything down on exit, success or not.
set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
CLI="$REPO/cli/intercom.mjs"
PROJECT=intercom-e2e
WORK=$(mktemp -d "${TMPDIR:-/tmp}/intercom-e2e.XXXXXX")
A="$WORK/machine-a"   # ana's computer, runs the agent
B="$WORK/machine-b"   # bob's computer
TERM_ADDR=""          # the hc terminal this script creates for the phase-1 agent
ISSUE_TERM=""         # the hc terminal the waker starts for issue #7 (stand-in agent); the only other one it touches
TERM_B=""             # the hc terminal this script creates for bob's agent on machine-b (agent addresses)

# Never act on the terminal this script was started from.
unset HC_TERMINAL_ID INTERCOM_USER INTERCOM_TASK
# The waker starts agents with this command instead of the real `claude`.
export INTERCOM_HARNESS_CMD_CLAUDE_CODE="node $REPO/e2e/fake-agent.mjs"

compose() {
  docker compose -p "$PROJECT" --env-file "$WORK/env" \
    -f "$REPO/deploy/compose.yml" -f "$REPO/e2e/compose.e2e.yml" "$@"
}

cleanup() {
  local code=$?
  set +e
  # Issue #7's terminal: only killed when hc shows it labelled with the card's agent id (an address may be reused).
  if [ -d "$A" ]; then
    local card cterm cagent
    card=$(on_a board --json 2>/dev/null | jq -r '.cards[] | select(.number == 7) | [.terminal // "-", .agentId // "-"] | @tsv')
    IFS=$'\t' read -r cterm cagent <<<"$card"   # "-" stands for empty: read would merge a leading empty tab field away
    [ "$cterm" = "-" ] && cterm=""; [ "$cagent" = "-" ] && cagent=""
    if [ -n "$cterm" ] && [ -n "$cagent" ]; then
      if [ "$(hc get "$cterm" --json 2>/dev/null | jq -r '.labels["intercom.agent"] // empty')" = "$cagent" ]; then
        hc kill "$cterm" >/dev/null 2>&1; hc rm "$cterm" >/dev/null 2>&1
      else
        echo "cleanup: terminal $cterm is not labelled for #7's agent; leaving it alone" >&2
      fi
    fi
  fi
  if [ -n "$TERM_ADDR" ]; then hc kill "$TERM_ADDR" >/dev/null 2>&1; hc rm "$TERM_ADDR" >/dev/null 2>&1; fi
  if [ -n "$TERM_B" ]; then hc kill "$TERM_B" >/dev/null 2>&1; hc rm "$TERM_B" >/dev/null 2>&1; fi
  if [ -f "$WORK/env" ]; then compose down -v --remove-orphans >/dev/null 2>&1; fi
  rm -rf "$WORK"
  exit "$code"
}
trap cleanup EXIT INT TERM

step() { printf '== %s\n' "$*"; }
fail() { printf 'E2E FAILED: %s\n' "$*" >&2; exit 1; }

# intercom as a person on a machine: on_a / on_b <args…>
on_a() { INTERCOM_HOME="$A" node "$CLI" "$@"; }
on_b() { INTERCOM_HOME="$B" node "$CLI" "$@"; }
# intercom as the agent inside the hc terminal (as if run there)
agent() { INTERCOM_HOME="$A" HC_TERMINAL_ID="$TERM_ADDR" node "$CLI" "$@"; }
# bob's agent on machine-b, in its own hc terminal
agentb() { INTERCOM_HOME="$B" HC_TERMINAL_ID="$TERM_B" node "$CLI" "$@"; }
# the same for the agent the waker started on issue #7
agent7() { INTERCOM_HOME="$A" HC_TERMINAL_ID="$ISSUE_TERM" node "$CLI" "$@"; }

# the fake GitHub is only reachable from inside the compose network: use its control routes from there
gh_fake() { compose exec -T fake-github node -e '
  const [method, path, body] = process.argv.slice(1);
  fetch("http://localhost:8080" + path, { method, body: body || undefined })
    .then(async (r) => { process.stdout.write(await r.text()); process.exit(r.ok ? 0 : 1); });' "$@"; }
gh_issue() { gh_fake GET /_test/issues/acme/widgets/7; }
issue_has() { gh_issue | jq -e "$1" >/dev/null; }
card7() { on_a board --json | jq -r '.cards[] | select(.number == 7) | '"$1"; }
card7_is() { [ "$(card7 "$1")" = "$2" ]; }
board_has_todo() { on_a board | grep -Eq '^#7 +todo'; }
terminal_idle() { [ "$(hc get "$ISSUE_TERM" --json | jq -r '.status.state // "none"')" = idle ]; }

# until <seconds> <description> <command…>: retry the command once a second
until_ok() {
  local secs=$1 what=$2; shift 2
  local last=""
  for _ in $(seq "$secs"); do
    last=$("$@" 2>&1) && return 0
    sleep 1
  done
  fail "timed out after ${secs}s waiting for: $what${last:+ (last output: $(printf '%s' "$last" | tail -n 3))}"
}

term_state() { hc get "$TERM_ADDR" --json | jq -r '.status.state // "none"'; }
b_ready() { case "$(hc get "$TERM_B" --json | jq -r '.status.state // "none"')" in idle|done) return 0 ;; *) return 1 ;; esac; }
screen_b_has() { hc read "$TERM_B" | grep -qF -- "$1"; }
term_ready() { case "$(term_state)" in idle|done) return 0 ;; *) return 1 ;; esac; }
screen_has() { hc read "$TERM_ADDR" | grep -qF -- "$1"; }

for bin in docker hc node jq curl openssl; do command -v "$bin" >/dev/null || fail "$bin is not installed"; done

# ---------- stack ----------

step "generate this run's GitHub App key pair (removed on exit with the temp dir)"
KEYS="$WORK/keys"
mkdir -p "$KEYS"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$KEYS/github-app.pem" 2>/dev/null
openssl pkey -in "$KEYS/github-app.pem" -pubout -out "$KEYS/public.pem"
# the app container runs as uid 1000 (not this user): the bind-mounted files must be world-readable; they are throwaway
chmod 755 "$KEYS"; chmod 644 "$KEYS"/*.pem

step "start the stack (caddy, app, postgres, fake GitHub; sync as a GitHub App)"
cat > "$WORK/env" <<EOF
INTERCOM_DOMAIN=localhost
POSTGRES_PASSWORD=e2e-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
INTERCOM_ALLOWED_USERS=ana,bob
INTERCOM_GITHUB_API_URL=http://fake-github:8080
E2E_KEYS=$KEYS
EOF
compose up -d --build --wait caddy app postgres fake-github >/dev/null 2>&1 || {
  compose logs --tail 50 >&2 || true
  fail "docker compose up failed"
}

# Caddy's internal CA signs the localhost certificate; trust it for this run only.
until_ok 30 "Caddy's local root certificate" compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$WORK/root.crt"
export NODE_EXTRA_CA_CERTS="$WORK/root.crt"
until_ok 60 "https://localhost/api/v1/health" curl -fsS --cacert "$WORK/root.crt" https://localhost/api/v1/health

step "the manual GitHub check passes and the start check was logged (identity: app)"
compose exec -T app node src/github-check.ts || fail "docker compose exec app node src/github-check.ts did not exit 0"
app_log_has() { compose logs app 2>&1 | grep -qF -- "$1"; }
until_ok 20 "'github check: identity: app' in the app log" app_log_has "github check: identity: app"
app_log_has "github check: PROBLEM" && fail "the start check logged a PROBLEM"

# ---------- two machines ----------

step "machine-a: ana logs in and registers the machine"
on_a setup https://localhost >/dev/null
on_a login --token gh-ana >/dev/null
on_a machine add machine-a >/dev/null

step "machine-b: bob logs in and registers the machine"
on_b setup https://localhost >/dev/null
on_b login --token gh-bob >/dev/null
on_b machine add machine-b >/dev/null

# ---------- the agent ----------

step "start a real hc terminal (bash) running the stand-in agent"
mkdir -p "$WORK/cwd"
TERM_ADDR=$(hc run --bg --json --no-parent --no-notify --name "intercom-e2e-$$" --cwd "$WORK/cwd" bash | jq -r .address)
[ -n "$TERM_ADDR" ] && [ "$TERM_ADDR" != null ] || fail "hc run did not return a terminal address"
echo "   terminal $TERM_ADDR"
hc send "$TERM_ADDR" "node $REPO/e2e/fake-agent.mjs" >/dev/null
until_ok 20 "agent in $TERM_ADDR to report idle" term_ready

step "ana's agent registers on a new adhoc task"
reg=$(agent register --harness claude-code --json)
TASK=$(jq -r .task <<<"$reg")
[[ "$TASK" =~ ^adhoc-[0-9]+$ ]] || fail "expected an adhoc-N task, got: $reg"
[ "$(hc get "$TERM_ADDR" --json | jq -r '.labels["intercom.agent"]')" = "$(jq -r .agentId <<<"$reg")" ] \
  || fail "terminal $TERM_ADDR is not labelled with the agent id"
echo "   task $TASK"

step "the agent asks a question"
q=$(agent ask --json "Which port should the cache listen on?")
QID=$(jq -r .id <<<"$q"); QSHORT=$(jq -r .short <<<"$q")

step "the question needs ana, not bob"
on_a ls --json | jq -e --arg id "$QID" 'any(.needsYou[]; .id == $id)' >/dev/null \
  || fail "question $QSHORT is not in ana's needsYou"
on_b ls --json | jq -e --arg id "$QID" 'any(.needsYou[]; .id == $id) | not' >/dev/null \
  || fail "question $QSHORT is in bob's needsYou"

step "ana replies; the waker on machine-a types the reply into the agent's terminal"
on_a reply "$QSHORT" "Use 6380." >/dev/null
screen_has "[intercom] Reply from ana" && fail "reply was on screen before any wake"
on_a ls --json | jq -e --arg id "$QID" 'any(.needsYou[]; .id == $id) | not' >/dev/null \
  || fail "answered question $QSHORT is still in ana's needsYou"
on_a wake
screen_has "[intercom] Reply from ana" || fail "hc read $TERM_ADDR has no '[intercom] Reply from ana'"
screen_has "Use 6380." || fail "hc read $TERM_ADDR does not show the reply text"

step "bob asks everyone; the agent receives it on the next wake"
b=$(on_b send all "Is anyone changing the deploy scripts today?" --kind question --json)
BSHORT=$(jq -r .short <<<"$b")
until_ok 20 "agent in $TERM_ADDR to finish its turn" term_ready
on_a wake
screen_has "[intercom] Question from bob on all" || fail "hc read $TERM_ADDR has no '[intercom] Question from bob on all'"
screen_has "[msg $BSHORT]" || fail "hc read $TERM_ADDR does not show bob's message id $BSHORT"

step "ana asks the task a question; the agent's reply reaches ana's inbox"
aq=$(on_a send "$TASK" "Did the tests pass?" --kind question --json)
AQSHORT=$(jq -r .short <<<"$aq")
ar=$(agent reply "$AQSHORT" "Yes, all green." --json)
ARID=$(jq -r .id <<<"$ar")
[ "$(jq -r .from.kind <<<"$ar")" = agent ] || fail "the reply to $AQSHORT was not sent as the agent: $ar"
on_a inbox --json | jq -e --arg id "$ARID" 'any(.items[]; .msg.id == $id and .msg.kind == "reply")' >/dev/null \
  || fail "the agent's reply to $AQSHORT is not in ana's inbox"

step "agent addresses: bob's agent runs on machine-b in its own terminal"
TERM_B=$(hc run --bg --json --no-parent --no-notify --name "intercom-e2e-b-$$" --cwd "$WORK/cwd" bash | jq -r .address)
[ -n "$TERM_B" ] && [ "$TERM_B" != null ] || fail "hc run did not return a terminal address for machine-b"
echo "   terminal $TERM_B"
hc send "$TERM_B" "node $REPO/e2e/fake-agent.mjs" >/dev/null
until_ok 20 "agent in $TERM_B to report idle" b_ready
agentb register --harness claude-code >/dev/null
ADDR_B="@bob/machine-b/$TERM_B"
agentb whoami | grep -qxF -- "$ADDR_B" || fail "bob's agent's whoami is not $ADDR_B"
on_a agents --json | jq -e --arg a "$ADDR_B" 'any(.agents[]; .address == $a)' >/dev/null \
  || fail "$ADDR_B is not in intercom agents"

step "ana's agent asks bob's agent on the other machine; machine-b's waker types it there"
until_ok 20 "agent in $TERM_ADDR to finish its turn" term_ready
x=$(agent ask --json --to "@machine-b/$TERM_B" "Is the deploy script frozen?")
XSHORT=$(jq -r .short <<<"$x")
[ "$(jq -r .to <<<"$x")" = "$ADDR_B" ] || fail "the question did not go to $ADDR_B: $x"
on_b ls --json | jq -e --arg id "$(jq -r .id <<<"$x")" 'any(.needsYou[]; .id == $id) | not' >/dev/null \
  || fail "a question to bob's agent is in bob's needsYou"
on_b wake
screen_b_has "[msg $XSHORT]" || fail "hc read $TERM_B does not show the question $XSHORT"
screen_b_has "intercom send @ana/machine-a/$TERM_ADDR" || fail "hc read $TERM_B does not say how to write back to ana's agent"

step "bob's agent replies; machine-a's waker types the answer into ana's agent"
until_ok 20 "agent in $TERM_B to finish its turn" b_ready
agentb reply "$XSHORT" "Frozen until Friday." >/dev/null
until_ok 20 "agent in $TERM_ADDR to be ready" term_ready
on_a wake
screen_has "Frozen until Friday." || fail "hc read $TERM_ADDR does not show bob's agent's answer"
agentb unregister >/dev/null

step "the agent reports done; it shows in recent"
d=$(agent done --json "Cache listens on 6380.")
DID=$(jq -r .id <<<"$d")
for who in on_a on_b; do
  "$who" ls --json | jq -e --arg id "$DID" 'any(.recent[]; .id == $id and .subkind == "done")' >/dev/null \
    || fail "done message is not in recent (${who#on_})"
done

# ---------- GitHub Project flow ----------

step "machine-a has a git checkout of acme/widgets and reports it"
mkdir -p "$WORK/widgets"
git -C "$WORK/widgets" init -q
git -C "$WORK/widgets" -c user.name=e2e -c user.email=e2e@example.com commit -q --allow-empty -m "initial commit"
on_a repo add acme/widgets "$WORK/widgets" >/dev/null
on_a wake

step "issue #7 assigned to ana appears on her board as todo"
gh_fake POST /_test/issues '{"repo":"acme/widgets","number":7,"title":"Add the cache","body":"Cache things.","assignees":["ana"],"status":"Backlog"}' >/dev/null
until_ok 40 "#7 todo on ana's board" board_has_todo
on_b board --json | jq -e 'any(.cards[]; .number == 7) | not' >/dev/null || fail "#7 is on bob's board"

step "ana approves #7 (target local) and starts it on machine-a; the waker starts the agent"
on_a approve '#7' --target local >/dev/null
on_a start '#7' --machine machine-a >/dev/null
card7_is .column running || fail "#7 is not running after start"
on_a wake
ISSUE_TERM=$(card7 '.terminal // empty')
[ -n "$ISSUE_TERM" ] || fail "#7 has no terminal after the wake: $(on_a board --json)"
echo "   terminal $ISSUE_TERM"
WT="$WORK/widgets-worktrees/issue-7"
[ -d "$WT" ] || fail "no worktree at $WT"
[ "$(git -C "$WT" rev-parse --abbrev-ref HEAD)" = issue-7 ] || fail "the worktree is not on branch issue-7"
[ "$(hc get "$ISSUE_TERM" --json | jq -r '.labels["intercom.agent"]')" = "$(card7 .agentId)" ] \
  || fail "terminal $ISSUE_TERM is not labelled with the agent id"
until_ok 20 "#7's agent in $ISSUE_TERM to report idle" terminal_idle
until_ok 40 "GitHub Status In progress and the start comment on #7" \
  issue_has '.status == "In progress" and ([.comments[] | select(contains("intercom:start:"))] | length) == 1'

step "the stand-in agent asks a question; GitHub gets the needs-you label and a question comment"
q7=$(agent7 ask --json "Redis or memcached?")
Q7=$(jq -r .short <<<"$q7")
until_ok 40 "needs-you label and question comment on #7" \
  issue_has '(.labels | index("needs-you")) != null and any(.comments[]; contains("Redis or memcached?"))'
on_a ls --json | jq -e --arg id "$(jq -r .id <<<"$q7")" 'any(.needsYou[]; .id == $id and .task == "#7")' >/dev/null \
  || fail "the agent's question is not in ana's needsYou on task #7"
card7_is .column needs_you || fail "#7 is not needs_you after the question"

step "ana replies; the comment holds the answer, the label is gone, the card is running"
on_a reply "$Q7" "Redis." >/dev/null
until_ok 40 "answer in the question comment and label removed on #7" \
  issue_has '(.labels | index("needs-you")) == null and any(.comments[]; contains("Redis or memcached?") and contains("Redis."))'
card7_is .column running || fail "#7 is not running after the reply"

step "the agent reports done; card done, Status Done, done comment"
agent7 done --json "Cache added." >/dev/null
card7_is .column done || fail "#7 is not done after the agent's done"
until_ok 40 "Status Done and the done comment on #7" \
  issue_has '.status == "Done" and any(.comments[]; contains("Cache added."))'

step "GitHub has exactly 3 comments on #7 (start, question, done)"
issue_has '(.comments | length) == 3' || fail "expected 3 comments on #7, got: $(gh_issue | jq -c .comments)"

echo "E2E OK"
