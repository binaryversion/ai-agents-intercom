# Intercom — Choose the Herdr space for a card's agent

Date: 2026-12-05 · Status: approved · Issue #87 · Builds on agent tabs (`2026-12-05-intercom-agent-tabs-design.md`, PR #86)

## Why

Show (PR #86) gives a card's agent a tab, always in a space named `intercom` on the agent's machine. People organise
work in their own spaces (one per project or customer) and want the agent's tab where they will look for it. The
person already chooses the machine in **Start…**; they want to choose the space there too.

## Goals

1. **Start…** lists the machines and, once one is chosen, the Herdr **spaces on that machine**; the person picks
   where the agent's tab will open. `intercom` stays the default (made when first used).
2. The choice is remembered for that card, and the last choice per repo and machine is preselected next time.
3. **Show** (Board and Messages) opens the tab in the card's chosen space.
4. The tab opens **by itself when the agent starts**, in the background: the person's shown space and tab are put
   back, so their screen does not jump a minute after pressing Start.
5. No server, CLI or waker change.

## Non-goals

- Choosing a space for agents not started from a card.
- Sharing the choice between Herdr clients: it is saved in this panel only (another computer's panel falls back to
  `intercom`).
- Moving an agent's existing tab to another space (Herdr's own tab drag does that).
- Creating a new named space from the Start row (beyond `intercom`); people make spaces in Herdr.

## Decisions to confirm with the user

| Topic | Proposal |
|---|---|
| Default space | `intercom` on the chosen machine (made when first needed), unless a last choice for this repo and machine still exists. |
| Auto-open | **On**, in the background: when the card turns Running with a terminal, the panel gives it its tab in the chosen space, then puts back the space and tab the person was on. Only for cards started from this panel. |
| Where saved | Panel `localStorage`: `space:<task>` (this card) and `lastSpace:<repo>:<machine id>` (preselect). |

## Design

### Start row

After the machine list, when a machine is selected:

- a second list, **Space**: `intercom` first (marked `new` when it does not exist yet on that machine), then that
  machine's other spaces from `spaces()` (`machine` = the Herdr machine of the chosen intercom machine, `null` for
  this computer), in Herdr's order, by name;
- preselected: the saved `lastSpace` for this repo and machine if that space still exists, else `intercom`;
- when Herdr does not know the machine or its layout is not `ready`, the list shows one dim line (`spaces not
  loaded: the tab opens in intercom`) and the choice is `intercom`;
- changing the machine resets the space to that machine's preselect.

**Start** saves `space:<task>` = `{ machineId, id, name }` (`id` null for a not-yet-made `intercom`) and, on
success, `lastSpace:<repo>:<machineId>`.

### Finding the space

`resolveSpace(spaces, herdrMachine, saved)`: the space with `saved.id` on that machine; else one with
`saved.name` on that machine; else `intercom` on that machine; else null (make `intercom`). A saved choice for
another machine (the card was restarted elsewhere) is ignored.

### Show and auto-open

`showAgent(target, name, cx, { space, background })` (show.js):

- the space is `resolveSpace(...)` of the card's saved choice (none → `intercom`, as today);
- `background: false` (Show button): as today: select the space, `terminal.keep`, rename, focus the agent;
- `background: true` (auto-open): remember `focused()` (its `space` and `tab`), select the target space,
  `terminal.keep`, rename the new tab, then `space.select` the remembered space and `tab.select` the remembered tab;
  no `agent.focus`. Errors are shown in the action line as `auto-open failed: …`; a later Show can retry.
- an agent that already has a pane is never given a second tab (both modes).

Auto-open trigger (board-view.js, after each board refresh): a card that is `running`, has a `terminal`, was
started from this panel (`space:<task>` saved within the last 30 minutes), and has not been auto-opened yet
(`opened:<task>:<terminal>` not saved) → `showAgent(..., { background: true })`, then save `opened:<task>:<terminal>`
whatever the result, so it is tried once per agent.

### Code layout

- `board.js` (pure, tested): `spaceChoices(spaces, herdrMachine, last)` → `{ choices: [{ id, name, isNew }],
  preselect }`; `resolveSpace(spaces, herdrMachine, saved)`; `shouldAutoOpen(card, saved, opened, now)`.
- `show.js`: the `space` and `background` options; restore of `focused()` space and tab.
- `board-view.js`: the Space list in the Start row, saving the choice, the auto-open trigger; Show passes the
  card's saved space.
- `main.js`: Messages-view Show passes the saved space of the matching card.

### Testing

- Node tests: `spaceChoices` (no spaces, `intercom` missing → new first, existing `intercom`, last choice
  preselected, last choice gone → `intercom`, other machine's spaces excluded); `resolveSpace` (by id, by name
  when the id changed, fallback to `intercom`, other machine ignored); `shouldAutoOpen` (running with terminal and
  recent choice, too old, already opened, not running, no terminal).
- `herdr-app check` passes.
- Manual on the Mac: choose a machine and an existing space, Start; within about a minute the tab `#<N> <title>`
  appears in that space while the screen stays where it was; Show switches to it; a second card with `intercom`
  chosen opens there; Start on a machine whose layout is loading shows the dim line and uses `intercom`.
