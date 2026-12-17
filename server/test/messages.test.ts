import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let ana: string, bob: string, carl: string, machineId: string, machineTok: string;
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
const send = (token: string, body: Record<string, unknown>) => post('/messages', { clientId: `c${++n}`, ...body }, token);
const regAgent = async (owner: string, task: string, terminal: string, harness = 'codex') => {
  const j = (await (await post('/agents', { task, machineId, terminal, harness }, owner)).json()) as any;
  return { id: j.id as string, token: j.token as string };
};
const dels = async (messageId: string) =>
  (await t.db.query('SELECT * FROM deliveries WHERE message_id = $1', [messageId])).rows;

before(async () => {
  t = await startTestApp({ defaultRepo: 'acme/api' });
  ana = await login('ana'); bob = await login('bob'); carl = await login('carl');
  const m = (await (await post('/machines', { name: 'jm-laptop' }, ana)).json()) as any;
  machineId = m.id; machineTok = m.token;
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await t.db.query('DELETE FROM deliveries');
  await t.db.query('DELETE FROM messages');
  await t.db.query('DELETE FROM agents'); // cascades to agent tokens
  await t.db.query('DELETE FROM tasks');
});

test('agent question without to goes to its owner with task set', async () => {
  const ag = await regAgent(ana, '#142', 't7');
  const r = await send(ag.token, { kind: 'question', body: 'which db?' });
  assert.equal(r.status, 201);
  const m = (await r.json()) as any;
  assert.equal(m.to, 'person:ana');
  assert.equal(m.task, '#142');
  assert.equal(m.from.kind, 'agent');
  assert.equal(m.from.label, "ana's agent on #142 (codex, jm-laptop/t7)");
  assert.equal(m.short, m.id.replace(/-/g, '').slice(0, 8));
  const d = await dels(m.id);
  assert.equal(d.length, 1);
  assert.equal(d[0].recipient_login, 'ana');
});

test('agent message with a blank to is refused, not sent to its owner', async () => {
  const ag = await regAgent(ana, '#142', 't7');
  for (const to of ['', '  ']) {
    const r = await send(ag.token, { to, kind: 'status', body: 'hello' });
    assert.equal(r.status, 400);
    assert.match(((await r.json()) as any).error.message, /to is required/);
  }
  const blankQuestion = await send(ag.token, { to: ' ', kind: 'question', body: 'which db?' });
  assert.equal(blankQuestion.status, 400);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 0);
});

test('task message reaches both active agents and both watchers', async () => {
  const a1 = await regAgent(ana, '#142', 't1');
  const a2 = await regAgent(bob, '#142', 't2', 'claude-code');
  const m = (await (await send(carl, { to: 'task:#142', kind: 'request', subkind: 'review', body: 'pls' })).json()) as any;
  assert.equal(m.to, 'task:#142');
  assert.equal(m.task, '#142');
  const d = await dels(m.id);
  assert.deepEqual(d.filter((x) => x.recipient_agent_id).map((x) => x.recipient_agent_id).sort(), [a1.id, a2.id].sort());
  assert.deepEqual(d.filter((x) => x.recipient_login).map((x) => x.recipient_login).sort(), ['ana', 'bob']);
  assert.ok(d.every((x) => x.state === 'pending'));
});

test('person sender is not a watcher recipient of their own message', async () => {
  await regAgent(ana, '#142', 't1');
  const m = (await (await send(ana, { to: 'task:#142', kind: 'status', body: 'x' })).json()) as any;
  const d = await dels(m.id);
  assert.equal(d.filter((x) => x.recipient_login).length, 0);
  assert.equal(d.filter((x) => x.recipient_agent_id).length, 1);
});

test('agent sender is excluded from its own task broadcast', async () => {
  const a1 = await regAgent(ana, '#142', 't1');
  const a2 = await regAgent(bob, '#142', 't2');
  const m = (await (await send(a1.token, { to: 'task:#142', kind: 'status', body: 'x' })).json()) as any;
  const d = await dels(m.id);
  assert.deepEqual(d.filter((x) => x.recipient_agent_id).map((x) => x.recipient_agent_id), [a2.id]);
});

