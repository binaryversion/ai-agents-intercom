import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, resetDb } from './helpers.ts';
import { createGithub } from '../src/github.ts';
import { syncOnce } from '../src/sync.ts';
import { outboxOnce } from '../src/outbox.ts';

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
  t.config.sync = { token: t.github.botToken, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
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

test('approve sets target/harness and moves to ready with a Status write', async () => {
  await seed();
  const r = await approve(1, { doneTarget: 'draft-pr', harness: 'codex', model: 'm1', effort: 'high' });
  assert.equal(r.status, 200);
  const c = (await r.json()) as any;
  assert.equal(c.column, 'ready'); assert.equal(c.doneTarget, 'draft-pr'); assert.equal(c.harness, 'codex'); assert.equal(c.model, 'm1');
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
  assert.equal((await rows("SELECT body FROM gh_comments WHERE key = 'start:acme/app#1'"))[0].body,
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

test('archive moves a card to archived and refuses a live one', async () => {
  await seed();
  const c = (await (await post(`/cards/${enc(1)}/archive`, {}, ana)).json()) as any;
  assert.equal(c.column, 'archived');
  assert.deepEqual(await outbox(), []);
  await seed(2); await approve(2); await start(2);
  assert.equal((await post(`/cards/${enc(2)}/archive`, {}, ana)).status, 409);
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
  assert.deepEqual({ ...job, id: 'x' }, { id: 'x', task: ID(1), repo: REPO, number: 1, title: 'T1', body: 'b', doneTarget: 'pr-ready', harness: 'codex', model: null, effort: null, owner: 'ana' });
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
