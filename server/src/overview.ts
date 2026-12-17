import type { Db } from './db.ts';
import type { Auth } from './http.ts';
import type { Config } from './config.ts';
import { displayTask } from './tasks.ts';
import { MSG_SELECT, toMsg, type Msg } from './messages.ts';

export type Overview = { needsYou: Msg[]; waitingOnOthers: Msg[]; waiting: { msg: Msg; reason: string }[]; recent: Msg[] };

export async function overview(db: Db, auth: Auth, config: Config): Promise<Overview> {
  const repo = config.defaultRepo;
  const needs = await db.query(
    `${MSG_SELECT}
     WHERE m.kind IN ('question','request') AND m.closed_at IS NULL
       AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.recipient_login = $1)
     ORDER BY m.created_at, m.id`, [auth.login]);

  // the open questions and requests this person or one of their agents (sender_login is the agent's owner) asked
  // someone else; one that reaches this person is NEEDS YOU, not waiting on others
  const mine = await db.query(
    `${MSG_SELECT}
     WHERE m.kind IN ('question','request') AND m.closed_at IS NULL
       AND m.sender_login = $1
       AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.recipient_login = $1)
     ORDER BY m.created_at, m.id`, [auth.login]);

  const w = await db.query(
    `SELECT x.*,
        floor(extract(epoch FROM (now() - x.created_at)) / 60)::int AS age_min,
        (x.kind IN ('question','request') AND x.closed_at IS NULL) AS unanswered,
        EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = x.id AND d.recipient_login IS NULL
                AND d.state = 'pending' AND d.recipient_agent_id IS NOT NULL) AS bound_pending,
        (SELECT d.recipient_task FROM deliveries d WHERE d.message_id = x.id AND d.recipient_login IS NULL
           AND d.state = 'pending' AND d.recipient_agent_id IS NULL ORDER BY d.id LIMIT 1) AS unbound_task
     FROM (${MSG_SELECT}) x
     WHERE x.created_at < now() - ($1::int * interval '1 minute')
       AND ((x.kind IN ('question','request') AND x.closed_at IS NULL)
         OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = x.id AND d.recipient_login IS NULL AND d.state = 'pending'))
     ORDER BY x.created_at, x.id`, [config.staleMinutes]);
  const waiting = w.rows.map((r) => {
    const reason = r.unanswered
      ? `no answer for ${r.age_min}m`
      : r.bound_pending
        ? 'not delivered: agent busy or blocked'
        : r.unbound_task ? `no agent on ${displayTask(r.unbound_task, repo)}` : 'not delivered yet';
    return { msg: toMsg(r, repo), reason };
  });

  const recent = await db.query(
    `${MSG_SELECT} WHERE m.kind = 'status' OR m.to_addr = 'all' ORDER BY m.created_at DESC, m.id LIMIT 50`);

  return {
    needsYou: needs.rows.map((r) => toMsg(r, repo)),
    waitingOnOthers: mine.rows.map((r) => toMsg(r, repo)),
    waiting,
    recent: recent.rows.map((r) => toMsg(r, repo)),
  };
}
