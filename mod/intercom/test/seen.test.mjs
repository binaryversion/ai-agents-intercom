import assert from "node:assert/strict";
import { decideToasts, forYouItems } from "../seen.js";
const it = (n) => Array.from({ length: n }, (_, i) => ({ id: `n:${i}` }));
// empty first run, then a new item: toasts (and the empty first run is saved)
let r = decideToasts(null, []);
assert.deepEqual(r.seen, []); assert.equal(r.toasts.length, 0);
r = decideToasts(r.seen, it(1));
assert.equal(r.toasts.length, 1);
// non-empty first run: no toast, ids seeded
r = decideToasts(null, it(2));
assert.equal(r.toasts.length, 0); assert.equal(r.seen.length, 2);
r = decideToasts(r.seen, it(2)); assert.equal(r.toasts.length, 0);
// more than 3 new: 3 toasts plus a summary count
r = decideToasts([], it(5));
assert.equal(r.toasts.length, 3); assert.equal(r.extra, 2);
// For you: inbox items not under Needs you; answered questions/requests drop out
const msg = (id, kind, closedAt = null) => ({ id, kind, closedAt });
const inbox = [
  { deliveryId: "d1", msg: msg("q-open", "question") },      // listed under Needs you already
  { deliveryId: "d2", msg: msg("r1", "reply") },             // a reply to ana
  { deliveryId: "d3", msg: msg("q-done", "question", "t") }, // answered: not news any more
  { deliveryId: "d4", msg: msg("s1", "status") },
];
assert.deepEqual(forYouItems([msg("q-open", "question")], inbox).map((i) => i.deliveryId), ["d2", "d4"]);
assert.deepEqual(forYouItems([], []), []);
console.log("PASS");
