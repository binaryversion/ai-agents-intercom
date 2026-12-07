// Draws the block tree of markdown.js with gpui elements. Text wraps by being laid out word by word in a
// wrapping row (the elements have no rich text), so a long word is cut into chunks and a link or a bold
// word is a styled child of that row.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, fonts } from "herdr";
import { parseMarkdown } from "./markdown.js";

const HEADING_SIZE = [0, 18, 16, 14, 13, 12.5, 12];
const CHUNK = 36;       // characters of one unbroken word before it is cut
const WORD_GAP = 4;
const PARSED = new Map();
const MONOS = ["JetBrains Mono", "JetBrainsMono Nerd Font", "Fira Code", "Source Code Pro", "DejaVu Sans Mono", "Menlo", "Consolas", "Liberation Mono", "monospace"];
let mono; // undefined: not looked up yet; null: no monospace font found

// Monospace family for code: the theme's when the panel gives it, else the first known one this machine has.
export function setMonoFont(family) { if (family) mono = family; }
function monoFont() {
  if (mono === undefined) {
    mono = null;
    try {
      const have = new Set(fonts());
      mono = MONOS.find((f) => have.has(f)) ?? null;
    } catch { /* no font list while checking */ }
  }
  return mono;
}

// The text as plain paragraphs: what is shown when parsing fails.
function plain(text) {
  const inline = [];
  String(text).slice(0, 64000).split("\n").forEach((l, i) => { if (i) inline.push({ t: "br" }); inline.push({ t: "text", text: l }); });
  return [{ type: "paragraph", inline }];
}

// The block tree of `text`, kept per text. A parse that throws is shown as plain text, and that is kept too.
function parsed(text) {
  let b = PARSED.get(text);
  if (!b) {
    try { b = parseMarkdown(text); } catch { b = plain(text); }
    if (PARSED.size >= 300) PARSED.delete(PARSED.keys().next().value);
    PARSED.set(text, b);
  }
  return b;
}

const isWeb = (u) => /^https?:\/\//i.test(u ?? "");

// What a piece of inline text looks like; `st` is { bold, italic, del, color, size, code, url }.
function atom(t, text, st, ctx) {
  let el = div().text_size(st.size).text_color(st.color);
  if (st.bold) el = el.font_semibold();
  if (st.italic) el = el.italic();
  if (st.del) el = el.line_through();
  if (st.code) {
    el = el.px(4).rounded(3).bg(t.surface).text_size(st.size - 0.5);
    const f = monoFont();
    if (f) el = el.font_family(f);
  }
  if (st.url) {
    el = el.text_color(t.accent).underline().cursor_pointer()
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); ctx.open(st.url, cx); });
  }
  return el.child(text);
}

// Inline nodes as a wrapping row of words.
function inline(nodes, ctx, base) {
  const t = theme();
  const atoms = []; // { text, st, glue: no gap after }
  const gap = () => { if (atoms.length) atoms[atoms.length - 1].gap = true; };
  const addText = (text, st) => {
    const parts = text.split(/(\s+)/);
    for (const part of parts) {
      if (part === "") continue;
      if (/^\s+$/.test(part)) { gap(); continue; }
      for (let i = 0; i < part.length; i += CHUNK) atoms.push({ text: part.slice(i, i + CHUNK), st, gap: false });
    }
  };
  const walk = (list, st) => {
    for (const n of list) {
      switch (n.t) {
        case "text": addText(n.text, st); break;
        case "strong": walk(n.children, { ...st, bold: true }); break;
        case "em": walk(n.children, { ...st, italic: true }); break;
        case "del": walk(n.children, { ...st, del: true, color: t.dim }); break;
        case "code": addText(n.text, { ...st, code: true }); break;
        case "link": walk(n.children, { ...st, url: isWeb(n.url) ? n.url : null, color: isWeb(n.url) ? t.accent : st.color }); break;
        case "mention": addText(`@${n.login}`, { ...st, bold: true, color: t.accent, url: `https://github.com/${n.login}` }); break;
        case "ref": {
          const repo = n.repo ?? ctx.repo;
          addText(`${n.repo ?? ""}#${n.number}`, { ...st, color: t.accent, url: repo ? `https://github.com/${repo}/issues/${n.number}` : null });
          break;
        }
        case "br": atoms.push({ br: true }); break;
        case "element": atoms.push({ el: n.build(), gap: true }); break; // a drawn piece (a label pill) among the words
        default: break;
      }
    }
  };
  walk(nodes, { ...base, bold: base.bold ?? false });
  let row = h_flex().flex_wrap().w_full().min_w(0);
  if (base.align === "center") row = row.justify_center();
  else if (base.align === "right") row = row.justify_end();
  return row.children(atoms.map((a) => (a.br
    ? div().w_full().h(0)
    : (a.el ?? atom(t, a.text, a.st, ctx)).mr(a.gap ? WORD_GAP : 0))));
}