test('task message with no active agent is unbound; register binds unbound task deliveries', async () => {
  const old = await regAgent(ana, '#142', 't1');
  await api(`/agents/${old.id}`, { method: 'DELETE' }, old.token);
  const m = (await (await send(carl, { to: 'task:#142', kind: 'question', body: 'anyone?' })).json()) as any;
  let d = (await dels(m.id)).filter((x) => x.recipient_task);
  assert.equal(d.length, 1);
  assert.equal(d[0].recipient_agent_id, null);
  assert.equal(d[0].recipient_task, 'acme/api#142');
  const fresh = await regAgent(bob, '#142', 't9');
  d = (await dels(m.id)).filter((x) => x.recipient_task);
  assert.equal(d[0].recipient_agent_id, fresh.id);
});

test('all status reaches persons only; all question also reaches active agents', async () => {
  const ag = await regAgent(ana, '#142', 't1');
  const s = (await (await send(bob, { to: 'all', kind: 'status', body: 'hi' })).json()) as any;
  let d = await dels(s.id);
  assert.deepEqual(d.map((x) => x.recipient_login).sort(), ['ana', 'carl']);
  assert.ok(d.every((x) => !x.recipient_agent_id));
  const q = (await (await send(bob, { to: 'all', kind: 'question', body: 'who?' })).json()) as any;
  d = await dels(q.id);
  assert.deepEqual(d.filter((x) => x.recipient_login).map((x) => x.recipient_login).sort(), ['ana', 'carl']);
  assert.deepEqual(d.filter((x) => x.recipient_agent_id).map((x) => x.recipient_agent_id), [ag.id]);
});

test('to person:unknown is 404; person:bob delivers to bob', async () => {
  assert.equal((await send(ana, { to: 'person:nobody', kind: 'status', body: 'x' })).status, 404);
  const m = (await (await send(ana, { to: 'person:bob', kind: 'question', body: 'x' })).json()) as any;
  assert.deepEqual((await dels(m.id)).map((x) => x.recipient_login), ['bob']);
});

test('reply closes open question; second reply does not change closedBy', async () => {
  const ag = await regAgent(ana, '#142', 't1');
  const q = (await (await send(ag.token, { kind: 'question', body: 'q?' })).json()) as any;
  const r1 = await send(ana, { kind: 'reply', replyTo: q.id, body: 'a' });
  assert.equal(r1.status, 201);
  const m1 = (await r1.json()) as any;
  assert.equal(m1.to, 'task:#142');
  assert.equal(m1.task, '#142');
  assert.equal(m1.replyTo, q.id);
  const d = await dels(m1.id);
  assert.deepEqual(d.map((x) => x.recipient_agent_id), [ag.id]);
  await send(bob, { kind: 'reply', replyTo: q.id, body: 'b' });
  const got = (await (await api(`/messages/${q.short}`, {}, ana)).json()) as any;
  assert.equal(got.closedBy, 'ana');
  assert.ok(got.closedAt);
});

test('reply to a person goes to that person; reply requires replyTo', async () => {
  const q = (await (await send(ana, { to: 'person:bob', kind: 'question', body: 'q' })).json()) as any;
  const r = (await (await send(bob, { kind: 'reply', replyTo: q.id, body: 'a' })).json()) as any;
  assert.equal(r.to, 'person:ana');
  assert.deepEqual((await dels(r.id)).map((x) => x.recipient_login), ['ana']);
  assert.equal((await send(bob, { kind: 'reply', body: 'a' })).status, 400);
});

