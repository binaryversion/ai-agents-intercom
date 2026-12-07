import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, resetDb } from './helpers.ts';
import { createGithub } from '../src/github.ts';
import { syncOnce } from '../src/sync.ts';
import { outboxOnce } from '../src/outbox.ts';
import { sweepOnce } from '../src/sweep.ts';
import pg from 'pg';

let t: Awaited<ReturnType<typeof startTestApp>>;
let gh: ReturnType<typeof createGithub>;
let ana: string, bob: string, machineId: string, machineTok: string;
const REPO = 'acme/app';
const ID = (n: number) => `${REPO}#${n}`;
const enc = (n: number) => encodeURIComponent(ID(n));

const api = (path: string, init: RequestInit = {}, token?: string) =>
  fetch(`${t.url}/api/v1${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
const post = (path: string, body: unknown, token?: string) => api(path, { method: 'POST', body: JSON.stringify(body) }, token);
const login = async (u: string) => {
  t.github.addUser(`gh-${u}`, u, { member: true });
  return ((await (await post('/login', { githubToken: `gh-${u}` })).json()) as any).token as string;
};
const report = (repos: string[] = [REPO]) => post(`/machines/${machineId}/report`, { seen: [], gone: [], repos }, machineTok);
const rows = async (sql: string, p: unknown[] = []) => (await t.db.query(sql, p)).rows;

before(async () => {
  t = await startTestApp();
  t.config.sync = { auth: { kind: 'token', token: t.github.botToken }, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
  gh = createGithub(t.config, fetch);
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.github.issues = []; t.github.calls = []; t.github.repoLabels.clear();
  ana = await login('ana'); bob = await login('bob');
  const m = (await (await post('/machines', { name: 'laptop-2' }, ana)).json()) as any;
  machineId = m.id; machineTok = m.token;
  await report();
});

async function seed(n = 1, status = 'Backlog') {
  const issue = t.github.addIssue({ repo: REPO, number: n, title: `T${n}`, body: 'b', assignees: ['ana'], status });
  await syncOnce(t.db, gh, t.config);
  return issue;
}
const card = async (n = 1) => (await rows('SELECT * FROM cards WHERE task = $1', [ID(n)]))[0];
const outbox = async (n = 1) => rows('SELECT op, args FROM outbox WHERE task = $1 ORDER BY id', [ID(n)]);
const approve = (n = 1, body: unknown = {}, tok = ana) => post(`/cards/${enc(n)}/approve`, body, tok);
const start = (n = 1, mid = machineId, tok = ana) => post(`/cards/${enc(n)}/start`, { machineId: mid }, tok);

test('board: lists the caller\'s assigned cards and machines with online flag and repos', async () => {
  await seed(1); await seed(2);
  t.github.addIssue({ repo: REPO, number: 3, title: 'bobs', body: '', assignees: ['bob'], status: 'Ready' });
  await syncOnce(t.db, gh, t.config);
  await t.db.query("UPDATE cards SET col = 'archived' WHERE task = $1", [ID(2)]);
  await post('/machines', { name: 'other' }, bob);
  const b = (await (await api('/board', {}, ana)).json()) as any;
  assert.deepEqual(b.cards.map((c: any) => c.task), [ID(1)]);
  const c = b.cards[0];
  assert.equal(c.repo, REPO); assert.equal(c.number, 1); assert.equal(c.title, 'T1'); assert.equal(c.column, 'todo');
  assert.equal(c.status, 'Backlog'); assert.equal(c.doneTarget, 'pr-ready'); assert.equal(c.harness, 'claude-code');
  assert.equal(c.machine, null); assert.equal(c.job, null); assert.deepEqual(c.assignees, ['ana']);
  assert.match(c.ghUpdatedAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(b.machines, [{ id: machineId, name: 'laptop-2', online: true, repos: [REPO] }]);
  await t.db.query("UPDATE machines SET last_report_at = now() - interval '4 minutes'");
  assert.equal(((await (await api('/board', {}, ana)).json()) as any).machines[0].online, false);
  assert.equal((await api('/board', {}, machineTok)).status, 403);
});

test('board: lastStatus is the newest agent status on that task; people and other tasks are ignored', async () => {
  await seed(1); await seed(2);
  const reg = async (n: number, terminal: string) =>
    ((await (await post('/agents', { task: ID(n), machineId, terminal, harness: 'claude-code' }, ana)).json()) as any);
  const a1 = await reg(1, 't7'); const a2 = await reg(2, 't8');
  const say = (tok: string, n: number, body: string) =>
    post('/messages', { to: `task:${ID(n)}`, kind: 'status', body, clientId: `c-${Math.random()}` }, tok);
  const board = async () => ((await (await api('/board', {}, ana)).json()) as any).cards;
  assert.equal((await board()).find((c: any) => c.task === ID(1)).lastStatus, null);
  assert.equal((await say(a1.token, 1, 'first')).status, 201);
  assert.equal((await say(a1.token, 1, 'second')).status, 201);
  assert.equal((await say(ana, 1, 'from a person')).status, 201);
  assert.equal((await say(a2.token, 2, 'other task')).status, 201);
  const cards = await board();
  const ls = cards.find((c: any) => c.task === ID(1)).lastStatus;
  assert.equal(ls.body, 'second'); assert.match(ls.at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(cards.find((c: any) => c.task === ID(2)).lastStatus.body, 'other task');
});

test('board reply carries the catalog', async () => {
  const r = (await (await api('/board', {}, ana)).json()) as any;
  assert.deepEqual(r.catalog.map((p: any) => p.harness), ['claude-code', 'codex']);
  assert.equal(r.catalog[1].models.at(-1).id, 'gpt-5.5');
});

test('approve checks harness, model and effort against the catalog', async () => {
  await seed();
  const bad = async (body: any, re: RegExp) => {
    const r = await approve(1, body);
    assert.equal(r.status, 400);
    assert.match(((await r.json()) as any).error.message, re);
  };
  await bad({ model: 'nope' }, /model nope is not known for claude-code/);
  await bad({ harness: 'codex', model: 'gpt-5.5', effort: 'max' }, /effort max is not known/);
  // harness change with the old model kept
  assert.equal((await approve(1, { model: 'claude-opus-5-5' })).status, 200);
  await bad({ harness: 'codex' }, /model claude-opus-5-5 is not known for codex/);
  assert.equal((await approve(1, { harness: 'codex', model: 'gpt-6-luna', effort: 'max' })).status, 200);
  assert.equal((await approve(1, { harness: 'codex', model: null, effort: null })).status, 200);
});

test('a target-only re-approve keeps a model the catalog no longer has', async () => {
  await seed();
  await t.db.query("UPDATE cards SET model = 'retired-1', effort = 'weird' WHERE task = $1", [ID(1)]);
  const r = await approve(1, { doneTarget: 'merged' });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as any).model, 'retired-1');
});

test('approve sets target/harness and moves to ready with a Status write', async () => {
  await seed();
  const r = await approve(1, { doneTarget: 'draft-pr', harness: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' });
  assert.equal(r.status, 200);
  const c = (await r.json()) as any;
  assert.equal(c.column, 'ready'); assert.equal(c.doneTarget, 'draft-pr'); assert.equal(c.harness, 'codex'); assert.equal(c.model, 'gpt-6.2-sol');
  assert.deepEqual(await outbox(), [{ op: 'set_status', args: { status: 'Ready' } }]);
  assert.equal((await approve(1, { doneTarget: 'bogus' })).status, 400);
  assert.equal((await approve(1, { harness: 'vim' })).status, 400);
  assert.equal((await post(`/cards/${encodeURIComponent(ID(99))}/approve`, {}, ana)).status, 404);
});

test('start: offline machine or missing repo is 400', async () => {
  await seed(); await approve();
  await t.db.query("UPDATE machines SET last_report_at = now() - interval '4 minutes'");
  assert.equal((await start()).status, 400);
  await report([]);
  assert.equal((await start()).status, 400);
  await report([REPO]);
  const bobM = (await (await post('/machines', { name: 'x' }, bob)).json()) as any;
  assert.equal((await start(1, bobM.id)).status, 403);
  assert.deepEqual(await rows('SELECT 1 FROM start_jobs'), []);
  assert.equal((await card()).col, 'ready');
});

test('start creates one job and a start comment; second start while a job is open is refused', async () => {
  await seed(); await approve(1, { doneTarget: 'merged' });
  const r = await start();
  assert.equal(r.status, 200);
  const c = (await r.json()) as any;
  assert.equal(c.column, 'running'); assert.equal(c.branch, 'issue-1'); assert.deepEqual(c.machine, { id: machineId, name: 'laptop-2' });
  assert.equal(c.job.state, 'pending');
  assert.equal((await start()).status, 409);
  assert.equal((await rows('SELECT 1 FROM start_jobs')).length, 1);
  const ob = await outbox();
  assert.deepEqual(ob.map((o) => o.op).sort(), ['comment_upsert', 'set_status', 'set_status']);
  assert.equal((await rows("SELECT body FROM gh_comments WHERE key LIKE 'start:acme/app#1:%'"))[0].body,
    '**ana (via intercom)**\nStarted on laptop-2 with claude-code, target merged.');
  // concurrent starts: exactly one wins
  await seed(2); await approve(2);
  const rs = await Promise.all([start(2), start(2), start(2)]);
  assert.deepEqual(rs.map((x) => x.status).sort(), [200, 409, 409]);
});

test('non-assignee cannot approve, start, archive or edit', async () => {
  const issue = await seed();
  assert.equal((await approve(1, {}, bob)).status, 403);
  await approve();
  assert.equal((await start(1, machineId, bob)).status, 403);
  assert.equal((await post(`/cards/${enc(1)}/archive`, {}, bob)).status, 403);
  const e = await api(`/cards/${enc(1)}/body`, { method: 'PATCH', body: JSON.stringify({ body: 'x', baseUpdatedAt: issue.updatedAt }) }, bob);
  assert.equal(e.status, 403);
  assert.equal((await card()).col, 'ready');
});

test('body save with stale base is refused with conflict', async () => {
  const issue = await seed();
  const stale = issue.updatedAt;
  issue.body = 'edited on github'; issue.updatedAt = new Date(Date.parse(stale) + 5000).toISOString();
  await syncOnce(t.db, gh, t.config);
  const r = await api(`/cards/${enc(1)}/body`, { method: 'PATCH', body: JSON.stringify({ body: 'mine', baseUpdatedAt: stale }) }, ana);
  assert.equal(r.status, 409);
  const j = (await r.json()) as any;
  assert.equal(j.error.code, 'conflict');
  assert.deepEqual(j.current, { body: 'edited on github', ghUpdatedAt: issue.updatedAt });
  assert.deepEqual(await outbox(), []);
  assert.equal((await rows('SELECT body FROM tasks WHERE id = $1', [ID(1)]))[0].body, 'edited on github');
});

test('body save with current base enqueues set_body', async () => {
  const issue = await seed();
  const r = await api(`/cards/${enc(1)}/body`, { method: 'PATCH', body: JSON.stringify({ body: 'mine', baseUpdatedAt: issue.updatedAt }) }, ana);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as any).body, 'mine');
  assert.deepEqual(await outbox(), [{ op: 'set_body', args: { body: 'mine' } }]);
  assert.equal((await rows('SELECT body FROM tasks WHERE id = $1', [ID(1)]))[0].body, 'mine');
  await outboxOnce(t.db, gh);
  assert.equal(issue.body, 'mine');
  assert.equal((await api(`/cards/${enc(1)}/body`, { method: 'PATCH', body: JSON.stringify({ body: 1, baseUpdatedAt: issue.updatedAt }) }, ana)).status, 400);
});

test('archive moves a card to archived and refuses one whose agent is running', async () => {
  await seed();
  const c = (await (await post(`/cards/${enc(1)}/archive`, {}, ana)).json()) as any;
  assert.equal(c.column, 'archived');
  assert.deepEqual(await outbox(), []);
  await seed(2); await approve(2); await start(2);
  await post('/agents', { task: ID(2), machineId, terminal: 't7', harness: 'claude-code' }, ana);
  const r = await post(`/cards/${enc(2)}/archive`, {}, ana);
  assert.equal(r.status, 409);
  assert.match(((await r.json()) as any).error.message, /stop the agent first/);
});

test('archive: a running card with no live agent can be archived and its open job is cancelled', async () => {
  await seed(); await approve(); await start(); // job pending, nothing registered
  const r = await post(`/cards/${enc(1)}/archive`, {}, ana);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as any).column, 'archived');
  assert.deepEqual(await rows('SELECT state, error FROM start_jobs'), [{ state: 'failed', error: 'card archived' }]);
  assert.deepEqual(((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs, []);
});

test('archive: a needs_you card can be archived and loses the needs-you label', async () => {
  await seed(); await approve(); await start();
  await t.db.query("UPDATE cards SET col = 'needs_you' WHERE task = $1", [ID(1)]);
  const mark = (await outbox()).length;
  const c = (await (await post(`/cards/${enc(1)}/archive`, {}, ana)).json()) as any;
  assert.equal(c.column, 'archived');
  assert.deepEqual((await outbox()).slice(mark), [{ op: 'remove_label', args: { name: 'needs-you' } }]);
});

test('jobs: machine gets its pending job once; failed ack moves the card to needs_you', async () => {
  await seed(); await approve(1, { harness: 'codex' }); await start();
  const other = (await (await post('/machines', { name: 'o' }, ana)).json()) as any;
  assert.equal((await api(`/machines/${machineId}/jobs`, {}, other.token)).status, 403);
  const j1 = (await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any;
  assert.equal(j1.jobs.length, 1);
  const job = j1.jobs[0];
  const { prompt, ...rest } = job;
  assert.deepEqual({ ...rest, id: 'x' }, { id: 'x', task: ID(1), repo: REPO, number: 1, title: 'T1', body: 'b', doneTarget: 'pr-ready', harness: 'codex', model: null, effort: null, owner: 'ana' });
  // the Codex default is the old built-in first prompt
  assert.equal(prompt, `Work on GitHub issue ${ID(1)}: T1.\n\nb\n\nDone target: pr-ready. You are registered with intercom on ${ID(1)}; use intercom status for progress, intercom ask when you need a person, intercom done when the target is reached. Write intercom status as three short lines: "◎ <goal>", "✓ <what is done>", "→ <next step>".`);
  assert.deepEqual(((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs, []);
  const before = (await outbox()).length;
  assert.equal((await post(`/jobs/${job.id}/ack`, { ok: false, error: 'repo folder missing' }, machineTok)).status, 204);
  const c = await card();
  assert.equal(c.col, 'needs_you'); assert.equal(c.warning, 'repo folder missing');
  const ob = (await outbox()).slice(before);
  assert.deepEqual(ob, [{ op: 'add_label', args: { name: 'needs-you' } }]); // Status is already In progress
  assert.equal((await rows('SELECT state, error FROM start_jobs'))[0].state, 'failed');
  assert.equal((await post(`/jobs/${job.id}/ack`, { ok: false, error: 'again' }, machineTok)).status, 204);
  assert.equal((await post(`/jobs/${job.id}/ack`, { ok: false, error: 'x' }, other.token)).status, 404);
  // the card can be started again straight from needs_you: label off, warning cleared
  const mark = (await outbox()).length;
  const again = (await (await start()).json()) as any;
  assert.equal(again.column, 'running'); assert.equal(again.warning, null);
  assert.deepEqual((await outbox()).slice(mark).map((o) => `${o.op}:${o.args.name ?? ''}`).sort(), ['comment_upsert:', 'remove_label:needs-you']);
});

test('jobs: carry the start prompt rendered from the harness setting', async () => {
  await seed(); await approve(); await start();
  const job = (((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs[0]);
  assert.equal(job.prompt, '/factory-lead #1');
  await seed(2); await approve(2); await start(2);
  const put = await api('/settings/start_prompt.claude-code', { method: 'PUT', body: JSON.stringify({ value: 'Do {repo}#{number} ({title}) to {target}. {unknown}' }) }, ana);
  assert.equal(put.status, 200);
  const j2 = (((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs[0]);
  assert.equal(j2.prompt, `Do ${REPO}#2 (T2) to pr-ready. {unknown}`);
});

