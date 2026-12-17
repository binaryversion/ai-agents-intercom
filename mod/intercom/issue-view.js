// The issue drawer: a GitHub-style view of one card's issue (description, comments, timeline) with the card's
// actions and a comment box. In the kanban tab it is a pane on the right; in the side panel it replaces the list.
// Data: `intercom issue --json` (the server reads GitHub and keeps each issue for 60 s); comments go through
// `intercom comment`. Nothing here runs a command while rendering.
import { div } from "gpui-kit";
import { v_flex, h_flex, Input, TextareaState, Textarea } from "gpui-base";
import { oneLine } from "./seen.js";
import { REPO_COLORS, timeAgo, dateText, initials, statePill, labelStyle, isLightTheme, NEEDS_YOU_LABEL, columnTitle, eventRow, pendingComments, propertyRows } from "./board.js";
import { cardButtons, themed } from "./card-view.js";
import { renderMarkdown, renderInline } from "./markdown-view.js";
import { theme, checking, exec, writeTextFile } from "herdr";

export const DRAWER_WIDTH = 480;
export const REFRESH_MS = 45000; // shorter than the server's 60 s cache, so every refresh sees something new
export const LONG_BODY = 3000;    // a body longer than this is cut behind "Show more"
export const RECENT_ENTRIES = 30; // timeline entries shown until "Show N earlier"
const SETTLE_MS = [3000, 8000]; // fetches after a comment was sent: the outbox needs a moment to post it

const hash = (s) => [...String(s ?? "")].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

// One label as a pill, drawn like the cards' label pills: a dot in the label's GitHub color on a faint fill of it.
// The only place the drawer draws labels.
export function labelPill(label) {
  const t = theme();
  const s = labelStyle(label?.color, isLightTheme(t), t.background);
  return h_flex().h(18).px(6).gap(4).items_center().flex_shrink_0().rounded(9).bg(s.bg)
    .child(div().w(7).h(7).flex_shrink_0().rounded(4).bg(s.dot).when(s.ring, (el) => el.border_1().border_color(t.dim)))
    .child(div().max_w(140).truncate().text_size(11).font_medium().text_color(t.foreground).child(label?.name ?? ""));
}

function avatar(login, size = 20) {
  const t = theme();
  return h_flex().w(size).h(size).flex_shrink_0().rounded(size / 2).bg(themed(t, REPO_COLORS[hash(login) % REPO_COLORS.length]))
    .items_center().justify_center().text_size(size * 0.42).font_semibold().text_color(t.background)
    .child(initials(login));
}

export class IssueDrawer {
  constructor(view) {
    this.view = view;       // the BoardView
    this.task = null;       // the card whose issue is open
    this.issue = null;      // the last good `intercom issue --json` answer for this.task
    this.error = null;
    this.loading = false;
    this.seq = 0;           // fetches in flight are dropped when a newer one started or the drawer moved
    this.pending = [];      // comments sent from here that GitHub does not list yet: { text, at }
    this.sending = false;
    this.copiedAt = 0;
    this.comment = null;    // TextareaState, made by makeInputs()
    this.focus = null;
    this.typing = false;    // the comment box has the keyboard: Esc is for it, not for the drawer
    this.drafts = new Map(); // task -> unsent comment text, kept while the drawer is closed or on another card
    this.tries = null;      // { text, id } of the last Comment press: the same text keeps its id when retried
    this.timers = [];       // the after-comment refresh timers
    this.expanded = new Set(); // "Show more" bodies of this card, by key
    this.showAll = false;   // the whole timeline, not only the newest RECENT_ENTRIES
  }

  // called from the panel's init (state objects are refused during render, and missing in `herdr-app check`)
  makeInputs(cx) {
    if (this.comment) return;
    this.comment = TextareaState.new({ value: "", placeholder: "Leave a comment", rows: 4 });
    this.comment.on("focus", () => { this.typing = true; });
    this.comment.on("blur", () => { this.typing = false; });
    this.focus = cx.focus_handle();
  }

