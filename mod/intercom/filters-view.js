// The board's filter and sort buttons with their inline menus (kanban header and side panel). State lives on the
// BoardView (filters, sort, menu); the choices are remembered per login. Menus are drawn in the flow, like the
// Approve drop-downs, and close on a press outside them, on Esc, or on a second press of their button.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { filterOptions, filterSummary, parsePrefs, FILTER_KINDS, SORT_KEYS, sortChoices, labelStyle, isLightTheme } from "./board.js";
import { theme, checking } from "herdr";

const prefsKey = (view) => `filters:${view.panel.login ?? ""}`;

// The remembered choices of the current login; read again when the login changes (idempotent, cheap).
export function loadPrefs(view) {
  const login = view.panel.login ?? "";
  if (view.prefsFor === login) return;
  view.prefsFor = login;
  let raw = null;
  try { raw = localStorage.getItem(prefsKey(view)); } catch { /* ignore */ }
  const p = parsePrefs(raw);
  view.filters = p.filters;
  view.sort = p.sort;
  view.menu = null;
}

function savePrefs(view) {
  if (!view.panel.login) return; // who the choices belong to is not known yet
  try { localStorage.setItem(prefsKey(view), JSON.stringify({ filters: view.filters, sort: view.sort })); } catch { /* ignore */ }
}

// The menus' search box: made once from the panel's init (InputState.new is refused during render).
export function makeMenuInput(view) {
  if (view.menuSearch) return;
  view.menuSearch = InputState.new({ value: "", placeholder: "Search" });
  view.menuSearch.on("change", (_e, cx) => cx.notify());
}

export function closeMenu(view) {
  view.menu = null;
  view.typing.delete("menu");
}

function toggleMenu(view, kind, cx) {
  // a press outside the menu closes it before this press reaches the button: the button then keeps it closed
  const wasOpen = view.menu?.kind === kind || (view.menuOut?.kind === kind && Date.now() - view.menuOut.at < 300);
  view.menuOut = null;
  if (wasOpen) closeMenu(view);
  else {
    view.menu = { kind };
    view.menuSearch?.set_value("");
    view.panel.replyTo = null;
  }
  cx.notify();
}

const pick = (view, kind, id, cx) => {
  const list = view.filters[kind];
  view.filters[kind] = list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
  savePrefs(view);
  cx.notify();
};

const clearFilter = (view, kind, cx) => {
  view.filters[kind] = [];
  savePrefs(view);
  cx.notify();
};

const setSort = (view, patch, cx) => {
  view.sort = { ...view.sort, ...patch };
  savePrefs(view);
  cx.notify();
};

function chip(view, id, text, active, open, onPress, onClear) {
  const t = theme();
  return h_flex().h(22).items_center().rounded(6).flex_shrink_0().border_1().border_color(active || open ? t.accent : t.border).bg(t.raised)
    .child(h_flex().id(`flt-${id}`).h_full().px(8).items_center().cursor_pointer().text_size(11).font_medium()
      .text_color(active ? t.accent : t.foreground)
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); onPress(cx); })
      .child(`${text} ${open ? "▴" : "▾"}`))
    .when(Boolean(onClear), (el) => el.child(h_flex().id(`flt-clear-${id}`).h_full().px(6).items_center().cursor_pointer().text_size(11).text_color(t.dim)
      .hover((s) => s.opacity(0.7))
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); onClear(cx); })
      .tooltip("Clear")
      .child("✕")));
}

const sortText = (sort) => {
  if (sort.key === "board") return "Sort";
  return `Sort: ${SORT_KEYS.find(([k]) => k === sort.key)?.[1] ?? sort.key} ${sort.dir === "desc" ? "↓" : "↑"}`;
};

