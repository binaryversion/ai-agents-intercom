// Intercom panel: what needs you, what was sent to you, what has waited too long, what happened lately.
// Data comes only from the intercom CLI (`ls --json` and `inbox --json` every 5 s); replies, new messages and
// marking read go through it too. A poll that never ends is abandoned after 90 s (poller.js), and the panel says
// when it has not been updated for a while.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { decideToasts, forYouItems, loadSeen, saveSeen, oneLine } from "./seen.js";
import { BoardView } from "./board-view.js";
import { SettingsView } from "./settings-view.js";
import { RespondDrawer } from "./respond-view.js";
import { canRespond, canAnswer, dismissArgs, visibleNeedsYou, replyArgs, clientIdFor, pruneAnswered, toAgentNote } from "./respond.js";
import { agentTarget, herdrKnows, tabName, headerCounts, needsYouCount } from "./board.js";
import { showAgent } from "./show.js";
import { renderGroup } from "./card-view.js";
import { setMonoFont } from "./markdown-view.js";
import { createPoller, staleText } from "./poller.js";
import { exec, theme, notify, checking, machines, props, spaces, focused, run } from "herdr";

const POLL_MS = 5000;
const BOARD_POLL_MS = 10000;
const ISSUE_POLL_MS = 45000; // shorter than the server's 60 s issue cache
const SEEN_KEY = "seen";            // ids toasted from needsYou / waiting
const SEEN_INBOX_KEY = "seenInbox"; // inbox delivery ids toasted (own key: the first run seeds it quietly)
const MAX_TOASTS = 3;      // per poll; the rest are folded into one toast
const BOARD_TAB = "Intercom board";
const KIND_MARK = { question: "?", request: "⚑", reply: "↩", status: "·", note: "·" };

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
const firstLine = (t) => String(t ?? "").split("\n").find((l) => l.trim()) ?? "";
const mark = (m) => (m.subkind === "done" ? "✓" : KIND_MARK[m.kind] ?? "·");
const who = (m) => `${m.from?.label ?? "?"}${m.from?.machine ? ` (${m.from.machine})` : ""}`;

const PRESSED = {};
function button(id, text, action, { primary = false, tip = null, disabled = false } = {}) {
  const t = theme();
  const el = h_flex().id(id).h(22).px(8).items_center().rounded(6).flex_shrink_0()
    .border_1().border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised)
    .text_size(11).font_medium().text_color(primary ? t.solid_foreground : t.foreground)
    .when(Boolean(tip), (el) => el.tooltip(tip));
  // disabled: dimmed and inert (no handlers at all, so neither a press nor the keyboard can act)
  if (disabled) return el.opacity(0.45).cursor_not_allowed().child(text);
  return el.cursor_pointer()
    .hover((s) => s.opacity(0.85))
    // act on the press (a redraw between press and release would lose the click); on_click covers the keyboard
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); PRESSED[id] = Date.now(); action(cx); })
    .on_click((_e, cx) => { cx.stop_propagation(); if (Date.now() - (PRESSED[id] ?? 0) > 3000) action(cx); })
    .child(text);
}

// A small borderless button in a row's header: copies the message.
function copyGlyph(id, action) {
  const t = theme();
  return div().id(id).flex_shrink_0().px(3).rounded(4).text_size(11).text_color(t.dim).cursor_pointer()
    .hover((s) => s.text_color(t.foreground).bg(t.raised))
    .tooltip("Copy the whole message")
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); PRESSED[id] = Date.now(); action(cx); })
    .on_click((_e, cx) => { cx.stop_propagation(); if (Date.now() - (PRESSED[id] ?? 0) > 3000) action(cx); })
    .child("⧉");
}

