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
