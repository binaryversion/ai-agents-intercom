// The Respond drawer: one message (a needs-you question or request, or a For you item) with its full context (the
// whole message, the task or issue, who sent it and from where, the thread so far), the options the agent proposed
// and a free-text box. Clicking an option picks it; Send posts the pick and/or the text with
// `intercom reply <msg> <text>` (which closes a question or request; a For you item is marked read) and closes the
// drawer. It replaces the Messages list in the side panel, like the issue drawer does on the Board.
// Nothing here runs a command while rendering.
import { div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, TextView } from "gpui-base";
import { oneLine } from "./seen.js";
import { timeAgo, agentTarget, herdrKnows } from "./board.js";
import { inboxIds, arrivedSince, optionsOf, replyText, composeReply, clientIdFor, historyArgs, threadOf, kindTitle, senderText, sendHint, canRespond, addressOf } from "./respond.js";
import { renderMarkdown } from "./markdown-view.js";
import { theme, checking, machines } from "herdr";

const KIND_MARK = { question: "?", request: "⚑", reply: "↩", status: "·" };
const PRESSED = {};

export class RespondDrawer {
  constructor(panel) {
    this.p = panel;          // the Intercom view
    this.msg = null;         // the message being answered (a copy of the needs-you or For you item)
    this.deliveryId = null;  // opened from a For you row: its delivery, marked read once the reply is sent
    this.history = [];       // the last good `intercom history --json <task>` messages
    this.loading = false;
    this.error = null;       // reading the thread, or sending the reply, failed
    this.sending = false;
    this.seq = 0;            // a thread fetch in flight is dropped when a newer one started or the drawer moved
    this.sendTok = null;     // the reply in flight; cleared when the drawer closes or moves to another message
    this.showAll = false;
    this.picked = null;      // the option chosen (its text); Send posts it
    this.baseline = null;    // message ids in the inbox when the drawer opened: anything else is new (arrivedSince)
    this.text = null;        // TextareaState, made by makeInputs()
    this.focus = null;
    this.typing = false;     // the text box has the keyboard: the first Esc leaves it, the next one closes
    this.drafts = new Map(); // message id -> unsent text, kept while the drawer is closed or on another message
  }

  // called from the panel's init (state objects are refused during render, and missing in `herdr-app check`)
  makeInputs(cx) {
    if (this.text) return;
    this.text = TextareaState.new({ value: "", placeholder: "Write an answer…", rows: 4 });
    this.text.on("focus", () => { this.typing = true; });
    this.text.on("blur", () => { this.typing = false; });
    this.text.on("change", (_e, cx) => cx.notify()); // Send is enabled once there is something to send
    this.focus = cx.focus_handle();
  }

  stash() {
    if (!this.msg || !this.text) return;
    const v = this.text.value();
    if (v.trim()) this.drafts.set(this.msg.id, v); else this.drafts.delete(this.msg.id);
  }

  // opts.deliveryId: opened from a For you row (that row is marked read when the reply is sent)
  open(m, cx, { deliveryId = null } = {}) {
    // opened from the list: remember what the inbox held; moving to another item from the drawer keeps that
    if (!this.msg) this.baseline = inboxIds(this.p.visibleNeedsYou(), this.p.visibleForYou());
    if (this.msg?.id !== m.id) {
      this.stash();
      this.sendTok = null;
      this.msg = m;
      this.deliveryId = deliveryId;
      this.history = [];
      this.error = null;
      this.sending = false;
      this.showAll = false;
      this.picked = null;
      this.typing = false;
      this.text?.set_value(this.drafts.get(m.id) ?? "");
    } else if (deliveryId) this.deliveryId = deliveryId;
    this.fetch(cx);
    try { this.focus?.focus(); } catch { /* not drawn yet: taken again below */ }
    // the handle only takes the keyboard once the drawer is drawn: ask again after the first frame
    const id = m.id;
    cx.timer.after(50, () => {
      try { if (this.msg?.id === id && !this.typing) this.focus?.focus(); } catch { /* reloaded */ }
    });
    cx.notify();
  }

  close(cx) {
    this.stash();
    this.msg = null;
    this.deliveryId = null;
    this.picked = null;
    this.baseline = null;
    this.history = [];
    this.typing = false;
    this.sending = false;
    this.sendTok = null;
    this.seq++;
    cx.notify();
  }