  // Saves the comment box's text for the card shown (so closing the drawer does not lose it).
  stash() {
    if (!this.task || !this.comment) return;
    const text = this.comment.value();
    if (text.trim()) this.drafts.set(this.task, text); else this.drafts.delete(this.task);
  }

  cancelTimers() {
    for (const t of this.timers) { try { t.cancel(); } catch { /* already done */ } }
    this.timers = [];
  }

  get p() { return this.view.panel; }

  open(card, cx) {
    if (this.task === card.task) { this.fetch(cx); return; }
    this.stash();
    this.cancelTimers();
    this.task = card.task;
    this.issue = null;
    this.error = null;
    this.pending = [];
    this.expanded = new Set();
    this.showAll = false;
    this.typing = false;
    this.comment?.set_value(this.drafts.get(card.task) ?? "");
    this.fetch(cx);
    try { this.focus?.focus(); } catch { /* not drawn yet: taken again below */ }
    // the handle only takes the keyboard once the drawer is drawn: ask again after the first frame
    const task = this.task;
    cx.timer.after(50, () => {
      try { if (this.task === task && !this.typing) this.focus?.focus(); } catch { /* reloaded */ }
    });
    cx.notify();
  }

  close(cx) {
    this.stash();
    this.cancelTimers();
    this.task = null;
    this.issue = null;
    this.typing = false;
    this.seq++;
    try { this.view.keys?.focus(); } catch { /* the board takes the keyboard back on the next click */ }
    cx.notify();
  }

  // The card is gone from the board (archived, or no longer yours): nothing to show.
  prune(cards) {
    if (this.task && !cards.some((c) => c.task === this.task)) { this.stash(); this.cancelTimers(); this.task = null; this.issue = null; this.seq++; }
  }

  card() { return this.view.cards.find((c) => c.task === this.task) ?? null; }

  fetch(cx) {
    const task = this.task;
    if (!task) return;
    const seq = ++this.seq;
    this.loading = true;
    cx.spawn(async (cx) => {
      const r = await this.p.cli(["issue", "--json", ...this.p.asArgs(), "--", task]);
      if (seq !== this.seq || task !== this.task) return; // a newer fetch or another card
      this.loading = false;
      if (!r.ok) this.error = r.err;
      else {
        try {
          this.issue = JSON.parse(r.out);
          this.error = null;
          this.pending = pendingComments(this.pending, this.issue.timeline ?? []);
        } catch { this.error = "issue: unreadable output"; }
      }
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
    });
  }

  // every REFRESH_MS while open (the panel's timer)
  tick(cx) {
    if (this.task && !this.loading) this.fetch(cx);
  }

  // Posts the comment box's text. The text goes to the CLI through a private temporary file (a long comment does
  // not fit in an argument), with one id per press so a repeated press of the same text is one comment.
  send(cx) {
    const text = this.comment?.value().trim();
    const task = this.task;
    if (!text || !task || this.sending) return;
    this.sending = true;
    const id = this.tries?.text === text ? this.tries.id : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    this.tries = { text, id };
    cx.spawn(async (cx) => {
      let dir = null;
      let r;
      try {
        // a private directory (mode 0700) holds the file: writeTextFile may replace a file with one of default mode
        const made = await exec("sh", ["-c", 'mktemp -d "${TMPDIR:-/tmp}/intercom-comment.XXXXXX"']);
        dir = made.stdout.trim().split("\n")[0];
        if (made.code !== 0 || !dir) throw new Error("cannot make a temporary directory");
        const file = `${dir}/comment.txt`;
        await writeTextFile(file, text, null);
        r = await this.p.cli(["comment", ...this.p.asArgs(), "--client-id", id, "--file", file, "--", task]);
      } catch (e) {
        r = { ok: false, err: oneLine(e?.message ?? e, 300) };
      } finally {
        if (dir) { try { await exec("rm", ["-rf", dir]); } catch { /* a temp directory is left behind */ } }
      }
      this.sending = false;
      if (r.ok) {
        this.tries = null;
        if (this.task === task) {
          // keep what was typed meanwhile
          if (this.comment.value().trim() === text) this.comment.set_value("");
          this.pending.push({ text, at: Date.now() });
          this.error = null;
          // the server posts it through its outbox: look again shortly
          for (const ms of SETTLE_MS) {
            this.timers.push(cx.timer.after(ms, (cx) => { try { if (this.task === task) this.fetch(cx); } catch { /* reloaded */ } }));
          }
        } else this.drafts.delete(task);
      } else this.view.actionError = `comment failed: ${r.err}`;
      try { cx.notify(); } catch { /* the view was reloaded meanwhile */ }
    });
    cx.notify();
  }

