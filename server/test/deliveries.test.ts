import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.ts';
import { sweepOnce } from '../src/sweep.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let ana: string, bob: string, machineId: string, machineTok: string, otherMachineId: string, otherMachineTok: string;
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
const regAgent = async (owner: string, task: string, terminal: string, mid = machineId) => {
  const j = (await (await post('/agents', { task, machineId: mid, terminal, harness: 'codex' }, owner)).json()) as any;
  return { id: j.id as string, token: j.token as string };
};
const report = async (seen: unknown[], gone: string[] = [], mid = machineId, tok = machineTok) =>
  post(`/machines/${mid}/report`, { seen, gone }, tok);
const reportItems = async (agentId: string, status = 'idle') => {
  const r = await report([{ agentId, status }]);
  assert.equal(r.status, 200);
  const j = (await r.json()) as any;
  return (j.deliveries.find((d: any) => d.agentId === agentId)?.items ?? []) as any[];
};
const claim = async (ids: string[], tok = machineTok) => ((await (await post('/deliveries/claim', { ids }, tok)).json()) as any).claimed as string[];

before(async () => {
  t = await startTestApp({ defaultRepo: 'acme/api' });
  ana = await login('ana'); bob = await login('bob');
  const m = (await (await post('/machines', { name: 'jm-laptop' }, ana)).json()) as any;
  machineId = m.id; machineTok = m.token;
  const o = (await (await post('/machines', { name: 'other' }, ana)).json()) as any;
  otherMachineId = o.id; otherMachineTok = o.token;
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await t.db.query('DELETE FROM deliveries');
  await t.db.query('DELETE FROM messages');
  await t.db.query('DELETE FROM agents');
  await t.db.query('DELETE FROM tasks');
});

test('report returns idle agent pending items oldest first; working agent items are withheld', async () => {
  const a1 = await regAgent(ana, '#1', 't1');
  const a2 = await regAgent(ana, '#2', 't2');
  const m1 = await send(bob, { to: 'task:#1', kind: 'status', body: 'first' });
  const m2 = await send(bob, { to: 'task:#1', kind: 'status', body: 'second' });
  await send(bob, { to: 'task:#2', kind: 'status', body: 'other' });
  const r = await report([{ agentId: a1.id, status: 'idle' }, { agentId: a2.id, status: 'working' }]);
  const j = (await r.json()) as any;
  assert.equal(j.deliveries.length, 1);
  assert.equal(j.deliveries[0].agentId, a1.id);
  assert.equal(j.deliveries[0].terminal, 't1');
  assert.deepEqual(j.deliveries[0].items.map((i: any) => i.msg.id), [m1.id, m2.id]);
  assert.equal(j.deliveries[0].items[0].inReplyTo, null);
  assert.ok(j.deliveries[0].items[0].deliveryId);
});

test('report fills inReplyTo for replies', async () => {
  const ag = await regAgent(ana, '#1', 't1');
  const q = (await (await post('/messages', { clientId: 'q', kind: 'question', body: 'redis?' }, ag.token)).json()) as any;
  await post('/messages', { clientId: 'r', kind: 'reply', replyTo: q.id, to: 'task:#1', body: 'yes' }, bob);
  const items = await reportItems(ag.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].msg.kind, 'reply');
  assert.equal(items[0].inReplyTo.id, q.id);
  assert.equal(items[0].inReplyTo.body, 'redis?');
});

test('report updates last_seen_at only for seen agents', async () => {
  const a1 = await regAgent(ana, '#1', 't1');
  const a2 = await regAgent(ana, '#2', 't2');
  await t.db.query("UPDATE agents SET last_seen_at = now() - interval '5 minutes'");
  await report([{ agentId: a1.id, status: 'working' }]);
  const r = await t.db.query('SELECT id, last_seen_at > now() - interval \'1 minute\' AS fresh FROM agents');
  const fresh = new Map(r.rows.map((x: any) => [x.id, x.fresh]));
  assert.equal(fresh.get(a1.id), true);
  assert.equal(fresh.get(a2.id), false);
});

