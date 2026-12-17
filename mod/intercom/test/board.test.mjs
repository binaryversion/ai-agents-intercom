import assert from "node:assert/strict";
import { SECTIONS, matchesFilter, groupCards, questionFor, cardLine, cardActions, machineChoices, boardToastItems, nextBoardSeen, agentTarget, herdrKnows, tabName, paneFor, spaceFor, tabFor, spaceChoices, resolveSpace, shouldAutoOpen, spaceForCard, KANBAN_COLUMNS, kanbanColumns, kanbanKey, backlogCount, REPO_COLORS, repoColor, metaLine, statusLines, targetTag, priorityColor, headerCounts, needsYouCount, providerOf, modelChoices, effortChoices, fixChoice, cardLabels, labelStyle, luminance, contrast, isLightTheme, timeAgo, dateText, initials, statePill, columnTitle, eventRow, pendingComments, propertyRows, agoText, syncLine, tableRows, tableSort, parseTableSort, agentText, TABLE_COLUMNS, sortChoices, statusParts } from "../board.js";

const card = (o = {}) => ({ task: `#${o.number ?? 1}`, repo: "o/r", number: 1, title: "A title", url: "https://github.com/o/r/issues/1", column: "todo", doneTarget: "pr", harness: "claude", model: null, machine: null, terminal: null, warning: null, job: null, ghUpdatedAt: null, ...o });

// sections
assert.deepEqual(SECTIONS.map((s) => s[0]), ["needs_you", "running", "ready", "done", "todo"]);
assert.deepEqual(SECTIONS.map((s) => s[1]), ["NEEDS YOU", "RUNNING", "READY", "DONE", "TO DO"]);

// filter
const c2410 = card({ number: 2410, title: "Fix Login bug" });
assert.ok(matchesFilter(c2410, ""));
assert.ok(matchesFilter(c2410, "  "));
assert.ok(matchesFilter(c2410, "#2410"));
assert.ok(matchesFilter(c2410, "2410"));
assert.ok(matchesFilter(c2410, "241"));
assert.ok(matchesFilter(c2410, "login"));
assert.ok(matchesFilter(c2410, " LOGIN B "));
assert.ok(!matchesFilter(c2410, "nope"));
assert.ok(!matchesFilter(c2410, "#9"));

// grouping: needs_you always present, empty others dropped
let g = groupCards([]);
assert.deepEqual(g.map((s) => s.key), ["needs_you"]);
assert.equal(g[0].title, "NEEDS YOU");
assert.equal(g[0].count, 0);

// order and number sort, unknown column ignored
g = groupCards([
  card({ number: 5, column: "ready" }), card({ number: 3, column: "ready" }),
  card({ number: 9, column: "running" }), card({ number: 7, column: "weird" }),
  card({ number: 2, column: "todo" }), card({ number: 4, column: "needs_you" }),
], { todoOpen: true });
assert.deepEqual(g.map((s) => s.key), ["needs_you", "running", "ready", "todo"]);
assert.deepEqual(g[2].cards.map((c) => c.number), [3, 5]);
assert.equal(g[2].count, 2);
assert.equal(g[2].folded, false);

// done: ghUpdatedAt desc, nulls last, cut with more
const dones = [card({ number: 1, column: "done", ghUpdatedAt: null }), card({ number: 2, column: "done", ghUpdatedAt: "2026-01-02" }), card({ number: 3, column: "done", ghUpdatedAt: "2026-01-03" })];
g = groupCards(dones);
const done = g.find((s) => s.key === "done");
assert.deepEqual(done.cards.map((c) => c.number), [3, 2, 1]);
assert.equal(done.more, 0);
const cut = groupCards(dones, { doneLimit: 2 }).find((s) => s.key === "done");
assert.deepEqual(cut.cards.map((c) => c.number), [3, 2]);
assert.equal(cut.more, 1);
assert.equal(cut.count, 3);

// todo folded
const todos = [card({ number: 1, title: "alpha" }), card({ number: 2, title: "beta" })];
let t = groupCards(todos).find((s) => s.key === "todo");
assert.equal(t.folded, true); assert.deepEqual(t.cards, []); assert.equal(t.count, 2);
t = groupCards(todos, { todoOpen: true }).find((s) => s.key === "todo");
assert.equal(t.folded, false); assert.equal(t.cards.length, 2);
t = groupCards(todos, { filter: "alp" }).find((s) => s.key === "todo");
assert.equal(t.folded, false); assert.equal(t.cards.length, 1); assert.equal(t.count, 1);
assert.equal(groupCards(todos, { filter: "zzz" }).find((s) => s.key === "todo"), undefined);
assert.equal(groupCards(todos, { filter: "zzz" })[0].key, "needs_you");

// questionFor
const m = (id, kind, task, createdAt) => ({ id, kind, task, createdAt });
const msgs = [m("a", "question", "#1", "2026-01-01"), m("b", "request", "#1", "2026-01-03"), m("c", "status", "#1", "2026-01-05"), m("d", "question", "#2", "2026-01-09"), m("e", "question", "#1", "2026-01-02")];
assert.equal(questionFor(card({ task: "#1" }), msgs).id, "b");
assert.equal(questionFor(card({ task: "#3" }), msgs), null);
assert.equal(questionFor(card({ task: "#1" }), []), null);
// equal createdAt: the first one listed wins (strict >)
assert.equal(questionFor(card({ task: "#1" }), [m("x", "question", "#1", "2026-01-01"), m("y", "request", "#1", "2026-01-01")]).id, "x");

// cardLine
const mach = { id: "m1", name: "mac" };
assert.equal(cardLine(card({ column: "needs_you" }), { body: "\n  \nWhich db?\nmore" }), "Which db?");
// blank or missing question body falls back to the warning or "needs you"
assert.equal(cardLine(card({ column: "needs_you" }), { body: " \n " }), "needs you");
assert.equal(cardLine(card({ column: "needs_you" }), { body: "" }), "needs you");
assert.equal(cardLine(card({ column: "needs_you", warning: "agent died" }), { body: "  " }), "agent died");
assert.equal(cardLine(card({ column: "needs_you", warning: "agent died" }), null), "agent died");
assert.equal(cardLine(card({ column: "needs_you" }), null), "needs you");
assert.equal(cardLine(card({ column: "running", machine: mach, job: { id: "j", state: "pending" } })), "starting on mac…");
assert.equal(cardLine(card({ column: "running", machine: mach, job: { id: "j", state: "taken" } })), "starting on mac…");
assert.equal(cardLine(card({ column: "running", machine: null, job: { id: "j", state: "pending" } })), "starting…");
assert.equal(cardLine(card({ column: "running", machine: mach, terminal: "t1", job: { id: "j", state: "running" } })), "on mac/t1");
assert.equal(cardLine(card({ column: "running", machine: mach })), "on mac");
assert.equal(cardLine(card({ column: "running" })), "running");
assert.equal(cardLine(card({ column: "ready" })), "claude · pr");
assert.equal(cardLine(card({ column: "ready", model: "opus" })), "claude · pr · opus");
assert.equal(cardLine(card({ column: "done", machine: mach })), "done on mac");
assert.equal(cardLine(card({ column: "done" })), "done");
assert.equal(cardLine(card({ column: "todo" })), "claude · pr");

// cardActions
const q = { body: "?" };
assert.deepEqual(cardActions(card({ column: "todo" }), null), ["approve", "open"]);
assert.deepEqual(cardActions(card({ column: "ready" }), null), ["approve", "start", "open"]);
assert.deepEqual(cardActions(card({ column: "needs_you" }), q), ["reply", "replied", "open"]);
assert.deepEqual(cardActions(card({ column: "needs_you" }), null), ["start", "open"]);
assert.deepEqual(cardActions(card({ column: "running" }), null), ["show", "open"]);
assert.deepEqual(cardActions(card({ column: "done" }), null), ["archive", "open"]);
assert.deepEqual(cardActions(card({ column: "todo", url: null }), null), ["approve"]);
assert.deepEqual(cardActions(card({ column: "done", url: "" }), null), ["archive"]);

