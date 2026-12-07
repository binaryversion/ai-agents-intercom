import assert from "node:assert/strict";
import { parseMarkdown, parseInline, inlineText, stripHtmlComments, MAX_LENGTH, MAX_BLOCK_DEPTH } from "../markdown.js";

const T = (text) => ({ t: "text", text });
const kinds = (blocks) => blocks.map((b) => b.type);

// headings and paragraphs
let b = parseMarkdown("# Title\n\nSome text\nsecond line\n\n### Small ###\n#123 is not a heading");
assert.deepEqual(kinds(b), ["heading", "paragraph", "heading", "paragraph"]);
assert.equal(b[0].level, 1);
assert.deepEqual(b[0].inline, [T("Title")]);
assert.deepEqual(b[1].inline, [T("Some text"), { t: "br" }, T("second line")]);
assert.equal(b[2].level, 3);
assert.deepEqual(b[2].inline, [T("Small")]);
assert.deepEqual(b[3].inline, [{ t: "ref", number: 123, repo: null }, T(" is not a heading")]);
assert.deepEqual(parseMarkdown("Setext\n===\n\nTwo\n---")[1], { type: "heading", level: 2, inline: [T("Two")] });
assert.deepEqual(parseMarkdown(""), []);
assert.deepEqual(parseMarkdown(null), []);

// emphasis, code, strike, escapes
assert.deepEqual(parseInline("a **b** *c* ~~d~~ `e`"), [
  T("a "), { t: "strong", children: [T("b")] }, T(" "), { t: "em", children: [T("c")] }, T(" "),
  { t: "del", children: [T("d")] }, T(" "), { t: "code", text: "e" },
]);
assert.deepEqual(parseInline("__b__ _c_"), [{ t: "strong", children: [T("b")] }, T(" "), { t: "em", children: [T("c")] }]);
assert.deepEqual(parseInline("snake_case_name and 2 * 3 * 4"), [T("snake_case_name and 2 * 3 * 4")]);
assert.deepEqual(parseInline("**bold *and em***"), [{ t: "strong", children: [T("bold "), { t: "em", children: [T("and em")] }] }]);
assert.deepEqual(parseInline("\\*not em\\*"), [T("*not em*")]);
assert.deepEqual(parseInline("`` a ` b ``"), [{ t: "code", text: "a ` b" }]);
assert.deepEqual(parseInline("**unclosed"), [T("**unclosed")]);
assert.deepEqual(parseInline("`unclosed"), [T("`unclosed")]);

// links, autolinks, images, html
assert.deepEqual(parseInline("see [the **docs**](https://x.io/a_(b) \"t\") now"), [
  T("see "), { t: "link", url: "https://x.io/a_(b)", children: [T("the "), { t: "strong", children: [T("docs")] }] }, T(" now"),
]);
assert.deepEqual(parseInline("go to https://example.com/x?y=1, then <https://b.io>."), [
  T("go to "), { t: "link", url: "https://example.com/x?y=1", children: [T("https://example.com/x?y=1")] }, T(", then "),
  { t: "link", url: "https://b.io", children: [T("https://b.io")] }, T("."),
]);
assert.deepEqual(parseInline("(see https://e.com/a)"), [T("(see "), { t: "link", url: "https://e.com/a", children: [T("https://e.com/a")] }, T(")")]);
assert.deepEqual(parseInline("![shot](https://i.io/a.png)"), [{ t: "link", url: "https://i.io/a.png", children: [T("🖼 shot")] }]);
assert.deepEqual(parseInline('<img width="3" src="https://i.io/b.png" alt="pic">'), [{ t: "link", url: "https://i.io/b.png", children: [T("🖼 pic")] }]);
assert.deepEqual(parseInline("a<br>b <b>bold</b> <details>"), [T("a"), { t: "br" }, T("b bold ")]);
assert.deepEqual(parseInline("[x]"), [T("[x]")]);

// mentions and refs
assert.deepEqual(parseInline("hi @alice-b, see #12 and acme/app#7, mail me@x.io, not a#1 or x@y"), [
  T("hi "), { t: "mention", login: "alice-b" }, T(", see "), { t: "ref", number: 12, repo: null }, T(" and "),
  { t: "ref", number: 7, repo: "acme/app" }, T(", mail me@x.io, not a#1 or x@y"),
]);
assert.deepEqual(parseInline("`@no #1`"), [{ t: "code", text: "@no #1" }]);

