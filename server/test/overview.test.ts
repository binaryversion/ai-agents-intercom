import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startTestApp } from './helpers.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let ana: string, bob: string, machineId: string;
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
let n = 0;
const send = async (token: string, body: Record<string, unknown>) =>
  (await (await post('/messages', { clientId: `c${++n}`, ...body }, token)).json()) as any;
const overview = async (token = ana) => (await (await api('/overview', {}, token)).json()) as any;
const backdate = (id: string, minutes: number) =>
  t.db.query("UPDATE messages SET created_at = now() - ($2::int * interval '1 minute') WHERE id = $1", [id, minutes]);

before(async () => {
  t = await startTestApp({ defaultRepo: 'acme/api', staleMinutes: 15 });
  ana = await login('ana'); bob = await login('bob');
  machineId = ((await (await post('/machines', { name: 'm' }, ana)).json()) as any).id;
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await t.db.query('DELETE FROM deliveries');
  await t.db.query('DELETE FROM messages');
  await t.db.query('DELETE FROM agents');
  await t.db.query('DELETE FROM tasks');
});

test('overview is person-only', async () => {
  assert.equal((await api('/overview')).status, 401);
  const reg = (await (await post('/agents', { task: '#1', machineId, terminal: 't1', harness: 'codex' }, ana)).json()) as any;
  assert.equal((await api('/overview', {}, reg.token)).status, 403);
});

test('needsYou lists open question for ana, not after reply', async () => {
  const q = await send(bob, { to: 'person:ana', kind: 'question', body: 'ok?' });
  await send(bob, { to: 'person:ana', kind: 'status', body: 'fyi' });
  assert.deepEqual((await overview()).needsYou.map((m: any) => m.id), [q.id]);
  await send(ana, { kind: 'reply', replyTo: q.id, body: 'yes' });
  assert.deepEqual((await overview()).needsYou, []);
});

test("waiting shows 16-minute-old unanswered question with reason 'no answer for 16m'", async () => {
  const q = await send(bob, { to: 'person:ana', kind: 'question', body: 'ok?' });
  assert.deepEqual((await overview()).waiting, []);
  await backdate(q.id, 16);
  const w = (await overview()).waiting;
  assert.equal(w.length, 1);
  assert.equal(w[0].msg.id, q.id);
  assert.equal(w[0].reason, 'no answer for 16m');
});

test("waiting shows unbound task reply as 'no agent on #142'", async () => {
  const m = await send(ana, { to: 'task:#142', kind: 'status', body: 'hello' });
  await backdate(m.id, 20);
  const w = (await overview()).waiting;
  assert.equal(w.length, 1);
  assert.equal(w[0].reason, 'no agent on #142');
});

test('waiting shows pending delivery to active agent as busy or blocked', async () => {
  await post('/agents', { task: '#7', machineId, terminal: 't1', harness: 'codex' }, ana);
  const m = await send(bob, { to: 'task:#7', kind: 'status', body: 'hello' });
  await backdate(m.id, 20);
  assert.equal((await overview()).waiting[0].reason, 'not delivered: agent busy or blocked');
});

test('delivered item leaves waiting', async () => {
  await post('/agents', { task: '#7', machineId, terminal: 't1', harness: 'codex' }, ana);
  const m = await send(bob, { to: 'task:#7', kind: 'status', body: 'hello' });
  await backdate(m.id, 20);
  assert.equal((await overview()).waiting.length, 1);
  await t.db.query("UPDATE deliveries SET state = 'delivered', delivered_at = now() WHERE message_id = $1 AND recipient_agent_id IS NOT NULL", [m.id]);
  assert.deepEqual((await overview()).waiting, []);
});

test('recent excludes questions', async () => {
  await send(bob, { to: 'person:ana', kind: 'question', body: 'q' });
  const s = await send(bob, { to: 'task:#9', kind: 'status', body: 's' });
  const a = await send(bob, { to: 'all', kind: 'reply', replyTo: s.id, body: 'everyone' });
  const ids = (await overview()).recent.map((m: any) => m.id);
  assert.deepEqual(ids, [a.id, s.id]);
});

const open = (path: string, headers: Record<string, string> = {}) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`${t.url.replace('http', 'ws')}${path}`, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_q, res) => reject(new Error(`status ${res.statusCode}`)));
    ws.once('error', reject);
  });
const nextFrame = (ws: WebSocket) => new Promise<any>((r) => ws.once('message', (d) => r(JSON.parse(String(d)))));

test('ws client authenticated as ana receives delivery frame for message to person:ana', async () => {
  const ws = await open('/api/v1/ws', { authorization: `Bearer ${ana}` });
  const frame = nextFrame(ws);
  const m = await send(bob, { to: 'person:ana', kind: 'question', body: 'ping' });
  const f = await frame;
  assert.equal(f.type, 'delivery');
  assert.equal(f.item.msg.id, m.id);
  assert.match(f.item.deliveryId, /^[0-9a-f-]{36}$/);
  ws.close();
});

test('ws routes agent and watcher deliveries to their own sockets', async () => {
  const reg = (await (await post('/agents', { task: '#7', machineId, terminal: 't1', harness: 'codex' }, ana)).json()) as any;
  await assert.rejects(open(`/api/v1/ws?token=${reg.token}`), /status 401/); // header only
  const ws = await open('/api/v1/ws', { authorization: `Bearer ${reg.token}` });
  const wa = await open('/api/v1/ws', { authorization: `Bearer ${ana}` });
  const anaFrame = nextFrame(wa); // ana owns the agent's task, so she watches it and gets her own delivery
  const frame = nextFrame(ws);
  const m = await send(bob, { to: 'task:#7', kind: 'request', body: 'do it' });
  const af = await frame;
  assert.equal(af.item.msg.id, m.id);
  const pf = await anaFrame;
  assert.equal(pf.item.msg.id, m.id);
  assert.notEqual(pf.item.deliveryId, af.item.deliveryId);
  ws.close(); wa.close();
});

test('ws rejects bad token with 401', async () => {
  await assert.rejects(open('/api/v1/ws', { authorization: 'Bearer nope' }), /status 401/);
  await assert.rejects(open('/api/v1/ws?token=nope'), /status 401/);
  await assert.rejects(open('/api/v1/ws'), /status 401/);
});