test('reply to agent that is gone becomes unbound on the question\'s task', async () => {
  const ag = await regAgent(ana, '#142', 't1');
  const q = (await (await send(ag.token, { kind: 'question', body: 'q?' })).json()) as any;
  await api(`/agents/${ag.id}`, { method: 'DELETE' }, ag.token);
  const r = (await (await send(ana, { kind: 'reply', replyTo: q.id, body: 'a' })).json()) as any;
  const d = await dels(r.id);
  assert.equal(d.length, 1);
  assert.equal(d[0].recipient_agent_id, null);
  assert.equal(d[0].recipient_task, 'acme/api#142');
  const fresh = await regAgent(bob, '#142', 't2');
  assert.equal((await dels(r.id))[0].recipient_agent_id, fresh.id);
});

test('same clientId returns existing message', async () => {
  await regAgent(ana, '#142', 't1');
  const body = { clientId: 'dup-1', to: 'task:#142', kind: 'status', body: 'x' };
  const r1 = await post('/messages', body, bob);
  const r2 = await post('/messages', body, bob);
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 200);
  const [m1, m2] = [(await r1.json()) as any, (await r2.json()) as any];
  assert.equal(m1.id, m2.id);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 1);
  assert.equal((await dels(m1.id)).length, 2);
  // another sender may reuse the clientId
  assert.equal((await post('/messages', body, carl)).status, 201);
});

test('concurrent sends with same clientId create one message', async () => {
  await regAgent(ana, '#142', 't1');
  const body = { clientId: 'race', to: 'task:#142', kind: 'status', body: 'x' };
  const rs = await Promise.all(Array.from({ length: 8 }, () => post('/messages', body, bob)));
  assert.equal(rs.filter((r) => r.status === 201).length, 1);
  assert.equal(rs.filter((r) => r.status === 200).length, 7);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 1);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM deliveries')).rows[0].n, 2);
});

test('GET /messages/<short> resolves; 4-char prefix shared by two messages -> 409 ambiguous', async () => {
  const m = (await (await send(ana, { to: 'person:bob', kind: 'status', body: 'x' })).json()) as any;
  const got = await api(`/messages/${m.short}`, {}, bob);
  assert.equal(got.status, 200);
  assert.equal(((await got.json()) as any).id, m.id);
  assert.equal((await api(`/messages/${m.id}`, {}, ana)).status, 200);
  assert.equal((await api('/messages/deadbeef', {}, ana)).status, 404);
  await t.db.query(
    `INSERT INTO messages(id, client_id, sender_login, to_addr, kind, body) VALUES
     ('aaaa0000-0000-4000-8000-000000000001','x1','ana','person:bob','status','a'),
     ('aaaa0000-0000-4000-8000-000000000002','x2','ana','person:bob','status','b')`);
  const amb = await api('/messages/aaaa', {}, ana);
  assert.equal(amb.status, 409);
  assert.equal(((await amb.json()) as any).error.code, 'ambiguous');
  assert.equal((await api('/messages/aaaa0000', {}, ana)).status, 409);
  assert.equal((await api('/messages/aaaa0000-0000-4000-8000-000000000002', {}, ana)).status, 200);
});

test('validation: body, kind/subkind, clientId', async () => {
  assert.equal((await send(ana, { to: 'all', kind: 'status', body: 'x'.repeat(20001) })).status, 400);
  assert.equal((await send(ana, { to: 'all', kind: 'status', body: 'x'.repeat(20000) })).status, 201);
  assert.equal((await send(ana, { to: 'all', kind: 'status', body: '  ' })).status, 400);
  assert.equal((await send(ana, { to: 'all', kind: 'request', subkind: 'deploy', body: 'x' })).status, 400);
  assert.equal((await send(ana, { to: 'all', kind: 'question', subkind: 'review', body: 'x' })).status, 400);
  assert.equal((await send(ana, { to: 'all', kind: 'status', subkind: 'done', body: 'x' })).status, 201);
  assert.equal((await send(ana, { to: 'all', kind: 'shout', body: 'x' })).status, 400);
  assert.equal((await post('/messages', { to: 'all', kind: 'status', body: 'x' }, ana)).status, 400);
  assert.equal((await send(ana, { kind: 'status', body: 'x' })).status, 400); // person needs `to`
  // a blank `to` is refused with a clear error, never treated as "no recipient given"
  const blank = await send(ana, { to: '   ', kind: 'status', body: 'x' });
  assert.equal(blank.status, 400);
  assert.match(((await blank.json()) as any).error.message, /to is required/);
  assert.match(((await (await send(ana, { kind: 'status', body: 'x' })).json()) as any).error.message, /to is required/);
  assert.equal((await send(ana, { to: 'nowhere', kind: 'status', body: 'x' })).status, 400);
  assert.equal((await send(ana, { to: 'task:hello', kind: 'status', body: 'x' })).status, 400);
});

