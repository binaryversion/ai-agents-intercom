import { randomUUID } from 'node:crypto';
import { HARNESS_IDS, checkChoice } from './catalog.ts';
import type { Db } from './db.ts';
import type { Config } from './config.ts';
import { HttpError, type Auth } from './http.ts';
import { displayTask, type Queryable } from './tasks.ts';
import { statusForCard, type Column } from './mapping.ts';
import { enqueueStatus, enqueueLabel, enqueueBody, setComment, appendComment } from './outbox.ts';
import { renderStartPrompt, startPromptKey, startTemplates } from './settings.ts';

export const ONLINE_MINUTES = 3;
export const JOB_TIMEOUT_MINUTES = 10;
const DONE_TARGETS = ['none', 'local', 'draft-pr', 'pr-ready', 'merged'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABEL = 'needs-you';

export type Card = {
  task: string; repo: string | null; number: number | null; title: string | null; body: string | null; url: string | null;
  assignees: string[]; status: string | null; priority: string | null; size: string | null; labels: { name: string; color: string | null }[]; issueState: string | null; colSince: string; subIssues: { total: number; done: number } | null; ghUpdatedAt: string | null; ghCreatedAt: string | null;
  column: Column; doneTarget: string; harness: string; model: string | null; effort: string | null;
  machine: { id: string; name: string } | null; terminal: string | null; agentId: string | null;
  branch: string | null; warning: string | null; job: { id: string; state: string } | null;
  lastStatus: { body: string; at: string } | null;
};
export type MachineInfo = { id: string; name: string; online: boolean; repos: string[] };

const CARD_SELECT = `
  SELECT c.*, t.id AS task_id, t.repo, t.issue_number, t.title, t.body, t.assignees, t.status, t.priority, t.size, t.labels,
         (SELECT coalesce(jsonb_object_agg(rl.name, rl.color), '{}') FROM repo_labels rl WHERE rl.repo = t.repo AND rl.name = ANY(t.labels)) AS label_colors,
         t.issue_state, t.sub_total, t.sub_done, t.gh_updated_at, t.gh_created_at, m.name AS machine_name, j.id AS job_id, j.state AS job_state,
         ls.body AS last_status_body, ls.created_at AS last_status_at
  FROM cards c
  JOIN tasks t ON t.id = c.task
  LEFT JOIN machines m ON m.id = c.machine_id
  LEFT JOIN start_jobs j ON j.task = c.task AND j.state IN ('pending','taken')
  LEFT JOIN LATERAL (
    SELECT body, created_at FROM messages m WHERE m.task = c.task AND m.kind = 'status' AND m.sender_agent_id IS NOT NULL
      AND m.to_agent_id IS NULL -- a status sent to one agent is not the card's news
    ORDER BY created_at DESC LIMIT 1) ls ON true`;

function toCard(x: any, defaultRepo: string | null): Card {
  return {
    task: displayTask(x.task, defaultRepo), repo: x.repo, number: x.issue_number, title: x.title, body: x.body,
    url: x.repo && x.issue_number ? `https://github.com/${x.repo}/issues/${x.issue_number}` : null,
    assignees: x.assignees, status: x.status, priority: x.priority, size: x.size,
    labels: (x.labels ?? []).map((name: string) => ({ name, color: x.label_colors?.[name] ?? null })), issueState: x.issue_state,
    colSince: new Date(x.col_since).toISOString(), subIssues: x.sub_total > 0 ? { total: x.sub_total, done: x.sub_done ?? 0 } : null,
    ghUpdatedAt: x.gh_updated_at ? new Date(x.gh_updated_at).toISOString() : null,
    ghCreatedAt: x.gh_created_at ? new Date(x.gh_created_at).toISOString() : null,
    column: x.col, doneTarget: x.done_target, harness: x.harness, model: x.model, effort: x.effort,
    machine: x.machine_id ? { id: x.machine_id, name: x.machine_name } : null,
    terminal: x.terminal, agentId: x.agent_id, branch: x.branch, warning: x.warning,
    job: x.job_id ? { id: x.job_id, state: x.job_state } : null,
    lastStatus: x.last_status_body != null ? { body: x.last_status_body, at: new Date(x.last_status_at).toISOString() } : null,
  };
}

async function loadCard(c: Queryable, task: string, defaultRepo: string | null): Promise<Card> {
  const r = await c.query(`${CARD_SELECT} WHERE c.task = $1`, [task]);
  return toCard(r.rows[0], defaultRepo);
}

export async function board(db: Db, login: string, config: Pick<Config, 'defaultRepo'>): Promise<{ cards: Card[]; machines: MachineInfo[] }> {
  const cards = await db.query(
    `${CARD_SELECT}
     WHERE c.col <> 'archived' AND EXISTS (SELECT 1 FROM unnest(t.assignees) a WHERE lower(a) = lower($1))
     ORDER BY t.repo, t.issue_number`,
    [login],
  );
  const machines = await db.query(
    `SELECT m.id, m.name, coalesce(m.last_report_at > now() - make_interval(mins => $2), false) AS online,
            coalesce((SELECT array_agg(r.repo ORDER BY r.repo) FROM machine_repos r WHERE r.machine_id = m.id), '{}') AS repos
     FROM machines m WHERE m.created_by = $1 ORDER BY m.created_at, m.id`,
    [login, ONLINE_MINUTES],
  );
  return {
    cards: cards.rows.map((x) => toCard(x, config.defaultRepo)),
    machines: machines.rows.map((m) => ({ id: m.id, name: m.name, online: m.online, repos: m.repos })),
  };
}

/** Locks the card row (serialises actions on one task) and checks the caller is an assignee. Call first in the transaction. */
async function lockCard(c: Queryable, auth: Auth, task: string): Promise<any> {
  if (auth.kind !== 'person') throw new HttpError(403, 'forbidden', 'only people can act on cards');
  const row = (await c.query(
    `SELECT c.*, t.repo, t.issue_number, t.assignees, t.body, t.gh_updated_at
     FROM cards c JOIN tasks t ON t.id = c.task WHERE c.task = $1 FOR UPDATE OF c`,
    [task],
  )).rows[0];
  if (!row) throw new HttpError(404, 'not_found', `no card for ${task}`);
  if (!(row.assignees as string[]).some((a) => a.toLowerCase() === auth.login.toLowerCase())) {
    throw new HttpError(403, 'forbidden', `${auth.login} is not assigned to ${task}`);
  }
  return row;
}

async function setColumn(c: Queryable, task: string, col: Column, doneTarget: string): Promise<void> {
  await c.query('UPDATE cards SET col = $2, col_since = CASE WHEN col IS DISTINCT FROM $2 THEN now() ELSE col_since END, updated_at = now() WHERE task = $1', [task, col]);
  const status = statusForCard(col, doneTarget);
  if (status) await enqueueStatus(c, task, status);
}

async function hasLiveAgent(c: Queryable, task: string): Promise<boolean> {
  return !!(await c.query("SELECT 1 FROM agents WHERE task = $1 AND state = 'active' LIMIT 1", [task])).rowCount;
}

function optString(v: unknown, name: string): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'string') throw new HttpError(400, 'bad_request', `${name} must be a string`);
  return v.trim() || null;
}

