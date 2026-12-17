// One card, drawn the same way in the side panel and in the kanban. `view` is the BoardView that owns the state
// (open form, inflight actions) and the actions; the card only reads it and calls its methods.
import { div } from "gpui-kit";
import { v_flex, h_flex, Input } from "gpui-base";
import { dismissArgs } from "./respond.js";
import { oneLine } from "./seen.js";
import { questionFor, cardLine, cardActions, agentTarget, herdrKnows, repoColor, metaLine, statusLines, targetTag, priorityColor, cardLabels, labelStyle, isLightTheme, assigneeAvatars, sinceText, subIssueProgress, isClosed } from "./board.js";
import { theme, machines } from "herdr";

// The theme color for a key from board.js; a key the theme lacks falls back to dim.
export const themed = (t, key) => t[key] ?? t.dim;

// The card's labels as pills: a dot in the GitHub color on a faint fill of it; at most 3, then "+N".
function labelRow(t, { shown, more }) {
  const light = isLightTheme(t);
  const pill = (l) => {
    const s = labelStyle(l.color, light, t.background);
    return h_flex().h(18).px(6).gap(4).items_center().flex_shrink_0().rounded(9).bg(s.bg)
      .child(div().w(7).h(7).flex_shrink_0().rounded(4).bg(s.dot).when(s.ring, (el) => el.border_1().border_color(t.dim)))
      .child(div().max_w(140).truncate().text_size(11).font_medium().text_color(t.foreground).child(l.name));
  };
  return h_flex().gap(4).flex_wrap().pt(2)
    .children(shown.map(pill))
    .when(more > 0, (el) => el.child(h_flex().h(18).items_center().child(div().text_size(11).text_color(t.dim).child(`+${more}`))));
}

// The card's bottom row: the meta line at the left; at the right the time in the column ("⟶ 3d"), the sub-issue
// progress ("2/5" and a 40 px bar) and up to 3 assignee circles with initials, then "+N".
function footerRow(t, card, meta) {
  const since = sinceText(card.colSince);
  const sub = subIssueProgress(card);
  const { shown, more } = assigneeAvatars(card, 3);
  if (!meta && !since && !sub && shown.length === 0) return null;
  const avatar = (a) => div().w(18).h(18).flex_shrink_0().rounded(9).bg(themed(t, a.color)).border_1().border_color(t.raised)
    .flex().items_center().justify_center()
    .child(div().text_size(9).font_semibold().text_color(t.background).child(a.text));
  return h_flex().gap(8).items_center()
    .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(meta))
    .when(Boolean(since), (el) => el.child(div().flex_shrink_0().text_size(11).text_color(t.dim).child(`⟶ ${since}`)))
    .when(Boolean(sub), (el) => el.child(h_flex().gap(4).items_center().flex_shrink_0()
      .child(div().text_size(11).text_color(t.dim).child(sub.text))
      .child(div().w(40).h(4).rounded(2).bg(t.border).overflow_hidden().child(div().w(Math.round(40 * sub.fraction)).h(4).bg(t.done)))))
    .when(shown.length > 0, (el) => el.child(h_flex().gap(2).items_center().flex_shrink_0()
      .children(shown.map(avatar))
      .when(more > 0, (e) => e.child(div().text_size(10.5).text_color(t.dim).child(`+${more}`)))));
}

