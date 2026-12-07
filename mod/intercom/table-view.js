// The table view of the kanban tab (#119): the same filtered cards as the board, one 28 px row each, sortable by
// header. State lives on the BoardView (tableMode, tableSortState); the pure parts (rows, sort, agent text) are in
// board.js. Rows open the issue drawer like a card does; the keys (keys-view.js) move over the rows.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  tableRows, tableSort, matchesFilter, applyFilters, kanbanKey, KANBAN_COLUMNS, TABLE_COLUMNS, TABLE_WIDTH, TABLE_ROW_HEIGHT,
  agentText, cardLabels, labelStyle, isLightTheme, initials, repoColor, priorityColor, sinceText,
} from "./board.js";
import { themed } from "./card-view.js";
import { theme } from "herdr";

const MODE_KEY = "boardView";     // localStorage: "table" or "board"
const SORT_KEY = "tableSort";     // localStorage: the table's own sort, { key, dir }; absent = follow the board's sort
const SHOWN_LABELS = 2;
const SHOWN_ASSIGNEES = 3;

export function loadTableState(view) {
  try { view.tableMode = localStorage.getItem(MODE_KEY) === "table"; } catch { /* ignore */ }
}

export function saveTableMode(view) {
  try { localStorage.setItem(MODE_KEY, view.tableMode ? "table" : "board"); } catch { /* ignore */ }
}

export function saveTableSort(view) {
  try { localStorage.setItem(SORT_KEY, JSON.stringify(view.tableSortState)); } catch { /* ignore */ }
}

// The table's sort: its own once a header was clicked, else the board's (the sort menu).
export const effectiveSort = (view) => view.tableSortState ?? view.sort;

// The rows as drawn: the board's filters and text filter, backlog left out, sorted.
export function tableCards(view) {
  const filter = view.filterInput?.value() ?? "";
  return tableRows(applyFilters(view.cards, view.filters).filter((c) => matchesFilter(c, filter)), effectiveSort(view));
}

export function setTableMode(view, on, cx) {
  view.tableMode = on;
  saveTableMode(view);
  cx.notify();
}

// Shift+click on a header: the table follows the board's Sort menu again.
function resetSort(view, cx) {
  view.tableSortState = null;
  saveTableSort(view);
  cx.notify();
}

function sortBy(view, key, cx) {
  view.tableSortState = tableSort(effectiveSort(view), key);
  saveTableSort(view);
  cx.notify();
}

// The Board | Table switch of the kanban header.
export function viewSwitch(view) {
  const p = view.panel;
  return h_flex().gap(4).items_center().flex_shrink_0()
    .child(p.button("table-switch-board", "Board", (cx) => setTableMode(view, false, cx), { primary: !view.tableMode, tip: "Kanban columns (Shift+T)" }))
    .child(p.button("table-switch-table", "Table", (cx) => setTableMode(view, true, cx), { primary: view.tableMode, tip: "One row per card (Shift+T)" }));
}

const cell = (width, child) => div().w(width).flex_shrink_0().px(6).overflow_hidden().child(child);
const text = (t, s, color) => div().truncate().text_size(11.5).text_color(color ?? t.foreground).child(s);

function labelPills(t, card) {
  const { shown, more } = cardLabels(card, SHOWN_LABELS);
  const light = isLightTheme(t);
  return h_flex().gap(4).items_center()
    .children(shown.map((l) => {
      const s = labelStyle(l.color, light, t.background);
      return h_flex().h(18).px(6).gap(4).items_center().flex_shrink_0().rounded(9).bg(s.bg)
        .child(div().w(7).h(7).flex_shrink_0().rounded(4).bg(s.dot).when(s.ring, (el) => el.border_1().border_color(t.dim)))
        .child(div().max_w(90).truncate().text_size(11).font_medium().text_color(t.foreground).child(l.name));
    }))
    .when(more > 0, (el) => el.child(div().flex_shrink_0().text_size(11).text_color(t.dim).child(`+${more}`)));
}

