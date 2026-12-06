import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.ts';
import { normalizeTask, displayTask } from '../src/tasks.ts';
import { watchers } from '../src/agents.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let ana: string, bob: string, machineId: string;
before(async () => {
  t = await startTestApp({ defaultRepo: 'acme/api' });
  t.github.addUser('gh-ana', 'ana', { member: true });
  t.github.addUser('gh-bob', 'bob', { member: true });
  ana = (await (await api('/login', { method: 'POST', body: JSON.stringify({ githubToken: 'gh-ana' }) })).json() as any).token;
  bob = (await (await api('/login', { method: 'POST', body: JSON.stringify({ githubToken: 'gh-bob' }) })).json() as any).token;
  machineId = (await (await api('/machines', { method: 'POST', body: JSON.stringify({ name: 'jm-laptop' }) }, ana)).json() as any).id;
});
after(async () => { await t.close(); });

const api = (path: string, init: RequestInit = {}, token?: string) =>
  fetch(`${t.url}/api/v1${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
const reg = (token: string, body: Record<string, unknown>) =>
  api('/agents', { method: 'POST', body: JSON.stringify({ machineId, harness: 'codex', ...body }) }, token);

test('normalizeTask and displayTask', () => {
  assert.equal(normalizeTask('#142', 'acme/api'), 'acme/api#142');
  assert.equal(normalizeTask('acme/web#3', null), 'acme/web#3');
  assert.equal(normalizeTask('adhoc-7', null), 'adhoc-7');
  assert.throws(() => normalizeTask('#142', null), { code: 'bad_request' });
  assert.throws(() => normalizeTask('hello', 'acme/api'), { code: 'bad_request' });
  assert.equal(displayTask('acme/api#142', 'acme/api'), '#142');
  assert.equal(displayTask('acme/web#3', 'acme/api'), 'acme/web#3');
});

test('POST /tasks returns adhoc-1 then adhoc-2', async () => {
  const a = await (await api('/tasks', { method: 'POST', body: '{}' }, ana)).json() as any;
  const b = await (await api('/tasks', { method: 'POST', body: '{}' }, bob)).json() as any;
  assert.equal(a.id, 'adhoc-1');
  assert.equal(b.id, 'adhoc-2');
  assert.equal((await api('/tasks', { method: 'POST', body: '{}' })).status, 401);
});

test('POST /agents with person token returns ica_ token and task in short form', async () => {
  const r = await reg(ana, { task: '#142', terminal: 't1' });
  assert.equal(r.status, 200);
  const j = await r.json() as any;
  assert.match(j.token, /^ica_/);
  assert.equal(j.task, '#142');
  const me = await (await api('/me', {}, j.token)).json() as any;
  assert.equal(me.kind, 'agent');
  assert.equal(me.agentId, j.id);
});

test('agent token expires in ~24h and use slides it forward', async () => {
  const j = await (await reg(ana, { task: '#150', terminal: 't-ttl' })).json() as any;
  const q = () => t.db.query(
    `SELECT extract(epoch FROM expires_at - now()) AS s FROM tokens WHERE agent_id = $1`, [j.id]);
  const s0 = Number((await q()).rows[0].s);
  assert.ok(s0 > 23.9 * 3600 && s0 <= 24 * 3600, `initial ${s0}`);
  await t.db.query(`UPDATE tokens SET expires_at = now() + interval '1 hour' WHERE agent_id = $1`, [j.id]);
  assert.equal((await api('/me', {}, j.token)).status, 200);
  const s1 = Number((await q()).rows[0].s);
  assert.ok(s1 > 23.9 * 3600, `slid ${s1}`);
});

test('POST /agents validates harness, machine, task, and token kind', async () => {
  assert.equal((await reg(ana, { task: '#1', terminal: 't2', harness: 'vim' })).status, 400);
  assert.equal((await reg(ana, { task: '#1', terminal: 't2', machineId: '11111111-1111-4111-8111-111111111111' })).status, 404);
  assert.equal((await reg(ana, { task: '#1', terminal: 't2', machineId: 'nope' })).status, 404);
  assert.equal((await reg(ana, { task: 'hello', terminal: 't2' })).status, 400);
  assert.equal((await reg(ana, { task: '#1' })).status, 400);
  const agent = await (await reg(ana, { task: '#1', terminal: 't2' })).json() as any;
  assert.equal((await reg(agent.token, { task: '#1', terminal: 't3' })).status, 403);
});

test('registering on same machine+terminal marks previous agent gone', async () => {
  const a = await (await reg(ana, { task: '#200', terminal: 't9' })).json() as any;
  const b = await (await reg(ana, { task: '#201', terminal: 't9' })).json() as any;
  const st = async (id: string) => (await t.db.query('SELECT state FROM agents WHERE id = $1', [id])).rows[0].state;
  assert.equal(await st(a.id), 'gone');
  assert.equal(await st(b.id), 'active');
});

test('DELETE /agents/:id: own token 204 and gone; other agent 403', async () => {
  const a = await (await reg(ana, { task: '#300', terminal: 't20' })).json() as any;
  const b = await (await reg(bob, { task: '#300', terminal: 't21' })).json() as any;
  assert.equal((await api(`/agents/${a.id}`, { method: 'DELETE' }, b.token)).status, 403);
  assert.equal((await api(`/agents/${a.id}`, { method: 'DELETE' }, ana)).status, 403);
  assert.equal((await api(`/agents/${a.id}`, { method: 'DELETE' }, a.token)).status, 204);
  assert.equal((await t.db.query('SELECT state FROM agents WHERE id = $1', [a.id])).rows[0].state, 'gone');
});

test('markGone unbinds pending deliveries; register binds unbound task deliveries', async () => {
  const a = await (await reg(ana, { task: '#400', terminal: 't30' })).json() as any;
  const m = await t.db.query(
    `INSERT INTO messages(id, client_id, sender_login, to_addr, kind, body, task)
     VALUES (gen_random_uuid(), 'c1', 'bob', 'task:acme/api#400', 'question', 'hi', 'acme/api#400') RETURNING id`);
  await t.db.query(
    `INSERT INTO deliveries(id, message_id, recipient_agent_id, recipient_task, claimed_until)
     VALUES (gen_random_uuid(), $1, $2, 'acme/api#400', now() - interval '1 minute')`, [m.rows[0].id, a.id]);
  await api(`/agents/${a.id}`, { method: 'DELETE' }, a.token);
  let d = (await t.db.query('SELECT recipient_agent_id, claimed_until FROM deliveries')).rows[0];
  assert.equal(d.recipient_agent_id, null);
  assert.equal(d.claimed_until, null);
  const b = await (await reg(ana, { task: '#400', terminal: 't31' })).json() as any;
  d = (await t.db.query('SELECT recipient_agent_id FROM deliveries')).rows[0];
  assert.equal(d.recipient_agent_id, b.id);
});

test('watchers returns both owners when ana and bob registered agents on #142', async () => {
  await reg(bob, { task: '#142', terminal: 't40' });
  const w = await watchers(t.db, 'acme/api#142');
  assert.deepEqual([...w].sort(), ['ana', 'bob']);
});

test('re-registering the same machine+terminal+task+owner returns the same active agent with a fresh token', async () => {
  const a = await (await reg(ana, { task: '#500', terminal: 't50' })).json() as any;
  const b = await (await reg(ana, { task: '#500', terminal: 't50' })).json() as any;
  assert.equal(b.id, a.id);
  assert.notEqual(b.token, a.token);
  assert.equal((await api('/me', {}, b.token)).status, 200);
  assert.equal((await t.db.query('SELECT state FROM agents WHERE id = $1', [a.id])).rows[0].state, 'active');
  assert.equal(Number((await t.db.query("SELECT count(*) FROM agents WHERE terminal = 't50'")).rows[0].count), 1);
  // another owner on that terminal is a new agent
  const c = await (await reg(bob, { task: '#500', terminal: 't50' })).json() as any;
  assert.notEqual(c.id, a.id);
  assert.equal((await t.db.query('SELECT state FROM agents WHERE id = $1', [a.id])).rows[0].state, 'gone');
});

test('concurrent first registrations of one terminal leave exactly one active agent', async () => {
  // different tasks: each call finds the others' rows only if they are serialised per terminal
  const rs = await Promise.all(['#5', '#6', '#7'].map((task) => reg(ana, { task, terminal: 'tc' })));
  for (const r of rs) assert.equal(r.status, 200);
  const act = await t.db.query("SELECT 1 FROM agents WHERE machine_id = $1 AND terminal = 'tc' AND state = 'active'", [machineId]);
  assert.equal(act.rowCount, 1);
});