export default class Intercom extends View {
  init(initProps, cx) {
    // props() may be unavailable while `herdr-app check` loads the mod
    let view = initProps?.view;
    if (!checking()) { try { view = props()?.view ?? view; } catch { /* keep the init props */ } }
    this.kanban = view === "kanban"; // the board tab: only the kanban, no Messages
    this.quiet = this.kanban;        // only the side panel copy toasts or opens tabs
    this.data = { needsYou: [], waitingOnOthers: [], waiting: [], recent: [] };
    this.forYou = [];          // inbox items ({deliveryId, msg}) not already under Needs you
    this.dismissed = new Set(); // delivery ids marked read here (hidden at once)
    this.dismissedMsgs = new Set(); // message ids marked handled here (Mark replied, ✕): hidden at once
    this.answered = new Map();      // message id -> when a reply to it was sent here: hidden from NEEDS YOU at once
    this.clientIds = new Map();     // "r:<message id>" | "new" -> { text, id }: one client id per composed message
    this.sendError = null;          // { text, retry } of a failed send: stays until Retry, ✕ or a send that works
    this.replySending = false;      // a board card's reply is going out
    this.newSending = false;        // a New message is going out
    this.error = null;
    this.bin = null;
    this.me = null;
    this.login = null;
    this.poller = createPoller({ now: Date.now() }); // the Messages poll (poller.js)
    this.replyTo = null;      // { key: "b-<task>", short: question short id } of the board card's reply box that is open
    this.composing = false;
    this.view = "messages";   // "messages" | "board" | "settings"
    if (this.kanban) this.view = "board";
    else if (!checking()) { try { const v = localStorage.getItem("view"); if (v === "board" || v === "settings") this.view = v; } catch { /* ignore */ } }
    this.folds = new Set(); // folded side-panel groups ("msg:n", "board:running", …), kept in localStorage
    if (!checking()) { try { for (const k of JSON.parse(localStorage.getItem("folds") ?? "[]")) this.folds.add(k); } catch { /* ignore */ } }
    this.board = new BoardView(this);
    this.settings = new SettingsView(this); // the Settings view (settings-view.js)
    this.respond = new RespondDrawer(this);  // the Respond drawer of a needs-you item (respond-view.js)
    this.kind = "status";
    // text inputs: Herdr refuses InputState.new during render, and a font-less `herdr-app check` host cannot make
    // them at all, so they are made here, once, only outside the check
    this.reply = null;
    this.to = null;
    this.text = null;
    if (checking()) return;
    this.replyInput();
    if (!this.kanban) this.newInputs();
    this.board.makeInputs(cx);
    if (!this.kanban) this.settings.makeInputs();
    if (!this.kanban) this.respond.makeInputs(cx);
    // each handler is guarded: a throw must not stop its timer
    cx.timer.every(POLL_MS, (cx) => this.tick(cx));
    cx.timer.every(BOARD_POLL_MS, (cx) => this.board.tick(cx));
    cx.timer.every(ISSUE_POLL_MS, (cx) => { try { this.board.drawer.tick(cx); } catch { /* next tick */ } }); // the open issue drawer re-reads GitHub
    this.poll(cx);
    this.board.poll(cx);
    if (this.view === "settings") this.settings.load(cx);
  }

  // for BoardView, which cannot import this file
  button(id, text, action, opts) { return button(id, text, action, opts); }

  folded(key) { return this.folds.has(key); }

  toggleFold(key, cx) {
    if (this.folds.has(key)) this.folds.delete(key); else this.folds.add(key);
    try { localStorage.setItem("folds", JSON.stringify([...this.folds])); } catch { /* ignore */ }
    cx.notify();
  }

  setView(view, cx) {
    this.view = view;
    if (view === "settings") this.settings.load(cx); // read again each time the view opens
    this.board.drawer.close(cx);
    if (this.respond.msg) this.respond.close(cx);
    this.replyTo = null;
    this.board.closeForms();
    this.board.actionError = null;
    try { localStorage.setItem("view", view); } catch { /* ignore */ }
    cx.notify();
  }

  // Select the "Intercom board" tab in the shown space, or make it there.
  openBoard(cx) {
    this.board.actionError = null;
    cx.spawn(async (cx) => {
      try {
        const space = focused()?.space ?? spaces().find((s) => s.active)?.id;
        if (!space) throw new Error("no space is shown");
        const tab = spaces().find((s) => s.id === space)?.tabs.find((x) => x.name === BOARD_TAB);
        if (tab) run("tab.select", { id: tab.id });
        else run("tab.new", { name: BOARD_TAB, space, mod: "intercom", props: { view: "kanban" }, focus: true });
      } catch (e) {
        this.board.actionError = `open board failed: ${oneLine(e?.message ?? e)}`;
      }
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
    });
  }

