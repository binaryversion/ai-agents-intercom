# Intercom Board Panel Implementation Plan

> **For agentic workers:** Use subagent-driven development (recommended) or execute task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Herdr Intercom panel gets a Board view: the person's cards grouped by state, with Approve, Start (machine picker), Reply, open-on-GitHub and Archive on the card, and toasts for failed starts and done cards.

**Architecture:** Pure logic in a new `mod/intercom/board.js` (grouping, filter, card line, actions, machine eligibility, question matching, toast items), tested with node. A new `mod/intercom/board-view.js` holds the Board view's state and rendering (a plain class, not a `View`), driven by `main.js`, which gains a `Messages | Board` switch and a second poll (`intercom board --json` every 10 s). All data and actions go through the intercom CLI, as the phase-1 panel does. No server or CLI change.

**Tech Stack:** Herdr mod: gpui-kit / gpui-base / `herdr` imports, plain JavaScript (no Node APIs, no `setTimeout`). Tests: `node mod/intercom/test/<file>.test.mjs` (plain `node:assert`, like `seen.test.mjs`). Installer: bash.

**Spec:** `docs/superpowers/specs/2026-12-05-intercom-board-panel-design.md`. Background: `docs/superpowers/specs/2026-12-04-intercom-github-sync-design.md` ("Board panel"), phase-1 panel `mod/intercom/main.js`.

## Global Constraints

- No server change, no CLI change. Data: `intercom board --json [--as L]` → `{ cards: Card[], machines: { id, name, online, repos[] }[] }`; `intercom ls --json` (already polled) for open questions. Actions: `intercom approve|start|archive`, `intercom reply`, each through the panel's existing `this.cli(args)` with `...this.asArgs()` and `--` before the task.
- Card fields used (from `server/src/cards.ts` `Card`): `task` (display id, `#N` or `owner/repo#N`), `repo`, `number`, `title`, `url`, `priority`, `size`, `column` (`todo|ready|running|needs_you|done`), `doneTarget`, `harness`, `model`, `effort`, `machine {id,name}|null`, `terminal`, `warning`, `job {id,state}|null`, `ghUpdatedAt`.
- Mod code: imports only from `gpui-kit`, `gpui-base`, `herdr` and local files; no Node APIs, no `setTimeout`, no `fetch`; timers with `cx.timer.every`; text inputs created lazily (never at load: `herdr-app check` has no fonts); nothing polls when `checking()` is true.
- Open the issue with `cx.open_url(card.url)` (only `http(s)` URLs).
- Saved panel state uses `localStorage` keys: `view` (`messages|board`), `todoOpen` (`"1"`/absent), `lastMachine:<repo>` (machine id), `seenBoard` (toast ids). Failures to read/write are ignored, as in `main.js`.
- The Messages view is unchanged in behaviour.
- Commit messages carry no attribution lines (no Co-Authored-By trailer).

## Review Focus

1. **Start eligibility**: Start is never sent for an offline machine or one without the card's repo; pinned in Task 1 (`machineChoices` tests) and Task 3 (button disabled path calls nothing).
2. **Double toasts**: a card waiting on a question toasts only once (the Messages toast); first run quiet. Pinned in Task 1 (`boardToastItems`).
3. **Actions on a stale board**: every action polls the board at once after it finishes and shows the CLI error line in the error bar on failure; nothing is updated optimistically except closing the form.

## File Structure

- Create `mod/intercom/board.js` — pure functions (Task 1).
- Create `mod/intercom/test/board.test.mjs` (Task 1).
- Create `mod/intercom/board-view.js` — `BoardView` class: state, poll, render, actions (Tasks 2, 3).
- Modify `mod/intercom/main.js` — view switch, board poll timer, delegation, error bar shared (Task 2).
- Modify `integrations/install.sh`, `integrations/test/install.test.sh` — copy and check `board.js`, `board-view.js` (Task 1 for `board.js`, Task 2 for `board-view.js`).

---

### Task 1: Board logic (`board.js`) and installer

**Files:** Create `mod/intercom/board.js`, `mod/intercom/test/board.test.mjs`. Modify `integrations/install.sh` (copy `board.js`), `integrations/test/install.test.sh` (assert it is installed).

Exports (exact names):

