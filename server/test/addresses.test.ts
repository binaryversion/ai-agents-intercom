import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.ts';
import { agentAddress, parseAgentAddress } from '../src/addresses.ts';
import { sweepOnce } from '../src/sweep.ts';

// Agent addresses (#169): @owner/machine/terminal and its short forms, agent:<id>, and the limits on agents
// messaging agents.

test('parseAgentAddress: every form, and what is not an agent address', () => {
  assert.deepEqual(parseAgentAddress('@ana/laptop/t3'), { kind: 'path', owner: 'ana', machine: 'laptop', sel: 't3', oneSegment: false });
  assert.deepEqual(parseAgentAddress('@laptop/issue-42'), { kind: 'path', owner: null, machine: 'laptop', sel: 'issue-42', oneSegment: false });
  assert.deepEqual(parseAgentAddress('@t3'), { kind: 'path', owner: null, machine: null, sel: 't3', oneSegment: true });
  assert.deepEqual(parseAgentAddress('agent:0123ABCD'), { kind: 'id', id: '0123abcd' });
  assert.deepEqual(parseAgentAddress('agent:01234567-89ab-cdef-0123-456789abcdef'), { kind: 'id', id: '01234567-89ab-cdef-0123-456789abcdef' });
  for (const s of ['all', 'person:ana', 'task:#1', '#1']) assert.equal(parseAgentAddress(s), null);
  for (const s of ['@', '@a/b/c/d', '@a//t3', '@-x', '@a b', 'agent:', 'agent:abc', 'agent:xyz12345', `@${'x'.repeat(65)}`]) {
    assert.throws(() => parseAgentAddress(s), /is not an agent address/, s);
  }
});

test('agentAddress: canonical form, agent:<id8> when a part cannot be written', () => {
  const id = '01234567-89ab-cdef-0123-456789abcdef';
  assert.equal(agentAddress('ana', 'laptop', 't3', id), '@ana/laptop/t3');
  assert.equal(agentAddress('ana', 'my laptop', 't3', id), 'agent:01234567');
  assert.equal(agentAddress(null, 'laptop', 't3', id), 'agent:01234567');
});

let t: Awaited<ReturnType<typeof startTestApp>>;
let ana: string, bob: string, laptop: { id: string; token: string }, m1: { id: string; token: string };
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
const machine = async (name: string, tok: string) => (await (await post('/machines', { name }, tok)).json()) as any;
let n = 0;
const send = (token: string, body: Record<string, unknown>) => post('/messages', { clientId: `c${++n}`, ...body }, token);
const sendJ = async (token: string, body: Record<string, unknown>) => {
  const r = await send(token, body);
  return { status: r.status, j: (await r.json()) as any };
};
const reg = async (owner: string, mid: string, task: string, terminal: string, harness = 'claude-code') => {
  const j = (await (await post('/agents', { task, machineId: mid, terminal, harness }, owner)).json()) as any;
  return { id: j.id as string, token: j.token as string };
};
const dels = async (messageId: string) =>
  (await t.db.query('SELECT * FROM deliveries WHERE message_id = $1 ORDER BY id', [messageId])).rows;

before(async () => {
  t = await startTestApp({ defaultRepo: 'acme/api' });
  ana = await login('ana'); bob = await login('bob');
  laptop = await machine('laptop', ana);
  m1 = await machine('m1', bob);
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await t.db.query('DELETE FROM deliveries');
  await t.db.query('DELETE FROM messages');
  await t.db.query('DELETE FROM agents');
  await t.db.query('DELETE FROM tasks');
  t.config.agentMsgsPerHour = 60;
  t.config.agentChainMax = 8;
});

