// Board view of the Intercom panel: the person's cards by state. A plain class driven by the panel (main.js),
// which supplies the CLI runner, the error bar, the shared reply box and the button builder.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { loadSeen, oneLine } from "./seen.js";
import { groupCards, kanbanColumns, backlogCount, headerCounts, needsYouCount, questionFor, cardActions, boardToastItems, machineChoices, nextBoardSeen, agentTarget, herdrKnows, tabName, spaceChoices, shouldAutoOpen, spaceForCard, providerOf, modelChoices, effortChoices, fixChoice, syncLine, statusParts } from "./board.js";
import { showAgent } from "./show.js";
import { renderCard, renderGroup, themed } from "./card-view.js";
import { IssueDrawer } from "./issue-view.js";
import { applyFilters, emptyFilters, kanbanKey, parseTableSort } from "./board.js";
import { loadPrefs, filterButtons, menuPanel, closeMenu } from "./filters-view.js";
import { makeNavInputs, keyRoot, selectable, helpPanel } from "./keys-view.js";
import { loadTableState, tableCards, renderTable, viewSwitch } from "./table-view.js";
import { createPoller } from "./poller.js";
import { theme, notify, checking, machines, spaces } from "herdr";

const SEEN_BOARD_KEY = "seenBoard"; // per login: seenBoard:<login>
const MAX_TOASTS = 3;
const TARGETS = ["none", "local", "draft-pr", "pr-ready", "merged"];
const HARNESSES = ["claude-code", "codex"]; // only without a server catalog (older server)
const SECTION_COLORS = { needs_you: "blocked", running: "working", ready: "ansi3", done: "done", todo: "dim" };
const FETCH_RECHECK_MS = 3000; // after Fetch now: the server polls GitHub in the background, so look again after this
const COLUMN_WIDTH = 300; // kanban columns keep this width; the row scrolls sideways when the tab is narrower

// localStorage read (one argument) or write (two); failures are ignored
function store(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* ignore */ }
  return null;
}

export class BoardView {
  constructor(panel) {
    this.panel = panel;
    this.cards = [];
    this.catalog = null;    // provider / model / effort lists from the server; null on an older server
    this.machines = [];
    this.sync = null;       // the board reply's sync block; null on an older server
    this.fetching = false;  // Fetch now is running
    this.filterInput = null; // made by makeInputs() from the panel's init
    this.poller = createPoller({ now: Date.now() }); // the board poll (poller.js)
    this.form = null;       // the one open form: { type: "start"|"approve", key, card, ... }
    this.model = null;      // approve inputs, made by makeInputs()
    this.effort = null;
    this.actionError = null; // a failed action: stays until the next action, a view switch or ✕
    this.opened = new Set(); // opened:<task>:<terminal> keys, so a failing localStorage cannot repeat an open
    this.inflight = new Set(); // task ids with an action running
    this.boardError = null; // own error line: the Messages poll clears the panel's every 5 s
    this.quietOnce = false; // after a Switch: seed the new person's seen ids without toasting
    let open = false;
    try { open = localStorage.getItem("todoOpen") === "1"; } catch { /* ignore */ }
    this.todoOpen = open;
    this.drawer = new IssueDrawer(this); // the issue drawer (issue-view.js)
    this.filters = emptyFilters(); // Assignee / Label / Repo choices, remembered per login (filters-view.js)
    this.sort = { key: "board", dir: "asc" };
    this.prefsFor = undefined;
    this.menu = null;       // the open filter or sort menu: { kind }
    this.menuOut = null;
    this.menuSearch = null; // the menus' search box, made by makeInputs()
    this.sel = null;        // keyboard selection: a card's task id (keys-view.js)
    this.help = false;
    this.keys = null;       // the focus handle the board's root tracks
    this.typing = new Set(); // text boxes that have the keyboard: keys do nothing meanwhile
    this.scrolls = {};      // kanban column key -> ScrollHandle
    this.limits = {};       // kanban: cards shown per column, +30 per "more" (board.js default 30)
    this.tableMode = false; // the kanban tab shows the table instead of the columns (table-view.js), remembered
    this.tableSortState = null; // the table's own sort once a header was clicked; null follows the board sort
    loadTableState(this);
    try { this.tableSortState = parseTableSort(localStorage.getItem("tableSort")); } catch { /* ignore */ }
  }