export async function approveCard(
  db: Db, auth: Auth, task: string,
  opts: { doneTarget?: unknown; harness?: unknown; model?: unknown; effort?: unknown } = {},
  defaultRepo: string | null = null,
): Promise<Card> {
  if (opts.doneTarget !== undefined && !DONE_TARGETS.includes(opts.doneTarget as string)) throw new HttpError(400, 'bad_request', `doneTarget must be one of ${DONE_TARGETS.join(', ')}`);
  if (opts.harness !== undefined && !HARNESS_IDS.includes(opts.harness as string)) throw new HttpError(400, 'bad_request', `harness must be one of ${HARNESS_IDS.join(', ')}`);
  const model = optString(opts.model, 'model');
  const effort = optString(opts.effort, 'effort');
  return db.tx(async (c) => {
    const card = await lockCard(c, auth, task);
    if (card.col !== 'todo' && card.col !== 'ready') throw new HttpError(409, 'conflict', `card is ${card.col}, only a todo or ready card can be approved`);
    const doneTarget = (opts.doneTarget as string | undefined) ?? card.done_target;
    const harness = (opts.harness as string | undefined) ?? card.harness;
    const newModel = model === undefined ? card.model : model;
    const newEffort = effort === undefined ? card.effort : effort;
    // only when the request sets one of them: a target-only re-approve keeps whatever the card holds
    if (opts.harness !== undefined || model !== undefined || effort !== undefined) {
      const bad = checkChoice(harness, newModel, newEffort);
      if (bad) throw new HttpError(400, 'bad_request', bad);
    }
    await c.query(
      'UPDATE cards SET done_target = $2, harness = $3, model = $4, effort = $5, warning = NULL WHERE task = $1',
      [task, doneTarget, harness, newModel, newEffort],
    );
    await setColumn(c, task, 'ready', doneTarget);
    return loadCard(c, task, defaultRepo);
  });
}