function assigneeChips(t, card) {
  const list = Array.isArray(card.assignees) ? card.assignees.filter((a) => typeof a === "string" && a) : [];
  return h_flex().gap(2).items_center()
    .children(list.slice(0, SHOWN_ASSIGNEES).map((login) => div().id(`as-${card.task}-${login}`).w(18).h(18).flex_shrink_0().rounded(9).bg(t.surface)
      .border_1().border_color(t.border).items_center().justify_center().text_size(9.5).font_semibold().text_color(t.muted)
      .tooltip(login).child(initials(login))))
    .when(list.length > SHOWN_ASSIGNEES, (el) => el.child(div().flex_shrink_0().text_size(11).text_color(t.dim).child(`+${list.length - SHOWN_ASSIGNEES}`)));
}

function row(view, card) {
  const t = theme();
  const [, title, colorKey] = KANBAN_COLUMNS.find((c) => c[0] === kanbanKey(card)) ?? [null, "", "dim"];
  const prio = priorityColor(card.priority);
  const picked = view.sel === card.task;
  return h_flex().id(`tr-${card.task}`).h(TABLE_ROW_HEIGHT).w(TABLE_WIDTH).flex_shrink_0().items_center().border_b_1()
    .border_color(picked ? t.accent : t.border).cursor_pointer().when(picked, (el) => el.bg(t.surface))
    .hover((s) => s.bg(t.surface))
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); view.openIssue(card, cx); })
    .child(div().w(3).h_full().flex_shrink_0().bg(picked ? t.accent : themed(t, repoColor(card.repo))))
    .child(cell(64, text(t, card.number != null ? `#${card.number}` : card.task, themed(t, repoColor(card.repo)))))
    .child(cell(360, text(t, card.title ?? "")))
    .child(cell(120, h_flex().gap(6).items_center()
      .child(div().w(8).h(8).flex_shrink_0().rounded(4).bg(themed(t, colorKey)))
      .child(text(t, title))))
    .child(cell(100, assigneeChips(t, card)))
    .child(cell(220, labelPills(t, card)))
    .child(cell(70, text(t, card.priority ?? "", prio ? themed(t, prio) : t.dim)))
    .child(cell(56, text(t, card.size ?? "", t.dim)))
    .child(cell(190, text(t, agentText(card), t.muted)))
    .child(cell(90, text(t, sinceText(card.ghUpdatedAt), t.dim)));
}

function headerRow(view) {
  const t = theme();
  const sort = effectiveSort(view);
  return h_flex().h(TABLE_ROW_HEIGHT).w(TABLE_WIDTH).flex_shrink_0().items_center().border_b_1().border_color(t.border).bg(t.raised)
    .child(div().w(3).flex_shrink_0())
    .children(TABLE_COLUMNS.map(([key, title, width]) => {
      const on = sort.key === key;
      return h_flex().id(`th-${key}`).w(width).h_full().flex_shrink_0().px(6).gap(4).items_center().cursor_pointer()
        .hover((s) => s.bg(t.surface))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); if (e.modifiers?.shift) resetSort(view, cx); else sortBy(view, key, cx); })
        .child(div().truncate().text_size(11).font_semibold().text_color(on ? t.accent : t.muted).child(title))
        .when(on, (el) => el.child(div().flex_shrink_0().text_size(10).text_color(t.accent).child(sort.dir === "desc" ? "▼" : "▲")));
    }));
}

// The table: a sideways scroll area holding the fixed-width header and a body that scrolls up and down.
export function renderTable(view) {
  const t = theme();
  const rows = tableCards(view);
  const handle = view.scrolls.table;
  return h_flex().id("table-x").flex_1().min_w(0).min_h(0).overflow_x_scrollbar().m(12).rounded(10).border_1().border_color(t.border).bg(t.background)
    .child(v_flex().w(TABLE_WIDTH).flex_shrink_0().h_full()
      .child(headerRow(view))
      .child(v_flex().id("table-body").flex_1().min_h(0).overflow_y_scrollbar()
        .when(Boolean(handle), (el) => el.track_scroll(handle))
        .children(rows.map((c) => row(view, c)))
        .when(rows.length === 0, (el) => el.child(div().px(10).py(8).text_size(11.5).text_color(t.dim).child("nothing")))));
}
