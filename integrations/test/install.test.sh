#!/bin/bash
# Installer test: runs install.sh twice against a throwaway HOME (never the real one).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
install="$here/../install.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export HOME="$T/home"
# never the real Herdr home: programs.json is edited there
export HERDR_APP_HOME="$HOME/.config/herdr-app"
mkdir -p "$HOME/.claude" "$HOME/.codex"
fail() { echo "FAIL: $*" >&2; exit 1; }

CL_HERDR="bash '$HOME/.claude/hooks/herdr-agent-state.sh' session"
CX_HERDR="bash '$HOME/.codex/herdr-agent-state.sh' session"
jq -n --arg c "$CL_HERDR" '{hooks:{SessionStart:[{matcher:"^(startup|resume|clear|compact|fork)$",hooks:[{type:"command",command:$c,timeout:10}]}]},theme:"dark",enabledPlugins:{"x@y":true},attribution:{commit:""}}' > "$HOME/.claude/settings.json"
jq -n --arg c "$CX_HERDR" '{hooks:{SessionStart:[{hooks:[{command:$c,timeout:10,type:"command"}]}]}}' > "$HOME/.codex/hooks.json"
printf '# my codex rules\n\nkeep me\n' > "$HOME/.codex/AGENTS.md"

mkdir -p "$HOME/.config/herdr-app"
# a stand-in hc on PATH: the installer pins its absolute path into the wrapper
mkdir -p "$T/bin"; printf '#!/bin/sh\nexit 0\n' > "$T/bin/hc"; chmod +x "$T/bin/hc"
export PATH="$T/bin:$PATH"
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