- `SECTIONS` = `[["needs_you","NEEDS YOU"],["running","RUNNING"],["ready","READY"],["done","DONE"],["todo","TO DO"]]`.
- `matchesFilter(card, text)`: `text` trimmed, a leading `#` dropped, case ignored; true when empty, when `String(card.number)` contains it, or `card.title` contains it.
- `groupCards(cards, { filter = "", todoOpen = false, doneLimit = 20 } = {})` → array of `{ key, title, count, cards, more, folded }` in `SECTIONS` order. Cards filtered by `matchesFilter`. Sort by `number` ascending, except `done`: `ghUpdatedAt` descending (nulls last), cut to `doneLimit` with `more` = how many were cut (0 otherwise). `todo` is `folded` (with `cards: []`, `count` still the full count) unless `todoOpen` or a non-empty filter. Sections with `count === 0` are left out, except `needs_you`, which is always present. Cards with a column outside `SECTIONS` are ignored.
- `questionFor(card, needsYou)`: the newest (`createdAt`) message in `needsYou` (items of `ls --json` `needsYou`) with `kind` `question` or `request` and `task === card.task`; else `null`.
- `cardLine(card, question)` → string:
  - `needs_you`: question's first non-blank line if `question`, else `card.warning`, else `"needs you"`;
  - `running`: `job` with state `pending`/`taken` → `starting on <machine name>…`; else `on <machine name>/<terminal>` (`on <machine name>` without terminal; `running` without machine);
  - `ready`: `<harness> · <doneTarget>` plus ` · <model>` when set;
  - `done`: `done on <machine name>` when machine, else `done`;
  - `todo`: `<harness> · <doneTarget>`.
- `cardActions(card, question)` → ordered array of action keys from `approve`, `start`, `reply`, `agent`, `archive`, `open`:
  - `todo`: `approve`; `ready`: `start`, `approve`; `needs_you`: `reply` when `question`, else `start`; `running`: `agent`; `done`: `archive`; plus `open` last for every card with a `url`. (`agent` is only an offer: the view shows it only when the terminal is on this machine.)
- `machineChoices(card, machines, lastId)` → `{ choices, preselect }`. `choices`: one per machine `{ id, name, online, ok, reason }`, `reason` = `"offline"` when not online, else `"no <repo>"` when `!repos.includes(card.repo)`, else `null`; `ok = reason === null`. Order: ok first (the `lastId` machine first among them), then the rest; each group by name. `preselect`: `lastId` if that choice is ok, else the first ok id, else `null`.
- `boardToastItems(cards)` → items for `decideToasts` (`seen.js`): for each `needs_you` card with a `warning`: `{ id: "warn:<task>:<warning>", title: "<task> needs you", body: warning, level: "warning" }`; for each `done` card: `{ id: "done:<task>", title: "<task> done", body: title, level: "info" }`. A `needs_you` card without a warning gives nothing (its question toasts from the Messages poll).

- [ ] **Step 1: Failing tests** in `board.test.mjs` (plain `node:assert/strict`, same style as `seen.test.mjs`): section order and titles; needs_you always present, other empty sections dropped; number sort; done sort by `ghUpdatedAt` desc with `more`; todo folded with count, unfolded by `todoOpen` and by a filter; filter by `#2410`, `2410`, title substring, case; unknown column ignored; `questionFor` picks the newest open question for the task and ignores other tasks and `status` messages; `cardLine` for every column and the running/starting variants; `cardActions` for every column, with and without question, with and without url; `machineChoices` offline, repo missing, ok, ordering, `lastId` preselect when ok and fallback when not, none ok → `preselect: null`; `boardToastItems` ids, warning vs no warning, done.
- [ ] **Step 2:** `node mod/intercom/test/board.test.mjs` → fails (module missing).
- [ ] **Step 3:** Implement `board.js` (pure: no imports except none needed).
- [ ] **Step 4:** `node mod/intercom/test/board.test.mjs` and `node mod/intercom/test/seen.test.mjs` → pass.
- [ ] **Step 5:** Installer: add `board.js` to the mod copy line; installer test asserts `board.js` installed. `bash integrations/test/install.test.sh` → PASS.
- [ ] **Step 6:** Commit `feat(mod): board logic for the Intercom panel`.

### Task 2: Board view (sections, filter, rows, Reply, Archive, open, toasts)

**Files:** Create `mod/intercom/board-view.js`. Modify `mod/intercom/main.js`, `integrations/install.sh` (copy `board-view.js`), `integrations/test/install.test.sh`.

`board-view.js` exports `class BoardView` (not a gpui `View`), constructed by the panel with `new BoardView(panel)`; it keeps a reference to the panel to use `panel.cli`, `panel.asArgs()`, `panel.error`, `panel.me`, `panel.data.needsYou`, `panel.replyTo`/`panel.replyInput()`/`panel.sendReply(cx)`, `panel.poll(cx)`. State: `cards`, `machines`, `filterInput` (lazy `InputState`), `todoOpen` (from `localStorage`), `busy`. Methods:

