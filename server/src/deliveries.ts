import type { Db } from './db.ts';
import { HttpError, type Auth } from './http.ts';
import { markGone, unbindGoneDeliveries } from './agents.ts';
import { MSG_SELECT, toMsg, type Msg } from './messages.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export const CLAIM_LEASE_MINUTES = 2;

export type InboxItem = { deliveryId: string; msg: Msg };
export type ReportItem = { deliveryId: string; msg: Msg; inReplyTo: Msg | null };

function idList(v: unknown, name = 'ids'): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !UUID.test(x))) {
    throw new HttpError(400, 'bad_request', `${name} must be an array of ids`);
  }
  return [...new Set(v.map((x: string) => x.toLowerCase()))];
}

export async function inbox(db: Db, auth: Auth, defaultRepo: string | null = null): Promise<InboxItem[]> {
  if (auth.kind === 'machine') throw new HttpError(403, 'forbidden', 'machine tokens have no inbox');
  const r = auth.kind === 'agent'
    ? await db.query(
      `SELECT d.id AS delivery_id, x.* FROM deliveries d JOIN (${MSG_SELECT}) x ON x.id = d.message_id
       WHERE d.recipient_agent_id = $1 AND d.state IN ('pending','delivered')
       ORDER BY x.created_at, d.id`, [auth.agentId])
    : await db.query(
      `SELECT d.id AS delivery_id, x.* FROM deliveries d JOIN (${MSG_SELECT}) x ON x.id = d.message_id
       WHERE d.recipient_login = $1 AND d.state = 'pending'
       ORDER BY x.created_at, d.id`, [auth.login]);
  return r.rows.map((x) => ({ deliveryId: x.delivery_id, msg: toMsg(x, defaultRepo) }));
}

export async function machineAgents(db: Db, machineId: string): Promise<{ id: string; terminal: string; harness: string }[]> {
  const r = await db.query("SELECT id, terminal, harness FROM agents WHERE machine_id = $1 AND state = 'active' ORDER BY registered_at, id", [machineId]);
  return r.rows.map((x) => ({ id: x.id, terminal: x.terminal, harness: x.harness }));
}

