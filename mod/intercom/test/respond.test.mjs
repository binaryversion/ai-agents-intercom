import assert from "node:assert/strict";
import { inboxIds, arrivedSince, canRespond, canAnswer, sendHint, dismissArgs, visibleNeedsYou, clientIdFor, newClientId, pruneAnswered, ANSWERED_TTL_MS, optionsOf, replyText, composeReply, replyArgs, historyArgs, threadOf, kindTitle, senderText, addressOf, toAgentNote, THREAD_SHOWN } from "../respond.js";

const msg = (o = {}) => ({ id: "q1", short: "q1", kind: "question", subkind: null, body: "which db?", task: "#5", replyTo: null, closedAt: null, createdAt: "2026-01-01T00:00:05Z", options: [], from: { label: "ana's agent on #5 (claude, box/t1)", machine: "box" }, ...o });

// what can be answered
assert.ok(canRespond(msg()));
assert.ok(canRespond(msg({ kind: "request", subkind: "review" })));
assert.ok(!canRespond(msg({ closedAt: "2026-01-01T00:00:09Z" })));
assert.ok(!canRespond(msg({ kind: "status" })));
assert.ok(!canRespond(null));

// any message with a short id can be answered from For you (Respond), closed questions too
assert.ok(canAnswer(msg({ kind: "status" })));
assert.ok(canAnswer(msg({ kind: "reply" })));
assert.ok(canAnswer(msg({ closedAt: "2026-01-01T00:00:09Z" })));
assert.ok(!canAnswer(msg({ short: undefined })));
assert.ok(!canAnswer(null));

// what Send says it does
assert.equal(sendHint(msg(), null), "Sent as a reply; it closes the question");
assert.equal(sendHint(msg({ kind: "request" }), "Yes"), "Sends the picked answer (and your note) as a reply; it closes the question");
assert.equal(sendHint(msg({ kind: "status" }), null), "Sent as a reply to the sender");
assert.equal(sendHint(msg({ kind: "reply" }), null), "Sent as a reply to the sender");
assert.equal(sendHint(null, null), "Sent as a reply to the sender");

// Mark replied: `intercom dismiss` by message id, as the panel's person when there is one
assert.deepEqual(dismissArgs(["--as", "ana"], msg()), ["dismiss", "--as", "ana", "--json", "--", "q1"]);
assert.deepEqual(dismissArgs([], msg({ id: "q9" })), ["dismiss", "--json", "--", "q9"]);

// needs-you items handled here are hidden until the server drops them; any number of id sets or maps
{
  const list = [msg({ id: "a" }), msg({ id: "b" }), msg({ id: "c" })];
  assert.deepEqual(visibleNeedsYou(list, new Set(["b"])).map((m) => m.id), ["a", "c"]);
  assert.deepEqual(visibleNeedsYou(list, new Set(["a"]), new Map([["c", 1]])).map((m) => m.id), ["b"]);
  assert.deepEqual(visibleNeedsYou(list).map((m) => m.id), ["a", "b", "c"]);
  assert.deepEqual(visibleNeedsYou(null, new Set()), []);
}

// options: cleaned, in order; missing or odd shapes are none
assert.deepEqual(optionsOf(msg({ options: [" A ", "B", "", "A", 3, null] })), ["A", "B"]);
assert.deepEqual(optionsOf(msg({ options: undefined })), []);
assert.deepEqual(optionsOf(msg({ options: "A" })), []);
assert.deepEqual(optionsOf(null), []);

// the reply text and the command
assert.equal(replyText("  Postgres \n"), "Postgres");
assert.equal(replyText("   "), null);
// picking an option never sends by itself: Send posts the pick, the text, or the pick with the text as a note
assert.equal(composeReply("Postgres", "  "), "Postgres");
assert.equal(composeReply(null, " use 16 "), "use 16");
assert.equal(composeReply("Postgres", "use 16"), "Postgres\n\nuse 16");
assert.equal(composeReply(null, ""), null);
assert.equal(replyText(null), null);
assert.deepEqual(replyArgs(["--as", "ana"], msg(), "Postgres"), ["reply", "--as", "ana", "--", "q1", "Postgres"]);
assert.deepEqual(replyArgs([], msg(), "--force it"), ["reply", "--", "q1", "--force it"]);
// by full id (a short id can turn ambiguous), with the client id that makes a retry send once
const full = msg({ id: "0f3a9c1e-1111-4222-8333-444455556666", short: "0f3a9c1e" });
assert.deepEqual(replyArgs(["--as", "ana"], full, "ok", "panel-x"), ["reply", "--as", "ana", "--client-id", "panel-x", "--", full.id, "ok"]);

// one client id per composed answer: the same while the text is the same, a new one once it changed
{
  const store = new Map();
  let n = 0;
  const make = () => `id${++n}`;
  assert.equal(clientIdFor(store, "r:q1", "yes", make), "id1");
  assert.equal(clientIdFor(store, "r:q1", "yes", make), "id1");
  assert.equal(clientIdFor(store, "r:q2", "yes", make), "id2");
  assert.equal(clientIdFor(store, "r:q1", "no", make), "id3");
  assert.match(newClientId(1000, () => 0.5), /^panel-rs-[0-9a-z]+$/);
  assert.notEqual(newClientId(), newClientId());
}