# wrapper pins an absolute node path
grep -Eq '^exec "/[^"]+/node" ' "$HOME/.local/bin/intercom" || fail "wrapper has no absolute node path"
# wrapper exports hc's absolute path (systemd user units have no ~/.local/bin on PATH)
grep -Fxq "export INTERCOM_HC=\"$T/bin/hc\"" "$HOME/.local/bin/intercom" || fail "wrapper does not export INTERCOM_HC=$T/bin/hc"
grep -Eq '^export INTERCOM_HC="/' "$HOME/.local/bin/intercom" || fail "INTERCOM_HC is not absolute"
# wrapper records the installing PATH (with ~/.local/bin) for agents started from cards; quoting survives a quote in PATH
(unset INTERCOM_AGENT_PATH; . <(grep '^export INTERCOM_AGENT_PATH=' "$HOME/.local/bin/intercom"); case "$INTERCOM_AGENT_PATH" in "$HOME/.local/bin:$T/bin:"*) ;; *) exit 1 ;; esac) || fail "wrapper INTERCOM_AGENT_PATH"
mkdir -p "$T/it's"; PATH="$T/it's:$PATH" bash "$install" >/dev/null
(. <(grep '^export INTERCOM_AGENT_PATH=' "$HOME/.local/bin/intercom"); case "$INTERCOM_AGENT_PATH" in "$HOME/.local/bin:$T/it's:"*) ;; *) exit 1 ;; esac) || fail "INTERCOM_AGENT_PATH quoting"
PATH="$T/bin:$PATH" bash "$install" >/dev/null
# intercom hooks get 30 s (register may wait 15 s for the wake lock); an older install's 10 s is raised
jq -e '[.hooks[][].hooks[] | select(.command | contains("intercom")) | .timeout] | length == 2 and all(. == 30)' "$C" >/dev/null || fail "claude intercom hook timeout"
jq -e '[.hooks[][].hooks[] | select(.command | contains("intercom")) | .timeout] | length == 1 and all(. == 30)' "$X" >/dev/null || fail "codex intercom hook timeout"
jq '(.hooks[][].hooks[] | select(.command | contains("intercom")) | .timeout) = 10' "$C" > "$T/c.json" && mv "$T/c.json" "$C"
bash "$install" >/dev/null
jq -e '[.hooks[][].hooks[] | select(.command | contains("intercom")) | .timeout] | length == 2 and all(. == 30)' "$C" >/dev/null || fail "old 10 s timeout not raised"
jq -e --arg c "$CL_HERDR" '[.hooks.SessionStart[].hooks[] | select(.command == $c) | .timeout] == [10]' "$C" >/dev/null || fail "herdr hook timeout changed"
# the waker unit has a PATH that includes ~/.local/bin
grep -Fxq 'Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin' "$here/../systemd/intercom-wake.service" || fail "service has no PATH"
# Herdr mod copied into the (fake) Herdr home, and skippable
cmp -s "$here/../../mod/intercom/main.js" "$HOME/.config/herdr-app/mods/intercom/main.js" || fail "mod main.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/seen.js" ] || fail "seen.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/board.js" ] || fail "board.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/board-view.js" ] || fail "board-view.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/card-view.js" ] || fail "card-view.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/show.js" ] || fail "show.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/markdown.js" ] || fail "markdown.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/markdown-view.js" ] || fail "markdown-view.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/issue-view.js" ] || fail "issue-view.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/filters-view.js" ] || fail "filters-view.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/keys-view.js" ] || fail "keys-view.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/table-view.js" ] || fail "table-view.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/settings-view.js" ] || fail "settings-view.js not installed"
[ -f "$HOME/.config/herdr-app/mods/intercom/mod.json" ] || fail "mod.json not installed"
rm -rf "$HOME/.config/herdr-app/mods"
INTERCOM_SKIP_MOD=1 bash "$install" >/dev/null
[ ! -e "$HOME/.config/herdr-app/mods/intercom" ] || fail "INTERCOM_SKIP_MOD ignored"
# a lone marker leaves AGENTS.md untouched
printf '# mine\n<!-- intercom:start -->\nhalf\n' > "$HOME/.codex/AGENTS.md"
cp "$HOME/.codex/AGENTS.md" "$T/agents.before"
bash "$install" >/dev/null 2>"$T/warn" || fail "install failed with a lone marker"
cmp -s "$T/agents.before" "$HOME/.codex/AGENTS.md" || fail "lone marker: AGENTS.md changed"
grep -q 'only one of the intercom markers' "$T/warn" || fail "lone marker: no warning"