  // Runs the intercom CLI. Resolves {ok, out, err}; never rejects.
  async cli(args) {
    try {
      if (!this.bin) {
        const r = await exec("sh", ["-c", 'command -v intercom || echo "$HOME/.local/bin/intercom"']);
        this.bin = r.stdout.trim().split("\n")[0] || null;
      }
      const r = await exec(this.bin, args, { timeout: 20000 });
      return { ok: r.code === 0, out: r.stdout, err: oneLine(r.stderr || r.stdout, 300) || `intercom exited ${r.code}` };
    } catch (e) {
      return { ok: false, out: "", err: oneLine(e?.message ?? e, 300) };
    }
  }

  // The Messages timer: a poll, or after a sleep (ticks far apart) a fresh start of both polls.
  tick(cx) {
    try {
      if (this.poller.resumed(Date.now(), POLL_MS)) { this.forcePoll(cx); return; }
      this.poll(cx);
      if (this.staleText()) cx.notify(); // the "not updated for …" line counts up even while a poll hangs
    } catch (e) {
      this.error = `poll failed: ${oneLine(e?.message ?? e, 200)}`;
    }
  }

  // ↻: drop the polls in flight, if any, and read again now.
  forcePoll(cx) {
    this.poller.abandon();
    this.board.poller.abandon();
    this.poll(cx);
    this.board.poll(cx);
    cx.notify();
  }

  // "not updated for 40s, retrying…" when Messages (side panel only) or the board has had no good poll for a while
  staleText() {
    const now = Date.now();
    const ms = Math.max(this.kanban ? 0 : this.poller.staleFor(now), this.board.poller.staleFor(now));
    return staleText(ms);
  }

  poll(cx) {
    const run = this.poller.begin(Date.now());
    if (!run) { this.poller.requestAgain(); return; } // one runs: one more after it
    const gen = run.gen;
    try {
      cx.spawn(async (cx) => {
        const hadMe = Boolean(this.me);
        let ok = false;
        try { ok = await this.refresh(gen); } catch (e) { if (this.poller.current(gen)) this.error = oneLine(e?.message ?? e, 300); }
        if (!this.poller.finish(gen, ok, Date.now())) return; // abandoned meanwhile: a newer poll owns the panel
        if ((!hadMe && this.me) || this.loginChanged) { this.loginChanged = false; this.board.quietOnce = true; this.board.poll(cx); } // the board needs to know who I am
        if (this.poller.takeAgain()) this.poll(cx);
        try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
      });
    } catch (e) {
      this.poller.finish(gen, false, Date.now());
      this.error = `poll failed: ${oneLine(e?.message ?? e, 200)}`;
    }
  }

  // One Messages read. True when it succeeded. Results of an abandoned generation are dropped after every await.
  async refresh(gen) {
    const live = () => this.poller.current(gen);
    if (!this.me) {
      const r = await this.cli(["me", "--json"]);
      if (!live()) return false;
      if (!r.ok) { this.error = r.err; return false; }
      try { this.me = JSON.parse(r.out); } catch { this.error = "intercom me: unreadable output"; return false; }
      let saved = null;
      try { saved = localStorage.getItem("login"); } catch { /* ignore */ }
      this.login = this.me.people.includes(saved) ? saved : this.me.people[0] ?? null;
    } else if (this.kanban) {
      // follow a Switch made in the side panel
      let saved = null;
      try { saved = localStorage.getItem("login"); } catch { /* ignore */ }
      if (saved && saved !== this.login && this.me.people.includes(saved)) {
        this.login = saved;
        this.data = { needsYou: [], waitingOnOthers: [], waiting: [], recent: [] };
        this.board.cards = []; this.board.machines = []; this.board.drawer.prune([]); this.board.closeForms(); this.replyTo = null;
        this.loginChanged = true;
      }
    }
    const login = this.login;
    const r = await this.cli(["ls", "--json", "--fast", ...this.asArgs()]);
    if (!live() || this.login !== login) return false; // abandoned, or switched person meanwhile
    if (!r.ok) { this.error = r.err; return false; }   // keep the last good list
    let data;
    try { data = JSON.parse(r.out); } catch { this.error = "intercom ls: unreadable output"; return false; }
    this.error = null;
    this.data = { needsYou: data.needsYou ?? [], waitingOnOthers: data.waitingOnOthers ?? [], waiting: data.waiting ?? [], recent: data.recent ?? [] };
    pruneAnswered(this.answered, this.data.needsYou, Date.now());
    if (this.kanban) return true; // the inbox only feeds the side panel's For you and toasts
    // replies and other messages addressed to this person live only in their inbox
    const ib = await this.cli(["inbox", "--json", "--fast", ...this.asArgs()]);
    if (!live() || this.login !== login) return false;
    let items = null;
    if (ib.ok) { try { items = JSON.parse(ib.out).items ?? []; } catch { /* below */ } }
    if (items) {
      this.forYou = forYouItems(this.data.needsYou, items);
      // an id the server no longer lists is read for good: forget it so the set does not grow for the whole session
      const listed = new Set(items.map((i) => i.deliveryId));
      for (const id of this.dismissed) if (!listed.has(id)) this.dismissed.delete(id);
    }
    else this.error = `inbox: ${ib.ok ? "unreadable output" : ib.err}`; // keep the last good list
    this.forgetDismissedMsgs();
    this.toastNew();
    return Boolean(items);
  }

