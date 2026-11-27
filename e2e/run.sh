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
TERM_ADDR=""          # the one hc terminal this script creates; the only one it ever touches

# Never act on the terminal this script was started from.
unset HC_TERMINAL_ID INTERCOM_USER INTERCOM_TASK

compose() {
  docker compose -p "$PROJECT" --env-file "$WORK/env" \
    -f "$REPO/deploy/compose.yml" -f "$REPO/e2e/compose.e2e.yml" "$@"
}

cleanup() {
  local code=$?
  set +e
  if [ -n "$TERM_ADDR" ]; then hc kill "$TERM_ADDR" >/dev/null 2>&1; hc rm "$TERM_ADDR" >/dev/null 2>&1; fi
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

# until <seconds> <description> <command…>: retry the command once a second
until_ok() {
  local secs=$1 what=$2; shift 2
  for _ in $(seq "$secs"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  fail "timed out after ${secs}s waiting for: $what"
}

term_state() { hc get "$TERM_ADDR" --json | jq -r '.status.state // "none"'; }
term_ready() { case "$(term_state)" in idle|done) return 0 ;; *) return 1 ;; esac; }
screen_has() { hc read "$TERM_ADDR" | grep -qF -- "$1"; }

for bin in docker hc node jq curl; do command -v "$bin" >/dev/null || fail "$bin is not installed"; done

# ---------- stack ----------

step "start the stack (caddy, app, postgres, fake GitHub)"
cat > "$WORK/env" <<EOF
INTERCOM_DOMAIN=localhost
POSTGRES_PASSWORD=e2e-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
INTERCOM_ALLOWED_USERS=ana,bob
INTERCOM_GITHUB_API_URL=http://fake-github:8080
EOF
compose up -d --build --wait caddy app postgres fake-github >/dev/null 2>&1 || {
  compose logs --tail 50 >&2 || true
  fail "docker compose up failed"
}

# Caddy's internal CA signs the localhost certificate; trust it for this run only.
until_ok 30 "Caddy's local root certificate" compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$WORK/root.crt"
export NODE_EXTRA_CA_CERTS="$WORK/root.crt"
until_ok 60 "https://localhost/api/v1/health" curl -fsS --cacert "$WORK/root.crt" https://localhost/api/v1/health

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

step "the agent reports done; it shows in recent"
d=$(agent done --json "Cache listens on 6380.")
DID=$(jq -r .id <<<"$d")
for who in on_a on_b; do
  "$who" ls --json | jq -e --arg id "$DID" 'any(.recent[]; .id == $id and .subkind == "done")' >/dev/null \
    || fail "done message is not in recent (${who#on_})"
done

echo "E2E OK"