export async function startCard(db: Db, auth: Auth, task: string, machineId: unknown, defaultRepo: string | null = null): Promise<Card> {
  if (typeof machineId !== 'string' || !UUID.test(machineId)) throw new HttpError(400, 'bad_request', 'machineId is required');
  return db.tx(async (c) => {
    const card = await lockCard(c, auth, task);
    const machine = (await c.query(
      `SELECT id, name, created_by, coalesce(last_report_at > now() - make_interval(mins => $2), false) AS online FROM machines WHERE id = $1`,
      [machineId.toLowerCase(), ONLINE_MINUTES],
    )).rows[0];
    if (!machine) throw new HttpError(400, 'bad_request', 'unknown machine');
    if (machine.created_by !== auth.login) throw new HttpError(403, 'forbidden', 'that machine belongs to someone else');
    if ((await c.query("SELECT 1 FROM start_jobs WHERE task = $1 AND state IN ('pending','taken')", [task])).rowCount) {
      throw new HttpError(409, 'conflict', 'a start job is already open for this card');
    }
    if (card.col !== 'ready' && card.col !== 'needs_you') throw new HttpError(409, 'conflict', `card is ${card.col}, only a ready or needs-you card can be started`);
    // needs_you is also an agent waiting on a question; a second agent would share its worktree
    if (await hasLiveAgent(c, task)) throw new HttpError(409, 'conflict', 'an agent is still running on this task');
    if (!machine.online) throw new HttpError(400, 'bad_request', `machine ${machine.name} is offline`);
    if (!card.repo || !(await c.query('SELECT 1 FROM machine_repos WHERE machine_id = $1 AND repo = $2', [machine.id, card.repo])).rowCount) {
      throw new HttpError(400, 'bad_request', `machine ${machine.name} has no checkout of ${card.repo}`);
    }
    await c.query("UPDATE cleanup_jobs SET state = 'failed', error = 'card restarted' WHERE task = $1 AND state IN ('pending','taken')", [task]);
    const jobId = randomUUID();
    await c.query(
      'INSERT INTO start_jobs(id, task, machine_id, requested_by) VALUES ($1, $2, $3, $4)',
      [jobId, task, machine.id, auth.login],
    );
    await c.query(
      "UPDATE cards SET machine_id = $2, branch = $3, terminal = NULL, agent_id = NULL, warning = NULL WHERE task = $1",
      [task, machine.id, `issue-${card.issue_number}`],
    );
    await setColumn(c, task, 'running', card.done_target);
    if (card.col === 'needs_you') await enqueueLabel(c, task, LABEL, false);
    // one comment per start: a restart adds its own line instead of rewriting the first run's
    await setComment(c, task, `start:${task}:${jobId}`,
      `**${auth.login} (via intercom)**\nStarted on ${machine.name} with ${card.harness}, target ${card.done_target}.`);
    return loadCard(c, task, defaultRepo);
  });
}