  // an id the server no longer lists anywhere is gone for good: forget it
  forgetDismissedMsgs() {
    const d = this.data;
    const listed = new Set([...d.needsYou.map((m) => m.id), ...d.waitingOnOthers.map((m) => m.id), ...d.waiting.map((w) => w.msg.id)]);
    for (const id of this.dismissedMsgs) if (!listed.has(id)) this.dismissedMsgs.delete(id);
  }

  replyInput() {
    if (!this.reply) { this.reply = InputState.new({ value: "" }); this.reply.on("submit", (_e, cx) => this.sendReply(cx)); }
    return this.reply;
  }

  newInputs() {
    if (!this.to) {
      this.to = InputState.new({ value: "", placeholder: "all, @login, #task, @machine/t3 or person:login" });
      this.to.on("change", (_e, cx) => cx.notify()); // Send is enabled only once To has a recipient
      // several lines: Enter adds a line, Send sends
      this.text = TextareaState.new({ value: "", placeholder: "What do you want to say?", rows: 4 });
    }
    return { to: this.to, text: this.text };
  }

  // Needs-you items not marked handled here (what NEEDS YOU lists, the counts, the cards' questions)
  visibleNeedsYou() { return visibleNeedsYou(this.data.needsYou, this.dismissedMsgs, this.answered); }

  // For you items the person has not ticked off (what the FOR YOU section lists)
  visibleForYou() { return this.forYou.filter((i) => !this.dismissed.has(i.deliveryId)); }

  // The whole message text on the clipboard; a short note says it worked.
  copyText(text, cx) {
    try { cx.write_to_clipboard(String(text ?? "")); } catch (e) { this.error = `copy failed: ${e?.message ?? e}`; cx.notify(); return; }
    notify({ title: "Copied", body: oneLine(firstLine(text), 80), level: "info" });
  }

  asArgs() { return this.login ? ["--as", this.login] : []; }

  toastNew() {
    if (this.quiet) return;
    const items = [
      ...this.visibleNeedsYou().map((m) => ({ id: `n:${m.short}`, m, title: `${who(m)} needs you`, level: "warning" })),
      ...this.data.waiting.filter((w) => !this.dismissedMsgs.has(w.msg.id)).map((w) => ({ id: `w:${w.msg.short}`, m: w.msg, title: `Waiting too long: ${w.msg.short}`, level: "error" })),
    ];
    const inbox = this.forYou.map((i) => ({
      id: `f:${i.deliveryId}`, m: i.msg, level: "info",
      title: `${i.msg.kind === "reply" ? "Reply" : "Message"} from ${who(i.msg)}`,
    }));
    let extra = 0;
    for (const [key, list] of [[SEEN_KEY, items], [SEEN_INBOX_KEY, inbox]]) {
      const r = decideToasts(loadSeen(key), list, MAX_TOASTS);
      saveSeen(key, r.seen);
      r.toasts.forEach((i) => notify({ title: i.title, body: oneLine(firstLine(i.m.body), 160), level: i.level }));
      extra += r.extra;
    }
    if (extra) notify({ title: `${extra} more messages`, level: "info" });
  }

  // A send, mark-read or mark-replied that failed: it stays (with Retry and ✕) until it is retried, dismissed or
  // another send works; polls do not clear it. A toast says so too.
  failSend(what, err, retry) {
    this.sendError = { text: `${what} failed: ${err}`, retry };
    try { notify({ title: `intercom: ${what} failed`, body: oneLine(err, 160), level: "error" }); } catch { /* no host */ }
  }

