import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestApp, resetDb, tempHome, run, fakeHc, startFaultProxy } from './helpers.mjs';
import { sweepOnce } from '../../server/src/sweep.ts';
import { formatDelivery, tryLock, unlock, refreshLock } from '../intercom.mjs';

let app, h, hc, agentId;
before(async () => {
  app = await startTestApp({ defaultRepo: 'acme/api' });
  app.github.addUser('gh-ana', 'ana', { member: true });
});
after(() => app.close());
beforeEach(async () => {
  await resetDb(app.db);
  h = tempHome();
  hc = fakeHc(h.dir, [
    { address: 't7', agent: 'claude-code', status: 'idle', labels: {} },
    { address: 't8', agent: 'bash', status: null, labels: {} },
  ]);
  assert.equal((await cli(['setup', app.url])).code, 0);
  assert.equal((await cli(['login', '--token', 'gh-ana'])).code, 0);
  assert.equal((await cli(['machine', 'add', 'laptop'])).code, 0);
  const r = await cli(['register', '--task', '#142'], { env: { HC_TERMINAL_ID: 't7' } });
  assert.equal(r.code, 0, r.stderr);
  agentId = JSON.parse(fs.readFileSync(path.join(h.dir, 'agents', 't7.json'), 'utf8')).agentId;
});
afterEach(() => h.cleanup());

const cli = (args, { env = {} } = {}) => run(args, { home: h.dir, env: { HC_TERMINAL_ID: null, INTERCOM_TASK: null, ...hc?.env, ...env } });
const agent = (args) => cli(args, { env: { HC_TERMINAL_ID: 't7' } });
const wake = async () => { const r = await cli(['wake']); assert.equal(r.code, 0, r.stderr); return r; };
const sends = () => hc.state().sends;
const setStatus = (address, status) => hc.update((s) => { s.terminals.find((t) => t.address === address).status = status; });
const deliveryStates = async () => (await app.db.query(
  'SELECT d.state, d.recipient_agent_id, d.claimed_until FROM deliveries d WHERE d.recipient_login IS NULL ORDER BY d.id')).rows;
const askAndAnswer = async (question, answer) => {
  const q = (await agent(['ask', question, '--json'])).json();
  const r = await cli(['reply', q.short, answer, '--json']);
  assert.equal(r.code, 0, r.stderr);
  return { q, r: r.json() };
};

test('wake types reply into idle agent and acks; second wake types nothing', async () => {
  const { r } = await askAndAnswer('Redis or in-memory?', "Use Redis, it's already in docker-compose. Continue.");
  const w = await wake();
  assert.equal(sends().length, 1);
  assert.equal(sends()[0].terminal, 't7');
  assert.equal(sends()[0].if, 'idle');
  assert.equal(sends()[0].text, [
    `[intercom] Reply from ana on #142 (to your question "Redis or in-memory?") [msg ${r.short}]:`,
    "Use Redis, it's already in docker-compose. Continue.",
    `(answer with: intercom reply ${r.short} "…"; more: intercom inbox)`,
  ].join('\n'));
  assert.match(w.stderr, /t7 .*typed 1/);
  assert.deepEqual((await deliveryStates()).map((d) => d.state), ['delivered']);
  await wake();
  assert.equal(sends().length, 1);
  // delivered but not read: still in the agent's inbox
  assert.equal((await agent(['inbox', '--json'])).json().items.length, 1);
});

test("wake leaves working agent's message pending and types it once agent is idle", async () => {
  setStatus('t7', 'working');
  await askAndAnswer('which db?', 'postgres');
  const w = await wake();
  assert.equal(sends().length, 0);
  assert.match(w.stderr, /t7 .*working/);
  assert.deepEqual((await deliveryStates()).map((d) => [d.state, d.claimed_until]), [['pending', null]]);
  setStatus('t7', 'idle');
  await wake();
  assert.equal(sends().length, 1);
  assert.match(sends()[0].text, /postgres/);
  await wake();
  assert.equal(sends().length, 1);
});

test("wake types into an agent whose last turn is done (hc 'done'), and skips a blocked one", async () => {
  setStatus('t7', 'blocked');
  await askAndAnswer('q?', 'answer for a done agent');
  const w = await wake();
  assert.match(w.stderr, /t7 .*blocked, nothing typed/);
  assert.equal(sends().length, 0);
  setStatus('t7', 'done');
  await wake();
  assert.equal(sends().length, 1);
  assert.equal(sends()[0].if, null); // hc has no `--if done`; idle agents get `--if idle`
  assert.match(sends()[0].text, /answer for a done agent/);
  assert.deepEqual((await deliveryStates()).map((d) => d.state), ['delivered']);
});

