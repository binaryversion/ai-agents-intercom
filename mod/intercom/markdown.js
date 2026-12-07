// A small GitHub-flavoured markdown parser for issue bodies and comments. Pure: text in, a block tree out
// (markdown-view.js draws it; the node tests are in test/markdown.test.mjs).
//
// Blocks:  {type:"heading", level, inline} {type:"paragraph", inline} {type:"code", lang, text} {type:"rule"}
//          {type:"quote", blocks} {type:"list", ordered, start, items:[{checked: null|boolean, blocks}]}
//          {type:"table", align:[null|"left"|"center"|"right"], header:[inline], rows:[[inline]]}
// Inline:  {t:"text", text} {t:"strong"|"em"|"del", children} {t:"code", text} {t:"link", url, children}
//          {t:"mention", login} {t:"ref", number, repo|null} {t:"br"}
// Not supported (shown as plain text or dropped): nested emphasis edge cases, footnotes, reference links, raw HTML
// (tags are dropped, their text stays; HTML comments are hidden; images become links).

const PUNCT = /[!-/:-@[-`{-~]/;
const isWord = (c) => c !== undefined && /[A-Za-z0-9_]/.test(c);
const isAlnum = (c) => c !== undefined && /[A-Za-z0-9]/.test(c);
const isSpace = (c) => c === undefined || /\s/.test(c);

// Limits, so that hostile or enormous text costs a bounded amount of work and stack.
export const MAX_LENGTH = 64000;  // characters parsed; the rest is cut with a "(truncated)" note
export const MAX_BLOCK_DEPTH = 8; // nested quotes and lists; deeper text stays as plain text
export const MAX_INLINE_DEPTH = 6; // nested links and emphasis; deeper text stays as plain text

// ---------- inline ----------

function push(out, node) {
  const last = out[out.length - 1];
  if (node.t === "text" && last?.t === "text") last.text += node.text;
  else if (node.text !== "" || node.t !== "text") out.push(node);
}

// Every `[` paired with its `]` in one pass (code spans and escapes skipped): { [openIndex]: closeIndex }.
function bracketPairs(s) {
  const pairs = new Map();
  const stack = [];
  for (let j = 0; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") { j++; continue; }
    if (c === "`") { const e = s.indexOf("`", j + 1); if (e > 0) { j = e; continue; } }
    if (c === "[") stack.push(j);
    else if (c === "]" && stack.length) pairs.set(stack.pop(), j);
  }
  return pairs;
}

const MAX_TARGET = 512;  // a link target longer than this is not one (and scanning it would be quadratic)
const skipSpaces = (s, j) => { for (let k = 0; k < 256 && s[j] === " "; k++) j++; return j; };

// `(url "title")` at s[i] === "(": { url, end } with end just after the `)`, or null. Looks at most MAX_TARGET
// characters ahead, so a text full of `[a](` costs a bounded amount per bracket.
function linkTarget(s, i) {
  if (s[i] !== "(") return null;
  let j = skipSpaces(s, i + 1);
  let url = "";
  if (s[j] === "<") {
    const e = s.slice(j, j + MAX_TARGET).indexOf(">");
    if (e < 0) return null;
    url = s.slice(j + 1, j + e);
    j = j + e + 1;
  } else {
    let depth = 0;
    const start = j;
    for (; j < s.length && j - start < MAX_TARGET; j++) {
      const c = s[j];
      if (c === "\\") { j++; continue; }
      if (c <= " " || c === "\u00a0") break; // whitespace (a char code compare: this loop is the hot one)
      if (c === "(") depth++;
      else if (c === ")") { if (depth === 0) break; depth--; }
    }
    url = s.slice(start, j);
  }
  j = skipSpaces(s, j);
  if (s[j] === '"' || s[j] === "'") {
    const e = s.slice(j + 1, j + MAX_TARGET).indexOf(s[j]);
    if (e < 0) return null;
    j = skipSpaces(s, j + e + 2);
  }
  return s[j] === ")" ? { url, end: j + 1 } : null;
}

// The closing delimiter `d` for an emphasis run whose content starts at `from`, or -1. A scan that finds nothing
// is remembered in `state.none[d]` (nothing closes at or after that start, so a later opener need not look).
function closeRun(s, from, d, state) {
  if (state.none[d] !== undefined && from >= state.none[d]) return -1;
  for (let j = from; j < s.length; j++) {
    if (s[j] === "\\") { j++; continue; }
    if (s[j] === "`") { const e = s.indexOf("`", j + 1); if (e > 0) { j = e; continue; } }
    if (s.startsWith(d, j) && j > from && !isSpace(s[j - 1])) {
      // `*a**b*`: a longer run of the same character belongs to something else
      if (d.length === 1 && s[j + 1] === d && s[j - 1] !== d) { j++; continue; }
      // `**a *b***`: of a run of three, the last two close the strong, the first closes what is inside
      let k = j;
      if (d.length === 2 && s[j + 2] === d[0]) { let n = 2; while (s[j + n] === d[0]) n++; k = j + n - 2; }
      // `_` only closes at a word edge
      if (d[0] === "_" && isAlnum(s[k + d.length])) continue;
      return k;
    }
  }
  state.none[d] = Math.min(state.none[d] ?? Infinity, from);
  return -1;
}

// A bare URL at s[i]: sticky regex, no copies of the rest of the text.
const URL_AT = /https?:\/\/[^\s<>]+/y;
function bareUrl(s, i) {
  URL_AT.lastIndex = i;
  const m = URL_AT.exec(s);
  if (!m) return null;
  let url = m[0];
  let end = url.length;
  while (end > 0 && ".,;:!?'\"".includes(url[end - 1])) end--;
  // a closing paren belongs to the url only when it has its opening one
  let open = 0, close = 0;
  for (let k = 0; k < end; k++) { if (url[k] === "(") open++; else if (url[k] === ")") close++; }
  while (end > 0 && url[end - 1] === ")" && close > open) { end--; close--; }
  url = url.slice(0, end);
  return url.length > 8 ? url : null;
}

function imageLink(alt, url) {
  return { t: "link", url, children: [{ t: "text", text: alt ? `🖼 ${alt}` : "🖼 image" }] };
}

const AUTO_AT = /<(https?:\/\/[^\s<>]+)>/y;
const IMG_AT = /<img\b[^>]{0,300}>/iy;
const TAG_AT = /<\/?([A-Za-z][A-Za-z0-9-]{0,40})(?:\s[^<>]{0,300})?\/?>/y;
const MENTION_AT = /@([A-Za-z0-9][A-Za-z0-9-]{0,38})/y;
const ISSUE_AT = /#(\d{1,9})(?![\w-])/y;
// owner/repo#N: an owner is at most 39 characters, a repo 100
const CROSS_AT = /([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})#(\d{1,9})(?![\w-])/y;
function at(re, s, i) { re.lastIndex = i; return re.exec(s); }

export function parseInline(s, depth = 0, state = null) {
  if (depth >= MAX_INLINE_DEPTH) return s === "" ? [] : [{ t: "text", text: s }];
  const st = state ?? { none: {}, tickNone: {}, pairs: null };
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const prev = s[i - 1];
    if (c === "\\" && i + 1 < s.length && PUNCT.test(s[i + 1])) { push(out, { t: "text", text: s[i + 1] }); i += 2; continue; }
    if (c === "\n") { push(out, { t: "br" }); i++; continue; }
    if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      const run = "`".repeat(n);
      const e = st.tickNone[n] !== undefined && i >= st.tickNone[n] ? -1 : s.indexOf(run, i + n);
      if (e > 0) {
        let text = s.slice(i + n, e).replace(/\n/g, " ");
        if (text.length > 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim()) text = text.slice(1, -1);
        push(out, { t: "code", text });
        i = e + n;
        continue;
      }
      st.tickNone[n] = Math.min(st.tickNone[n] ?? Infinity, i);
      push(out, { t: "text", text: run });
      i += n;
      continue;
    }
    if (c === "!" && s[i + 1] === "[") {
      st.pairs ??= bracketPairs(s);
      const e = st.pairs.get(i + 1) ?? -1;
      const target = e > 0 ? linkTarget(s, e + 1) : null;
      if (target) { push(out, imageLink(s.slice(i + 2, e), target.url)); i = target.end; continue; }
    }
    if (c === "[") {
      st.pairs ??= bracketPairs(s);
      const e = st.pairs.get(i) ?? -1;
      const target = e > 0 ? linkTarget(s, e + 1) : null;
      if (target) {
        push(out, { t: "link", url: target.url, children: parseInline(s.slice(i + 1, e), depth + 1) });
        i = target.end;
        continue;
      }
    }
    if (c === "<") {
      const auto = at(AUTO_AT, s, i);
      if (auto) { push(out, { t: "link", url: auto[1], children: [{ t: "text", text: auto[1] }] }); i += auto[0].length; continue; }
      const img = at(IMG_AT, s, i);
      if (img) {
        const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(img[0]);
        const alt = /\balt\s*=\s*["']([^"']*)["']/i.exec(img[0]);
        if (src) push(out, imageLink(alt?.[1] ?? "", src[1]));
        i += img[0].length;
        continue;
      }
      const tag = at(TAG_AT, s, i);
      if (tag) { if (tag[1].toLowerCase() === "br") push(out, { t: "br" }); i += tag[0].length; continue; }
    }
    if (c === "*" || c === "_" || c === "~") {
      const run = s[i + 1] === c ? c + c : c;
      const d = c === "~" ? (run.length === 2 ? "~~" : null) : run;
      // `_` only emphasises at a word edge (snake_case stays as it is)
      const edgeOk = c !== "_" || !isAlnum(prev);
      if (d && edgeOk && !isSpace(s[i + d.length])) {
        const e = closeRun(s, i + d.length, d, st);
        const afterOk = c !== "_" || !isAlnum(s[e + d.length]);
        if (e > 0 && afterOk) {
          const children = parseInline(s.slice(i + d.length, e), depth + 1);
          push(out, { t: d === "~~" ? "del" : d.length === 2 ? "strong" : "em", children });
          i = e + d.length;
          continue;
        }
      }
    }
    if (c === "h" && (s.startsWith("http://", i) || s.startsWith("https://", i)) && !isAlnum(prev)) {
      const url = bareUrl(s, i);
      if (url) { push(out, { t: "link", url, children: [{ t: "text", text: url }] }); i += url.length; continue; }
    }
    if (c === "@" && !isWord(prev) && prev !== "/") {
      const m = at(MENTION_AT, s, i);
      if (m) {
        const login = m[1].replace(/-+$/, "");
        push(out, { t: "mention", login });
        i += 1 + login.length;
        continue;
      }
    }
    if ((c === "#" && !isWord(prev)) || (isAlnum(c) && !isWord(prev) && prev !== "/" && prev !== "#")) {
      const m = c === "#" ? at(ISSUE_AT, s, i) : at(CROSS_AT, s, i);
      if (m) {
        push(out, c === "#" ? { t: "ref", number: Number(m[1]), repo: null } : { t: "ref", number: Number(m[2]), repo: m[1] });
        i += m[0].length;
        continue;
      }
    }
    push(out, { t: "text", text: c });
    i++;
  }
  return out;
}

