#!/bin/bash
# Installer test: runs install.sh twice against a throwaway HOME (never the real one).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
install="$here/../install.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export HOME="$T/home"
mkdir -p "$HOME/.claude" "$HOME/.codex"
fail() { echo "FAIL: $*" >&2; exit 1; }

CL_HERDR="bash '$HOME/.claude/hooks/herdr-agent-state.sh' session"
CX_HERDR="bash '$HOME/.codex/herdr-agent-state.sh' session"
jq -n --arg c "$CL_HERDR" '{hooks:{SessionStart:[{matcher:"^(startup|resume|clear|compact|fork)$",hooks:[{type:"command",command:$c,timeout:10}]}]},theme:"dark",enabledPlugins:{"x@y":true},attribution:{commit:""}}' > "$HOME/.claude/settings.json"
jq -n --arg c "$CX_HERDR" '{hooks:{SessionStart:[{hooks:[{command:$c,timeout:10,type:"command"}]}]}}' > "$HOME/.codex/hooks.json"
printf '# my codex rules\n\nkeep me\n' > "$HOME/.codex/AGENTS.md"

export INTERCOM_SKIP_TIMER=1 INTERCOM_SKIP_LOGIN=1
bash "$install" >/dev/null
bash "$install" >/dev/null

C="$HOME/.claude/settings.json"; X="$HOME/.codex/hooks.json"
[ "$(jq '.hooks.SessionStart | length' "$C")" = 2 ] || fail "claude SessionStart length"
[ "$(jq '.hooks.SessionEnd | length' "$C")" = 1 ] || fail "claude SessionEnd length"
[ "$(jq '.hooks.SessionStart | length' "$X")" = 2 ] || fail "codex SessionStart length"
jq -e --arg c "$CL_HERDR" '[.hooks.SessionStart[].hooks[].command] | index($c)' "$C" >/dev/null || fail "claude herdr hook lost"
jq -e --arg c "$CX_HERDR" '[.hooks.SessionStart[].hooks[].command] | index($c)' "$X" >/dev/null || fail "codex herdr hook lost"
[ "$(jq -r '.theme' "$C")" = dark ] && jq -e '.enabledPlugins and .attribution' "$C" >/dev/null || fail "other claude keys lost"
jq -e '[.hooks.SessionStart[].hooks[].command] | map(select(contains("--harness claude-code"))) | length == 1' "$C" >/dev/null || fail "claude intercom hook"
jq -e '[.hooks.SessionStart[].hooks[].command] | map(select(contains("--harness codex"))) | length == 1' "$X" >/dev/null || fail "codex intercom hook"
[ -f "$C.bak-intercom" ] && [ -f "$X.bak-intercom" ] || fail "backups missing"
[ "$(grep -c 'intercom:start' "$HOME/.codex/AGENTS.md")" = 1 ] || fail "AGENTS.md marker count"
grep -q 'keep me' "$HOME/.codex/AGENTS.md" || fail "AGENTS.md existing content lost"
[ -f "$HOME/.claude/skills/intercom/SKILL.md" ] || fail "skill missing"
[ -x "$HOME/.local/bin/intercom" ] || fail "wrapper not executable"
"$HOME/.local/bin/intercom" --help >/dev/null || fail "intercom does not run"

# hook command never fails, and does nothing without INTERCOM_TASK
cmd="$(jq -r '.hooks.SessionStart[].hooks[].command | select(contains("intercom"))' "$C")"
env -u INTERCOM_TASK sh -c "$cmd" || fail "hook failed without task"
INTERCOM_TASK=#1 sh -c "$cmd" || fail "hook failed with unreachable setup"
echo "PASS"