export async function archiveCard(db: Db, auth: Auth, task: string, defaultRepo: string | null = null, keep = false): Promise<Card & { cleanupQueued: boolean }> {
  return db.tx(async (c) => {
    const card = await lockCard(c, auth, task);
    if (await hasLiveAgent(c, task)) throw new HttpError(409, 'conflict', 'card is running: stop the agent first');
    // a job nobody ran yet must not start an agent on an archived card
    // (a taken job is a machine starting the agent right now: its late ok ack queues the cleanup, see ackJob)
    const taken = !!(await c.query("SELECT 1 FROM start_jobs WHERE task = $1 AND state = 'taken'", [task])).rowCount;
    await c.query("UPDATE start_jobs SET state = 'failed', error = $2 WHERE task = $1 AND state IN ('pending','taken')", [task, keep ? 'card archived (keep)' : 'card archived']);
    const cleanupQueued = !keep && !taken && card.col !== 'archived' && !!card.machine_id && !!card.branch;
    if (cleanupQueued) {
      await c.query(
        'INSERT INTO cleanup_jobs(id, task, machine_id, terminal, agent_id, branch) VALUES ($1, $2, $3, $4, $5, $6)',
        [randomUUID(), task, card.machine_id, card.terminal, card.agent_id, card.branch],
      );
    }
    await setColumn(c, task, 'archived', card.done_target);
    if (card.col === 'needs_you') await enqueueLabel(c, task, LABEL, false);
    return { ...(await loadCard(c, task, defaultRepo)), cleanupQueued };
  });
}

export async function saveBody(db: Db, auth: Auth, task: string, body: unknown, baseUpdatedAt: unknown, defaultRepo: string | null = null): Promise<Card> {
  if (typeof body !== 'string') throw new HttpError(400, 'bad_request', 'body must be a string');
  const base = typeof baseUpdatedAt === 'string' ? Date.parse(baseUpdatedAt) : NaN;
  if (Number.isNaN(base)) throw new HttpError(400, 'bad_request', 'baseUpdatedAt must be an ISO timestamp');
  return db.tx(async (c) => {
    await c.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE', [task]); // tasks before cards, as the poller locks them
    const card = await lockCard(c, auth, task);
    const cur = card.gh_updated_at ? new Date(card.gh_updated_at).getTime() : null;
    if (cur !== null && cur !== base) {
      throw new HttpError(409, 'conflict', 'the issue changed on GitHub since you opened it', {
        current: { body: card.body, ghUpdatedAt: new Date(cur).toISOString() },
      });
    }
    await c.query('UPDATE tasks SET body = $2 WHERE id = $1', [task, body]);
    await enqueueBody(c, task, body);
    return loadCard(c, task, defaultRepo);
  });
}

// ---- start jobs ----

export type JobInfo = { id: string; task: string; repo: string; number: number; title: string | null; body: string | null; doneTarget: string; harness: string; model: string | null; effort: string | null; owner: string;
  /** The first prompt, rendered from the harness's start prompt setting; absent for a harness without one. */
  prompt?: string };

/** A job failed: the card needs the person, and GitHub learns it. The card row is locked by the caller. */
async function failJob(c: Queryable, job: { id: string; task: string }, error: string): Promise<void> {
  await c.query("UPDATE start_jobs SET state = 'failed', error = $2 WHERE id = $1", [job.id, error]);
  const card = (await c.query('SELECT col, done_target FROM cards WHERE task = $1', [job.task])).rows[0];
  if (!card) return;
  await c.query('UPDATE cards SET warning = $2, updated_at = now() WHERE task = $1', [job.task, error]);
  if (card.col === 'running') {
    await setColumn(c, job.task, 'needs_you', card.done_target);
    await enqueueLabel(c, job.task, LABEL, true);
  }
}

// a job is stale when it waited (pending) or ran (taken) longer than the timeout, e.g. its machine stopped polling
const STALE_JOB = `((state = 'pending' AND created_at < now() - make_interval(mins => $1))
                 OR (state = 'taken' AND taken_at < now() - make_interval(mins => $1)))`;