// ---------- blocks ----------

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
// An opening fence line: [line, fence, language] or null. A backtick fence's info text has no backtick.
const FENCE = {
  exec(line) {
    const m = FENCE_OPEN.exec(line);
    if (!m || (m[1][0] === "`" && m[2].includes("`"))) return null;
    return [line, m[1], m[2].trim().split(/\s+/)[0]];
  },
  test(line) { return FENCE.exec(line) !== null; },
};
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>/;
const LIST = /^( *)([-*+]|\d{1,9}[.)])( +|$)(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

// Hides HTML comments outside fenced code (a comment may span lines).
export function stripHtmlComments(text) {
  const lines = text.split("\n");
  const out = [];
  let fence = null;
  let buf = [];
  const flush = () => { if (buf.length) out.push(...buf.join("\n").replace(/<!--[\s\S]*?(?:-->|$)/g, "").split("\n")); buf = []; };
  for (const line of lines) {
    const f = FENCE.exec(line);
    if (fence) {
      out.push(line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2] && /^ {0,3}[`~]+\s*$/.test(line)) fence = null;
    } else if (f) {
      flush();
      out.push(line);
      fence = f[1];
    } else buf.push(line);
  }
  flush();
  return out.join("\n");
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") { cur += "|"; i++; } else if (s[i] === "|") { cells.push(cur.trim()); cur = ""; } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

// "title ##" -> "title" (a closing run of # after a space is not part of the title)
function closingHashes(text) {
  let j = text.length;
  while (j > 0 && text[j - 1] === "#") j--;
  if (j < text.length && (j === 0 || text[j - 1] === " " || text[j - 1] === "\t")) return text.slice(0, j).trimEnd();
  return text;
}

const ATX = /^ {0,3}#{1,6}(\s|$)/;
const bulletStart = (line) => {
  const m = LIST.exec(line);
  return Boolean(m) && (!/^\d/.test(m[2]) || /^1[.)]$/.test(m[2])); // only "1." can interrupt a paragraph
};
const startsBlock = (line) => FENCE.test(line) || ATX.test(line) || RULE.test(line) || QUOTE.test(line) || bulletStart(line);

function parseList(lines, at, depth) {
  const first = LIST.exec(lines[at]);
  const base = first[1].length;
  const ordered = /^\d/.test(first[2]);
  const list = { type: "list", ordered, start: ordered ? Number(first[2].replace(/\D/g, "")) : 1, items: [] };
  let i = at;
  while (i < lines.length) {
    const m = LIST.exec(lines[i]);
    if (!m || /^\d/.test(m[2]) !== ordered || m[1].length < base || m[1].length >= base + 2 || RULE.test(lines[i])) break;
    const content = m[1].length + m[2].length + (m[3].length === 0 || m[3].length > 4 ? 1 : m[3].length);
    const inner = [m[4]];
    i++;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === "") {
        let k = i;
        while (k < lines.length && lines[k].trim() === "") k++;
        if (k < lines.length && indentOf(lines[k]) >= content) { for (; i < k; i++) inner.push(""); continue; }
        break;
      }
      if (indentOf(line) >= content) { inner.push(line.slice(content)); i++; continue; }
      if (inner[inner.length - 1] !== "" && !startsBlock(line) && !LIST.test(line)) { inner.push(line.trim()); i++; continue; } // lazy continuation
      break;
    }
    const blocks = parseBlocks(inner, depth + 1);
    let checked = null;
    const head = blocks[0];
    if (head?.type === "paragraph") {
      const text = head.raw;
      const t = /^\[([ xX])\](?:\s+|$)/.exec(text);
      if (t) {
        checked = t[1] !== " ";
        head.raw = text.slice(t[0].length);
        head.inline = parseInline(head.raw);
      }
    }
    list.items.push({ checked, blocks });
    // blank lines between items keep one list
    let k = i;
    while (k < lines.length && lines[k].trim() === "") k++;
    if (k > i && k < lines.length) {
      const n = LIST.exec(lines[k]);
      if (n && n[1].length === base && /^\d/.test(n[2]) === ordered) i = k;
    }
  }
  return { block: list, next: i };
}

const indentOf = (line) => /^ */.exec(line)[0].length;

function parseBlocks(lines, depth = 0) {
  // nested too deep: what is left is shown as plain text
  if (depth > MAX_BLOCK_DEPTH) {
    const raw = lines.join("\n").trim();
    return raw ? [{ type: "paragraph", raw, inline: [{ t: "text", text: raw }] }] : [];
  }
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const indent = indentOf(line);
      const body = [];
      i++;
      while (i < lines.length) {
        const l = lines[i];
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(l);
        if (close && close[1][0] === fence[1][0] && close[1].length >= fence[1].length) { i++; break; }
        body.push(l.replace(new RegExp(`^ {0,${indent}}`), ""));
        i++;
      }
      blocks.push({ type: "code", lang: fence[2] || null, text: body.join("\n") });
      continue;
    }
    if (ATX.test(line)) {
      const level = /^ {0,3}#+/.exec(line)[0].trimStart().length;
      blocks.push({ type: "heading", level, inline: parseInline(closingHashes(line.replace(/^ {0,3}#+/, "").trim())) });
      i++;
      continue;
    }
    if (RULE.test(line)) { blocks.push({ type: "rule" }); i++; continue; }
    if (QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && lines[i].trim() !== "" && (QUOTE.test(lines[i]) || (inner.length && !startsBlock(lines[i])))) {
        inner.push(lines[i].replace(/^ {0,3}> ?/, ""));
        i++;
      }
      blocks.push({ type: "quote", blocks: parseBlocks(inner, depth + 1) });
      continue;
    }
    if (LIST.test(line) && !RULE.test(line)) {
      const r = parseList(lines, i, depth);
      blocks.push(r.block);
      i = r.next;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const header = splitRow(line);
      const seps = splitRow(lines[i + 1]);
      if (header.length === seps.length && (lines[i + 1].includes("|") || header.length === 1)) {
        const align = seps.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null));
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
          const cells = splitRow(lines[i]);
          rows.push(header.map((_, k) => parseInline(cells[k] ?? "")));
          i++;
        }
        blocks.push({ type: "table", align, header: header.map(parseInline), rows });
        continue;
      }
    }
    // paragraph (or a setext heading)
    const para = [line.trim()];
    i++;
    let setext = 0;
    while (i < lines.length && lines[i].trim() !== "") {
      if (/^ {0,3}=+\s*$/.test(lines[i])) { setext = 1; i++; break; }
      if (/^ {0,3}-+\s*$/.test(lines[i])) { setext = 2; i++; break; }
      if (startsBlock(lines[i])) break;
      para.push(lines[i].trim());
      i++;
    }
    const raw = para.join("\n");
    if (setext) blocks.push({ type: "heading", level: setext, inline: parseInline(raw.replace(/\n/g, " ")) });
    else blocks.push({ type: "paragraph", raw, inline: parseInline(raw) });
  }
  return blocks;
}

export function parseMarkdown(text) {
  let input = String(text ?? "");
  const cut = input.length > MAX_LENGTH;
  if (cut) input = input.slice(0, MAX_LENGTH);
  const src = stripHtmlComments(input.replace(/\r\n?/g, "\n").replace(/^\t+/gm, (t) => "    ".repeat(t.length)));
  // `raw` is a parser detail (task list markers); the tree handed out carries only `inline`
  const blocks = parseBlocks(src.split("\n")).map(clean);
  if (cut) blocks.push({ type: "paragraph", inline: [{ t: "text", text: "(truncated)" }] });
  return blocks;
}

function clean(b) {
  if (b.type === "paragraph") return { type: "paragraph", inline: b.inline };
  if (b.type === "quote") return { ...b, blocks: b.blocks.map(clean) };
  if (b.type === "list") return { ...b, items: b.items.map((it) => ({ ...it, blocks: it.blocks.map(clean) })) };
  return b;
}

// The plain text of inline nodes (for tests, tooltips and copying).
export function inlineText(nodes) {
  return nodes.map((n) => (n.t === "text" || n.t === "code" ? n.text : n.t === "br" ? "\n" : n.t === "mention" ? `@${n.login}` : n.t === "ref" ? `${n.repo ?? ""}#${n.number}` : inlineText(n.children ?? []))).join("");
}