// machineChoices
const machines = [
  { id: "z", name: "zed", online: true, repos: ["o/r"] },
  { id: "a", name: "alpha", online: true, repos: ["o/r"] },
  { id: "off", name: "bravo", online: false, repos: ["o/r"] },
  { id: "norepo", name: "aaa", online: true, repos: ["x/y"] },
];
let mc = machineChoices(card(), machines, null);
assert.deepEqual(mc.choices.map((c) => c.id), ["a", "z", "norepo", "off"]);
assert.deepEqual(mc.choices.map((c) => c.reason), [null, null, "no o/r", "offline"]);
assert.deepEqual(mc.choices.map((c) => c.ok), [true, true, false, false]);
assert.deepEqual(mc.choices[0], { id: "a", name: "alpha", online: true, ok: true, reason: null });
assert.equal(mc.preselect, "a");
mc = machineChoices(card(), machines, "z");
assert.deepEqual(mc.choices.map((c) => c.id), ["z", "a", "norepo", "off"]);
assert.equal(mc.preselect, "z");
mc = machineChoices(card(), machines, "off");
assert.equal(mc.preselect, "a");
assert.equal(machineChoices(card(), machines, "norepo").preselect, "a");
mc = machineChoices(card(), [machines[2], machines[3]], "off");
assert.equal(mc.preselect, null);
assert.equal(machineChoices(card(), [], null).preselect, null);

// boardToastItems
const items = boardToastItems([
  card({ column: "needs_you", task: "#1", warning: "agent died" }),
  card({ column: "needs_you", task: "#2" }),
  card({ column: "done", task: "o/r#3", title: "Ship it" }),
  card({ column: "running", task: "#4", warning: "ignored" }),
]);
assert.deepEqual(items, [
  { id: "warn:#1:agent died", title: "#1 needs you", body: "agent died", level: "warning" },
  { id: "done:o/r#3", title: "o/r#3 done", body: "Ship it", level: "info" },
]);

// needs_you with both a question and a warning
const qw = { body: "Which db?" };
assert.equal(cardLine(card({ column: "needs_you", warning: "agent died" }), qw), "Which db? · ⚠ agent died");
assert.deepEqual(cardActions(card({ column: "needs_you", warning: "agent died" }), qw), ["reply", "replied", "start", "open"]);
assert.deepEqual(cardActions(card({ column: "needs_you", warning: "agent died" }), null), ["start", "open"]);

// nextBoardSeen: a snapshot of the current ids, not a growing set
const it = (id) => ({ id });
let r = nextBoardSeen(null, [it("a"), it("b")]);
assert.deepEqual(r, { seen: ["a", "b"], toasts: [], extra: 0 });
r = nextBoardSeen(["a"], [it("a"), it("b")]);
assert.deepEqual(r.toasts, [it("b")]); assert.deepEqual(r.seen, ["a", "b"]);
r = nextBoardSeen(["a", "b"], [it("b")]);
assert.deepEqual(r.seen, ["b"]);
r = nextBoardSeen(r.seen, [it("a"), it("b")]); // a left and came back
assert.deepEqual(r.toasts, [it("a")]);
const many = Array.from({ length: 600 }, (_, i) => it(`x${i}`));
r = nextBoardSeen(null, many);
assert.equal(r.seen.length, 600);
r = nextBoardSeen(r.seen, many);
assert.deepEqual(r.toasts, []); assert.equal(r.extra, 0);
r = nextBoardSeen([], [it("1"), it("2"), it("3"), it("4"), it("5")], 3);
assert.equal(r.toasts.length, 3); assert.equal(r.extra, 2);

// agentTarget
const me = { machine: { id: "m1" } };
assert.deepEqual(agentTarget({ id: "m1", name: "mac" }, "t7", me), { address: "t7", herdrMachine: null, terminal: "t7" });
assert.deepEqual(agentTarget({ id: "m2", name: "laptop" }, "t7", me), { address: "laptop/t7", herdrMachine: "laptop", terminal: "t7" });
assert.equal(agentTarget({ id: "m2", name: "laptop" }, null, me), null);
assert.equal(agentTarget(null, "t7", me), null);
assert.deepEqual(agentTarget({ id: "m2", name: "laptop" }, "t7", null), { address: "laptop/t7", herdrMachine: "laptop", terminal: "t7" });
const from = { machineId: "m2", machine: "laptop", terminal: "t9" };
assert.equal(agentTarget({ id: from.machineId, name: from.machine }, from.terminal, me).address, "laptop/t9");

// herdrKnows
assert.equal(herdrKnows({ herdrMachine: null }, []), true);
assert.equal(herdrKnows({ herdrMachine: "laptop" }, [{ name: "laptop" }]), true);
assert.equal(herdrKnows({ herdrMachine: "laptop" }, [{ name: "other" }]), false);

// tabName
assert.equal(tabName({ number: 12, title: "Fix it" }), "#12 Fix it");
const exact = "x".repeat(40 - "#12 ".length);
assert.equal(tabName({ number: 12, title: exact }), `#12 ${exact}`);
const longName = tabName({ number: 12, title: exact + "y" });
assert.equal(longName.length, 40);
assert.ok(longName.endsWith("…"));
assert.equal(tabName({ number: null, task: "task", title: "Fix it" }), "task Fix it");
assert.equal(tabName({ number: 12, title: "" }), "#12");
assert.equal(tabName({ number: 12 }), "#12");
assert.equal(tabName({ number: null, task: "o/r#3" }), "o/r#3");

// paneFor
const tLocal = agentTarget({ id: "m1", name: "mac" }, "t7", me);
const tRemote = agentTarget({ id: "m2", name: "laptop" }, "t7", me);
const panes = [
  { terminal: "t7", tab: "w1/tab1" },
  { terminal: "t7", tab: "other/w1/tab1" },
  { terminal: "laptop/t7", tab: "laptop/w1/tab2" },
];
assert.equal(paneFor(panes, tLocal), panes[0]);
assert.equal(paneFor([panes[2]], tRemote), panes[2]);
assert.equal(paneFor([panes[1], { terminal: "t7", tab: "laptop/w1/tab3" }], tRemote).tab, "laptop/w1/tab3");
assert.equal(paneFor([panes[1]], tRemote), null);
assert.equal(paneFor([{ terminal: "t8", tab: "w1/tab1" }], tLocal), null);
assert.equal(paneFor([], tLocal), null);

// spaceFor
const spaces = [
  { id: "s1", name: "work" },
  { id: "s2", name: "intercom", machine: "laptop" },
  { id: "s3", name: "intercom" },
  { id: "s4", name: "intercom", machine: null },
];
assert.equal(spaceFor(spaces, null).id, "s3");
assert.equal(spaceFor(spaces, "laptop").id, "s2");
assert.equal(spaceFor(spaces, "desk"), null);
assert.equal(spaceFor([{ id: "s1", name: "work" }], null), null);

// cardActions with show, cardLine hint
assert.deepEqual(cardActions(card({ column: "needs_you", terminal: "t1" }), q), ["reply", "replied", "show", "open"]);
assert.deepEqual(cardActions(card({ column: "needs_you", terminal: "t1" }), null), ["start", "show", "open"]);
assert.deepEqual(cardActions(card({ column: "needs_you" }), q), ["reply", "replied", "open"]);
const hintCard = card({ column: "running", machine: mach, terminal: "t1", job: { id: "j", state: "running" } });
assert.equal(cardLine(hintCard, null, true), "on mac/t1");
assert.equal(cardLine(hintCard, null), "on mac/t1");
assert.equal(cardLine(hintCard, null, false), "on mac/t1 · not in Herdr: hc machine add mac");
assert.equal(cardLine(card({ column: "needs_you", machine: mach, terminal: "t1" }), null, false), "needs you · not in Herdr: hc machine add mac");
assert.equal(cardLine(card({ column: "running", machine: mach }), null, false), "on mac");
assert.equal(cardLine(card({ column: "done", machine: mach, terminal: "t1" }), null, false), "done on mac");