- `async refresh()`: `intercom board --json ...asArgs`; on failure set `panel.error` to `board: <err>` and keep the last good data; on success store `cards`/`machines`, then toasts via `decideToasts(loadSeen("seenBoard"), boardToastItems(cards), 3)` and `notify` (same pattern and `saveSeen` as `toastNew`; quiet first run).
- `poll(cx)`: like the panel's `poll` (own `busy` flag, `cx.spawn`, `cx.notify()`).
- `render(cx)`: filter input row on top (lazy input; placeholder text "Filter by # or title"), then `groupCards(...)` sections in the same look as the panel's `section()` (title + count; folded To do shows `TO DO (N)` and a `Show` button that sets and saves `todoOpen`; an open To do has `Hide`); `done` with `more` shows a dim `and N more` line.
- Card row (same structure and look as the panel's message row): line 1 `task`, title (truncate), and right-aligned dim `priority`/`size` when set; line 2 `cardLine(card, questionFor(card, panel.data.needsYou))` in `muted`, or in `blocked` color when the card is `needs_you` without a question; buttons from `cardActions`:
  - `reply`: `Reply…` toggling the panel's reply box with key `b-<task>` and the question's `short` (reuse the panel's `replyTo` / `replyInput` / `sendReply`, rendered under the card like in `row()`);
  - `agent`: `Open agent` only when `card.terminal` and `card.machine?.id === panel.me?.machine?.id`; runs `run("agent.focus", { terminal: card.terminal })` with the same error handling as `openAgent`;
  - `archive`: `Archive` → `intercom archive ...asArgs -- <task>`;
  - `open`: `↗` (tip "Open on GitHub") → `cx.open_url(card.url)`;
  - `approve` and `start`: rendered in Task 3 (in this task, leave them out of the row).
- Every action: run, then on failure `panel.error = "<action> failed: <err>"`, else `panel.error = null`; then `this.poll(cx)` and `panel.poll(cx)`.

`main.js` changes:

- `init`: `this.view` from `localStorage` (`"messages"` default), `this.board = new BoardView(this)`; when not `checking()`, a second timer `cx.timer.every(10000, (cx) => this.board.poll(cx))` and an initial `this.board.poll(cx)`.
- Header: two buttons `Messages` and `Board` (primary = current), saving `view`. The `● N need you` count stays.
- Body: `view === "board"` → `this.board.render(cx)` inside the same scroll container; else today's sections. The composer shows only in the Messages view.

- [ ] **Step 1:** Implement `board-view.js` and the `main.js` changes. (No unit test for rendering: the logic is in `board.js`; check syntax with `node --check mod/intercom/board-view.js` and `node --check mod/intercom/main.js`.)
- [ ] **Step 2:** Installer copies `board-view.js`; installer test asserts it. `bash integrations/test/install.test.sh` → PASS; `node mod/intercom/test/board.test.mjs` and `seen.test.mjs` → pass.
- [ ] **Step 3:** Commit `feat(mod): Board view in the Intercom panel`.

### Task 3: Start row and Approve form

**Files:** Modify `mod/intercom/board-view.js`.

- **Start…** button (actions `start`): toggles an inline row under the card (one open form at a time across the board, key `start-<task>`). The row lists `machineChoices(card, machines, lastMachine(card.repo)).choices`: each line `● name` (online, `t.foreground`) or `○ name` (offline, `t.dim`), the `reason` in dim when set; clicking an ok line selects it (selected line uses `t.accent`); not-ok lines do nothing. Under the list: `Start` (primary, only rendered when a selection exists) and `Cancel`. When no choice is ok: the row shows `No machine can run this card. On a machine with the repo: intercom repo add <repo> <path>` and only `Cancel`.
  - `Start` → `intercom start ...asArgs --machine <id> -- <task>`; on success save `lastMachine:<repo>` = id; close the row; error/poll handling as Task 2.
- **Approve…** button (action `approve`): toggles an inline form (key `approve-<task>`): done target buttons `none local draft-pr pr-ready merged` and harness buttons `claude-code codex` (primary = selected, initial = the card's values), model and effort inputs (lazy `InputState`, initial = the card's values or empty), `Approve` (primary) and `Cancel`. `Approve` → `intercom approve ...asArgs --target T --harness H [--model M] [--effort E] -- <task>` (model/effort only when non-empty); close; error/poll handling as Task 2.
- Opening one form closes any other (start, approve, or the reply box).

- [ ] **Step 1:** Implement. `node --check mod/intercom/board-view.js`; `node mod/intercom/test/board.test.mjs` → pass.
- [ ] **Step 2:** Commit `feat(mod): start a card on a machine and approve it from the panel`.

### Manual check (the user, on the Mac with Herdr)

After `git pull` and re-running the installer (or copying `mod/intercom/*.js` into `~/.config/herdr-app/mods/intercom/`): `herdr-app check ~/.config/herdr-app/mods/intercom` passes; then the spec's manual list (switch views; Start a Ready card on `syncropro-ai2004`; answer its question from the card; archive the Done card; Approve a To do card; a machine without the repo shows the reason; filter by number).