  copyLink(url, cx) {
    cx.write_to_clipboard(url);
    this.copiedAt = Date.now();
    cx.notify();
    cx.timer.after(2000, (cx) => { try { cx.notify(); } catch { /* reloaded */ } });
  }

  // ---------- drawing ----------

  box(login, what, at, body, { dim = false } = {}) {
    const t = theme();
    return v_flex().w_full().min_w(0).rounded(8).border_1().border_color(t.border).bg(t.raised).overflow_hidden()
      .child(h_flex().gap(8).px(10).py(6).items_center().bg(t.surface).border_b_1().border_color(t.border)
        .child(avatar(login ?? "?"))
        .child(div().text_size(12).font_semibold().child(login ?? "someone"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`${what}${at ? ` ${timeAgo(at)}` : ""}`)))
      .child(div().p(10).opacity(dim ? 0.6 : 1).child(body));
  }

  eventLine(e, repo) {
    const t = theme();
    const r = eventRow(e, repo);
    const nodes = [{ t: "strong", children: [{ t: "text", text: r.actor }] }, { t: "text", text: " " }];
    for (const s of r.segments) {
      if (s.label) nodes.push({ t: "element", build: () => labelPill(s.label) });
      else if (s.url) nodes.push({ t: "link", url: s.url, children: [{ t: "text", text: s.text }] });
      else nodes.push({ t: "text", text: s.text });
    }
    nodes.push({ t: "text", text: ` ${timeAgo(e.at)}` });
    return h_flex().w_full().min_w(0).gap(8).px(4).items_start()
      .child(div().w(20).flex_shrink_0().text_size(12).text_color(themed(t, r.color)).child(r.glyph))
      .child(div().flex_1().min_w(0).child(renderInline(nodes, { repo, size: 11.5, color: t.muted })));
  }

  // A markdown body; one longer than LONG_BODY is cut (the element tree is rebuilt on every render) behind "Show more".
  markdown(key, text, repo) {
    const t = theme();
    const body = String(text ?? "");
    if (body.length <= LONG_BODY || this.expanded.has(key)) return renderMarkdown(body, { repo });
    const cutAt = body.lastIndexOf("\n", LONG_BODY);
    const head = body.slice(0, cutAt > LONG_BODY / 2 ? cutAt : LONG_BODY);
    return v_flex().gap(8).min_w(0)
      .child(renderMarkdown(head, { repo }))
      .child(h_flex().gap(8).items_center()
        .child(this.p.button(`issue-more-${key}`, "Show more", (cx) => { this.expanded.add(key); cx.notify(); }))
        .child(div().text_size(11).text_color(t.dim).child(`${body.length - head.length} more characters`)));
  }

  property(name, value) {
    const t = theme();
    return h_flex().gap(8).items_start()
      .child(div().w(70).flex_shrink_0().text_size(11).text_color(t.dim).child(name))
      .child(div().flex_1().min_w(0).text_size(11.5).child(value));
  }