/** Fails every stale start job (all machines), moving its card to needs_you. Run by the sweep and before handing out jobs. */
export async function expireJobs(db: Db): Promise<number> {
  const stale = (await db.query(`SELECT id, task FROM start_jobs WHERE ${STALE_JOB} ORDER BY id`, [JOB_TIMEOUT_MINUTES])).rows;
  let n = 0;
  for (const j of stale) {
    await db.tx(async (c) => {
      await c.query('SELECT 1 FROM cards WHERE task = $1 FOR UPDATE', [j.task]);
      const still = await c.query(`SELECT 1 FROM start_jobs WHERE id = $2 AND ${STALE_JOB} FOR UPDATE`, [JOB_TIMEOUT_MINUTES, j.id]);
      if (still.rowCount) { await failJob(c, j, 'start timed out'); n++; }
    });
  }
  return n;
}

export async function machineJobs(db: Db, machineId: string): Promise<JobInfo[]> {
  await expireJobs(db);
  // read before the jobs are claimed: a failure here leaves them pending, not taken without their prompt
  const templates = await startTemplates(db);
  const r = await db.query(
    `UPDATE start_jobs j SET state = 'taken', taken_at = now()
     FROM cards c, tasks t
     WHERE j.id IN (SELECT id FROM start_jobs WHERE machine_id = $1 AND state = 'pending' ORDER BY created_at, id FOR UPDATE SKIP LOCKED)
       AND c.task = j.task AND t.id = j.task
     RETURNING j.id, j.created_at, j.task, j.requested_by, t.repo, t.issue_number, t.title, t.body, c.done_target, c.harness, c.model, c.effort`,
    [machineId],
  );
  const jobs: JobInfo[] = [];
  for (const x of r.rows.sort((a, b) => a.created_at - b.created_at)) {
    const job: JobInfo = {
      id: x.id, task: x.task, repo: x.repo, number: x.issue_number, title: x.title, body: x.body,
      doneTarget: x.done_target, harness: x.harness, model: x.model, effort: x.effort, owner: x.requested_by,
    };
    const key = startPromptKey(job.harness);
    if (key) job.prompt = renderStartPrompt(templates.get(key)!, job);
    jobs.push(job);
  }
  return jobs;
}

/**
 * The card was archived while a machine was starting its agent, and the machine's ack says it did start. The agent is
 * looked up in the agents table (never taken from the ack) and its terminal queued for cleanup, joining the task's
 * pending cleanup if there is one. Cleanup never kills a running harness: the orphan agent is not stopped, only
 * surfaced (the archived card shows a "cleanup: left: ... still runs ..." warning).
 */
async function queueOrphanCleanup(c: Queryable, task: string, machineId: string, agentId: unknown): Promise<void> {
  if (typeof agentId !== 'string' || !UUID.test(agentId)) return;
  const agent = (await c.query('SELECT terminal FROM agents WHERE id = $1 AND machine_id = $2 AND task = $3', [agentId, machineId, task])).rows[0];
  if (!agent) return;
  const card = (await c.query('SELECT col, branch FROM cards WHERE task = $1', [task])).rows[0];
  if (!card || card.col !== 'archived' || !card.branch) return; // restarted since: the new run owns the worktree
  if ((await c.query('SELECT 1 FROM cleanup_jobs WHERE task = $1 AND agent_id = $2', [task, agentId])).rowCount) return; // a retried ack
  const upd = await c.query(
    "UPDATE cleanup_jobs SET terminal = $3, agent_id = $4 WHERE task = $1 AND machine_id = $2 AND state = 'pending'", [task, machineId, agent.terminal, agentId],
  );
  if (upd.rowCount) return;
  await c.query(
    'INSERT INTO cleanup_jobs(id, task, machine_id, terminal, agent_id, branch) VALUES ($1, $2, $3, $4, $5, $6)',
    [randomUUID(), task, machineId, agent.terminal, agentId, card.branch],
  );
}