// The Assignee / Label / Repo buttons and Sort. `cards` are the cards the option counts come from.
export function filterButtons(view, cards) {
  return h_flex().gap(6).items_center().flex_wrap()
    .children(FILTER_KINDS.map((kind) => {
      const sel = view.filters[kind];
      return chip(view, kind, filterSummary(kind, sel, filterOptions(cards, kind)), sel.length > 0, view.menu?.kind === kind,
        (cx) => toggleMenu(view, kind, cx), sel.length ? (cx) => clearFilter(view, kind, cx) : null);
    }))
    .child(chip(view, "sort", sortText(view.sort), view.sort.key !== "board", view.menu?.kind === "sort", (cx) => toggleMenu(view, "sort", cx), null));
}

function optionRow(view, kind, o) {
  const t = theme();
  const on = view.filters[kind].includes(o.id);
  const dot = o.color ? labelStyle(o.color, isLightTheme(t), t.background) : null;
  return h_flex().id(`fm-${kind}-${o.id}`).gap(6).px(4).py(2).rounded(4).items_center().cursor_pointer()
    .hover((s) => s.bg(t.surface))
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); pick(view, kind, o.id, cx); })
    .child(div().w(12).flex_shrink_0().text_size(12).text_color(on ? t.accent : t.dim).child(on ? "☑" : "☐"))
    .when(Boolean(dot), (el) => el.child(div().w(8).h(8).flex_shrink_0().rounded(4).bg(dot.dot).when(dot.ring, (d) => d.border_1().border_color(t.dim))))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(on ? t.accent : t.foreground).child(o.label))
    .child(div().flex_shrink_0().text_size(11).text_color(t.dim).child(String(o.count)));
}

// The open menu, or null. In the flow under the buttons; a press outside closes it.
export function menuPanel(view, cards) {
  const m = view.menu;
  if (!m) return null;
  const t = theme();
  const frame = (el) => el.on_mouse_down_out((_e, cx) => { if (view.menu) { view.menuOut = { kind: view.menu.kind, at: Date.now() }; closeMenu(view); cx.notify(); } });
  if (m.kind === "sort") {
    const asc = view.sort.dir !== "desc";
    const dirBtn = (id, text, on, dir) => view.panel.button(`sort-${id}`, text, (cx) => setSort(view, { dir }, cx), { primary: on });
    return frame(v_flex().id("menu-sort").gap(2).p(8).rounded(8).border_1().border_color(t.border).bg(t.raised).w_full().max_w(360)
      .child(h_flex().gap(6).pb(4)
        .child(dirBtn("asc", "↑ Ascending", asc, "asc"))
        .child(dirBtn("desc", "↓ Descending", !asc, "desc")))
      .children(sortChoices(cards).map(([key, label]) => h_flex().id(`sortkey-${key}`).gap(6).px(4).py(2).rounded(4).cursor_pointer()
        .hover((s) => s.bg(t.surface))
        .on_mouse_down("left", (_e, cx) => {
          cx.stop_propagation();
          // newest first is the useful start for times, smallest first for the rest
          setSort(view, { key, dir: key === "updated" || key === "created" ? "desc" : "asc" }, cx);
          closeMenu(view);
        })
        .child(div().text_size(12).text_color(view.sort.key === key ? t.accent : t.foreground).child(label)))));
  }
  const q = (view.menuSearch?.value() ?? "").trim().toLowerCase();
  const all = filterOptions(cards, m.kind);
  // chosen options stay listed even when no card has them now
  for (const id of view.filters[m.kind]) if (!all.some((o) => o.id === id)) all.push({ id, label: id, count: 0 });
  const options = all.filter((o) => !q || o.label.toLowerCase().includes(q));
  return frame(v_flex().id(`menu-${m.kind}`).gap(4).p(8).rounded(8).border_1().border_color(t.border).bg(t.raised).w_full().max_w(360)
    .child(checking() || !view.menuSearch
      ? div().text_size(11.5).text_color(t.dim).child("Search")
      : Input.new(view.menuSearch).h(26).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground))
    .child(v_flex().id(`menu-list-${m.kind}`).gap(2).max_h(240).overflow_y_scrollbar()
      .children(options.map((o) => optionRow(view, m.kind, o)))
      .when(options.length === 0, (el) => el.child(div().px(4).py(2).text_size(11.5).text_color(t.dim).child("nothing")))));
}