test('jobs: ok ack records terminal and agent; a job taken over 10 minutes fails on the next call', async () => {
  await seed(); await approve(); await start();
  const job = (((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs[0]);
  const reg = (await (await post('/agents', { task: ID(1), machineId, terminal: 't7', harness: 'claude-code' }, ana)).json()) as any;
  assert.equal((await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 't7', agentId: reg.id }, machineTok)).status, 204);
  const c = await card();
  assert.equal(c.col, 'running'); assert.equal(c.terminal, 't7'); assert.equal(c.agent_id, reg.id);
  assert.equal((await rows('SELECT state FROM start_jobs'))[0].state, 'done');

  await seed(2); await approve(2); await start(2);
  await api(`/machines/${machineId}/jobs`, {}, machineTok);
  await t.db.query("UPDATE start_jobs SET taken_at = now() - interval '11 minutes' WHERE task = $1", [ID(2)]);
  assert.deepEqual(((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs, []);
  const c2 = await card(2);
  assert.equal(c2.col, 'needs_you'); assert.equal(c2.warning, 'start timed out');
  assert.equal((await rows('SELECT error FROM start_jobs WHERE task = $1', [ID(2)]))[0].error, 'start timed out');
});

test('card routes answer sync_off when sync is not configured', async () => {
  const saved = t.config.sync;
  t.config.sync = null;
  try {
    for (const [m, p, b] of [
      ['GET', '/board', undefined], ['POST', `/cards/${enc(1)}/approve`, {}], ['POST', `/cards/${enc(1)}/start`, { machineId }],
      ['POST', `/cards/${enc(1)}/archive`, {}], ['PATCH', `/cards/${enc(1)}/body`, { body: 'x', baseUpdatedAt: 'y' }],
    ] as const) {
      const r = await api(p, { method: m, body: b ? JSON.stringify(b) : undefined }, ana);
      assert.equal(r.status, 409, `${m} ${p}`);
      assert.equal(((await r.json()) as any).error.code, 'sync_off');
    }
  } finally { t.config.sync = saved; }
});

test('start is refused while an agent on the task is still active (needs_you question, or after a start timeout)', async () => {
  await seed(); await approve(); await start();
  const job = (((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs[0]);
  const reg = (await (await post('/agents', { task: ID(1), machineId, terminal: 't7', harness: 'claude-code' }, ana)).json()) as any;
  assert.equal((await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 't7', agentId: reg.id }, machineTok)).status, 204);
  assert.equal((await post('/messages', { clientId: 'q1', kind: 'question', body: 'which db?' }, reg.token)).status, 201);
  assert.equal((await card()).col, 'needs_you');
  const r = await start();
  assert.equal(r.status, 409);
  const e = ((await r.json()) as any).error;
  assert.equal(e.code, 'conflict'); assert.equal(e.message, 'an agent is still running on this task');
  assert.equal((await rows('SELECT 1 FROM start_jobs')).length, 1);
  await api(`/agents/${reg.id}`, { method: 'DELETE' }, reg.token);
  assert.equal((await start()).status, 200);

  // the start timed out, but the agent did register
  await seed(2); await approve(2); await start(2);
  await api(`/machines/${machineId}/jobs`, {}, machineTok);
  await post('/agents', { task: ID(2), machineId, terminal: 't8', harness: 'claude-code' }, ana);
  await t.db.query("UPDATE start_jobs SET taken_at = now() - interval '11 minutes' WHERE task = $1", [ID(2)]);
  await api(`/machines/${machineId}/jobs`, {}, machineTok);
  assert.equal((await card(2)).col, 'needs_you');
  assert.equal((await start(2)).status, 409);
});

test('jobs: pending and taken jobs expire globally after 10 minutes (sweep) and the card can be started again', async () => {
  await seed(1); await approve(1); await start(1);
  await api(`/machines/${machineId}/jobs`, {}, machineTok); // job 1 taken; the machine then stops polling
  await seed(2); await approve(2); await start(2);           // job 2 stays pending
  await t.db.query("UPDATE start_jobs SET created_at = now() - interval '11 minutes', taken_at = CASE WHEN taken_at IS NULL THEN NULL ELSE now() - interval '11 minutes' END");
  await sweepOnce(t.db, t.config);
  for (const n of [1, 2]) {
    const c = await card(n);
    assert.equal(c.col, 'needs_you', `card ${n}`); assert.equal(c.warning, 'start timed out');
    assert.ok((await outbox(n)).some((o) => o.op === 'add_label'));
  }
  assert.deepEqual((await rows('SELECT DISTINCT state FROM start_jobs')).map((x) => x.state), ['failed']);
  assert.equal((await start(1)).status, 200);
  // a fresh job is not expired
  await sweepOnce(t.db, t.config);
  assert.equal((await card(1)).col, 'running');
});

test('body save: a poll that lands before the outbox sends cannot leave the card on the old body', async () => {
  const issue = await seed();
  const r = await api(`/cards/${enc(1)}/body`, { method: 'PATCH', body: JSON.stringify({ body: 'mine', baseUpdatedAt: issue.updatedAt }) }, ana);
  assert.equal(r.status, 200);
  t.github.setIssue(REPO, 1, { title: 'T1 renamed' }); // a GitHub edit before the outbox runs
  await syncOnce(t.db, gh, t.config);                // applies GitHub's (pre-save) body
  await outboxOnce(t.db, gh);
  assert.equal(issue.body, 'mine');
  await syncOnce(t.db, gh, t.config);
  assert.equal((await rows('SELECT body FROM tasks WHERE id = $1', [ID(1)]))[0].body, 'mine');
});

test('body save locks the task row before the card row (same order as the poller)', async () => {
  const issue = await seed();
  const holder = new pg.Client({ connectionString: t.config.databaseUrl });
  const probe = new pg.Client({ connectionString: t.config.databaseUrl });
  await holder.connect(); await probe.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE', [ID(1)]); // as the poller does first
    const saving = api(`/cards/${enc(1)}/body`, { method: 'PATCH', body: JSON.stringify({ body: 'mine', baseUpdatedAt: issue.updatedAt }) }, ana);
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i++) {
      waiting = ((await probe.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()")).rowCount ?? 0) > 0;
      if (!waiting) await new Promise((res) => setTimeout(res, 10));
    }
    assert.ok(waiting, 'the save waits on the task lock');
    await probe.query('BEGIN');
    const cardLock = await probe.query('SELECT 1 FROM cards WHERE task = $1 FOR UPDATE NOWAIT', [ID(1)]).then(() => 'free', (e) => e.code);
    await probe.query('ROLLBACK');
    assert.equal(cardLock, 'free', 'the save must not hold the card row while it waits for the task row');
    await holder.query('ROLLBACK');
    assert.equal((await saving).status, 200);
  } finally {
    await holder.end(); await probe.end();
  }
});

// ---- cleanup jobs ----

const cleanups = async (tok = machineTok) => (((await (await api(`/machines/${machineId}/cleanups`, {}, tok)).json()) as any).cleanups);
const ackCleanup = (id: string, body: unknown, tok = machineTok) => post(`/cleanups/${id}/ack`, body, tok);

/** Starts card n, runs its start job to done with an agent on terminal t7, then marks that agent gone. */
async function startedCard(n = 1) {
  await seed(n); await approve(n); await start(n);
  const job = (((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs[0]);
  const reg = (await (await post('/agents', { task: ID(n), machineId, terminal: 't7', harness: 'claude-code' }, ana)).json()) as any;
  await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 't7', agentId: reg.id }, machineTok);
  await t.db.query("UPDATE agents SET state = 'gone' WHERE id = $1", [reg.id]);
  return reg.id as string;
}
const archive = (n = 1, body: unknown = {}) => post(`/cards/${enc(n)}/archive`, body, ana);

test('cleanup: archiving a started card queues one job; keep, or a card never started, queues none', async () => {
  const agentId = await startedCard(1);
  assert.equal((await archive(1)).status, 200);
  assert.deepEqual(await rows('SELECT task, machine_id, terminal, agent_id, branch, state FROM cleanup_jobs'),
    [{ task: ID(1), machine_id: machineId, terminal: 't7', agent_id: agentId, branch: 'issue-1', state: 'pending' }]);
  await startedCard(2);
  assert.equal((await archive(2, { keep: true })).status, 200);
  await seed(3);
  assert.equal((await archive(3)).status, 200);
  assert.equal((await rows('SELECT 1 FROM cleanup_jobs')).length, 1);
});

test('cleanup: starting a card fails its pending cleanups', async () => {
  await seed(); await approve();
  await t.db.query("UPDATE cards SET machine_id = $1, branch = 'issue-1' WHERE task = $2", [machineId, ID(1)]);
  await t.db.query("INSERT INTO cleanup_jobs(id, task, machine_id, branch) VALUES (gen_random_uuid(), $1, $2, 'issue-1')", [ID(1), machineId]);
  assert.equal((await start()).status, 200);
  assert.deepEqual(await rows('SELECT state, error FROM cleanup_jobs'), [{ state: 'failed', error: 'card restarted' }]);
});

test('cleanup: fetch takes the machine\'s jobs once; a job taken over 10 minutes comes back', async () => {
  const agentId = await startedCard(1);
  await archive(1);
  const other = (await (await post('/machines', { name: 'o' }, ana)).json()) as any;
  assert.equal((await api(`/machines/${machineId}/cleanups`, {}, other.token)).status, 403);
  const got = await cleanups();
  assert.equal(got.length, 1);
  assert.deepEqual({ ...got[0], id: 'x' }, { id: 'x', task: ID(1), repo: REPO, number: 1, terminal: 't7', agentId, branch: 'issue-1' });
  assert.equal((await rows('SELECT state FROM cleanup_jobs'))[0].state, 'taken');
  assert.deepEqual(await cleanups(), []);
  await t.db.query("UPDATE cleanup_jobs SET taken_at = now() - interval '11 minutes'");
  assert.equal((await cleanups()).length, 1);
});

test('cleanup: ack ok records the outcome; only left parts become the card warning', async () => {
  await startedCard(1); await startedCard(2); await startedCard(3);
  await archive(1); await archive(2); await archive(3);
  const jobs = await cleanups();
  const byTask = (n: number) => jobs.find((j: any) => j.task === ID(n)).id as string;
  assert.equal((await ackCleanup(byTask(1), { ok: true, terminal: 'left: t7 still runs claude', worktree: 'removed' })).status, 204);
  assert.equal((await card(1)).warning, 'cleanup: left: t7 still runs claude');
  assert.equal((await ackCleanup(byTask(2), { ok: true, terminal: 'left: a', worktree: 'left: b' })).status, 204);
  assert.equal((await card(2)).warning, 'cleanup: left: a; left: b');
  assert.equal((await ackCleanup(byTask(3), { ok: true, terminal: 'removed', worktree: 'gone' })).status, 204);
  assert.equal((await card(3)).warning, null);
  assert.deepEqual((await rows('SELECT DISTINCT state FROM cleanup_jobs')).map((r) => r.state), ['done']);
  assert.equal((await ackCleanup(byTask(1), { ok: true, terminal: 'removed', worktree: 'removed' })).status, 204); // retried: no-op
  assert.equal((await card(1)).warning, 'cleanup: left: t7 still runs claude');
});

test('cleanup: ack ok:false fails the job with a warning; bad ok is 400; other machine and bad id are 404', async () => {
  await startedCard(1);
  await archive(1);
  const [job] = await cleanups();
  const other = (await (await post('/machines', { name: 'o' }, ana)).json()) as any;
  assert.equal((await ackCleanup(job.id, { ok: true }, other.token)).status, 404);
  assert.equal((await ackCleanup('nope', { ok: true })).status, 404);
  assert.equal((await ackCleanup(job.id, { ok: 'yes' })).status, 400);
  assert.equal((await ackCleanup(job.id, { ok: false, error: 'hc exploded' })).status, 204);
  assert.deepEqual(await rows('SELECT state, error FROM cleanup_jobs'), [{ state: 'failed', error: 'hc exploded' }]);
  assert.equal((await card(1)).warning, 'cleanup: hc exploded');
  assert.equal((await ackCleanup(job.id, { ok: true, terminal: 'removed', worktree: 'removed' })).status, 204);
  assert.equal((await rows('SELECT state FROM cleanup_jobs'))[0].state, 'failed');
  await startedCard(2); await archive(2);
  const [j2] = await cleanups();
  await ackCleanup(j2.id, { ok: false });
  assert.equal((await rows('SELECT error FROM cleanup_jobs WHERE id = $1', [j2.id]))[0].error, 'cleanup failed');
});

test('cleanup: archiving twice queues one job; a late ack leaves a restarted card without a warning', async () => {
  await startedCard(1);
  await archive(1); await archive(1);
  assert.equal((await rows('SELECT 1 FROM cleanup_jobs')).length, 1);
  const [job] = await cleanups();
  await t.db.query("UPDATE cards SET col = 'ready', warning = NULL WHERE task = $1", [ID(1)]); // restarted since
  assert.equal((await ackCleanup(job.id, { ok: true, terminal: 'left: t7 x', worktree: 'removed' })).status, 204);
  assert.equal((await rows('SELECT state FROM cleanup_jobs'))[0].state, 'done');
  assert.equal((await card(1)).warning, null);
});

test('cleanup: archive reports cleanupQueued only when a job was queued', async () => {
  await startedCard(1);
  assert.equal(((await (await archive(1)).json()) as any).cleanupQueued, true);
  assert.equal(((await (await archive(1)).json()) as any).cleanupQueued, false);
  await startedCard(2);
  assert.equal(((await (await archive(2, { keep: true })).json()) as any).cleanupQueued, false);
});

test('cleanup: a restart fails taken cleanups; a job of a restarted card is failed, not handed out', async () => {
  await startedCard(1);
  await archive(1);
  assert.equal((await cleanups()).length, 1); // taken
  await t.db.query("UPDATE cards SET col = 'ready' WHERE task = $1", [ID(1)]);
  assert.equal((await start()).status, 200);
  assert.deepEqual(await rows('SELECT state, error FROM cleanup_jobs'), [{ state: 'failed', error: 'card restarted' }]);
  // stale taken job, card restarted by other means
  await t.db.query("UPDATE start_jobs SET state = 'done' WHERE task = $1", [ID(1)]); // card 1's restart job is not part of this
  await startedCard(2);
  await archive(2);
  await cleanups();
  await t.db.query("UPDATE cleanup_jobs SET taken_at = now() - interval '11 minutes' WHERE task = $1", [ID(2)]);
  await t.db.query("UPDATE cards SET col = 'running' WHERE task = $1", [ID(2)]);
  await t.db.query("INSERT INTO start_jobs(id, task, machine_id, requested_by, state) VALUES (gen_random_uuid(), $1, $2, 'ana', 'done')", [ID(2), machineId]); // a real restart
  assert.deepEqual(await cleanups(), []);
  assert.deepEqual(await rows('SELECT state, error FROM cleanup_jobs WHERE task = $1', [ID(2)]), [{ state: 'failed', error: 'card restarted' }]);
});

test('start: a restart keeps the first start comment and adds its own', async () => {
  await seed(); await approve(); await start();
  const job = (((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs[0]);
  await post(`/jobs/${job.id}/ack`, { ok: false, error: 'repo folder missing' }, machineTok);
  await start();
  assert.equal((await rows("SELECT key FROM gh_comments WHERE key LIKE 'start:%'")).length, 2);
});

test('jobs: an ok ack for a job that was never handed out is refused', async () => {
  await seed(); await approve(); await start();
  const job = (await rows('SELECT id FROM start_jobs'))[0];
  const reg = (await (await post('/agents', { task: ID(1), machineId, terminal: 't7', harness: 'claude-code' }, ana)).json()) as any;
  assert.equal((await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 't7', agentId: reg.id }, machineTok)).status, 409);
  assert.equal((await rows('SELECT state FROM start_jobs'))[0].state, 'pending');
});

async function takenJob(n = 1) {
  await seed(n); await approve(n); await start(n);
  return (((await (await api(`/machines/${machineId}/jobs`, {}, machineTok)).json()) as any).jobs[0]);
}
const lateAgent = async (n = 1) => ((await (await post('/agents', { task: ID(n), machineId, terminal: 't7', harness: 'claude-code' }, ana)).json()) as any);

test('archive during a taken job queues no cleanup; the late ok ack queues exactly one for the agent it started', async () => {
  const job = await takenJob();
  const r = (await (await archive(1)).json()) as any;
  assert.equal(r.cleanupQueued, false);
  assert.deepEqual(await rows('SELECT 1 FROM cleanup_jobs'), []);
  const reg = await lateAgent();
  for (let i = 0; i < 2; i++) assert.equal((await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 'ignored', agentId: reg.id }, machineTok)).status, 204);
  assert.deepEqual(await rows('SELECT terminal, agent_id, branch, state FROM cleanup_jobs'), [{ terminal: 't7', agent_id: reg.id, branch: 'issue-1', state: 'pending' }]);
  assert.equal((await card()).col, 'archived');
});

