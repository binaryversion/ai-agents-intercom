// Board logic: pure functions (no imports), so they can be tested with node.
export const SECTIONS = [["needs_you", "NEEDS YOU"], ["running", "RUNNING"], ["ready", "READY"], ["done", "DONE"], ["todo", "TO DO"]];

export function matchesFilter(card, text) {
  const q = String(text ?? "").trim().replace(/^#/, "").toLowerCase();
  if (!q) return true;
  return String(card.number).includes(q) || String(card.title ?? "").toLowerCase().includes(q);
}

export function groupCards(cards, { filter = "", todoOpen = false, doneLimit = 20 } = {}) {
  const hasFilter = String(filter).trim() !== "";
  const out = [];
  for (const [key, title] of SECTIONS) {
    let list = cards.filter((c) => c.column === key && matchesFilter(c, filter));
    const count = list.length;
    if (count === 0 && key !== "needs_you") continue;
    let more = 0;
    let folded = false;
    if (key === "done") {
      list = [...list].sort((a, b) => (a.ghUpdatedAt == null) - (b.ghUpdatedAt == null) || (a.ghUpdatedAt == null ? 0 : a.ghUpdatedAt < b.ghUpdatedAt ? 1 : a.ghUpdatedAt > b.ghUpdatedAt ? -1 : 0));
      more = Math.max(0, list.length - doneLimit);
      list = list.slice(0, doneLimit);
    } else {
      list = [...list].sort((a, b) => a.number - b.number);
    }
    if (key === "todo" && !todoOpen && !hasFilter) { folded = true; list = []; }
    out.push({ key, title, count, cards: list, more, folded });
  }
  return out;
}

// The newest open question/request for this card among the needs-you messages.
export function questionFor(card, needsYou) {
  let best = null;
  for (const m of needsYou) {
    if ((m.kind !== "question" && m.kind !== "request") || m.task !== card.task) continue;
    if (!best || m.createdAt > best.createdAt) best = m;
  }
  return best;
}

export function cardLine(card, question, known = true) {
  const line = baseLine(card, question);
  const live = card.column === "running" || card.column === "needs_you";
  return !known && live && card.terminal && card.machine ? `${line} · not in Herdr: hc machine add ${card.machine.name}` : line;
}

function baseLine(card, question) {
  const machine = card.machine?.name;
  switch (card.column) {
    case "needs_you": {
      const first = question ? String(question.body ?? "").split("\n").find((l) => l.trim() !== "") : undefined;
      const line = first?.trim();
      if (line) return card.warning ? `${line} · ⚠ ${card.warning}` : line;
      return card.warning || "needs you";
    }
    case "running":
      if (card.job && (card.job.state === "pending" || card.job.state === "taken")) return machine ? `starting on ${machine}…` : "starting…";
      if (!machine) return "running";
      return card.terminal ? `on ${machine}/${card.terminal}` : `on ${machine}`;
    case "ready":
      return `${card.harness} · ${card.doneTarget}` + (card.model ? ` · ${card.model}` : "");
    case "done":
      return machine ? `done on ${machine}` : "done";
    default:
      return `${card.harness} · ${card.doneTarget}`;
  }
}

// "show" is only an offer: the view enables it when Herdr knows the agent's machine.
export function cardActions(card, question) {
  const a = [];
  if (card.column === "todo") a.push("approve");
  else if (card.column === "ready") a.push("start", "approve");
  else if (card.column === "needs_you") { if (question) a.push("reply"); if (!question || card.warning) a.push("start"); if (card.terminal) a.push("show"); }
  else if (card.column === "running") a.push("show");
  else if (card.column === "done") a.push("archive");
  if (card.url) a.push("open");
  return a;
}

export function machineChoices(card, machines, lastId) {
  const choices = machines.map((m) => {
    const reason = !m.online ? "offline" : !(m.repos ?? []).includes(card.repo) ? `no ${card.repo}` : null;
    return { id: m.id, name: m.name, online: m.online, ok: reason === null, reason };
  });
  const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const ok = choices.filter((c) => c.ok).sort(byName);
  const last = ok.findIndex((c) => c.id === lastId);
  if (last > 0) ok.unshift(...ok.splice(last, 1));
  const rest = choices.filter((c) => !c.ok).sort(byName);
  return { choices: [...ok, ...rest], preselect: ok.length ? ok[0].id : null };
}

// Items for decideToasts (seen.js). A needs-you card without a warning toasts from the Messages poll instead.
export function boardToastItems(cards) {
  const items = [];
  for (const c of cards) {
    if (c.column === "needs_you" && c.warning) items.push({ id: `warn:${c.task}:${c.warning}`, title: `${c.task} needs you`, body: c.warning, level: "warning" });
    else if (c.column === "done") items.push({ id: `done:${c.task}`, title: `${c.task} done`, body: c.title, level: "info" });
  }
  return items;
}

// Toast bookkeeping for the board: `seen` is exactly the ids present now (a card that leaves and comes back
// toasts again; the list cannot grow). stored === null is the first run: seed quietly.
export function nextBoardSeen(stored, items, max = 3) {
  const old = new Set(stored ?? []);
  const fresh = stored === null ? [] : items.filter((i) => !old.has(i.id));
  return { seen: items.map((i) => i.id), toasts: fresh.slice(0, max), extra: Math.max(0, fresh.length - max) };
}

// Where an agent's terminal lives in Herdr. `machine` is { id, name }; Herdr calls this computer null.
export function agentTarget(machine, terminal, me) {
  if (!terminal || !machine) return null;
  const herdrMachine = machine.id === me?.machine?.id ? null : machine.name;
  return { address: herdrMachine ? `${herdrMachine}/${terminal}` : terminal, herdrMachine, terminal };
}

export function herdrKnows(target, herdrMachines) {
  return target.herdrMachine === null || herdrMachines.some((m) => m.name === target.herdrMachine);
}

export function tabName(card) {
  const prefix = card.number != null ? `#${card.number}` : card.task;
  const name = card.title ? `${prefix} ${card.title}` : prefix;
  return name.length > 40 ? `${name.slice(0, 39)}…` : name;
}

export function paneFor(panes, target) {
  const prefix = target.herdrMachine ? `${target.herdrMachine}/` : null;
  return panes.find((p) => p.terminal === target.address || (prefix && p.terminal === target.terminal && String(p.tab).startsWith(prefix))) ?? null;
}

export function spaceFor(spaces, herdrMachine) {
  return spaces.find((s) => s.name === "intercom" && (s.machine ?? null) === herdrMachine) ?? null;
}

// The tab (from spaces()) with this id, or null.
export function tabFor(spaces, tabId) {
  for (const s of spaces) for (const t of s.tabs ?? []) if (t.id === tabId) return t;
  return null;
}

// The Space list for Start: intercom first (made when missing), then the machine's other spaces.
export function spaceChoices(spaces, herdrMachine, last) {
  const mine = spaces.filter((s) => (s.machine ?? null) === herdrMachine);
  const existing = mine.find((s) => s.name === "intercom");
  const choices = [
    existing ? { id: existing.id, name: "intercom", isNew: false } : { id: null, name: "intercom", isNew: true },
    ...mine.filter((s) => s.name !== "intercom").map((s) => ({ id: s.id, name: s.name, isNew: false })),
  ];
  const preselect = (last?.id != null && choices.find((c) => c.id === last.id)) || (last?.name != null && choices.find((c) => c.name === last.name)) || choices[0];
  return { choices, preselect };
}

// The saved space on this machine (by id, then name, then intercom), or null.
export function resolveSpace(spaces, herdrMachine, saved) {
  const mine = spaces.filter((s) => (s.machine ?? null) === herdrMachine);
  return (saved?.id != null && mine.find((s) => s.id === saved.id)) || (saved?.name != null && mine.find((s) => s.name === saved.name)) || mine.find((s) => s.name === "intercom") || null;
}

const AUTO_OPEN_MS = 30 * 60 * 1000;

export function shouldAutoOpen(card, saved, opened, now) {
  return card.column === "running" && !!card.terminal && !!saved && saved.machineId === card.machine?.id && now - saved.at <= AUTO_OPEN_MS && !opened;
}

// The space saved at Start, only when it was chosen on this card's machine (ids and names are per machine).
export function spaceForCard(saved, card) {
  return saved && saved.machineId === card.machine?.id ? saved : null;
}
