// Show an agent in Herdr: give it a tab in the "intercom" space on its machine if it has none, then switch to it.
import { run, spaces, panes, machines, focused } from "herdr";
import { oneLine } from "./seen.js";
import { herdrKnows, paneFor, resolveSpace, tabFor } from "./board.js";

// Herdr may list a new space or pane a moment after the command that made it.
// terminal.keep finishes in the background, and a remote machine can take seconds: look for ~5 s.
async function settle(find, cx) {
  for (let i = 0; i < 25; i++) {
    const found = find();
    if (found) return found;
    await cx.sleep(200);
  }
  return find();
}

const inflight = new Set(); // addresses being shown, across both views
let running = 0;    // showAgent runs past the wait below
let bgRunning = 0;  // of those, background ones (they move the screen and put it back)

// A background run waits for every other run, and a foreground run waits for background ones.
async function waitTurn(background, cx) {
  for (let i = 0; i < 150; i++) {
    if (background ? running === 0 : bgRunning === 0) return true;
    await cx.sleep(200);
  }
  return false;
}

// Returns null on success, else an error string.
// space: the saved { id, name } to open in (falls back to "intercom"); background: leave the screen where it is.
export async function showAgent(target, name, cx, { space = null, background = false } = {}) {
  if (inflight.has(target.address)) return null;
  inflight.add(target.address);
  let counted = false;
  try {
    if (!(await waitTurn(background, cx))) return "Herdr is busy with another tab";
    running++; counted = true;
    if (background) bgRunning++;
    const known = machines();
    if (!herdrKnows(target, known)) {
      return `Herdr does not know machine ${target.herdrMachine}: hc machine add ${target.herdrMachine}`;
    }
    if (target.herdrMachine !== null) {
      const layout = known.find((m) => m.name === target.herdrMachine)?.layout;
      if (layout !== "ready") return `${target.herdrMachine} is not ready in Herdr (${layout})`;
    }
    const existing = paneFor(panes(), target);
    if (existing) {
      if (tabFor(spaces(), existing.tab)?.named === false) run("tab.rename", { id: existing.tab, name });
      if (!background) run("agent.focus", { terminal: target.address });
      return null;
    }
    const back = background ? focused() : null; // before anything moves
    const find = () => resolveSpace(spaces(), target.herdrMachine, space);
    let dest = find();
    if (!dest) {
      run("space.new", { name: "intercom", ...(target.herdrMachine ? { machine: target.herdrMachine } : {}), focus: !background });
      dest = await settle(find, cx);
      if (!dest) return "could not make the intercom space";
    }
    try {
      // terminal.keep puts the tab in the selected space, which must be on the terminal's machine
      run("space.select", { id: dest.id });
      run("terminal.keep", { terminal: target.address, place: "tab" });
      const pane = await settle(() => paneFor(panes(), target), cx);
      if (!pane) return "the tab did not appear";
      run("tab.rename", { id: pane.tab, name });
    } finally {
      // background: put the screen back even when the steps above failed
      if (back) {
        try {
          run("space.select", { id: back.space });
          run("tab.select", { id: back.tab });
          const focus = back.pane ? { pane: back.pane } : back.terminal ? { terminal: back.terminal } : null;
          if (focus) run("pane.focus", focus);
        } catch { /* best effort */ }
      }
    }
    if (!background) run("agent.focus", { terminal: target.address });
    return null;
  } catch (e) {
    return oneLine(e?.message ?? e);
  } finally {
    if (counted) { running--; if (background) bgRunning--; }
    inflight.delete(target.address);
  }
}
