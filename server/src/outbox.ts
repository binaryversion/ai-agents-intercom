import type { Db } from './db.ts';
import type { Github, GhError } from './github.ts';
import type { Queryable } from './tasks.ts';
import { backoffMs } from './sync.ts';

const LOCK_KEY = 727276;
const LABEL_COLOR = 'f97316';
const PER_PAGE = 100;
/** Attempts (counted apart from `attempts`, which GitHub retries also use) after which a failure that is not a GitHub error (a bug, a bad row) is given up on and shown on the card. */
export const UNEXPECTED_MAX_ATTEMPTS = 10;
// repos whose needs-you label is known to exist, per client: the label is created once, not on every add_label
const labelsKnown = new WeakMap<Github, Set<string>>();

// ---- enqueue helpers: call them with the transaction client so they commit with the card change ----

async function enqueue(c: Queryable, task: string, op: string, args: object): Promise<void> {
  await c.query('INSERT INTO outbox(task, op, args) VALUES ($1, $2, $3::jsonb)', [task, op, JSON.stringify(args)]);
}

/** Skipped when the Status GitHub will end up with already is this one: the newest pending set_status, else tasks.status. */
export async function enqueueStatus(c: Queryable, task: string, status: string): Promise<void> {
  const pending = (await c.query(
    "SELECT args->>'status' AS status FROM outbox WHERE task = $1 AND op = 'set_status' AND state = 'pending' ORDER BY id DESC LIMIT 1",
    [task],
  )).rows[0];
  const cur = pending ? pending.status : ((await c.query('SELECT status FROM tasks WHERE id = $1', [task])).rows[0]?.status ?? null);
  if (cur === status) return;
  await enqueue(c, task, 'set_status', { status });
}

export async function enqueueLabel(c: Queryable, task: string, name: string, on: boolean): Promise<void> {
  await enqueue(c, task, on ? 'add_label' : 'remove_label', { name });
}

/** `body` is the full comment text, first line `**who**`; the worker adds the hidden marker. */
export async function setComment(c: Queryable, task: string, key: string, body: string): Promise<void> {
  await c.query(
    'INSERT INTO gh_comments(key, task, body) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET body = EXCLUDED.body',
    [key, task, body],
  );
  await enqueue(c, task, 'comment_upsert', { key });
}

/** Appends `text` verbatim to the stored body (include your own newline), then as setComment. */
export async function appendComment(c: Queryable, task: string, key: string, text: string): Promise<void> {
  await c.query(
    'INSERT INTO gh_comments(key, task, body) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET body = gh_comments.body || EXCLUDED.body',
    [key, task, text],
  );
  await enqueue(c, task, 'comment_upsert', { key });
}

export async function enqueueBody(c: Queryable, task: string, body: string): Promise<void> {
  await enqueue(c, task, 'set_body', { body });
}

// ---- worker ----

/** Called after the outbox finished a row (task and op), e.g. so a cache of GitHub reads can drop what the row changed. */
export const outboxDoneListeners = new Set<(task: string, op: string) => void>();


type Row = { id: string; task: string; op: string; args: any; attempts: number; unexpected_attempts: number };
type TaskRow = { repo: string | null; issue_number: number | null; item_id: string | null };

function fatal(message: string): GhError {
  return Object.assign(new Error(message), { kind: 'fatal' as const, status: 0, retryAfterMs: null });
}

const isStatus = (e: unknown, ...codes: number[]) => codes.includes((e as Partial<GhError>)?.status as number);