test('the late ok ack fills in a cleanup job that is already pending instead of adding a second', async () => {
  const job = await takenJob();
  await archive(1);
  await t.db.query("INSERT INTO cleanup_jobs(id, task, machine_id, branch) VALUES (gen_random_uuid(), $1, $2, 'issue-1')", [ID(1), machineId]);
  const reg = await lateAgent();
  await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 't7', agentId: reg.id }, machineTok);
  assert.deepEqual(await rows('SELECT terminal, agent_id FROM cleanup_jobs'), [{ terminal: 't7', agent_id: reg.id }]);
});

test('archive --keep during a taken job leaves the late agent alone', async () => {
  const job = await takenJob();
  assert.equal((await archive(1, { keep: true })).status, 200);
  assert.deepEqual(await rows('SELECT state, error FROM start_jobs'), [{ state: 'failed', error: 'card archived (keep)' }]);
  const reg = await lateAgent();
  assert.equal((await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 't7', agentId: reg.id }, machineTok)).status, 204);
  assert.deepEqual(await rows('SELECT 1 FROM cleanup_jobs'), []);
});

test('the late ok ack takes the terminal from the agents table and ignores ids it cannot verify', async () => {
  const job = await takenJob();
  await archive(1);
  const other = (await (await post('/machines', { name: 'other' }, ana)).json()) as any;
  const foreign = (await (await post('/agents', { task: ID(1), machineId: other.id, terminal: 'x1', harness: 'claude-code' }, ana)).json()) as any;
  for (const agentId of ['not-a-uuid', '00000000-0000-4000-8000-000000000000', foreign.id]) {
    assert.equal((await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 't7', agentId }, machineTok)).status, 204);
  }
  assert.deepEqual(await rows('SELECT 1 FROM cleanup_jobs'), []);
});

