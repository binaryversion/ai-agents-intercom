# Intercom — Kanban board and a nicer panel

Date: 2026-12-06 · Status: approved (auto-approve mode; decisions in the PR's decisions issue) · Issue #89 · Builds on
the board panel (`2026-12-05-intercom-board-panel-design.md`), agent tabs and space choice

## Why

The Board view is a list of sections inside a 380 px side panel. The board it is modelled on (herdr-board; ideas
only, no code) shows the cards as **side-by-side columns with colors**: a stripe per project, a meta line, the
agent's "where we are" lines, questions in red, done-target tags, and a header with "n/m running" and a red
"n needs you" pill. The person wants that look, a nicer panel, and **NEEDS YOU as the first column**.

## Goals

1. A **kanban board** in its own Herdr tab, full width: columns **NEEDS YOU · RUNNING · READY · TO DO · DONE**, in that
   order, each with a colored title and a count.
2. **Richer cards**, in the kanban and in the side panel: repo-colored stripe and number, priority and size chips, a
   meta line (`repo · harness · model · effort · target`), the agent's last status (up to three lines), open questions
   in red, warnings in orange, done-target tags in color, the machine and terminal while running.
3. A **nicer side panel**: a header with the running count and a red needs-you pill, the same card look, an **Open
   board** button that opens or selects the kanban tab.
4. Everything the side panel can do (Approve, Start with machine and space, Answer, Show, Open, Archive, filter) also
   works in the kanban.

## Non-goals

- Drag and drop between columns (columns follow the card's state; moving is done by the actions).
- An Archived column (the server leaves archived cards out of the board).
- A new-card dialog (cards come from GitHub issues).
- Editing the issue body.

## Decisions (auto-approved)

| Topic | Decision | Why |
|---|---|---|
| Where the kanban lives | A Herdr **tab** whose only pane is the intercom mod: `tab.new {name: "Intercom board", mod: "intercom", props: {view: "kanban"}}` | Full width without editing the layout; the side panel stays for questions. |
| Column order | NEEDS YOU, RUNNING, READY, TO DO, DONE | The person's rule (Needs you first); then by how soon a card needs attention. |
| Archived | Not shown | The server excludes archived cards; archiving cleans up (issue #71). |
| Colors | All from `theme()` so light and dark both work. Column titles: Needs you `blocked`, Running `working`, Ready `ansi3`, To do `dim`, Done `done`. Repo stripe and number: `ansi4, ansi5, ansi6, ansi2, ansi3, ansi1` chosen by a stable hash of `owner/repo`. Done-target tags: none `dim`, local `ansi3`, draft-pr `ansi6`, pr-ready `ansi4`, merged `done`. Priority chips: P0 `blocked`, P1 `ansi1`, P2 `ansi3`, others `dim`. Needs-you cards get a `blocked` border. | Readable in light and dark; repo color makes projects easy to tell apart. |
| "Where we are" | The newest `status` message of the card's agent (server adds `lastStatus {body, at}` to each card); its first three non-empty lines. Agents are asked in the first prompt to write status as three lines: `◎ goal`, `✓ done`, `→ next`. | Same idea as herdr-board; one small server change, no new endpoint. |
| To do size | To do shows the first 30 cards by number, then `+N more` that shows 30 more; the filter searches all. | People have hundreds of To do cards. |
| Data | Each copy (side panel, kanban tab) polls `intercom board --json` every 10 s and `ls --json` every 5 s, as the panel does today. | No shared state to keep in sync; the cost is two small requests every few seconds. |

## Design

### Server

`Card` gains `lastStatus: { body: string, at: string } | null`: the newest message with `kind = 'status'` on the card's
task sent by an agent (any subkind), via a lateral join in `CARD_SELECT`. Tests in `cards.test.ts`.

### CLI

`firstPrompt` adds: `Write intercom status as three short lines: "◎ <goal>", "✓ <what is done>", "→ <next step>".`

### Mod

- `board.js` (pure, tested): `KANBAN_COLUMNS` (keys and titles in the order above); `kanbanColumns(cards, { filter,
  todoLimit })` → `[{ key, title, count, cards, more }]` (all five columns, even empty); `repoColor(repo)` → palette
  index 0–5 (stable hash); `metaLine(card)` → `repo · harness · model · effort · target` (empty parts left out, repo
  as its name without the owner); `statusLines(card)` → up to 3 trimmed non-empty lines of `card.lastStatus.body`;
  `targetTag(card)` → `{ label, tone }` for done cards (`None`, `Local commit`, `Draft PR`, `PR ready`, `Merged`);
  `priorityTone(priority)` → `red | orange | amber | grey | null`; `headerCounts(cards)` → `{ running, total,
  needsYou }`.
- `card-view.js` (new): `renderCard(card, ctx)` draws one card for both layouts: stripe, number and title, chips,
  meta line, line 2 (as today: question, machine, warning), status lines, questions in red, done tag, action buttons
  and the inline forms (Start, Approve, Answer) that `BoardView` already owns.
- `board-view.js`: keeps state, polling and actions; renders either the **stack** (side panel: sections, as today but
  with `renderCard`) or the **kanban** (columns side by side, each its own vertical scroll, the row scrolling
  sideways when the tab is narrower than 5 × 260 px).
- `main.js`: `props().view === "kanban"` → the copy shows only the kanban (no Messages/Board switch, no composer);
  otherwise the side panel as today plus the new header (running count, red needs-you pill) and **Open board**:
  select the tab named `Intercom board` in the shown space if there is one (`spaces()`), else `tab.new` it there.
- Toasts: only the side panel copy toasts (the kanban copy sets `quiet`), so a card that needs you toasts once.

### Testing

- Node tests for every pure helper above (order, empty columns kept, To do limit and more, filter across columns,
  stable repo color, meta line with missing parts, status lines cut at 3, target tags, priority tones, counts).
- Server test: `lastStatus` is the newest status of the task, null without one, other tasks' statuses ignored.
- `herdr-app check` on the Mac; manual: the kanban opens in a tab, five columns in order, colors, a needs-you card
  answered from the kanban, Start with machine and space from the kanban, the side panel looks the same way.