// tabFor
const tabSpaces = [{ id: "s1", tabs: [{ id: "w1/tab1", named: true }] }, { id: "s2", tabs: [{ id: "laptop/w1/tab2", named: false }] }, { id: "s3" }];
assert.equal(tabFor(tabSpaces, "laptop/w1/tab2").named, false);
assert.equal(tabFor(tabSpaces, "nope"), null);
assert.equal(tabFor([], "w1/tab1"), null);
// spaceChoices
const sp = (id, name, machine) => ({ id, name, ...(machine === undefined ? {} : { machine }) });
assert.deepEqual(spaceChoices([], null, null), { choices: [{ id: null, name: "intercom", isNew: true }], preselect: { id: null, name: "intercom", isNew: true } });
const scSpaces = [sp("s1", "work", null), sp("s2", "intercom", null), sp("m/s1", "intercom", "mac"), sp("m/s2", "docs", "mac"), sp("s3", "play")];
const scLocal = spaceChoices(scSpaces, null, null);
assert.deepEqual(scLocal.choices, [{ id: "s2", name: "intercom", isNew: false }, { id: "s1", name: "work", isNew: false }, { id: "s3", name: "play", isNew: false }]);
assert.equal(scLocal.preselect, scLocal.choices[0]);
const scMac = spaceChoices(scSpaces, "mac", null);
assert.deepEqual(scMac.choices.map((c) => c.id), ["m/s1", "m/s2"]);
assert.deepEqual(spaceChoices([sp("m/s2", "docs", "mac")], "mac", null).choices[0], { id: null, name: "intercom", isNew: true });
assert.equal(spaceChoices(scSpaces, null, { id: "s1", name: "x" }).preselect.id, "s1");
assert.equal(spaceChoices(scSpaces, null, { id: "gone", name: "play" }).preselect.id, "s3");
assert.equal(spaceChoices(scSpaces, null, { id: "gone", name: "gone" }).preselect.id, "s2");

// resolveSpace
assert.equal(resolveSpace(scSpaces, null, { id: "s1", name: "x" }).id, "s1");
assert.equal(resolveSpace(scSpaces, null, { id: "gone", name: "play" }).id, "s3");
assert.equal(resolveSpace(scSpaces, null, { id: "gone", name: "gone" }).id, "s2");
assert.equal(resolveSpace(scSpaces, null, null).id, "s2");
assert.equal(resolveSpace(scSpaces, "mac", { id: "s1", name: "work" }).id, "m/s1");
assert.equal(resolveSpace(scSpaces, "mac", { id: "m/s2", name: "docs" }).id, "m/s2");
assert.equal(resolveSpace([sp("s1", "work", null)], null, null), null);
assert.equal(resolveSpace([], "mac", { id: "a", name: "b" }), null);

// shouldAutoOpen
const aoNow = 1_000_000_000;
const aoCard = card({ column: "running", machine: { id: "m1", name: "mac" }, terminal: "t1" });
const aoSaved = { machineId: "m1", id: "s1", name: "work", at: aoNow - 60_000 };
assert.equal(shouldAutoOpen(aoCard, aoSaved, null, aoNow), true);
assert.equal(shouldAutoOpen(card({ ...aoCard, column: "ready" }), aoSaved, null, aoNow), false);
assert.equal(shouldAutoOpen(card({ ...aoCard, terminal: null }), aoSaved, null, aoNow), false);
assert.equal(shouldAutoOpen(aoCard, null, null, aoNow), false);
assert.equal(shouldAutoOpen(aoCard, { ...aoSaved, machineId: "m2" }, null, aoNow), false);
assert.equal(shouldAutoOpen(aoCard, { ...aoSaved, at: aoNow - 31 * 60_000 }, null, aoNow), false);
assert.equal(shouldAutoOpen(aoCard, { ...aoSaved, at: aoNow - 30 * 60_000 }, null, aoNow), true);
assert.equal(shouldAutoOpen(aoCard, aoSaved, "1", aoNow), false);

// spaceForCard
const sfc = { machineId: "m1", id: "s1", name: "work", at: 1 };
assert.equal(spaceForCard(sfc, card({ machine: { id: "m1", name: "mac" } })), sfc);
assert.equal(spaceForCard(sfc, card({ machine: { id: "m2", name: "mac2" } })), null);
assert.equal(spaceForCard(sfc, card({ machine: null })), null);
assert.equal(spaceForCard(null, card({ machine: { id: "m1", name: "mac" } })), null);

console.log("PASS");

// kanban columns: order, titles, color keys
assert.deepEqual(KANBAN_COLUMNS.map((c) => c.slice(0, 3)), [["needs_you", "NEEDS YOU", "blocked"], ["running", "RUNNING", "working"], ["ready", "Ready", "ansi3"], ["in_progress", "In progress", "ansi4"], ["in_review", "In review", "ansi5"], ["done", "Done", "done"]]);
assert.ok(KANBAN_COLUMNS.every((c) => typeof c[3] === "string" && c[3].length > 0));
let kc = kanbanColumns([]);
assert.deepEqual(kc.map((c) => [c.key, c.title, c.color, c.count, c.cards.length, c.more]), KANBAN_COLUMNS.map(([k, t, c]) => [k, t, c, 0, 0, 0]));

// which column: intercom state first, then the GitHub Status, then what intercom will write
assert.equal(kanbanKey(card({ column: "needs_you", status: "In progress" })), "needs_you");
assert.equal(kanbanKey(card({ column: "running", status: "Ready" })), "running");
assert.equal(kanbanKey(card({ column: "ready", status: "Ready" })), "ready");
assert.equal(kanbanKey(card({ column: "ready", status: null })), "ready");
assert.equal(kanbanKey(card({ column: "ready", status: "In progress" })), "in_progress");
assert.equal(kanbanKey(card({ column: "done", status: "In review", doneTarget: "local" })), "in_review");
assert.equal(kanbanKey(card({ column: "done", status: "Done", doneTarget: "pr-ready" })), "done");
assert.equal(kanbanKey(card({ column: "done", status: "In progress", doneTarget: "draft-pr" })), "in_review");
assert.equal(kanbanKey(card({ column: "done", status: null, doneTarget: "local" })), "done");
assert.equal(kanbanKey(card({ column: "todo", status: "Backlog" })), null);
assert.equal(kanbanKey(card({ column: "weird" })), null);

// filter across columns, number sort, backlog and unknown columns left out
kc = kanbanColumns([
  card({ number: 5, column: "ready", title: "login a" }), card({ number: 3, column: "ready", title: "login b" }),
  card({ number: 9, column: "running", title: "other" }), card({ number: 7, column: "weird", title: "login" }),
  card({ number: 4, column: "needs_you", title: "login c" }), card({ number: 8, column: "todo", title: "login d" }),
  card({ number: 6, column: "ready", status: "In progress" }),
]);
assert.deepEqual(kc[2].cards.map((c) => c.number), [3, 5]);
assert.deepEqual(kc[3].cards.map((c) => c.number), [6]);
assert.equal(kc.reduce((n, c) => n + c.count, 0), 5);
kc = kanbanColumns([card({ number: 5, column: "ready", title: "login a" }), card({ number: 9, column: "running", title: "other" }), card({ number: 4, column: "needs_you", title: "Login c" })], { filter: "login" });
assert.deepEqual(kc.map((c) => c.count), [1, 0, 1, 0, 0, 0]);
assert.equal(backlogCount([card({ column: "todo", title: "a" }), card({ column: "todo", title: "b" }), card({ column: "ready" })]), 2);
assert.equal(backlogCount([card({ column: "todo", title: "login" }), card({ column: "todo", title: "b" })], "login"), 1);