test('claimed items are not returned again until lease expires', async () => {
  const ag = await regAgent(ana, '#1', 't1');
  await send(bob, { to: 'task:#1', kind: 'status', body: 'hi' });
  const [item] = await reportItems(ag.id);
  assert.deepEqual(await claim([item.deliveryId]), [item.deliveryId]);
  assert.equal((await reportItems(ag.id)).length, 0);
  await t.db.query("UPDATE deliveries SET claimed_until = now() - interval '1 second'");
  assert.equal((await reportItems(ag.id)).length, 1);
});

test('concurrent claim: only one succeeds', async () => {
  const ag = await regAgent(ana, '#1', 't1');
  for (let i = 0; i < 5; i++) await send(bob, { to: 'task:#1', kind: 'status', body: `m${i}` });
  const ids = (await reportItems(ag.id)).map((i) => i.deliveryId);
  assert.equal(ids.length, 5);
  const res = await Promise.all([claim(ids), claim(ids), claim(ids)]);
  const all = res.flat();
  assert.equal(all.length, 5);
  assert.deepEqual(new Set(all), new Set(ids));
});

test('ack sets delivered; acked items never returned by report', async () => {
  const ag = await regAgent(ana, '#1', 't1');
  await send(bob, { to: 'task:#1', kind: 'status', body: 'hi' });
  const [item] = await reportItems(ag.id);
  await claim([item.deliveryId]);
  assert.equal((await post('/deliveries/ack', { ids: [item.deliveryId] }, machineTok)).status, 204);
  const row = (await t.db.query('SELECT state, delivered_at FROM deliveries WHERE id = $1', [item.deliveryId])).rows[0];
  assert.equal(row.state, 'delivered');
  assert.ok(row.delivered_at);
  await t.db.query("UPDATE deliveries SET claimed_until = now() - interval '1 second'");
  assert.equal((await reportItems(ag.id)).length, 0);
});

test('ack ignores deliveries that were never claimed', async () => {
  const ag = await regAgent(ana, '#1', 't1');
  await send(bob, { to: 'task:#1', kind: 'status', body: 'hi' });
  const [item] = await reportItems(ag.id);
  await post('/deliveries/ack', { ids: [item.deliveryId] }, machineTok);
  const row = (await t.db.query('SELECT state FROM deliveries WHERE id = $1', [item.deliveryId])).rows[0];
  assert.equal(row.state, 'pending');
});

test('release makes items claimable immediately', async () => {
  const ag = await regAgent(ana, '#1', 't1');
  await send(bob, { to: 'task:#1', kind: 'status', body: 'hi' });
  const [item] = await reportItems(ag.id);
  await claim([item.deliveryId]);
  assert.deepEqual(await claim([item.deliveryId]), []);
  assert.equal((await post('/deliveries/release', { ids: [item.deliveryId] }, machineTok)).status, 204);
  assert.equal((await reportItems(ag.id)).length, 1);
  assert.deepEqual(await claim([item.deliveryId]), [item.deliveryId]);
});

test('machine cannot claim, ack or release deliveries of another machine agent', async () => {
  const ag = await regAgent(ana, '#1', 't1');
  await send(bob, { to: 'task:#1', kind: 'status', body: 'hi' });
  const [item] = await reportItems(ag.id);
  assert.deepEqual(await claim([item.deliveryId], otherMachineTok), []);
  await claim([item.deliveryId]);
  await post('/deliveries/ack', { ids: [item.deliveryId] }, otherMachineTok);
  await post('/deliveries/release', { ids: [item.deliveryId] }, otherMachineTok);
  const row = (await t.db.query('SELECT state, claimed_until FROM deliveries WHERE id = $1', [item.deliveryId])).rows[0];
  assert.equal(row.state, 'pending');
  assert.ok(row.claimed_until);
});

test('machine routes check the token machine id and kind', async () => {
  assert.equal((await report([], [], otherMachineId, machineTok)).status, 403);
  assert.equal((await api(`/machines/${machineId}/agents`, {}, otherMachineTok)).status, 403);
  assert.equal((await api(`/machines/${machineId}/agents`, {}, ana)).status, 403);
  assert.equal((await post('/deliveries/claim', { ids: [] }, ana)).status, 403);
  assert.equal((await post('/deliveries/read', { ids: [] }, machineTok)).status, 403);
  assert.equal((await api('/inbox', {}, machineTok)).status, 403);
  assert.equal((await api(`/machines/${machineId}/agents`)).status, 401);
});

