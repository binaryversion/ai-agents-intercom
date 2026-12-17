// Board logic: pure functions (no imports), so they can be tested with node.
export const SECTIONS = [["needs_you", "NEEDS YOU"], ["running", "RUNNING"], ["ready", "READY"], ["done", "DONE"], ["todo", "TO DO"]];

export function matchesFilter(card, text) {
  const q = String(text ?? "").trim().replace(/^#/, "").toLowerCase();
  if (!q) return true;
  return String(card.number).includes(q) || String(card.title ?? "").toLowerCase().includes(q)
    || cardLabels(card, Infinity).shown.some((l) => l.name.toLowerCase().includes(q));
}

// The label intercom itself sets on a card that needs you; it is data, not something to show as a pill.
export const NEEDS_YOU_LABEL = "needs-you";

/** The labels to draw: `shown` (at most `max`, in the card's order, the needs-you label left out) and `more` (how many did not fit). */
export function cardLabels(card, max = 3) {
  const all = (Array.isArray(card.labels) ? card.labels : [])
    .filter((l) => l && typeof l.name === "string" && l.name.toLowerCase() !== NEEDS_YOU_LABEL);
  const shown = all.slice(0, max);
  return { shown, more: all.length - shown.length };
}

const hexRgb = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** WCAG relative luminance (0 black .. 1 white) of a #rrggbb color; null when it is not one. */
export function luminance(hex) {
  const rgb = hexRgb(hex);
  if (!rgb) return null;
  const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio (1..21) of two #rrggbb colors; null when either is not one. */
export function contrast(a, b) {
  const la = luminance(a), lb = luminance(b);
  if (la === null || lb === null) return null;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Whether a theme is light, from its background (the luminance where black and white contrast equally is about 0.18). */
export function isLightTheme(t) {
  const l = luminance(t?.background);
  return l !== null && l > 0.18;
}

export const LABEL_RING_CONTRAST = 1.8;
const LABEL_FALLBACK = "ededed"; // what GitHub gives a label without a color, and what the server stores

/**
 * How to draw a label: `bg` the pill fill (the color at 22% alpha on a dark theme, 16% on a light one), `dot` the solid color,
 * `ring` true when the color is too close to the background (`bg`, else white / near black) to show as a dot.
 */
export function labelStyle(hex, isLight, background = null) {
  const rgb = hexRgb(hex) ? String(hex).trim().replace(/^#/, "").toLowerCase() : LABEL_FALLBACK;
  const alpha = Math.round((isLight ? 0.16 : 0.22) * 255).toString(16).padStart(2, "0");
  const base = hexRgb(background) ? background : isLight ? "#ffffff" : "#0d1117";
  return { bg: `#${rgb}${alpha}`, dot: `#${rgb}`, ring: contrast(`#${rgb}`, base) < LABEL_RING_CONTRAST };
}

export function groupCards(cards, { filter = "", todoOpen = false, doneLimit = 20, sort = null } = {}) {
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
      list = sortCards(list, sort);
      more = Math.max(0, list.length - doneLimit);
      list = list.slice(0, doneLimit);
    } else {
      list = sortCards([...list].sort((a, b) => a.number - b.number), sort);
    }
    if (key === "todo" && !todoOpen && !hasFilter) { folded = true; list = []; }
    out.push({ key, title, count, cards: list, more, folded });
  }
  return out;
}

// Kanban: key, title, theme color key, one-line hint. The first two follow intercom; the other four follow the
// card's GitHub Project Status. Backlog cards (intercom "todo") are not on the kanban: they are approved from the
// side panel.
export const KANBAN_COLUMNS = [
  ["needs_you", "NEEDS YOU", "blocked", "Waiting for your answer"],
  ["running", "RUNNING", "working", "An agent is working"],
  ["ready", "Ready", "ansi3", "Approved, not started"],
  ["in_progress", "In progress", "ansi4", "Started before, no agent now"],
  ["in_review", "In review", "ansi5", "Waiting for a review"],
  ["done", "Done", "done", "Finished"],
];
const KANBAN_LIMIT = 30; // per column except NEEDS YOU and RUNNING; "+N more" adds 30

const byNumber = (a, b) => a.number - b.number;
const newestFirst = (a, b) => (a.ghUpdatedAt == null) - (b.ghUpdatedAt == null) || (a.ghUpdatedAt == null ? 0 : a.ghUpdatedAt < b.ghUpdatedAt ? 1 : a.ghUpdatedAt > b.ghUpdatedAt ? -1 : 0);
const IN_REVIEW_TARGETS = ["draft-pr", "pr-ready"];

// The kanban column of a card, or null for a card the kanban does not show (backlog, unknown).
// A Status not written back yet falls back to what intercom will write (see statusForCard on the server).
export function kanbanKey(card) {
  switch (card.column) {
    case "needs_you":
    case "running":
      return card.column;
    case "ready":
      return card.status === "In progress" ? "in_progress" : "ready";
    case "done":
      if (card.status === "In review") return "in_review";
      if (card.status === "Done") return "done";
      return IN_REVIEW_TARGETS.includes(card.doneTarget) ? "in_review" : "done";
    default:
      return null;
  }
}

// `limits` maps a column key to how many cards it shows (default 30); NEEDS YOU and RUNNING show all.
// Done shows only the cards that entered it today (local time); the older ones are `archived` on that column:
// { count, cards, more }, `limits.archive` of them (default 30). The split comes after the filter and the sort, so
// both columns keep the sorted order. A card without `colSince` (an older server) counts as today.
export function kanbanColumns(cards, { filter = "", limits = {}, sort = null, now = Date.now() } = {}) {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const isOlder = (c) => { const ms = Date.parse(c.colSince); return Number.isFinite(ms) && ms < midnight.getTime(); };
  return KANBAN_COLUMNS.map(([key, title, color, hint]) => {
    const newest = key === "done" || key === "in_review";
    let list = sortCards(cards.filter((c) => kanbanKey(c) === key && matchesFilter(c, filter)).sort(newest ? newestFirst : byNumber), sort);
    let archived;
    if (key === "done") {
      const old = list.filter(isOlder);
      list = list.filter((c) => !isOlder(c));
      const alimit = limits.archive ?? KANBAN_LIMIT;
      archived = { count: old.length, cards: old.slice(0, alimit), more: Math.max(0, old.length - alimit) };
    }
    const limit = key === "needs_you" || key === "running" ? Infinity : (limits[key] ?? KANBAN_LIMIT);
    const col = { key, title, color, hint, count: list.length, cards: list.slice(0, limit), more: Math.max(0, list.length - limit) };
    if (archived) col.archived = archived;
    return col;
  });
}

// Backlog cards (not on the kanban) that match the filter.
export function backlogCount(cards, filter = "") {
  return cards.filter((c) => c.column === "todo" && matchesFilter(c, filter)).length;
}

export const REPO_COLORS = ["ansi4", "ansi5", "ansi6", "ansi2", "ansi3", "ansi1"];

export function repoColor(repo) {
  let h = 0;
  for (const ch of String(repo ?? "")) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return repo == null ? REPO_COLORS[0] : REPO_COLORS[h % REPO_COLORS.length];
}

// A stable theme color key for a person, from their login (the same hash as repoColor).
export function loginColor(login) {
  let h = 0;
  for (const ch of String(login ?? "").toLowerCase()) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return REPO_COLORS[h % REPO_COLORS.length];
}

// The assignee avatars of a card: up to `max` circles ({ login, text, color }) and how many more there are.
export function assigneeAvatars(card, max = 3) {
  const all = Array.isArray(card.assignees) ? card.assignees : [];
  return { shown: all.slice(0, max).map((login) => ({ login, text: initials(login), color: loginColor(login) })), more: Math.max(0, all.length - max) };
}

// How long ago an ISO time was, short: "now", "5m", "3h", "2d", "3w" (then "11mo", "2y"); "" when it cannot be read.
export function sinceText(iso, now = Date.now()) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 365) return `${Math.floor(s / (86400 * 7))}w`;
  return `${Math.floor(s / (86400 * 365))}y`;
}