// limit 30 with more (not for NEEDS YOU or RUNNING); done and in review newest first
const manyReady = Array.from({ length: 35 }, (_, i) => card({ number: 100 - i, column: "ready" }));
kc = kanbanColumns(manyReady);
assert.equal(kc[2].count, 35); assert.equal(kc[2].cards.length, 30); assert.equal(kc[2].more, 5);
assert.equal(kc[2].cards[0].number, 66);
assert.equal(kanbanColumns(manyReady, { limits: { ready: 60 } })[2].more, 0);
const manyNeeds = Array.from({ length: 35 }, (_, i) => card({ number: i + 1, column: "needs_you" }));
assert.equal(kanbanColumns(manyNeeds)[0].cards.length, 35);
kc = kanbanColumns([card({ number: 1, column: "done", status: "Done", ghUpdatedAt: null }), card({ number: 2, column: "done", status: "Done", ghUpdatedAt: "2026-01-02" }), card({ number: 3, column: "done", status: "Done", ghUpdatedAt: "2026-01-03" })], { limits: { done: 2 } });
assert.deepEqual(kc[5].cards.map((c) => c.number), [3, 2]);
assert.equal(kc[5].count, 3); assert.equal(kc[5].more, 1);
kc = kanbanColumns([card({ number: 1, column: "done", status: "In review", ghUpdatedAt: "2026-01-01" }), card({ number: 2, column: "done", status: "In review", ghUpdatedAt: "2026-01-02" })]);
assert.deepEqual(kc[4].cards.map((c) => c.number), [2, 1]);

// repo colors
assert.deepEqual(REPO_COLORS, ["ansi4", "ansi5", "ansi6", "ansi2", "ansi3", "ansi1"]);
for (const r of ["acme/api", "acme/web", "o/r", "x"]) { assert.ok(REPO_COLORS.includes(repoColor(r))); assert.equal(repoColor(r), repoColor(r)); }
assert.equal(repoColor(null), REPO_COLORS[0]);
assert.ok(new Set(Array.from({ length: 40 }, (_, i) => repoColor(`acme/repo${i}`))).size > 1);

// meta line
assert.equal(metaLine(card({ repo: "acme/api", harness: "claude-code", model: "opus", effort: "high", doneTarget: "pr-ready" })), "api · claude-code · opus · high · pr-ready");
assert.equal(metaLine(card({ repo: null, harness: "codex", model: null, effort: null, doneTarget: "local" })), "codex · local");
assert.equal(metaLine(card({ repo: "api", harness: "", model: "", doneTarget: null })), "api");

// status lines
assert.deepEqual(statusLines(card()), []);
assert.deepEqual(statusLines(card({ lastStatus: null })), []);
assert.deepEqual(statusLines(card({ lastStatus: { body: "\u25ce goal\n\n  \u2713 done  \n", at: "x" } })), ["\u25ce goal", "\u2713 done"]);
assert.deepEqual(statusLines(card({ lastStatus: { body: "1\n2\n3\n4\n5", at: "x" } })), ["1", "2", "3"]);
const longLine = statusLines(card({ lastStatus: { body: "a".repeat(200), at: "x" } }))[0];
assert.equal(longLine.length, 120); assert.ok(longLine.endsWith("\u2026"));
assert.equal(statusLines(card({ lastStatus: { body: "b".repeat(120), at: "x" } }))[0].length, 120);

// target tags
const tags = { none: ["None", "dim"], local: ["Local commit", "ansi3"], "draft-pr": ["Draft PR", "ansi6"], "pr-ready": ["PR ready", "ansi4"], merged: ["Merged", "done"] };
for (const [t, [label, color]] of Object.entries(tags)) assert.deepEqual(targetTag(card({ column: "done", doneTarget: t })), { label, color });
assert.equal(targetTag(card({ column: "running", doneTarget: "merged" })), null);

// priority colors
assert.equal(priorityColor("P0"), "blocked"); assert.equal(priorityColor("P1"), "ansi1"); assert.equal(priorityColor("P2"), "ansi3");
assert.equal(priorityColor("P3"), "dim"); assert.equal(priorityColor(""), null); assert.equal(priorityColor(null), null);

// header counts
assert.deepEqual(headerCounts([card({ column: "running" }), card({ column: "running" }), card({ column: "needs_you" }), card({ column: "todo" }), card({ column: "done" })]), { running: 2, needsYou: 1, total: 4 });
assert.deepEqual(headerCounts([]), { running: 0, needsYou: 0, total: 0 });

// needs-you count: cards plus questions without a card
const nyCards = [card({ task: "#1", column: "needs_you" }), card({ task: "#2", column: "running" }), card({ task: "#3", column: "needs_you" })];
assert.equal(needsYouCount([], []), 0);
assert.equal(needsYouCount(nyCards, []), 2);
assert.equal(needsYouCount(nyCards, [{ kind: "question", task: "#1", short: "a" }, { kind: "request", task: "#2", short: "b" }]), 2);
assert.equal(needsYouCount(nyCards, [{ kind: "question", task: "#9", short: "c" }, { kind: "request", task: null, short: "d" }, { kind: "status", task: "#8", short: "e" }]), 4);

// approve catalog helpers
const cat = [
  { harness: "claude-code", label: "Claude Code", models: [{ id: null, label: "Default", efforts: ["low", "high"] }, { id: "c1", label: "C1", efforts: ["low", "high"] }] },
  { harness: "codex", label: "Codex", models: [{ id: null, label: "Default", efforts: ["low"] }, { id: "x1", label: "X1", efforts: ["low", "ultra"] }, { id: "x2", label: "X2", efforts: [] }] },
];
assert.equal(providerOf(cat, "codex").label, "Codex");
assert.equal(providerOf(cat, "vim"), null);
assert.equal(providerOf(undefined, "codex"), null);
assert.deepEqual(modelChoices(cat, "codex", null).map((m) => m.id), [null, "x1", "x2"]);
assert.deepEqual(modelChoices(cat, "codex", "").map((m) => m.id), [null, "x1", "x2"]);
assert.deepEqual(modelChoices(cat, "codex", "x1").map((m) => m.id), [null, "x1", "x2"]);
assert.deepEqual(modelChoices(cat, "codex", "old"), [...cat[1].models, { id: "old", label: "old (not in list)", efforts: [] }]);
assert.deepEqual(modelChoices(cat, "vim", "old").map((m) => m.id), ["old"]);
assert.deepEqual(effortChoices(cat, "codex", "x1"), ["low", "ultra"]);
assert.deepEqual(effortChoices(cat, "codex", null), ["low"]);
assert.deepEqual(effortChoices(cat, "codex", "x2"), []);
assert.deepEqual(effortChoices(cat, "codex", "old"), []);
assert.deepEqual(effortChoices(cat, "vim", null), []);
assert.deepEqual(fixChoice(cat, { harness: "codex", model: "c1", effort: "low" }, "harness"), { harness: "codex", model: null, effort: null });
assert.deepEqual(fixChoice(cat, { harness: "codex", model: "x1", effort: "ultra" }, "model"), { harness: "codex", model: "x1", effort: "ultra" });
assert.deepEqual(fixChoice(cat, { harness: "codex", model: null, effort: "ultra" }, "model"), { harness: "codex", model: null, effort: null });
assert.deepEqual(fixChoice(cat, { harness: "codex", model: "x2", effort: "low" }, "model"), { harness: "codex", model: "x2", effort: null });