export async function ackJob(db: Db, machineId: string, jobId: string, result: { ok?: unknown; terminal?: unknown; agentId?: unknown; error?: unknown }): Promise<void> {
  if (!UUID.test(jobId)) throw new HttpError(404, 'not_found', 'no such job');
  const ok = result.ok === true;
  if (!ok && result.ok !== false) throw new HttpError(400, 'bad_request', 'ok must be true or false');
  const badOk = ok && (typeof result.terminal !== 'string' || !result.terminal || typeof result.agentId !== 'string' || !UUID.test(result.agentId));
  const error = typeof result.error === 'string' && result.error ? result.error : 'start failed';
  const job = (await db.query('SELECT id, task FROM start_jobs WHERE id = $1 AND machine_id = $2', [jobId, machineId])).rows[0];
  if (!job) throw new HttpError(404, 'not_found', 'no such job');
  await db.tx(async (c) => {
    await c.query('SELECT 1 FROM cards WHERE task = $1 FOR UPDATE', [job.task]);
    const cur = (await c.query('SELECT state, error FROM start_jobs WHERE id = $1 FOR UPDATE', [jobId])).rows[0];
    if (cur.state === 'done') return; // a retried ack
    if (cur.state === 'failed') {
      // archived while the machine was starting it: the agent it started has no card to belong to, so have it cleaned up
      // (not for 'card archived (keep)': the person asked to leave the terminal and worktree alone)
      if (ok && cur.error === 'card archived') await queueOrphanCleanup(c, job.task, machineId, result.agentId);
      return;
    }
    if (badOk) throw new HttpError(400, 'bad_request', 'terminal and agentId are required');
    // Should be unreachable: a job is only handed out (pending to taken) to the machine that then acks it, and nothing
    // moves a job back to pending. Refused rather than trusted, since this ack would start a card nobody handed out.
    if (ok && cur.state === 'pending') throw new HttpError(409, 'conflict', 'job was not handed out to this machine yet');
    if (ok) {
      const agent = (await c.query('SELECT 1 FROM agents WHERE id = $1 AND machine_id = $2 AND task = $3', [result.agentId, machineId, job.task])).rowCount;
      if (!agent) throw new HttpError(400, 'bad_request', 'agentId is not registered on this machine');
      await c.query("UPDATE start_jobs SET state = 'done', terminal = $2 WHERE id = $1", [jobId, result.terminal]);
      await c.query('UPDATE cards SET terminal = $2, agent_id = $3, updated_at = now() WHERE task = $1', [job.task, result.terminal, result.agentId]);
    } else {
      await failJob(c, job, error);
    }
  });
}

// ---- cleanup jobs ----

export type CleanupInfo = { id: string; task: string; repo: string; number: number; terminal: string | null; agentId: string | null; branch: string };

export async function machineCleanups(db: Db, machineId: string): Promise<CleanupInfo[]> {
  await db.query("UPDATE cleanup_jobs SET state = 'pending', taken_at = NULL WHERE state = 'taken' AND taken_at < now() - make_interval(mins => $1)", [JOB_TIMEOUT_MINUTES]);
  // a start job created after the cleanup job is a restart: the old worktree and terminal belong to the new run.
  // Another active agent on the task (the card was restored and used) also cancels it; the orphan job's own agent does not.
  // (A card that is merely not archived any more, e.g. restored by a reassignment, keeps its cleanup.)
  await db.query(
    `UPDATE cleanup_jobs cj SET state = 'failed',
       error = CASE WHEN EXISTS (SELECT 1 FROM start_jobs sj WHERE sj.task = cj.task AND sj.created_at > cj.created_at) THEN 'card restarted' ELSE 'card in use' END
     WHERE cj.machine_id = $1 AND cj.state = 'pending'
       AND (EXISTS (SELECT 1 FROM start_jobs sj WHERE sj.task = cj.task AND sj.created_at > cj.created_at)
            OR EXISTS (SELECT 1 FROM agents a WHERE a.task = cj.task AND a.state = 'active' AND a.id IS DISTINCT FROM cj.agent_id))`,
    [machineId],
  );
  const r = await db.query(
    `UPDATE cleanup_jobs j SET state = 'taken', taken_at = now()
     FROM tasks t
     WHERE j.id IN (SELECT id FROM cleanup_jobs WHERE machine_id = $1 AND state = 'pending' ORDER BY created_at, id FOR UPDATE SKIP LOCKED)
       AND t.id = j.task
     RETURNING j.id, j.created_at, j.task, j.terminal, j.agent_id, j.branch, t.repo, t.issue_number`,
    [machineId],
  );
  return r.rows
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))
    .map((x) => ({ id: x.id, task: x.task, repo: x.repo, number: x.issue_number, terminal: x.terminal, agentId: x.agent_id, branch: x.branch }));
}

