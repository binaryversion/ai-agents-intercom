import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestApp, resetDb, tempHome, run, fakeHc } from './helpers.mjs';

let app, h, hc;
before(async () => {
  app = await startTestApp({ defaultRepo: 'acme/api' });
  app.github.addUser('gh-ana', 'ana', { member: true });
});
after(() => app.close());
beforeEach(async () => {
  await resetDb(app.db);
  h = tempHome();
  hc = fakeHc(h.dir, [{ address: 't7', agent: 'claude-code', status: 'idle', labels: {} }]);
  assert.equal((await cli(['setup', app.url])).code, 0);
  assert.equal((await cli(['login', '--token', 'gh-ana'])).code, 0);
  assert.equal((await cli(['machine', 'add', 'laptop'])).code, 0);
});
afterEach(() => h.cleanup());

const cli = (args, { env = {} } = {}) => run(args, { home: h.dir, env: { INTERCOM_TASK: null, ...hc?.env, ...env } });
const inT7 = (args) => cli(args, { env: { HC_TERMINAL_ID: 't7' } });

test("register outside hc terminal fails with 'not inside an hc terminal'", async () => {
  const r = await cli(['register', '--task', '#142'], { env: { HC_TERMINAL_ID: null } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not inside an hc terminal/);
  const q = await cli(['register', '--quiet'], { env: { HC_TERMINAL_ID: null } });
  assert.equal(q.code, 0);
  assert.equal(q.stdout + q.stderr, '');
});

test('register without task creates adhoc and labels terminal', async () => {
  const r = await inT7(['register']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), "registered as ana's agent on adhoc-1 (claude-code, laptop/t7)");
  const f = path.join(h.dir, 'agents', 't7.json');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  const reg = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(reg.task, 'adhoc-1');
  assert.equal(reg.owner, 'ana');
  assert.match(reg.token, /^ica_/);
  assert.equal(hc.terminal('t7').labels['intercom.agent'], reg.agentId);
  const row = (await app.db.query('SELECT task, terminal, harness FROM agents WHERE id = $1', [reg.agentId])).rows[0];
  assert.deepEqual(row, { task: 'adhoc-1', terminal: 't7', harness: 'claude-code' });
});

test('register takes the task from INTERCOM_TASK and --harness overrides hc', async () => {
  const r = await cli(['register', '--harness', 'codex', '--json'], { env: { HC_TERMINAL_ID: 't7', INTERCOM_TASK: '#142' } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json().task, '#142');
  const reg = JSON.parse(fs.readFileSync(path.join(h.dir, 'agents', 't7.json'), 'utf8'));
  assert.equal((await app.db.query('SELECT harness FROM agents WHERE id = $1', [reg.agentId])).rows[0].harness, 'codex');
});

test("ask from agent shows in owner's ls needsYou", async () => {
  assert.equal((await inT7(['register', '--task', '#142'])).code, 0);
  const a = await inT7(['ask', 'Redis or in-memory?']);
  assert.equal(a.code, 0, a.stderr);
  assert.match(a.stdout, /^Question sent \([0-9a-f]{8}\)\. End your turn now; the answer will be typed here\.$/m);
  const ls = (await cli(['ls', '--json'], { env: { HC_TERMINAL_ID: null } })).json();
  assert.equal(ls.needsYou.length, 1);
  assert.equal(ls.needsYou[0].body, 'Redis or in-memory?');
  assert.equal(ls.needsYou[0].from.kind, 'agent');
  assert.equal(ls.needsYou[0].task, '#142');
});

test('ask, request and send take repeated --option; ls shows them; a reply closes the question', async () => {
  assert.equal((await inT7(['register', '--task', '#142'])).code, 0);
  const a = await inT7(['ask', 'Redis or in-memory?', '--option', 'Redis', '--option=In-memory', '--option', 'Neither, explain']);
  assert.equal(a.code, 0, a.stderr);
  const person = { env: { HC_TERMINAL_ID: null } };
  const ls = (await cli(['ls', '--json'], person)).json();
  assert.deepEqual(ls.needsYou[0].options, ['Redis', 'In-memory', 'Neither, explain']);
  const text = await cli(['ls'], person);
  assert.match(text.stdout, /\[options: Redis \| In-memory \| Neither, explain\]/);

  const rq = await inT7(['request', 'verify', 'does it work?', '--option', 'Yes', '--option', 'No', '--json']);
  assert.equal(rq.code, 0, rq.stderr);
  assert.deepEqual(rq.json().options, ['Yes', 'No']);

  const s = await cli(['send', '#142', 'which one?', '--kind', 'question', '--option', 'A', '--option', 'B', '--json'], person);
  assert.equal(s.code, 0, s.stderr);
  assert.deepEqual(s.json().options, ['A', 'B']);
  const plain = await inT7(['ask', 'no options here', '--json']);
  assert.deepEqual(plain.json().options, []);

  // a status takes no options; the server's limits come back as errors
  const bad = await inT7(['status', 'x', '--option', 'A']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--option goes with a question or a request/);
  const badSend = await cli(['send', '#142', 'hi', '--option', 'A'], person);
  assert.equal(badSend.code, 1);
  assert.match(badSend.stderr, /--option goes with a question or a request/);
  const empty = await inT7(['ask', 'q', '--option', '']);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /non-empty/);

  const q = ls.needsYou[0];
  const r = await cli(['reply', q.short, 'Redis'], person);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await cli(['ls', '--json'], person)).json().needsYou.some((m) => m.id === q.id), false);
});