test('full address: one delivery to that agent with its task; to, toAgent and from.address everywhere', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  const b = await reg(bob, m1.id, '#7', 't8', 'codex');
  const { status, j: m } = await sendJ(a.token, { to: '@bob/m1/t8', kind: 'question', body: 'is the API frozen?' });
  assert.equal(status, 201);
  assert.equal(m.to, '@bob/m1/t8');
  assert.equal(m.task, '#7', 'the context is the addressed agent\'s task');
  assert.deepEqual(m.toAgent, {
    agentId: b.id, login: 'bob', machine: 'm1', machineId: m1.id, terminal: 't8', harness: 'codex', task: '#7',
    address: '@bob/m1/t8', label: "bob's agent on #7 (codex, m1/t8)",
  });
  assert.equal(m.from.address, '@ana/laptop/t3');
  const d = await dels(m.id);
  assert.equal(d.length, 1, 'no person gets a copy');
  assert.equal(d[0].recipient_agent_id, b.id);
  assert.equal(d[0].recipient_task, 'acme/api#7');
  const stored = (await t.db.query('SELECT to_addr, to_agent_id FROM messages WHERE id = $1', [m.id])).rows[0];
  assert.deepEqual(stored, { to_addr: `agent:${b.id}`, to_agent_id: b.id });
  // GET, inbox, and a person's from.address
  const got = (await (await api(`/messages/${m.short}`, {}, ana)).json()) as any;
  assert.equal(got.to, '@bob/m1/t8'); assert.equal(got.toAgent.agentId, b.id);
  const inbox = (await (await api('/inbox', {}, b.token)).json()) as any;
  assert.equal(inbox.items.length, 1); assert.equal(inbox.items[0].msg.to, '@bob/m1/t8');
  const p = (await sendJ(ana, { to: 'all', kind: 'status', body: 'hi' })).j;
  assert.equal(p.from.address, '@ana'); assert.equal(p.toAgent, null);
  // the machine report hands it out on m1
  const rep = (await (await post(`/machines/${m1.id}/report`, { seen: [{ agentId: b.id, status: 'idle' }] }, m1.token)).json()) as any;
  assert.equal(rep.deliveries[0].items[0].msg.to, '@bob/m1/t8');
});

test('short forms: @machine/terminal, @terminal on the sender\'s machine, issue-N, adhoc-N, agent:<prefix>, case-insensitive', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  const a2 = await reg(ana, laptop.id, 'adhoc-7', 't4');
  const b = await reg(bob, m1.id, 'other/repo#5', 't3');
  const to = async (tok: string, addr: string, extra: Record<string, unknown> = {}) => {
    const r = await sendJ(tok, { to: addr, kind: 'status', body: 'x', ...extra });
    assert.equal(r.status, 201, `${addr}: ${JSON.stringify(r.j)}`);
    return r.j.toAgent.agentId;
  };
  assert.equal(await to(a.token, '@M1/T3'), b.id);
  assert.equal(await to(a2.token, '@t3'), a.id, 'one segment: the terminal on the sender\'s own machine');
  assert.equal(await to(a.token, '@issue-5'), b.id, 'issue-N: any repo, team-wide');
  assert.equal(await to(b.token, '@adhoc-7'), a2.id);
  assert.equal(await to(b.token, `agent:${a.id.slice(0, 8)}`), a.id);
  assert.equal(await to(b.token, `agent:${a.id}`), a.id);
  // a person: here (machine.json id) scopes a one-segment terminal; an agent's own machine wins over a here it sends
  assert.equal(await to(bob, '@t3', { here: m1.id }), b.id);
  assert.equal(await to(bob, '@t3', { here: laptop.id }), a.id);
  assert.equal(await to(a2.token, '@t3', { here: m1.id }), a.id);
});

test('a one-segment @login is that person, even when a terminal has that name', async () => {
  await reg(ana, laptop.id, '#42', 'bob');
  const { status, j } = await sendJ(ana, { to: '@BOB', kind: 'status', body: 'x' });
  assert.equal(status, 201);
  assert.equal(j.to, 'person:bob'); assert.equal(j.toAgent, null);
  assert.equal((await sendJ(ana, { to: '@laptop/bob', kind: 'status', body: 'x' })).j.to, '@ana/laptop/bob');
});