  fetch(cx) {
    const m = this.msg;
    const args = historyArgs(this.p.asArgs(), m);
    if (!args) return; // no task: the thread is what the message links to, and nothing else is read
    const seq = ++this.seq;
    this.loading = true;
    cx.spawn(async (cx) => {
      const r = await this.p.cli(args);
      if (seq !== this.seq || this.msg?.id !== m.id) return;
      this.loading = false;
      if (!r.ok) this.error = `thread: ${r.err}`;
      else {
        try { this.history = JSON.parse(r.out).messages ?? []; } catch { this.error = "thread: unreadable output"; }
      }
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
    });
  }

  // Sends `text` as the reply; on success the drawer closes and the lists are read again (the panel hides the item at
  // once). A failure keeps the text and shows the error here; Send again sends it once (same client id while the
  // text is the same). If the drawer moved on meanwhile, the failure goes to the panel's error bar, with Retry.
  send(cx) {
    const m = this.msg;
    const typed = this.text ? replyText(this.text.value()) : null;
    const text = composeReply(this.picked, typed);
    if (!m || !text || this.sending) return;
    const deliveryId = this.deliveryId;
    const clientId = clientIdFor(this.p.clientIds, `r:${m.id}`, text);
    this.sending = true;
    this.error = null;
    const tok = this.sendTok = {};
    this.p.postReply(m, text, clientId, cx, {
      deliveryId,
      onOk: () => {
        // the answer was sent: its draft is gone wherever the drawer is now
        if (this.msg?.id !== m.id || tok !== this.sendTok) { if (replyText(this.drafts.get(m.id)) === typed) this.drafts.delete(m.id); return; }
        this.sending = false;
        if (this.text && typed && replyText(this.text.value()) === typed) this.text.set_value("");
        this.picked = null;
        this.drafts.delete(m.id);
        this.msg = null; // closed without stashing: the answer was sent
        this.deliveryId = null;
        this.history = [];
        this.typing = false;
        this.sendTok = null;
        this.seq++;
      },
      onFail: (err) => {
        if (tok !== this.sendTok) return false; // moved on: the panel's error bar shows it
        this.sending = false;
        this.error = `reply failed: ${err}`;
        return true;
      },
    });
    cx.notify();
  }

  // Mark replied: answered elsewhere (in the agent's terminal, say). The panel closes the question with
  // `intercom dismiss` (the server tells a waiting agent) and the drawer closes; typed text is kept as a draft.
  markReplied(cx) {
    const m = this.msg;
    if (!m || this.sending) return;
    this.p.markHandled(m, cx);
    this.close(cx);
  }

  // ---------- drawing ----------