test('cleanup: a card restored by reassignment keeps its pending cleanup, which still runs', async () => {
  await startedCard(1);
  await archive(1);
  t.github.setIssue(REPO, 1, { assignees: ['bob'] });
  await syncOnce(t.db, gh, t.config);
  assert.equal((await card()).col, 'todo');
  const jobs = await cleanups();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].task, ID(1));
  assert.deepEqual(await rows('SELECT state FROM cleanup_jobs'), [{ state: 'taken' }]);
});

test('cleanup: a restored card with another active agent has its pending cleanup failed, not handed out', async () => {
  await startedCard(1);
  await archive(1);
  t.github.setIssue(REPO, 1, { assignees: ['bob'] });
  await syncOnce(t.db, gh, t.config);
  assert.equal((await card()).col, 'todo');
  await post('/agents', { task: ID(1), machineId, terminal: 't9', harness: 'claude-code' }, ana); // someone works on it again
  assert.deepEqual(await cleanups(), []);
  assert.deepEqual(await rows('SELECT state, error FROM cleanup_jobs'), [{ state: 'failed', error: 'card in use' }]);
});

test('cleanup: the orphan job\'s own active agent does not cancel it', async () => {
  const job = await takenJob();
  await archive(1);
  const reg = await lateAgent();
  await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 't7', agentId: reg.id }, machineTok);
  assert.equal((await cleanups()).length, 1);
});

