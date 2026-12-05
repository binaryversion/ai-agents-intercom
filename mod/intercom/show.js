// Show an agent in Herdr: give it a tab in the "intercom" space on its machine if it has none, then switch to it.
import { run, spaces, panes, machines } from "herdr";
import { oneLine } from "./seen.js";
import { herdrKnows, paneFor, spaceFor } from "./board.js";

// Herdr may list a new space or pane a moment after the command that made it.
async function settle(find, cx) {
  for (let i = 0; i < 10; i++) {
    const found = find();
    if (found) return found;
    await cx.sleep(100);
  }
  return find();
}

// Returns null on success, else an error string.
export async function showAgent(target, name, cx) {
  try {
    if (!herdrKnows(target, machines())) {
      return `Herdr does not know machine ${target.herdrMachine}: hc machine add ${target.herdrMachine}`;
    }
    if (paneFor(panes(), target)) {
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
  }
}
