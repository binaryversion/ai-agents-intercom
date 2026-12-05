// Show an agent in Herdr: give it a tab in the "intercom" space on its machine if it has none, then switch to it.
import { run, spaces, panes, machines } from "herdr";
import { oneLine } from "./seen.js";
import { herdrKnows, paneFor, spaceFor, tabFor } from "./board.js";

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

// Returns null on success, else an error string.
export async function showAgent(target, name, cx) {
  if (inflight.has(target.address)) return null;
  inflight.add(target.address);
  try {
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
      run("agent.focus", { terminal: target.address });
      return null;
    }
    let space = spaceFor(spaces(), target.herdrMachine);
    if (!space) {
      run("space.new", { name: "intercom", ...(target.herdrMachine ? { machine: target.herdrMachine } : {}), focus: true });
      space = await settle(() => spaceFor(spaces(), target.herdrMachine), cx);
      if (!space) return "could not make the intercom space";
    }
    // terminal.keep puts the tab in the selected space, which must be on the terminal's machine
    run("space.select", { id: space.id });
    run("terminal.keep", { terminal: target.address, place: "tab" });
    const pane = await settle(() => paneFor(panes(), target), cx);
    if (!pane) return "the tab did not appear";
    run("tab.rename", { id: pane.tab, name });
    run("agent.focus", { terminal: target.address });
    return null;
  } catch (e) {
    return oneLine(e?.message ?? e);
  } finally {
    inflight.delete(target.address);
  }
}