async function send(db: Db, gh: Github, row: Row, task: TaskRow): Promise<{ alsoDone?: string[] }> {
  const issuePath = () => {
    if (!task.repo || !task.issue_number) throw fatal(`task ${row.task} has no GitHub issue`);
    return `/repos/${task.repo}/issues/${task.issue_number}`;
  };
  switch (row.op) {
    case 'set_status': {
      if (!task.item_id) throw fatal(`task ${row.task} is not a project item`);
      const f = await gh.statusField();
      const option = f.options[row.args.status];
      if (!option) throw fatal(`unknown Status "${row.args.status}"`);
      await gh.graphql('SetStatus',
        `mutation SetStatus($project: ID!, $item: ID!, $field: ID!, $option: String!) {
          updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } }
        }`,
        { project: f.projectId, item: task.item_id, field: f.fieldId, option });
      await db.query('UPDATE tasks SET status = $2 WHERE id = $1', [row.task, row.args.status]);
      return {};
    }
    case 'add_label': {
      const path = issuePath();
      const known = labelsKnown.get(gh) ?? new Set<string>();
      const labelKey = `${task.repo}\n${row.args.name}`;
      if (!known.has(labelKey)) {
        try {
          await gh.rest('POST', `/repos/${task.repo}/labels`, { name: row.args.name, color: LABEL_COLOR });
        } catch (e) {
          if (!isStatus(e, 422)) throw e; // already exists
        }
        labelsKnown.set(gh, known.add(labelKey));
      }
      await gh.rest('POST', `${path}/labels`, { labels: [row.args.name] });
      return {};
    }
    case 'remove_label': {
      try {
        await gh.rest('DELETE', `${issuePath()}/labels/${encodeURIComponent(row.args.name)}`);
      } catch (e) {
        if (!isStatus(e, 404)) throw e; // 404: the label (or the issue) is already gone, so there is nothing left to remove
      }
      return {};
    }
    case 'comment_upsert': {
      const path = issuePath();
      const key: string = row.args.key;
      // one statement, so the body and the newest row it covers are a consistent snapshot
      const r = (await db.query(
        `SELECT g.body, g.comment_id,
           (SELECT coalesce(array_agg(o.id), '{}') FROM outbox o
              WHERE o.task = $2 AND o.op = 'comment_upsert' AND o.state = 'pending' AND o.args->>'key' = $1 AND o.id <> $3) AS covered
         FROM gh_comments g WHERE g.key = $1`,
        [key, row.task, row.id],
      )).rows[0];
      if (!r) throw fatal(`no stored comment for ${key}`);
      const marker = `<!-- intercom:${key} -->`;
      const body = `${r.body}\n\n${marker}`;
      let id: string | null = r.comment_id;
      let done = false;
      if (id) {
        try { await gh.rest('PATCH', `/repos/${task.repo}/issues/comments/${id}`, { body }); done = true; } catch (e) {
          if (!isStatus(e, 404)) throw e;
          id = null; // deleted on GitHub: post it again
        }
      }
      if (!done) {
        for (let page = 1; !id; page++) {
          const list = await gh.rest<{ id: number; body: string }[]>('GET', `${path}/comments?per_page=${PER_PAGE}&page=${page}`);
          const hit = list.find((c) => typeof c.body === 'string' && c.body.includes(marker));
          if (hit) id = String(hit.id);
          if (list.length < PER_PAGE) break;
        }
        if (id) {
          await gh.rest('PATCH', `/repos/${task.repo}/issues/comments/${id}`, { body });
        } else {
          id = String((await gh.rest<{ id: number }>('POST', `${path}/comments`, { body })).id);
        }
      }
      await db.query('UPDATE gh_comments SET comment_id = $2 WHERE key = $1', [key, id]);
      return { alsoDone: r.covered };
    }
    case 'set_body': {
      const res = await gh.rest<{ updated_at?: string }>('PATCH', issuePath(), { body: row.args.body });
      // the body goes with its updatedAt: a poll that applied the pre-save body would otherwise skip this item for good
      // a newer save still queued already is in tasks.body: writing this older text would show the panel the old body until that one is sent
      if (res?.updated_at) {
        await db.query(
          `UPDATE tasks SET gh_updated_at = $2,
             body = CASE WHEN EXISTS (SELECT 1 FROM outbox WHERE task = $1 AND op = 'set_body' AND state = 'pending' AND id > $4) THEN body ELSE $3 END
           WHERE id = $1`,
          [row.task, res.updated_at, row.args.body, row.id],
        );
      }
      return {};
    }
    default:
      throw fatal(`unknown outbox op ${row.op}`);
  }
}

