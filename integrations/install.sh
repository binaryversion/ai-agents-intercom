#!/bin/bash
# Installs the intercom CLI, harness wiring (Claude Code skill+hooks, Codex AGENTS+hooks) and the waker timer.
# Usage: install.sh [--server URL] [--machine NAME]
# Test switches: INTERCOM_SKIP_TIMER=1, INTERCOM_SKIP_LOGIN=1, INTERCOM_SKIP_MOD=1 (no Herdr panel).
# Re-running is safe: hooks are merged (deduped by command), the AGENTS.md section is replaced.
set -euo pipefail

SERVER=""; MACHINE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --server) SERVER="${2:?--server needs a URL}"; shift 2 ;;
    --machine) MACHINE="${2:?--machine needs a name}"; shift 2 ;;
    *) echo "usage: install.sh [--server URL] [--machine NAME]" >&2; exit 2 ;;
  esac
done

command -v jq >/dev/null || { echo "intercom install: jq is required (install it with your package manager)" >&2; exit 1; }
command -v node >/dev/null || { echo "intercom install: node is required" >&2; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/../cli/intercom.mjs"
[ -f "$SRC" ] || { echo "intercom install: $SRC not found; run from a checkout of the repo" >&2; exit 1; }

BIN="$HOME/.local/bin/intercom"
SHARE="$HOME/.local/share/intercom"

# --- CLI: script in share/, sh wrapper on PATH ---
mkdir -p "$HOME/.local/bin" "$SHARE"
cp "$SRC" "$SHARE/intercom.mjs"
# absolute node and hc paths: systemd user units and Herdr mods run with a minimal PATH
NODE="$(command -v node)"
HC="$(command -v hc || true)"
{
  echo '#!/bin/sh'
  if [ -n "$HC" ]; then printf 'export INTERCOM_HC="%s"\n' "$HC"
  else echo "intercom install: hc not found on PATH; the waker will look for hc on its PATH at run time" >&2; fi
  # the PATH of this shell: the waker starts card agents with it (hc run gives programs the Herdr app's poorer PATH)
  case ":$PATH:" in *":$HOME/.local/bin:"*) AGENT_PATH="$PATH" ;; *) AGENT_PATH="$HOME/.local/bin:$PATH" ;; esac
  printf 'export INTERCOM_AGENT_PATH=%s\n' "$(printf '%s' "$AGENT_PATH" | sed "s/'/'\\\\''/g; s/^/'/; s/\$/'/")"
  printf 'exec "%s" "$HOME/.local/share/intercom/intercom.mjs" "$@"\n' "$NODE"
} > "$BIN"
chmod +x "$BIN"

# --- Claude Code skill ---
mkdir -p "$HOME/.claude/skills/intercom"
cp "$HERE/claude/skill/SKILL.md" "$HOME/.claude/skills/intercom/SKILL.md"

# --- Codex AGENTS.md section between markers (replaced on rerun) ---
AGENTS="$HOME/.codex/AGENTS.md"
mkdir -p "$HOME/.codex"; touch "$AGENTS"
has_start=0; has_end=0
grep -q '<!-- intercom:start -->' "$AGENTS" && has_start=1
grep -q '<!-- intercom:end -->' "$AGENTS" && has_end=1
if [ "$has_start" != "$has_end" ]; then
  echo "intercom install: $AGENTS has only one of the intercom markers; leaving it unchanged (fix or remove the marker, then re-run)" >&2
else
  tmp="$(mktemp)"
  awk '/<!-- intercom:start -->/{skip=1} !skip{print} /<!-- intercom:end -->/{skip=0}' "$AGENTS" > "$tmp"
  { cat "$tmp"; echo '<!-- intercom:start -->'; cat "$HERE/codex/AGENTS.intercom.md"; echo '<!-- intercom:end -->'; } > "$AGENTS"
  rm -f "$tmp"
fi

