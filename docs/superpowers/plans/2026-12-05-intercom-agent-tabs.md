# Intercom Agent Tabs Implementation Plan

> **For agentic workers:** Use subagent-driven development (recommended) or execute task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A **Show** button on card agents (Board view) and on agent messages (Messages view) switches the person's Herdr app to the agent's tab, first giving the agent a tab named `#<N> <title>` in a space named `intercom` on the agent's machine when it has none.

**Architecture:** Pure address/name/lookup helpers in `mod/intercom/board.js` (node-tested). A new `mod/intercom/show.js` runs the Herdr commands (`agent.focus`, `space.new`, `space.select`, `terminal.keep`, `tab.rename`) and reads `spaces()` / `panes()`. `board-view.js` and `main.js` call it. No server, CLI or waker change.

**Tech Stack:** Herdr mod (gpui-kit, `herdr` module: `run`, `spaces`, `panes`, `machines`), node tests with `node:assert`.

**Spec:** `docs/superpowers/specs/2026-12-05-intercom-agent-tabs-design.md` (issue #69).

## Global Constraints

- Herdr facts (tested on a real setup; do not work around them): `terminal.keep {terminal, place: "tab"}` puts the tab in the **selected** space and fails unless that space is on the terminal's machine; it takes the id address (`<machine>/t22`), not the terminal's name; it has no `space` argument. `run()` returns null and throws on failure. Remote space/tab/pane ids carry a `<machine>/` prefix.
- Herdr machine of an intercom machine: `null` (this computer) when its id equals `me.machine.id`, else the intercom machine **name**. Address: `<terminal>` locally, `<machine>/<terminal>` remotely.
- Space name exactly `intercom`. Tab name `#<N> <title>`, at most 40 characters (cut with `…`); `task` instead of `#<N>` when there is no number.
- Mod rules as before: imports only from `gpui-kit`, `gpui-base`, `herdr` and local files; no Node APIs, no `setTimeout`; nothing runs while `checking()`; no `InputState.new` outside init.
- Errors from Show go to the board's `actionError` line (`show failed: …`) in the Board view and to the panel's `error` in the Messages view.
- Commit messages carry no attribution lines (no Co-Authored-By trailer). No personal data (home paths, user or machine names of people) in code, comments or tests: use `m1`, `laptop`, `t7` style fixtures.

## Review Focus

1. **Wrong machine**: a tab is never requested while a space of another machine is selected (always `space.select` the target machine's `intercom` space first). Pinned in Task 1 (`spaceFor` tests) and Task 2 (call order in `show.js`).
2. **Already shown**: an agent that already has a pane is focused, never given a second tab. Pinned in Task 1 (`paneFor`).
3. **Unknown machine**: no Herdr command is sent for a machine `machines()` does not list.

## File Structure

- Modify `mod/intercom/board.js`, `mod/intercom/test/board.test.mjs` (Task 1).
- Create `mod/intercom/show.js`; modify `integrations/install.sh`, `integrations/test/install.test.sh` (Task 2).
- Modify `mod/intercom/board-view.js`, `mod/intercom/main.js` (Task 2).

---

### Task 1: Pure helpers in `board.js`

Exports to add (exact names):

- `agentTarget(machine, terminal, me)` → `{ address, herdrMachine, terminal }` or `null` when `terminal` or `machine` is missing. `machine` is `{ id, name }` (a card's `machine`, or `{ id: from.machineId, name: from.machine }` for a message). `herdrMachine = machine.id === me?.machine?.id ? null : machine.name`; `address = herdrMachine ? \`${herdrMachine}/${terminal}\` : terminal`.
- `herdrKnows(target, herdrMachines)` → true when `target.herdrMachine === null` or `herdrMachines` (the `machines()` list of `{ name }`) has that name.
- `tabName(card)` → `#<number> <title>` (or `<task> <title>` without a number; just the prefix without a title), cut to 40 characters ending in `…` when longer.
- `paneFor(panes, target)` → the first `panes()` entry holding the target's terminal: `p.terminal === target.address`, or, for a remote target, `p.terminal === target.terminal && String(p.tab).startsWith(\`${target.herdrMachine}/\`)`; else `null`.
- `spaceFor(spaces, herdrMachine)` → the first space with `name === "intercom"` and `(machine ?? null) === herdrMachine`; else `null`.
- `cardActions`: `running` → `["show"]` (replaces `agent`); `needs_you` → as today, then `"show"` when `card.terminal`; `open` stays last. (The view decides whether Show is enabled.)
- `cardLine(card, question, known = true)`: when `known` is false and the card is `running` or `needs_you` with a `terminal` and a `machine`, append ` · not in Herdr: hc machine add ${card.machine.name}`.

- [ ] **Step 1: Failing tests** in `board.test.mjs`: `agentTarget` local, remote, missing terminal, missing machine, message-shaped input; `herdrKnows` local, listed, unlisted; `tabName` short, exactly 40, longer (ends with `…`, length 40), no number, no title; `paneFor` local match, remote match by address, remote match by bare terminal + tab prefix, same terminal id on another machine not matched, none; `spaceFor` local, remote, wrong machine, wrong name; updated `cardActions` expectations (running → show; needs_you with/without terminal); `cardLine` hint shown only when `known` is false.
- [ ] **Step 2:** `node mod/intercom/test/board.test.mjs` → fails. **Step 3:** implement. **Step 4:** board and seen tests pass.
- [ ] **Step 5:** Commit `feat(mod): helpers to find and name a card agent's Herdr tab`.

### Task 2: `show.js` and the Show buttons

`mod/intercom/show.js` exports `async function showAgent(target, name, cx)` → `null` on success or an error string. It imports `run`, `spaces`, `panes`, `machines` from `herdr` and the helpers from `./board.js`. Steps:

1. `if (!herdrKnows(target, machines())) return "Herdr does not know machine <name>: hc machine add <name>"` (no command sent).
2. `const pane = paneFor(panes(), target)`; if found: `run("agent.focus", { terminal: target.address })`; return null.
3. `let space = spaceFor(spaces(), target.herdrMachine)`; if none: `run("space.new", { name: "intercom", ...(target.herdrMachine ? { machine: target.herdrMachine } : {}), focus: true })`, then look it up again (see "settling" below); if still none, return `"could not make the intercom space"`.
4. `run("space.select", { id: space.id })`; then `run("terminal.keep", { terminal: target.address, place: "tab" })`.
5. Find the new pane (`paneFor`, settling); if found, `run("tab.rename", { id: pane.tab, name })`; then `run("agent.focus", { terminal: target.address })`. If not found, return `"the tab did not appear"`.
6. Any thrown error → return `oneLine(e?.message ?? e)` (from `./seen.js`).

Settling: Herdr may update `spaces()`/`panes()` a moment after a command. Look again up to 10 times with a short async wait between tries. Find a one-shot wait usable in an async function in `mod/intercom/gpui-kit.d.ts` (e.g. a timer on `cx`); if there is none, report NEEDS_CONTEXT instead of busy-looping.

Wiring:

- `board-view.js`: action `show` renders `Show` (tip "Show the agent in Herdr") only when `agentTarget(card.machine, card.terminal, panel.me)` is non-null and `herdrKnows(...)` is true; it runs `showAgent(target, tabName(card), cx)` in `cx.spawn`, using the per-card in-flight guard; an error sets `actionError = "show failed: <err>"`. Pass `known` to `cardLine` (false when the target exists but Herdr does not know its machine). Remove the old `agent` action handling and `openAgent` if now unused.
- `main.js` (Messages view): the row's `Open agent` becomes `Show`, shown when `agentTarget({ id: m.from.machineId, name: m.from.machine }, m.from.terminal, this.me)` is non-null and Herdr knows its machine; tab name: `tabName({ number: null, task: m.task ?? "agent", title: m.from.label })`. Errors set `this.error = "show failed: <err>"`. Remove `canOpen`/`openAgent` if unused.
- `machines()` is read during render (it is a live read, like `theme()`).
- Installer copies `show.js`; installer test asserts it.

- [ ] **Step 1:** Implement. `node --check` on `show.js`, `board-view.js`, `main.js`; board/seen tests pass; `bash integrations/test/install.test.sh` → PASS.
- [ ] **Step 2:** Commit `feat(mod): Show a card agent in its own Herdr tab`.

### Manual check (the user, on the Mac)

`herdr-app check` passes; Show on a running card on another machine creates the `intercom` space there the first time, a tab `#<N> <title>` and switches to it; Show again only switches; Show from an agent's question in Messages does the same; a card on a machine Herdr does not know shows the hint and no Show.