  properties(card, issue) {
    const t = theme();
    const rows = [];
    if (issue.assignees.length) {
      rows.push(this.property("Assignees", h_flex().flex_wrap().gap(8).children(issue.assignees.map((a) =>
        h_flex().gap(5).items_center().child(avatar(a, 18)).child(div().text_size(11.5).child(a))))));
    }
    // the needs-you label is intercom's own marker: the cards leave it out, and so does the drawer
    const labels = issue.labels.filter((l) => String(l.name).toLowerCase() !== NEEDS_YOU_LABEL);
    if (labels.length) rows.push(this.property("Labels", h_flex().flex_wrap().gap(5).children(labels.map(labelPill))));
    for (const [name, value] of propertyRows(card)) rows.push(this.property(name, value));
    if (!rows.length) return null;
    return v_flex().gap(5).p(10).rounded(8).border_1().border_color(t.border).bg(t.raised).children(rows);
  }

  // The drawer's top bar: ← Back on the left (side panel); Open on GitHub, Copy link and ✕ (kanban) on the right.
  bar(layout, url) {
    const t = theme();
    const b = (id, text, action, opts) => this.p.button(`issue-${id}`, text, action, opts);
    const copied = Date.now() - this.copiedAt < 2000;
    return h_flex().gap(6).px(10).h(34).items_center().flex_shrink_0().border_b_1().border_color(t.border)
      .when(layout === "panel", (el) => el.child(b("back", "← Back", (cx) => this.close(cx), { tip: "Back to the list (Esc)" })))
      .child(div().flex_1())
      .when(Boolean(url), (el) => el.child(b("github", "Open on GitHub", (cx) => cx.open_url(url))))
      .when(Boolean(url), (el) => el.child(b("copy", copied ? "Copied" : "Copy link", (cx) => this.copyLink(url, cx))))
      .when(layout === "kanban", (el) => el.child(b("close", "✕", (cx) => this.close(cx), { tip: "Close (Esc)" })));
  }

