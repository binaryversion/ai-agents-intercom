import { randomUUID } from 'node:crypto';
import type { Db } from './db.ts';
import { HttpError, type Auth } from './http.ts';
import { displayTask, ensureTask, normalizeTask, type Queryable } from './tasks.ts';
import { onMessage, onQuestionClosed } from './cards.ts';
import { watchers } from './agents.ts';
import { ADDRESS_GRAMMAR, agentAddress, parseAgentAddress, resolveAgent, shortId, type ParsedAddress } from './addresses.ts';

export type Msg = {
  id: string; short: string; clientId: string | null;
  from: { kind: 'person' | 'agent'; login: string; agentId: string | null; harness: string | null; machine: string | null; machineId: string | null; terminal: string | null; label: string; address: string };
  /** `to` is the canonical address (@owner/machine/terminal) when the message named one agent; toAgent describes it. */
  to: string;
  toAgent: ToAgent | null; kind: string; subkind: string | null; body: string; task: string | null; replyTo: string | null;
  options: string[];
  createdAt: string; closedAt: string | null; closedBy: string | null;
};

export type ToAgent = {
  agentId: string; login: string | null; machine: string | null; machineId: string | null; terminal: string | null;
  harness: string | null; task: string | null; address: string; label: string;
};

/** here: the sender's machine id (a person's CLI sends its machine.json id); scopes a one-segment @terminal. */
export type SendInput = { clientId?: unknown; to?: unknown; kind?: unknown; subkind?: unknown; body?: unknown; task?: unknown; replyTo?: unknown; options?: unknown; here?: unknown };

/** Limits on what agents send to agents (people are never limited). */
export type AgentLimits = { msgsPerHour: number; chainMax: number };
export const DEFAULT_AGENT_LIMITS: AgentLimits = { msgsPerHour: 60, chainMax: 8 };

