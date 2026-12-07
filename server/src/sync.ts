import pg from 'pg';
import type { Db } from './db.ts';
import type { Config } from './config.ts';
import type { Github, GhError, ProjectItem } from './github.ts';
import { columnFromGithub, type Column } from './mapping.ts';
import { HttpError, type Auth } from './http.ts';
import { sendMessage } from './messages.ts';
import { enqueueLabel } from './outbox.ts';
import { normalizeTask, type Queryable } from './tasks.ts';

const SYSTEM: Auth = { kind: 'person', login: 'intercom' };
const LOCK_KEY = 727275;
const LIVE: Column[] = ['running', 'needs_you'];

/** A repo's label colours are read when first seen, then at most this often (also the wait after a failed read). */
export const LABELS_REFRESH_MS = 10 * 60_000;

/** What was last done for a repo: when (ms), whether the read failed, and the item labels the repo did not have after a good read. */
export type LabelsTried = { at: number; failed?: true; unknown?: string[] };

/**
 * Repos whose label colours to read now. `tried` is what was last done per repo; `known` the label names stored per repo.
 * Due: never tried, or tried 10 minutes ago (a failed read too), or, after a good read, an item carries a label that
 * neither the repo has nor an earlier read already found missing.
 */
export function reposDue(items: { repo: string; labels: string[] }[], tried: Record<string, LabelsTried>, known: Map<string, Set<string>>, now: number): string[] {
  const due = new Set<string>();
  for (const it of items) {
    const t = tried[it.repo];
    if (t === undefined || now - t.at >= LABELS_REFRESH_MS) due.add(it.repo);
    else if (!t.failed && it.labels.some((l) => !known.get(it.repo)?.has(l) && !t.unknown?.includes(l))) due.add(it.repo);
  }
  return [...due].sort();
}

type Notice = { to: string; task: string; key: string; body: string; tries?: number };

/** A notice whose delivery fails this many times (a poll tries twice) (not a 404) is dropped, so one bad notice cannot be retried for ever. */
export const NOTICE_MAX_TRIES = 10;

// Server-originated notices go through sendMessage as sender `intercom`; the clientId is derived from the
// change that caused the notice, so a repeated poll cannot send it twice.
// Notices are queued in sync_state in the same transaction as the change that causes them, then delivered;
// one that fails stays queued and is retried on the next poll.
async function queue(c: Queryable, notices: Notice[]): Promise<void> {
  if (notices.length === 0) return;
  await c.query(
    `INSERT INTO sync_state(key, value) VALUES ('notices', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = sync_state.value || EXCLUDED.value`,
    [JSON.stringify(notices)],
  );
}

async function drain(db: Db): Promise<void> {
  const r = await db.query("SELECT value FROM sync_state WHERE key = 'notices'");
  const pending: Notice[] = r.rows[0]?.value ?? [];
  const sent = new Set<string>();
  const failed = new Set<string>();
  for (const n of pending) {
    try {
      await sendMessage(db, SYSTEM, { clientId: `sync:${n.key}`, to: n.to, kind: 'status', body: n.body, task: n.task });
      sent.add(n.key);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) sent.add(n.key); // the person is not registered here
      else {
        failed.add(n.key);
        console.error('sync notice failed, will retry', (e as Error).message);
      }
    }
  }
  if (sent.size === 0 && failed.size === 0) return;
  await db.tx(async (c) => {
    const cur = (await c.query("SELECT value FROM sync_state WHERE key = 'notices' FOR UPDATE")).rows[0]?.value ?? [];
    const next = (cur as Notice[])
      .filter((n) => !sent.has(n.key))
      .map((n) => (failed.has(n.key) ? { ...n, tries: (n.tries ?? 0) + 1 } : n))
      .filter((n) => {
        if ((n.tries ?? 0) < NOTICE_MAX_TRIES) return true;
        console.error(`sync notice to ${n.to} dropped after ${NOTICE_MAX_TRIES} failed tries`);
        return false;
      });
    await c.query("UPDATE sync_state SET value = $1::jsonb WHERE key = 'notices'", [JSON.stringify(next)]);
  });
}

