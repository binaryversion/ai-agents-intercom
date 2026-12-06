# Intercom Kanban Implementation Plan

> **For agentic workers:** Use subagent-driven development (recommended) or execute task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A full-width kanban board (NEEDS YOU · RUNNING · READY · TO DO · DONE) in its own Herdr tab, and richer, colored cards in both the kanban and the side panel.

**Architecture:** The server adds `lastStatus` to board cards. Pure helpers in `mod/intercom/board.js` (node-tested) decide columns, colors and text. A new `mod/intercom/card-view.js` draws one card for both layouts. `board-view.js` renders a stack (side panel) or columns (kanban). `main.js` picks the kanban when the copy's `props().view === "kanban"` and gives the side panel a new header with an **Open board** button.

**Tech Stack:** server Node 24 + pg (`node:test`); Herdr mod (gpui-kit `v_flex`/`h_flex`/`div`, `theme()`, `props()`, `run`, `spaces()`); node tests with `node:assert`.

**Spec:** `docs/superpowers/specs/2026-12-06-intercom-kanban-design.md` (issue #89; auto-approved).

## Global Constraints

- Column order exactly: `needs_you` "NEEDS YOU", `running` "RUNNING", `ready` "READY", `todo` "TO DO", `done` "DONE". All five always shown in the kanban (empty ones say `nothing`).
- Colors only from `theme()` keys (spec "Colors" row): columns `blocked`/`working`/`ansi3`/`dim`/`done`; repo palette `["ansi4","ansi5","ansi6","ansi2","ansi3","ansi1"]`; target tags none `dim`, local `ansi3`, draft-pr `ansi6`, pr-ready `ansi4`, merged `done`; priority P0 `blocked`, P1 `ansi1`, P2 `ansi3`, other `dim`. Pure helpers return the theme **key**, the view looks it up (fallback `t.dim` when a key is missing).
- Kanban tab name exactly `Intercom board`; props `{ view: "kanban" }`.
- Kanban column width 260 px minimum, columns share the width (`flex_1`), each column scrolls vertically, the row scrolls sideways when narrower than 5 × 260.
- To do limit 30 per step (`+N more` adds 30).
- Mod rules as before: no Node APIs, no `setTimeout`; nothing runs while `checking()`; `InputState.new` only in init; Herdr commands only in handlers or `cx.spawn`, never during render. Both copies (panel and kanban tab) run the same `main.js`; only the side panel copy toasts.
- Commit messages carry no attribution lines (no Co-Authored-By trailer). No personal data (home paths, people's user or machine names) in code, comments, tests or commit messages; fixtures like `acme/api`, `laptop-2`, `t7`.

## Review Focus

1. **Order and colors**: NEEDS YOU first; every color a theme key. Pinned in Task 2 tests.
2. **Same actions in both layouts**: Approve, Start (machine + space), Reply, Show, Open, Archive and the filter work in the kanban exactly as in the panel (one `renderCard`, one `BoardView` state). Checked in Task 3 review.
3. **No double toasts / no render-time commands** with two copies running. Checked in Task 3 review.

## File Structure

- Task 1: `server/src/cards.ts`, `server/test/cards.test.ts`, `cli/intercom.mjs` (`firstPrompt`).
- Task 2: `mod/intercom/board.js`, `mod/intercom/test/board.test.mjs`.
- Task 3: create `mod/intercom/card-view.js`; modify `mod/intercom/board-view.js`, `mod/intercom/main.js`, `integrations/install.sh` (copy `card-view.js`), `integrations/test/install.test.sh`.

---

### Task 1: `lastStatus` on cards; three-line status prompt

- `cards.ts`: `Card` gains `lastStatus: { body: string; at: string } | null`. In `CARD_SELECT` add a `LEFT JOIN LATERAL (SELECT body, created_at FROM messages m WHERE m.task = c.task AND m.kind = 'status' AND m.sender_agent_id IS NOT NULL ORDER BY created_at DESC LIMIT 1) ls ON true` and map it in `toCard` (`at` ISO string).
- `cli/intercom.mjs` `firstPrompt`: append `Write intercom status as three short lines: "◎ <goal>", "✓ <what is done>", "→ <next step>". ` before `intercom done …` guidance (keep the rest unchanged).

- [ ] **Step 1: Failing tests** (`cards.test.ts`): board card has `lastStatus` = newest status from an agent on that task; `null` with none; a person's status message (no agent) is ignored; another task's status is ignored. Use the existing helpers that create agents and post messages in that file.
- [ ] **Step 2:** run → fail. **Step 3:** implement. **Step 4:** `cd server && npm test` and `node --test --test-concurrency=1 cli/test/` → pass (fix any CLI test that pins the first prompt text).
- [ ] **Step 5:** Commit `feat(server): cards carry the agent's last status`.

### Task 2: Pure kanban helpers in `board.js`

Exports (exact names; keep existing exports working):

- `KANBAN_COLUMNS` = `[["needs_you","NEEDS YOU","blocked"],["running","RUNNING","working"],["ready","READY","ansi3"],["todo","TO DO","dim"],["done","DONE","done"]]` (key, title, color key).
- `kanbanColumns(cards, { filter = "", todoLimit = 30, doneLimit = 30 } = {})` → `[{ key, title, color, count, cards, more }]` for all five columns. Sorting as `groupCards` does today (done newest first, others by number). `count` = matches after the filter; `cards` cut to the limit for todo and done; `more` = the rest.
- `REPO_COLORS` = `["ansi4","ansi5","ansi6","ansi2","ansi3","ansi1"]`; `repoColor(repo)` → one of them, from a stable string hash (same repo → same key; `null` repo → `REPO_COLORS[0]`).
- `metaLine(card)` → parts joined by ` · `: repo name without owner, harness, model, effort, done target; empty parts left out.
- `statusLines(card)` → up to 3 trimmed non-empty lines of `card.lastStatus?.body`, each cut to 120 chars with `…`; `[]` when none.
- `targetTag(card)` → for `column === "done"`: `{ label, color }` with labels `None`, `Local commit`, `Draft PR`, `PR ready`, `Merged` for targets `none`, `local`, `draft-pr`, `pr-ready`, `merged` and the colors from Global Constraints; else `null`.
- `priorityColor(priority)` → `blocked` for `P0`, `ansi1` for `P1`, `ansi3` for `P2`, `dim` for any other non-empty value, `null` for empty.
- `headerCounts(cards)` → `{ running, needsYou, total }` (`running` = column running, `needsYou` = column needs_you, `total` = cards not done).

- [ ] **Step 1: Failing tests** in `board.test.mjs` for each export: order and titles; empty columns kept; filter across columns; todo limit 30 with `more`; done newest first; repo color stable and in the palette; meta line with missing parts; status lines (none, 2, 5 → 3, long line cut); target tags for each target and null outside done; priority colors; header counts.
- [ ] **Step 2:** run → fail. **Step 3:** implement. **Step 4:** `node mod/intercom/test/board.test.mjs` and `node mod/intercom/test/seen.test.mjs` pass.
- [ ] **Step 5:** Commit `feat(mod): kanban helpers: columns, colors, meta and status lines`.

### Task 3: Card view, kanban layout, panel header and Open board

- `card-view.js`: `export function renderCard(view, card)` — move the body of `BoardView.card(card)` here and extend it. Layout of one card (rounded 8, `t.surface` background, 1 px `t.border`; needs-you cards `t.blocked` border):
  - a 3 px left stripe in `t[repoColor(card.repo)]`;
  - line 1: number (`#N`, or the task when no number) in the repo color, semibold; the title (truncate); right side chips: priority (text in `priorityColor`), size (dim);
  - meta line (`metaLine`, dim, 11 px);
  - line 2 (`cardLine` as today): `t.blocked` for a needs-you card, `t.ansi3` when the card has a `warning`, else `t.muted`;
  - status lines (`statusLines`): first line `t.foreground`, others `t.muted`; the third (`→ …`) in `t.accent` when it starts with `→`;
  - done tag (`targetTag`) as a small rounded chip, text and 1 px border in its color;
  - buttons and inline forms exactly as today (Reply, Show, Start…, Approve…, ↗, Archive; Start form with machines and spaces; Approve form; reply input).
- `board-view.js`: `card(card)` calls `renderCard(this, card)`. New `renderKanban()`:
  - header row: `Intercom` (semibold), `n/m running` (dim), a `blocked`-colored pill `k needs you` when k > 0, the filter input (same `filterState()`), a refresh button;
  - the five columns from `kanbanColumns(this.cards, { filter, todoLimit: this.todoLimit })`, each: title in its color (11 px, semibold, uppercase) and count (dim), then its cards with 8 px gaps, `+N more` button on To do (adds 30 to `this.todoLimit`) and Done.
  - `render()` stays the stack for the side panel (sections as today, with the new card look).
- `main.js`:
  - `const KANBAN = props()?.view === "kanban"` read in the constructor (guard: `props()` may throw or be null while `checking()`).
  - kanban copy: always the Board data, no Messages/Board switch, no composer; `render` returns `board.renderKanban()` filling the pane; toasts off (`quiet`).
  - side panel header: `Intercom`, `n running`, a `blocked` pill `k needs you` (when k > 0), the existing view switch, and **Open board** (handler in `cx.spawn`): find a tab named `Intercom board` in the shown space (`focused().space`, `spaces()`), `tab.select` it; else `run("tab.new", { name: "Intercom board", space: <shown space id>, mod: "intercom", props: { view: "kanban" }, focus: true })`. Errors go to the panel's `error`.
  - The kanban copy polls the board every 10 s and `ls` every 5 s like the panel (needed for questions).
- Installer copies `card-view.js`; installer test asserts it.

- [ ] **Step 1:** Implement. `node --check` on `card-view.js`, `board-view.js`, `main.js`; mod tests pass; `bash integrations/test/install.test.sh` → PASS. Search `mod/intercom/gpui-kit.d.ts` for every builder method used (`overflow_x_scroll`, `overflow_y_scroll`, `min_w`, `border_l`…) rather than guessing; herdr-app is not installed here.
- [ ] **Step 2:** Commit `feat(mod): kanban board tab and richer colored cards`.

### Manual check (the user, on the Mac)

`herdr-app check` passes. **Open board** opens a tab `Intercom board` with five columns, NEEDS YOU first; cards show the repo stripe, chips, meta line and status lines; a needs-you card has a red border and can be answered in the kanban; Start with machine and space works from the kanban; the side panel shows the same card look and the header pill.