// HTML comments are hidden, but not inside fenced code
b = parseMarkdown("before <!-- hidden --> after\n\n<!--\nmulti\nline\n-->\n\nlast\n\n```\n<!-- kept -->\n```");
assert.equal(inlineText(b[0].inline), "before  after");
assert.deepEqual(kinds(b), ["paragraph", "paragraph", "code"]);
assert.equal(b[2].text, "<!-- kept -->");
assert.equal(stripHtmlComments("a<!-- x"), "a");

// fenced code
b = parseMarkdown("```js\nconst a = 1;\n\n  indented\n```\ntext\n~~~\nraw **x**\n~~~");
assert.deepEqual(b[0], { type: "code", lang: "js", text: "const a = 1;\n\n  indented" });
assert.deepEqual(b[1].inline, [T("text")]);
assert.deepEqual(b[2], { type: "code", lang: null, text: "raw **x**" });
assert.deepEqual(parseMarkdown("```\nnever closed\nmore")[0].text, "never closed\nmore");
assert.equal(parseMarkdown("````\n```\ninner\n```\n````")[0].text, "```\ninner\n```");

// rules and quotes
b = parseMarkdown("---\n\n***\n\n> quoted **text**\n> more\n>\n> - item\n\nafter");
assert.deepEqual(kinds(b), ["rule", "rule", "quote", "paragraph"]);
assert.deepEqual(kinds(b[2].blocks), ["paragraph", "list"]);
assert.deepEqual(b[2].blocks[0].inline, [T("quoted "), { t: "strong", children: [T("text")] }, { t: "br" }, T("more")]);
assert.deepEqual(parseMarkdown("> a\n> > b")[0].blocks.map((x) => x.type), ["paragraph", "quote"]);

// lists
b = parseMarkdown("- one\n- two\n  continued\n  - nested\n  - nested2\n- three\n\ntext");
assert.deepEqual(kinds(b), ["list", "paragraph"]);
assert.equal(b[0].ordered, false);
assert.equal(b[0].items.length, 3);
assert.deepEqual(kinds(b[0].items[1].blocks), ["paragraph", "list"]);
assert.equal(b[0].items[1].blocks[1].items.length, 2);
assert.equal(inlineText(b[0].items[1].blocks[0].inline), "two\ncontinued");
b = parseMarkdown("3. a\n4. b\n\n5. c");
assert.equal(b[0].ordered, true);
assert.equal(b[0].start, 3);
assert.equal(b[0].items.length, 3);
b = parseMarkdown("- [ ] todo\n- [x] done\n- [X] Done too\n- [x]nospace");
assert.deepEqual(b[0].items.map((i) => i.checked), [false, true, true, null]);
assert.deepEqual(b[0].items[0].blocks[0].inline, [T("todo")]);
b = parseMarkdown("1. step\n\n   ```\n   code\n   ```\n2. next");
assert.deepEqual(kinds(b[0].items[0].blocks), ["paragraph", "code"]);
assert.equal(b[0].items[0].blocks[1].text, "code");
assert.deepEqual(kinds(parseMarkdown("para\n- a\n- b")), ["paragraph", "list"]);
assert.deepEqual(kinds(parseMarkdown("para\n2. not a list")), ["paragraph"]);
assert.deepEqual(kinds(parseMarkdown("- a\n* b")), ["list"]); // one list per marker type is not modelled: one list

// tables
b = parseMarkdown("| Name | N | Where |\n|:-----|--:|:-----:|\n| a | 1 | x \\| y |\n| b | 2 |\n\nafter");
assert.deepEqual(kinds(b), ["table", "paragraph"]);
assert.deepEqual(b[0].align, ["left", "right", "center"]);
assert.deepEqual(b[0].header.map(inlineText), ["Name", "N", "Where"]);
assert.deepEqual(b[0].rows.map((r) => r.map(inlineText)), [["a", "1", "x | y"], ["b", "2", ""]]);
b = parseMarkdown("a | b\n--|--\n1 | **2**");
assert.equal(b[0].type, "table");
assert.deepEqual(b[0].rows[0][1], [{ t: "strong", children: [T("2")] }]);
assert.deepEqual(kinds(parseMarkdown("not | a table\njust text")), ["paragraph"]);

// the tree carries no parser internals
assert.equal("raw" in parseMarkdown("text")[0], false);
assert.equal("raw" in parseMarkdown("- a")[0].items[0].blocks[0], false);

// CRLF and tabs
assert.deepEqual(kinds(parseMarkdown("# a\r\n\r\n- b\r\n\t- c\r\n")), ["heading", "list"]);

// a realistic body does not throw
const body = "## Problem\r\n\r\nThe **login** fails (see #42 / @bob).\r\n\r\n```sh\r\nnpm test\r\n```\r\n\r\n- [ ] fix\r\n- [x] repro\r\n\r\n<details><summary>Logs</summary>\r\n\r\nline\r\n\r\n</details>\r\n";
assert.deepEqual(kinds(parseMarkdown(body)), ["heading", "paragraph", "code", "list", "paragraph", "paragraph", "paragraph"]);

