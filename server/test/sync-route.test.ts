import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, resetDb } from './helpers.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let polls = 0;
let clock = 1_000_000;
let ana: string;
let machineTok: string;

const api = (path: string, init: RequestInit = {}, token?: string) =>
  fetch(`${t.url}/api/v1${path}`, { ...init, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
const post = (path: string, body: unknown, token?: string) => api(path, { method: 'POST', body: JSON.stringify(body) }, token);

before(async () => {
  t = await startTestApp({}, { pollNow: () => { polls++; }, now: () => clock });
  t.config.sync = { auth: { kind: 'token', token: t.github.botToken }, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  polls = 0;
  clock += 60_000; // each test starts outside the previous test's 10 s window
  t.github.addUser('gh-ana', 'ana', { member: true });
  ana = ((await (await post('/login', { githubToken: 'gh-ana' })).json()) as any).token;
  machineTok = ((await (await post('/machines', { name: 'm' }, ana)).json()) as any).token;
});

test('board: the reply has the sync block, empty before the first poll', async () => {
  const b = (await (await api('/board', {}, ana)).json()) as any;
  assert.deepEqual(b.sync, { configured: true, lastOkAt: null, lastErrorAt: null, lastError: null, nextAt: null });
});

test('board: the sync block shows what the loop recorded', async () => {
  const v = { lastOkAt: '2026-01-01T00:00:00.000Z', lastErrorAt: '2026-01-01T00:01:00.000Z', lastError: 'boom', nextAt: '2026-01-01T00:02:00.000Z' };
  await t.db.query("INSERT INTO sync_state(key, value) VALUES ('status', $1::jsonb)", [JSON.stringify(v)]);
  assert.deepEqual(((await (await api('/board', {}, ana)).json()) as any).sync, { configured: true, ...v });
});

test('POST /sync: asks the sync loop to poll and answers 202', async () => {
  const r = await post('/sync', {}, ana);
  assert.equal(r.status, 202);
  assert.equal(polls, 1);
});

test('POST /sync: at most one forced poll per 10 s; extra calls still answer 202', async () => {
  const body = async (r: Response) => ((await r.json()) as any);
  let r = await post('/sync', {}, ana);
  assert.equal(r.status, 202);
  assert.deepEqual(await body(r), { ok: true });
  clock += 9_999;
  r = await post('/sync', {}, ana);
  assert.equal(r.status, 202);
  assert.deepEqual(await body(r), { ok: true, throttled: true });
  assert.equal((await post('/sync', {}, ana)).status, 202);
  assert.equal(polls, 1);
  clock += 1;
  r = await post('/sync', {}, ana);
  assert.equal(r.status, 202);
  assert.deepEqual(await body(r), { ok: true });
  assert.equal(polls, 2);
});

test('POST /sync: needs a person', async () => {
  assert.equal((await post('/sync', {})).status, 401);
  assert.equal((await post('/sync', {}, machineTok)).status, 403);
  assert.equal(polls, 0);
});

test('POST /sync: 409 sync_off when sync is not configured', async () => {
  const saved = t.config.sync;
  t.config.sync = null;
  try {
    const r = await post('/sync', {}, ana);
    assert.equal(r.status, 409);
    assert.equal(((await r.json()) as any).error.code, 'sync_off');
    assert.equal(polls, 0);
  } finally { t.config.sync = saved; }
});