  retrySend(cx) {
    const retry = this.sendError?.retry;
    this.sendError = null;
    if (retry) retry(cx);
    cx.notify();
  }

  // ✓ on a For you row: `intercom read <deliveryId>`.
  dismiss(item, cx) {
    const id = item.deliveryId;
    const args = ["read", ...this.asArgs(), "--", id];
    this.dismissed.add(id);
    cx.spawn(async (cx) => {
      const r = await this.cli(args);
      // on success the id stays in `dismissed`, so a poll that was already running cannot bring the row back
      if (!r.ok) { this.dismissed.delete(id); this.failSend("mark read", r.err, (cx) => this.dismiss(item, cx)); }
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
      this.poll(cx);
    });
    cx.notify();
  }

  // Mark replied (a needs-you row, the Respond drawer, a card) and ✕ on a waiting row: `intercom dismiss <id>`,
  // handled outside intercom. The server closes it, tells a waiting agent and moves its card back to running.
  markHandled(m, cx) {
    const id = m.id;
    this.dismissedMsgs.add(id);
    cx.spawn(async (cx) => {
      const r = await this.cli(dismissArgs(this.asArgs(), m));
      // on success the id stays in `dismissedMsgs`, so a poll that was already running cannot bring the row back
      if (!r.ok) { this.dismissedMsgs.delete(id); this.failSend("mark replied", r.err, (cx) => this.markHandled(m, cx)); }
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
      this.poll(cx);
      this.board.poll(cx);
    });
    cx.notify();
  }

  // Sends `text` as a reply to message `m` ({ id, short }). On success the message is hidden from NEEDS YOU at once
  // (answered), a For you item (deliveryId) is hidden too (the server marked it read), and both lists are read again.
  // opts.onOk runs after a success; opts.onFail(err) after a failure, returning true when the caller shows the error
  // itself (otherwise it becomes the panel's send error, with Retry sending the same answer, same client id).
  postReply(m, text, clientId, cx, opts = {}) {
    const { deliveryId = null, onOk = null, onFail = null } = opts;
    const args = replyArgs(this.asArgs(), m, text, clientId);
    cx.spawn(async (cx) => {
      const r = await this.cli(args);
      if (r.ok) {
        this.answered.set(m.id, Date.now());
        if (deliveryId) this.dismissed.add(deliveryId);
        this.clientIds.delete(`r:${m.id}`);
        this.sendError = null;
        onOk?.();
      } else if (!onFail?.(r.err)) {
        this.failSend("reply", r.err, (cx) => this.postReply(m, text, clientId, cx, opts));
      }
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
      this.poll(cx);
      this.board.poll(cx);
    });
  }

  // Send in a board card's reply box. The box keeps the text until the reply went out.
  sendReply(cx) {
    const text = this.reply?.value().trim();
    const rt = this.replyTo;
    if (!text || !rt?.short || this.replySending) return;
    const m = { id: rt.id ?? rt.short, short: rt.short };
    const clientId = clientIdFor(this.clientIds, `r:${m.id}`, text);
    this.replySending = true;
    this.postReply(m, text, clientId, cx, {
      onOk: () => {
        this.replySending = false;
        if (this.reply?.value().trim() === text) this.reply.set_value("");
        if (this.replyTo?.key === rt.key) this.replyTo = null;
      },
      onFail: () => { this.replySending = false; return false; },
    });
    cx.notify();
  }

  // Send in the New message form. The form keeps its text until the message went out.
  sendNew(cx) {
    const to = this.to?.value().trim();
    const text = this.text?.value().trim();
    if (!to) { this.error = "send failed: fill in To (all, @login, #task, @machine/t3 or person:login)"; cx.notify(); return; }
    if (!text || this.newSending) return;
    const kind = this.kind;
    const clientId = clientIdFor(this.clientIds, "new", `${to}\n${kind}\n${text}`);
    this.newSending = true;
    this.postNew(["send", "--kind", kind, ...this.asArgs(), "--client-id", clientId, "--", to, text], cx, () => {
      this.clientIds.delete("new");
      if (this.to?.value().trim() === to && this.text?.value().trim() === text) {
        this.to.set_value("");
        this.text.set_value("");
        this.composing = false;
      }
    });
    cx.notify();
  }