test('agent request/status/done send the right kinds; inbox and read use the agent token', async () => {
  assert.equal((await inT7(['register', '--task', '#142'])).code, 0);
  const kinds = [];
  for (const args of [['request', 'review', 'PR ready'], ['status', 'halfway'], ['done', 'all finished']]) {
    const r = await inT7([...args, '--json']);
    assert.equal(r.code, 0, r.stderr);
    kinds.push([r.json().kind, r.json().subkind]);
  }
  assert.deepEqual(kinds, [['request', 'review'], ['status', null], ['status', 'done']]);
  assert.equal((await inT7(['request', 'nonsense', 'x'])).code, 1);

  await cli(['send', '#142', 'please also add tests', '--kind', 'request', '--sub', 'verify'], { env: { HC_TERMINAL_ID: null } });
  const inbox = (await inT7(['inbox', '--json'])).json();
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].msg.body, 'please also add tests');
  const rep = await inT7(['reply', inbox.items[0].msg.short, 'will do', '--json']);
  assert.equal(rep.code, 0, rep.stderr);
  assert.equal(rep.json().from.kind, 'agent');
  assert.equal((await inT7(['read', inbox.items[0].msg.short])).code, 0);
  assert.equal((await inT7(['inbox', '--json'])).json().items.length, 0);
});

test('unregister removes file and label and marks the agent gone; --quiet never fails', async () => {
  assert.equal((await inT7(['register', '--task', '#142'])).code, 0);
  const reg = JSON.parse(fs.readFileSync(path.join(h.dir, 'agents', 't7.json'), 'utf8'));
  const r = await inT7(['unregister']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(h.dir, 'agents', 't7.json')), false);
  assert.equal(hc.terminal('t7').labels['intercom.agent'], undefined);
  assert.equal((await app.db.query('SELECT state FROM agents WHERE id = $1', [reg.agentId])).rows[0].state, 'gone');
  assert.equal((await inT7(['unregister'])).code, 1);
  const q = await inT7(['unregister', '--quiet']);
  assert.equal(q.code, 0);
  assert.equal(q.stdout + q.stderr, '');
});

test('INTERCOM_HC names the hc binary when hc is not on PATH (systemd user units)', async () => {
  // PATH has no hc at all; only INTERCOM_HC finds the fake one
  const r = await cli(['register', '--task', '#142', '--json'],
    { env: { HC_TERMINAL_ID: 't7', PATH: '/nonexistent', INTERCOM_HC: path.join(hc.bin, 'hc') } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(hc.terminal('t7').labels['intercom.agent'], r.json().agentId);
});

test('register records the harness in the agent file', async () => {
  assert.equal((await inT7(['register', '--task', '#142'])).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'agents', 't7.json'), 'utf8')).harness, 'claude-code');
});