export const MAX_BODY = 20000;
export const MAX_OPTIONS = 10;
export const MAX_OPTION = 200;
const KINDS = ['question', 'request', 'status', 'reply'];
const SUBKINDS: Record<string, string[]> = { request: ['review', 'verify'], status: ['done'], question: [], reply: [] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MSG_SELECT = `
  SELECT m.*, a.harness AS a_harness, a.terminal AS a_terminal, a.task AS a_task, a.owner AS a_owner, a.machine_id AS a_machine_id, mc.name AS a_machine,
    ta.harness AS ta_harness, ta.terminal AS ta_terminal, ta.task AS ta_task, ta.owner AS ta_owner, ta.machine_id AS ta_machine_id, tmc.name AS ta_machine
  FROM messages m
  LEFT JOIN agents a ON a.id = m.sender_agent_id
  LEFT JOIN machines mc ON mc.id = a.machine_id
  LEFT JOIN agents ta ON ta.id = m.to_agent_id
  LEFT JOIN machines tmc ON tmc.id = ta.machine_id`;
// (MSG_SELECT is also embedded as a subquery with x.*: every joined column needs a name of its own.)

function displayAddr(addr: string, defaultRepo: string | null): string {
  return addr.startsWith('task:') ? `task:${displayTask(addr.slice(5), defaultRepo)}` : addr;
}

function toAgentOf(r: any, defaultRepo: string | null): ToAgent | null {
  if (!r.to_agent_id) return null;
  const task = r.ta_task ? displayTask(r.ta_task, defaultRepo) : null;
  return {
    agentId: r.to_agent_id,
    login: r.ta_owner ?? null,
    machine: r.ta_machine ?? null,
    machineId: r.ta_machine_id ?? null,
    terminal: r.ta_terminal ?? null,
    harness: r.ta_harness ?? null,
    task,
    address: agentAddress(r.ta_owner ?? null, r.ta_machine ?? null, r.ta_terminal ?? null, r.to_agent_id),
    label: r.ta_owner ? `${r.ta_owner}'s agent on ${task} (${r.ta_harness}, ${r.ta_machine}/${r.ta_terminal})` : `agent ${shortId(r.to_agent_id)}`,
  };
}

export function toMsg(r: any, defaultRepo: string | null): Msg {
  const isAgent = !!r.sender_agent_id;
  const label = isAgent
    ? `${r.a_owner ?? r.sender_login}'s agent on ${displayTask(r.a_task, defaultRepo)} (${r.a_harness}, ${r.a_machine}/${r.a_terminal})`
    : r.sender_login;
  const toAgent = toAgentOf(r, defaultRepo);
  return {
    id: r.id,
    short: String(r.id).replace(/-/g, '').slice(0, 8),
    clientId: r.client_id ?? null,
    from: {
      kind: isAgent ? 'agent' : 'person',
      login: r.sender_login,
      agentId: r.sender_agent_id ?? null,
      harness: isAgent ? r.a_harness : null,
      machine: isAgent ? r.a_machine : null,
      machineId: isAgent ? r.a_machine_id : null,
      terminal: isAgent ? r.a_terminal : null,
      label,
      address: isAgent ? agentAddress(r.a_owner ?? r.sender_login, r.a_machine, r.a_terminal, r.sender_agent_id) : `@${r.sender_login}`,
    },
    to: toAgent ? toAgent.address : displayAddr(r.to_addr, defaultRepo),
    toAgent,
    kind: r.kind,
    subkind: r.subkind ?? null,
    body: r.body,
    task: r.task ? displayTask(r.task, defaultRepo) : null,
    replyTo: r.reply_to ?? null,
    options: r.options ?? [],
    createdAt: new Date(r.created_at).toISOString(),
    closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
    closedBy: r.closed_by ?? null,
  };
}

async function loadMsg(c: Queryable, id: string, defaultRepo: string | null): Promise<Msg> {
  const r = await c.query(`${MSG_SELECT} WHERE m.id = $1`, [id]);
  return toMsg(r.rows[0], defaultRepo);
}

// The proposed answers of a question or request: absent or empty is none (stored as null); otherwise up to
// MAX_OPTIONS distinct non-empty strings of at most MAX_OPTION characters each, trimmed.
function parseOptions(raw: unknown, kind: string): string[] | null {
  const bad = (m: string) => new HttpError(400, 'bad_request', m);
  if (raw == null) return null;
  if (!Array.isArray(raw)) throw bad('options must be an array of strings');
  if (raw.length === 0) return null;
  if (kind !== 'question' && kind !== 'request') throw bad('only a question or a request takes options');
  if (raw.length > MAX_OPTIONS) throw bad(`at most ${MAX_OPTIONS} options`);
  const out: string[] = [];
  for (const o of raw) {
    if (typeof o !== 'string' || !o.trim()) throw bad('each option must be a non-empty string');
    const v = o.trim();
    if (v.length > MAX_OPTION) throw bad(`an option is too long (max ${MAX_OPTION} characters)`);
    if (out.includes(v)) throw bad(`option "${v}" is given twice`);
    out.push(v);
  }
  return out;
}

type Delivery = { login?: string; agentId?: string | null; task?: string | null };

export async function sendMessage(
  db: Db,
  auth: Auth,
  input: SendInput,
  defaultRepo: string | null = null,
  onDeliveries?: (items: { login: string | null; agentId: string | null; deliveryId: string; msg: Msg }[]) => void,
  limits: AgentLimits = DEFAULT_AGENT_LIMITS,
): Promise<{ msg: Msg; created: boolean }> {
  if (auth.kind === 'machine') throw new HttpError(403, 'forbidden', 'machine tokens cannot send messages');
  const bad = (m: string) => new HttpError(400, 'bad_request', m);

  const clientId = input.clientId;
  if (typeof clientId !== 'string' || !clientId.trim()) throw bad('clientId is required');
  const kind = input.kind;
  if (typeof kind !== 'string' || !KINDS.includes(kind)) throw bad(`kind must be one of ${KINDS.join(', ')}`);
  const subkind = input.subkind ?? null;
  if (subkind !== null) {
    if (typeof subkind !== 'string' || !SUBKINDS[kind].includes(subkind)) {
      throw bad(SUBKINDS[kind].length ? `subkind for ${kind} must be one of ${SUBKINDS[kind].join(', ')}` : `${kind} takes no subkind`);
    }
  }
  const body = input.body;
  if (typeof body !== 'string' || !body.trim()) throw bad('body is required');
  if (body.length > MAX_BODY) throw bad(`body is too long (max ${MAX_BODY} characters)`);
  if (input.to != null && typeof input.to !== 'string') throw bad('to must be a string');
  if (input.task != null && typeof input.task !== 'string') throw bad('task must be a string');
  let replyTo: string | null = null;
  if (input.replyTo != null) {
    if (typeof input.replyTo !== 'string' || !UUID.test(input.replyTo)) throw bad('replyTo must be a message id');
    replyTo = input.replyTo.toLowerCase();
  }
  if (kind === 'reply' && !replyTo) throw bad('a reply requires replyTo');
  const options = parseOptions(input.options, kind);
  let explicitTask: string | null = null;
  if (typeof input.task === 'string' && input.task.trim()) explicitTask = normalizeTask(input.task, defaultRepo);
  // A blank `to` is never a recipient. Leaving `to` out is only for replies (routed back to the asker) and for an
  // agent's status/done/ask/request commands, which go to the agent's owner; a person always names one.
  const TO_REQUIRED = 'to is required: task:<id>, person:<login>, an agent address or all';
  if (typeof input.to === 'string' && !input.to.trim()) throw bad(TO_REQUIRED);
  let toAddr: string | null = null;
  let agentTo: { raw: string; parsed: ParsedAddress } | null = null; // resolved inside the transaction
  if (typeof input.to === 'string' && input.to.trim()) {
    const to = input.to.trim();
    const parsed = parseAgentAddress(to);
    if (parsed) agentTo = { raw: to, parsed };
    else if (to === 'all' || /^person:.+$/.test(to)) toAddr = to;
    else if (to.startsWith('task:')) toAddr = `task:${normalizeTask(to.slice(5), defaultRepo)}`;
    else throw bad(`to must be task:<id>, person:<login>, all or an agent address (${ADDRESS_GRAMMAR})`);
  }
  const hereHint = typeof input.here === 'string' && UUID.test(input.here) ? input.here.toLowerCase() : null;

  const out = await db.tx(async (c) => {
    // sender context
    let agent: any = null;
    if (auth.kind === 'agent') {
      const r = await c.query(
        'SELECT a.id, a.owner, a.task, a.harness, a.machine_id, mc.name AS machine FROM agents a LEFT JOIN machines mc ON mc.id = a.machine_id WHERE a.id = $1',
        [auth.agentId],
      );
      if (r.rowCount === 0) throw new HttpError(403, 'forbidden', 'unknown agent');
      agent = r.rows[0];
    }
    const senderAgentId: string | null = agent ? agent.id : null;

    // a retry of a message already sent returns it as it was: routing is never worked out twice (the agent an
    // address named may be gone by now)
    const already = await c.query(
      'SELECT id FROM messages WHERE sender_login = $1 AND sender_agent_id IS NOT DISTINCT FROM $2 AND client_id = $3',
      [auth.login, senderAgentId, clientId],
    );
    if (already.rowCount) return { id: already.rows[0].id as string, created: false, deliveries: [] };

    // an agent address: one segment that is a person's login stays that person; otherwise exactly one agent
    let target: Awaited<ReturnType<typeof resolveAgent>> | null = null;
    if (agentTo) {
      const p = agentTo.parsed;
      const person = p.kind === 'path' && p.oneSegment
        ? await c.query('SELECT login FROM persons WHERE lower(login) = lower($1) ORDER BY login LIMIT 1', [p.sel])
        : null;
      if (person?.rowCount) toAddr = `person:${person.rows[0].login}`;
      else {
        target = await resolveAgent(c, agentTo.raw, p, {
          senderAgentId,
          hereMachineId: agent ? agent.machine_id : hereHint, // an agent's own machine; a person's hint otherwise
          defaultRepo,
        });
        toAddr = `agent:${target.id}`;
      }
    }

    // replied-to message
    let orig: any = null;
    if (replyTo) {
      const r = await c.query('SELECT * FROM messages WHERE id = $1', [replyTo]);
      if (r.rowCount === 0) throw new HttpError(404, 'not_found', 'replyTo message not found');
      orig = r.rows[0];
    }

    // destination + (for replies without `to`) a direct target
    let direct: Delivery[] | null = target ? [{ agentId: target.id, task: target.task }] : null; // set when routing is not derived from toAddr
    let to = toAddr;
    if (!to) {
      if (kind === 'reply') {
        if (orig.sender_agent_id) {
          const ar = await c.query('SELECT id, task, state FROM agents WHERE id = $1', [orig.sender_agent_id]);
          const oa = ar.rows[0];
          // the asker's own task: whoever continues the asker's work gets the reply
          const task = oa?.task ?? orig.task ?? null;
          if (oa && oa.state === 'active') {
            to = `task:${oa.task}`;
            direct = [{ agentId: oa.id, task: oa.task }];
          } else if (task) {
            to = `task:${task}`; // the delivery below carries the same task
            // the asking agent is gone: the oldest other active agent on the task takes the reply, else it waits
            // unbound for the next agent that registers there
            const next = await c.query(
              "SELECT id FROM agents WHERE task = $1 AND state = 'active' AND id IS DISTINCT FROM $2 ORDER BY registered_at, id LIMIT 1",
              [task, agent?.id ?? null],
            );
            direct = [{ agentId: next.rows[0]?.id ?? null, task }];
          } else {
            to = `person:${orig.sender_login}`;
          }
        } else {
          to = `person:${orig.sender_login}`;
        }
      } else if (agent) {
        to = `person:${agent.owner}`;
      } else {
        throw bad(TO_REQUIRED);
      }
    }

    // `task` is the message's context (what the card and the thread show); `to` is only routing. They may differ on
    // purpose (a note to task:#5 about #6), so an explicit task is kept as given.
    let task = explicitTask;
    if (!task && target) task = target.task; // a message to one agent is about that agent's work
    if (!task && to.startsWith('task:')) task = to.slice(5);
    if (!task && agent) task = agent.task;
    if (!task && orig?.task) task = orig.task;
    if (task) await ensureTask(c, task);

    if (to.startsWith('person:')) {
      // GitHub logins are case-insensitive: address the stored spelling
      const p = await c.query('SELECT login FROM persons WHERE lower(login) = lower($1) ORDER BY login LIMIT 1', [to.slice(7)]);
      if (p.rowCount === 0) throw new HttpError(404, 'not_found', `unknown person ${to.slice(7)}`);
      to = `person:${p.rows[0].login}`;
    }

    const id = randomUUID();
    const ins = await c.query(
      `INSERT INTO messages(id, client_id, sender_login, sender_agent_id, to_addr, kind, subkind, body, task, reply_to, options, to_agent_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT ON CONSTRAINT messages_sender_client_uniq DO NOTHING RETURNING id`,
      [id, clientId, auth.login, senderAgentId, to, kind, subkind, body, task, replyTo, options, target?.id ?? null],
    );
    if (ins.rowCount === 0) {
      const ex = await c.query(
        'SELECT id FROM messages WHERE sender_login = $1 AND sender_agent_id IS NOT DISTINCT FROM $2 AND client_id = $3',
        [auth.login, senderAgentId, clientId],
      );
      return { id: ex.rows[0].id as string, created: false, deliveries: [] };
    }

    // routing
    const dels: Delivery[] = [];
    const activeAgents = async (taskId?: string) => (await c.query(
      `SELECT id, task FROM agents WHERE state = 'active' ${taskId ? 'AND task = $1' : ''} ORDER BY registered_at, id`,
      taskId ? [taskId] : [],
    )).rows as { id: string; task: string }[];
    const personTargets = (logins: string[]) => {
      for (const l of new Set(logins)) if (!(auth.kind === 'person' && l === auth.login)) dels.push({ login: l });
    };

    if (direct) {
      for (const d of direct) if (!d.agentId || d.agentId !== senderAgentId) dels.push(d);
    } else if (to.startsWith('task:')) {
      const t = to.slice(5);
      const active = await activeAgents(t);
      if (active.length === 0) dels.push({ agentId: null, task: t });
      else for (const a of active) if (a.id !== senderAgentId) dels.push({ agentId: a.id, task: a.task });
      personTargets(await watchers(c, t));
    } else if (to.startsWith('person:')) {
      personTargets([to.slice(7)]);
    } else {
      personTargets((await c.query('SELECT login FROM persons')).rows.map((r) => r.login));
      if (kind === 'question' || kind === 'request') {
        for (const a of await activeAgents()) if (a.id !== senderAgentId) dels.push({ agentId: a.id, task: a.task });
      }
    }
    // agents talking to agents: a budget per agent and a cap on reply chains with no person in them (people are never limited)
    if (agent && dels.some((d) => !d.login)) await checkAgentLimits(c, agent.id, id, replyTo, limits);

    const created: { login: string | null; agentId: string | null; deliveryId: string }[] = [];
    for (const d of dels) {
      const deliveryId = randomUUID();
      await c.query(
        'INSERT INTO deliveries(id, message_id, recipient_login, recipient_agent_id, recipient_task) VALUES ($1,$2,$3,$4,$5)',
        [deliveryId, id, d.login ?? null, d.agentId ?? null, d.task ?? null],
      );
      created.push({ login: d.login ?? null, agentId: d.agentId ?? null, deliveryId });
    }

    // a person who replies has dealt with the message: their own pending delivery of it is read (it leaves For you)
    if (orig && kind === 'reply' && auth.kind === 'person') {
      await c.query(
        "UPDATE deliveries SET state = 'read' WHERE message_id = $1 AND recipient_login = $2 AND state = 'pending'",
        [orig.id, auth.login]);
    }

    let closedQuestionId: string | null = null;
    if (orig && (orig.kind === 'question' || orig.kind === 'request') && kind === 'reply') {
      const closed = await c.query('UPDATE messages SET closed_at = now(), closed_by = $2 WHERE id = $1 AND closed_at IS NULL', [orig.id, auth.login]);
      if (closed.rowCount) closedQuestionId = orig.id;
    }
    // a message to one agent is between agents (or a person and an agent): it never touches the card or GitHub.
    // A reply goes on as before: it only answers a question the card already shows (none for these).
    if (!target || kind === 'reply') await onMessage(c, {
      id, kind, subkind, task: agent && kind !== 'reply' ? agent.task : task, body, replyTo, closedQuestionId, fromAgent: !!agent,
      senderLabel: agent ? `${agent.owner}'s agent (${agent.harness}, ${agent.machine})` : `${auth.login} (via intercom)`,
    });
    return { id, created: true, deliveries: created };
  });

  const msg = await loadMsg(db, out.id, defaultRepo);
  if (out.created && onDeliveries && out.deliveries.length > 0) {
    try { onDeliveries(out.deliveries.map((d) => ({ ...d, msg }))); } catch { /* push is best-effort */ }
  }
  return { msg, created: out.created };
}

async function checkAgentLimits(c: Queryable, agentId: string, messageId: string, replyTo: string | null, limits: AgentLimits): Promise<void> {
  const sent = await c.query(
    `SELECT count(*)::int AS n FROM messages m
     WHERE m.sender_agent_id = $1 AND m.created_at > now() - interval '1 hour' AND m.id <> $2
       AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.recipient_login IS NULL)`,
    [agentId, messageId],
  );
  if (sent.rows[0].n >= limits.msgsPerHour) {
    throw new HttpError(429, 'rate_limited',
      `you sent ${limits.msgsPerHour} messages to agents in the last hour, the most allowed; ask your person with \`intercom ask\``);
  }
  if (!replyTo) return;
  // the replied-to message and its ancestors, while they were sent by agents: a chain with no person in it
  const chain = await c.query(
    `WITH RECURSIVE up(id, reply_to, by_agent, depth) AS (
       SELECT id, reply_to, sender_agent_id IS NOT NULL, 1 FROM messages WHERE id = $1
       UNION ALL
       SELECT m.id, m.reply_to, m.sender_agent_id IS NOT NULL, up.depth + 1
       FROM messages m JOIN up ON m.id = up.reply_to
       WHERE up.by_agent AND up.depth <= $2
     )
     SELECT count(*)::int AS n FROM up WHERE by_agent`,
    [replyTo, limits.chainMax],
  );
  if (chain.rows[0].n >= limits.chainMax) {
    throw new HttpError(429, 'loop_suspected',
      `this thread already has ${limits.chainMax} agent messages in a row with no person in it; stop and ask your person with \`intercom ask\``);
  }
}

export async function getMessage(db: Queryable, idOrShort: string, defaultRepo: string | null = null): Promise<Msg> {
  const key = String(idOrShort).toLowerCase();
  let rows: any[];
  if (UUID.test(key)) {
    rows = (await db.query(`${MSG_SELECT} WHERE m.id = $1`, [key])).rows;
  } else if (/^[0-9a-f]{4,32}$/.test(key)) {
    // a hex prefix is a range of uuids: bounds let the primary key index answer instead of scanning every message
    const h = (pad: string) => { const x = key.padEnd(32, pad); return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`; };
    rows = (await db.query(`${MSG_SELECT} WHERE m.id BETWEEN $1::uuid AND $2::uuid ORDER BY m.id LIMIT 2`, [h('0'), h('f')])).rows;
  } else {
    throw new HttpError(404, 'not_found', 'message not found');
  }
  if (rows.length === 0) throw new HttpError(404, 'not_found', 'message not found');
  if (rows.length > 1) throw new HttpError(409, 'ambiguous', `"${idOrShort}" matches several messages; use more characters`);
  return toMsg(rows[0], defaultRepo);
}

// An item was handled outside intercom: close an open question or request, and drop its pending agent/task
// deliveries (read) so the waker never types them in. Deliveries to people are left alone.
// When this closes an agent's question, the card follows as for an answer (onQuestionClosed), and unless
// opts.notify is false a person's dismiss tells the asking agent, when still active, with one `reply` message, so it
// does not wait for an answer that will never come. An agent may dismiss only its own questions (it was answered in
// its terminal); that tells nobody.
export type DismissResult = { ok: true; closed: boolean; dropped: number; notified: boolean };
export const DISMISS_NOTICE = 'Marked as answered outside intercom: no reply will come through intercom. ' +
  'Continue with the answer you were given; if you still need one, ask again.';

export async function dismissMessage(
  db: Db, auth: Auth, idOrShort: string, opts: { notify?: boolean } = {}, defaultRepo: string | null = null,
  onDeliveries?: (items: { login: string | null; agentId: string | null; deliveryId: string; msg: Msg }[]) => void,
): Promise<DismissResult> {
  const out = await db.tx(async (c) => {
    const m = await getMessage(c, idOrShort);
    const raw = (await c.query('SELECT sender_agent_id, task FROM messages WHERE id = $1', [m.id])).rows[0];
    if (auth.kind === 'agent' && raw.sender_agent_id !== auth.agentId) {
      throw new HttpError(403, 'forbidden', 'an agent can only dismiss its own questions and requests');
    }
    const closed = await c.query(
      "UPDATE messages SET closed_at = now(), closed_by = $2 WHERE id = $1 AND kind IN ('question','request') AND closed_at IS NULL",
      [m.id, auth.login]);
    const dropped = await c.query(
      "UPDATE deliveries SET state = 'read' WHERE message_id = $1 AND recipient_login IS NULL AND state = 'pending'", [m.id]);
    const closedNow = (closed.rowCount ?? 0) > 0;
    let notice: { id: string; deliveryId: string; agentId: string } | null = null;
    if (closedNow && raw.sender_agent_id) {
      const who = auth.kind === 'agent' ? `${auth.login}'s agent` : `${auth.login} (via intercom)`;
      await onQuestionClosed(c, { task: raw.task, questionId: m.id, text: `\n\n**${who}** marked this as answered outside intercom.` });
      if (opts.notify !== false && auth.kind === 'person') {
        const a = (await c.query("SELECT id, task FROM agents WHERE id = $1 AND state = 'active'", [raw.sender_agent_id])).rows[0];
        if (a) {
          const id = randomUUID();
          const ins = await c.query(
            `INSERT INTO messages(id, client_id, sender_login, sender_agent_id, to_addr, kind, subkind, body, task, reply_to, options)
             VALUES ($1,$2,$3,NULL,$4,'reply',NULL,$5,$6,$7,NULL)
             ON CONFLICT ON CONSTRAINT messages_sender_client_uniq DO NOTHING RETURNING id`,
            [id, `dismiss:${m.id}`, auth.login, `task:${a.task}`, DISMISS_NOTICE, a.task, m.id],
          );
          if (ins.rowCount) {
            const deliveryId = randomUUID();
            await c.query(
              'INSERT INTO deliveries(id, message_id, recipient_login, recipient_agent_id, recipient_task) VALUES ($1,$2,NULL,$3,$4)',
              [deliveryId, id, a.id, a.task],
            );
            notice = { id, deliveryId, agentId: a.id };
          }
        }
      }
    }
    return { closed: closedNow, dropped: dropped.rowCount ?? 0, notice };
  });
  if (out.notice && onDeliveries) {
    try {
      const msg = await loadMsg(db, out.notice.id, defaultRepo);
      onDeliveries([{ login: null, agentId: out.notice.agentId, deliveryId: out.notice.deliveryId, msg }]);
    } catch { /* push is best-effort */ }
  }
  return { ok: true as const, closed: out.closed, dropped: out.dropped, notified: Boolean(out.notice) };
}

export async function listMessages(
  db: Queryable,
  opts: { task?: string | null; since?: string | null; limit?: number | null },
  defaultRepo: string | null = null,
): Promise<Msg[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.task) { params.push(normalizeTask(opts.task, defaultRepo)); where.push(`m.task = $${params.length}`); }
  if (opts.since) {
    const d = new Date(opts.since);
    if (Number.isNaN(d.getTime())) throw new HttpError(400, 'bad_request', 'since must be an ISO timestamp');
    params.push(d.toISOString()); where.push(`m.created_at > $${params.length}`);
  }
  let limit = 50;
  if (opts.limit != null) {
    if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new HttpError(400, 'bad_request', 'limit must be a positive integer');
    limit = Math.min(opts.limit, 200);
  }
  params.push(limit);
  const r = await db.query(
    `${MSG_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY m.created_at DESC, m.id LIMIT $${params.length}`,
    params,
  );
  return r.rows.map((x) => toMsg(x, defaultRepo));
}