export async function machineReport(
  db: Db,
  machineId: string,
  input: { seen?: unknown; gone?: unknown; repos?: unknown },
  defaultRepo: string | null = null,
): Promise<{ deliveries: { agentId: string; terminal: string; items: ReportItem[] }[] }> {
  const seenRaw = input.seen ?? [];
  if (!Array.isArray(seenRaw)) throw new HttpError(400, 'bad_request', 'seen must be an array');
  const seen = seenRaw.map((s: any) => {
    if (!s || typeof s.agentId !== 'string' || !UUID.test(s.agentId)) throw new HttpError(400, 'bad_request', 'seen entries need an agentId');
    return { agentId: s.agentId.toLowerCase(), status: typeof s.status === 'string' ? s.status : '' };
  });
  const gone = idList(input.gone ?? [], 'gone');
  let repos: string[] | null = null;
  if (input.repos !== undefined) {
    if (!Array.isArray(input.repos) || input.repos.some((r) => typeof r !== 'string' || !REPO.test(r))) {
      throw new HttpError(400, 'bad_request', 'repos must be an array of owner/repo');
    }
    repos = [...new Set(input.repos as string[])];
  }

  const all = [...new Set([...seen.map((s) => s.agentId), ...gone])];
  if (all.length > 0) {
    const own = await db.query('SELECT id FROM agents WHERE machine_id = $1 AND id = ANY($2::uuid[])', [machineId, all]);
    if (own.rowCount !== all.length) throw new HttpError(403, 'forbidden', 'agent does not belong to this machine');
  }

  await db.tx(async (c) => {
    await c.query('UPDATE machines SET last_report_at = now() WHERE id = $1', [machineId]);
    if (repos) {
      await c.query('DELETE FROM machine_repos WHERE machine_id = $1 AND repo <> ALL($2::text[])', [machineId, repos]);
      await c.query('INSERT INTO machine_repos(machine_id, repo) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING', [machineId, repos]);
    }
    // lock the agent rows so a concurrent register/markGone cannot interleave with this report
    if (all.length > 0) await c.query('SELECT 1 FROM agents WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [all]);
    const goneSet = new Set(gone);
    const fresh = seen.filter((s) => !goneSet.has(s.agentId));
    if (fresh.length > 0) {
      // the waker's word on each agent (idle, working, blocked...) is what `intercom agents` shows
      await c.query(
        `UPDATE agents a SET last_seen_at = now(), status = NULLIF(s.status, ''), status_at = now()
         FROM unnest($1::uuid[], $2::text[]) AS s(id, status)
         WHERE a.id = s.id AND a.state = 'active'`,
        [fresh.map((s) => s.agentId), fresh.map((s) => s.status.slice(0, 40))]);
    }
    await markGone(c, gone);
  });

  const goneSet = new Set(gone);
  const idle = [...new Set(seen.filter((s) => s.status === 'idle' && !goneSet.has(s.agentId)).map((s) => s.agentId))];
  if (idle.length === 0) return { deliveries: [] };

  const r = await db.query(
    `SELECT d.id AS delivery_id, d.recipient_agent_id AS agent_id, a.terminal AS agent_terminal, x.*
     FROM deliveries d
     JOIN agents a ON a.id = d.recipient_agent_id AND a.machine_id = $1 AND a.state = 'active'
     JOIN (${MSG_SELECT}) x ON x.id = d.message_id
     WHERE d.recipient_agent_id = ANY($2::uuid[]) AND d.state = 'pending'
       AND (d.claimed_until IS NULL OR d.claimed_until < now())
     ORDER BY x.created_at, d.id`,
    [machineId, idle],
  );
  const parents = [...new Set(r.rows.filter((x) => x.kind === 'reply' && x.reply_to).map((x) => x.reply_to as string))];
  const byId = new Map<string, Msg>();
  if (parents.length > 0) {
    const p = await db.query(`${MSG_SELECT} WHERE m.id = ANY($1::uuid[])`, [parents]);
    for (const row of p.rows) byId.set(row.id, toMsg(row, defaultRepo));
  }
  const groups = new Map<string, { agentId: string; terminal: string; items: ReportItem[] }>();
  for (const x of r.rows) {
    let g = groups.get(x.agent_id);
    if (!g) groups.set(x.agent_id, (g = { agentId: x.agent_id, terminal: x.agent_terminal, items: [] }));
    g.items.push({
      deliveryId: x.delivery_id,
      msg: toMsg(x, defaultRepo),
      inReplyTo: x.kind === 'reply' && x.reply_to ? byId.get(x.reply_to) ?? null : null,
    });
  }
  return { deliveries: [...groups.values()] };
}

// Atomic: of concurrent callers, exactly one gets each id.
export async function claim(db: Db, machineId: string, ids: unknown): Promise<string[]> {
  const list = idList(ids);
  if (list.length === 0) return [];
  const r = await db.query(
    `UPDATE deliveries d SET claimed_until = now() + make_interval(mins => $3)
     FROM agents a
     WHERE d.id = ANY($1::uuid[]) AND d.state = 'pending'
       AND (d.claimed_until IS NULL OR d.claimed_until < now())
       AND a.id = d.recipient_agent_id AND a.machine_id = $2 AND a.state = 'active'
     RETURNING d.id`,
    [list, machineId, CLAIM_LEASE_MINUTES],
  );
  return r.rows.map((x) => x.id);
}

// Only rows this machine has claimed (lease may have lapsed: the text was typed, so still record it) move to delivered.
// Known gap, accepted: if the lease lapses and the sweep unbinds the row (its agent is gone) before this ack arrives,
// the ack finds no row and the message is typed again to the next agent: delivery is at-least-once.
export async function ack(db: Db, machineId: string, ids: unknown): Promise<void> {
  const list = idList(ids);
  if (list.length === 0) return;
  await db.query(
    `UPDATE deliveries d SET state = 'delivered', delivered_at = now()
     FROM agents a
     WHERE d.id = ANY($1::uuid[]) AND d.state = 'pending' AND d.claimed_until IS NOT NULL
       AND a.id = d.recipient_agent_id AND a.machine_id = $2`,
    [list, machineId],
  );
}

export async function release(db: Db, machineId: string, ids: unknown): Promise<void> {
  const list = idList(ids);
  if (list.length === 0) return;
  await db.tx(async (c) => {
    const r = await c.query(
      `UPDATE deliveries d SET claimed_until = NULL
       FROM agents a
       WHERE d.id = ANY($1::uuid[]) AND d.state = 'pending'
         AND a.id = d.recipient_agent_id AND a.machine_id = $2
       RETURNING a.id AS agent_id`,
      [list, machineId],
    );
    if (r.rows.length === 0) return;
    // a row still bound to an agent that went gone meanwhile goes back to the task
    await unbindGoneDeliveries(c, [...new Set(r.rows.map((x) => x.agent_id as string))]);
  });
}

export async function markRead(db: Db, auth: Auth, ids: unknown): Promise<void> {
  if (auth.kind === 'machine') throw new HttpError(403, 'forbidden', 'machine tokens cannot mark read');
  const list = idList(ids);
  if (list.length === 0) return;
  if (auth.kind === 'agent') {
    await db.query(
      "UPDATE deliveries SET state = 'read' WHERE id = ANY($1::uuid[]) AND recipient_agent_id = $2 AND state IN ('pending','delivered')",
      [list, auth.agentId],
    );
  } else {
    await db.query(
      "UPDATE deliveries SET state = 'read' WHERE id = ANY($1::uuid[]) AND recipient_login = $2 AND state IN ('pending','delivered')",
      [list, auth.login],
    );
  }
}
