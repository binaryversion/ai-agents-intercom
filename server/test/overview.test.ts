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

test('a pending delivery to a person is not "waiting" (only agent deliveries are)', async () => {
  const m = await send(bob, { to: 'person:ana', kind: 'status', body: 'fyi' });
  await backdate(m.id, 60);
  assert.deepEqual((await overview()).waiting, []);
});

test('a resent message (same clientId) pushes no second ws frame', async () => {
  const ws = await open('/api/v1/ws', { authorization: `Bearer ${ana}` });
  const frames: any[] = [];
  ws.on('message', (d) => frames.push(JSON.parse(String(d))));
  const body = { clientId: 'dup-1', to: 'person:ana', kind: 'status', body: 'once' };
  await post('/messages', body, bob);
  await post('/messages', body, bob);
  const marker = await send(bob, { to: 'person:ana', kind: 'status', body: 'marker' });
  for (let i = 0; i < 50 && frames.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  ws.close();
  assert.deepEqual(frames.map((f) => f.item.msg.body), ['once', 'marker']);
  assert.equal(frames[1].item.msg.id, marker.id);
});

test('ws pings its clients (keepalive)', async () => {
  const { createServer } = await import('node:http');
  const { attachWs } = await import('../src/ws.ts');
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, r));
  const w = attachWs(server, t.db, '/ws', 40);
  try {
    const ws = new WebSocket(`ws://localhost:${(server.address() as any).port}/ws`, { headers: { authorization: `Bearer ${ana}` } });
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    await new Promise((r, j) => { ws.once('ping', r); setTimeout(() => j(new Error('no ping')), 2000); });
    ws.close();
  } finally { w.close(); server.close(); }
});