test('machine token cannot POST /messages (403 forbidden)', async () => {
  const r = await send(machineTok, { to: 'all', kind: 'status', body: 'x' });
  assert.equal(r.status, 403);
  assert.equal(((await r.json()) as any).error.code, 'forbidden');
  assert.equal((await send('', { to: 'all', kind: 'status', body: 'x' })).status, 401);
});

test('GET /messages lists newest first, person-only, filters by task', async () => {
  const ag = await regAgent(ana, '#142', 't1');
  await send(ana, { to: 'task:#142', kind: 'status', body: 'one' });
  await send(ana, { to: 'person:bob', kind: 'status', body: 'two' });
  const l = (await (await api('/messages?task=%23142', {}, bob)).json()) as any;
  assert.deepEqual(l.messages.map((m: any) => m.body), ['one']);
  const all = (await (await api('/messages?limit=1', {}, bob)).json()) as any;
  assert.deepEqual(all.messages.map((m: any) => m.body), ['two']);
  assert.equal((await api('/messages', {}, ag.token)).status, 403);
  assert.equal((await api('/messages', {}, machineTok)).status, 403);
  assert.equal((await api('/messages/aaaa', {}, machineTok)).status, 403);
});

test('two agents on a task both go gone: new agent gets exactly one delivery for the message', async () => {
  const a1 = await regAgent(ana, '#142', 't1');
  const a2 = await regAgent(bob, '#142', 't2');
  const m = (await (await send(carl, { to: 'task:#142', kind: 'question', body: 'q' })).json()) as any;
  await api(`/agents/${a1.id}`, { method: 'DELETE' }, a1.token);
  await api(`/agents/${a2.id}`, { method: 'DELETE' }, a2.token);
  const fresh = await regAgent(ana, '#142', 't3');
  const d = (await dels(m.id)).filter((x) => x.recipient_task);
  assert.equal(d.length, 1);
  assert.equal(d[0].recipient_agent_id, fresh.id);
});

test('reply to a gone agent goes to the oldest active agent on the task, not unbound', async () => {
  const ag = await regAgent(ana, '#142', 't1');
  const q = (await (await send(ag.token, { kind: 'question', body: 'q?' })).json()) as any;
  await api(`/agents/${ag.id}`, { method: 'DELETE' }, ag.token);
  const older = await regAgent(bob, '#142', 't2');
  await regAgent(carl, '#142', 't3');
  const r = (await (await send(ana, { kind: 'reply', replyTo: q.id, body: 'a' })).json()) as any;
  const d = (await dels(r.id)).filter((x) => x.recipient_task);
  assert.equal(d.length, 1);
  assert.equal(d[0].recipient_agent_id, older.id);
});

test('person:<login> is matched case-insensitively', async () => {
  const r = await send(ana, { to: 'person:BOB', kind: 'status', body: 'hi' });
  assert.equal(r.status, 201);
  const m = (await r.json()) as any;
  assert.equal(m.to, 'person:bob');
  assert.deepEqual((await dels(m.id)).map((x) => x.recipient_login), ['bob']);
});

test('from.machineId names the sending agent machine; null for people', async () => {
  const ag = await regAgent(ana, '#142', 't1');
  const m = (await (await send(ag.token, { kind: 'status', body: 's' })).json()) as any;
  assert.equal(m.from.machineId, machineId);
  const p = (await (await send(ana, { to: 'person:bob', kind: 'status', body: 's' })).json()) as any;
  assert.equal(p.from.machineId, null);
});

