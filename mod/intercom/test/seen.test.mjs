import assert from "node:assert/strict";
import { decideToasts } from "../seen.js";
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
console.log("PASS");