test('wake combines two pending messages into one send, oldest first', async () => {
  await askAndAnswer('first question?', 'first answer');
  await cli(['send', '#142', 'second note', '--kind', 'request', '--sub', 'verify']);
  await wake();
  assert.equal(sends().length, 1);
  const text = sends()[0].text;
  assert.ok(text.indexOf('first answer') < text.indexOf('second note'), text);
  assert.match(text, /\[intercom\] Request \(verify\) from ana on #142 \[msg [0-9a-f]{8}\]:\nsecond note/);
  assert.equal(text.match(/\(answer with:/g).length, 1);
  assert.deepEqual((await deliveryStates()).map((d) => d.state), ['delivered', 'delivered']);
});

test('wake skips terminal whose intercom.agent label differs', async () => {
  await askAndAnswer('q?', 'a');
  hc.update((s) => { s.terminals.find((t) => t.address === 't7').labels['intercom.agent'] = 'someone-else'; });
  const w = await wake();
  assert.equal(sends().length, 0);
  assert.match(w.stderr, /t7 .*gone/);
  assert.equal((await app.db.query('SELECT state FROM agents WHERE id = $1', [agentId])).rows[0].state, 'gone');
  const d = await deliveryStates();
  assert.equal(d.length, 1);
  assert.equal(d[0].state, 'pending');
  assert.equal(d[0].recipient_agent_id, null);
});

test('wake marks agent gone when terminal missing', async () => {
  await askAndAnswer('q?', 'a');
  hc.update((s) => { s.terminals = s.terminals.filter((t) => t.address !== 't7'); });
  const w = await wake();
  assert.match(w.stderr, /t7 .*gone/);
  assert.equal(sends().length, 0);
  assert.equal((await app.db.query('SELECT state FROM agents WHERE id = $1', [agentId])).rows[0].state, 'gone');
  assert.equal((await deliveryStates())[0].recipient_agent_id, null);
});

test('hc send failure releases claim; next wake retries', async () => {
  await askAndAnswer('q?', 'the answer');
  hc.update((s) => { s.terminals.find((t) => t.address === 't7').sendFails = true; });
  const w = await wake();
  assert.match(w.stderr, /t7 .*released/);
  assert.equal(sends().length, 0);
  assert.deepEqual((await deliveryStates()).map((d) => [d.state, d.claimed_until]), [['pending', null]]);
  hc.update((s) => { delete s.terminals.find((t) => t.address === 't7').sendFails; });
  await wake();
  assert.equal(sends().length, 1);
  assert.match(sends()[0].text, /the answer/);
});

test('overlapping wake skips while the lock is held; a stale lock is taken over', async () => {
  await askAndAnswer('q?', 'a');
  const lock = path.join(h.dir, 'wake.lock');
  fs.writeFileSync(lock, '12345\n');
  const w = await wake();
  assert.match(w.stderr, /another wake is running/);
  assert.equal(sends().length, 0);
  assert.ok(fs.existsSync(lock), 'held lock left alone');
  const old = (Date.now() - 6 * 60 * 1000) / 1000;
  fs.utimesSync(lock, old, old);
  await wake();
  assert.equal(sends().length, 1);
  assert.equal(fs.existsSync(lock), false);
});

test('ids typed but not acked (server dropped) are acked first on the next wake, not typed again', async () => {
  await askAndAnswer('q?', 'a');
  const [{ id }] = (await app.db.query('SELECT id FROM deliveries WHERE recipient_agent_id IS NOT NULL')).rows;
  // as if a previous wake typed it, then failed to ack, and the lease has since run out
  await app.db.query("UPDATE deliveries SET claimed_until = now() - interval '1 minute' WHERE id = $1", [id]);
  fs.writeFileSync(path.join(h.dir, 'unacked.json'), JSON.stringify({ ids: [id] }));
  await wake();
  assert.equal(sends().length, 0);
  assert.deepEqual((await deliveryStates()).map((d) => d.state), ['delivered']);
  assert.equal(fs.existsSync(path.join(h.dir, 'unacked.json')), false);
});

test('ack failing with 5xx keeps the ids: acked on a later pass, never typed twice', async () => {
  await askAndAnswer('q?', 'typed once');
  let failAcks = 8; // pass 1: ack and its 3 retries; pass 2: the unacked flush and its 3 retries
  const proxy = await startFaultProxy(app.url, (req) => (req.url.endsWith('/deliveries/ack') && failAcks-- > 0 ? 500 : null));
  try {
    await cli(['setup', proxy.url]);
    const w1 = await cli(['wake']);
    assert.match(w1.stderr, /typed 1 but ack failed/);
    assert.equal(sends().length, 1);
    assert.ok(fs.existsSync(path.join(h.dir, 'unacked.json')));
    // the claim lease runs out before the server is healthy again
    await app.db.query("UPDATE deliveries SET claimed_until = now() - interval '1 minute' WHERE claimed_until IS NOT NULL");
    const w2 = await cli(['wake']);
    assert.notEqual(w2.code, 0);
    assert.equal(sends().length, 1);
    assert.ok(fs.existsSync(path.join(h.dir, 'unacked.json')), 'kept after a 5xx');
    assert.equal(failAcks, 0);
    await wake();
    assert.equal(sends().length, 1);
    assert.deepEqual((await deliveryStates()).map((d) => d.state), ['delivered']);
    assert.equal(fs.existsSync(path.join(h.dir, 'unacked.json')), false);
    await wake();
    assert.equal(sends().length, 1);
  } finally { await proxy.close(); }
});

test('unlock and refreshLock leave a lock owned by someone else alone', () => {
  const prev = process.env.INTERCOM_HOME;
  process.env.INTERCOM_HOME = h.dir;
  try {
    const lock = path.join(h.dir, 'wake.lock');
    assert.equal(tryLock(), true);
    assert.equal(refreshLock(), true);
    assert.equal(tryLock(), false, 'held');
    // a stale takeover by another wake replaced the file
    fs.writeFileSync(lock, '999 other-token\n');
    assert.equal(refreshLock(), false);
    unlock();
    assert.equal(fs.readFileSync(lock, 'utf8'), '999 other-token\n');
    fs.rmSync(lock);
    assert.equal(tryLock(), true);
    unlock();
    assert.equal(fs.existsSync(lock), false);
  } finally { process.env.INTERCOM_HOME = prev; }
});

test('wake with an unreachable server exits 2 and types nothing', async () => {
  await askAndAnswer('q?', 'a');
  await cli(['setup', 'http://127.0.0.1:9']);
  const r = await cli(['wake']);
  assert.equal(r.code, 2);
  assert.equal(sends().length, 0);
});

test('formatDelivery: non-reply on all, reply without parent', () => {
  const msg = (o) => ({ short: 'abcd1234', kind: 'question', subkind: null, body: 'b', task: null, to: 'all', from: { label: 'bob' }, ...o });
  assert.equal(formatDelivery([{ msg: msg({}), inReplyTo: null }]),
    '[intercom] Question from bob on all [msg abcd1234]:\nb\n(answer with: intercom reply abcd1234 "…"; more: intercom inbox)');
  assert.equal(formatDelivery([{ msg: msg({ kind: 'reply', task: '#9', to: 'task:#9' }), inReplyTo: null }]).split('\n')[0],
    '[intercom] Reply from bob on #9 [msg abcd1234]:');
});

const agentFileOf = (t) => path.join(h.dir, 'agents', `${t}.json`);
const sleepGone = async () => {
  // the machine slept past the gone threshold: the server sweep marked the agent gone
  await app.db.query("UPDATE agents SET last_seen_at = now() - interval '11 minutes'");
  await sweepOnce(app.db, app.config);
  assert.equal((await app.db.query('SELECT state FROM agents WHERE id = $1', [agentId])).rows[0].state, 'gone');
};

test('wake reports an agent gone once its program has exited and the terminal runs a shell', async () => {
  await askAndAnswer('q?', 'a');
  hc.update((s) => { const t = s.terminals.find((x) => x.address === 't7'); t.agent = 'bash'; t.status = null; });
  const w = await wake();
  assert.match(w.stderr, /t7 .*gone \(agent exited/);
  assert.equal(sends().length, 0);
  assert.equal((await app.db.query('SELECT state FROM agents WHERE id = $1', [agentId])).rows[0].state, 'gone');
});

test('wake revives an agent the server marked gone while its terminal stayed, and types the task reply into it', async () => {
  const q = (await agent(['ask', 'cache port?', '--json'])).json();
  await cli(['reply', q.short, 'use 6380']);
  await sleepGone();
  const w = await wake();
  assert.match(w.stderr, /t7 .*revived as/);
  const reg = JSON.parse(fs.readFileSync(agentFileOf('t7'), 'utf8'));
  assert.notEqual(reg.agentId, agentId);
  assert.equal(reg.task, '#142');
  assert.equal(hc.terminal('t7').labels['intercom.agent'], reg.agentId);
  assert.equal((await app.db.query('SELECT state FROM agents WHERE id = $1', [reg.agentId])).rows[0].state, 'active');
  assert.equal(sends().length, 1);
  assert.match(sends()[0].text, /use 6380/);
  assert.equal((await agent(['inbox', '--json'])).json().items.length, 1);
});

test('wake drops a stale agent file when its terminal no longer runs that agent', async () => {
  await sleepGone();
  hc.update((s) => { const t = s.terminals.find((x) => x.address === 't7'); t.agent = 'bash'; t.status = null; });
  const w = await wake();
  assert.match(w.stderr, /t7: dropped stale agent file/);
  assert.equal(fs.existsSync(agentFileOf('t7')), false);
  assert.equal(Number((await app.db.query("SELECT count(*) FROM agents WHERE state = 'active'")).rows[0].count), 0);
});

const setAgent = (address, agent) => hc.update((s) => { const t = s.terminals.find((x) => x.address === address); t.agent = agent; if (agent === null || agent === 'node') t.status = 'idle'; });
const agentState = async () => (await app.db.query('SELECT state FROM agents WHERE id = $1', [agentId])).rows[0].state;

for (const value of [null, 'node']) {
  test(`wake skips (not gone) an agent whose terminal runs ${value}, keeps its file and label`, async () => {
    setAgent('t7', value);
    const w = await wake();
    assert.match(w.stderr, new RegExp(`t7 .*skipped \\(terminal runs ${value}\\)`));
    assert.equal(await agentState(), 'active');
    assert.ok(fs.existsSync(agentFileOf('t7')));
    assert.equal(hc.terminal('t7').labels['intercom.agent'], agentId);
  });
}

for (const value of ['zsh', '-bash', '/bin/zsh']) {
  test(`wake reports gone when the terminal runs shell ${value}`, async () => {
    setAgent('t7', value);
    const w = await wake();
    assert.match(w.stderr, /t7 .*gone \(agent exited/);
    assert.equal(await agentState(), 'gone');
  });
}

test('revive with an unknown terminal program registers nothing and keeps the file', async () => {
  await sleepGone();
  setAgent('t7', 'node');
  const w = await wake();
  assert.match(w.stderr, /t7.*skipped \(terminal runs node\)/);
  assert.ok(fs.existsSync(agentFileOf('t7')));
  assert.equal(Number((await app.db.query("SELECT count(*) FROM agents WHERE state = 'active'")).rows[0].count), 0);
});

test('agent exit: file deleted and label cleared; a new codex in the same terminal is not revived', async () => {
  setAgent('t7', 'bash');
  await wake();
  assert.equal(await agentState(), 'gone');
  assert.equal(fs.existsSync(agentFileOf('t7')), false);
  assert.equal(hc.terminal('t7').labels['intercom.agent'], undefined);
  hc.update((s) => { const t = s.terminals.find((x) => x.address === 't7'); t.agent = 'codex'; t.status = 'idle'; });
  const posts = [];
  const proxy = await startFaultProxy(app.url, (req) => { if (req.method === 'POST') posts.push(req.url); return null; });
  try {
    await cli(['setup', proxy.url]);
    await wake();
  } finally { await proxy.close(); }
  assert.ok(!posts.includes('/agents'), posts.join(','));
  assert.equal(fs.existsSync(agentFileOf('t7')), false);
  assert.equal(Number((await app.db.query("SELECT count(*) FROM agents WHERE state = 'active'")).rows[0].count), 0);
});

test('failed /report keeps the agent file and label so the next wake retries', async () => {
  setAgent('t7', 'bash');
  let fail = 4;
  const proxy = await startFaultProxy(app.url, (req) => (req.url.endsWith('/report') && fail-- > 0 ? 500 : null));
  try {
    await cli(['setup', proxy.url]);
    const w = await cli(['wake']);
    assert.notEqual(w.code, 0);
    assert.ok(fs.existsSync(agentFileOf('t7')));
    assert.equal(hc.terminal('t7').labels['intercom.agent'], agentId);
    await wake();
    assert.equal(await agentState(), 'gone');
    assert.equal(fs.existsSync(agentFileOf('t7')), false);
  } finally { await proxy.close(); }
});

test('terminal not ready at the fresh check: nothing typed, claim released, retried later', async () => {
  await askAndAnswer('q?', 'a');
  // `hc ls` says idle, but by the time of the last look before typing the agent is working
  hc.update((s) => { s.terminals.find((t) => t.address === 't7').getStatus = 'working'; });
  const w = await wake();
  assert.match(w.stderr, /t7 .*not typed \(now working\), released 1/);
  assert.equal(sends().length, 0);
  const d = await deliveryStates();
  assert.equal(d[0].state, 'pending');
  assert.equal(d[0].claimed_until, null);
  hc.update((s) => { delete s.terminals.find((t) => t.address === 't7').getStatus; });
  await wake();
  assert.equal(sends().length, 1);
});

test('revive of a legacy agent file (no harness) on an unknown program keeps the file', async () => {
  await sleepGone();
  const f = agentFileOf('t7');
  const reg = JSON.parse(fs.readFileSync(f, 'utf8'));
  delete reg.harness;
  fs.writeFileSync(f, JSON.stringify(reg));
  setAgent('t7', null);
  const w = await wake();
  assert.match(w.stderr, /t7.*skipped/);
  assert.ok(fs.existsSync(f));
});

test('formatDelivery: a message from another agent also says how to write to it; a person\'s keeps the plain footer', () => {
  const msg = (o) => ({ short: 'abcd1234', kind: 'question', subkind: null, body: 'b', task: '#7', to: '@ana/laptop/t8', from: { kind: 'agent', label: "bob's agent on #9 (codex, m1/t3)", address: '@bob/m1/t3' }, ...o });
  assert.equal(formatDelivery([{ msg: msg({}), inReplyTo: null }]),
    "[intercom] Question from bob's agent on #9 (codex, m1/t3) on #7 [msg abcd1234]:\nb\n(answer with: intercom reply abcd1234 \"…\"; to write to the sender: intercom send @bob/m1/t3 \"…\"; more: intercom inbox)");
  assert.equal(formatDelivery([{ msg: msg({ from: { kind: 'person', label: 'bob', address: '@bob' } }), inReplyTo: null }]),
    '[intercom] Question from bob on #7 [msg abcd1234]:\nb\n(answer with: intercom reply abcd1234 "…"; more: intercom inbox)');
});

test('full cycle between two agents: t7 asks t8, wake types it into t8, t8 replies, wake types the answer into t7', async () => {
  hc.update((s) => { const t = s.terminals.find((x) => x.address === 't8'); t.agent = 'codex'; t.status = 'idle'; });
  const r8 = await cli(['register', '--task', '#7'], { env: { HC_TERMINAL_ID: 't8' } });
  assert.equal(r8.code, 0, r8.stderr);
  const q = (await agent(['ask', '--to', '@t8', 'is the API frozen?', '--json'])).json();
  await wake();
  assert.equal(sends().length, 1);
  assert.equal(sends()[0].terminal, 't8');
  assert.equal(sends()[0].text, [
    `[intercom] Question from ana's agent on #142 (claude-code, laptop/t7) on #7 [msg ${q.short}]:`,
    'is the API frozen?',
    `(answer with: intercom reply ${q.short} "…"; to write to the sender: intercom send @ana/laptop/t7 "…"; more: intercom inbox)`,
  ].join('\n'));
  const rep = await cli(['reply', q.short, 'yes, frozen', '--json'], { env: { HC_TERMINAL_ID: 't8' } });
  assert.equal(rep.code, 0, rep.stderr);
  await wake();
  assert.equal(sends().length, 2);
  assert.equal(sends()[1].terminal, 't7');
  assert.match(sends()[1].text, /^\[intercom\] Reply from ana's agent on #7 \(codex, laptop\/t8\) on #142 \(to your question "is the API frozen\?"\)/);
});