// labels
const lab = (...names) => names.map((n, i) => ({ name: n, color: i % 2 ? null : "d73a4a" }));
assert.deepEqual(cardLabels({}, 3), { shown: [], more: 0 });
assert.deepEqual(cardLabels({ labels: lab("a", "b") }, 3), { shown: lab("a", "b"), more: 0 });
assert.deepEqual(cardLabels({ labels: lab("a", "b", "c", "d", "e") }, 3), { shown: lab("a", "b", "c"), more: 2 });
assert.deepEqual(cardLabels({ labels: lab("needs-you", "a") }, 3), { shown: lab("needs-you", "a").slice(1), more: 0 });
assert.equal(cardLabels({ labels: lab("needs-you") }, 3).shown.length, 0);
assert.equal(cardLabels({ labels: lab("a", "needs-you", "b", "c", "d") }, 3).more, 1);
// the filter matches label names, not the hidden needs-you one
const labeled = card({ number: 7, title: "Plain", labels: [{ name: "Bug", color: "d73a4a" }, { name: "needs-you", color: null }] });
assert.ok(matchesFilter(labeled, "bug"));
assert.ok(matchesFilter(labeled, " BU "));
assert.ok(!matchesFilter(labeled, "needs"));
assert.ok(!matchesFilter(card({ number: 8, title: "x" }), "bug"));
// luminance and contrast follow WCAG
assert.equal(luminance("#000000"), 0);
assert.ok(Math.abs(luminance("#ffffff") - 1) < 1e-9);
assert.equal(luminance("nope"), null);
assert.ok(Math.abs(contrast("#000000", "#ffffff") - 21) < 1e-9);
assert.equal(contrast("#fff", "#000000"), null);
assert.ok(isLightTheme({ background: "#ffffff" }));
assert.ok(!isLightTheme({ background: "#101418" }));
assert.ok(!isLightTheme({}));
// label style: 22% alpha on dark, 16% on light, solid dot, ring when it vanishes into the background
assert.deepEqual(labelStyle("D73A4A", false), { bg: "#d73a4a38", dot: "#d73a4a", ring: false });
assert.deepEqual(labelStyle("#d73a4a", true), { bg: "#d73a4a29", dot: "#d73a4a", ring: false });
assert.equal(labelStyle("ffffff", true).ring, true);
assert.equal(labelStyle("ffffff", false).ring, false);
assert.equal(labelStyle("000000", false).ring, true);
assert.equal(labelStyle("000000", true).ring, false);
assert.equal(labelStyle("ffffff", false, "#ffffff").ring, true, "the theme's own background decides when given");
assert.deepEqual(labelStyle(null, false), { bg: "#ededed38", dot: "#ededed", ring: false });
assert.equal(labelStyle("zz", true).ring, true);
// issue drawer helpers
{
  const now = Date.parse("2024-03-10T12:00:00Z");
  assert.equal(timeAgo("2024-03-10T11:59:40Z", now), "just now");
  assert.equal(timeAgo("2024-03-10T11:30:00Z", now), "30m ago");
  assert.equal(timeAgo("2024-03-10T07:00:00Z", now), "5h ago");
  assert.equal(timeAgo("2024-03-07T12:00:00Z", now), "3d ago");
  assert.equal(timeAgo("2023-12-10T12:00:00Z", now), "3mo ago");
  assert.equal(timeAgo("2021-03-10T12:00:00Z", now), "3y ago");
  assert.equal(timeAgo("2025-01-01T00:00:00Z", now), "just now"); // a clock a little behind
  assert.equal(timeAgo("garbage", now), "");
  assert.equal(dateText("2024-03-01T23:59:00Z"), "Mar 1, 2024");
  assert.equal(dateText(null), "");
  assert.equal(initials("alice-b"), "AB");
  assert.equal(initials("alice"), "AL");
  assert.equal(initials("x"), "X");
  assert.equal(initials(null), "?");
  assert.deepEqual(statePill({ state: "open" }), { label: "Open", color: "ansi2" });
  assert.deepEqual(statePill({ state: "closed", stateReason: "completed" }), { label: "Closed", color: "ansi5" });
  assert.deepEqual(statePill({ state: "closed", stateReason: null }), { label: "Closed", color: "ansi5" });
  assert.deepEqual(statePill({ state: "closed", stateReason: "not_planned" }), { label: "Closed as not planned", color: "dim" });
  assert.equal(columnTitle(card({ column: "ready", status: "In progress" })), "In progress");
  assert.equal(columnTitle(card({ column: "needs_you" })), "NEEDS YOU");
  assert.equal(columnTitle(card({ column: "todo" })), "Backlog");

  const text = (r) => r.segments.map((s) => s.label?.name ?? s.text).join("");
  const line = (e, repo = "o/r") => `${eventRow(e, repo).actor} ${text(eventRow(e, repo))}`;
  const ev = (o) => ({ actor: "alice", at: "2024-03-01T00:00:00Z", ...o });
  assert.equal(line(ev({ kind: "labeled", label: { name: "bug", color: "d73a4a" } })), "alice added the bug label");
  assert.equal(line(ev({ kind: "unlabeled", label: { name: "bug", color: "d73a4a" } })), "alice removed the bug label");
  assert.deepEqual(eventRow(ev({ kind: "labeled", label: { name: "bug", color: "d73a4a" } })).segments[1], { label: { name: "bug", color: "d73a4a" } });
  assert.equal(line(ev({ kind: "closed", stateReason: "completed" })), "alice closed this as completed");
  assert.equal(line(ev({ kind: "closed", stateReason: "not_planned" })), "alice closed this as not planned");
  assert.equal(line(ev({ kind: "closed", stateReason: null })), "alice closed this");
  assert.equal(eventRow(ev({ kind: "closed", stateReason: "not_planned" })).color, "dim");
  assert.equal(line(ev({ kind: "reopened" })), "alice reopened this");
  assert.equal(line(ev({ kind: "assigned", assignee: "bob" })), "alice assigned bob");
  assert.equal(line(ev({ kind: "assigned", assignee: "alice" })), "alice self-assigned this");
  assert.equal(line(ev({ kind: "unassigned", assignee: "bob" })), "alice unassigned bob");
  assert.equal(line(ev({ kind: "renamed", from: "A", to: "B" })), 'alice changed the title "A" to "B"');
  const src = { number: 12, title: "Fix it", url: "https://github.com/o/r/pull/12", repo: "o/r", type: "pull" };
  assert.equal(line(ev({ kind: "cross_referenced", source: src })), "alice mentioned this in #12 Fix it");
  assert.equal(eventRow(ev({ kind: "cross_referenced", source: src })).segments[1].url, src.url);
  assert.equal(line(ev({ kind: "cross_referenced", source: { ...src, repo: "o/other" } })), "alice mentioned this in o/other#12 Fix it");
  assert.equal(line(ev({ kind: "cross_referenced", source: null })), "alice mentioned this in");
  assert.equal(line(ev({ kind: "connected", subject: src })), "alice linked #12 Fix it");
  assert.equal(line(ev({ kind: "referenced", commit: { oid: "abc1234", message: "Fix", url: "https://x/c" } })), "alice referenced this in commit abc1234 Fix");
  assert.equal(line(ev({ kind: "referenced", commit: null })), "alice referenced this in a commit");
  assert.equal(line(ev({ kind: "status_changed", from: "Ready", to: "In progress" })), "alice moved this from Ready to In progress");
  assert.equal(line(ev({ kind: "status_changed", actor: null, from: null, to: "Ready" })), "Project set the Status to Ready");
  assert.equal(line(ev({ kind: "reopened", actor: null })), "Someone reopened this");
  assert.equal(line(ev({ kind: "weird" })), "alice weird");

  const tl = [{ kind: "comment", body: "**ana (via intercom)**\nhello there" }, { kind: "labeled" }];
  assert.deepEqual(pendingComments([{ text: "hello there", at: now - 5000 }, { text: "other", at: now - 5000 }], tl, now), [{ text: "other", at: now - 5000 }]);
  assert.deepEqual(pendingComments([{ text: "other", at: now - 130000 }], tl, now), []);

  assert.deepEqual(propertyRows(card({ priority: "P1", size: "M", harness: "claude-code", model: "m1", effort: null, doneTarget: "pr-ready", machine: { name: "laptop-2" }, terminal: "t7", branch: "issue-1" })), [
    ["Priority", "P1"], ["Size", "M"], ["Agent", "claude-code · m1"], ["Target", "pr-ready"], ["Machine", "laptop-2 / t7"], ["Branch", "issue-1"],
  ]);
  assert.deepEqual(propertyRows(card({ harness: null, doneTarget: null })), []);
}