  postNew(args, cx, onOk) {
    cx.spawn(async (cx) => {
      const r = await this.cli(args);
      this.newSending = false;
      if (r.ok) { this.sendError = null; onOk?.(); }
      else this.failSend("send", r.err, (cx) => { this.newSending = true; this.postNew(args, cx, onOk); });
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
      this.poll(cx);
    });
  }

  show(m, target, cx) {
    this.board.actionError = null;
    const card = this.board.cards.find((c) => c.task === m.task);
    const name = card ? tabName(card) : tabName({ number: null, task: m.task ?? "agent" });
    cx.spawn(async (cx) => {
      const err = await showAgent(target, name, cx, { space: card ? this.board.savedSpace(card.task, card) : null });
      if (err) this.board.actionError = `show failed: ${err}`;
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
    });
  }

  row(m, section, { note = null, actions = false, onDismiss = null, dismissGlyph = "✓", dismissTip = "Mark read", deliveryId = null } = {}) {
    const t = theme();
    const p = `${section}-${m.short}`;
    const target = actions ? agentTarget({ id: m.from?.machineId, name: m.from?.machine }, m.from?.terminal, this.me) : null;
    const canShow = target !== null && herdrKnows(target, machines());
    const urgent = section === "n";
    return v_flex().id(`row-${p}`).gap(3).py(6).px(8).rounded(8).bg(t.surface).border_1().border_color(urgent ? t.blocked : t.border)
      .child(h_flex().gap(6).items_center()
        .child(div().text_color(t.accent).child(mark(m)))
        .child(div().text_color(t.dim).text_size(11).child(`#${m.short}${m.kind === "request" && m.subkind ? ` ${m.subkind}` : ""}`))
        .child(div().flex_1().truncate().text_size(12).font_medium().child(note ?? who(m)))
        .child(div().text_size(11).text_color(t.dim).flex_shrink_0().child(ago(m.createdAt)))
        .child(copyGlyph(`copy-${p}`, (cx) => this.copyText(m.body, cx))))
      .child(div().text_size(12).text_color(t.muted).child(oneLine(firstLine(m.body))))
      .when(actions, (el) => el.child(h_flex().gap(6).pt(2)
        // Respond is the one way to answer a message from this list (a needs-you item, or a For you item)
        .when(urgent ? canRespond(m) : canAnswer(m), (h) => h.child(button(`respond-${p}`, "Respond", (cx) => { this.replyTo = null; this.respond.open(m, cx, { deliveryId }); },
          { primary: urgent, tip: urgent ? "The whole message, its thread and the proposed answers" : "The whole message and its thread; answer it (it is then marked read)" })))
        .when(canShow, (h) => h.child(button(`show-${p}`, "Show", (cx) => this.show(m, target, cx), { tip: "Show the agent in Herdr" })))
        .when(Boolean(onDismiss), (h) => h.child(button(`read-${p}`, dismissGlyph, (cx) => onDismiss(cx), { tip: dismissTip })))))
      .when(!actions && Boolean(onDismiss), (el) => el.child(h_flex().gap(6).pt(2)
        .child(button(`read-${p}`, dismissGlyph, (cx) => onDismiss(cx), { tip: dismissTip }))));
  }

  // A Messages group: a bordered box that folds (remembered per group).
  section(key, title, count, color, rows) {
    const t = theme();
    const folded = this.folded(`msg:${key}`);
    return renderGroup({ id: `msg-${key}`, title, count: count || null, color: t[color] ?? t.dim, folded, onToggle: (cx) => this.toggleFold(`msg:${key}`, cx), rows });
  }