// Sub-issue progress for the card: { text: "2/5", fraction: 0.4 }, or null when there are no sub-issues.
export function subIssueProgress(card) {
  const s = card.subIssues;
  if (!s || !(s.total > 0)) return null;
  const done = Math.min(Math.max(0, s.done ?? 0), s.total);
  return { text: `${done}/${s.total}`, fraction: done / s.total };
}

export const isClosed = (card) => card.issueState === "closed";

export function metaLine(card) {
  const repo = card.repo ? String(card.repo).split("/").pop() : "";
  return [repo, card.harness, card.model, card.effort, card.doneTarget].filter((p) => p).join(" · ");
}

export function statusLines(card) {
  const lines = String(card.lastStatus?.body ?? "").split("\n").map((l) => l.trim()).filter((l) => l !== "").slice(0, 3);
  return lines.map((l) => (l.length > 120 ? `${l.slice(0, 119)}…` : l));
}

const TARGET_TAGS = { none: ["None", "dim"], local: ["Local commit", "ansi3"], "draft-pr": ["Draft PR", "ansi6"], "pr-ready": ["PR ready", "ansi4"], merged: ["Merged", "done"] };

export function targetTag(card) {
  const t = card.column === "done" ? TARGET_TAGS[card.doneTarget] : null;
  return t ? { label: t[0], color: t[1] } : null;
}