test('reply to a gone agent: to and the delivery both name the asker\'s task', async () => {
  const ag = await regAgent(ana, '#142', 't1');
  const q = (await (await send(ag.token, { kind: 'question', body: 'q?', task: '#150' })).json()) as any;
  await api(`/agents/${ag.id}`, { method: 'DELETE' }, ag.token);
  const r = (await (await send(ana, { kind: 'reply', replyTo: q.id, body: 'a' })).json()) as any;
  const d = (await dels(r.id)).filter((x) => x.recipient_task);
  assert.equal(r.to, 'task:#142');
  assert.deepEqual(d.map((x) => x.recipient_task), ['acme/api#142']);
});

test('GET /messages/<prefix> finds a message by any prefix length, 4 to 32 characters', async () => {
  const m = (await (await send(ana, { to: 'person:bob', kind: 'status', body: 'pfx' })).json()) as any;
  const hex = m.id.replace(/-/g, '');
  for (const len of [4, 5, 8, 12, 13, 20, 32]) {
    const got = (await (await api(`/messages/${hex.slice(0, len)}`, {}, bob)).json()) as any;
    assert.equal(got.id, m.id);
  }
});

test('GET /messages/<prefix> shared by two messages is 409; a longer prefix resolves', async () => {
  for (const [id, cid] of [['abcd0000-0000-4000-8000-000000000001', 'x1'], ['abcd1111-0000-4000-8000-000000000002', 'x2']]) {
    await t.db.query("INSERT INTO messages(id, client_id, sender_login, to_addr, kind, body) VALUES ($1, $2, 'ana', 'person:bob', 'status', 'p')", [id, cid]);
  }
  assert.equal((await api('/messages/abcd', {}, bob)).status, 409);
  assert.equal((await api('/messages/abcd0', {}, bob)).status, 200);
  assert.equal((await api('/messages/abcd2', {}, bob)).status, 404);
});

test('a question carries its options: stored trimmed, returned by POST, GET, overview and inbox', async () => {
  const ag = await regAgent(ana, '#142', 't7');
  const r = await send(ag.token, { kind: 'question', body: 'which db?', options: [' Postgres ', 'SQLite'] });
  assert.equal(r.status, 201);
  const m = (await r.json()) as any;
  assert.deepEqual(m.options, ['Postgres', 'SQLite']);
  const got = (await (await api(`/messages/${m.short}`, {}, ana)).json()) as any;
  assert.deepEqual(got.options, ['Postgres', 'SQLite']);
  const ov = (await (await api('/overview', {}, ana)).json()) as any;
  assert.deepEqual(ov.needsYou.find((x: any) => x.id === m.id).options, ['Postgres', 'SQLite']);
  const ib = (await (await api('/inbox', {}, ana)).json()) as any;
  assert.deepEqual(ib.items.find((i: any) => i.msg.id === m.id).msg.options, ['Postgres', 'SQLite']);
  // a request takes options too
  const rq = (await (await send(ag.token, { kind: 'request', subkind: 'verify', body: 'ok?', options: ['Yes', 'No'] })).json()) as any;
  assert.deepEqual(rq.options, ['Yes', 'No']);
});

test('a message without options has an empty list; an empty list is none', async () => {
  const ag = await regAgent(ana, '#142', 't7');
  const a = (await (await send(ag.token, { kind: 'question', body: 'q1' })).json()) as any;
  assert.deepEqual(a.options, []);
  const b = (await (await send(ag.token, { kind: 'question', body: 'q2', options: [] })).json()) as any;
  assert.deepEqual(b.options, []);
  assert.equal((await t.db.query('SELECT options FROM messages WHERE id = $1', [b.id])).rows[0].options, null);
  const s = (await (await send(ag.token, { kind: 'status', body: 'hi' })).json()) as any;
  assert.deepEqual(s.options, []);
});

