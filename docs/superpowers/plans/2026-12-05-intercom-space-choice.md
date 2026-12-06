# Intercom Space Choice Implementation Plan

> **For agentic workers:** Use subagent-driven development (recommended) or execute task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In **Start…** the person picks the machine and then a Herdr space on it; the agent's tab opens there by itself (in the background) when the agent starts, and **Show** uses that space.

**Architecture:** Pure helpers in `mod/intercom/board.js` (node-tested). `show.js` gains `space` and `background` options. `board-view.js` adds the Space list to the Start row, saves the choice, and triggers the background open after a board refresh. `main.js` passes the card's space for Messages-view Show. No server, CLI or waker change.

**Tech Stack:** Herdr mod (`herdr`: `run`, `spaces`, `panes`, `machines`, `focused`), node tests (`node:assert`).

**Spec:** `docs/superpowers/specs/2026-12-05-intercom-space-choice-design.md` (issue #87, approved).

## Global Constraints

- Herdr facts: `terminal.keep {terminal, place: "tab"}` puts the tab in the **selected** space, only on the terminal's own machine, finishes in the background; it takes `<machine>/tNN`. Remote ids carry a `<machine>/` prefix. A machine's spaces are usable only when its `machines()` entry has `layout === "ready"` (this computer: always).
- Space name of the default exactly `intercom`.
- Saved keys (panel `localStorage`, failures ignored): `space:<task>` = JSON `{ machineId, id, name, at }` (`id` null for a not-yet-made `intercom`, `at` = `Date.now()` when Start was pressed); `lastSpace:<repo>:<machineId>` = JSON `{ id, name }`; `opened:<task>:<terminal>` = `"1"`.
- Auto-open window: 30 minutes after `at`.
- Mod rules as before: no Node APIs, no `setTimeout`; nothing runs while `checking()`; no `InputState.new` outside init; Herdr commands only from handlers or `cx.spawn` tasks, never during render.
- An agent that already has a pane never gets a second tab (as today).
- Commit messages carry no attribution lines (no Co-Authored-By trailer). No personal data (home paths, people's user or machine names) in code, comments, tests or commit messages.

## Review Focus

1. **Screen stays put on auto-open**: `background: true` restores the `focused()` space and tab and never calls `agent.focus`. Pinned in Task 1 (call order in `showAgent`).
2. **Right machine**: a saved space of another machine is never used (`resolveSpace` ignores it); pinned in Task 1 tests.
3. **Once per agent**: auto-open runs at most once per `task` + `terminal` (`opened:` key saved before or regardless of the result); pinned in Task 1 (`shouldAutoOpen`) and Task 2.

## File Structure

- Modify `mod/intercom/board.js`, `mod/intercom/test/board.test.mjs`, `mod/intercom/show.js` (Task 1).
- Modify `mod/intercom/board-view.js`, `mod/intercom/main.js` (Task 2).

---

### Task 1: Helpers and `showAgent` options

Exports to add to `board.js` (exact names):

- `spaceChoices(spaces, herdrMachine, last)` → `{ choices, preselect }`. `choices[0]` is `intercom`: the existing space with `name === "intercom"` and `(machine ?? null) === herdrMachine` as `{ id, name: "intercom", isNew: false }`, else `{ id: null, name: "intercom", isNew: true }`; then every other space of that machine (`name !== "intercom"`) in `spaces` order as `{ id, name, isNew: false }`. `preselect`: the choice whose `id === last?.id`, else whose `name === last?.name`, else `choices[0]`.
- `resolveSpace(spaces, herdrMachine, saved)` → a space object from `spaces` or `null`: among spaces with `(machine ?? null) === herdrMachine`: `id === saved?.id`, else `name === saved?.name`, else `name === "intercom"`; else `null`. (`saved` may be null.)
- `shouldAutoOpen(card, saved, opened, now)` → true when `card.column === "running"`, `card.terminal`, `saved`, `saved.machineId === card.machine?.id`, `now - saved.at <= 30 * 60 * 1000`, and `!opened`.

`show.js`: `showAgent(target, name, cx, { space = null, background = false } = {})`:

- the target space is `resolveSpace(spaces(), target.herdrMachine, space)`; when null, make `intercom` as today (`space.new { name: "intercom", machine?, focus: !background }`, then settle). Only `intercom` is ever created: a saved space that is gone falls back to `intercom`.
- existing pane: `background` → rename if unnamed, nothing else; else as today (rename if unnamed, `agent.focus`).
- new tab: `background` → `const back = focused()` first; `space.select` target, `terminal.keep`, settle, `tab.rename`; then, when `back`, `space.select { id: back.space }` and `tab.select { id: back.tab }`; no `agent.focus`. Not background: as today.
- the machine checks, in-flight guard and error strings stay as today.

- [ ] **Step 1: Failing tests** for `spaceChoices` (no spaces → only new `intercom`; existing `intercom` first; other machine's spaces excluded; local `machine: null`/undefined; last by id; last by name when id changed; last gone → `intercom`), `resolveSpace` (by id, by name, fallback `intercom`, other machine ignored, nothing → null), `shouldAutoOpen` (true case; not running; no terminal; no saved; other machine; 31 min old; already opened).
- [ ] **Step 2:** run → fail. **Step 3:** implement helpers and the `showAgent` options. **Step 4:** board/seen tests pass, `node --check mod/intercom/show.js`.
- [ ] **Step 5:** Commit `feat(mod): space helpers and background Show`.

### Task 2: Start row Space list, saving, auto-open, Show with the space

`board-view.js`:

- Start form state gains `space` (the selected choice). When the machine selection is set or changes, `space` = `spaceChoices(spaces(), hm, last).preselect` where `hm` = the Herdr machine of the selected intercom machine (`null` when its id is `panel.me.machine.id`, else its name) and `last` = parsed `lastSpace:<repo>:<machineId>`. Compute lists during render only from live reads (`spaces()`, `machines()`), no commands.
- Under the machine list, when a machine is selected: a `Space` label and one line per choice (`intercom` shows `new` in dim when `isNew`); clicking selects it (accent). If Herdr does not know that machine or its layout is not `ready`: one dim line `spaces not loaded: the tab opens in intercom` and the choice is `{ id: null, name: "intercom" }`.
- `doStart`: before the CLI call save `space:<task>` = `{ machineId, id, name, at: Date.now() }`; on success also save `lastSpace:<repo>:<machineId>` = `{ id, name }` (next to `lastMachine`).
- After each successful board refresh (not during render): for each card with `shouldAutoOpen(card, saved, opened, Date.now())`, save `opened:<task>:<terminal>` first, then in `cx.spawn` run `showAgent(agentTarget(...), tabName(card), cx, { space: saved, background: true })` when `agentTarget` is non-null and Herdr knows the machine; an error sets `actionError = "auto-open failed: <err>"`. `refresh()` needs a `cx`: pass it from `poll(cx)`.
- Show button: pass `{ space: saved space of the card or null }`.

`main.js`: Messages-view Show passes `{ space: saved space of the matching board card (same task) or null }`.

- [ ] **Step 1:** Implement. `node --check` on `board-view.js`, `main.js`; board/seen tests pass; `bash integrations/test/install.test.sh` → PASS.
- [ ] **Step 2:** Commit `feat(mod): choose the space for a card's agent tab and open it when the agent starts`.

### Manual check (the user, on the Mac)

`herdr-app check` passes; Start with a chosen existing space: within about a minute the tab `#<N> <title>` appears in that space and the screen stays where it was; Show switches to it; `intercom` (new) works; a loading machine shows the dim line.