// ---------- filters, sort, selection ----------
{
  const { sortChoices, filterOptions, applyFilters, sortCards, moveSelection, parsePrefs, filterSummary, NO_LABELS, emptyFilters } = await import("../board.js");
  const L = (name, color = "ff0000") => ({ name, color });
  const cs = [
    card({ number: 1, title: "b one", repo: "o/a", assignees: ["ann", "bob"], labels: [L("bug"), L("needs-you")], ghUpdatedAt: "2026-01-03" }),
    card({ number: 2, title: "A two", repo: "o/a", assignees: ["ann"], labels: [L("bug"), L("ui", "00ff00")], ghUpdatedAt: "2026-01-01" }),
    card({ number: 3, title: "c three", repo: "o/b", assignees: [], labels: [], ghUpdatedAt: null }),
    card({ number: 10, title: "d ten", repo: "o/b", labels: undefined, ghUpdatedAt: "2026-01-02" }),
  ];
  // options and counts
  assert.deepEqual(filterOptions(cs, "assignee").map((o) => [o.id, o.count]), [["ann", 2], ["bob", 1]]);
  assert.deepEqual(filterOptions(cs, "repo").map((o) => [o.id, o.count]), [["o/a", 2], ["o/b", 2]]);
  const lo = filterOptions(cs, "label");
  assert.deepEqual(lo.map((o) => [o.id, o.count]), [[NO_LABELS, 2], ["bug", 2], ["ui", 1]]); // needs-you is not an option
  assert.equal(lo[0].label, "No labels");
  assert.equal(lo[2].color, "00ff00");
  assert.deepEqual(filterOptions([], "label").map((o) => o.count), [0]);
  assert.deepEqual(filterOptions(cs, "nope"), []);
  // applying
  const nums = (l) => l.map((c) => c.number);
  assert.equal(applyFilters(cs, emptyFilters()), cs);
  assert.equal(applyFilters(cs, undefined), cs);
  assert.deepEqual(nums(applyFilters(cs, { ...emptyFilters(), assignee: ["bob"] })), [1]);
  assert.deepEqual(nums(applyFilters(cs, { ...emptyFilters(), assignee: ["bob", "ann"] })), [1, 2]); // OR within
  assert.deepEqual(nums(applyFilters(cs, { ...emptyFilters(), assignee: ["ann"], repo: ["o/b"] })), []); // AND between
  assert.deepEqual(nums(applyFilters(cs, { ...emptyFilters(), label: [NO_LABELS] })), [3, 10]);
  assert.deepEqual(nums(applyFilters(cs, { ...emptyFilters(), label: [NO_LABELS, "ui"] })), [2, 3, 10]);
  assert.deepEqual(nums(applyFilters(cs, { ...emptyFilters(), label: ["needs-you"] })), []);
  assert.deepEqual(nums(applyFilters(cs, { ...emptyFilters(), label: ["bug"], repo: ["o/a"] })), [1, 2]);
  // sorting
  assert.equal(sortCards(cs, { key: "board", dir: "desc" }), cs);
  assert.equal(sortCards(cs, null), cs);
  assert.deepEqual(nums(sortCards(cs, { key: "number", dir: "desc" })), [10, 3, 2, 1]);
  assert.deepEqual(nums(sortCards(cs, { key: "number", dir: "asc" })), [1, 2, 3, 10]);
  assert.deepEqual(nums(sortCards(cs, { key: "updated", dir: "asc" })), [2, 10, 1, 3]);
  assert.deepEqual(nums(sortCards(cs, { key: "updated", dir: "desc" })), [1, 10, 2, 3]); // no time: last both ways
  assert.deepEqual(nums(sortCards(cs, { key: "title", dir: "asc" })), [2, 1, 3, 10]); // case-insensitive
  assert.deepEqual(nums(sortCards(cs, { key: "title", dir: "desc" })), [10, 3, 1, 2]);
  assert.deepEqual(nums(sortCards(cs, { key: "created", dir: "desc" })), [1, 2, 3, 10]); // no creation time: by number
  assert.deepEqual(sortChoices(cs).map((k) => k[0]), ["board", "updated", "number", "title"]);
  const cr = [card({ number: 1, ghCreatedAt: "2026-02-01" }), card({ number: 2, ghCreatedAt: "2026-01-01" })];
  assert.deepEqual(nums(sortCards(cr, { key: "created", dir: "asc" })), [2, 1]);
  assert.deepEqual(nums(sortCards(cr, { key: "created", dir: "desc" })), [1, 2]);
  assert.ok(sortChoices(cr).some((k) => k[0] === "created"));
  assert.deepEqual(nums(cs), [1, 2, 3, 10]); // the input is not changed
  // kanban and panel apply the sort inside each column
  const kc = kanbanColumns([card({ number: 1, column: "running" }), card({ number: 2, column: "running" })], { sort: { key: "number", dir: "desc" } });
  assert.deepEqual(nums(kc.find((c) => c.key === "running").cards), [2, 1]);
  assert.deepEqual(nums(groupCards([card({ number: 1, column: "ready" }), card({ number: 2, column: "ready" })], { sort: { key: "number", dir: "desc" } }).find((s) => s.key === "ready").cards), [2, 1]);
  // stored choices
  assert.deepEqual(parsePrefs("junk"), { filters: emptyFilters(), sort: { key: "board", dir: "asc" } });
  assert.deepEqual(parsePrefs(JSON.stringify({ filters: { label: ["bug", 3], x: ["y"] }, sort: { key: "title", dir: "desc" } })), { filters: { assignee: [], label: ["bug"], repo: [] }, sort: { key: "title", dir: "desc" } });
  assert.equal(parsePrefs(JSON.stringify({ sort: { key: "weird" } })).sort.key, "board");
  // button text
  assert.equal(filterSummary("label", [], lo), "Label");
  assert.equal(filterSummary("label", ["bug"], lo), "Label: bug");
  assert.equal(filterSummary("label", ["bug", "ui"], lo), "Label: bug +1");
  assert.equal(filterSummary("label", [NO_LABELS, "ui", "bug"], lo), "Label: No labels +2");
  assert.equal(filterSummary("repo", ["gone"], []), "Repo: gone");
  // keyboard selection: columns are arrays of ids
  const cols = [["a", "b", "c"], [], ["d"], ["e", "f"]];
  assert.equal(moveSelection(cols, null, "j"), "a");
  assert.equal(moveSelection(cols, "gone", "l"), "a");
  assert.equal(moveSelection(cols, "a", "j"), "b");
  assert.equal(moveSelection(cols, "c", "down"), "c");
  assert.equal(moveSelection(cols, "a", "k"), "a");
  assert.equal(moveSelection(cols, "b", "up"), "a");
  assert.equal(moveSelection(cols, "b", "l"), "d"); // skips the empty column, row clamped
  assert.equal(moveSelection(cols, "d", "right"), "e");
  assert.equal(moveSelection(cols, "f", "l"), "f"); // last column
  assert.equal(moveSelection(cols, "f", "h"), "d");
  assert.equal(moveSelection(cols, "a", "h"), "a"); // first column
  assert.equal(moveSelection(cols, "c", "l"), "d");
  assert.equal(moveSelection(cols, "f", "left"), "d");
  assert.equal(moveSelection([[], []], "a", "j"), null);
  assert.equal(moveSelection([], null, "j"), null);
  assert.equal(moveSelection(cols, "b", "x"), "b"); // not a move key
}