  // layout: "kanban" (a 480 px pane) or "panel" (fills the side panel)
  render(layout) {
    const t = theme();
    const card = this.card();
    const issue = this.issue;
    const url = card?.url ?? (issue ? `https://github.com/${issue.repo}/issues/${issue.number}` : null);
    let root = v_flex().id("issue-drawer").min_h(0).bg(t.surface).text_color(t.foreground).text_size(12)
      .when(layout === "kanban", (el) => el.w(DRAWER_WIDTH).h_full().flex_shrink_0().border_l_1().border_color(t.border))
      .when(layout === "panel", (el) => el.flex_1().w_full())
      .when(Boolean(this.focus), (el) => el.track_focus(this.focus))
      .on_key_down((e, cx) => { if (e.key === "escape" && !this.typing) { cx.stop_propagation(); this.close(cx); } });
    root = root.child(this.bar(layout, url));
    let scroll = v_flex().id("issue-scroll").flex_1().min_h(0).gap(10).p(12).overflow_y_scrollbar();
    if (!card) return root.child(scroll.child(div().text_color(t.dim).child("This card is no longer on your board.")));
    const state = issue ? statePill(issue) : null;
    scroll = scroll
      .child(h_flex().gap(8).items_start()
        .child(div().flex_1().min_w(0).text_size(16).font_semibold().child(`${card.number != null ? `#${card.number} ` : ""}${issue?.title ?? card.title ?? ""}`)))
      .child(h_flex().gap(8).items_center().flex_wrap()
        .when(Boolean(state), (el) => el.child(div().px(8).py(2).rounded(10).bg(themed(t, state.color)).text_size(11.5).font_semibold().text_color(t.background).child(state.label)))
        .when(Boolean(issue), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(`opened by ${issue.author ?? "someone"} on ${dateText(issue.createdAt)}`))))
      .child(div().text_size(11.5).text_color(t.dim).child(`${columnTitle(card)}${card.status ? ` · GitHub Status: ${card.status}` : ""}`));
    if (this.error) {
      scroll = scroll.child(h_flex().gap(8).items_center().child(div().flex_1().min_w(0).text_size(11.5).text_color(t.blocked).child(`issue: ${oneLine(this.error, 300)}`))
        .child(this.p.button("issue-retry", "Retry", (cx) => this.fetch(cx))));
    }
    // the card's actions, and the form one of them opened (drawn here, not on the card, while the drawer shows it)
    const buttons = cardButtons(this.view, card, { idPrefix: "d-", except: ["open"] });
    const v = this.view;
    const key = `b-${card.task}`;
    scroll = scroll
      .when(buttons.length > 0, (el) => el.child(h_flex().gap(6).flex_wrap().children(buttons)))
      .when(v.form?.card?.task === card.task && v.form.type === "start", (el) => el.child(v.startForm(card)))
      .when(v.form?.card?.task === card.task && v.form.type === "approve", (el) => el.child(v.approveForm(card)))
      .when(this.p.replyTo?.key === key, (el) => el.child(h_flex().gap(6).items_center()
        .child(div().flex_1().child(Input.new(this.p.replyInput()).h(28).px(8).rounded(6).border_1().border_color(t.accent).bg(t.background).text_size(12).text_color(t.foreground)))
        .child(this.p.button(`d-send-${key}`, this.p.replySending ? "Sending…" : "Send", (cx) => this.p.sendReply(cx), this.p.replySending ? { primary: true, disabled: true } : { primary: true }))));
    if (!issue) {
      if (!this.error) scroll = scroll.child(div().text_color(t.dim).child(this.loading ? "Loading the issue from GitHub…" : ""));
      return root.child(scroll);
    }
    const props = this.properties(card, issue);
    if (props) scroll = scroll.child(props);
    const repo = issue.repo;
    scroll = scroll.child(this.box(issue.author, "opened this", issue.createdAt, this.markdown("body", issue.body, repo)));
    const all = issue.timeline ?? [];
    const from = this.showAll ? 0 : Math.max(0, all.length - RECENT_ENTRIES);
    if (issue.truncated) {
      scroll = scroll.child(h_flex().px(4).child(this.p.button("issue-older", "Older entries on GitHub ↗", (cx) => cx.open_url(url), { tip: "Only the newest 300 entries are shown here" })));
    }
    if (from > 0) {
      scroll = scroll.child(h_flex().px(4).child(this.p.button("issue-earlier", `Show ${from} earlier`, (cx) => { this.showAll = true; cx.notify(); })));
    }
    const seen = new Map();
    for (let i = 0; i < all.length; i++) {
      const e = all[i];
      // "Show more" state is kept by the entry (time, author, and which of equal ones), not by its place in the list
      const id = `${e.at}|${e.actor}`;
      const nth = seen.get(id) ?? 0;
      seen.set(id, nth + 1);
      if (i < from) continue;
      scroll = e.kind === "comment"
        ? scroll.child(this.box(e.actor, "commented", e.at, this.markdown(`c|${id}|${nth}`, e.body, repo)))
        : scroll.child(this.eventLine(e, repo));
    }
    for (const c of this.pending) {
      scroll = scroll.child(this.box(this.p.login, "sending…", null, this.markdown(`p${c.at}`, c.text, repo), { dim: true }));
    }
    scroll = scroll.child(this.commentBox());
    return root.child(scroll);
  }

  commentBox() {
    const t = theme();
    if (checking() || !this.comment) return div().text_size(11.5).text_color(t.dim).child("Comment box");
    return v_flex().gap(6).pt(4)
      .child(div().text_size(11).font_semibold().text_color(t.muted).child("Comment"))
      .child(Textarea.new(this.comment).h(96).px(8).py(6).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground))
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(10.5).text_color(t.dim).child("Posted to GitHub as you, marked “via intercom”"))
        .child(this.p.button("issue-comment", this.sending ? "Sending…" : "Comment", (cx) => this.send(cx), { primary: true })));
  }
}
