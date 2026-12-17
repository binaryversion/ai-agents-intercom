// The Respond drawer's logic, pure so it can be tested with node (respond-view.js draws it).

export const THREAD_SHOWN = 30; // thread entries drawn until "Show N earlier"

// A needs-you item the drawer can answer: an open question or request.
export function canRespond(m) {
  return Boolean(m) && (m.kind === "question" || m.kind === "request") && !m.closedAt;
}

// Any message the drawer can answer with a reply (For you items: replies, statuses, closed questions too).
export function canAnswer(m) {
  return Boolean(m?.short);
}

// The line under the answer box: what Send does with this message.
export function sendHint(m, picked) {
  if (m?.kind === "question" || m?.kind === "request") {
    return picked ? "Sends the picked answer (and your note) as a reply; it closes the question" : "Sent as a reply; it closes the question";
  }
  return "Sent as a reply to the sender";
}

// The options the agent proposed: the server's list, defensively cleaned (strings, trimmed, non-empty, distinct).
export function optionsOf(m) {
  const out = [];
  for (const o of Array.isArray(m?.options) ? m.options : []) {
    if (typeof o !== "string") continue;
    const v = o.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

// The text a press sends: an option as it is, or the free text trimmed; null when there is nothing to send.
export function replyText(text) {
  const v = String(text ?? "").trim();
  return v ? v : null;
}

// The reply Send posts: the picked option, the free text, or both (the option first, the text as a note under it);
// null when there is nothing to send. Picking an option never sends by itself: Send confirms it.
export function composeReply(option, text) {
  const o = replyText(option);
  const t = replyText(text);
  if (o && t) return `${o}\n\n${t}`;
  return o ?? t;
}

// The `intercom` arguments that answer `m` with `text` (the same as `intercom reply <msg> <text>`). The full id, not
// the short one (a short id can become ambiguous); `clientId` makes a retry of the same answer send it once.
export function replyArgs(asArgs, m, text, clientId = null) {
  return ["reply", ...asArgs, ...(clientId ? ["--client-id", clientId] : []), "--", m.id ?? m.short, text];
}

// A fresh client id for one composed message (the mod has no crypto.randomUUID for sure).
export function newClientId(now = Date.now(), rand = Math.random) {
  return `panel-${now.toString(36)}-${Math.floor(rand() * 2 ** 48).toString(36)}`;
}

// The client id of what is being sent under `key` (one per message answered, or the new message): the same while
// the text stays the same, so Retry or a second press never sends it twice; a new one once the text changed.
export function clientIdFor(store, key, text, make = newClientId) {
  const had = store.get(key);
  if (had && had.text === text) return had.id;
  const id = make();
  store.set(key, { text, id });
  return id;
}

export const ANSWERED_TTL_MS = 60000; // an answered item that the server still lists after this comes back

// Answered here: hidden from NEEDS YOU at once. An id is forgotten once the server no longer lists it as needing
// the person (it was closed), or after ANSWERED_TTL_MS (it did not close: show it again). `answered`: id -> time sent.
export function pruneAnswered(answered, needsYou, now, ttl = ANSWERED_TTL_MS) {
  const listed = new Set((needsYou ?? []).map((m) => m?.id));
  for (const [id, at] of answered) if (!listed.has(id) || now - at > ttl) answered.delete(id);
  return answered;
}

// The `intercom` arguments that mark `m` handled outside intercom ("Mark replied", ✕ on a waiting row): closes a
// question or request; a waiting agent is told by the server.
export function dismissArgs(asArgs, m) {
  return ["dismiss", ...asArgs, "--json", "--", m.id];
}

// The needs-you items still shown: the server's list minus the ones handled here and not yet gone from it.
// `hidden`: sets or maps keyed by message id.
// (The answered map is also pruned by time on every good poll, see pruneAnswered.)
export function visibleNeedsYou(needsYou, ...hidden) {
  return (needsYou ?? []).filter((m) => !hidden.some((h) => h?.has(m.id)));
}

// The `intercom` arguments that read the thread: the history of the message's task, or none without a task.
export function historyArgs(asArgs, m) {
  return m?.task ? ["history", "--json", ...asArgs, "--", m.task] : null;
}

// The thread so far, oldest first: with a task, every message on it (from `intercom history --json`); without one,
// the messages linked to `m` by replyTo (what it answers, and the answers to it). `m` itself is always in it.
// Returns { shown, earlier }: at most `max` newest entries, and how many older ones were left out.
export function threadOf(m, history, max = THREAD_SHOWN) {
  const byId = new Map();
  const list = Array.isArray(history) ? history : [];
  if (m.task) {
    for (const x of list) if (x?.task === m.task) byId.set(x.id, x);
  } else {
    const ids = new Set([m.id]);
    // walk up the replyTo chain, then take direct replies to anything in it
    let cur = m;
    while (cur?.replyTo && !ids.has(cur.replyTo)) {
      ids.add(cur.replyTo);
      cur = list.find((x) => x?.id === cur.replyTo);
    }
    for (const x of list) if (x && (ids.has(x.id) || ids.has(x.replyTo))) byId.set(x.id, x);
  }
  byId.set(m.id, byId.get(m.id) ?? m);
  const all = [...byId.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
  const earlier = Math.max(0, all.length - max);
  return { shown: all.slice(earlier), earlier };
}

// "question", "request (review)", …: the drawer's title word.
export function kindTitle(m) {
  const base = m.kind === "request" ? "Request" : m.kind === "question" ? "Question" : m.kind === "reply" ? "Reply" : "Message";
  return m.kind === "request" && m.subkind ? `${base} (${m.subkind})` : base;
}

// Who sent it and from where: the server's label (an agent's names its task, harness, machine and terminal);
// a person's machine, when known, is added.
// The sender's address, to write back to it (`intercom send <address> "…"`): an agent's @owner/machine/terminal (or
// agent:<id8>), a person's @login; null from a server that does not send addresses.
export function addressOf(m) {
  const a = m?.from?.address;
  return typeof a === "string" && /^(@|agent:)\S+$/.test(a) ? a : null;
}

// What a message line says about its recipient: `→ <address>` when it was sent to one agent, else null.
export function toAgentNote(m) {
  return m?.toAgent && typeof m.to === "string" && m.to ? `→ ${m.to}` : null;
}

export function senderText(m) {
  const label = m.from?.label ?? "someone";
  return m.from?.machine && !label.includes(m.from.machine) ? `${label} (${m.from.machine})` : label;
}

// The messages the inbox had when the drawer opened (needs-you items and For you items, by message id).
export function inboxIds(needsYou, forYou) {
  return new Set([...(needsYou ?? []).map((m) => m?.id), ...(forYou ?? []).map((i) => i?.msg?.id)].filter(Boolean));
}

// What reached the inbox after the drawer opened: needs-you items (other than the one being answered) and For you
// items, newest first, so nothing arriving while the person answers goes unseen.
export function arrivedSince(baseline, needsYou, forYou, currentId) {
  const fresh = (id) => id && id !== currentId && !baseline.has(id);
  const needs = (needsYou ?? []).filter((m) => fresh(m?.id)).map((m) => ({ kind: "needs", m }));
  const mine = (forYou ?? []).filter((i) => fresh(i?.msg?.id)).map((i) => ({ kind: "forYou", m: i.msg }));
  return [...needs, ...mine].sort((a, b) => String(b.m.createdAt ?? "").localeCompare(String(a.m.createdAt ?? "")));
}