test('errors: unknown 404, several 409 with candidates, only the sender 400, gone agent 404', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  const b = await reg(bob, m1.id, '#7', 't3');
  let r = await sendJ(a.token, { to: '@laptop/t9', kind: 'status', body: 'x' });
  assert.equal(r.status, 404); assert.equal(r.j.error.code, 'unknown_address');
  assert.match(r.j.error.message, /no active agent at @laptop\/t9; `intercom agents` lists who can be addressed/);
  r = await sendJ(ana, { to: '@t3', kind: 'status', body: 'x' }); // a person with no machine hint: team-wide
  assert.equal(r.status, 409); assert.equal(r.j.error.code, 'ambiguous_address');
  assert.deepEqual(r.j.candidates.map((c: any) => c.address).sort(), ['@ana/laptop/t3', '@bob/m1/t3']);
  assert.match(r.j.error.message, /@ana\/laptop\/t3 \(agent:[0-9a-f]{8}, on #42\)/);
  r = await sendJ(a.token, { to: '@ana/laptop/t3', kind: 'status', body: 'x' });
  assert.equal(r.status, 400); assert.match(r.j.error.message, /is you/);
  // the sender is never a candidate: @t3 from a's machine has only a; from bob's agent it is bob's own
  r = await sendJ(b.token, { to: '@issue-42', kind: 'status', body: 'x' });
  assert.equal(r.status, 201);
  await t.db.query("UPDATE agents SET state = 'gone' WHERE id = $1", [b.id]);
  r = await sendJ(a.token, { to: `agent:${b.id}`, kind: 'status', body: 'x' });
  assert.equal(r.status, 404); assert.match(r.j.error.message, /is gone/);
  r = await sendJ(a.token, { to: '@m1/t3', kind: 'status', body: 'x' });
  assert.equal(r.status, 404);
  r = await sendJ(a.token, { to: '@a/b/c/d', kind: 'status', body: 'x' });
  assert.equal(r.status, 400);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 1, 'refused sends store nothing');
});

test('two machines with one name: the address is ambiguous, agent:<prefix> picks one', async () => {
  const twin = await machine('laptop', bob);
  await reg(ana, laptop.id, '#42', 't3');
  const b = await reg(bob, twin.id, '#7', 't3');
  const r = await sendJ(ana, { to: '@laptop/t3', kind: 'status', body: 'x' });
  assert.equal(r.status, 409);
  assert.equal(r.j.candidates.length, 2);
  assert.ok(r.j.candidates.every((c: any) => /^agent:[0-9a-f]{8}$/.test(c.id)));
  assert.equal((await sendJ(ana, { to: `agent:${b.id.slice(0, 8)}`, kind: 'status', body: 'x' })).j.toAgent.agentId, b.id);
  await t.db.query('DELETE FROM agents WHERE machine_id = $1', [twin.id]);
  await t.db.query('DELETE FROM tokens WHERE machine_id = $1', [twin.id]);
  await t.db.query('DELETE FROM machines WHERE id = $1', [twin.id]);
});

test('ask an agent, it replies: the reply comes back to the asker on the other machine and closes the question', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  const b = await reg(bob, m1.id, '#7', 't8');
  const q = (await sendJ(a.token, { to: '@m1/t8', kind: 'question', body: 'frozen?' })).j;
  const rep = (await sendJ(b.token, { kind: 'reply', replyTo: q.id, body: 'yes' })).j;
  const d = await dels(rep.id);
  assert.deepEqual(d.map((x) => x.recipient_agent_id), [a.id]);
  assert.ok((await t.db.query('SELECT closed_at FROM messages WHERE id = $1', [q.id])).rows[0].closed_at);
  // the asker's owner sees the open question under WAITING ON OTHERS until then, never under NEEDS YOU
});

test('overview: an agent-to-agent question is in its owner\'s waiting on others, not needs you', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  await reg(bob, m1.id, '#7', 't8');
  const q = (await sendJ(a.token, { to: '@m1/t8', kind: 'question', body: 'frozen?' })).j;
  const ov = (await (await api('/overview', {}, ana)).json()) as any;
  assert.deepEqual(ov.waitingOnOthers.map((m: any) => m.id), [q.id]);
  assert.equal(ov.waitingOnOthers[0].to, '@bob/m1/t8');
  assert.equal(ov.needsYou.length, 0);
  const bobs = (await (await api('/overview', {}, bob)).json()) as any;
  assert.equal(bobs.needsYou.length, 0);
});