// The card's action buttons (the card and the issue drawer draw the same ones). `idPrefix` keeps element ids unique
// when the card and the drawer are on screen together; `except` leaves actions out.
export function cardButtons(view, card, { idPrefix = "", except = [] } = {}) {
  const p = view.panel;
  const q = questionFor(card, p.visibleNeedsYou());
  const key = `b-${card.task}`;
  const replyOpen = p.replyTo?.key === key;
  const btn = (id, text, action, opts) => p.button(`${idPrefix}${id}-${key}`, text, action, opts);
  const target = agentTarget(card.machine, card.terminal, p.me);
  const known = target ? herdrKnows(target, machines()) : true;
  return cardActions(card, q).filter((a) => !except.includes(a)).map((a) => {
    if (a === "reply") return btn("reply", "Reply…", (cx) => view.openReply(card, cx));
    if (a === "replied") return btn("replied", "Mark replied", (cx) => view.act("mark replied", dismissArgs(p.asArgs(), q), card.task, cx, () => p.dismissedMsgs.add(q.id)),
      { tip: "Answered elsewhere (for example in the agent's terminal): closes the question without a reply; the agent is told" });
    if (a === "show" && target && known) return btn("show", "Show", (cx) => view.show(card, target, cx), { tip: "Show the agent in Herdr" });
    if (a === "archive") return btn("archive", "Archive", (cx) => view.act("archive", ["archive", ...p.asArgs(), "--", card.task], card.task, cx));
    if (a === "open" && /^https?:\/\//.test(card.url ?? "")) return btn("open", "↗", (cx) => cx.open_url(card.url), { tip: "Open on GitHub" });
    if (a === "start") return btn("start", "Start…", (cx) => view.openStart(card, cx));
    if (a === "approve") return btn("approve", "Approve…", (cx) => view.openApprove(card, cx));
    return null;
  }).filter(Boolean);
}

export function renderCard(view, card) {
  const p = view.panel;
  const t = theme();
  const q = questionFor(card, p.visibleNeedsYou());
  const key = `b-${card.task}`;
  const replyOpen = p.replyTo?.key === key;
  const needsYou = card.column === "needs_you";
  const stripe = themed(t, repoColor(card.repo));
  const target = agentTarget(card.machine, card.terminal, p.me);
  const known = target ? herdrKnows(target, machines()) : true;
  const buttons = cardButtons(view, card);
  const prio = priorityColor(card.priority);
  const lineColor = needsYou ? t.blocked : card.warning ? t.ansi3 : t.muted;
  const status = statusLines(card);
  const tag = targetTag(card);
  const meta = metaLine(card);
  const labels = cardLabels(card, 3);
  const closed = isClosed(card);
  const footer = footerRow(t, card, meta);
  // a press on the title or the empty area opens the issue drawer; the buttons and forms below stay clear of it
  const head = v_flex().id(`open-${key}`).gap(3).cursor_pointer()
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); view.openIssue(card, cx); })
    .child(h_flex().gap(6).items_center()
      .when(closed, (el) => el.child(div().text_color(t.done).text_size(11.5).font_semibold().flex_shrink_0().child("✓")))
      .child(div().text_color(stripe).text_size(11.5).font_semibold().flex_shrink_0().child(card.number != null ? `#${card.number}` : card.task))
      .child(div().flex_1().truncate().text_size(12).font_medium().when(closed, (el) => el.text_color(t.muted)).child(card.title ?? ""))
      .when(Boolean(prio), (el) => el.child(div().text_size(11).text_color(themed(t, prio)).flex_shrink_0().child(card.priority)))
      .when(Boolean(card.size), (el) => el.child(div().text_size(11).text_color(t.dim).flex_shrink_0().child(card.size))))
    .when(Boolean(footer), (el) => el.child(footer))
    .when(labels.shown.length > 0, (el) => el.child(labelRow(t, labels)))
    .child(div().text_size(12).text_color(lineColor).child(oneLine(cardLine(card, q, known))))
    .children(status.map((l, i) => div().text_size(11.5).text_color(i === 0 ? t.foreground : i === 2 && l.startsWith("→") ? t.accent : t.muted).child(l)))
    .when(Boolean(tag), (el) => el.child(div().self_start().px(6).py(1).rounded(8).border_1().border_color(themed(t, tag.color))
      .text_size(10.5).text_color(themed(t, tag.color)).child(tag.label)));
  // while the drawer shows this card its forms are drawn there, not twice
  const formsHere = view.drawer?.task !== card.task;
  const body = v_flex().flex_1().min_w(0).gap(3).py(6).px(8)
    .child(head)
    .when(buttons.length > 0, (el) => el.child(h_flex().gap(6).pt(2).children(buttons)))
    .when(formsHere && view.form?.card?.task === card.task && view.form.type === "start", (el) => el.child(view.startForm(card)))
    .when(formsHere && view.form?.card?.task === card.task && view.form.type === "approve", (el) => el.child(view.approveForm(card)))
    .when(formsHere && replyOpen, (el) => el.child(h_flex().gap(6).pt(4).items_center()
      .child(div().flex_1().child(Input.new(p.replyInput()).h(28).px(8).rounded(6).border_1().border_color(t.accent).bg(t.background).text_size(12).text_color(t.foreground)))
      .child(p.button(`send-${key}`, p.replySending ? "Sending…" : "Send", (cx) => p.sendReply(cx), p.replySending ? { primary: true, disabled: true } : { primary: true }))));
  return h_flex().id(`row-${key}`).items_stretch().rounded(8).overflow_hidden().bg(t.surface).border_1()
    .border_color(view.drawer?.task === card.task ? t.accent : needsYou ? t.blocked : t.border)
    .child(div().w(3).flex_shrink_0().bg(stripe))
    .child(body);
}

// A group in the side panel: a bordered box whose header (arrow, color dot, title, count) folds it.
// `extra` is an optional element at the right of the header; `rows` are drawn only while open.
export function renderGroup({ id, title, count = null, color = null, folded = false, onToggle, extra = null, rows, empty = "nothing" }) {
  const t = theme();
  const head = h_flex().id(`grp-${id}`).h(30).px(8).gap(6).items_center().cursor_pointer()
    .hover((s) => s.bg(t.surface))
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); onToggle(cx); })
    .child(div().w(10).flex_shrink_0().text_size(10).text_color(t.dim).child(folded ? "▸" : "▾"))
    .child(div().w(8).h(8).flex_shrink_0().rounded(4).bg(color ?? t.dim))
    .child(div().flex_1().truncate().text_size(11).font_semibold().child(title))
    .when(count !== null, (el) => el.child(div().flex_shrink_0().px(6).rounded(8).bg(t.surface).text_size(10.5).text_color(t.dim).child(String(count))))
    .when(Boolean(extra), (el) => el.child(extra));
  return v_flex().id(`group-${id}`).mx(8).mt(8).rounded(8).border_1().border_color(t.border).bg(t.raised).overflow_hidden()
    .child(head)
    .when(!folded, (el) => el.child(v_flex().gap(6).px(6).pb(6)
      .children(rows.length ? rows : [div().px(4).pb(2).text_size(11.5).text_color(t.dim).child(empty)])));
}