test('jobs: an ok ack naming an agent of another task is refused', async () => {
  await seed(2);
  const job = await takenJob();
  const other = (await (await post('/agents', { task: ID(2), machineId, terminal: 't8', harness: 'claude-code' }, ana)).json()) as any;
  assert.equal((await post(`/jobs/${job.id}/ack`, { ok: true, terminal: 't8', agentId: other.id }, machineTok)).status, 400);
  assert.equal((await rows('SELECT state FROM start_jobs'))[0].state, 'taken');
});

test('board: a card has its labels with the repo colour, null where the colour is unknown', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'T1', body: '', assignees: ['ana'], status: 'Backlog' }).labels.push('needs-you', 'bug', 'ghost');
  t.github.setLabelColor(REPO, 'bug', 'D73A4A');
  await syncOnce(t.db, gh, t.config);
  await t.db.query("DELETE FROM repo_labels WHERE name = 'ghost'");
  const b = (await (await api('/board', {}, ana)).json()) as any;
  assert.deepEqual(b.cards[0].labels, [{ name: 'bug', color: 'd73a4a' }, { name: 'ghost', color: null }, { name: 'needs-you', color: 'ededed' }]);
});

test('col_since changes only when the column really changes', async () => {
  await seed();
  const old = '2020-01-01T00:00:00Z';
  const since = async () => new Date((await card()).col_since).getTime();
  const age = () => t.db.query('UPDATE cards SET col_since = $2 WHERE task = $1', [ID(1), old]);
  await age();
  assert.equal((await approve()).status, 200); // todo -> ready
  assert.ok((await since()) > Date.parse(old));
  await age();
  assert.equal((await approve(1, { doneTarget: 'merged' })).status, 200); // ready -> ready
  assert.equal(await since(), Date.parse(old));
  assert.equal((await start()).status, 200); // ready -> running
  assert.ok((await since()) > Date.parse(old));
  const b = (await (await api('/board', {}, ana)).json()) as any;
  assert.equal(b.cards[0].colSince, new Date(await since()).toISOString());
  await age();
  t.github.setIssue(REPO, 1, { state: 'closed', status: 'Done' }); // sync moves running -> done
  await syncOnce(t.db, gh, t.config);
  assert.equal((await card()).col, 'done');
  assert.ok((await since()) > Date.parse(old));
  await age();
  t.github.setIssue(REPO, 1, { title: 'renamed' }); // a sync that keeps the column
  await syncOnce(t.db, gh, t.config);
  assert.equal(await since(), Date.parse(old));
});