// Inline nodes alone (markdown.js nodes, plus {t:"element", build} for a drawn piece), wrapped like a paragraph.
// opts: { repo, size, color, open(url, cx) }.
export function renderInline(nodes, opts = {}) {
  const t = theme();
  const ctx = { repo: opts.repo ?? null, open: opts.open ?? ((url, cx) => cx.open_url(url)) };
  return inline(nodes, ctx, { size: opts.size ?? 12, color: opts.color ?? t.foreground, bold: false });
}

function code(b) {
  const t = theme();
  const f = monoFont();
  const lines = String(b.text).split("\n");
  return v_flex().w_full().min_w(0).p(8).rounded(6).bg(t.background).border_1().border_color(t.border).overflow_x_scrollbar()
    .children(lines.map((l) => {
      const el = div().text_size(11.5).text_color(t.foreground).whitespace_nowrap();
      return (f ? el.font_family(f) : el).child(l === "" ? " " : l);
    }));
}

function table(b, ctx, base) {
  const t = theme();
  const cell = (nodes, i, head, last) => div().flex_1().min_w(0).px(8).py(4)
    .when(!last, (el) => el.border_r_1().border_color(t.border))
    .child(inline(nodes, ctx, { ...base, bold: head, align: b.align[i] }));
  const row = (cells, head, lastRow) => h_flex().w_full().items_stretch()
    .when(head, (el) => el.bg(t.surface))
    .when(!lastRow, (el) => el.border_b_1().border_color(t.border))
    .children(cells.map((c, i) => cell(c, i, head, i === cells.length - 1)));
  return v_flex().w_full().min_w(0).rounded(6).border_1().border_color(t.border).overflow_hidden()
    .child(row(b.header, true, b.rows.length === 0))
    .children(b.rows.map((r, i) => row(r, false, i === b.rows.length - 1)));
}

function block(b, ctx, base) {
  const t = theme();
  switch (b.type) {
    case "heading": {
      const size = HEADING_SIZE[b.level];
      const el = v_flex().w_full().pt(b.level <= 2 ? 4 : 2).child(inline(b.inline, ctx, { ...base, size, bold: true }));
      return b.level <= 2 ? el.pb(3).border_b_1().border_color(t.border) : el;
    }
    case "paragraph": return inline(b.inline, ctx, base);
    case "code": return code(b);
    case "rule": return div().w_full().h(1).bg(t.border).my(4);
    case "quote":
      return h_flex().w_full().min_w(0).gap(8)
        .child(div().w(3).flex_shrink_0().rounded(2).bg(t.border))
        .child(v_flex().flex_1().min_w(0).gap(6).children(b.blocks.map((x) => block(x, ctx, { ...base, color: t.muted }))));
    case "list":
      return v_flex().w_full().min_w(0).gap(3).children(b.items.map((it, i) => {
        const mark = it.checked !== null ? (it.checked ? "☑" : "☐") : b.ordered ? `${b.start + i}.` : "•";
        return h_flex().w_full().min_w(0).gap(6).items_start()
          .child(div().w(b.ordered ? 22 : 14).flex_shrink_0().text_size(base.size).text_color(it.checked ? t.ansi2 : t.dim).child(mark))
          .child(v_flex().flex_1().min_w(0).gap(4).children(it.blocks.map((x) => block(x, ctx, base))));
      }));
    case "table": return table(b, ctx, base);
    default: return div();
  }
}

// `text` as markdown. opts: { repo: owner/repo for plain #refs, size, color, open(url, cx) }.
export function renderMarkdown(text, opts = {}) {
  const t = theme();
  const ctx = { repo: opts.repo ?? null, open: opts.open ?? ((url, cx) => cx.open_url(url)) };
  const base = { size: opts.size ?? 12.5, color: opts.color ?? t.foreground, bold: false };
  const blocks = parsed(String(text ?? ""));
  if (blocks.length === 0) return div().text_size(base.size).text_color(t.dim).italic().child("No description provided.");
  return v_flex().w_full().min_w(0).gap(8).children(blocks.map((b) => block(b, ctx, base)));
}