test('register fails clearly when the wake lock stays held, and never runs unlocked; --quiet still exits 0', async () => {
  fs.writeFileSync(path.join(h.dir, 'wake.lock'), '12345 someone\n');
  const env = { HC_TERMINAL_ID: 't7', INTERCOM_LOCK_WAIT_MS: '300' };
  const r = await cli(['register', '--task', '#142'], { env });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /another intercom wake or register is running/);
  assert.equal(Number((await app.db.query('SELECT count(*) FROM agents')).rows[0].count), 0);
  assert.equal(fs.existsSync(path.join(h.dir, 'agents', 't7.json')), false);
  const q = await cli(['register', '--task', '#142', '--quiet'], { env });
  assert.equal(q.code, 0);
  assert.equal(q.stdout + q.stderr, '');
});

test('a leftover agent file whose label is no longer on the terminal does not make inbox/reply act as that agent', async () => {
  assert.equal((await inT7(['register', '--task', '#142'])).code, 0);
  const q = (await inT7(['ask', 'for ana', '--json'])).json();
  hc.update((s) => { s.terminals[0].labels = {}; });
  const inbox = await inT7(['inbox', '--json']);
  assert.equal(inbox.code, 0, inbox.stderr);
  // ana's own inbox (the agent's question to her), not the agent's
  assert.deepEqual(inbox.json().items.map((i) => i.msg.id), [q.id]);
  const rep = await inT7(['reply', q.short, 'answered as ana', '--json']);
  assert.equal(rep.json().from.kind, 'person');
});

test('dismiss (mark replied): tells the asking agent unless --silent; the agent can close its own question', async () => {
  assert.equal((await inT7(['register', '--task', '#142'])).code, 0);
  const person = { env: { HC_TERMINAL_ID: null } };
  const q1 = (await inT7(['ask', 'one?', '--json'])).json();
  const d1 = await cli(['dismiss', q1.short], person);
  assert.equal(d1.code, 0, d1.stderr);
  assert.match(d1.stdout, /^dismissed [0-9a-f]{8} \(closed\) \(agent told\)$/m);
  const ib = (await inT7(['inbox', '--json'])).json();
  assert.equal(ib.items.length, 1);
  assert.equal(ib.items[0].msg.replyTo, q1.id);
  assert.match(ib.items[0].msg.body, /no reply will come through intercom/);
  const q2 = (await inT7(['ask', 'two?', '--json'])).json();
  const d2 = await cli(['dismiss', '--silent', q2.short, '--json'], person);
  assert.deepEqual(d2.json(), { ok: true, closed: true, dropped: 0, notified: false });
  // in the agent's terminal: the agent closes its own question (answered in its session)
  const q3 = (await inT7(['ask', 'three?', '--json'])).json();
  const d3 = await inT7(['dismiss', q3.short, '--json']);
  assert.equal(d3.code, 0, d3.stderr);
  assert.deepEqual(d3.json(), { ok: true, closed: true, dropped: 0, notified: false });
  assert.deepEqual((await cli(['ls', '--json'], person)).json().needsYou, []);
});

test('read of a short id that is not in the inbox says so', async () => {
  const r = await cli(['read', 'deadbeef']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /deadbeef is not in your inbox/);
});

// #169: agents address agents (@machine/terminal and friends)
const addT8 = () => hc.update((s) => { s.terminals.push({ address: 't8', agent: 'codex', status: 'idle', labels: {} }); });
const inT8 = (args) => cli(args, { env: { HC_TERMINAL_ID: 't8' } });
const twoAgents = async () => {
  addT8();
  assert.equal((await inT7(['register', '--task', '#142'])).code, 0);
  assert.equal((await inT8(['register', '--task', '#7'])).code, 0);
  const id = (t) => JSON.parse(fs.readFileSync(path.join(h.dir, 'agents', `${t}.json`), 'utf8')).agentId;
  return { t7: id('t7'), t8: id('t8') };
};

