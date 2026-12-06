import { randomUUID } from 'node:crypto';
import type { Db } from './db.ts';
import { HttpError, type Auth } from './http.ts';
import { issueToken } from './auth.ts';
import { onAgentRegistered, onAgentsGone } from './cards.ts';
import { ensureTask, type Queryable } from './tasks.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HARNESSES = ['claude-code', 'codex'];

// Unbound pending task deliveries (agent and person both NULL), each with the agent it should go to: the oldest
// active agent on its task that did not send the message (NULL when there is none).
const UNBOUND_TARGETS = `
  SELECT d.id, d.message_id, pick.agent_id
  FROM deliveries d
  JOIN messages m ON m.id = d.message_id
  CROSS JOIN LATERAL (
    SELECT a.id AS agent_id FROM agents a
    WHERE a.task = d.recipient_task AND a.state = 'active' AND a.id IS DISTINCT FROM m.sender_agent_id
    ORDER BY a.registered_at, a.id LIMIT 1
  ) pick
  WHERE d.state = 'pending' AND d.recipient_agent_id IS NULL AND d.recipient_login IS NULL
    AND d.recipient_task IS NOT NULL AND ($1::text IS NULL OR d.recipient_task = $1)`;

// Binds unbound task deliveries to an active agent on their task (all tasks when task is null). An agent never
// holds two copies of one message: when the chosen agent already has one, the unbound copy is dropped instead.
export async function bindUnbound(c: Queryable, task: string | null): Promise<void> {
  await c.query(
    `DELETE FROM deliveries d USING (${UNBOUND_TARGETS}) t
     WHERE d.id = t.id
       AND EXISTS (SELECT 1 FROM deliveries k WHERE k.message_id = t.message_id AND k.recipient_agent_id = t.agent_id)`,
    [task],
  );
  await c.query(
    `UPDATE deliveries d SET recipient_agent_id = t.agent_id, claimed_until = NULL
     FROM (${UNBOUND_TARGETS}) t WHERE d.id = t.id AND d.recipient_agent_id IS NULL`, // re-checked if a concurrent bind won
    [task],
  );
}

// Unbinds pending deliveries held by gone agents (all gone agents when agentIds is null) and hands them to another
// active agent on the task, or leaves them for the next agent that registers on it. Rows with a live claim lease
// stay bound: a waker is typing them right now and its ack must still land; release or the lease expiring (sweep)
// unbinds them later.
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
       AND k.message_id = d.message_id AND k.recipient_task = d.recipient_task AND k.id < d.id
       AND ($1::uuid[] IS NULL OR d.recipient_task IN (SELECT task FROM agents WHERE id = ANY($1::uuid[])))`,
    [agentIds],
  );
  if (agentIds === null) return bindUnbound(c, null);
  const tasks = await c.query('SELECT DISTINCT task FROM agents WHERE id = ANY($1::uuid[])', [agentIds]);
  for (const r of tasks.rows) await bindUnbound(c, r.task);
}

// Marks agents gone and releases their unclaimed pending deliveries.
export async function markGone(c: Queryable, agentIds: string[]): Promise<void> {
  if (agentIds.length === 0) return;
  await c.query("UPDATE agents SET state = 'gone' WHERE id = ANY($1::uuid[])", [agentIds]);
  await unbindGoneDeliveries(c, agentIds);
  await onAgentsGone(c, agentIds);
}

export async function registerAgent(
  db: Db,
  auth: Auth,
  input: { task: string; machineId: string; terminal: string; harness: string },
): Promise<{ id: string; token: string; task: string }> {
  if (!HARNESSES.includes(input.harness)) throw new HttpError(400, 'bad_request', `harness must be one of ${HARNESSES.join(', ')}`);
  if (typeof input.terminal !== 'string' || !input.terminal.trim()) throw new HttpError(400, 'bad_request', 'terminal is required');
  if (typeof input.machineId !== 'string' || !UUID.test(input.machineId)) throw new HttpError(404, 'not_found', 'unknown machine');
  let id = randomUUID();
  let token = '';
  await db.tx(async (c) => {
    // two first registrations of one terminal would both find no active row to lock: serialise them per terminal
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`agent-terminal:${input.machineId}:${input.terminal}`]);
    const m = await c.query('SELECT 1 FROM machines WHERE id = $1', [input.machineId]);
    if (m.rowCount === 0) throw new HttpError(404, 'not_found', 'unknown machine');
    await ensureTask(c, input.task);
    const prev = await c.query(
      "SELECT id, owner, task FROM agents WHERE machine_id = $1 AND terminal = $2 AND state = 'active' ORDER BY registered_at, id FOR UPDATE",
      [input.machineId, input.terminal],
    );
    // the same session registering again (Claude's SessionStart fires on resume/clear/compact): keep its id, so
    // replies to what it asked before still reach it
    const same = prev.rows.find((r) => r.owner === auth.login && r.task === input.task);
    // terminal reuse: whatever other agent was active at this address is gone now
    await markGone(c, prev.rows.filter((r) => r !== same).map((r) => r.id));
    if (same) {
      id = same.id;
      await c.query('UPDATE agents SET harness = $2, last_seen_at = now() WHERE id = $1', [id, input.harness]);
    } else {
      await c.query(
        'INSERT INTO agents(id, owner, task, machine_id, terminal, harness) VALUES ($1, $2, $3, $4, $5, $6)',
        [id, auth.login, input.task, input.machineId, input.terminal, input.harness],
      );
    }
    await bindUnbound(c, input.task);
    await onAgentRegistered(c, id, input.task);
    // in the same transaction: a failure here must not leave an agent that has no token
    token = await issueToken(c, 'agent', { login: auth.login, agentId: id, ttlHours: 24 });
  });
  return { id, token, task: input.task };
}

export async function watchers(c: Queryable, task: string): Promise<string[]> {
  // agent owners plus the GitHub assignees (as their stored person login)
  const r = await c.query(
    `SELECT owner AS login FROM agents WHERE task = $1
     UNION
     SELECT p.login FROM persons p JOIN tasks t ON t.id = $1
     WHERE lower(p.login) IN (SELECT lower(x) FROM unnest(t.assignees) x)`,
    [task],
  );
  return r.rows.map((x) => x.login);
}