  // called from the panel's init (InputState.new is refused during render)
  makeInputs(cx) { this.filterState(); this.approveInputs(); this.drawer.makeInputs(cx); makeNavInputs(this, cx); }

  openIssue(card, cx) { this.sel = card.task; this.drawer.open(card, cx); }

  // The reply box of a card that asks a question (the Reply button's action, also the r key).
  openReply(card, cx) {
    const p = this.panel;
    const q = questionFor(card, p.visibleNeedsYou());
    if (!q) return;
    const key = `b-${card.task}`;
    this.form = null;
    closeMenu(this);
    p.replyTo = p.replyTo?.key === key ? null : { key, short: q.short, id: q.id };
    p.replyInput().set_value("");
    if (p.replyTo) cx.timer.after(60, () => { try { p.replyInput().focus(); } catch { /* not drawn */ } });
    cx.notify();
  }

  // The cards the keys move over, column by column (kanban) or group by group (side panel), as drawn.
  navColumns() {
    loadPrefs(this);
    const filter = this.filterInput?.value() ?? "";
    const shown = applyFilters(this.cards, this.filters);
    if (this.panel.kanban && this.tableMode) return [{ key: "table", cards: tableCards(this) }];
    if (this.panel.kanban) return kanbanColumns(shown, { filter, limits: this.limits, sort: this.sort }).map((c) => ({ key: c.key, cards: c.cards }));
    // a folded group draws no cards (the TO DO group already comes back empty when folded), unless the text filter is on
    const filtering = filter.trim() !== "";
    return groupCards(shown, { filter, todoOpen: this.todoOpen, sort: this.sort })
      .map((g) => ({ key: g.key, cards: g.key !== "todo" && !filtering && this.panel.folded(`board:${g.key}`) ? [] : g.cards }));
  }

  filterState() {
    if (!this.filterInput) {
      this.filterInput = InputState.new({ value: "", placeholder: "Filter by # or title" });
      this.filterInput.on("change", (_e, cx) => cx.notify());
    }
    return this.filterInput;
  }

  // One board read. True when it succeeded. Results of an abandoned generation are dropped.
  async refresh(cx, gen) {
    const p = this.panel;
    if (!p.me) return false; // the panel loads who I am first (it polls the board once it has)
    const login = p.login;
    const r = await p.cli(["board", "--json", "--fast", ...p.asArgs()]);
    if (!this.poller.current(gen)) return false; // abandoned (↻, a wake from sleep): a newer poll owns the board
    if (p.login !== login) return false; // switched person meanwhile: the queued poll fetches the new one's board
    if (!r.ok) { this.boardError = `board: ${r.err}`; return false; } // keep the last good data
    let data;
    try { data = JSON.parse(r.out); } catch { this.boardError = "board: unreadable output"; return false; }
    this.boardError = null;
    this.cards = data.cards ?? [];
    this.machines = data.machines ?? [];
    this.catalog = Array.isArray(data.catalog) ? data.catalog : null;
    this.drawer.prune(this.cards);
    this.sync = data.sync ?? null;
    this.pruneForm();
    this.toast();
    this.autoOpen(cx);
    return true;
  }

  // Open the tab of each freshly started agent in the space chosen at Start, once, without moving the screen.
  // One after another: each run moves the screen and puts it back.
  autoOpen(cx) {
    if (this.panel.quiet) return; // one copy opens tabs (the side panel), never both
    const now = Date.now();
    const jobs = [];
    for (const card of this.cards) {
      if (!card.terminal) continue;
      const saved = this.savedSpace(card.task, card);
      const okey = `opened:${card.task}:${card.terminal}`;
      if (!shouldAutoOpen(card, saved, this.opened.has(okey) ? "1" : store(okey), now)) continue;
      const target = agentTarget(card.machine, card.terminal, this.panel.me);
      if (!target || !herdrKnows(target, machines())) continue;
      // a remote machine whose layout is still loading: try again on a later poll
      if (target.herdrMachine !== null && machines().find((m) => m.name === target.herdrMachine)?.layout !== "ready") continue;
      this.opened.add(okey); // in memory too, in case localStorage refuses
      store(okey, "1"); // before the attempt: never a second try
      jobs.push({ card, target, saved });
    }
    if (!jobs.length) return;
    cx.spawn(async (cx) => {
      for (const { card, target, saved } of jobs) {
        const err = await showAgent(target, tabName(card), cx, { space: saved, background: true });
        if (err) this.actionError = `auto-open failed: ${err}`;
      }
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
    });
  }