test('report 403s on seen or gone agents of another machine and changes nothing', async () => {
  const foreign = await regAgent(ana, '#9', 't9', otherMachineId);
  const mine = await regAgent(ana, '#1', 't1');
  assert.equal((await report([{ agentId: foreign.id, status: 'idle' }])).status, 403);
  assert.equal((await report([], [foreign.id])).status, 403);
  assert.equal((await report([{ agentId: mine.id, status: 'idle' }], [foreign.id])).status, 403);
  const st = (await t.db.query('SELECT state FROM agents WHERE id = $1', [foreign.id])).rows[0].state;
  assert.equal(st, 'active');
  assert.equal((await report([{ agentId: 'nope', status: 'idle' }])).status, 400);
});

test('machine agents lists active agents with terminal', async () => {
  const a1 = await regAgent(ana, '#1', 't1');
  const a2 = await regAgent(ana, '#2', 't2');
  await regAgent(ana, '#3', 't3', otherMachineId);
  await post('/machines/' + machineId + '/report', { seen: [], gone: [a2.id] }, machineTok);
  const j = (await (await api(`/machines/${machineId}/agents`, {}, machineTok)).json()) as any;
  assert.deepEqual(j.agents, [{ id: a1.id, terminal: 't1', harness: 'codex' }]);
});

test('gone agent pending deliveries become unbound (report gone)', async () => {
  const ag = await regAgent(ana, '#1', 't1');
  const m = await send(bob, { to: 'task:#1', kind: 'status', body: 'hi' });
  await report([], [ag.id]);
  const rows = (await t.db.query('SELECT recipient_agent_id, recipient_task FROM deliveries WHERE message_id = $1 AND recipient_task IS NOT NULL', [m.id])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recipient_agent_id, null);
  const next = await regAgent(ana, '#1', 't2');
  assert.equal((await reportItems(next.id)).length, 1);
});

test('gone agent pending deliveries become unbound (sweepOnce)', async () => {
  const stale = await regAgent(ana, '#1', 't1');
  const fresh = await regAgent(ana, '#2', 't2');
  const m = await send(bob, { to: 'task:#1', kind: 'status', body: 'hi' });
  await t.db.query("UPDATE agents SET last_seen_at = now() - interval '11 minutes' WHERE id = $1", [stale.id]);
  await sweepOnce(t.db, t.config);
  const rows = (await t.db.query('SELECT state, id FROM agents')).rows;
  assert.equal(rows.find((r: any) => r.id === stale.id).state, 'gone');
  assert.equal(rows.find((r: any) => r.id === fresh.id).state, 'active');
  const d = (await t.db.query('SELECT recipient_agent_id FROM deliveries WHERE message_id = $1', [m.id])).rows;
  assert.ok(d.every((x: any) => x.recipient_agent_id === null));
});

test('person inbox lists pending; read removes them', async () => {
  const m1 = await send(bob, { to: 'person:ana', kind: 'question', body: 'a?' });
  const m2 = await send(bob, { to: 'person:ana', kind: 'status', body: 'b' });
  await send(ana, { to: 'person:bob', kind: 'status', body: 'not ana' });
  const j = (await (await api('/inbox', {}, ana)).json()) as any;
  assert.deepEqual(j.items.map((i: any) => i.msg.id), [m1.id, m2.id]);
  // bob cannot mark ana's delivery read
  assert.equal((await post('/deliveries/read', { ids: [j.items[0].deliveryId] }, bob)).status, 204);
  assert.equal(((await (await api('/inbox', {}, ana)).json()) as any).items.length, 2);
  assert.equal((await post('/deliveries/read', { ids: [j.items[0].deliveryId] }, ana)).status, 204);
  const j2 = (await (await api('/inbox', {}, ana)).json()) as any;
  assert.deepEqual(j2.items.map((i: any) => i.msg.id), [m2.id]);
});

