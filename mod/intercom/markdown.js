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

// ---------- inline ----------

function push(out, node) {
  const last = out[out.length - 1];
  if (node.t === "text" && last?.t === "text") last.text += node.text;
  else if (node.text !== "" || node.t !== "text") out.push(node);
}

// The index of the `]` that closes the `[` at `i`, or -1.
function closeBracket(s, i) {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") { j++; continue; }
    if (c === "`") { const e = s.indexOf("`", j + 1); if (e > 0) { j = e; continue; } }
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return j;
  }
  return -1;
}

// `(url "title")` at s[i] === "(": { url, end } with end just after the `)`, or null.
function linkTarget(s, i) {
  if (s[i] !== "(") return null;
  let j = i + 1;
  while (s[j] === " ") j++;
  let url = "";
  if (s[j] === "<") {
    const e = s.indexOf(">", j);
    if (e < 0) return null;
    url = s.slice(j + 1, e);
    j = e + 1;
  } else {
    let depth = 0;
    const start = j;
    for (; j < s.length; j++) {
      const c = s[j];
      if (c === "\\") { j++; continue; }
      if (/\s/.test(c)) break;
      if (c === "(") depth++;
      else if (c === ")") { if (depth === 0) break; depth--; }
    }
    url = s.slice(start, j);
  }
  while (s[j] === " ") j++;
  if (s[j] === '"' || s[j] === "'") { const e = s.indexOf(s[j], j + 1); if (e < 0) return null; j = e + 1; while (s[j] === " ") j++; }
  return s[j] === ")" ? { url, end: j + 1 } : null;
}

// The closing delimiter `d` for an emphasis run opened at `i` (content starts at i + d.length), or -1.
function closeRun(s, from, d) {
  for (let j = from; j < s.length; j++) {
    if (s[j] === "\\") { j++; continue; }
    if (s[j] === "`") { const e = s.indexOf("`", j + 1); if (e > 0) { j = e; continue; } }
    if (s.startsWith(d, j) && j > from && !isSpace(s[j - 1])) {
      // `*a**b*`: a longer run of the same character belongs to something else
      if (d.length === 1 && s[j + 1] === d && s[j - 1] !== d) { j++; continue; }
      // `**a *b***`: of a run of three, the last two close the strong, the first closes what is inside
      if (d.length === 2 && s[j + 2] === d[0]) { let n = 2; while (s[j + n] === d[0]) n++; return j + n - 2; }
      return j;
    }
  }
  return -1;
}

const TRAILING = /[.,;:!?'"]+$/;
function bareUrl(s, i) {
  const m = /^https?:\/\/[^\s<>]+/.exec(s.slice(i));
  if (!m) return null;
  let url = m[0].replace(TRAILING, "");
  // a closing paren belongs to the url only when it has its opening one
  while (url.endsWith(")") && (url.match(/\(/g) ?? []).length < (url.match(/\)/g) ?? []).length) url = url.slice(0, -1);
  return url.length > 8 ? url : null;
}

function imageLink(alt, url) {
  return { t: "link", url, children: [{ t: "text", text: alt ? `🖼 ${alt}` : "🖼 image" }] };
}

export function parseInline(s) {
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
      const e = s.indexOf(run, i + n);
      if (e > 0) {
        let text = s.slice(i + n, e).replace(/\n/g, " ");
        if (text.length > 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim()) text = text.slice(1, -1);
        push(out, { t: "code", text });
        i = e + n;
        continue;
      }
      push(out, { t: "text", text: run });
      i += n;
      continue;
    }
    if (c === "!" && s[i + 1] === "[") {
      const e = closeBracket(s, i + 1);
      const target = e > 0 ? linkTarget(s, e + 1) : null;
      if (target) { push(out, imageLink(s.slice(i + 2, e), target.url)); i = target.end; continue; }
    }
    if (c === "[") {
      const e = closeBracket(s, i);
      const target = e > 0 ? linkTarget(s, e + 1) : null;
      if (target) {
        push(out, { t: "link", url: target.url, children: parseInline(s.slice(i + 1, e)) });
        i = target.end;
        continue;
      }
    }
    if (c === "<") {
      const auto = /^<(https?:\/\/[^\s<>]+)>/.exec(s.slice(i));
      if (auto) { push(out, { t: "link", url: auto[1], children: [{ t: "text", text: auto[1] }] }); i += auto[0].length; continue; }
      const img = /^<img\b[^>]*>/i.exec(s.slice(i));
      if (img) {
        const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(img[0]);
        const alt = /\balt\s*=\s*["']([^"']*)["']/i.exec(img[0]);
        if (src) push(out, imageLink(alt?.[1] ?? "", src[1]));
        i += img[0].length;
        continue;
      }
      const tag = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?:\s[^<>]*)?\/?>/.exec(s.slice(i));
      if (tag) { if (tag[1].toLowerCase() === "br") push(out, { t: "br" }); i += tag[0].length; continue; }
    }
    if (c === "*" || c === "_" || c === "~") {
      const run = s[i + 1] === c ? c + c : c;
      const d = c === "~" ? (run.length === 2 ? "~~" : null) : run;
      // `_` only emphasises at a word edge (snake_case stays as it is)
      const edgeOk = c !== "_" || !isAlnum(prev);
      if (d && edgeOk && !isSpace(s[i + d.length])) {
        const e = closeRun(s, i + d.length, d);
        const afterOk = c !== "_" || !isAlnum(s[e + d.length]);
        if (e > 0 && afterOk) {
          const children = parseInline(s.slice(i + d.length, e));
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
      const m = /^@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/.exec(s.slice(i));
      if (m) {
        const login = m[1].replace(/-+$/, "");
        push(out, { t: "mention", login });
        i += 1 + login.length;
        continue;
      }
    }
    if ((c === "#" && !isWord(prev)) || (isAlnum(c) && !isWord(prev) && prev !== "/" && prev !== "#")) {
      const m = c === "#" ? /^#(\d{1,9})(?![\w-])/.exec(s.slice(i)) : /^([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+)#(\d{1,9})(?![\w-])/.exec(s.slice(i));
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

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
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

const ATX = /^ {0,3}#{1,6}(\s|$)/;
const bulletStart = (line) => {
  const m = LIST.exec(line);
  return Boolean(m) && (!/^\d/.test(m[2]) || /^1[.)]$/.test(m[2])); // only "1." can interrupt a paragraph
};
const startsBlock = (line) => FENCE.test(line) || ATX.test(line) || RULE.test(line) || QUOTE.test(line) || bulletStart(line);

function parseList(lines, at) {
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
    const blocks = parseBlocks(inner);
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

function parseBlocks(lines) {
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
    const h = ATX.test(line) ? /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*$/.exec(line) : null;
    if (h) {
      blocks.push({ type: "heading", level: h[1].length, inline: parseInline((h[2] ?? "").replace(/\s+#+$/, "")) });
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
      blocks.push({ type: "quote", blocks: parseBlocks(inner) });
      continue;
    }
    if (LIST.test(line) && !RULE.test(line)) {
      const r = parseList(lines, i);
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
  const src = stripHtmlComments(String(text ?? "").replace(/\r\n?/g, "\n").replace(/^\t+/gm, (t) => "    ".repeat(t.length)));
  // `raw` is a parser detail (task list markers); the tree handed out carries only `inline`
  return parseBlocks(src.split("\n")).map(clean);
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