/** Sends the oldest pending row of every task whose head row is due. Returns how many rows it finished or failed or delayed. */
export async function outboxOnce(db: Db, gh: Github): Promise<number> {
  // the head (oldest pending) row of each task; a head that is not yet due holds back its task's later rows
  const heads: (Row & { due: boolean })[] = (await db.query(
    `SELECT id, task, op, args, attempts, unexpected_attempts, next_at <= now() AS due FROM (
       SELECT DISTINCT ON (task) * FROM outbox WHERE state = 'pending' ORDER BY task, id
     ) h ORDER BY id`,
  )).rows;
  let n = 0;
  for (const row of heads) {
    if (!row.due) continue;
    n++;
    try {
      const task: TaskRow = (await db.query('SELECT repo, issue_number, item_id FROM tasks WHERE id = $1', [row.task])).rows[0] ?? { repo: null, issue_number: null, item_id: null };
      const { alsoDone = [] } = await send(db, gh, row, task);
      await db.query("UPDATE outbox SET state = 'done', last_error = NULL WHERE id = ANY($1::bigint[])", [[row.id, ...alsoDone]]);
      n += alsoDone.length;
      for (const l of outboxDoneListeners) { try { l(row.task, row.op); } catch { /* a listener never fails the outbox */ } }
    } catch (e) {
      const err = e as Partial<GhError> & Error;
      // not a GhError at all (no kind): retried, but not for ever
      const unexpected = err.kind === undefined && row.unexpected_attempts + 1 >= UNEXPECTED_MAX_ATTEMPTS;
      if ((err.kind === 'fatal' && !err.credential) || unexpected) {
        await db.tx(async (c) => {
          await c.query("UPDATE outbox SET state = 'failed', last_error = $2 WHERE id = $1", [row.id, err.message]);
          await c.query('UPDATE cards SET warning = $2, updated_at = now() WHERE task = $1', [row.task, `${unexpected ? 'GitHub update failed' : 'GitHub refused'}: ${err.message}`]);
        });
      } else {
        // retry-kind errors, GitHub App credential errors (not this write's fault: the admin may fix the installation) and anything unexpected are retried with backoff
        if (err.credential) console.error(`outbox: GitHub App credential problem; ${row.op} for ${row.task} (row ${row.id}) stays pending and is retried: ${err.message}`);
        const delay = backoffMs(err.kind === 'retry' ? err : { kind: 'retry', retryAfterMs: null }, row.attempts, 30);
        await db.query(
          "UPDATE outbox SET attempts = attempts + 1, unexpected_attempts = unexpected_attempts + $4, last_error = $2, next_at = now() + ($3 || ' milliseconds')::interval WHERE id = $1",
          [row.id, err.message, String(delay), err.kind === undefined ? 1 : 0],
        );
      }
    }
  }
  return n;
}

export function startOutbox(db: Db, gh: Github, everyMs = 2000): { stop(): void } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  // The advisory lock is held by a transaction for the whole run, so it goes away with the process.
  const run = () => db.tx(async (c) => {
    if (!(await c.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [LOCK_KEY])).rows[0].ok) return;
    while (!stopped && (await outboxOnce(db, gh)) > 0);
  });

  const tick = async () => {
    try { await run(); } catch (e) { console.error('outbox failed', (e as Error).message); }
    if (!stopped) { timer = setTimeout(tick, everyMs); timer.unref(); }
  };
  timer = setTimeout(tick, 0);
  return { stop() { stopped = true; clearTimeout(timer); } };
}
