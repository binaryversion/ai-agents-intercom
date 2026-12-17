import assert from "node:assert/strict";
import { createPoller, staleText, STALE_POLL_MS } from "../poller.js";

// a second poll is refused while one runs, and granted once the first is older than 90 s (it is abandoned)
let p = createPoller({ now: 0 });
const a = p.begin(1000);
assert.ok(a);
assert.equal(p.begin(2000), null);
assert.equal(p.begin(1000 + STALE_POLL_MS - 1), null);
const b = p.begin(1000 + STALE_POLL_MS);
assert.ok(b);
assert.notEqual(a.gen, b.gen);
// the abandoned poll's results are dropped; the new one counts
assert.equal(p.current(a.gen), false);
assert.equal(p.finish(a.gen, true, 95000), false);
assert.equal(p.busy(), true, "the old poll ending does not end the new one");
assert.equal(p.finish(b.gen, true, 96000), true);
assert.equal(p.busy(), false);
assert.equal(p.staleFor(96000), 0);

// a poll that finished frees the next at once
p = createPoller();
const c = p.begin(0);
assert.equal(p.finish(c.gen, false, 10), true);
assert.ok(p.begin(20));

// abandon(): the poll in flight no longer counts, and a new one starts at once
p = createPoller();
const d = p.begin(0);
p.abandon();
assert.equal(p.current(d.gen), false);
const e = p.begin(1);
assert.ok(e);
assert.equal(p.finish(d.gen, true, 2), false);
assert.equal(p.current(e.gen), true);
p.abandon(); p.abandon(); // twice, or with nothing running: harmless
assert.equal(p.busy(), false);

// requestAgain: exactly one follow-up
p = createPoller();
assert.equal(p.takeAgain(), false);
p.requestAgain(); p.requestAgain();
assert.equal(p.takeAgain(), true);
assert.equal(p.takeAgain(), false);

// resumed: only when ticks are more than 3 intervals apart
p = createPoller();
assert.equal(p.resumed(0, 5000), false);       // first tick
assert.equal(p.resumed(5000, 5000), false);
assert.equal(p.resumed(20000, 5000), false);   // exactly 3 intervals
assert.equal(p.resumed(35001, 5000), true);    // a sleep
assert.equal(p.resumed(40001, 5000), false);

// staleFor grows from creation until the first good poll, then from the last good one; a failed poll does not reset it
p = createPoller({ now: 100 });
assert.equal(p.staleFor(30100), 30000);
const f = p.begin(30100);
p.finish(f.gen, false, 31000);
assert.equal(p.staleFor(40100), 40000);
const g = p.begin(40100);
p.finish(g.gen, true, 41000);
assert.equal(p.staleFor(61000), 20000);

// staleText: nothing up to 20 s, then seconds, minutes, hours
assert.equal(staleText(0), null);
assert.equal(staleText(20000), null);
assert.equal(staleText(40000), "not updated for 40s, retrying…");
assert.equal(staleText(5 * 60000), "not updated for 5 min, retrying…");
assert.equal(staleText(3 * 3600000), "not updated for 3 h, retrying…");
console.log("PASS");
