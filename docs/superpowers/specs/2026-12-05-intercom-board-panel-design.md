# Intercom — Board in the Herdr panel

Date: 2026-12-05 · Status: approved · Builds on phase 2 (`2026-12-04-intercom-github-sync-design.md`, "Board panel
(on hold)") and the phase-1 panel (`mod/intercom/`)

## Why

The syncroPro test (cards #2406, #2410) proved the whole loop: a card started from a Mac ran an agent on
`syncropro-ai2004`, its question reached the Mac's Intercom panel, the reply woke the agent, the card went Done.
But everything except the reply was typed in a terminal: `intercom board` (about 250 lines for one person),
`intercom start '#N' --machine <name>`, `intercom archive '#N'`. A person controlling agents from one machine
(the Mac, with the Herdr desktop app) needs the board where the questions already are.

## Goals

1. The Intercom panel shows the person's **cards**, the ones that need action first, without scrolling through
   hundreds of `todo` cards.
2. From a card, the person can **approve** it (done target, harness, model, effort), **start** it on one of their
   machines, **answer** its open question, **open** the issue on GitHub, and **archive** it.
3. A failed start or a card that needs the person shows up at once (toast), as questions do today.
4. No server change: the panel uses the existing API through the CLI, as the phase-1 panel does.

## Non-goals

- Editing the issue body in the panel (`PATCH /cards/:task/body` exists; edit in GitHub for now).
- Drag and drop between columns, column-per-state (kanban) layout: the panel is 380 px wide.
- Cleaning up the worktree and terminal on archive (today archive leaves them, as phase 2 specified; a cleanup job
  is a separate change, see "Later").
- Showing the agent's terminal from another machine (placing card agents in a Herdr tab is a separate change).
- Stopping a running agent from the panel.
- Copying herdr-board code (ideas only, as phase 2 decided).

## Decisions to confirm with the user

| Topic | Proposal |
|---|---|
| One panel or two | **One panel, two views**: a `Messages | Board` switch in the header. The needs-you count shows in both. |
| Which cards show | Sections in this order: **Needs you**, **Running**, **Ready**, **Done**, then **To do** folded (count only until opened). A filter box matches number or title. |
| Start | A **Start…** button opens an inline row: the person's machines, those that can run the card first; Start is enabled only on an online machine with the card's repo. Last machine used is preselected. |
| Approve | **Approve…** on a To do card opens an inline form: done target (5 choices), harness (2), model and effort (optional text). Defaults are the card's current values. |
| Data | `intercom board --json` every 10 s (cards + machines), beside the existing 5 s `ls`/`inbox` poll. |

## Design

### Views

The header gains a two-button switch, `Messages` and `Board`; the choice is saved in the mod's `localStorage`.
`Messages` is today's panel, unchanged. `Board` replaces the scroll area with card sections; the composer stays at
the bottom of `Messages` only.

### Card row

One row per card, like a message row:

- line 1: `#N` (or `owner/repo#N` when the person's cards span several repos), title (truncated), and on the right
  the Priority/Size when set;
- line 2, by column:
  - `needs_you`: the open question's first line (the newest open question or request from `ls --json` whose task
    is this card), or the card's `warning` (a failed start, "agent stopped before done");
  - `running`: `on <machine>/<terminal>`, or `starting on <machine>…` while `job` is pending or taken;
  - `ready`: `<harness> · <done target>`, plus the model when set;
  - `done`: `done on <machine>` when known;
- buttons, by column:
  - `todo`: **Approve…**
  - `ready`: **Start…**, **Approve…** (to change settings)
  - `needs_you`: **Reply…** when there is an open question (the same reply box as the Messages view, by message
    short id); **Start…** when there is no live agent (failed start, agent gone), to start again
  - `running`: **Open agent** when the agent's machine is this one (as today, `agent.focus` on the terminal)
  - `done`: **Archive**
  - every card: **↗** opens the issue (`cx.open_url(card.url)`).

Server refusals (409 "an agent is still running", 400 "machine offline", "no checkout of repo") come back as the
CLI's error line and show in the panel's error bar, as replies do today.

### Start row

Pressing **Start…** expands under the card a list of the person's machines from `board.machines`:

- each machine: name, `●` online / `○` offline, and why it cannot run this card (`offline`, `no <repo>`);
- machines that can run it first; the one used last for this repo (saved in `localStorage`) preselected;
- **Start** runs `intercom start <task> --machine <id>`; the row closes and the card moves to Running on the next
  poll (the panel polls the board at once after an action).

When no machine can run the card, the row says so and shows the fix: `intercom repo add <repo> <path>` on a
machine.

### Approve form

Inline under the card: done target buttons (`none`, `local`, `draft-pr`, `pr-ready`, `merged`), harness buttons
(`claude-code`, `codex`), model and effort inputs; **Approve** runs
`intercom approve <task> --target T --harness H [--model M] [--effort E]`. A To do card moves to Ready.

### Sections and filter

- Order: Needs you, Running, Ready, Done, To do. Empty sections are hidden, except "nothing needs you".
- To do is folded by default and shows its count; its open state is saved.
- Done shows the 20 most recent (by `ghUpdatedAt`), with "and N more" (`intercom board` still lists all).
- A filter box above the sections (shown in the Board view) keeps cards whose number or title contains the text,
  case ignored; with a filter, To do unfolds.

### Toasts

Through the existing `decideToasts` (seen ids in their own key, quiet first run):

- a card that enters `needs_you` with a `warning` (start failed, agent gone): `#N needs you: <warning>`, level
  warning. Questions keep their current toast from the Messages poll, so a card waiting on a question does not
  toast twice.
- a card that enters `done`: `#N done`, level info.

### Code layout

- `mod/intercom/board.js` (new, pure, tested with node like `seen.js`): grouping and ordering of cards, filter,
  per-card line 2 and button set, machine eligibility for a card, the question for a card from `ls` data, toast
  items from two board snapshots.
- `mod/intercom/main.js`: the view switch, board poll, card rows, start row, approve form, actions through
  `this.cli`.
- `mod/intercom/test/board.test.mjs` (new).
- `integrations/install.sh`: copy `board.js` with the other mod files (and its test checks that).
- CLI: no change expected (`board --json`, `approve`, `start --machine <id>`, `archive` exist). If the approve
  flags turn out not to accept clearing a model or effort, that is a small CLI fix in the same change.

### Testing

- `board.test.mjs`: sections and order; To do folding and the filter; line 2 for each column; machine eligibility
  (offline, repo missing, ok); question matching by task; toast items (warning enters, done enters, first run
  quiet, no repeat).
- `herdr-app check mod/intercom` passes (no inputs created at load, as today).
- Installer test: `board.js` is installed.
- Manual on the Mac (syncroPro): switch views; a Ready card started on `syncropro-ai2004` from Start…; its
  question answered from the card row; Done card archived; Approve on a To do card; a start on a machine without
  the repo shows the reason and no request is sent; the filter finds a card by number.

## Later

- **Archive cleanup**: a job for the card's machine that removes the terminal and the worktree (keeping the
  branch), run by the waker like a start job.
- **Agent in a Herdr tab**: start jobs place the agent's terminal in a named tab, so it can be opened from the
  card on any machine.
- Body editing in the panel, with the 409 conflict view phase 2 specified.