# --- Hooks: merge an entry into .hooks.<event>, never replace; when the exact command is present only its timeout
# is brought up to date. 30 s: `register` may wait up to 15 s for the wake lock.
HOOK_TIMEOUT=30
# merge_hook <file> <event> <command>
merge_hook() {
  local file="$1" event="$2" command="$3" tmp
  mkdir -p "$(dirname "$file")"
  [ -s "$file" ] || echo '{}' > "$file"
  jq -e . "$file" >/dev/null || { echo "intercom install: $file is not valid JSON; not touching it" >&2; exit 1; }
  if jq -e --arg e "$event" --arg c "$command" '[(.hooks[$e] // [])[] | (.hooks // [])[] | .command] | index($c)' "$file" >/dev/null; then
    if jq -e --arg e "$event" --arg c "$command" --argjson t "$HOOK_TIMEOUT" \
      '[.hooks[$e][] | (.hooks // [])[] | select(.command == $c) | .timeout] | all(. == $t)' "$file" >/dev/null; then
      return 0
    fi
    tmp="$(mktemp)"
    jq --arg e "$event" --arg c "$command" --argjson t "$HOOK_TIMEOUT" \
      '(.hooks[$e][] | (.hooks // [])[] | select(.command == $c) | .timeout) = $t' "$file" > "$tmp" && mv "$tmp" "$file"
    return 0
  fi
  [ -e "$file.bak-intercom" ] || cp "$file" "$file.bak-intercom"
  tmp="$(mktemp)"
  jq --arg e "$event" --arg c "$command" --argjson t "$HOOK_TIMEOUT" \
    '.hooks = (.hooks // {}) | .hooks[$e] = ((.hooks[$e] // []) + [{hooks: [{type: "command", command: $c, timeout: $t}]}])' \
    "$file" > "$tmp" && mv "$tmp" "$file"
}

START_CLAUDE='[ -n "$INTERCOM_TASK" ] && "$HOME/.local/bin/intercom" register --task "$INTERCOM_TASK" --harness claude-code --quiet || true'
START_CODEX='[ -n "$INTERCOM_TASK" ] && "$HOME/.local/bin/intercom" register --task "$INTERCOM_TASK" --harness codex --quiet || true'
END_CLAUDE='"$HOME/.local/bin/intercom" unregister --quiet || true'
merge_hook "$HOME/.claude/settings.json" SessionStart "$START_CLAUDE"
merge_hook "$HOME/.claude/settings.json" SessionEnd "$END_CLAUDE"
merge_hook "$HOME/.codex/hooks.json" SessionStart "$START_CODEX"

# --- Waker timer ---
if [ -z "${INTERCOM_SKIP_TIMER:-}" ]; then
  case "$(uname -s)" in
    Linux)
      unitdir="$HOME/.config/systemd/user"; mkdir -p "$unitdir"
      cp "$HERE"/systemd/intercom-wake.service "$HERE"/systemd/intercom-wake.timer "$unitdir/"
      systemctl --user daemon-reload
      systemctl --user enable --now intercom-wake.timer ;;
    Darwin)
      plist="$HOME/Library/LaunchAgents/pro.intercom.wake.plist"; mkdir -p "$(dirname "$plist")"
      sed "s|__HOME__|$HOME|g" "$HERE/launchd/pro.intercom.wake.plist" > "$plist"
      launchctl unload "$plist" 2>/dev/null || true
      launchctl load "$plist" ;;
    *) echo "intercom install: no timer support for $(uname -s); run 'intercom wake' every minute yourself" >&2 ;;
  esac
fi

# --- Herdr mod: copied when Herdr is present ---
if [ -z "${INTERCOM_SKIP_MOD:-}" ] && [ -d "$HOME/.config/herdr-app" ]; then
  mkdir -p "$HOME/.config/herdr-app/mods/intercom"
  cp "$HERE/../mod/intercom/mod.json" "$HERE/../mod/intercom/main.js" "$HERE/../mod/intercom/seen.js" "$HERE/../mod/intercom/board.js" "$HERE/../mod/intercom/board-view.js" "$HERE/../mod/intercom/card-view.js" "$HERE/../mod/intercom/show.js" "$HERE/../mod/intercom/markdown.js" "$HERE/../mod/intercom/markdown-view.js" "$HERE/../mod/intercom/issue-view.js" "$HERE/../mod/intercom/filters-view.js" "$HERE/../mod/intercom/keys-view.js" "$HERE/../mod/intercom/table-view.js" "$HOME/.config/herdr-app/mods/intercom/"
fi

# --- Server, login, machine registration ---
if [ -z "${INTERCOM_SKIP_LOGIN:-}" ]; then
  me="$("$BIN" me --json)"
  if [ -n "$SERVER" ]; then "$BIN" setup "$SERVER"; me="$("$BIN" me --json)"; fi
  [ "$(jq -r '.server // empty' <<<"$me")" ] || { echo "intercom install: no server configured; re-run with --server URL" >&2; exit 1; }
  [ "$(jq '.people | length' <<<"$me")" -gt 0 ] || "$BIN" login
  if [ "$(jq -r '.machine // empty' <<<"$me")" = "" ]; then
    [ -n "$MACHINE" ] || MACHINE="$(hostname -s)"
    "$BIN" machine add "$MACHINE"
  fi
fi

echo "intercom installed. Make sure $HOME/.local/bin is on PATH."