test('agent inbox shows pending and delivered, read removes', async () => {
  const ag = await regAgent(ana, '#1', 't1');
  await send(bob, { to: 'task:#1', kind: 'status', body: 'one' });
  await send(bob, { to: 'task:#1', kind: 'status', body: 'two' });
  const items = await reportItems(ag.id);
  await claim([items[0].deliveryId]);
  await post('/deliveries/ack', { ids: [items[0].deliveryId] }, machineTok);
  const j = (await (await api('/inbox', {}, ag.token)).json()) as any;
  assert.equal(j.items.length, 2);
  await post('/deliveries/read', { ids: j.items.map((i: any) => i.deliveryId) }, ag.token);
  assert.equal(((await (await api('/inbox', {}, ag.token)).json()) as any).items.length, 0);
});

const claimedRow = async (terminal = 't1') => {
  const ag = await regAgent(ana, '#1', terminal);
  await send(bob, { to: 'task:#1', kind: 'status', body: 'hi' });
  const [item] = await reportItems(ag.id);
  assert.deepEqual(await claim([item.deliveryId]), [item.deliveryId]);
  return { ag, id: item.deliveryId as string };
};
const rowOf = async (id: string) => (await t.db.query('SELECT state, recipient_agent_id, claimed_until FROM deliveries WHERE id = $1', [id])).rows[0];

test('claim, agent gone, ack: delivered and never re-offered to a new agent', async () => {
  const { ag, id } = await claimedRow();
  await report([], [ag.id]);
  assert.equal((await rowOf(id)).recipient_agent_id, ag.id); // live lease keeps it bound
  const next = await regAgent(ana, '#1', 't1'); // same terminal re-registers
  assert.equal((await reportItems(next.id)).length, 0);
  await post('/deliveries/ack', { ids: [id] }, machineTok);
  assert.equal((await rowOf(id)).state, 'delivered');
  assert.equal((await reportItems(next.id)).length, 0);
  assert.equal((await t.db.query("SELECT 1 FROM deliveries WHERE state = 'pending' AND recipient_task IS NOT NULL")).rowCount, 0);
});

test('claim, agent gone, release: row unbound and next agent gets exactly one copy', async () => {
  const { ag, id } = await claimedRow();
  await report([], [ag.id]);
  await post('/deliveries/release', { ids: [id] }, machineTok);
  const row = await rowOf(id);
  assert.equal(row.recipient_agent_id, null);
  assert.equal(row.claimed_until, null);
  const next = await regAgent(ana, '#1', 't2');
  assert.equal((await reportItems(next.id)).length, 1);
});

test('claim, agent gone, lease expires, sweepOnce: row unbound', async () => {
  const { ag, id } = await claimedRow();
  await report([], [ag.id]);
  await sweepOnce(t.db, t.config);
  assert.equal((await rowOf(id)).recipient_agent_id, ag.id); // lease still live
  await t.db.query("UPDATE deliveries SET claimed_until = now() - interval '1 second'");
  await sweepOnce(t.db, t.config);
  assert.equal((await rowOf(id)).recipient_agent_id, null);
  const next = await regAgent(ana, '#1', 't2');
  assert.equal((await reportItems(next.id)).length, 1);
});

test('ack after the lease expired still marks delivered', async () => {
  const { id } = await claimedRow();
  await t.db.query("UPDATE deliveries SET claimed_until = now() - interval '1 minute'");
  await post('/deliveries/ack', { ids: [id] }, machineTok);
  assert.equal((await rowOf(id)).state, 'delivered');
});

const pendingOf = async (messageId: string) => (await t.db.query(
  "SELECT recipient_agent_id FROM deliveries WHERE message_id = $1 AND recipient_task IS NOT NULL AND state = 'pending'", [messageId])).rows;