test('overview: a waiting row with no task does not break the overview', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  const m = (await sendJ(ana, { to: '@laptop/t3', kind: 'status', body: 'x' })).j;
  await t.db.query("UPDATE deliveries SET recipient_agent_id = NULL, recipient_task = NULL WHERE message_id = $1", [m.id]);
  await t.db.query("UPDATE messages SET created_at = now() - interval '1 hour' WHERE id = $1", [m.id]);
  const r = await api('/overview', {}, ana);
  assert.equal(r.status, 200);
  const ov = (await r.json()) as any;
  assert.equal(ov.waiting.find((w: any) => w.msg.id === m.id).reason, 'not delivered yet');
  assert.ok(a.id);
});

test('the addressed agent goes before its message is typed: the next agent on its task gets it', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  const b = await reg(bob, m1.id, '#7', 't8');
  const m = (await sendJ(a.token, { to: '@m1/t8', kind: 'request', subkind: 'review', body: 'pls' })).j;
  await t.db.query("UPDATE agents SET last_seen_at = now() - interval '11 minutes' WHERE id = $1", [b.id]);
  await sweepOnce(t.db, t.config);
  let d = await dels(m.id);
  assert.equal(d[0].recipient_agent_id, null); assert.equal(d[0].recipient_task, 'acme/api#7');
  const next = await reg(bob, m1.id, '#7', 't9');
  d = await dels(m.id);
  assert.equal(d[0].recipient_agent_id, next.id);
});

test('a retry with the same clientId returns the first message even after its target went', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  const b = await reg(bob, m1.id, '#7', 't8');
  const body = { clientId: 'retry-1', to: '@m1/t8', kind: 'status', body: 'x' };
  const first = await post('/messages', body, a.token);
  assert.equal(first.status, 201);
  const id = ((await first.json()) as any).id;
  await t.db.query("UPDATE agents SET state = 'gone' WHERE id = $1", [b.id]);
  const again = await post('/messages', body, a.token);
  assert.equal(again.status, 200);
  assert.equal(((await again.json()) as any).id, id);
  assert.equal((await dels(id)).length, 1);
});

test('budget: an agent gets 429 past its hourly allowance to agents; messages to people and people never count', async () => {
  t.config.agentMsgsPerHour = 2;
  const a = await reg(ana, laptop.id, '#42', 't3');
  const b = await reg(bob, m1.id, '#7', 't8');
  assert.equal((await sendJ(a.token, { to: '@m1/t8', kind: 'status', body: '1' })).status, 201);
  assert.equal((await sendJ(a.token, { kind: 'status', body: 'to my person' })).status, 201);
  assert.equal((await sendJ(a.token, { to: '@m1/t8', kind: 'status', body: '2' })).status, 201);
  const r = await sendJ(a.token, { to: '@m1/t8', kind: 'status', body: '3' });
  assert.equal(r.status, 429); assert.equal(r.j.error.code, 'rate_limited');
  assert.match(r.j.error.message, /intercom ask/);
  assert.equal((await sendJ(a.token, { to: 'task:#7', kind: 'status', body: 'task copy reaches an agent too' })).status, 429);
  assert.equal((await sendJ(a.token, { kind: 'question', body: 'my person still works' })).status, 201);
  for (let i = 0; i < 4; i++) assert.equal((await sendJ(ana, { to: '@m1/t8', kind: 'status', body: `p${i}` })).status, 201);
  // an hour later the allowance is back
  await t.db.query("UPDATE messages SET created_at = now() - interval '61 minutes'");
  assert.equal((await sendJ(a.token, { to: '@m1/t8', kind: 'status', body: '4' })).status, 201);
  assert.ok(b.id);
});

