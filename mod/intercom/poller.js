// One poll loop's bookkeeping (Messages or Board), pure so it can be tested with node.
// A poll that never finishes (the host cancelled its task, an exec hung over a suspend) must not stop polling for
// good: each poll has a generation; a poll older than staleMs is abandoned (a new one starts and the old one's
// results are dropped when they come). Times are passed in (Date.now()); the mod has no setTimeout.
export const STALE_POLL_MS = 90000; // a poll running longer than this is taken for lost
export const STALE_SHOW_MS = 20000; // the panel says it is not up to date after this long without a good poll

export function createPoller({ staleMs = STALE_POLL_MS, now = 0 } = {}) {
  let gen = 0;
  let running = null;  // { gen, start } of the poll in flight
  let again = false;   // a poll was asked for while one ran
  let lastOk = null;   // when a poll last succeeded
  let lastTick = null; // when the timer last fired
  const born = now;
  return {
    // Start a poll: { gen, start }, or null while one runs (and is not stale yet).
    begin(t) {
      if (running && t - running.start < staleMs) return null;
      gen += 1; // a stale poll, if any, is abandoned with its generation
      running = { gen, start: t };
      return { gen, start: t };
    },
    // Is this generation's poll still the one that counts? Checked after every await before writing results.
    current(g) { return running !== null && running.gen === g; },
    // The poll of generation g ended. False when it was abandoned meanwhile (its results must be dropped).
    finish(g, ok, t) {
      if (!this.current(g)) return false;
      running = null;
      if (ok) lastOk = t;
      return true;
    },
    // Drop the poll in flight (Refresh, wake from sleep): the next begin() starts at once.
    abandon() { if (running) { gen += 1; running = null; } },
    busy() { return running !== null; },
    requestAgain() { again = true; },
    // true once after requestAgain(): run one more poll
    takeAgain() { const a = again; again = false; return a; },
    // Called on each timer tick: true when the gap since the last tick is over 3 intervals (the machine slept).
    resumed(t, intervalMs) {
      const gap = lastTick === null ? 0 : t - lastTick;
      lastTick = t;
      return gap > 3 * intervalMs;
    },
    // ms since the last good poll (since creation before the first one)
    staleFor(t) { return Math.max(0, t - (lastOk ?? born)); },
    get gen() { return gen; },
  };
}

// "not updated for 40s, retrying…" once a poller has had no good poll for STALE_SHOW_MS; null otherwise.
export function staleText(ms) {
  if (!(ms > STALE_SHOW_MS)) return null;
  const s = Math.floor(ms / 1000);
  const span = s < 120 ? `${s}s` : s < 7200 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`;
  return `not updated for ${span}, retrying…`;
}