test('options validation', async () => {
  const ag = await regAgent(ana, '#142', 't7');
  const bad = async (body: Record<string, unknown>, re: RegExp) => {
    const r = await send(ag.token, { kind: 'question', body: 'q', ...body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(((await r.json()) as any).error.message, re);
  };
  await bad({ options: 'A' }, /array/);
  await bad({ options: ['A', ''] }, /non-empty/);
  await bad({ options: ['A', '   '] }, /non-empty/);
  await bad({ options: ['A', 3] }, /non-empty string/);
  await bad({ options: Array.from({ length: 11 }, (_, i) => `o${i}`) }, /at most 10/);
  await bad({ options: ['x'.repeat(201)] }, /too long/);
  await bad({ options: ['A', ' A'] }, /twice/);
  await bad({ kind: 'status', options: ['A'] }, /question or a request/);
  const ok = await send(ag.token, { kind: 'question', body: 'q', options: Array.from({ length: 10 }, (_, i) => 'x'.repeat(199) + i) });
  assert.equal(ok.status, 201);
});

test('a reply to a question with options closes it like any reply', async () => {
  const ag = await regAgent(ana, '#142', 't7');
  const q = (await (await send(ag.token, { kind: 'question', body: 'which db?', options: ['Postgres', 'SQLite'] })).json()) as any;
  const r = await send(ana, { kind: 'reply', replyTo: q.id, body: 'Postgres' });
  assert.equal(r.status, 201);
  const got = (await (await api(`/messages/${q.short}`, {}, ana)).json()) as any;
  assert.ok(got.closedAt);
  assert.equal(got.closedBy, 'ana');
});

test('a person replying marks their own pending delivery of the message read; others stay pending', async () => {
  // a status to ana and bob (all): ana replies, her delivery is read, bob's stays pending
  const s = (await (await send(carl, { to: 'all', kind: 'status', body: 'fyi' })).json()) as any;
  assert.equal((await send(ana, { kind: 'reply', replyTo: s.id, body: 'thanks' })).status, 201);
  const byLogin = Object.fromEntries((await dels(s.id)).map((d: any) => [d.recipient_login, d.state]));
  assert.deepEqual(byLogin, { ana: 'read', bob: 'pending' });
  // a reply to ana: answering it marks it read too
  const r = (await (await send(ana, { to: 'person:bob', kind: 'status', body: 'done?' })).json()) as any;
  const rep = (await (await send(bob, { kind: 'reply', replyTo: r.id, body: 'yes, done' })).json()) as any;
  assert.deepEqual((await dels(rep.id)).map((d: any) => [d.recipient_login, d.state]), [['ana', 'pending']]);
  await send(ana, { kind: 'reply', replyTo: rep.id, body: 'ok' });
  assert.deepEqual((await dels(rep.id)).map((d: any) => [d.recipient_login, d.state]), [['ana', 'read']]);
  // a question to ana still closes when she replies
  const q = (await (await send(bob, { to: 'person:ana', kind: 'question', body: 'ok?' })).json()) as any;
  await send(ana, { kind: 'reply', replyTo: q.id, body: 'yes' });
  assert.ok((await t.db.query('SELECT closed_at FROM messages WHERE id = $1', [q.id])).rows[0].closed_at);
  assert.deepEqual((await dels(q.id)).map((d: any) => [d.recipient_login, d.state]), [['ana', 'read']]);
});

test('an agent replying marks no delivery read', async () => {
  const ag = await regAgent(ana, '#7', 't7');
  const s = (await (await send(bob, { to: 'task:#7', kind: 'status', body: 'hello' })).json()) as any;
  const before = (await dels(s.id)).map((d: any) => d.state).sort();
  assert.equal((await send(ag.token, { kind: 'reply', replyTo: s.id, body: 'hi' })).status, 201);
  assert.deepEqual((await dels(s.id)).map((d: any) => d.state).sort(), before);
});