test('chain: agents replying back and forth with no person are stopped at the limit; a person resets it', async () => {
  t.config.agentChainMax = 3;
  const a = await reg(ana, laptop.id, '#42', 't3');
  const b = await reg(bob, m1.id, '#7', 't8');
  const q = (await sendJ(a.token, { to: '@m1/t8', kind: 'question', body: 'q' })).j; // 1
  const r1 = (await sendJ(b.token, { kind: 'reply', replyTo: q.id, body: 'r1' })).j; // 2
  const r2 = (await sendJ(a.token, { kind: 'reply', replyTo: r1.id, body: 'r2' })).j; // 3
  const stop = await sendJ(b.token, { kind: 'reply', replyTo: r2.id, body: 'r3' });
  assert.equal(stop.status, 429); assert.equal(stop.j.error.code, 'loop_suspected');
  // a person in the thread starts the count again
  const p = (await sendJ(bob, { kind: 'reply', replyTo: r2.id, body: 'person here' })).j;
  assert.equal((await sendJ(b.token, { kind: 'reply', replyTo: p.id, body: 'ok' })).status, 201);
});

test('GET /agents lists active agents with addresses and the waker status; machines are refused', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  const b = await reg(bob, m1.id, 'other/repo#5', 't8', 'codex');
  const gone = await reg(bob, m1.id, '#9', 't9');
  await t.db.query("UPDATE agents SET state = 'gone' WHERE id = $1", [gone.id]);
  await post(`/machines/${m1.id}/report`, { seen: [{ agentId: b.id, status: 'working' }] }, m1.token);
  const r = (await (await api('/agents', {}, a.token)).json()) as any;
  assert.deepEqual(r.agents.map((x: any) => x.address), ['@ana/laptop/t3', '@bob/m1/t8']);
  const [ea, eb] = r.agents;
  assert.equal(ea.you, true); assert.equal(eb.you, false);
  assert.equal(ea.task, '#42'); assert.equal(eb.task, 'other/repo#5');
  assert.equal(eb.status, 'working'); assert.match(eb.statusAt, /^\d{4}-/);
  assert.equal(ea.status, null);
  assert.equal(eb.id, `agent:${b.id.slice(0, 8)}`);
  assert.equal(eb.label, "bob's agent on other/repo#5 (codex, m1/t8)");
  assert.equal((await api('/agents', {}, ana)).status, 200);
  assert.equal((await api('/agents', {}, m1.token)).status, 403);
  assert.equal((await api('/agents')).status, 401);
  const db = (await t.db.query('SELECT status FROM agents WHERE id = $1', [b.id])).rows[0];
  assert.equal(db.status, 'working');
});

test('agents addressed by a person: no card side effects, and the message names the agent', async () => {
  const a = await reg(ana, laptop.id, '#42', 't3');
  const m = (await sendJ(bob, { to: '@ana/laptop/t3', kind: 'request', subkind: 'verify', body: 'check' })).j;
  assert.equal(m.from.kind, 'person');
  assert.deepEqual((await dels(m.id)).map((d) => d.recipient_agent_id), [a.id]);
});

test('machine names: new ones must be addressable; existing rows are untouched', async () => {
  for (const name of ['my laptop', '-x', 'a/b', 'x'.repeat(65)]) {
    const r = await post('/machines', { name }, ana);
    assert.equal(r.status, 400, name);
  }
  const ok = await post('/machines', { name: 'Mac-mini.home_2' }, ana);
  assert.equal(ok.status, 200);
  const id = ((await ok.json()) as any).id;
  // a name from before the rule keeps working: its agents are addressed as agent:<id8>
  await t.db.query("UPDATE machines SET name = 'old name' WHERE id = $1", [id]);
  const ag = await reg(ana, id, '#42', 't3');
  const r = (await (await api('/agents', {}, ana)).json()) as any;
  assert.equal(r.agents.find((x: any) => x.agentId === ag.id).address, `agent:${ag.id.slice(0, 8)}`);
  assert.equal((await sendJ(bob, { to: `agent:${ag.id.slice(0, 8)}`, kind: 'status', body: 'x' })).status, 201);
  await t.db.query('DELETE FROM agents WHERE machine_id = $1', [id]);
  await t.db.query('DELETE FROM tokens WHERE machine_id = $1', [id]);
  await t.db.query('DELETE FROM machines WHERE id = $1', [id]);
});