test('ws terminates a client that stops answering pings; an upgrade after close gets 503', async () => {
  const { createServer } = await import('node:http');
  const { attachWs } = await import('../src/ws.ts');
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, r));
  const w = attachWs(server, t.db, '/ws', 40);
  const url = `ws://localhost:${(server.address() as any).port}/ws`;
  try {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${ana}` }, autoPong: false });
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    await new Promise((r, j) => { ws.once('close', r); setTimeout(() => j(new Error('not terminated')), 2000); });
    w.close();
    const late = new WebSocket(url, { headers: { authorization: `Bearer ${ana}` } });
    await assert.rejects(new Promise((r, j) => { late.once('open', r); late.once('unexpected-response', (_q, res) => j(new Error(`status ${res.statusCode}`))); late.once('error', j); }), /status 503/);
  } finally { w.close(); server.close(); }
});

test('dismiss: a stale unanswered question leaves waiting and needsYou; repeat is harmless', async () => {
  const q = await send(bob, { to: 'person:ana', kind: 'question', body: 'ok?' });
  await backdate(q.id, 30);
  assert.equal((await overview()).waiting.length, 1);
  const r = await post(`/messages/${q.short}/dismiss`, {}, ana);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, closed: true, dropped: 0, notified: false });
  const o = await overview();
  assert.deepEqual(o.waiting, []);
  assert.deepEqual(o.needsYou, []);
  const again = await post(`/messages/${q.id}/dismiss`, {}, ana);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true, closed: false, dropped: 0, notified: false });
});

test('dismiss: drops a pending agent delivery so claim no longer returns it; people deliveries stay', async () => {
  const m = (await (await post('/machines', { name: 'm2' }, ana)).json()) as any;
  await post('/agents', { task: '#9', machineId: m.id, terminal: 't9', harness: 'codex' }, ana);
  const s = await send(bob, { to: 'task:#9', kind: 'status', body: 'hello' });
  await backdate(s.id, 20);
  assert.equal((await overview()).waiting.length, 1);
  const r = await post(`/messages/${s.short}/dismiss`, {}, ana);
  assert.deepEqual(await r.json(), { ok: true, closed: false, dropped: 1, notified: false });
  assert.deepEqual((await overview()).waiting, []);
  const ids = (await t.db.query('SELECT id FROM deliveries WHERE message_id = $1', [s.id])).rows.map((x: any) => x.id);
  const c = await post('/deliveries/claim', { ids }, m.token);
  assert.deepEqual(((await c.json()) as any).claimed, []);
  // a delivery to a person is left pending
  const q = await send(bob, { to: 'person:ana', kind: 'question', body: 'x' });
  await post(`/messages/${q.id}/dismiss`, {}, ana);
  const st = (await t.db.query("SELECT state FROM deliveries WHERE message_id = $1 AND recipient_login = 'ana'", [q.id])).rows[0];
  assert.equal(st.state, 'pending');
});

test('dismiss: an agent gets 403 on another\'s question and may close its own (telling nobody); unknown message 404', async () => {
  const reg = (await (await post('/agents', { task: '#1', machineId, terminal: 't1', harness: 'codex' }, ana)).json()) as any;
  const q = await send(bob, { to: 'person:ana', kind: 'question', body: 'ok?' });
  assert.equal((await post(`/messages/${q.id}/dismiss`, {}, reg.token)).status, 403);
  const mine = await send(reg.token, { kind: 'question', body: 'mine?' });
  const own = await post(`/messages/${mine.short}/dismiss`, {}, reg.token);
  assert.equal(own.status, 200);
  assert.deepEqual(await own.json(), { ok: true, closed: true, dropped: 0, notified: false });
  assert.deepEqual((await overview()).needsYou.map((m: any) => m.id), [q.id]);
  assert.equal((await post('/messages/00000000-0000-4000-8000-000000000000/dismiss', {}, ana)).status, 404);
  assert.equal((await post('/messages/zzzz/dismiss', {}, ana)).status, 404);
});

test('dismiss by a person tells the asking agent once with a reply; notify:false and a person asker tell nobody', async () => {
  const reg = (await (await post('/agents', { task: '#4', machineId, terminal: 't4', harness: 'codex' }, ana)).json()) as any;
  const q = await send(reg.token, { kind: 'question', body: 'which db?' });
  const r = await post(`/messages/${q.short}/dismiss`, {}, ana);
  assert.deepEqual(await r.json(), { ok: true, closed: true, dropped: 0, notified: true });
  const notes = (await t.db.query("SELECT * FROM messages WHERE kind = 'reply'")).rows;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].reply_to, q.id);
  assert.equal(notes[0].sender_login, 'ana');
  assert.equal(notes[0].sender_agent_id, null);
  assert.match(notes[0].body, /no reply will come through intercom/);
  const dels = (await t.db.query('SELECT * FROM deliveries WHERE message_id = $1', [notes[0].id])).rows;
  assert.equal(dels.length, 1);
  assert.equal(dels[0].recipient_agent_id, reg.id);
  assert.equal(dels[0].state, 'pending');
  assert.equal(dels[0].recipient_login, null);
  // the agent's inbox has it
  const ib = (await (await api('/inbox', {}, reg.token)).json()) as any;
  assert.deepEqual(ib.items.map((i: any) => i.msg.id), [notes[0].id]);
  // a second dismiss creates nothing
  assert.deepEqual(await (await post(`/messages/${q.short}/dismiss`, {}, ana)).json(), { ok: true, closed: false, dropped: 0, notified: false });
  assert.equal((await t.db.query("SELECT 1 FROM messages WHERE kind = 'reply'")).rowCount, 1);
  // notify: false
  const q2 = await send(reg.token, { kind: 'question', body: 'again?' });
  assert.deepEqual(await (await post(`/messages/${q2.short}/dismiss`, { notify: false }, ana)).json(), { ok: true, closed: true, dropped: 0, notified: false });
  assert.equal((await t.db.query("SELECT 1 FROM messages WHERE kind = 'reply'")).rowCount, 1);
  // a person's question: nobody is told
  const q3 = await send(bob, { to: 'person:ana', kind: 'question', body: 'yours?' });
  assert.equal(((await (await post(`/messages/${q3.short}/dismiss`, {}, ana)).json()) as any).notified, false);
});

test('waitingOnOthers lists the open questions and requests ana or ana\'s agents asked others, until answered or dismissed', async () => {
  const q = await send(ana, { to: 'person:bob', kind: 'question', body: 'ok?' });
  const r = await send(ana, { to: 'person:bob', kind: 'request', subkind: 'review', body: 'pls' });
  await send(ana, { to: 'person:bob', kind: 'status', body: 'fyi' });
  await send(bob, { to: 'person:ana', kind: 'question', body: 'yours?' });
  const reg = (await (await post('/agents', { task: '#1', machineId, terminal: 't1', harness: 'codex' }, ana)).json()) as any;
  await send(reg.token, { kind: 'question', body: 'from my agent' }); // ana's agent asks ana: needs ana, not waiting on others
  const aq = await send(reg.token, { to: 'person:bob', kind: 'question', body: 'agent asks bob' }); // ana's agent asks bob
  assert.deepEqual((await overview()).waitingOnOthers.map((m: any) => m.id), [q.id, r.id, aq.id]);
  await send(bob, { kind: 'reply', replyTo: aq.id, body: 'sure' });
  assert.deepEqual((await overview(bob)).waitingOnOthers.map((m: any) => m.body), ['yours?']);
  await send(bob, { kind: 'reply', replyTo: q.id, body: 'yes' });
  assert.deepEqual((await overview()).waitingOnOthers.map((m: any) => m.id), [r.id]);
  assert.equal((await post(`/messages/${r.id}/dismiss`, {}, ana)).status, 200);
  assert.deepEqual((await overview()).waitingOnOthers, []);
});