test('send @t8 from t7 reaches the agent in t8 only; the line shows → its address', async () => {
  const { t8 } = await twoAgents();
  const r = await inT7(['send', '@t8', 'I changed the schema']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^[0-9a-f]{8} #7 status ana's agent on #142 \(claude-code, laptop\/t7\) → @ana\/laptop\/t8 \d+s — I changed the schema$/m);
  const inbox = (await inT8(['inbox', '--json'])).json();
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].msg.toAgent.agentId, t8);
  assert.equal(inbox.items[0].msg.from.address, '@ana/laptop/t7');
  assert.equal((await inT7(['inbox', '--json'])).json().items.length, 0);
});

test('ask --to and request --to another agent; the answer comes back to the asker', async () => {
  await twoAgents();
  const a = await inT7(['ask', '--to', '@laptop/t8', 'is the API frozen?']);
  assert.equal(a.code, 0, a.stderr);
  assert.match(a.stdout, /^Question sent to @ana\/laptop\/t8 \([0-9a-f]{8}\)\. End your turn now; the answer will be typed here\.$/m);
  const q = (await inT8(['inbox', '--json'])).json().items[0].msg;
  assert.equal(q.kind, 'question');
  const rep = await inT8(['reply', q.short, 'yes, frozen']);
  assert.equal(rep.code, 0, rep.stderr);
  const back = (await inT7(['inbox', '--json'])).json().items;
  assert.equal(back.length, 1);
  assert.equal(back[0].msg.body, 'yes, frozen');
  const rq = await inT8(['request', 'review', '--to', '@t7', 'look at my PR', '--json']);
  assert.equal(rq.code, 0, rq.stderr);
  assert.equal(rq.json().to, '@ana/laptop/t7');
  assert.equal(rq.json().subkind, 'review');
  // nobody's person was asked
  const ls = (await cli(['ls', '--json'], { env: { HC_TERMINAL_ID: null } })).json();
  assert.equal(ls.needsYou.length, 0);
  assert.equal(ls.waitingOnOthers.length, 1, 'the open review request');
  const bad = await inT7(['ask', '--to', '@laptop/t9', 'anyone?']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /no active agent at @laptop\/t9; `intercom agents` lists who can be addressed/);
});

test('agents (and who) list addresses with filters; whoami is the address others see', async () => {
  const { t7 } = await twoAgents();
  const list = await inT7(['agents']);
  assert.equal(list.code, 0, list.stderr);
  const lines = list.stdout.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^@ana\/laptop\/t7  #142  claude-code  seen \d+s  \(you\)$/);
  assert.match(lines[1], /^@ana\/laptop\/t8  #7  codex  seen \d+s$/);
  const noAge = (s) => s.replace(/seen \d+s/g, 'seen Ns');
  assert.equal(noAge((await inT7(['who'])).stdout), noAge(list.stdout));
  const person = { env: { HC_TERMINAL_ID: null } };
  const j = (await cli(['agents', '--json', '--task', '#7'], person)).json();
  assert.deepEqual(j.agents.map((a) => a.address), ['@ana/laptop/t8']);
  assert.equal((await cli(['agents', '--json', '--here', '--mine'], person)).json().agents.length, 2);
  const me = (await inT7(['whoami', '--json'])).json();
  assert.equal(me.address, '@ana/laptop/t7');
  assert.equal(me.agentId, t7);
  assert.equal((await inT7(['whoami'])).stdout.trim(), '@ana/laptop/t7');
  const sent = (await inT7(['send', '@t8', 'hi', '--json'])).json();
  assert.equal(sent.from.address, me.address);
  assert.equal((await cli(['whoami'], person)).stdout.trim(), '@ana');
  assert.match((await inT7(['me'])).stdout, /^address: @ana\/laptop\/t7$/m);
});
