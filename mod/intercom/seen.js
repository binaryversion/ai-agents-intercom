// Which items to toast: pure, so it can be tested with node.
// stored: the saved seen ids, or null on the very first run (what is already there is not news).
// Returns {seen: ids to save, toasts: items to toast (at most max), extra: how many more were folded away}.
export function decideToasts(stored, items, max = 3) {
  const seen = new Set(stored ?? []);
  const fresh = items.filter((i) => !seen.has(i.id));
  fresh.forEach((i) => seen.add(i.id));
  if (stored === null) return { seen: [...seen], toasts: [], extra: 0 };
  return { seen: [...seen], toasts: fresh.slice(0, max), extra: Math.max(0, fresh.length - max) };
}

// The "For you" list: inbox items ({deliveryId, msg}) not already shown under Needs you, leaving out questions and
// requests that have been answered (their delivery stays unread in the inbox, but there is nothing left to do).
export function forYouItems(needsYou, inboxItems) {
  const listed = new Set(needsYou.map((m) => m.id));
  return inboxItems.filter((i) => !listed.has(i.msg.id) && !((i.msg.kind === "question" || i.msg.kind === "request") && i.msg.closedAt));
}

// Saved lists in localStorage (per viewer); failures to read or write are ignored.
const SEEN_MAX = 500;
export function loadSeen(key) {
  try { const v = JSON.parse(localStorage.getItem(key) ?? "null"); return Array.isArray(v) ? v : null; } catch { return null; }
}
export function saveSeen(key, list) {
  try { localStorage.setItem(key, JSON.stringify(list.slice(-SEEN_MAX))); } catch { /* per-viewer nicety only */ }
}
export const oneLine = (t, n = 200) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, n);