// answered here: forgotten once the server stops listing it, or after 60 s (it did not close: it comes back)
{
  const a = new Map([["q1", 0], ["q2", 0], ["q3", 50000]]);
  pruneAnswered(a, [msg({ id: "q2" }), msg({ id: "q3" })], 10000);
  assert.deepEqual([...a.keys()], ["q2", "q3"]);
  pruneAnswered(a, [msg({ id: "q2" }), msg({ id: "q3" })], ANSWERED_TTL_MS + 1);
  assert.deepEqual([...a.keys()], ["q3"]);
  pruneAnswered(a, null, 0);
  assert.deepEqual([...a.keys()], []);
  // and hidden meanwhile, together with the ids marked handled
  const list = [msg({ id: "a" }), msg({ id: "b" })];
  assert.deepEqual(visibleNeedsYou(list, new Set(), new Map([["a", 1]])).map((m) => m.id), ["b"]);
}
assert.deepEqual(historyArgs(["--as", "ana"], msg()), ["history", "--json", "--as", "ana", "--", "#5"]);
assert.equal(historyArgs([], msg({ task: null })), null);

// the thread with a task: every message on it, oldest first, other tasks left out; the message is always in it
const at = (s) => `2026-01-01T00:00:0${s}Z`;
const hist = [
  { id: "r1", task: "#5", kind: "reply", createdAt: at(7), replyTo: "x" },
  { id: "q1", task: "#5", kind: "question", createdAt: at(5) },
  { id: "s1", task: "#5", kind: "status", createdAt: at(1) },
  { id: "o1", task: "#6", kind: "status", createdAt: at(2) },
];
let th = threadOf(msg(), hist);
assert.deepEqual(th.shown.map((x) => x.id), ["s1", "q1", "r1"]);
assert.equal(th.earlier, 0);
th = threadOf(msg(), []); // not read yet
assert.deepEqual(th.shown.map((x) => x.id), ["q1"]);

// without a task: the replyTo chain above it, and replies to anything in it
const free = msg({ id: "q2", task: null, replyTo: "p1", createdAt: at(5) });
th = threadOf(free, [
  { id: "p0", task: null, createdAt: at(1) },
  { id: "p1", task: null, replyTo: "p0", createdAt: at(3) },
  { id: "a1", task: null, replyTo: "q2", createdAt: at(8) },
  { id: "z1", task: null, createdAt: at(4) },
]);
assert.deepEqual(th.shown.map((x) => x.id), ["p0", "p1", "q2", "a1"]);
// a loop in replyTo does not hang
th = threadOf(msg({ id: "l1", task: null, replyTo: "l2" }), [{ id: "l2", replyTo: "l1", createdAt: at(1) }]);
assert.deepEqual(th.shown.map((x) => x.id), ["l2", "l1"]);

// a long thread shows the newest THREAD_SHOWN and counts the rest
const many = Array.from({ length: THREAD_SHOWN + 5 }, (_, i) => ({ id: `m${String(i).padStart(3, "0")}`, task: "#5", createdAt: `2026-01-01T00:${String(i).padStart(2, "0")}:00Z` }));
th = threadOf(msg({ id: "m000", createdAt: many[0].createdAt }), many);
assert.equal(th.shown.length, THREAD_SHOWN);
assert.equal(th.earlier, 5);
assert.equal(th.shown.at(-1).id, many.at(-1).id);
th = threadOf(msg({ id: "m000", createdAt: many[0].createdAt }), many, Infinity);
assert.equal(th.shown.length, THREAD_SHOWN + 5);
assert.equal(th.earlier, 0);

// titles and sender text
assert.equal(kindTitle(msg()), "Question");
assert.equal(kindTitle(msg({ kind: "request", subkind: "verify" })), "Request (verify)");
assert.equal(senderText(msg()), "ana's agent on #5 (claude, box/t1)"); // the label already names the machine
assert.equal(senderText(msg({ from: { label: "bob", machine: "lap" } })), "bob (lap)");
assert.equal(senderText(msg({ from: { label: "bob", machine: null } })), "bob");
console.log("respond ok");

// messages that arrive while the drawer is open are listed in it, newest first; the one being answered is not
{
  const q1 = msg(), q2 = msg({ id: "q2", short: "q2", createdAt: "2026-01-01T00:00:20Z" });
  const r1 = { deliveryId: "d1", msg: msg({ id: "r1", kind: "reply", createdAt: "2026-01-01T00:00:30Z" }) };
  const base = inboxIds([q1], []);
  assert.deepEqual([...base], ["q1"]);
  assert.deepEqual(arrivedSince(base, [q1], [], "q1"), []);
  const fresh = arrivedSince(base, [q1, q2], [r1], "q1");
  assert.deepEqual(fresh.map((f) => [f.kind, f.m.id]), [["forYou", "r1"], ["needs", "q2"]]);
  // moved to q2 from the drawer: q2 is the one being answered, q1 was there before
  assert.deepEqual(arrivedSince(base, [q1, q2], [], "q2"), []);
  assert.deepEqual(arrivedSince(new Set(), null, undefined, "x"), []);
}

// the sender's address (#169): an agent's @owner/machine/terminal or agent:<id8>, a person's @login; none from an older server
assert.equal(addressOf(msg({ from: { label: "x", address: "@ana/laptop/t3" } })), "@ana/laptop/t3");
assert.equal(addressOf(msg({ from: { label: "x", address: "agent:1f3a9c2e" } })), "agent:1f3a9c2e");
assert.equal(addressOf(msg({ from: { label: "ana", address: "@ana" } })), "@ana");
assert.equal(addressOf(msg()), null);
assert.equal(addressOf(msg({ from: { label: "x", address: "not an address" } })), null);
assert.equal(addressOf(null), null);
// a message sent to one agent says where it went
assert.equal(toAgentNote(msg({ to: "@bob/m1/t8", toAgent: { agentId: "b" } })), "→ @bob/m1/t8");
assert.equal(toAgentNote(msg({ to: "all", toAgent: null })), null);
assert.equal(toAgentNote(msg({ to: "task:#5" })), null);