// card fields (#114) and the Done split (#118)
{
  const { sinceText, subIssueProgress, assigneeAvatars, loginColor, isClosed, sortCards } = await import("../board.js");
  const now = Date.parse("2026-06-10T12:00:00Z");
  const ago = (sec) => new Date(now - sec * 1000).toISOString();
  const D = 86400;
  for (const [sec, want] of [[59, "now"], [60, "1m"], [59 * 60, "59m"], [3600, "1h"], [23 * 3600, "23h"], [D, "1d"], [6 * D, "6d"], [7 * D, "1w"],
    [52 * 7 * D, "52w"], [365 * D, "1y"], [-3600, "now"]]) assert.equal(sinceText(ago(sec), now), want, `sinceText ${sec}`);
  assert.equal(sinceText("junk", now), "");
  assert.equal(sinceText(undefined, now), "");
  assert.equal(sinceText(ago(21 * D), now), "3w");

  assert.deepEqual(subIssueProgress({ subIssues: { total: 5, done: 2 } }), { text: "2/5", fraction: 0.4 });
  assert.equal(subIssueProgress({ subIssues: null }), null);
  assert.equal(subIssueProgress({}), null);
  assert.equal(subIssueProgress({ subIssues: { total: 0, done: 0 } }), null);
  assert.deepEqual(subIssueProgress({ subIssues: { total: 2, done: 9 } }), { text: "2/2", fraction: 1 });
  assert.deepEqual(subIssueProgress({ subIssues: { total: 2, done: -3 } }), { text: "0/2", fraction: 0 });

  const av = assigneeAvatars({ assignees: ["alice-b", "bob", "cy", "dee", "eve"] }, 3);
  assert.deepEqual(av.shown.map((x) => x.text), ["AB", "BO", "CY"]);
  assert.equal(av.more, 2);
  assert.equal(assigneeAvatars({ assignees: ["a", "b", "c"] }).more, 0);
  assert.deepEqual(assigneeAvatars({ assignees: [] }), { shown: [], more: 0 });
  assert.deepEqual(assigneeAvatars({}), { shown: [], more: 0 });

  assert.ok(REPO_COLORS.includes(loginColor("alice")));
  assert.equal(loginColor("alice"), loginColor("alice"));
  assert.equal(loginColor("alice"), loginColor("ALICE"));
  assert.ok(new Set(Array.from({ length: 40 }, (_, i) => loginColor(`user${i}`))).size > 1);

  assert.ok(isClosed({ issueState: "closed" }));
  assert.ok(!isClosed({ issueState: "open" }) && !isClosed({ issueState: null }) && !isClosed({}));

  // Done: today's cards stay, older ones go to the archive; local midnight on both sides
  const nowL = new Date(2026, 5, 10, 15, 0, 0).getTime();
  const at = (d, h, m = 0, s = 0) => new Date(2026, 5, d, h, m, s).toISOString();
  const done = (number, colSince, o = {}) => card({ number, column: "done", status: "Done", colSince, ghUpdatedAt: colSince, ...o });
  const doneCol = (cols) => cols.find((c) => c.key === "done");
  const cols = kanbanColumns([done(1, at(10, 0)), done(2, at(9, 23, 59, 59)), done(3, at(10, 9)), done(4, at(1, 8)), done(5, undefined), done(7, null),
    card({ number: 6, column: "done", status: "In review", colSince: at(1, 8), ghUpdatedAt: at(1, 8) })], { now: nowL });
  let d = doneCol(cols);
  assert.deepEqual(d.cards.map((c) => c.number).sort(), [1, 3, 5, 7]); // exactly midnight is today; a missing colSince counts as today
  assert.equal(d.count, 4);
  assert.deepEqual(d.archived.cards.map((c) => c.number), [2, 4]);
  assert.deepEqual([d.archived.count, d.archived.more], [2, 0]);
  assert.equal(cols.find((c) => c.key === "in_review").count, 1); // In review is unaffected
  assert.equal(cols.find((c) => c.key === "in_review").archived, undefined);
  assert.equal(cols.find((c) => c.key === "ready").archived, undefined);

  const many = Array.from({ length: 70 }, (_, i) => done(100 + i, at(1, 8)));
  let a = doneCol(kanbanColumns(many, { now: nowL })).archived;
  assert.deepEqual([a.count, a.cards.length, a.more], [70, 30, 40]);
  a = doneCol(kanbanColumns(many, { now: nowL, limits: { archive: 60 } })).archived;
  assert.deepEqual([a.count, a.cards.length, a.more], [70, 60, 10]);
  a = doneCol(kanbanColumns(many, { now: nowL, limits: { archive: 90 } })).archived;
  assert.deepEqual([a.cards.length, a.more], [70, 0]);

  // the filter applies before the split (both sides), and so does the sort
  const mixed = [done(1, at(10, 1), { title: "needle today" }), done(2, at(1, 1), { title: "needle old" }), done(3, at(1, 2), { title: "other old" }), done(4, at(10, 2), { title: "other today" })];
  d = doneCol(kanbanColumns(mixed, { now: nowL, filter: "needle" }));
  assert.deepEqual([d.count, d.archived.count], [1, 1]);
  assert.deepEqual([d.cards[0].number, d.archived.cards[0].number], [1, 2]);
  d = doneCol(kanbanColumns(mixed, { now: nowL, sort: { key: "number", dir: "desc" } }));
  assert.deepEqual(d.cards.map((c) => c.number), [4, 1]);
  assert.deepEqual(d.archived.cards.map((c) => c.number), [3, 2]);
  d = doneCol(kanbanColumns(mixed, { now: nowL, sort: { key: "number", dir: "asc" } }));
  assert.deepEqual(d.archived.cards.map((c) => c.number), [2, 3]);
  assert.ok(sortCards);
}
// sync line
const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const at = (secAgo) => new Date(NOW - secAgo * 1000).toISOString();
assert.equal(agoText(at(5), NOW), "just now");
assert.equal(agoText(at(-30), NOW), "just now");
assert.equal(agoText(at(60), NOW), "1 min ago");
assert.equal(agoText(at(120), NOW), "2 min ago");
assert.equal(agoText(at(3599), NOW), "59 min ago");
assert.equal(agoText(at(7200), NOW), "2 h ago");
assert.equal(agoText(at(3 * 86400), NOW), "3 d ago");
assert.equal(agoText("nope", NOW), "");
assert.equal(agoText(null, NOW), "");
const sy = (o) => ({ configured: true, lastOkAt: null, lastErrorAt: null, lastError: null, nextAt: null, ...o });
assert.equal(syncLine(undefined, NOW), null);
assert.equal(syncLine({ configured: false, lastOkAt: null, lastErrorAt: null, lastError: null, nextAt: null }, NOW), null);
assert.deepEqual(syncLine(sy({}), NOW), { text: "not synced yet", failed: false });
assert.deepEqual(syncLine(sy({ lastOkAt: at(120) }), NOW), { text: "synced 2 min ago", failed: false });
assert.deepEqual(syncLine(sy({ lastOkAt: at(300), lastErrorAt: at(60), lastError: "rate limited" }), NOW), { text: "sync failed 1 min ago: rate limited", failed: true });
assert.deepEqual(syncLine(sy({ lastErrorAt: at(60), lastError: "boom" }), NOW), { text: "sync failed 1 min ago: boom", failed: true });
assert.deepEqual(syncLine(sy({ lastOkAt: at(10), lastErrorAt: at(300), lastError: "old" }), NOW), { text: "synced just now", failed: false });
assert.equal(syncLine(sy({ lastErrorAt: at(60), lastError: "x".repeat(200) }), NOW).text.length, "sync failed 1 min ago: ".length + 80);
assert.equal(syncLine(sy({ lastErrorAt: at(60), lastError: "a\nb" }), NOW).text, "sync failed 1 min ago: a b");