test('board cards carry sub-issue progress, null when there are none', async () => {
  await seed(1); await seed(2);
  t.github.setIssue(REPO, 1, { subIssues: { total: 5, completed: 2 } });
  await syncOnce(t.db, gh, t.config);
  const b = (await (await api('/board', {}, ana)).json()) as any;
  assert.deepEqual(b.cards.find((c: any) => c.number === 1).subIssues, { total: 5, done: 2 });
  assert.equal(b.cards.find((c: any) => c.number === 2).subIssues, null);
  assert.deepEqual((await rows('SELECT sub_total, sub_done FROM tasks WHERE id = $1', [ID(1)]))[0], { sub_total: 5, sub_done: 2 });
});

test('board: a card has the GitHub creation time of its issue; a row stored before it is filled once, then unchanged', async () => {
  const i = t.github.addIssue({ repo: REPO, number: 1, title: 'T1', body: '', assignees: ['ana'], status: 'Backlog' });
  i.createdAt = '2025-03-04T05:06:07.000Z';
  await syncOnce(t.db, gh, t.config);
  const created = async () => ((await (await api('/board', {}, ana)).json()) as any).cards[0].ghCreatedAt;
  assert.equal(await created(), '2025-03-04T05:06:07.000Z');
  await t.db.query('UPDATE tasks SET gh_created_at = NULL');
  assert.equal(await created(), null);
  assert.equal((await syncOnce(t.db, gh, t.config)).changed, 1, 'updatedAt did not move, the null still gets filled');
  assert.equal(await created(), '2025-03-04T05:06:07.000Z');
  assert.equal((await syncOnce(t.db, gh, t.config)).changed, 0, 'then the item is unchanged');
});
