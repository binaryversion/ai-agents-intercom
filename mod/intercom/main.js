// Intercom panel: what needs you, what has waited too long, what happened lately.
// Data comes only from the intercom CLI (`ls --json` every 5 s); replies and new messages go through it too.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, run, theme, notify, checking } from "herdr";

const POLL_MS = 5000;
const SEEN_KEY = "seen";
const SEEN_MAX = 500;
const MAX_TOASTS = 3;      // per poll; the rest are folded into one toast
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
const oneLine = (t, n = 200) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const mark = (m) => (m.subkind === "done" ? "✓" : KIND_MARK[m.kind] ?? "·");
const who = (m) => `${m.from?.label ?? "?"}${m.from?.machine ? ` (${m.from.machine})` : ""}`;

function loadSeen() {
  try { const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "null"); return Array.isArray(v) ? v : null; } catch { return null; }
}
function saveSeen(list) {
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(list.slice(-SEEN_MAX))); } catch { /* per-viewer nicety only */ }
}

const PRESSED = {};
function button(id, text, action, { primary = false, tip = null } = {}) {
  const t = theme();
  return h_flex().id(id).h(22).px(8).items_center().rounded(6).flex_shrink_0()
    .border_1().border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised)
    .text_size(11).font_medium().text_color(primary ? t.solid_foreground : t.foreground).cursor_pointer()
    .hover((s) => s.opacity(0.85))
    .when(Boolean(tip), (el) => el.tooltip(tip))
    // act on the press (a redraw between press and release would lose the click); on_click covers the keyboard
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); PRESSED[id] = Date.now(); action(cx); })
    .on_click((_e, cx) => { cx.stop_propagation(); if (Date.now() - (PRESSED[id] ?? 0) > 3000) action(cx); })
    .child(text);
}