export function priorityColor(priority) {
  if (!priority) return null;
  return priority === "P0" ? "blocked" : priority === "P1" ? "ansi1" : priority === "P2" ? "ansi3" : "dim";
}

export function headerCounts(cards) {
  return {
    running: cards.filter((c) => c.column === "running").length,
    needsYou: cards.filter((c) => c.column === "needs_you").length,
    total: cards.filter((c) => c.column !== "done").length,
  };
}

// Cards that need the person plus open questions/requests whose task has no card on the board.
export function needsYouCount(cards, needsYou) {
  const tasks = new Set(cards.map((c) => c.task));
  const orphans = new Set((needsYou ?? []).filter((m) => (m.kind === "question" || m.kind === "request") && !tasks.has(m.task)).map((m) => m.short ?? m));
  return cards.filter((c) => c.column === "needs_you").length + orphans.size;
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
  else if (card.column === "ready") a.push("approve", "start"); // Approve first: a card can reach Ready from GitHub without one
  else if (card.column === "needs_you") { if (question) a.push("reply", "replied"); if (!question || card.warning) a.push("start"); if (card.terminal) a.push("show"); }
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

// Approve form: the provider / model / effort lists come from the server's catalog (GET /board `catalog`).
// A selection is { harness, model, effort }; model and effort are null for "Default".
export function providerOf(catalog, harness) {
  return (catalog ?? []).find((p) => p.harness === harness) ?? null;
}

// The provider's models. A current model the catalog does not have is added last, so opening the form never loses it.
export function modelChoices(catalog, harness, current) {
  const models = providerOf(catalog, harness)?.models ?? [];
  const cur = current === "" ? null : current ?? null;
  if (cur === null || models.some((m) => m.id === cur)) return models;
  return [...models, { id: cur, label: `${cur} (not in list)`, efforts: [] }];
}

export function effortChoices(catalog, harness, modelId) {
  const id = modelId === "" ? null : modelId ?? null;
  return providerOf(catalog, harness)?.models.find((m) => m.id === id)?.efforts ?? [];
}

// Makes a selection consistent after the user changed `changed` ("harness" or "model"). A new provider resets the
// model and the effort to Default; a new model keeps the effort only if it offers it.
export function fixChoice(catalog, sel, changed) {
  const out = { harness: sel.harness, model: sel.model ?? null, effort: sel.effort ?? null };
  if (changed === "harness") { out.model = null; out.effort = null; }
  else if (changed === "model" && out.effort !== null && !effortChoices(catalog, out.harness, out.model).includes(out.effort)) out.effort = null;
  return out;
}

// ---------- issue drawer (pure helpers; the drawing is in issue-view.js) ----------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "3d ago" for an ISO time; "" when it cannot be read.
export function timeAgo(iso, now = Date.now()) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  if (s < 86400 * 365) return `${Math.floor(s / (86400 * 30))}mo ago`;
  return `${Math.floor(s / (86400 * 365))}y ago`;
}