// deep nesting does not overflow the stack: the depth is capped and the rest stays plain text
{
  const depthOf = (blocks, key) => (blocks.length && blocks[0][key] ? 1 + depthOf(blocks[0].type === "list" ? blocks[0].items[0].blocks : blocks[0].blocks, key) : 0);
  const q = parseMarkdown(">".repeat(50000));
  assert.ok(depthOf(q, "blocks") <= MAX_BLOCK_DEPTH + 1);
  const lists = Array.from({ length: 2000 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n");
  assert.ok(parseMarkdown(lists).length >= 1);
  const links = "[".repeat(5000) + "a" + "](https://x.io)".repeat(5000);
  assert.ok(parseInline(links).length >= 1);
  assert.ok(parseInline("*".repeat(5000) + "a" + "*".repeat(5000)).length >= 1);
  assert.ok(parseInline("**".repeat(3000) + "a" + "**".repeat(3000)).length >= 1);
  assert.ok(parseMarkdown("- ".repeat(20000) + "x").length >= 1);
  // the text of a too-deep quote is kept
  assert.match(inlineText(parseMarkdown("> ".repeat(30) + "kept text").at(0).blocks[0].blocks[0].blocks[0].blocks[0].blocks[0].blocks[0].blocks[0].blocks[0].blocks[0].inline), /kept text/);
}

// a body longer than MAX_LENGTH is cut with a note
{
  const big = parseMarkdown("word ".repeat(40000));
  assert.equal(inlineText(big.at(-1).inline), "(truncated)");
  assert.ok(inlineText(big[0].inline).length <= MAX_LENGTH);
  assert.notEqual(inlineText(parseMarkdown("short").at(-1).inline), "(truncated)");
}

// no input of about 50 kB takes long (quadratic scans were measured at seconds)
{
  const hostile = {
    "*a ": "*a ", "_a ": "_a ", "~~a ": "~~a ", "[": "[", "**a ": "**a ", "[a ": "[a ", "a.a.a.": "a.", "`a ": "`a ", "``a ": "``a ", "<img ": "<img ",
    "http://": "http://", "http://a)": "http://a)", "@a-": "@a-", "#1 ": "#1 ", "<!-- ": "<!-- ", "![": "![", "[a](": "[a](b ", "a/b#": "a/b#", "[a](": "[a](", "![a](": "![a](", "[a]( ": "[a]( ", "[a](<": "[a](<", '[a]("': '[a]("', "\\": "\\", "<a ": "<a ",
    "# a #": "# ", "> ": "> a\n", "- ": "- a\n", "1. ": "1. a\n", "| a |": "| a |\n", "---": "---\n", "``` ": "```\n", "spaces": " ", "a\n": "a\n\n",
  };
  for (const [name, unit] of Object.entries(hostile)) {
    const text = unit.repeat(Math.ceil(50000 / unit.length));
    const t0 = performance.now();
    parseMarkdown(text);
    const ms = performance.now() - t0;
    assert.ok(ms < 200, `${JSON.stringify(name)} took ${Math.round(ms)} ms`);
  }
  // a closer that is rejected (`_` followed by a letter) is remembered too
  for (const text of ["_a ".repeat(20000) + "b_c", "*a ".repeat(20000) + "*", "~~a ~".repeat(10000), "_a_b ".repeat(10000)]) {
    const t0 = performance.now();
    parseMarkdown(text);
    assert.ok(performance.now() - t0 < 200, `${text.slice(0, 8)} took ${Math.round(performance.now() - t0)} ms`);
  }
  const tail = (u) => u.repeat(25000) + "x";
  for (const u of [" ", ".!", ")", "#", "-", "`", "="]) {
    const t0 = performance.now();
    parseMarkdown(`# ${tail(u)}\n\nhttp://a${tail(u)}\n\n${tail(u)}\n${tail(u)}`);
    assert.ok(performance.now() - t0 < 200, `tail ${JSON.stringify(u)} took ${Math.round(performance.now() - t0)} ms`);
  }
}

// an emphasis closer in the middle of a word is still not a closer, and a long target is not a link
assert.deepEqual(parseInline("_a_b c_"), [{ t: "em", children: [T("a_b c")] }]);
assert.equal(parseInline("[a](" + "x".repeat(600) + ")").some((n) => n.t === "link"), false);
assert.equal(parseInline("[a](" + "x".repeat(100) + ")").some((n) => n.t === "link"), true);

console.log("markdown ok");
