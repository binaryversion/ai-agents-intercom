import { randomUUID } from 'node:crypto';
import type { Db } from './db.ts';
import { HttpError, type Auth } from './http.ts';
import { issueToken } from './auth.ts';
import { ensureTask, type Queryable } from './tasks.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HARNESSES = ['claude-code', 'codex'];

// Unbinds pending deliveries held by gone agents (all gone agents when agentIds is null) so the next agent on the
// task can pick them up. Rows with a live claim lease stay bound: a waker is typing them right now and its ack must
// still land; release or the lease expiring (sweep) unbinds them later.
export async function unbindGoneDeliveries(c: Queryable, agentIds: string[] | null): Promise<void> {
  await c.query(
    `UPDATE deliveries d SET recipient_agent_id = NULL, claimed_until = NULL
     FROM agents a
     WHERE a.id = d.recipient_agent_id AND a.state = 'gone' AND d.state = 'pending'
       AND (d.claimed_until IS NULL OR d.claimed_until < now())
       AND ($1::uuid[] IS NULL OR a.id = ANY($1::uuid[]))`,
    [agentIds],
  );
  // several agents on one task each held a copy of the same message; keep one unbound copy per (message, task)
  await c.query(
    `DELETE FROM deliveries d USING deliveries k
     WHERE d.state = 'pending' AND d.recipient_agent_id IS NULL AND d.recipient_login IS NULL AND d.recipient_task IS NOT NULL
       AND k.state = 'pending' AND k.recipient_agent_id IS NULL AND k.recipient_login IS NULL
       AND k.message_id = d.message_id AND k.recipient_task = d.recipient_task AND k.id < d.id`,
  );
}

// Marks agents gone and releases their unclaimed pending deliveries.
export async function markGone(c: Queryable, agentIds: string[]): Promise<void> {
  if (agentIds.length === 0) return;
  await c.query("UPDATE agents SET state = 'gone' WHERE id = ANY($1::uuid[])", [agentIds]);
  await unbindGoneDeliveries(c, agentIds);
}

export async function registerAgent(
  db: Db,
  auth: Auth,
  input: { task: string; machineId: string; terminal: string; harness: string },
): Promise<{ id: string; token: string; task: string }> {
  if (!HARNESSES.includes(input.harness)) throw new HttpError(400, 'bad_request', `harness must be one of ${HARNESSES.join(', ')}`);
  if (typeof input.terminal !== 'string' || !input.terminal.trim()) throw new HttpError(400, 'bad_request', 'terminal is required');
  if (typeof input.machineId !== 'string' || !UUID.test(input.machineId)) throw new HttpError(404, 'not_found', 'unknown machine');
  const id = randomUUID();
  await db.tx(async (c) => {
    const m = await c.query('SELECT 1 FROM machines WHERE id = $1', [input.machineId]);
    if (m.rowCount === 0) throw new HttpError(404, 'not_found', 'unknown machine');
    await ensureTask(c, input.task);
    // terminal reuse: whatever agent was active at this address is gone now
    const prev = await c.query(
      "SELECT id FROM agents WHERE machine_id = $1 AND terminal = $2 AND state = 'active' FOR UPDATE",
      [input.machineId, input.terminal],
    );
    await markGone(c, prev.rows.map((r) => r.id));
    await c.query(
      'INSERT INTO agents(id, owner, task, machine_id, terminal, harness) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, auth.login, input.task, input.machineId, input.terminal, input.harness],
    );
    await c.query(
      "UPDATE deliveries SET recipient_agent_id = $1 WHERE recipient_task = $2 AND recipient_agent_id IS NULL AND state = 'pending'",
      [id, input.task],
    );
  });
  const token = await issueToken(db, 'agent', { login: auth.login, agentId: id, ttlHours: 24 });
  return { id, token, task: input.task };
}

export async function watchers(c: Queryable, task: string): Promise<string[]> {
  const r = await c.query('SELECT DISTINCT owner FROM agents WHERE task = $1', [task]);
  return r.rows.map((x) => x.owner);
}