// "Mar 1, 2024" (UTC, so it reads the same everywhere); "" when it cannot be read.
export function dateText(iso) {
  const d = new Date(iso ?? NaN);
  return Number.isFinite(d.getTime()) ? `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}` : "";
}

// "AB" for alice-b, "AL" for alice, "?" for nothing.
export function initials(login) {
  const parts = String(login ?? "").split(/[-_.]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const s = parts.length > 1 ? parts[0][0] + parts[1][0] : parts[0].slice(0, 2);
  return s.toUpperCase();
}

// The state pill: Open green, Closed purple, Closed as not planned grey. `color` is a theme key.
export function statePill(issue) {
  if (issue?.state === "closed") {
    return issue.stateReason === "not_planned" ? { label: "Closed as not planned", color: "dim" } : { label: "Closed", color: "ansi5" };
  }
  return { label: "Open", color: "ansi2" };
}

// The card's column as the person sees it: the kanban column title, or "Backlog" for a card the kanban does not show.
export function columnTitle(card) {
  const key = kanbanKey(card);
  if (key) return KANBAN_COLUMNS.find((c) => c[0] === key)[1];
  return card.column === "todo" ? "Backlog" : String(card.column ?? "");
}

const refText = (r, repo) => (r ? `${r.repo && r.repo !== repo ? r.repo : ""}#${r.number}` : "");

// One timeline event as a row: a glyph, its theme color key, who did it and what, as segments:
// {text}, {label: {name, color}} or {text, url}. Comments are not events: the view draws them as boxes.
export function eventRow(e, repo = null) {
  const actor = e.actor ?? (e.kind === "status_changed" ? "Project" : "Someone");
  const row = (glyph, color, ...segments) => ({ glyph, color, actor, segments });
  const subject = (r, verb) => (r
    ? row("↗", "dim", { text: `${verb} ` }, { text: `${refText(r, repo)} ${r.title}`.trim(), url: r.url ?? null })
    : row("↗", "dim", { text: verb }));
  switch (e.kind) {
    case "labeled": return row("◆", "ansi3", { text: "added the " }, { label: e.label }, { text: " label" });
    case "unlabeled": return row("◆", "dim", { text: "removed the " }, { label: e.label }, { text: " label" });
    case "closed":
      return row("✓", e.stateReason === "not_planned" ? "dim" : "ansi5",
        { text: e.stateReason === "not_planned" ? "closed this as not planned" : e.stateReason === "completed" ? "closed this as completed" : "closed this" });
    case "reopened": return row("↻", "ansi2", { text: "reopened this" });
    case "assigned": return row("→", "ansi4", { text: e.assignee && e.assignee === e.actor ? "self-assigned this" : `assigned ${e.assignee ?? "someone"}` });
    case "unassigned": return row("→", "dim", { text: e.assignee && e.assignee === e.actor ? "removed their assignment" : `unassigned ${e.assignee ?? "someone"}` });
    case "renamed": return row("✎", "dim", { text: `changed the title "${e.from}" to "${e.to}"` });
    case "cross_referenced": return subject(e.source, "mentioned this in");
    case "connected": return subject(e.subject, "linked");
    case "referenced":
      return e.commit
        ? row("◦", "dim", { text: "referenced this in commit " }, { text: `${e.commit.oid} ${e.commit.message}`.trim(), url: e.commit.url ?? null })
        : row("◦", "dim", { text: "referenced this in a commit" });
    case "status_changed":
      return row("▣", "ansi6", { text: e.from ? `moved this from ${e.from} to ${e.to ?? "?"}` : `set the Status to ${e.to ?? "?"}` });
    default: return row("●", "dim", { text: String(e.kind ?? "changed this") });
  }
}

// Comments sent from the drawer that GitHub does not list yet: { text, at } stays until a timeline comment
// contains its text, or `keepMs` passed (it was probably refused: the next fetch shows the truth).
export function pendingComments(pending, timeline, now = Date.now(), keepMs = 120000) {
  return pending.filter((p) => now - p.at < keepMs && !timeline.some((e) => e.kind === "comment" && String(e.body ?? "").includes(p.text)));
}

// The card's properties as [name, value] rows for the drawer, leaving out what the card does not have.
export function propertyRows(card) {
  const rows = [];
  const add = (name, value) => { if (value !== null && value !== undefined && String(value).trim() !== "") rows.push([name, String(value)]); };
  add("Priority", card.priority);
  add("Size", card.size);
  add("Agent", [card.harness, card.model, card.effort].filter((x) => x).join(" · "));
  add("Target", card.doneTarget);
  add("Machine", card.machine ? `${card.machine.name}${card.terminal ? ` / ${card.terminal}` : ""}` : null);
  add("Branch", card.branch);
  return rows;
}

// ---------- filters, sort and keyboard selection (#115, #117) ----------

export const NO_LABELS = "(no labels)"; // the "No labels" option of the Label filter
export const FILTER_KINDS = ["assignee", "label", "repo"];
export const emptyFilters = () => ({ assignee: [], label: [], repo: [] });

const cardAssignees = (card) => (Array.isArray(card.assignees) ? card.assignees.filter((a) => typeof a === "string" && a) : []);

/** The options of one filter, with counts over `cards`: [{ id, label, count, color? }], No labels first, then by count desc, then name. */
export function filterOptions(cards, kind) {
  const counts = new Map();
  const colors = new Map();
  let none = 0;
  for (const c of cards) {
    let ids;
    if (kind === "assignee") ids = [...new Set(cardAssignees(c))];
    else if (kind === "repo") ids = c.repo ? [c.repo] : [];
    else if (kind === "label") {
      const ls = cardLabels(c, Infinity).shown;
      if (ls.length === 0) none++;
      for (const l of ls) if (!colors.has(l.name)) colors.set(l.name, l.color ?? null);
      ids = [...new Set(ls.map((l) => l.name))];
    } else ids = [];
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const out = [...counts].map(([id, count]) => (kind === "label" ? { id, label: id, count, color: colors.get(id) } : { id, label: id, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  if (kind === "label") out.unshift({ id: NO_LABELS, label: "No labels", count: none, color: null });
  return out;
}

/** Cards matching every filter that has a selection: any of the chosen values within one filter (OR), all filters together (AND). */
export function applyFilters(cards, filters) {
  const f = filters ?? {};
  const want = (k) => (Array.isArray(f[k]) ? f[k] : []);
  const [as, ls, rs] = [want("assignee"), want("label"), want("repo")];
  if (!as.length && !ls.length && !rs.length) return cards;
  return cards.filter((c) => {
    if (as.length && !cardAssignees(c).some((a) => as.includes(a))) return false;
    if (rs.length && !rs.includes(c.repo)) return false;
    if (ls.length) {
      const names = cardLabels(c, Infinity).shown.map((l) => l.name);
      if (!(names.length === 0 ? ls.includes(NO_LABELS) : names.some((n) => ls.includes(n)))) return false;
    }
    return true;
  });
}

export const SORT_KEYS = [["board", "Board order"], ["updated", "Updated"], ["created", "Created"], ["number", "Number"], ["title", "Title"]];

const createdOf = (c) => c.ghCreatedAt ?? null; // cards carry no creation time yet: the menu offers Created only when one does

/** The sort choices to offer for these cards (Created only when a card has a GitHub creation time). */
export const sortChoices = (cards) => SORT_KEYS.filter(([k]) => k !== "created" || cards.some((c) => createdOf(c) != null));

/**
 * A sorted copy of `cards` (a column's cards). sort = { key, dir: "asc"|"desc" }. "board" keeps the order given.
 * A card without the time sorts last whatever the direction. Ties fall back to the number.
 */
export function sortCards(cards, sort) {
  const key = sort?.key ?? "board";
  if (key === "board") return cards;
  const sign = sort.dir === "desc" ? -1 : 1;
  const byNum = (a, b) => (a.number ?? 0) - (b.number ?? 0);
  const time = (get) => (a, b) => {
    const x = get(a), y = get(b);
    if (x == null || y == null) return (x == null) - (y == null) || byNum(a, b);
    return x === y ? byNum(a, b) : (x < y ? -1 : 1) * sign;
  };
  let cmp;
  if (key === "updated") cmp = time((c) => c.ghUpdatedAt ?? null);
  else if (key === "created") cmp = time(createdOf);
  else if (key === "number") cmp = (a, b) => byNum(a, b) * sign;
  else if (key === "title") cmp = (a, b) => (String(a.title ?? "").toLowerCase().localeCompare(String(b.title ?? "").toLowerCase()) * sign) || byNum(a, b);
  else return cards;
  return [...cards].sort(cmp);
}

/** Stored choices back into shape (anything unknown is dropped). */
export function parsePrefs(raw) {
  let o = null;
  try { o = JSON.parse(raw); } catch { /* none */ }
  const filters = emptyFilters();
  for (const k of FILTER_KINDS) if (Array.isArray(o?.filters?.[k])) filters[k] = o.filters[k].filter((x) => typeof x === "string");
  const key = SORT_KEYS.some(([k]) => k === o?.sort?.key) ? o.sort.key : "board";
  return { filters, sort: { key, dir: o?.sort?.dir === "desc" ? "desc" : "asc" } };
}

/** The text on a filter button: "Label" or "Label: bug +1" (the first chosen option, then how many more). */
export function filterSummary(kind, selected, options) {
  const name = { assignee: "Assignee", label: "Label", repo: "Repo" }[kind];
  if (!selected.length) return name;
  const first = options.find((o) => o.id === selected[0])?.label ?? (selected[0] === NO_LABELS ? "No labels" : selected[0]);
  return `${name}: ${first}${selected.length > 1 ? ` +${selected.length - 1}` : ""}`;
}

const MOVE_KEYS = { up: "up", k: "up", down: "down", j: "down", left: "left", h: "left", right: "right", l: "right" };

/**
 * Moves the selection. `columns` is an array of arrays of card ids (left to right, top to bottom); `sel` the
 * selected id or null; `key` one of up/down/left/right or k/j/h/l. Up and down stop at the ends; left and right
 * skip empty columns and keep the row (clamped). Without a (still existing) selection any move picks the first card.
 */
export function moveSelection(columns, sel, key) {
  const dir = MOVE_KEYS[key];
  if (!dir) return sel;
  const cols = columns.filter((c) => c.length > 0);
  if (!cols.length) return null;
  const at = cols.findIndex((c) => c.includes(sel));
  if (at < 0) return cols[0][0];
  const row = cols[at].indexOf(sel);
  if (dir === "down") return cols[at][Math.min(row + 1, cols[at].length - 1)];
  if (dir === "up") return cols[at][Math.max(row - 1, 0)];
  const next = cols[dir === "left" ? Math.max(at - 1, 0) : Math.min(at + 1, cols.length - 1)];
  return next[Math.min(row, next.length - 1)];
}

// "just now", "2 min ago", "3 h ago", "4 d ago" for an ISO time; "" when it is not a time. A clock a little
// behind the server's counts as just now.
export function agoText(iso, now = Date.now()) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

// The kanban header's sync line from the board reply's `sync` block: { text, failed }, or null when sync is not
// configured (or the server is too old to say). The last failure shows only while it is newer than the last success.
export function syncLine(sync, now = Date.now(), maxError = 80) {
  if (!sync || sync.configured !== true) return null;
  const ok = Date.parse(sync.lastOkAt);
  const bad = Date.parse(sync.lastErrorAt);
  if (Number.isFinite(bad) && !(Number.isFinite(ok) && ok >= bad)) {
    let err = String(sync.lastError ?? "").replace(/\s+/g, " ").trim();
    if (err.length > maxError) err = `${err.slice(0, maxError - 1)}…`;
    return { text: `sync failed ${agoText(sync.lastErrorAt, now)}${err ? `: ${err}` : ""}`, failed: true };
  }
  if (Number.isFinite(ok)) return { text: `synced ${agoText(sync.lastOkAt, now)}`, failed: false };
  return { text: "not synced yet", failed: false };
}

/**
 * The board header's status line, in order: [{key, text, tone, tip}]. tone is "dim" or "blocked"; tip is "" when there is none.
 * "running" always shows; "needs" and "backlog" only above 0; "sync" only when sync is configured (a failure is
 * blocked-toned, with the full error as tip); "login" only when known.
 */
export function statusParts({ running = 0, needs = 0, backlog = 0, sync = null, login = "", now = Date.now() } = {}) {
  const parts = [{ key: "running", text: `${running} running`, tone: "dim", tip: "" }];
  if (needs > 0) parts.push({ key: "needs", text: `${needs} needs you`, tone: "blocked", tip: "" });
  if (backlog > 0) parts.push({ key: "backlog", text: `${backlog} in backlog`, tone: "dim", tip: "approve from the side panel" });
  const line = syncLine(sync, now);
  if (line) {
    const full = line.failed ? syncLine(sync, now, Infinity).text : "";
    parts.push({ key: "sync", text: line.text, tone: line.failed ? "blocked" : "dim", tip: full });
  }
  if (login) parts.push({ key: "login", text: `as ${login}`, tone: "dim", tip: login });
  return parts;
}

// ---------- table view (#119) ----------

// Table columns: [sort key, title, width in px]. Every column sorts. The first (the # key) is "number".
export const TABLE_COLUMNS = [
  ["number", "#", 64], ["title", "Title", 360], ["column", "Column", 120], ["assignee", "Assignees", 100], ["labels", "Labels", 220],
  ["priority", "Priority", 70], ["size", "Size", 56], ["agent", "Agent", 190], ["updated", "Updated", 90],
];
export const TABLE_WIDTH = TABLE_COLUMNS.reduce((n, c) => n + c[2], 0) + 3; // + the 3 px repo stripe of a row
export const TABLE_ROW_HEIGHT = 28;
const SIZE_ORDER = ["XS", "S", "M", "L", "XL"];

/** "claude-code · opus" for a card that has an agent, else "machine / terminal", else "". A card nobody started shows nothing. */
export function agentText(card) {
  if (!card.agentId && !card.terminal && !card.machine) return "";
  const a = [card.harness, card.model].filter((x) => x).join(" · ");
  if (a) return a;
  return card.machine ? `${card.machine.name}${card.terminal ? ` / ${card.terminal}` : ""}` : String(card.terminal ?? "");
}

const columnRank = (c) => KANBAN_COLUMNS.findIndex((k) => k[0] === kanbanKey(c));

// The value a table sort compares: null sorts last whatever the direction.
const TABLE_VALUE = {
  column: columnRank,
  assignee: (c) => cardAssignees(c).join(",").toLowerCase() || null,
  labels: (c) => cardLabels(c, Infinity).shown.map((l) => l.name.toLowerCase()).sort()[0] ?? null,
  priority: (c) => c.priority || null,
  size: (c) => (c.size ? (SIZE_ORDER.indexOf(String(c.size).toUpperCase()) + 1 || 100) : null),
  agent: (c) => agentText(c).toLowerCase() || null,
};

/**
 * The rows of the table: `cards` (already filtered) without the cards the kanban does not show (backlog), sorted.
 * sort = { key, dir }; "board" (or none) is the kanban order: column by column, Done and In review newest first.
 */
export function tableRows(cards, sort) {
  const rows = cards.filter((c) => kanbanKey(c) !== null);
  const key = sort?.key ?? "board";
  const sign = sort?.dir === "desc" ? -1 : 1;
  if (key === "board") {
    const newest = (c) => ["done", "in_review"].includes(kanbanKey(c));
    return rows.sort((a, b) => columnRank(a) - columnRank(b) || (newest(a) ? newestFirst(a, b) : 0) || byNumber(a, b));
  }
  const get = TABLE_VALUE[key];
  if (!get) return sortCards(rows, sort);
  return rows.sort((a, b) => {
    const x = get(a), y = get(b);
    if (x == null || y == null) return (x == null) - (y == null) || byNumber(a, b);
    return x === y ? byNumber(a, b) : (x < y ? -1 : 1) * sign;
  });
}

/** The sort after a click on the header of column `key`: a second click on the same one reverses; a new one starts ascending (newest first for Updated). */
export function tableSort(sort, key) {
  if (sort?.key === key) return { key, dir: sort.dir === "desc" ? "asc" : "desc" };
  return { key, dir: key === "updated" ? "desc" : "asc" };
}

/** A stored table sort back into shape; null (follow the board's sort) for anything unknown. */
export function parseTableSort(raw) {
  let o = null;
  try { o = JSON.parse(raw); } catch { /* none */ }
  if (!TABLE_COLUMNS.some((c) => c[0] === o?.key)) return null;
  return { key: o.key, dir: o.dir === "desc" ? "desc" : "asc" };
}

// ---------- Settings view (settings-view.js draws it) ----------

const START_PLACEHOLDERS = "Placeholders: {issues} (#42), {number} (42), {repo} (owner/name), {title}, {body} (the issue text), {target} (the done target).";

// The settings the Settings view edits, in order: key, label, help, box rows.
export const SETTINGS = [
  { key: "start_prompt.claude-code", label: "Start prompt for Claude Code",
    help: `The first prompt of an agent a card starts with Claude Code. ${START_PLACEHOLDERS}`, rows: 3 },
  { key: "start_prompt.codex", label: "Start prompt for Codex",
    help: `The first prompt of an agent a card starts with Codex. ${START_PLACEHOLDERS}`, rows: 6 },
  { key: "maestro_prompt", label: "Maestro prompt",
    help: "The standing instructions of Claude Maestro and Codex Maestro (intercom maestro claude|codex), the conductor of a Herdr Space. Read when a Maestro starts.", rows: 16 },
];

// "default", or "changed by ana, Dec 7, 2026", then " · 3 past changes" when there were any; "" while not loaded.
export function settingStatus(entry) {
  if (!entry) return "";
  const n = Number(entry.changes) || 0;
  const past = n ? ` · ${n} past change${n === 1 ? "" : "s"}` : "";
  if (entry.isDefault) return `default${past}`;
  const when = dateText(entry.updatedAt);
  return `changed by ${entry.updatedBy ?? "someone"}${when ? `, ${when}` : ""}${past}`;
}

// What a load does to one box: the server's value, unless the person edited the box since the last load (its text
// differs from what was loaded last). Returns the text to set, or null to leave the box alone.
export function settingToLoad(entry, boxValue, lastLoaded) {
  if (!entry || typeof entry.value !== "string") return null;
  if (lastLoaded !== undefined && lastLoaded !== null && boxValue !== lastLoaded) return null; // unsaved edit
  return boxValue === entry.value ? null : entry.value;
}