  // The error lines above the content, in both layouts.
  bars() {
    const t = theme();
    const stale = this.staleText();
    return v_flex().flex_shrink_0()
      .when(Boolean(this.sendError), (el) => el.child(h_flex().gap(6).px(10).py(5).items_center().bg(t.raised)
        .child(div().flex_1().min_w(0).whitespace_normal().text_size(11.5).text_color(t.blocked).child(`intercom: ${oneLine(this.sendError.text, 300)}`))
        .when(Boolean(this.sendError.retry), (h) => h.child(button("send-retry", "Retry", (cx) => this.retrySend(cx), { primary: true, tip: "Send it again (it is sent once, even if the first try got through)" })))
        .child(button("send-error-close", "✕", (cx) => { this.sendError = null; cx.notify(); }, { tip: "Dismiss" }))))
      .when(Boolean(stale), (el) => el.child(h_flex().gap(6).px(10).py(5).items_center().bg(t.raised)
        .child(div().flex_1().text_size(11.5).text_color(t.ansi3).child(`intercom: ${stale}`))
        .child(button("stale-refresh", "↻", (cx) => this.forcePoll(cx), { tip: "Read the server again now" }))))
      .when(Boolean(this.error), (el) => el.child(div().px(10).py(5).text_size(11.5).text_color(t.blocked).bg(t.raised).child(`intercom: ${this.error}`)))
      .when(Boolean(this.board.actionError), (el) => el.child(h_flex().gap(6).px(10).py(5).items_center().bg(t.raised)
        .child(div().flex_1().text_size(11.5).text_color(t.blocked).child(`intercom: ${this.board.actionError}`))
        .child(button("dismiss-action", "✕", (cx) => { this.board.actionError = null; cx.notify(); }, { tip: "Dismiss" }))))
      .when(Boolean(this.board.boardError), (el) => el.child(div().px(10).py(5).text_size(11.5).text_color(t.blocked).bg(t.raised).child(`intercom: ${this.board.boardError}`)))
  }

  render(cx) {
    const t = theme();
    const d = this.data;
    const needsYou = this.visibleNeedsYou();
    const n = needsYou.length;
    const forYou = this.visibleForYou();
    const onOthers = d.waitingOnOthers.filter((m) => !this.dismissedMsgs.has(m.id));
    // a question of yours is listed once: under WAITING ON OTHERS, not again under WAITING TOO LONG
    const mineIds = new Set(onOthers.map((m) => m.id));
    const waiting = d.waiting.filter((w) => !this.dismissedMsgs.has(w.msg.id) && !mineIds.has(w.msg.id));
    const counts = headerCounts(this.board.cards);
    const needs = needsYouCount(this.board.cards, needsYou);
    const people = this.me?.people ?? [];
    try { setMonoFont(cx.theme().typography.mono); } catch { /* no theme tokens: markdown-view picks a font itself */ }
    const drawer = this.view === "board" && Boolean(this.board.drawer.task); // the issue drawer replaces the list
    const responding = this.view === "messages" && Boolean(this.respond.msg); // so does the Respond drawer
    const boardSync = this.view === "board" ? this.board.syncText() : null; // built once per render
    if (this.kanban) {
      return this.board.keyRoot(v_flex().id("intercom").size_full().bg(t.surface).text_color(t.foreground).text_size(12)
        .child(this.bars())
        .child(this.board.renderKanban()));
    }
    const root = v_flex().id("intercom").size_full().bg(t.surface).text_color(t.foreground).text_size(12)
      .child(v_flex().flex_shrink_0().border_b_1().border_color(t.border)
        .child(h_flex().h(30).px(10).gap(8).items_center()
          .child(div().font_semibold().child("Intercom"))
          .child(div().flex_shrink_0().text_size(11).text_color(t.dim).child(`${counts.running} running`))
          .when(needs > 0, (el) => el.child(div().flex_shrink_0().px(8).py(1).rounded(10).bg(t.blocked).text_size(11).text_color(t.background).child(`${needs} needs you`)))
          .child(div().flex_1())
          .child(button("refresh", "↻", (cx) => this.forcePoll(cx), { tip: "Read messages and the board again now" }))
          .child(button("open-board", "Open board", (cx) => this.openBoard(cx), { tip: "Open the kanban board in a tab" })))
        .child(h_flex().h(30).px(10).gap(8).items_center()
          .child(button("view-messages", "Messages", (cx) => this.setView("messages", cx), { primary: this.view === "messages" }))
          .child(button("view-board", "Board", (cx) => this.setView("board", cx), { primary: this.view === "board" }))
          .child(button("view-settings", "Settings", (cx) => this.setView("settings", cx), { primary: this.view === "settings", tip: "Team-wide start prompts and the Maestro prompt" }))
          .child(div().flex_1().truncate().text_size(11).text_color(t.dim).child(this.login ? `as ${this.login}` : ""))
          .when(people.length > 1, (el) => el.child(button("who", "Switch", (cx) => {
            this.login = people[(people.indexOf(this.login) + 1) % people.length];
            try { localStorage.setItem("login", this.login); } catch { /* ignore */ }
            // the board is not the previous person's any more; its first refresh for the new person is quiet
            this.board.cards = []; this.board.machines = []; this.board.drawer.prune([]); this.board.closeForms(); this.replyTo = null;
            if (this.respond.msg) this.respond.close(cx);
            this.board.quietOnce = true;
            this.forcePoll(cx);
          }, { tip: "Act as the next logged-in person" })))))
      .child(this.bars())
      .when(Boolean(boardSync) && !drawer, (el) => el.child(this.board.syncRow(boardSync)))
      .when(this.view === "board" && !drawer, (el) => el.child(this.board.filterRow()))
      .when(drawer, (el) => el.child(this.board.drawer.render("panel")))
      .when(responding, (el) => el.child(this.respond.render()))
      .when(!drawer && !responding, (el) => el.child(v_flex().id("intercom-scroll").flex_1().min_h(0).overflow_y_scrollbar().pb(8)
        .when(this.view === "board", (el) => el.child(this.board.render(cx)))
        .when(this.view === "settings", (el) => el.child(this.settings.render()))
        .when(this.view === "messages", (el) => el
          .child(this.section("n", "NEEDS YOU", n, "blocked", needsYou.map((m) => this.row(m, "n", {
            actions: true, onDismiss: canRespond(m) ? (cx) => this.markHandled(m, cx) : null, dismissGlyph: "Mark replied",
            dismissTip: "Answered elsewhere (for example in the agent's terminal): closes it without sending a reply; a waiting agent is told",
          }))))
          .child(this.section("o", "WAITING ON OTHERS", onOthers.length, "ansi3", onOthers.map((m) =>
            this.row(m, "o", {
              note: m.to ? `to ${m.to}` : null,
              onDismiss: (cx) => this.markHandled(m, cx), dismissGlyph: "✕", dismissTip: "Dismiss: answered elsewhere or no longer needed",
            }))))
          .child(this.section("f", "FOR YOU", forYou.length, "accent", forYou.map((i) =>
            this.row(i.msg, "f", { actions: true, onDismiss: (cx) => this.dismiss(i, cx), deliveryId: i.deliveryId }))))
          .child(this.section("w", "WAITING TOO LONG", waiting.length, "ansi3", waiting.map((w) =>
            this.row(w.msg, "w", {
              note: `${w.msg.to ? `to ${w.msg.to} ` : ""}${w.reason}`,
              onDismiss: (cx) => this.markHandled(w.msg, cx), dismissGlyph: "✕", dismissTip: "Dismiss: handled elsewhere",
            }))))
          .child(this.section("r", "RECENT", null, "dim", d.recent.map((m) => this.row(m, "r", { note: toAgentNote(m) ? `${who(m)} ${toAgentNote(m)}` : null })))))))
      .when(this.view === "messages" && !responding, (el) => el.child(this.composer(cx)));
    return this.view === "board" ? this.board.keyRoot(root) : root;
  }