// table view (#119)
{
  const t = (o) => card({ column: "ready", status: "Ready", ...o });
  const cards = [
    t({ number: 3, title: "banana", priority: "P2", size: "L", labels: [{ name: "zeta", color: null }], assignees: ["bo"], ghUpdatedAt: "2024-01-03T00:00:00Z" }),
    t({ number: 1, title: "Apple", priority: "P0", size: "XS", assignees: ["ana"], ghUpdatedAt: "2024-01-01T00:00:00Z" }),
    t({ number: 2, title: "cherry", priority: null, size: "M", labels: [{ name: "bug", color: null }], ghUpdatedAt: null }),
    card({ number: 9, column: "todo" }),
    card({ number: 4, column: "needs_you", ghUpdatedAt: "2024-01-02T00:00:00Z" }),
    card({ number: 5, column: "done", status: "Done", ghUpdatedAt: "2024-01-01T00:00:00Z" }),
    card({ number: 6, column: "done", status: "Done", ghUpdatedAt: "2024-01-05T00:00:00Z" }),
  ];
  const nums = (sort) => tableRows(cards, sort).map((c) => c.number);
  assert.deepEqual(nums(null), [4, 1, 2, 3, 6, 5], "board order: kanban column by column, Done newest first, backlog left out");
  assert.deepEqual(nums({ key: "board", dir: "asc" }), [4, 1, 2, 3, 6, 5]);
  assert.deepEqual(nums({ key: "number", dir: "desc" }), [6, 5, 4, 3, 2, 1]);
  assert.deepEqual(tableRows(cards, { key: "title", dir: "asc" }).map((c) => c.title).slice(-3), ["Apple", "banana", "cherry"]);
  assert.deepEqual(tableRows(cards, { key: "title", dir: "desc" }).map((c) => c.title).slice(0, 3), ["cherry", "banana", "Apple"]);
  // ties (no agent on any card, same column) fall back to the number, both directions
  const ties = [t({ number: 8 }), t({ number: 7 }), t({ number: 9 })];
  for (const key of ["agent", "column", "labels", "assignee"]) {
    for (const dir of ["asc", "desc"]) assert.deepEqual(tableRows(ties, { key, dir }).map((c) => c.number), [7, 8, 9], `${key} ${dir} ties by number`);
  }
  assert.deepEqual(nums({ key: "priority", dir: "asc" }).slice(0, 2), [1, 3], "P0 before P2");
  assert.deepEqual(nums({ key: "priority", dir: "desc" }).slice(0, 2), [3, 1]);
  assert.ok(nums({ key: "priority", dir: "desc" }).slice(2).includes(2), "no priority sorts after those that have one, in both directions");
  assert.deepEqual(nums({ key: "size", dir: "asc" }).slice(0, 3), [1, 2, 3], "XS < M < L");
  assert.deepEqual(nums({ key: "updated", dir: "desc" }).slice(0, 3), [6, 3, 4]);
  assert.equal(nums({ key: "updated", dir: "desc" }).at(-1), 2, "no time last");
  assert.deepEqual(nums({ key: "assignee", dir: "asc" }).slice(0, 2), [1, 3]);
  assert.deepEqual(nums({ key: "labels", dir: "asc" }).slice(0, 2), [2, 3]);
  assert.deepEqual(nums({ key: "column", dir: "desc" }).slice(0, 2), [5, 6], "Done first when descending");
  assert.equal(nums({ key: "column", dir: "asc" })[0], 4);
  assert.equal(tableRows(cards, { key: "created", dir: "asc" }).length, 6, "a sort key of the board menu works too");
  assert.equal(cards.length, 7, "the input is not changed");
  assert.deepEqual(tableRows([], null), []);

  assert.deepEqual(tableSort(null, "title"), { key: "title", dir: "asc" });
  assert.deepEqual(tableSort({ key: "title", dir: "asc" }, "title"), { key: "title", dir: "desc" });
  assert.deepEqual(tableSort({ key: "title", dir: "desc" }, "title"), { key: "title", dir: "asc" });
  assert.deepEqual(tableSort({ key: "title", dir: "desc" }, "number"), { key: "number", dir: "asc" });
  assert.deepEqual(tableSort({ key: "title", dir: "asc" }, "updated"), { key: "updated", dir: "desc" });

  assert.deepEqual(parseTableSort('{"key":"size","dir":"desc"}'), { key: "size", dir: "desc" });
  assert.equal(parseTableSort('{"key":"nope"}'), null);
  assert.equal(parseTableSort("garbage"), null);
  assert.equal(parseTableSort(null), null);
  assert.ok(TABLE_COLUMNS.every((c) => c[2] > 0));

  assert.equal(agentText(card()), "", "no agent started");
  assert.equal(agentText(card({ agentId: "a", harness: "claude-code", model: "opus" })), "claude-code · opus");
  assert.equal(agentText(card({ machine: { id: "m", name: "box" }, terminal: "t1", harness: "", model: null })), "box / t1");
  assert.ok(sortChoices([card({ ghCreatedAt: "2024-01-01T00:00:00Z" })]).some((s) => s[0] === "created"), "Created is offered once cards carry ghCreatedAt");
}

// status line (#142)
{
  const keys = (o) => statusParts({ ...o, now: NOW }).map((p) => p.key);
  assert.deepEqual(statusParts({ running: 0, now: NOW }), [{ key: "running", text: "0 running", tone: "dim", tip: "" }]);
  assert.deepEqual(keys({ running: 1, needs: 2, backlog: 3, sync: sy({ lastOkAt: at(120) }), login: "me" }), ["running", "needs", "backlog", "sync", "login"]);
  const full = statusParts({ running: 1, needs: 2, backlog: 182, sync: sy({ lastOkAt: at(120) }), login: "jmartins", now: NOW });
  assert.deepEqual(full[1], { key: "needs", text: "2 needs you", tone: "blocked", tip: "" });
  assert.deepEqual(full[2], { key: "backlog", text: "182 in backlog", tone: "dim", tip: "approve from the side panel" });
  assert.deepEqual(full[3], { key: "sync", text: "synced 2 min ago", tone: "dim", tip: "" });
  assert.deepEqual(full[4], { key: "login", text: "as jmartins", tone: "dim", tip: "jmartins" });
  assert.deepEqual(keys({ running: 0, sync: { configured: false } }), ["running"], "sync off: no sync piece");
  const long = "x".repeat(200);
  const bad = statusParts({ running: 0, sync: sy({ lastErrorAt: at(60), lastError: long }), now: NOW })[1];
  assert.equal(bad.tone, "blocked");
  assert.equal(bad.tip, `sync failed 1 min ago: ${long}`, "the tooltip has the full error");
  assert.ok(bad.text.length < bad.tip.length);
}

// ---------- Settings view helpers ----------
{
  const { SETTINGS, settingStatus, settingToLoad } = await import("../board.js");
  assert.deepEqual(SETTINGS.map((s) => s.key), ["start_prompt.claude-code", "start_prompt.codex", "maestro_prompt"]);
  assert.ok(SETTINGS[2].rows > SETTINGS[0].rows && SETTINGS[2].rows > SETTINGS[1].rows); // the Maestro box is taller
  for (const s of SETTINGS.slice(0, 2)) for (const p of ["{issues}", "{number}", "{repo}", "{title}", "{body}", "{target}"]) assert.ok(s.help.includes(p), `${s.key} help lists ${p}`);
  assert.equal(settingStatus(null), "");
  assert.equal(settingStatus({ isDefault: true }), "default");
  assert.equal(settingStatus({ isDefault: false, updatedBy: "ana", updatedAt: "2026-12-07T10:00:00Z" }), "changed by ana, Dec 7, 2026");
  assert.equal(settingStatus({ isDefault: false, updatedBy: "ana", updatedAt: "2026-12-07T10:00:00Z", changes: 3 }), "changed by ana, Dec 7, 2026 · 3 past changes");
  assert.equal(settingStatus({ isDefault: true, changes: 1 }), "default · 1 past change");
  const e = { value: "new" };
  assert.equal(settingToLoad(e, "", undefined), "new");  // the first load fills the box
  assert.equal(settingToLoad(e, "old", "old"), "new");   // untouched since the last load: refreshed
  assert.equal(settingToLoad(e, "typed", "old"), null);  // edited and not saved: kept
  assert.equal(settingToLoad(e, "new", "old"), null);    // already shows it
  assert.equal(settingToLoad(null, "x", "x"), null);
  console.log("PASS settings helpers");
}
