import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestApp, resetDb, tempHome, run, fakeHc } from './helpers.mjs';
import { formatDelivery } from '../intercom.mjs';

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
  assert.match(text, /\[intercom\] Request from ana on #142 \[msg [0-9a-f]{8}\]:\nsecond note/);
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
