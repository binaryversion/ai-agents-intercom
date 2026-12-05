// Board view of the Intercom panel: the person's cards by state. A plain class driven by the panel (main.js),
// which supplies the CLI runner, the error bar, the shared reply box and the button builder.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { decideToasts, loadSeen, saveSeen, oneLine } from "./seen.js";
import { groupCards, questionFor, cardLine, cardActions, boardToastItems, machineChoices } from "./board.js";
import { run, theme, notify } from "herdr";

const SEEN_BOARD_KEY = "seenBoard";
const MAX_TOASTS = 3;
const TARGETS = ["none", "local", "draft-pr", "pr-ready", "merged"];
const HARNESSES = ["claude-code", "codex"];

export class BoardView {
  constructor(panel) {
    this.panel = panel;
    this.cards = [];
    this.machines = [];
    this.filterInput = null; // made when first needed (fonts)
    this.busy = false;
    this.again = false;     // a poll was asked for while one ran
    this.form = null;       // the one open form: { type: "start"|"approve", key, card, ... }
    this.model = null;      // approve inputs, made when first needed
    this.effort = null;
    this.boardError = null; // own error line: the Messages poll clears the panel's every 5 s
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
    if (!r.ok) { this.boardError = `board: ${r.err}`; return; } // keep the last good data
    let data;
    try { data = JSON.parse(r.out); } catch { this.boardError = "board: unreadable output"; return; }
    this.boardError = null;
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
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        do { this.again = false; await this.refresh(); } while (this.again);
      } finally { this.busy = false; }
      cx.notify();
    });
  }

  // Runs a CLI action; then polls both views at once (nothing is updated optimistically).
  act(what, args, cx) {
    const p = this.panel;
    cx.spawn(async (cx) => {
      const r = await p.cli(args);
      this.boardError = r.ok ? null : `${what} failed: ${r.err}`;
      cx.notify();
      this.poll(cx);
      p.poll(cx);
    });
  }

  openAgent(card) {
    try { run("agent.focus", { terminal: card.terminal }); } catch (e) { this.boardError = `open agent: ${oneLine(e?.message ?? e)}`; }
  }

  closeForms() { this.form = null; }

  lastMachine(repo) {
    try { return localStorage.getItem(`lastMachine:${repo}`) || null; } catch { return null; }
  }

  approveInputs() {
    if (!this.model) { this.model = InputState.new({ value: "", placeholder: "model" }); this.effort = InputState.new({ value: "", placeholder: "effort" }); }
    return { model: this.model, effort: this.effort };
  }

  openStart(card, cx) {
    const key = `start-${card.task}`;
    if (this.form?.key === key) this.form = null;
    else {
      this.panel.replyTo = null;
      this.form = { type: "start", key, card, sel: machineChoices(card, this.machines, this.lastMachine(card.repo)).preselect };
    }
    cx.notify();
  }

  openApprove(card, cx) {
    const key = `approve-${card.task}`;
    if (this.form?.key === key) this.form = null;
    else {
      this.panel.replyTo = null;
      const i = this.approveInputs();
      i.model.set_value(card.model ?? "");
      i.effort.set_value(card.effort ?? "");
      this.form = { type: "approve", key, card, target: card.doneTarget ?? "none", harness: card.harness ?? "claude-code" };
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
    try { localStorage.setItem(`lastMachine:${card.repo}`, sel); } catch { /* ignore */ }
    this.form = null;
    this.act("start", ["start", ...this.panel.asArgs(), "--machine", sel, "--", card.task], cx);
    cx.notify();
  }

  doApprove(cx) {
    const f = this.form;
    if (!f) return;
    const i = this.approveInputs();
    const model = i.model.value().trim();
    const effort = i.effort.value().trim();
    this.form = null;
    this.act("approve", ["approve", ...this.panel.asArgs(), "--target", f.target, "--harness", f.harness,
      ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), "--", f.card.task], cx);
    cx.notify();
  }

  startForm(card) {
    const t = theme();
    const f = this.form;
    const { choices } = machineChoices(card, this.machines, this.lastMachine(card.repo));
    const anyOk = choices.some((c) => c.ok);
    const cancel = this.panel.button(`start-cancel-${card.task}`, "Cancel", (cx) => { this.form = null; cx.notify(); });
    if (!anyOk) {
      return v_flex().gap(4).pt(4)
        .child(div().text_size(11.5).text_color(t.dim).child(`No machine can run this card. On a machine with the repo: intercom repo add ${card.repo} <path>`))
        .child(h_flex().child(cancel));
    }
    return v_flex().gap(2).pt(4)
      .children(choices.map((c) => h_flex().id(`mach-${card.task}-${c.id}`).gap(6).px(4).py(2).rounded(4)
        .when(c.ok, (el) => el.cursor_pointer().on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); f.sel = c.id; cx.notify(); }))
        .child(div().text_size(12).text_color(!c.online ? t.dim : f.sel === c.id ? t.accent : t.foreground).child(`${c.online ? "●" : "○"} ${c.name}`))
        .when(Boolean(c.reason), (el) => el.child(div().text_size(11).text_color(t.dim).child(c.reason)))))
      .child(h_flex().gap(6).pt(2)
        .when(Boolean(f.sel), (el) => el.child(this.panel.button(`start-go-${card.task}`, "Start", (cx) => this.doStart(cx), { primary: true })))
        .child(cancel));
  }

  approveForm(card) {
    const t = theme();
    const f = this.form;
    const b = (id, text, action, opts) => this.panel.button(`${id}-${card.task}`, text, action, opts);
    const field = (state) => Input.new(state).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground);
    const i = this.approveInputs();
    return v_flex().gap(6).pt(4)
      .child(h_flex().gap(6).children(TARGETS.map((x) => b(`tg-${x}`, x, (cx) => { f.target = x; cx.notify(); }, { primary: f.target === x }))))
      .child(h_flex().gap(6).children(HARNESSES.map((x) => b(`hn-${x}`, x, (cx) => { f.harness = x; cx.notify(); }, { primary: f.harness === x }))))
      .child(h_flex().gap(6).child(div().flex_1().child(field(i.model))).child(div().flex_1().child(field(i.effort))))
      .child(h_flex().gap(6)
        .child(b("approve-go", "Approve", (cx) => this.doApprove(cx), { primary: true }))
        .child(b("approve-cancel", "Cancel", (cx) => { this.form = null; cx.notify(); })));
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
      if (a === "reply") return btn("reply", "Reply…", (cx) => { this.form = null; p.replyTo = replyOpen ? null : { key, short: q.short }; p.replyInput().set_value(""); cx.notify(); });
      if (a === "agent" && card.terminal && card.machine?.id === p.me?.machine?.id) return btn("agent", "Open agent", () => this.openAgent(card));
      if (a === "archive") return btn("archive", "Archive", (cx) => this.act("archive", ["archive", ...p.asArgs(), "--", card.task], cx));
      if (a === "open" && /^https?:\/\//.test(card.url ?? "")) return btn("open", "↗", (cx) => cx.open_url(card.url), { tip: "Open on GitHub" });
      if (a === "start") return btn("start", "Start…", (cx) => this.openStart(card, cx));
      if (a === "approve") return btn("approve", "Approve…", (cx) => this.openApprove(card, cx));
      return null;
    }).filter(Boolean);
    return v_flex().id(`row-${key}`).gap(3).py(6).px(10)
      .child(h_flex().gap(6).items_center()
        .child(div().text_color(t.dim).text_size(11).flex_shrink_0().child(card.task))
        .child(div().flex_1().truncate().text_size(12).font_medium().child(card.title ?? ""))
        .when(Boolean(meta), (el) => el.child(div().text_size(11).text_color(t.dim).flex_shrink_0().child(meta))))
      .child(div().text_size(12).text_color(blocked ? t.blocked : t.muted).child(oneLine(cardLine(card, q))))
      .when(buttons.length > 0, (el) => el.child(h_flex().gap(6).pt(2).children(buttons)))
      .when(this.form?.card?.task === card.task && this.form.type === "start", (el) => el.child(this.startForm(card)))
      .when(this.form?.card?.task === card.task && this.form.type === "approve", (el) => el.child(this.approveForm(card)))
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