export default class Intercom extends View {
  init(_props, cx) {
    this.data = { needsYou: [], waiting: [], recent: [] };
    this.error = null;
    this.bin = null;
    this.me = null;
    this.login = null;
    this.busy = false;
    this.replyTo = null;      // short id of the message being answered
    this.composing = false;
    this.kind = "status";
    // text inputs are made when first needed (they load fonts, which a font-less `herdr-app check` host lacks)
    this.reply = null;
    this.to = null;
    this.text = null;
    if (checking()) return;
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
    this.poll(cx);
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

  poll(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try { await this.refresh(); } finally { this.busy = false; }
      cx.notify();
    });
  }

  async refresh() {
    if (!this.me) {
      const r = await this.cli(["me", "--json"]);
      if (!r.ok) { this.error = r.err; return; }
      try { this.me = JSON.parse(r.out); } catch { this.error = "intercom me: unreadable output"; return; }
      let saved = null;
      try { saved = localStorage.getItem("login"); } catch { /* ignore */ }
      this.login = this.me.people.includes(saved) ? saved : this.me.people[0] ?? null;
    }
    const r = await this.cli(["ls", "--json", ...this.asArgs()]);
    if (!r.ok) { this.error = r.err; return; }   // keep the last good list
    let data;
    try { data = JSON.parse(r.out); } catch { this.error = "intercom ls: unreadable output"; return; }
    this.error = null;
    this.data = { needsYou: data.needsYou ?? [], waiting: data.waiting ?? [], recent: data.recent ?? [] };
    this.toastNew();
  }

  replyInput() {
    if (!this.reply) { this.reply = InputState.new({ value: "" }); this.reply.on("submit", (_e, cx) => this.sendReply(cx)); }
    return this.reply;
  }

  newInputs() {
    if (!this.to) {
      this.to = InputState.new({ value: "" });
      this.text = InputState.new({ value: "" });
      this.text.on("submit", (_e, cx) => this.sendNew(cx));
    }
    return { to: this.to, text: this.text };
  }

  asArgs() { return this.login ? ["--as", this.login] : []; }

  toastNew() {
    const items = [
      ...this.data.needsYou.map((m) => ({ id: `n:${m.short}`, m, title: `${who(m)} needs you`, level: "warning" })),
      ...this.data.waiting.map((w) => ({ id: `w:${w.msg.short}`, m: w.msg, title: `Waiting too long: ${w.msg.short}`, level: "error" })),
    ];
    const stored = loadSeen();
    const seen = new Set(stored ?? []);
    const fresh = items.filter((i) => !seen.has(i.id));
    if (!fresh.length) return;
    fresh.forEach((i) => seen.add(i.id));
    saveSeen([...seen]);
    if (stored === null) return;   // first run: what is already there is not news
    fresh.slice(0, MAX_TOASTS).forEach((i) => notify({ title: i.title, body: oneLine(firstLine(i.m.body), 160), level: i.level }));
    if (fresh.length > MAX_TOASTS) notify({ title: `${fresh.length - MAX_TOASTS} more messages`, level: "info" });
  }

  sendReply(cx) {
    const text = this.reply?.value().trim();
    const short = this.replyTo;
    if (!text || !short) return;
    this.reply.set_value("");
    this.replyTo = null;
    cx.spawn(async (cx) => {
      const r = await this.cli(["reply", short, text, ...this.asArgs()]);
      this.error = r.ok ? null : `reply failed: ${r.err}`;
      cx.notify();
      this.poll(cx);
    });
    cx.notify();
  }

  sendNew(cx) {
    const to = this.to?.value().trim();
    const text = this.text?.value().trim();
    if (!to || !text) return;
    this.to.set_value("");
    this.text.set_value("");
    this.composing = false;
    cx.spawn(async (cx) => {
      const r = await this.cli(["send", to, text, "--kind", this.kind, ...this.asArgs()]);
      this.error = r.ok ? null : `send failed: ${r.err}`;
      cx.notify();
      this.poll(cx);
    });
    cx.notify();
  }

  // Only when the agent runs on this machine; the terminal id is local to it.
  canOpen(m) {
    return Boolean(m.from?.terminal && m.from?.machine && this.me?.machine?.name && m.from.machine === this.me.machine.name);
  }

  openAgent(m) {
    try { run("agent.focus", { terminal: m.from.terminal }); } catch (e) { this.error = `open agent: ${oneLine(e?.message ?? e)}`; }
  }

  row(m, { note = null, actions = false } = {}) {
    const t = theme();
    const p = `${actions ? "n" : "r"}-${m.short}`;
    const open = this.replyTo === m.short;
    return v_flex().id(`row-${p}`).gap(3).py(6).px(10)
      .child(h_flex().gap(6).items_center()
        .child(div().text_color(t.accent).child(mark(m)))
        .child(div().text_color(t.dim).text_size(11).child(`#${m.short}${m.kind === "request" && m.subkind ? ` ${m.subkind}` : ""}`))
        .child(div().flex_1().truncate().text_size(12).font_medium().child(note ?? who(m)))
        .child(div().text_size(11).text_color(t.dim).flex_shrink_0().child(ago(m.createdAt))))
      .child(div().text_size(12).text_color(t.muted).child(oneLine(firstLine(m.body))))
      .when(actions, (el) => el.child(h_flex().gap(6).pt(2)
        .child(button(`reply-${m.short}`, "Reply…", (cx) => { this.replyTo = open ? null : m.short; this.replyInput().set_value(""); cx.notify(); }))
        .when(this.canOpen(m), (h) => h.child(button(`agent-${m.short}`, "Open agent", () => this.openAgent(m))))))
      .when(open, (el) => el.child(h_flex().gap(6).pt(4).items_center()
        .child(div().flex_1().child(Input.new(this.replyInput()).h(28).px(8).rounded(6).border_1().border_color(t.accent).bg(t.background).text_size(12).text_color(t.foreground)))
        .child(button(`send-${m.short}`, "Send", (cx) => this.sendReply(cx), { primary: true }))));
  }

  section(title, count, rows) {
    const t = theme();
    return v_flex().gap(0).pt(8)
      .child(div().px(10).pb(2).text_size(10.5).font_semibold().text_color(t.dim).child(`${title}${count ? ` (${count})` : ""}`))
      .children(rows.length ? rows : [div().px(10).py(4).text_size(11.5).text_color(t.dim).child("nothing")]);
  }

  render(cx) {
    const t = theme();
    const d = this.data;
    const n = d.needsYou.length;
    const people = this.me?.people ?? [];
    return v_flex().id("intercom").size_full().bg(t.surface).text_color(t.foreground).text_size(12)
      .child(h_flex().h(34).px(10).gap(8).items_center().flex_shrink_0().border_b_1().border_color(t.border)
        .child(div().font_semibold().child("Intercom"))
        .child(div().flex_1().truncate().text_size(11).text_color(t.dim).child(this.login ? `as ${this.login}` : ""))
        .when(people.length > 1, (el) => el.child(button("who", "Switch", (cx) => {
          this.login = people[(people.indexOf(this.login) + 1) % people.length];
          try { localStorage.setItem("login", this.login); } catch { /* ignore */ }
          this.poll(cx); cx.notify();
        }, { tip: "Act as the next logged-in person" })))
        .child(div().text_size(11.5).text_color(n ? t.blocked : t.dim).child(`● ${n} need you`)))
      .when(Boolean(this.error), (el) => el.child(div().px(10).py(5).text_size(11.5).text_color(t.blocked).bg(t.raised).child(`intercom: ${this.error}`)))
      .child(v_flex().id("intercom-scroll").flex_1().min_h(0).overflow_y_scrollbar().pb(8)
        .child(this.section("NEEDS YOU", n, d.needsYou.map((m) => this.row(m, { actions: true }))))
        .child(this.section("WAITING TOO LONG", d.waiting.length, d.waiting.map((w) =>
          this.row(w.msg, { note: `${w.msg.to ? `to ${w.msg.to} ` : ""}${w.reason}` }))))
        .child(this.section("RECENT", 0, d.recent.map((m) => this.row(m)))))
      .child(this.composer(cx));
  }

  composer(cx) {
    const t = theme();
    const field = (state) => Input.new(state).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground);
    if (!this.composing) {
      return h_flex().px(10).py(8).flex_shrink_0().border_t_1().border_color(t.border)
        .child(button("new", "New message…", (cx) => { this.composing = true; cx.notify(); }));
    }
    return v_flex().gap(6).p(10).flex_shrink_0().border_t_1().border_color(t.border)
      .child(field(this.newInputs().to))
      .child(field(this.newInputs().text))
      .child(h_flex().gap(6).items_center()
        .children(["status", "question", "request"].map((k) =>
          button(`kind-${k}`, k, (cx) => { this.kind = k; cx.notify(); }, { primary: this.kind === k })))
        .child(div().flex_1())
        .child(button("new-cancel", "Cancel", (cx) => { this.composing = false; cx.notify(); }))
        .child(button("new-send", "Send", (cx) => this.sendNew(cx), { primary: true })))
      .child(div().text_size(10.5).text_color(t.dim).child("To: all, @login, #task or person:login"));
  }
}