export async function ackCleanup(db: Db, machineId: string, id: string, result: { ok?: unknown; terminal?: unknown; worktree?: unknown; error?: unknown }): Promise<void> {
  if (!UUID.test(id)) throw new HttpError(404, 'not_found', 'no such job');
  const job = (await db.query('SELECT id, task FROM cleanup_jobs WHERE id = $1 AND machine_id = $2', [id, machineId])).rows[0];
  if (!job) throw new HttpError(404, 'not_found', 'no such job');
  if (typeof result.ok !== 'boolean') throw new HttpError(400, 'bad_request', 'ok must be true or false');
  await db.tx(async (c) => {
    await c.query('SELECT 1 FROM cards WHERE task = $1 FOR UPDATE', [job.task]);
    const cur = (await c.query('SELECT state FROM cleanup_jobs WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (cur.state === 'done' || cur.state === 'failed') return; // a retried ack
    let warning: string | null = null;
    if (result.ok) {
      await c.query("UPDATE cleanup_jobs SET state = 'done' WHERE id = $1", [id]);
      const left = [result.terminal, result.worktree].filter((p): p is string => typeof p === 'string' && p.startsWith('left: '));
      if (left.length) warning = `cleanup: ${left.join('; ')}`;
    } else {
      const error = typeof result.error === 'string' && result.error ? result.error : 'cleanup failed';
      await c.query("UPDATE cleanup_jobs SET state = 'failed', error = $2 WHERE id = $1", [id, error]);
      warning = `cleanup: ${error}`;
    }
    if (warning) await c.query("UPDATE cards SET warning = $2, updated_at = now() WHERE task = $1 AND col = 'archived'", [job.task, warning]);
  });
}

// ---- hooks: called inside the message and agent transactions; no-ops for tasks without a card ----

const STOPPED = 'agent stopped before done';

/** Locks the task's card row; null when there is none or it is archived (hooks leave archived cards alone). */
async function lockForHook(c: Queryable, task: string | null): Promise<any | null> {
  if (!task) return null;
  const card = (await c.query(
    'SELECT c.task, c.col, c.done_target, c.warning, t.issue_state FROM cards c JOIN tasks t ON t.id = c.task WHERE c.task = $1 FOR UPDATE OF c',
    [task],
  )).rows[0];
  return card && card.col !== 'archived' ? card : null;
}

/**
 * An agent's question or request on this card was closed (answered, or marked answered outside intercom): `text` is
 * appended to its GitHub q: comment, and once the card has no open agent question left and an agent still works on
 * it, the card goes back to running and loses the needs-you label.
 */
async function questionClosed(c: Queryable, card: any, questionId: string, text: string): Promise<void> {
  const task = card.task as string;
  const has = await c.query('SELECT 1 FROM gh_comments WHERE key = $1', [`q:${questionId}`]);
  if (!has.rowCount) return;
  await appendComment(c, task, `q:${questionId}`, text);
  if (card.col !== 'needs_you') return;
  // an answer for an agent that stopped leaves the card for the person (no agent to resume the work)
  const live = await c.query("SELECT 1 FROM agents WHERE task = $1 AND state = 'active' LIMIT 1", [task]);
  if (!live.rowCount) return;
  const open = await c.query(
    // a question one agent asked another does not keep the card waiting for a person
    `SELECT 1 FROM messages WHERE task = $1 AND kind IN ('question','request') AND sender_agent_id IS NOT NULL AND to_agent_id IS NULL AND closed_at IS NULL LIMIT 1`,
    [task],
  );
  if (open.rowCount) return;
  await setColumn(c, task, 'running', card.done_target);
  await enqueueLabel(c, task, LABEL, false);
}

/** A question closed without a reply message (dismissed): the card follows as it does for an answer. */
export async function onQuestionClosed(c: Queryable, q: { task: string | null; questionId: string; text: string }): Promise<void> {
  const card = await lockForHook(c, q.task);
  if (!card) return;
  await questionClosed(c, card, q.questionId, q.text);
}

export type HookMsg = {
  id: string; kind: string; subkind: string | null; task: string | null; senderLabel: string; body: string;
  replyTo: string | null; closedQuestionId: string | null; fromAgent: boolean;
};

export async function onMessage(c: Queryable, msg: HookMsg): Promise<void> {
  const card = await lockForHook(c, msg.task);
  if (!card) return;
  const task = card.task as string;
  if (msg.kind === 'reply') {
    if (!msg.closedQuestionId) return;
    await questionClosed(c, card, msg.closedQuestionId, `\n\n**${msg.senderLabel} answered:**\n\n${msg.body}`);
    return;
  }
  if (!msg.fromAgent) return;
  // GitHub finished it (issue closed, or the card is done): the agent's word becomes a comment, nothing more
  const finished = card.col === 'done' || card.issue_state === 'closed';
  if (msg.kind === 'question' || msg.kind === 'request') {
    if (!finished && card.col !== 'needs_you') {
      await setColumn(c, task, 'needs_you', card.done_target);
      await enqueueLabel(c, task, LABEL, true);
    }
    await setComment(c, task, `q:${msg.id}`, `**${msg.senderLabel}** asks:\n\n${msg.body}`);
  } else if (msg.kind === 'status' && msg.subkind === null) {
    await setComment(c, task, `where:${task}`, `**${msg.senderLabel}**\nWhere we are:\n\n${msg.body}`);
  } else if (msg.kind === 'status' && msg.subkind === 'done') {
    if (!finished) {
      if (card.warning === STOPPED) await c.query('UPDATE cards SET warning = NULL WHERE task = $1', [task]); // a stale "agent stopped" no longer applies
      await setColumn(c, task, 'done', card.done_target);
      if (card.col === 'needs_you') await enqueueLabel(c, task, LABEL, false);
    }
    await setComment(c, task, `done:${msg.id}`, `**${msg.senderLabel}** finished:\n\n${msg.body}`);
  }
}

export async function onAgentRegistered(c: Queryable, agentId: string, task: string): Promise<void> {
  const card = await lockForHook(c, task);
  if (!card) return;
  const a = (await c.query('SELECT machine_id, terminal FROM agents WHERE id = $1', [agentId])).rows[0];
  if (!a) return;
  await c.query(
    'UPDATE cards SET agent_id = $2, machine_id = $3, terminal = $4, updated_at = now() WHERE task = $1',
    [task, agentId, a.machine_id, a.terminal],
  );
  // a done card stays done: the waker re-registers its agent after sleep, and that is no new work
  if (card.col === 'todo' || card.col === 'ready') {
    await setColumn(c, task, 'running', card.done_target);
  } else if (card.col === 'needs_you' && card.warning === STOPPED) {
    // a replacement agent registered (e.g. terminal reuse marked the old one gone first)
    await c.query('UPDATE cards SET warning = NULL WHERE task = $1', [task]);
    await setColumn(c, task, 'running', card.done_target);
    await enqueueLabel(c, task, LABEL, false);
  }
}

export async function onAgentsGone(c: Queryable, agentIds: string[]): Promise<void> {
  if (agentIds.length === 0) return;
  const tasks = (await c.query(
    "SELECT task FROM cards WHERE agent_id = ANY($1::uuid[]) AND col = 'running' ORDER BY task",
    [agentIds],
  )).rows;
  for (const { task } of tasks) {
    const card = (await c.query(
      "SELECT done_target FROM cards WHERE task = $1 AND col = 'running' AND agent_id = ANY($2::uuid[]) FOR UPDATE",
      [task, agentIds],
    )).rows[0];
    if (!card) continue;
    await c.query('UPDATE cards SET warning = $2 WHERE task = $1', [task, STOPPED]);
    await setColumn(c, task, 'needs_you', card.done_target);
    await enqueueLabel(c, task, LABEL, true);
  }
}
