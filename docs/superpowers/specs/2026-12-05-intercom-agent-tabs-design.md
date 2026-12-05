# Intercom — Card agents in a Herdr tab

Date: 2026-12-05 · Status: approved · Issue #69 · Builds on the board panel (`2026-12-05-intercom-board-panel-design.md`)

## Why

A card's agent is started by the waker on the chosen machine with `hc run --bg --no-parent`. The terminal runs, but
it has no pane: nobody sees it in the Herdr app, and the person cannot watch or type into the agent from the
machine they control the board from (often another computer).

## What we learned from Herdr (tested on a real setup)

- `hc` (herdr-core) cannot make tabs. Tabs and spaces live in each machine's core and are edited by the Herdr
  **desktop app**, including those of other machines it is connected to.
- `terminal.keep {terminal, place: "tab"}` gives a running terminal without a pane a new tab, **in the selected
  space**; the tab is named after the terminal (`issue-<N>` for card agents). It takes the terminal id address
  (`<machine>/t22`), not the name.
- A terminal's pane must stay on its own machine: with a space of another machine selected, `terminal.keep` fails
  ("A terminal's pane must stay on its own machine.").
- `terminal.keep` has no `space` argument. `space.new {name, folder, machine, focus}`, `space.select {id}`,
  `tab.rename {id, name}`, `agent.focus {terminal}` exist; `spaces()`, `panes()`, `machines()` are live in mods.
- The desktop app's machine names (`hc machine ls`) can match intercom's machine names (they do in the customer
  setup), so a card's `machine.name` + `terminal` is the Herdr address `<machine>/<terminal>`.

## Goals

1. From a card (Running or Needs you) the person can **Show** its agent: Herdr switches to the agent's tab, giving
   it one first if it has none.
2. The tab is named after the card: `#<N> <title>` (shortened).
3. Card agents get their tab in one predictable place per machine: a space named **`intercom`** on that machine.
4. The same Show works from a question or message in the Messages view when the sending agent is a card agent on
   another machine (today "Open agent" works only on the same machine).
5. No server or CLI change; the waker keeps starting agents headless, so cards start while no Herdr app is open.

## Non-goals

- Placing tabs automatically when a card starts: `terminal.keep` acts on the selected space, so doing it without a
  click would switch the person's screen. Possible later as an opt-in.
- Starting the agent from the desktop app (`tab.new` with `argv`) instead of the waker: the start would then
  depend on a Herdr app being open.
- Closing the tab on archive (part of the archive clean-up, issue #71).

## Design

### The agent's address

- `herdrMachine(card)`: `null` when `card.machine.id` is this machine (`me.machine.id`), else `card.machine.name`.
- Address: `<terminal>` for this machine, `<herdrMachine>/<terminal>` otherwise.
- **Show** is offered when the card has a `terminal` and either the machine is this one or `machines()` lists that
  name; otherwise the button is hidden and, on a running card, the line shows `not in Herdr: add <name> with hc
  machine add`.

### Show

1. If a pane already holds the terminal (`panes()` entry whose `terminal` is the address): `agent.focus {terminal}`.
2. Else:
   - find the space named `intercom` whose `machine` is the card's Herdr machine (`spaces()`); if none:
     `space.new {name: "intercom", machine, folder: <worktree parent or empty>, focus: true}` and find it again;
   - `space.select {id}`; `terminal.keep {terminal: address, place: "tab"}`;
   - find the new pane in `panes()` and `tab.rename {id: <its tab>, name: "#<N> <title>"}` (title cut so the name
     is at most 40 characters);
   - `agent.focus {terminal}`.
3. Any failure (command throws, space or pane not found after the call) shows in the board's action error line
   (`show failed: …`); nothing is retried automatically.

Spaces and panes may update a moment after a command returns; the code looks them up again after each command and,
if a lookup comes back empty, waits for the next render (one retry via `cx.spawn`) before reporting failure.

### Where

- Board view: **Show** replaces **Open agent** on Running cards and is added to Needs you cards that have a terminal.
- Messages view: **Open agent** becomes **Show** and uses the same code when the message's sender has a terminal
  and a machine (`from.terminal`, `from.machine`), for this machine or a Herdr machine.

### Code layout

- `mod/intercom/board.js`: pure `agentAddress(card | from, me)` and `tabName(card)` (tests in `board.test.mjs`).
- `mod/intercom/show.js` (new): `showAgent({ address, machine, tabName }, cx)` using `run`, `spaces`, `panes`,
  `machines` from `herdr`; returns an error string or null.
- `board-view.js` and `main.js`: buttons call `showAgent`; installer copies `show.js`.

### Testing

- Node tests for `agentAddress` (this machine, other machine, missing terminal) and `tabName` (shortening).
- `herdr-app check` passes.
- Manual on the Mac: Show on a running card whose agent runs on another machine creates the `intercom` space there
  (first time), the tab `#<N> <title>`, and switches to it; Show again just switches; Show from a question in the
  Messages view does the same; a card on a machine Herdr does not know shows the hint and no button.