function lostAssignee(task: string, login: string, display: string, key: string): Notice[] {
  return [
    { to: `person:${login}`, task, key: `${key}:p:${login}`, body: `You were unassigned from ${display} on GitHub. Its agent keeps running; the card stays as it is.` },
    { to: `task:${task}`, task, key: `${key}:t:${login}`, body: `${login} was unassigned from ${display} on GitHub. You were not stopped.` },
  ];
}

async function applyItem(db: Db, item: ProjectItem): Promise<boolean> {
  const task = normalizeTask(`${item.repo}#${item.number}`, null);
  const display = `${item.repo}#${item.number}`;
  const at = new Date(item.updatedAt);
  return db.tx(async (c) => {
    await c.query('INSERT INTO tasks(id) VALUES ($1) ON CONFLICT DO NOTHING', [task]);
    const t = (await c.query('SELECT gh_updated_at, gh_created_at, issue_state, status, assignees, in_project, labels, sub_total, sub_done FROM tasks WHERE id = $1 FOR UPDATE', [task])).rows[0];
    const card = (await c.query(
      'SELECT c.col, c.agent_id, (a.state = \'active\') AS agent_active FROM cards c LEFT JOIN agents a ON a.id = c.agent_id WHERE c.task = $1 FOR UPDATE OF c',
      [task],
    )).rows[0];
    const unchanged = t.gh_updated_at && new Date(t.gh_updated_at).getTime() === at.getTime() && t.in_project
      && (item.createdAt === null || t.gh_created_at !== null) // rows from before the column are filled once
      && (t.labels as string[]).join('\n') === item.labels.join('\n')
      && t.sub_total === item.subTotal && t.sub_done === item.subDone;
    if (unchanged && (card || item.state === 'closed' || item.assignees.length === 0)) {
      await c.query('UPDATE tasks SET in_project = true WHERE id = $1', [task]);
      return false;
    }
    // a renamed repo or transferred issue keeps its project item under a new task id: the old row lets go of it
    const moved = (await c.query(
      'UPDATE tasks SET item_id = NULL WHERE item_id = $1 AND id <> $2 RETURNING id', [item.itemId, task],
    )).rows;
    // lock the old cards in SQL order (task), the order onAgentsGone locks in
    const movedOrder: string[] = (await c.query('SELECT task FROM cards WHERE task = ANY($1::text[]) ORDER BY task FOR UPDATE', [moved.map((m) => m.id)])).rows.map((r) => r.task);
    moved.sort((a, b) => movedOrder.indexOf(a.id) - movedOrder.indexOf(b.id));
    const movedNotices: Notice[] = [];
    for (const m of moved) {
      const old = (await c.query(
        "SELECT c.col, (a.state = 'active') AS agent_active FROM cards c LEFT JOIN agents a ON a.id = c.agent_id WHERE c.task = $1 FOR UPDATE OF c", [m.id],
      )).rows[0];
      await c.query("UPDATE cards SET col = 'archived', col_since = now(), updated_at = now() WHERE task = $1 AND col <> 'archived'", [m.id]);
      if (old && old.col !== 'archived' && LIVE.includes(old.col)) {
        // its agent keeps running under the old id: say so, and take the needs-you label off the old card
        if (old.col === 'needs_you') await enqueueLabel(c, m.id, 'needs-you', false);
        if (old.agent_active) {
          movedNotices.push({ to: `task:${m.id}`, task: m.id, key: `${m.id}:moved:${item.itemId}:${at.toISOString()}`,
            body: `${m.id} moved to ${display} on GitHub; its card here is archived. You were not stopped.` });
        }
      }
    }
    await queue(c, movedNotices);
    await c.query(
      `UPDATE tasks SET repo=$2, issue_number=$3, issue_node_id=$4, item_id=$5, title=$6, body=$7, assignees=$8, status=$9,
         priority=$10, size=$11, issue_state=$12, gh_updated_at=$13, in_project=true, labels=$14, sub_total=$15, sub_done=$16, gh_created_at=COALESCE($17, gh_created_at) WHERE id=$1`,
      [task, item.repo, item.number, item.issueNodeId, item.itemId, item.title, item.body, item.assignees, item.status, item.priority, item.size, item.state, at.toISOString(), item.labels, item.subTotal, item.subDone, item.createdAt],
    );
    const notices: Notice[] = [];
    const key = `${task}@${at.toISOString()}`;
    if (!card) {
      if (item.state === 'open' && item.assignees.length > 0) {
        const { col } = columnFromGithub(null, { status: item.status, state: item.state }, (t.issue_state as 'open' | 'closed' | null) ?? null);
        await c.query('INSERT INTO cards(task, col) VALUES ($1, $2) ON CONFLICT DO NOTHING', [task, col]);
      }
      return true;
    }
    const cur = card.col as Column;
    const prevState = (t.issue_state as 'open' | 'closed' | null) ?? null;
    // an archived card comes back when its issue is (again) assigned, assigned to someone else entirely, or (again) in the project
    const wasAssigned = t.assignees as string[];
    const restored = cur === 'archived' && item.state === 'open' && item.assignees.length > 0
      && (!t.in_project || !wasAssigned.some((l) => item.assignees.includes(l)));
    let next = columnFromGithub(restored ? null : cur, { status: item.status, state: item.state }, prevState);
    // a board change not yet written to GitHub wins over the stale Status; closing and reopening still apply
    // Done (and closing) are exempt on purpose: finished on GitHub wins over a board change still waiting to be written
    const finished = item.state === 'closed' || item.status === 'Done';
    const reopened = prevState === 'closed' && item.state === 'open';
    if (!finished && !reopened && !restored && (await c.query("SELECT 1 FROM outbox WHERE task = $1 AND op = 'set_status' AND state = 'pending' LIMIT 1", [task])).rowCount) {
      next = { col: cur, tellAgent: null };
    }
    let col = next.col;
    if (item.assignees.length === 0 && !LIVE.includes(cur) && !restored) col = 'archived';
    const statusMoved = t.status !== item.status || t.issue_state !== item.state; // not for title/body/assignee edits
    if (next.tellAgent && statusMoved && card.agent_active) notices.push({ to: `task:${task}`, task, key: `${key}:gh`, body: next.tellAgent });
    if (LIVE.includes(cur)) {
      for (const login of (t.assignees as string[]).filter((l) => !item.assignees.includes(l))) notices.push(...lostAssignee(task, login, display, key));
    }
    if (col !== cur) await c.query('UPDATE cards SET col = $2, col_since = now(), updated_at = now() WHERE task = $1', [task, col]);
    // the label is not a Status, so leaving needs_you from GitHub still has to take it off
    if (cur === 'needs_you' && col !== 'needs_you') await enqueueLabel(c, task, 'needs-you', false);
    await queue(c, notices);
    return true;
  });
}

