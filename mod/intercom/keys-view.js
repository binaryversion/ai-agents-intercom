// Keyboard navigation of the board (kanban tab and side panel Board view): a selection highlight that moves
// between cards (or table rows), and keys for the selected card. The root element of the board tracks a focus handle, and key
// events from anything inside it arrive at its on_key_down: while a text box has the keyboard they are ignored
// (typing flags set by the boxes' focus and blur events).
import { div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { moveSelection, cardActions, questionFor, KANBAN_COLUMNS } from "./board.js";
import { makeMenuInput, closeMenu } from "./filters-view.js";
import { setTableMode } from "./table-view.js";
import { theme } from "herdr";

export const KEY_HELP = [
  ["↑ ↓ ← →  j k h l", "Move the selection"],
  ["Enter  o", "Open the issue"],
  ["Esc", "Close the issue, menu or form"],
  ["Shift+T", "Switch between board and table"],
  ["/", "Focus the text filter"],
  ["g", "Open on GitHub"],
  ["a", "Approve…"],
  ["s", "Start…"],
  ["r", "Reply…"],
  ["?", "Show or hide this help"],
];

// Called from the panel's init (state objects are refused during render).
export function makeNavInputs(view, cx) {
  makeMenuInput(view);
  view.keys = cx.focus_handle();
  // kanban columns scroll to the selection; the side panel list is one scroll area and is not moved
  if (view.panel.kanban) for (const key of [...KANBAN_COLUMNS.map((c) => c[0]), "table"]) view.scrolls[key] = ScrollHandle.new();
  const watch = (state, name) => {
    if (!state) return;
    state.on("focus", () => { view.typing.add(name); });
    state.on("blur", () => { view.typing.delete(name); });
  };
  watch(view.filterInput, "filter");
  watch(view.menuSearch, "menu");
  watch(view.panel.reply, "reply");
  watch(view.model, "model");
  watch(view.effort, "effort");
  try { view.keys.focus(); } catch { /* not drawn yet: a click on the board takes the keyboard */ }
}

// Wraps the board's root element: takes the keyboard on a press that no input claimed, and routes keys.
export function keyRoot(view, root) {
  if (!view.keys) return root;
  return root.track_focus(view.keys)
    .on_key_down((e, cx) => onKey(view, e, cx))
    .on_mouse_down("left", (_e, cx) => {
      // an input that was pressed takes the keyboard itself: look again after it had the chance
      cx.timer.after(40, (cx) => {
        // also while the drawer is open: the board's Esc closes it, so the keyboard is never left with nobody
        try { if (!typingNow(view) && !view.drawer.typing) view.keys.focus(); } catch { /* reloaded */ }
      });
    });
}

// A card wrapped for the selection highlight: a 1 px ring in the accent color around the selected card.
export function selectable(view, card, el) {
  const t = theme();
  return div().id(`sel-${card.task}`).p(1).rounded(9).when(view.sel === card.task, (d) => d.bg(t.accent)).child(el);
}

export function helpPanel(view) {
  if (!view.help) return null;
  const t = theme();
  return v_flex().id("keys-help").gap(3).p(10).rounded(8).border_1().border_color(t.border).bg(t.raised).max_w(360)
    .child(div().text_size(11).font_semibold().text_color(t.muted).child("Keys"))
    .children(KEY_HELP.filter(([k]) => view.panel.kanban || k !== "Shift+T").map(([k, what]) => h_flex().gap(10)
      .child(div().w(130).flex_shrink_0().text_size(11.5).font_semibold().child(k))
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.dim).child(what))));
}

// The selected card, only if it is drawn now (not hidden by a filter, a column limit or a fold); else no selection.
function selectedCard(view) {
  if (!view.sel) return null;
  for (const c of view.navColumns()) {
    const card = c.cards.find((x) => x.task === view.sel);
    if (card) return card;
  }
  view.sel = null;
  return null;
}

function moveTo(view, key) {
  const cols = view.navColumns();
  let ids = cols.map((c) => c.cards.map((x) => x.task));
  // the side panel is one vertical list: up and down run through all groups, left and right jump between them
  const vertical = ["up", "down", "j", "k"].includes(key);
  if (!view.panel.kanban && vertical) ids = [ids.flat()];
  const next = moveSelection(ids, view.sel, key);
  view.sel = next;
  const col = view.panel.kanban ? cols.find((c) => c.cards.some((x) => x.task === next)) : null;
  const h = col && view.scrolls[col.key];
  if (h) { try { h.scroll_to_item(col.cards.findIndex((x) => x.task === next)); } catch { /* not attached yet */ } }
}

// Whether a text box has the keyboard; a flag whose box is not drawn any more is dropped.
function typingNow(view) {
  if (!view.panel.replyTo) view.typing.delete("reply");
  if (!view.menu) view.typing.delete("menu");
  if (!view.form) { view.typing.delete("model"); view.typing.delete("effort"); }
  return view.typing.size > 0;
}

const ARROWS = { up: "up", arrowup: "up", down: "down", arrowdown: "down", left: "left", arrowleft: "left", right: "right", arrowright: "right" };

export function onKey(view, e, cx) {
  const p = view.panel;
  const m = e.modifiers ?? {};
  if (view.drawer.typing) return; // the comment box has the keyboard
  const name = String(e.key ?? "").toLowerCase();
  if (name === "escape") {
    // typing: only leave the box. Else the open menu, help, form, reply box, then the drawer.
    if (!typingNow(view)) {
      if (view.menu) closeMenu(view);
      else if (view.help) view.help = false;
      else if (view.form) view.form = null;
      else if (p.replyTo) p.replyTo = null;
      else if (view.drawer.task) view.drawer.close(cx);
    }
    view.typing.clear();
    try { view.keys.focus(); } catch { /* ignore */ }
    cx.stop_propagation();
    cx.notify();
    return;
  }
  if (m.control || m.alt || m.platform || m.function) return;
  try { if (view.keys.is_focused()) view.typing.clear(); } catch { /* ignore */ } // no box has it: a flag left by a box that went away
  if (typingNow(view)) return;
  if (!p.kanban && view.drawer.task) return; // the side panel's drawer replaces the list
  const ch = e.key_char || e.key;
  const done = () => { cx.stop_propagation(); cx.notify(); };
  const dir = ARROWS[name] ?? (["j", "k", "h", "l"].includes(ch) ? ch : null);
  if (dir) { moveTo(view, dir); return done(); }
  if (p.kanban && (ch === "T" || (name === "t" && m.shift))) { setTableMode(view, !view.tableMode, cx); return done(); }
  if (ch === "?" || (name === "/" && m.shift)) { view.help = !view.help; return done(); }
  if (ch === "/") {
    try { view.filterInput?.focus(); } catch { /* ignore */ }
    return done();
  }
  const card = selectedCard(view);
  if (!card) return;
  if (name === "enter" || name === "return" || ch === "o") { view.openIssue(card, cx); return done(); }
  if (ch === "g") {
    if (/^https?:\/\//.test(card.url ?? "")) cx.open_url(card.url);
    return done();
  }
  const actions = cardActions(card, questionFor(card, p.visibleNeedsYou()));
  if (ch === "a" && actions.includes("approve")) { view.openApprove(card, cx); return done(); }
  if (ch === "s" && actions.includes("start")) { view.openStart(card, cx); return done(); }
  if (ch === "r" && actions.includes("reply")) { view.openReply(card, cx); return done(); }
}