  composer(cx) {
    const t = theme();
    if (!this.composing) {
      return h_flex().px(10).py(8).flex_shrink_0().border_t_1().border_color(t.border)
        .child(button("new", "New message…", (cx) => { this.composing = true; cx.notify(); }));
    }
    const label = (text) => div().text_size(11).font_semibold().text_color(t.muted).child(text);
    const noTo = !this.newInputs().to.value().trim();
    const frame = (el) => el.px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground);
    return v_flex().gap(4).p(10).flex_shrink_0().border_t_1().border_color(t.border)
      .child(label("To"))
      .child(frame(Input.new(this.newInputs().to).h(28)))
      .child(div().text_size(10.5).text_color(t.dim).child("all, @login, #task, @machine/t3 or person:login"))
      .child(div().h(4))
      .child(label("Message"))
      .child(frame(Textarea.new(this.newInputs().text).h(96).py(6)))
      .child(div().h(4))
      .child(label("Kind"))
      .child(h_flex().gap(6).items_center()
        .children(["status", "question", "request"].map((k) =>
          button(`kind-${k}`, k, (cx) => { this.kind = k; cx.notify(); }, { primary: this.kind === k })))
        .child(div().flex_1())
        .child(button("new-cancel", "Cancel", (cx) => { this.composing = false; cx.notify(); }))
        .child(button("new-send", this.newSending ? "Sending…" : "Send", (cx) => this.sendNew(cx), noTo
          ? { primary: true, disabled: true, tip: "Fill in To first: all, @login, #task, @machine/t3 or person:login" }
          : this.newSending ? { primary: true, disabled: true } : { primary: true })));
  }
}