/** Reads the label colours of the repos that are due. A repo that cannot be read is logged and left for 10 minutes; a retryable error (rate limit, 5xx, network) stops the reads and is thrown for the back-off. */
async function refreshLabels(db: Db, gh: Github, items: ProjectItem[]): Promise<void> {
  const stored: Record<string, LabelsTried | number> = (await db.query("SELECT value FROM sync_state WHERE key = 'repo_labels_tried'")).rows[0]?.value ?? {};
  // repos no longer in the project are forgotten; an entry from before this format is just a time
  const inProject = new Set(items.map((i) => i.repo));
  const tried: Record<string, LabelsTried> = {};
  for (const [repo, v] of Object.entries(stored)) if (inProject.has(repo)) tried[repo] = typeof v === 'number' ? { at: v } : v;
  const known = new Map<string, Set<string>>();
  for (const r of (await db.query('SELECT repo, name FROM repo_labels')).rows) known.set(r.repo, (known.get(r.repo) ?? new Set()).add(r.name));
  const now = Date.now();
  const due = reposDue(items, tried, known, now);
  let retry: unknown = null;
  for (const repo of due) {
    try {
      const labels = await gh.repoLabels(repo);
      await db.tx(async (c) => {
        await c.query('DELETE FROM repo_labels WHERE repo = $1', [repo]);
        for (const l of labels) {
          await c.query('INSERT INTO repo_labels(repo, name, color, description) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [repo, l.name, l.color.toLowerCase() || 'ededed', l.description]);
        }
      });
      const have = new Set(labels.map((l) => l.name));
      // labels still missing now stay settled until the next 10-minute read (more than the read cap, or a label deleted since)
      tried[repo] = { at: now, unknown: [...new Set(items.filter((i) => i.repo === repo).flatMap((i) => i.labels))].filter((l) => !have.has(l)).sort() };
    } catch (e) {
      console.error(`sync: labels of ${repo} failed`, (e as Error).message);
      if ((e as Partial<GhError>).kind === 'retry') { retry = e; break; } // not noted as tried: it is read again after the back-off
      tried[repo] = { at: now, failed: true };
    }
  }
  if (JSON.stringify(tried) !== JSON.stringify(stored)) {
    await db.query(
      "INSERT INTO sync_state(key, value) VALUES ('repo_labels_tried', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [JSON.stringify(tried)],
    );
  }
  if (retry) throw retry;
}

export async function syncOnce(db: Db, gh: Github, _config?: Config): Promise<{ items: number; changed: number; removed: number }> {
  await drain(db); // notices left over from an earlier poll
  const items = await gh.projectItems();
  let changed = 0;
  const seen: string[] = [];
  for (const item of items) {
    const task = normalizeTask(`${item.repo}#${item.number}`, null);
    seen.push(task);
    // one item that cannot be stored must not stop the others; it is tried again on the next poll
    try {
      if (await applyItem(db, item)) changed++;
    } catch (e) {
      console.error(`sync: item ${task} failed`, (e as Error).message);
    }
  }

  const gone = await db.tx(async (c) => {
    const rows = (await c.query(
      `UPDATE tasks SET in_project = false WHERE in_project AND id <> ALL($1::text[]) RETURNING id, repo, issue_number, assignees`,
      [seen],
    )).rows;
    const notices: Notice[] = [];
    // lock the cards in SQL order (task), the order onAgentsGone locks in
    const order: string[] = (await c.query('SELECT task FROM cards WHERE task = ANY($1::text[]) ORDER BY task FOR UPDATE', [rows.map((r) => r.id)])).rows.map((r) => r.task);
    rows.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    for (const t of rows) {
      const card = (await c.query('SELECT col FROM cards WHERE task = $1 FOR UPDATE', [t.id])).rows[0];
      if (!card) continue;
      if (LIVE.includes(card.col)) {
        // Date.now() on purpose: the same task can be removed, re-added and removed again, and each removal must notify
        // (the key is computed once and queued in this transaction, so one removal can never notify twice)
        const key = `${t.id}:removed:${Date.now()}`;
        const body = `${t.repo}#${t.issue_number} was removed from the GitHub Project. Its card stays ${card.col === 'running' ? 'running' : 'needs you'}; you were not stopped.`;
        notices.push({ to: `task:${t.id}`, task: t.id, key: `${key}:t`, body });
        for (const login of t.assignees as string[]) notices.push({ to: `person:${login}`, task: t.id, key: `${key}:p:${login}`, body });
      } else if (card.col !== 'archived') {
        await c.query("UPDATE cards SET col = 'archived', col_since = CASE WHEN col <> 'archived' THEN now() ELSE col_since END, updated_at = now() WHERE task = $1", [t.id]);
      }
    }
    await queue(c, notices);
    return { removed: rows.length };
  });
  await drain(db);
  await refreshLabels(db, gh, items);
  return { items: items.length, changed, removed: gone.removed };
}

/** Delay before the next poll after a failure: GitHub's retry-after, else min(2^attempts x 5 s, 300 s); at least 1 s. */
export function backoffMs(err: unknown, attempts: number, pollSeconds: number): number {
  const e = err as Partial<GhError>;
  if (e?.kind !== 'retry') return pollSeconds * 1000;
  return Math.max(1000, e.retryAfterMs ?? Math.min(2 ** attempts * 5, 300) * 1000);
}

export type SyncStatus = { lastOkAt: string | null; lastErrorAt: string | null; lastError: string | null; nextAt: string | null };

/** What the board shows about the sync loop; all null before the first poll. */
export async function readSyncStatus(db: Queryable): Promise<SyncStatus> {
  const v = (await db.query("SELECT value FROM sync_state WHERE key = 'status'")).rows[0]?.value ?? {};
  return { lastOkAt: v.lastOkAt ?? null, lastErrorAt: v.lastErrorAt ?? null, lastError: v.lastError ?? null, nextAt: v.nextAt ?? null };
}

async function writeSyncStatus(db: Db, patch: Partial<SyncStatus>): Promise<void> {
  try {
    await db.query(
      `INSERT INTO sync_state(key, value) VALUES ('status', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = sync_state.value || EXCLUDED.value`,
      [JSON.stringify(patch)],
    );
  } catch (e) {
    console.error('sync: status not saved', (e as Error).message);
  }
}

export function startSync(db: Db, gh: Github, config: Config): { stop(): void; pollNow(): void } {
  const pollMs = (config.sync?.pollSeconds ?? 30) * 1000;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let lock: pg.Client | null = null;
  let attempts = 0;
  let running = false;
  let again = false;

  // The lock lives on its own connection, so it is released if this process dies.
  const hasLock = async (): Promise<boolean> => {
    if (lock) return true;
    if (stopped) return false;
    const cl = new pg.Client({ connectionString: config.databaseUrl });
    cl.on('error', () => { if (lock === cl) lock = null; });
    try {
      await cl.connect();
      const ok = (await cl.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY])).rows[0].ok;
      // stop() may have run while this connected: then nobody would ever release this lock
      if (!ok || stopped) { await cl.end(); return false; }
      lock = cl;
      return true;
    } catch (e) {
      await cl.end().catch(() => {});
      throw e;
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    running = true;
    again = false;
    let delay = pollMs;
    let ran = false; // this instance held the lock for this tick: only then does it write the status
    const patch: Partial<SyncStatus> = {};
    try {
      if (await hasLock()) {
        ran = true;
        const r = await syncOnce(db, gh, config);
        console.log(`sync: ${r.items} items`);
        attempts = 0;
        patch.lastOkAt = new Date().toISOString();
      }
    } catch (e) {
      attempts++;
      delay = backoffMs(e, attempts, config.sync?.pollSeconds ?? 30);
      if ((e as Partial<GhError>).credential) {
        console.error(`github sync failed: GitHub App credential problem, retrying in ${Math.round(delay / 1000)}s:`, (e as Error).message);
      } else {
        console.error('github sync failed', (e as Error).message);
      }
      // `ran` stays true when the lock connection died during the poll (lock is null then): this instance did poll
      if (ran) { patch.lastErrorAt = new Date().toISOString(); patch.lastError = String((e as Error).message).slice(0, 300); }
    }
    if (ran) {
      patch.nextAt = new Date(Date.now() + delay).toISOString();
      // `running` stays true over this write, so a pollNow() meanwhile only sets `again`
      await writeSyncStatus(db, patch);
    }
    // no await below: nothing can interleave between clearing `running` and arming the timer
    running = false;
    if (stopped) return;
    if (again) { void tick(); return; } // a poll was asked for while this one ran
    timer = setTimeout(tick, delay); timer.unref();
  };
  timer = setTimeout(tick, 0);
  return {
    /** Polls now: the timer is cleared and a tick runs at once; during a tick, one more runs right after it. Never two at once. */
    pollNow() {
      if (stopped) return;
      if (running) { again = true; return; }
      clearTimeout(timer);
      void tick();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      const l = lock; lock = null;
      l?.end().catch(() => {});
    },
  };
}