# hook command never fails, and does nothing without INTERCOM_TASK
cmd="$(jq -r '.hooks.SessionStart[].hooks[].command | select(contains("intercom"))' "$C")"
env -u INTERCOM_TASK sh -c "$cmd" || fail "hook failed without task"
INTERCOM_TASK=#1 sh -c "$cmd" || fail "hook failed with unreachable setup"
# --- Herdr programs.json: Claude Maestro / Codex Maestro ---
export HERDR_APP_HOME="$T/herdr"
P="$HERDR_APP_HOME/programs.json"
# no Herdr home: nothing is made
bash "$install" >/dev/null 2>&1
[ ! -e "$HERDR_APP_HOME" ] || fail "programs: Herdr home made when absent"
# created from nothing; icon only where the file exists
mkdir -p "$HERDR_APP_HOME/icons"; touch "$HERDR_APP_HOME/icons/claude.svg"
bash "$install" >"$T/out" 2>&1
jq -e '.programs["claude-maestro"] == {name:"Claude Maestro",icon:"icons/claude.svg",run:["intercom","maestro","claude"]}' "$P" >/dev/null || fail "programs: claude-maestro entry"
jq -e '.programs["codex-maestro"] == {name:"Codex Maestro",run:["intercom","maestro","codex"]}' "$P" >/dev/null || fail "programs: codex-maestro entry (no icon file)"
jq -e '.programs | keys == ["claude-maestro","codex-maestro"]' "$P" >/dev/null || fail "programs: extra entries"
grep -q "added Claude Maestro and Codex Maestro" "$T/out" || fail "programs: no message"
# merge keeps other entries and top-level keys; our keys are brought up to date
jq -n '{programs:{"claude-alt":{name:"Claude (alt)",icon:"icons/claude.svg",run:["my-claude-alt"]},nvim:{color:"#00ff00"},"codex-maestro":{name:"old",run:["x"],tile:"#111111"}},shells:["nu"],interpreters:[{x:1}]}' > "$P"
bash "$install" >/dev/null 2>&1
jq -e '.shells == ["nu"] and .interpreters == [{x:1}]' "$P" >/dev/null || fail "programs: top-level keys lost"
jq -e '.programs["claude-alt"] == {name:"Claude (alt)",icon:"icons/claude.svg",run:["my-claude-alt"]} and .programs.nvim == {color:"#00ff00"}' "$P" >/dev/null || fail "programs: other entries changed"
jq -e '.programs["codex-maestro"] == {name:"Codex Maestro",run:["intercom","maestro","codex"]}' "$P" >/dev/null || fail "programs: our entry not replaced"
[ "$(jq '.programs | length' "$P")" = 4 ] || fail "programs: entry count"
# idempotent: a re-run leaves the file as it is (not even rewritten)
cp "$P" "$T/p.once"; touch -t 200001010000 "$P"
bash "$install" >"$T/out" 2>&1
cmp -s "$T/p.once" "$P" || fail "programs: re-run changed the file"
[ "$(find "$P" -newer "$T/p.once" | wc -l)" = 0 ] || fail "programs: re-run rewrote the file"
! grep -q "added Claude Maestro" "$T/out" || fail "programs: re-run says it added"
! ls -A "$HERDR_APP_HOME" | grep -q 'intercom-' || fail "programs: temp file left"
# Herdr's programs.error, newer than the file, is shown
echo "line 3: bad tile" > "$HERDR_APP_HOME/programs.error"
bash "$install" >/dev/null 2>"$T/err"
grep -q "bad tile" "$T/err" || fail "programs: programs.error not shown"
rm "$HERDR_APP_HOME/programs.error"
# invalid JSON: untouched, with the entries to add by hand
printf '{ "programs": { oops' > "$P"; cp "$P" "$T/p.bad"
bash "$install" >/dev/null 2>"$T/err" || fail "programs: install failed on invalid JSON"
cmp -s "$T/p.bad" "$P" || fail "programs: invalid JSON changed"
grep -q "not valid JSON" "$T/err" && grep -q '"claude-maestro"' "$T/err" || fail "programs: no warning with the entries"
# a symlinked programs.json (dotfiles): the link stays, the real file is updated in its own folder, its mode kept
mkdir -p "$T/dotfiles"
jq -n '{programs:{nvim:{color:"#00ff00"}}}' > "$T/dotfiles/programs.json"; chmod 640 "$T/dotfiles/programs.json"
rm "$P"; ln -s "$T/dotfiles/programs.json" "$P"
bash "$install" >/dev/null 2>&1
[ -L "$P" ] && [ "$(readlink "$P")" = "$T/dotfiles/programs.json" ] || fail "programs: symlink replaced"
jq -e '.programs.nvim == {color:"#00ff00"} and .programs["claude-maestro"].run == ["intercom","maestro","claude"]' "$T/dotfiles/programs.json" >/dev/null || fail "programs: real file not merged"
[ "$(stat -c %a "$T/dotfiles/programs.json" 2>/dev/null || stat -f %Lp "$T/dotfiles/programs.json")" = 640 ] || fail "programs: mode not kept"
! ls -A "$T/dotfiles" "$HERDR_APP_HOME" | grep -q 'intercom-' || fail "programs: temp file left (symlink)"
# --no-herdr-programs skips it
rm "$P"
bash "$install" --no-herdr-programs >/dev/null 2>&1
[ ! -e "$P" ] || fail "programs: --no-herdr-programs ignored"
echo "PASS"