test('gone agent: its deliveries move to the oldest active agent on the task, never a second copy', async () => {
  const a1 = await regAgent(ana, '#1', 't1');
  const a2 = await regAgent(bob, '#1', 't2');
  const a3 = await regAgent(bob, '#1', 't3');
  const both = await send(bob, { to: 'task:#1', kind: 'status', body: 'to everyone' });
  // a direct reply only a1 holds
  const q = await send(a1.token, { kind: 'question', body: 'q?' });
  const r = await send(ana, { kind: 'reply', replyTo: q.id, body: 'a' });
  assert.deepEqual((await pendingOf(r.id)).map((x: any) => x.recipient_agent_id), [a1.id]);
  await report([], [a1.id]);
  assert.deepEqual((await pendingOf(r.id)).map((x: any) => x.recipient_agent_id), [a2.id]);
  // a2 and a3 already held the broadcast: a1's copy is dropped, not moved
  assert.deepEqual((await pendingOf(both.id)).map((x: any) => x.recipient_agent_id).sort(), [a2.id, a3.id].sort());
});

test('released row of a gone agent moves to an active agent on the task', async () => {
  const { ag, id } = await claimedRow();
  const other = await regAgent(bob, '#1', 't2');
  await report([], [ag.id]);
  assert.equal((await rowOf(id)).recipient_agent_id, ag.id); // live lease
  await post('/deliveries/release', { ids: [id] }, machineTok);
  // other already got its own copy of that broadcast, so the released one is dropped
  const m = (await t.db.query('SELECT message_id FROM deliveries WHERE recipient_agent_id = $1', [other.id])).rows;
  assert.equal(m.length, 1);
  assert.deepEqual((await pendingOf(m[0].message_id)).map((x: any) => x.recipient_agent_id), [other.id]);
});

test('sweep: lapsed lease of a gone agent moves its direct reply to an active agent', async () => {
  const a1 = await regAgent(ana, '#1', 't1');
  const q = await send(a1.token, { kind: 'question', body: 'q?' });
  const r = await send(ana, { kind: 'reply', replyTo: q.id, body: 'a' });
  const [item] = await reportItems(a1.id);
  await claim([item.deliveryId]);
  await report([], [a1.id]);
  const a2 = await regAgent(bob, '#1', 't2');
  assert.equal((await rowOf(item.deliveryId)).recipient_agent_id, a1.id);
  await t.db.query("UPDATE deliveries SET claimed_until = now() - interval '1 second'");
  await sweepOnce(t.db, t.config);
  assert.deepEqual((await pendingOf(r.id)).map((x: any) => x.recipient_agent_id), [a2.id]);
});

test('a moved delivery never goes to the agent that sent the message', async () => {
  const a1 = await regAgent(ana, '#1', 't1');
  const a2 = await regAgent(bob, '#1', 't2');
  const m = await send(a2.token, { to: 'task:#1', kind: 'status', body: 'from a2' });
  await report([], [a1.id]);
  const rows = await pendingOf(m.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recipient_agent_id, null);
});

test("markGone dedupes only the gone agents' tasks; release of nothing touches nothing", async () => {
  // two unbound copies of one message on task #9, which no gone agent belongs to
  const m = await send(bob, { to: 'task:#9', kind: 'status', body: 'x' });
  await t.db.query("INSERT INTO deliveries(id, message_id, recipient_task) VALUES (gen_random_uuid(), $1, 'acme/api#9')", [m.id]);
  assert.equal((await pendingOf(m.id)).length, 2);
  const a1 = await regAgent(ana, '#1', 't1');
  await report([], [a1.id]);
  assert.equal((await pendingOf(m.id)).length, 2);
  // a release that matches no row does no dedup either
  await post('/deliveries/release', { ids: ['00000000-0000-4000-8000-000000000000'] }, machineTok);
  assert.equal((await pendingOf(m.id)).length, 2);
  // but a gone agent on #9 cleans up that task
  const a9 = await regAgent(ana, '#9', 't9');
  await report([], [a9.id]);
  assert.equal((await pendingOf(m.id)).length, 1);
});

test('a new agent never gets two copies of one message that waited unbound twice', async () => {
  const m = await send(bob, { to: 'task:#9', kind: 'status', body: 'x' });
  await t.db.query("INSERT INTO deliveries(id, message_id, recipient_task) VALUES (gen_random_uuid(), $1, 'acme/api#9')", [m.id]);
  assert.equal((await pendingOf(m.id)).length, 2);
  const a = await regAgent(ana, '#9', 't9');
  assert.deepEqual((await pendingOf(m.id)).map((x: any) => x.recipient_agent_id), [a.id]);
});
