// Board view of the Intercom panel: the person's cards by state. A plain class driven by the panel (main.js),
// which supplies the CLI runner, the error bar, the shared reply box and the button builder.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { decideToasts } from "./seen.js";
import { groupCards, questionFor, cardLine, cardActions, boardToastItems } from "./board.js";
import { run, theme, notify } from "herdr";

const SEEN_BOARD_KEY = "seenBoard";
const SEEN_MAX = 500;
const MAX_TOASTS = 3;

const oneLine = (t, n = 200) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, n);
function loadSeen(key) {
  try { const v = JSON.parse(localStorage.getItem(key) ?? "null"); return Array.isArray(v) ? v : null; } catch { return null; }
}
function saveSeen(key, list) {
  try { localStorage.setItem(key, JSON.stringify(list.slice(-SEEN_MAX))); } catch { /* per-viewer nicety only */ }
}

export class BoardView {
  constructor(panel) {
    this.panel = panel;
    this.cards = [];
    this.machines = [];
    this.filterInput = null; // made when first needed (fonts)
    this.busy = false;
    let open = false;
    try { open = localStorage.getItem("todoOpen") === "1"; } catch { /* ignore */ }
    this.todoOpen = open;
  }

  filterState() {
    if (!this.filterInput) {
      this.filterInput = InputState.new({ value: "", placeholder: "Filter by # or title" });
      this.filterInput.on("change", (_e, cx) => cx.notify());
    }
    return this.filterInput;
  }

  async refresh() {
    const p = this.panel;
    const r = await p.cli(["board", "--json", ...p.asArgs()]);
    if (!r.ok) { p.error = `board: ${r.err}`; return; } // keep the last good data
    let data;
    try { data = JSON.parse(r.out); } catch { p.error = "board: unreadable output"; return; }
    this.cards = data.cards ?? [];
    this.machines = data.machines ?? [];
    this.toast();
  }

  // A needs-you card with an open question toasts from the Messages poll, so it is left out here.
  toast() {
    const needsYou = this.panel.data.needsYou;
    const cards = this.cards.filter((c) => questionFor(c, needsYou) === null);
    const r = decideToasts(loadSeen(SEEN_BOARD_KEY), boardToastItems(cards), MAX_TOASTS);
    saveSeen(SEEN_BOARD_KEY, r.seen);
    r.toasts.forEach((i) => notify({ title: i.title, body: oneLine(i.body, 160), level: i.level }));
    if (r.extra) notify({ title: `${r.extra} more cards`, level: "info" });
  }

  poll(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try { await this.refresh(); } finally { this.busy = false; }
      cx.notify();
    });
  }

  // Runs a CLI action; then polls both views at once (nothing is updated optimistically).
  act(what, args, cx) {
    const p = this.panel;
    cx.spawn(async (cx) => {
      const r = await p.cli(args);
      p.error = r.ok ? null : `${what} failed: ${r.err}`;
      cx.notify();
      this.poll(cx);
      p.poll(cx);
    });
  }

  openAgent(card) {
    try { run("agent.focus", { terminal: card.terminal }); } catch (e) { this.panel.error = `open agent: ${oneLine(e?.message ?? e)}`; }
  }

  setTodoOpen(open, cx) {
    this.todoOpen = open;
    try { localStorage.setItem("todoOpen", open ? "1" : "0"); } catch { /* ignore */ }
    cx.notify();
  }

  card(card) {
    const p = this.panel;
    const t = theme();
    const q = questionFor(card, p.data.needsYou);
    const key = `b-${card.task}`;
    const replyOpen = p.replyTo?.key === key;
    const blocked = card.column === "needs_you" && !q;
    const meta = [card.priority, card.size].filter(Boolean).join(" · ");
    const btn = (id, text, action, opts) => p.button(`${id}-${key}`, text, action, opts);
    const buttons = cardActions(card, q).map((a) => {
      if (a === "reply") return btn("reply", "Reply…", (cx) => { p.replyTo = replyOpen ? null : { key, short: q.short }; p.replyInput().set_value(""); cx.notify(); });
      if (a === "agent" && card.terminal && card.machine?.id === p.me?.machine?.id) return btn("agent", "Open agent", () => this.openAgent(card));
      if (a === "archive") return btn("archive", "Archive", (cx) => this.act("archive", ["archive", ...p.asArgs(), "--", card.task], cx));
      if (a === "open" && /^https?:\/\//.test(card.url ?? "")) return btn("open", "↗", (cx) => cx.open_url(card.url), { tip: "Open on GitHub" });
      return null; // approve and start: later
    }).filter(Boolean);
    return v_flex().id(`row-${key}`).gap(3).py(6).px(10)
      .child(h_flex().gap(6).items_center()
        .child(div().text_color(t.dim).text_size(11).flex_shrink_0().child(card.task))
        .child(div().flex_1().truncate().text_size(12).font_medium().child(card.title ?? ""))
        .when(Boolean(meta), (el) => el.child(div().text_size(11).text_color(t.dim).flex_shrink_0().child(meta))))
      .child(div().text_size(12).text_color(blocked ? t.blocked : t.muted).child(oneLine(cardLine(card, q))))
      .when(buttons.length > 0, (el) => el.child(h_flex().gap(6).pt(2).children(buttons)))
      .when(replyOpen, (el) => el.child(h_flex().gap(6).pt(4).items_center()
        .child(div().flex_1().child(Input.new(p.replyInput()).h(28).px(8).rounded(6).border_1().border_color(t.accent).bg(t.background).text_size(12).text_color(t.foreground)))
        .child(p.button(`send-${key}`, "Send", (cx) => p.sendReply(cx), { primary: true }))));
  }

  section(g) {
    const t = theme();
    const head = h_flex().px(10).pb(2).gap(8).items_center()
      .child(div().flex_1().text_size(10.5).font_semibold().text_color(t.dim).child(`${g.title} (${g.count})`))
      .when(g.key === "todo" && g.folded, (el) => el.child(this.panel.button("todo-show", "Show", (cx) => this.setTodoOpen(true, cx))))
      .when(g.key === "todo" && !g.folded && this.todoOpen, (el) => el.child(this.panel.button("todo-hide", "Hide", (cx) => this.setTodoOpen(false, cx))));
    const rows = g.cards.map((c) => this.card(c));
    if (g.more > 0) rows.push(div().px(10).py(4).text_size(11.5).text_color(t.dim).child(`and ${g.more} more`));
    if (!rows.length && !g.folded) rows.push(div().px(10).py(4).text_size(11.5).text_color(t.dim).child("nothing"));
    return v_flex().gap(0).pt(8).child(head).children(rows);
  }

  render(_cx) {
    const t = theme();
    const filter = this.filterInput?.value() ?? "";
    const groups = groupCards(this.cards, { filter, todoOpen: this.todoOpen });
    return v_flex().gap(0)
      .child(h_flex().px(10).pt(8)
        .child(div().flex_1().child(Input.new(this.filterState()).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground))))
      .children(groups.map((g) => this.section(g)));
  }
}