  // The space saved at Start for this card, only when chosen on the card's current machine.
  savedSpace(task, card) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(`space:${task}`)); } catch { /* ignore */ }
    return card ? spaceForCard(saved, card) : saved;
  }

  // Close the open form when its card is gone or no longer offers that action, and a card's reply box when
  // its question was answered elsewhere.
  pruneForm() {
    const p = this.panel;
    const rt = p.replyTo;
    if (rt?.key?.startsWith("b-")) {
      const card = this.cards.find((c) => `b-${c.task}` === rt.key);
      if (!card || questionFor(card, p.visibleNeedsYou())?.short !== rt.short) p.replyTo = null;
    }
    const f = this.form;
    if (!f) return;
    const card = this.cards.find((c) => c.task === f.card.task);
    if (!card || !cardActions(card, questionFor(card, this.panel.visibleNeedsYou())).includes(f.type)) this.form = null;
    else f.card = card;
  }

  // A needs-you card with an open question toasts from the Messages poll, so it is left out here.
  toast() {
    if (this.panel.quiet) return; // the kanban copy: the side panel copy toasts
    const needsYou = this.panel.data.needsYou;
    const cards = this.cards.filter((c) => questionFor(c, needsYou) === null);
    const key = `${SEEN_BOARD_KEY}:${this.panel.login ?? ""}`;
    const r = nextBoardSeen(this.quietOnce ? null : loadSeen(key), boardToastItems(cards), MAX_TOASTS);
    this.quietOnce = false;
    try { localStorage.setItem(key, JSON.stringify(r.seen)); } catch { /* per-viewer nicety only */ }
    r.toasts.forEach((i) => notify({ title: i.title, body: oneLine(i.body, 160), level: i.level }));
    if (r.extra) notify({ title: `${r.extra} more cards`, level: "info" });
  }

  // The board timer. Never throws. (A wake from sleep is noticed by the Messages timer, which restarts both polls.)
  tick(cx) {
    try {
      this.poll(cx);
    } catch (e) {
      this.boardError = `board poll failed: ${oneLine(e?.message ?? e, 200)}`;
    }
  }

  poll(cx) {
    const run = this.poller.begin(Date.now());
    if (!run) { this.poller.requestAgain(); return; } // one runs: one more after it
    const gen = run.gen;
    try {
      cx.spawn(async (cx) => {
        let ok = false;
        try { ok = await this.refresh(cx, gen); } catch (e) { if (this.poller.current(gen)) this.boardError = `board: ${oneLine(e?.message ?? e, 200)}`; }
        if (!this.poller.finish(gen, ok, Date.now())) return; // abandoned meanwhile
        if (this.poller.takeAgain()) this.poll(cx);
        try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
      });
    } catch (e) {
      this.poller.finish(gen, false, Date.now());
      this.boardError = `board poll failed: ${oneLine(e?.message ?? e, 200)}`;
    }
  }

  // "synced 2 min ago" / "sync failed 1 min ago: <error>"; null when sync is not configured on the server.
  syncText() {
    const line = syncLine(this.sync);
    if (!line) return null;
    const t = theme();
    return div().min_w(0).truncate().text_size(11).text_color(line.failed ? t.ansi3 : t.dim).child(line.text);
  }

  // The status line: parts from statusParts() joined by "|". The counts never shrink; the sync text and the login
  // truncate (the login first, at 120 px), so a narrow window cuts the line from its end.
  statusLine(parts, t) {
    let row = h_flex().flex_1().min_w(0).gap(8).items_center().overflow_hidden().text_size(11);
    parts.forEach((part, i) => {
      if (i > 0) row = row.child(div().flex_shrink_0().text_color(t.border).child("|"));
      const blocked = part.tone === "blocked";
      let el = div().id(`status-${part.key}`).text_size(11).text_color(blocked ? t.blocked : t.dim);
      if (part.key === "needs") el = el.flex_shrink_0().px(8).py(1).rounded(10).bg(t.blocked).text_color(t.background);
      else if (part.key === "sync") el = el.flex_shrink(1).min_w(0).truncate();
      else if (part.key === "login") el = el.flex_shrink(1).min_w(0).max_w(120).truncate();
      else el = el.flex_shrink_0();
      if (part.tip) el = el.tooltip(part.tip);
      row = row.child(el.child(part.text));
    });
    return row;
  }

  // ↻ Fetch now: asks the server to poll GitHub at once, then looks at the board again after a few seconds.
  fetchButton() {
    if (!syncLine(this.sync)) return null;
    return this.panel.button("fetch-now", this.fetching ? "Fetching…" : "↻ Fetch now", (cx) => this.fetchNow(cx), { tip: "Ask the server to fetch from GitHub now" });
  }

  fetchNow(cx) {
    if (this.fetching) return;
    this.fetching = true;
    this.actionError = null;
    cx.notify(); // the button shows "Fetching…"
    cx.spawn(async (cx) => {
      try {
        const r = await this.panel.cli(["sync", ...this.panel.asArgs()]);
        if (!r.ok) { this.actionError = `fetch failed: ${r.err}`; return; }
        await cx.sleep(FETCH_RECHECK_MS);
      } finally {
        this.fetching = false;
        try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
      }
      this.poll(cx);
      this.panel.poll(cx);
    });
  }

  // The side panel's row under the view switch: sync text and Fetch now; null when sync is not configured.
  syncRow(text = this.syncText()) {
    if (!text) return null;
    return h_flex().h(26).px(10).gap(8).items_center().flex_shrink_0()
      .child(div().flex_1().min_w(0).child(text))
      .child(this.fetchButton());
  }

  // Runs a CLI action for a card (one at a time per card); then polls both views at once (nothing is
  // updated optimistically). onOk runs after a successful action.
  act(what, args, task, cx, onOk) {
    const p = this.panel;
    if (this.inflight.has(task)) return;
    this.inflight.add(task);
    this.actionError = null;
    cx.spawn(async (cx) => {
      try {
        const r = await p.cli(args);
        if (r.ok) onOk?.(); else this.actionError = `${what} failed: ${r.err}`;
      } finally { this.inflight.delete(task); }
      cx.notify();
      this.poll(cx);
      p.poll(cx);
    });
  }

  show(card, target, cx) {
    if (this.inflight.has(card.task)) return;
    this.inflight.add(card.task);
    this.actionError = null;
    cx.spawn(async (cx) => {
      try {
        const err = await showAgent(target, tabName(card), cx, { space: this.savedSpace(card.task, card) });
        if (err) this.actionError = `show failed: ${err}`;
      } finally { this.inflight.delete(card.task); }
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
    });
  }

  closeForms() { this.form = null; }

  // the board's root element takes the keyboard (keys-view.js)
  keyRoot(root) { return keyRoot(this, root); }

  lastMachine(repo) {
    try { return localStorage.getItem(`lastMachine:${repo}`) || null; } catch { return null; }
  }

  approveInputs() {
    if (!this.model) { this.model = InputState.new({ value: "", placeholder: "model" }); this.effort = InputState.new({ value: "", placeholder: "effort" }); }
    return { model: this.model, effort: this.effort };
  }

  openStart(card, cx) {
    if (this.inflight.has(card.task)) return;
    const key = `start-${card.task}`;
    if (this.form?.key === key) this.form = null;
    else {
      this.panel.replyTo = null;
      this.form = { type: "start", key, card, sel: machineChoices(card, this.machines, this.lastMachine(card.repo)).preselect, spaceOf: null, space: null };
    }
    cx.notify();
  }

  openApprove(card, cx) {
    if (this.inflight.has(card.task)) return;
    const key = `approve-${card.task}`;
    if (this.form?.key === key) this.form = null;
    else {
      this.panel.replyTo = null;
      const i = this.approveInputs();
      i.model.set_value(card.model ?? "");
      i.effort.set_value(card.effort ?? "");
      this.form = { type: "approve", key, card, target: card.doneTarget ?? "none", harness: card.harness ?? "claude-code",
        harness0: card.harness ?? "claude-code", model0: card.model ?? "", effort0: card.effort ?? "",
        // catalog drop-downs: the chosen values (null = Default) and the one open list ("harness"|"model"|"effort")
        sel: { harness: card.harness ?? "claude-code", model: card.model || null, effort: card.effort || null }, open: null };
    }
    cx.notify();
  }

  doStart(cx) {
    const f = this.form;
    if (!f?.sel) return;
    const { card, sel } = f;
    // never start on a machine that is offline or lacks the repo
    const c = machineChoices(card, this.machines, null).choices.find((x) => x.id === sel);
    if (!c?.ok) return;
    const space = f.space && f.spaceOf === sel ? f.space : { id: null, name: "intercom" };
    this.form = null;
    store(`space:${card.task}`, JSON.stringify({ machineId: sel, id: space.id, name: space.name, at: Date.now() }));
    this.act("start", ["start", ...this.panel.asArgs(), "--machine", sel, "--", card.task], card.task, cx, () => {
      store(`lastMachine:${card.repo}`, sel);
      store(`lastSpace:${card.repo}:${sel}`, JSON.stringify({ id: space.id, name: space.name }));
    });
    cx.notify();
  }

  doApprove(cx) {
    const f = this.form;
    if (!f) return;
    const i = this.approveInputs();
    const useCatalog = Boolean(this.catalog);
    const model = useCatalog ? f.sel.model ?? "" : i.model.value().trim();
    const effort = useCatalog ? f.sel.effort ?? "" : i.effort.value().trim();
    const harness = useCatalog ? f.sel.harness : f.harness;
    this.form = null;
    // a changed value is sent even when empty: that clears it on the card
    // only changed values are sent: the server checks them against the catalog, and a card holding a value the
    // catalog no longer has can still be re-approved for its target
    this.act("approve", ["approve", ...this.panel.asArgs(), "--target", f.target, ...(harness !== f.harness0 ? ["--harness", harness] : []),
      ...(model !== f.model0 ? ["--model", model] : []), ...(effort !== f.effort0 ? ["--effort", effort] : []),
      "--", f.card.task], f.card.task, cx);
    cx.notify();
  }

  startForm(card) {
    const t = theme();
    const f = this.form;
    const { choices, preselect } = machineChoices(card, this.machines, this.lastMachine(card.repo));
    if (!choices.some((c) => c.ok && c.id === f.sel)) f.sel = preselect;
    const anyOk = choices.some((c) => c.ok);
    const spaceList = anyOk && f.sel ? this.spaceList(card, f) : null;
    const cancel = this.panel.button(`start-cancel-${card.task}`, "Cancel", (cx) => { this.form = null; cx.notify(); });
    if (!anyOk) {
      const msg = this.machines.length === 0
        ? "No machines registered. Run integrations/install.sh on a machine that has the repo."
        : `No machine can run this card. On a machine with the repo: intercom repo add ${card.repo} <path>`;
      return v_flex().gap(4).pt(4)
        .child(div().text_size(11.5).text_color(t.dim).child(msg))
        .child(h_flex().child(cancel));
    }
    return v_flex().gap(2).pt(4)
      .children(choices.map((c) => h_flex().id(`mach-${card.task}-${c.id}`).gap(6).px(4).py(2).rounded(4)
        .when(c.ok, (el) => el.cursor_pointer().on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); f.sel = c.id; cx.notify(); }))
        .child(div().text_size(12).text_color(!c.online ? t.dim : f.sel === c.id ? t.accent : t.foreground).child(`${c.online ? "●" : "○"} ${c.name}`))
        .when(Boolean(c.reason), (el) => el.child(div().text_size(11).text_color(t.dim).child(c.reason)))))
      .when(Boolean(spaceList), (el) => el.child(spaceList))
      .child(h_flex().gap(6).pt(2)
        .when(Boolean(f.sel), (el) => el.child(this.panel.button(`start-go-${card.task}`, "Start", (cx) => this.doStart(cx), { primary: true })))
        .child(cancel));
  }

  // The Space list under the machine list. Only live reads (spaces(), machines()): no commands during render.
  spaceList(card, f) {
    const t = theme();
    const machine = this.machines.find((m) => m.id === f.sel);
    const hm = f.sel === this.panel.me?.machine?.id ? null : machine?.name ?? null;
    const ready = hm === null || machines().find((m) => m.name === hm)?.layout === "ready";
    if (!ready) {
      f.space = { id: null, name: "intercom" };
      f.spaceOf = f.sel;
      f.loaded = false;
      return div().px(4).text_size(11.5).text_color(t.dim).child("spaces not loaded: the tab opens in intercom");
    }
    let last = null;
    try { last = JSON.parse(localStorage.getItem(`lastSpace:${card.repo}:${f.sel}`)); } catch { /* ignore */ }
    const { choices, preselect } = spaceChoices(spaces(), hm, last);
    if (f.spaceOf !== f.sel || !f.loaded || !choices.some((c) => c.id === f.space?.id && c.name === f.space?.name)) {
      f.space = preselect;
      f.spaceOf = f.sel;
    }
    f.loaded = true;
    return v_flex().gap(2).pt(2)
      .child(div().px(4).text_size(11).font_semibold().text_color(t.dim).child("Space"))
      .children(choices.map((c) => h_flex().id(`space-${card.task}-${c.id ?? "new"}`).gap(6).px(4).py(2).rounded(4)
        .cursor_pointer().on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); f.space = c; cx.notify(); })
        .child(div().text_size(12).text_color(f.space?.id === c.id && f.space?.name === c.name ? t.accent : t.foreground).child(c.name))
        .when(c.isNew, (el) => el.child(div().text_size(11).text_color(t.dim).child("new")))));
  }

  // A drop-down: a trigger row "Label: value ▾" that toggles an inline list under it (in the form's flow, not a
  // popup). One list is open at a time (f.open); picking an option closes it.
  dropdown(card, f, key, label, value, options, onPick) {
    const t = theme();
    const open = f.open === key;
    const trigger = h_flex().id(`dd-${key}-${card.task}`).gap(6).px(8).h(28).items_center().rounded(6).border_1().border_color(t.input).bg(t.background)
      .cursor_pointer().on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); f.open = open ? null : key; cx.notify(); })
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(value))
      .child(div().text_size(11).text_color(t.dim).child(open ? "▴" : "▾"));
    return v_flex().gap(2)
      .child(trigger)
      .when(open, (el) => el.child(v_flex().gap(2).pl(8)
        .children(options.map((o) => h_flex().id(`dd-${key}-${card.task}-${o.id ?? "default"}`).gap(6).px(4).py(2).rounded(4)
          .cursor_pointer().on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); f.open = null; onPick(o.id); cx.notify(); })
          .child(div().text_size(12).text_color(o.selected ? t.accent : t.foreground).child(o.label))))));
  }

  approveForm(card) {
    const t = theme();
    const f = this.form;
    const b = (id, text, action, opts) => this.panel.button(`${id}-${card.task}`, text, action, opts);
    const field = (state) => Input.new(state).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground);
    const label = (text) => div().text_size(11).font_semibold().text_color(t.muted).child(text);
    const i = this.approveInputs();
    const cat = this.catalog;
    const targets = v_flex().gap(4)
      .child(label("Done when"))
      .child(h_flex().gap(6).flex_wrap().children(TARGETS.map((x) => b(`tg-${x}`, x, (cx) => { f.target = x; cx.notify(); }, { primary: f.target === x }))));
    const buttons = h_flex().gap(6)
      .child(b("approve-go", "Approve", (cx) => this.doApprove(cx), { primary: true }))
      .child(b("approve-cancel", "Cancel", (cx) => { this.form = null; cx.notify(); }));
    if (!cat) {
      return v_flex().gap(6).pt(4)
        .child(targets)
        .child(h_flex().gap(6).flex_wrap().children(HARNESSES.map((x) => b(`hn-${x}`, x, (cx) => { f.harness = x; cx.notify(); }, { primary: f.harness === x }))))
        .child(h_flex().gap(6).child(div().flex_1().child(field(i.model))).child(div().flex_1().child(field(i.effort))))
        .child(buttons);
    }
    const sel = f.sel;
    const apply = (changed, patch) => { f.sel = fixChoice(cat, { ...f.sel, ...patch }, changed); };
    const provider = providerOf(cat, sel.harness);
    // the card's own model is offered as "(not in list)" only under its own provider
    const models = modelChoices(cat, sel.harness, sel.harness === f.card.harness ? f.card.model || null : null);
    const efforts = effortChoices(cat, sel.harness, sel.model);
    const modelLabel = models.find((m) => m.id === sel.model)?.label ?? sel.model ?? "Default";
    return v_flex().gap(6).pt(4)
      .child(targets)
      .child(v_flex().gap(4).child(label("Provider"))
        .child(this.dropdown(card, f, "harness", "Provider", provider?.label ?? sel.harness,
          cat.map((p) => ({ id: p.harness, label: p.label, selected: p.harness === sel.harness })), (id) => apply("harness", { harness: id }))))
      .child(v_flex().gap(4).child(label("Model"))
        .child(this.dropdown(card, f, "model", "Model", modelLabel,
          models.map((m) => ({ id: m.id, label: m.label, selected: m.id === sel.model })), (id) => apply("model", { model: id }))))
      .when(efforts.length > 0, (el) => el.child(v_flex().gap(4).child(label("Effort"))
        .child(this.dropdown(card, f, "effort", "Effort", sel.effort ?? "Default",
          [{ id: null, label: "Default", selected: sel.effort === null }, ...efforts.map((e) => ({ id: e, label: e, selected: sel.effort === e }))],
          (id) => apply(undefined, { effort: id })))))
      .child(buttons);
  }

  // The folded "Archive (N)" well at the bottom of the Done column: a click opens it, "Earlier" adds 30 more.
  // The fold state is kept in localStorage ("archiveOpen").
  archiveWell(a) {
    const t = theme();
    const p = this.panel;
    const open = store("archiveOpen") === "1";
    const head = h_flex().id("archive-done").h(28).px(8).gap(6).items_center().cursor_pointer()
      .hover((s) => s.bg(t.surface))
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); store("archiveOpen", open ? "0" : "1"); cx.notify(); })
      .child(div().w(10).flex_shrink_0().text_size(10).text_color(t.dim).child(open ? "▾" : "▸"))
      .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child(`Archive (${a.count})`));
    return v_flex().id("archive-well").mt(4).rounded(8).border_1().border_color(t.border).bg(t.background).overflow_hidden()
      .child(head)
      .when(open, (el) => el.child(v_flex().gap(8).p(6)
        .children(a.cards.map((card) => this.card(card)))
        .when(a.more > 0, (e) => e.child(h_flex().child(p.button("archive-earlier", `Earlier (${a.more})`, (cx) => { this.limits.archive = a.cards.length + 30; cx.notify(); }))))));
  }

  setTodoOpen(open, cx) {
    this.todoOpen = open;
    try { localStorage.setItem("todoOpen", open ? "1" : "0"); } catch { /* ignore */ }
    cx.notify();
  }

  card(card) { return selectable(this, card, renderCard(this, card)); }

  section(g, filtering) {
    const t = theme();
    const p = this.panel;
    // TO DO keeps its own remembered state (folded by default); a filter opens every group
    const folded = g.key === "todo" ? g.folded : !filtering && p.folded(`board:${g.key}`);
    // while filtering every group is open, so a click there changes nothing
    const toggle = filtering ? () => {} : g.key === "todo" ? (cx) => this.setTodoOpen(!this.todoOpen, cx) : (cx) => p.toggleFold(`board:${g.key}`, cx);
    const rows = folded ? [] : g.cards.map((c) => this.card(c));
    if (!folded && g.more > 0) rows.push(div().px(4).text_size(11.5).text_color(t.dim).child(`and ${g.more} more`));
    return renderGroup({ id: `board-${g.key}`, title: g.title, count: g.count, color: themed(t, SECTION_COLORS[g.key]), folded, onToggle: toggle, rows });
  }

  // Filter box: above the scroll area. Not made while `herdr-app check` runs (no fonts there).
  filterRow() {
    const t = theme();
    loadPrefs(this);
    const box = checking()
      ? div().text_size(11.5).text_color(t.dim).child("Filter by # or title")
      : Input.new(this.filterState()).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground);
    return v_flex().gap(6).px(10).py(6).flex_shrink_0()
      .child(div().w_full().child(box))
      .child(filterButtons(this, this.cards))
      .when(Boolean(this.menu), (el) => el.child(menuPanel(this, this.cards)))
      .when(this.help, (el) => el.child(helpPanel(this)));
  }

  // The kanban tab: header, then six fixed-width bordered columns side by side (the row scrolls sideways when
  // the tab is narrower, each column scrolls on its own).
  renderKanban() {
    const t = theme();
    const p = this.panel;
    loadPrefs(this);
    const counts = headerCounts(this.cards);
    const needs = needsYouCount(this.cards, p.visibleNeedsYou());
    const filter = this.filterInput?.value() ?? "";
    const shown = applyFilters(this.cards, this.filters);
    const cols = kanbanColumns(shown, { filter, limits: this.limits, sort: this.sort });
    const backlog = backlogCount(shown, filter);
    const onBoard = this.cards.filter((c) => kanbanKey(c) !== null); // option counts: the cards the columns can show
    const fetchButton = this.fetchButton();
    const filterBox = checking()
      ? div().w(260).min_w(120).flex_shrink(1).text_size(11.5).text_color(t.dim).child("Filter by # or title")
      : div().w(260).min_w(120).flex_shrink(1).child(Input.new(this.filterState()).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground));
    // Title row: the title and one status line; second row: the controls only.
    const header = v_flex().flex_shrink_0().border_b_1().border_color(t.border)
      .child(h_flex().px(12).pt(8).pb(2).gap(10).items_center()
        .child(div().flex_shrink_0().font_semibold().text_size(13).child("Intercom board"))
        .child(this.statusLine(statusParts({ running: counts.running, needs, backlog, sync: this.sync, login: p.login }), t)))
      .child(h_flex().px(12).pt(2).pb(8).gap(10).items_center()
        .child(viewSwitch(this))
        .child(filterBox)
        .child(h_flex().gap(6).items_center().flex_shrink_0().child(filterButtons(this, onBoard)))
        .child(div().flex_1())
        .child(p.button("kanban-help", "?", (cx) => { this.help = !this.help; cx.notify(); }, { tip: "Keys" }))
        .child(p.button("kanban-refresh", "↻", (cx) => p.forcePoll(cx), { tip: "Refresh" }))
        .when(Boolean(fetchButton), (el) => el.child(fetchButton)));
    const column = (c) => {
      const color = themed(t, c.color);
      const more = c.more > 0
        ? p.button(`more-${c.key}`, `+${c.more} more`, (cx) => { this.limits[c.key] = c.cards.length + 30; cx.notify(); })
        : null;
      const head = v_flex().px(10).pt(8).pb(7).gap(2).flex_shrink_0().border_b_1().border_color(t.border)
        .child(h_flex().gap(7).items_center()
          .child(div().w(10).h(10).flex_shrink_0().rounded(5).bg(color))
          .child(div().text_size(12.5).font_semibold().child(c.title))
          .child(div().px(7).rounded(8).bg(t.surface).border_1().border_color(t.border).text_size(11).text_color(t.dim).child(String(c.count))))
        .child(div().text_size(11).text_color(t.dim).child(c.hint));
      return v_flex().id(`col-${c.key}`).w(COLUMN_WIDTH).flex_shrink_0().min_h(0).rounded(10).border_1().border_color(t.border).bg(t.raised).overflow_hidden()
        .child(div().h(3).flex_shrink_0().bg(color))
        .child(head)
        .child(v_flex().id(`colscroll-${c.key}`).flex_1().min_h(0).gap(8).p(8).overflow_y_scrollbar()
          .when(Boolean(this.scrolls[c.key]), (el) => el.track_scroll(this.scrolls[c.key]))
          .children(c.cards.map((card) => this.card(card)))
          .when(c.cards.length === 0 && !(c.archived?.count > 0), (el) => el.child(div().px(2).py(4).text_size(11.5).text_color(t.dim).child("nothing")))
          .when(Boolean(more), (el) => el.child(h_flex().child(more)))
          .when(c.archived?.count > 0, (el) => el.child(this.archiveWell(c.archived))));
    };
    return v_flex().flex_1().min_h(0).w_full().bg(t.background)
      .child(header)
      .when(Boolean(this.menu) || this.help, (el) => el.child(v_flex().gap(6).px(12).py(8).flex_shrink_0().border_b_1().border_color(t.border)
        .when(Boolean(this.menu), (m) => m.child(menuPanel(this, onBoard)))
        .when(this.help, (m) => m.child(helpPanel(this)))))
      // items_stretch: an h_flex centers its children vertically, which would size the drawer and the table by their
      // content (a tall issue overflowing off screen, no scrollbar) instead of by this row
      .child(h_flex().flex_1().min_h(0).w_full().items_stretch()
        .child(this.tableMode ? renderTable(this)
          : h_flex().id("kanban-columns").flex_1().min_w(0).min_h(0).items_stretch().gap(12).p(12).overflow_x_scrollbar().children(cols.map(column)))
        .when(Boolean(this.drawer.task), (el) => el.child(this.drawer.render("kanban"))));
  }

  render(_cx) {
    const filter = this.filterInput?.value() ?? "";
    loadPrefs(this);
    const groups = groupCards(applyFilters(this.cards, this.filters), { filter, todoOpen: this.todoOpen, sort: this.sort });
    const filtering = filter.trim() !== "";
    return v_flex().gap(0).children(groups.map((g) => this.section(g, filtering)));
  }
}