  // A wide button whose text wraps (an option can be a sentence). A press picks it (again: unpicks it); Send
  // confirms, so a stray click never answers for the person.
  optionButton(i, text) {
    const t = theme();
    const id = `respond-opt-${i}`;
    const on = this.picked === text;
    const act = (cx) => { if (this.sending) return; this.picked = on ? null : text; cx.notify(); };
    return h_flex().id(id).w_full().min_w(0).gap(8).px(10).py(6).items_start().rounded(6).cursor_pointer()
      .border_1().border_color(on ? t.solid : t.accent).bg(on ? t.surface : t.raised)
      .when(on, (el) => el.border_2())
      .hover((s) => s.bg(t.surface))
      .when(this.sending, (el) => el.opacity(0.6))
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); PRESSED[id] = Date.now(); act(cx); })
      .on_click((_e, cx) => { cx.stop_propagation(); if (Date.now() - (PRESSED[id] ?? 0) > 3000) act(cx); })
      .child(div().w(18).flex_shrink_0().text_size(11).font_semibold().text_color(t.accent).child(on ? "●" : `${i + 1}.`))
      .child(div().flex_1().min_w(0).whitespace_normal().text_size(12).font_medium().text_color(t.foreground).child(text));
  }

  // New messages that reached the inbox while this drawer was open, above the scrolling content so they are always
  // seen: a needs-you item opens here (the current draft is kept), a message for the person goes back to the inbox.
  arrivals(root, m) {
    const t = theme();
    const fresh = arrivedSince(this.baseline ?? new Set(), this.p.visibleNeedsYou(), this.p.visibleForYou(), m.id);
    if (!fresh.length) return root;
    const SHOWN = 3;
    let box = v_flex().gap(4).px(10).py(6).flex_shrink_0().border_b_1().border_color(t.border).bg(t.raised)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).font_semibold().text_color(t.accent)
          .child(`${fresh.length} new while you were answering`))
        .child(this.p.button("respond-inbox", "Back to inbox", (cx) => this.close(cx), { tip: "Close the drawer and show the Messages list (your text is kept)" })));
    fresh.slice(0, SHOWN).forEach((f, i) => {
      const id = `respond-new-${i}`;
      const act = (cx) => (f.kind === "needs" ? this.open(f.m, cx) : this.close(cx));
      box = box.child(h_flex().id(id).gap(6).px(6).py(3).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.surface))
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); PRESSED[id] = Date.now(); act(cx); })
        .on_click((_e, cx) => { cx.stop_propagation(); if (Date.now() - (PRESSED[id] ?? 0) > 3000) act(cx); })
        .child(div().flex_shrink_0().text_color(f.kind === "needs" ? t.blocked : t.accent).child(f.kind === "needs" ? "!" : KIND_MARK[f.m.kind] ?? "·"))
        .child(div().flex_shrink_0().max_w(140).truncate().text_size(11).font_medium().child(senderText(f.m)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(oneLine(String(f.m.body ?? ""), 120)))
        .child(div().flex_shrink_0().text_size(10.5).text_color(t.dim).child(f.kind === "needs" ? "Respond" : "Open inbox")));
    });
    if (fresh.length > SHOWN) box = box.child(div().px(6).text_size(10.5).text_color(t.dim).child(`and ${fresh.length - SHOWN} more in the inbox`));
    return root.child(box);
  }

  entry(x, isThis) {
    const t = theme();
    return v_flex().w_full().min_w(0).gap(4).px(10).py(6).rounded(8).border_1()
      .border_color(isThis ? t.blocked : t.border).bg(isThis ? t.raised : t.surface)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_shrink_0().text_color(t.accent).child(x.subkind === "done" ? "✓" : KIND_MARK[x.kind] ?? "·"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().child(senderText(x)))
        .child(div().flex_shrink_0().text_size(11).text_color(t.dim).child(timeAgo(x.createdAt)))
        .child(this.p.button(`respond-copy-${x.id}`, "Copy", (cx) => this.p.copyText(x.body, cx), { tip: "Copy the whole message" })))
      .child(div().min_w(0).child(this.body(x)));
  }

  // The message text, selectable so a part of it can be copied with Ctrl+C / Cmd+C. Herdr's TextView draws the
  // markdown and owns the selection; while checking (no host) the panel's own renderer stands in.
  body(x) {
    const md = String(x.body ?? "");
    if (checking()) return renderMarkdown(md, {});
    return TextView.markdown(`respond-body-${x.id}`, md).selectable(true).text_size(12);
  }

  render() {
    const t = theme();
    const m = this.msg;
    let root = v_flex().id("respond-drawer").flex_1().w_full().min_h(0).bg(t.surface).text_color(t.foreground).text_size(12)
      .when(Boolean(this.focus), (el) => el.track_focus(this.focus))
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        // the first Esc leaves the text box, the next one closes
        if (this.typing) { this.typing = false; try { this.focus?.focus(); } catch { /* reloaded */ } cx.notify(); }
        else this.close(cx);
      });
    const still = this.p.visibleNeedsYou().some((x) => x.id === m.id);
    const target = agentTarget({ id: m.from?.machineId, name: m.from?.machine }, m.from?.terminal, this.p.me);
    const canShow = target !== null && herdrKnows(target, machines());
    const card = m.task ? this.p.board.cards.find((c) => c.task === m.task) : null;
    root = root.child(h_flex().gap(6).px(10).h(34).items_center().flex_shrink_0().border_b_1().border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().font_semibold().child(`${kindTitle(m)} #${m.short}`))
      .when(still && canRespond(m), (el) => el.child(this.p.button("respond-replied", "Mark replied", (cx) => this.markReplied(cx),
        this.sending ? { disabled: true, tip: "Sending…" }
          : { tip: "Answered elsewhere (for example in the agent's terminal): closes it without sending a reply; a waiting agent is told" })))
      .when(canShow, (el) => el.child(this.p.button("respond-show", "Show", (cx) => this.p.show(m, target, cx), { tip: "Show the agent in Herdr" })))
      .child(this.p.button("respond-close", "✕", (cx) => this.close(cx), { tip: "Close (Esc)" })));

    root = this.arrivals(root, m);
    let scroll = v_flex().id("respond-scroll").flex_1().min_h(0).gap(10).p(12).overflow_y_scrollbar();
    // who and where
    scroll = scroll.child(v_flex().gap(3)
      .child(div().text_size(11).font_semibold().text_color(t.muted).child("From"))
      .child(div().whitespace_normal().text_size(12).child(senderText(m)))
      .when(Boolean(addressOf(m)), (el) => el.child(div().text_size(11).text_color(t.dim).child(`address ${addressOf(m)}`)))
      .child(div().text_size(11).text_color(t.dim).child(`${m.to ? `to ${m.to} · ` : ""}${timeAgo(m.createdAt)}`)));
    if (m.task) {
      const url = /^https?:\/\//.test(card?.url ?? "") ? card.url : null;
      scroll = scroll.child(v_flex().gap(3)
        .child(div().text_size(11).font_semibold().text_color(t.muted).child("Task"))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).whitespace_normal().text_size(12).child(card?.title ? `${m.task} ${card.title}` : m.task))
          .when(Boolean(url), (el) => el.child(this.p.button("respond-issue", "↗", (cx) => cx.open_url(url), { tip: "Open the issue on GitHub" })))));
    }
    if (!still && (m.kind === "question" || m.kind === "request")) {
      scroll = scroll.child(div().px(10).py(6).rounded(6).bg(t.raised).text_size(11.5).text_color(t.ansi3 ?? t.dim)
        .child("No longer waiting on you: answered or dismissed meanwhile. A reply is still sent."));
    }
    // the message itself, whole
    scroll = scroll.child(v_flex().gap(4)
      .child(div().text_size(11).font_semibold().text_color(t.muted).child(kindTitle(m)))
      .child(this.entry(m, true)));

    // options, then the free text
    const options = optionsOf(m);
    if (options.length) {
      let opts = v_flex().gap(6)
        .child(div().text_size(11).font_semibold().text_color(t.muted).child("Proposed answers"));
      options.forEach((o, i) => { opts = opts.child(this.optionButton(i, o)); });
      scroll = scroll.child(opts);
    }
    scroll = scroll.child(this.textBox(options.length > 0));
    if (this.error) scroll = scroll.child(div().whitespace_normal().text_size(11.5).text_color(t.blocked).child(oneLine(this.error, 300)));

    // the thread so far
    const { shown, earlier } = threadOf(m, this.history, this.showAll ? Infinity : undefined);
    if (shown.length > 1 || this.loading) {
      scroll = scroll.child(div().pt(6).text_size(11).font_semibold().text_color(t.muted).child(this.loading && !this.history.length ? "Thread (loading…)" : "Thread so far"));
      if (earlier > 0) scroll = scroll.child(h_flex().child(this.p.button("respond-earlier", `Show ${earlier} earlier`, (cx) => { this.showAll = true; cx.notify(); })));
      for (const x of shown) scroll = scroll.child(this.entry(x, x.id === m.id));
    }
    return root.child(scroll);
  }

  textBox(hasOptions) {
    const t = theme();
    const label = hasOptions ? (this.picked ? "Add a note (optional)" : "Or write something else") : "Answer";
    if (checking() || !this.text) return div().text_size(11.5).text_color(t.dim).child("Answer box");
    return v_flex().gap(6)
      .child(div().text_size(11).font_semibold().text_color(t.muted).child(label))
      .child(Textarea.new(this.text).h(96).px(8).py(6).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground))
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(10.5).text_color(t.dim).child(sendHint(this.msg, this.picked)))
        .child(this.p.button("respond-send", this.sending ? "Sending…" : "Send", (cx) => this.send(cx),
          composeReply(this.picked, this.text.value()) && !this.sending
            ? { primary: true }
            : { primary: true, disabled: true, tip: hasOptions ? "Pick an answer or write one" : "Write an answer first" })));
  }
}
