import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, resetDb } from './helpers.ts';
import { createGithub } from '../src/github.ts';
import { syncOnce } from '../src/sync.ts';
import { sweepOnce } from '../src/sweep.ts';
import { outboxOnce } from '../src/outbox.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let gh: ReturnType<typeof createGithub>;
let ana: string, bob: string, machineId: string, machineTok: string;
const REPO = 'acme/app';
const ID = (n: number) => `${REPO}#${n}`;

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
const rows = async (sql: string, p: unknown[] = []) => (await t.db.query(sql, p)).rows;
let cid = 0;
const send = async (tok: string, body: any) => (await (await post('/messages', { clientId: `c${++cid}`, ...body }, tok)).json()) as any;
const regAgent = async (tok: string, task: string, terminal = 't1') =>
  ((await (await post('/agents', { task, machineId, terminal, harness: 'claude-code' }, tok)).json()) as any);

before(async () => {
  t = await startTestApp();
  t.config.sync = { auth: { kind: 'token', token: t.github.botToken }, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
  gh = createGithub(t.config, fetch);
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.github.issues = []; t.github.calls = []; t.github.repoLabels.clear();
  ana = await login('ana'); bob = await login('bob');
  const m = (await (await post('/machines', { name: 'laptop-2' }, ana)).json()) as any;
  machineId = m.id; machineTok = m.token;
});

async function seed(n = 1, status = 'Ready', assignees = ['ana']) {
  t.github.addIssue({ repo: REPO, number: n, title: `T${n}`, body: 'b', assignees, status });
  await syncOnce(t.db, gh, t.config);
  await t.db.query('DELETE FROM outbox');
}
const card = async (n = 1) => (await rows('SELECT * FROM cards WHERE task = $1', [ID(n)]))[0];
const outbox = async (n = 1) => rows('SELECT op, args FROM outbox WHERE task = $1 ORDER BY id', [ID(n)]);
const comment = async (key: string) => (await rows('SELECT body FROM gh_comments WHERE key = $1', [key]))[0]?.body;
const setCol = (col: string, n = 1) => t.db.query('UPDATE cards SET col = $2 WHERE task = $1', [ID(n), col]);

test('agent question on a card task: needs_you, label, question comment', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  assert.equal((await card()).col, 'running');
  await t.db.query('DELETE FROM outbox');
  const q = await send(ag.token, { kind: 'question', body: 'which db?' });
  assert.equal((await card()).col, 'needs_you');
  assert.deepEqual((await outbox()).map((o) => o.op), ['set_status', 'add_label', 'comment_upsert']);
  assert.equal(await comment(`q:${q.id}`), "**ana's agent (claude-code, laptop-2)** asks:\n\nwhich db?");
});

test('reply closing the question appends the answer and returns the card to running', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  const q = await send(ag.token, { kind: 'question', body: 'which db?' });
  await t.db.query('DELETE FROM outbox');
  await send(ana, { kind: 'reply', replyTo: q.id, body: 'postgres' });
  assert.equal((await card()).col, 'running');
  assert.equal(await comment(`q:${q.id}`), "**ana's agent (claude-code, laptop-2)** asks:\n\nwhich db?\n\n**ana (via intercom) answered:**\n\npostgres");
  const ops = (await outbox()).map((o) => o.op);
  assert.ok(ops.includes('remove_label') && ops.includes('comment_upsert'));
});

test('two open questions: card stays needs_you until both are answered', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  const q1 = await send(ag.token, { kind: 'question', body: 'one?' });
  const q2 = await send(ag.token, { kind: 'request', subkind: 'review', body: 'two?' });
  await send(ana, { kind: 'reply', replyTo: q1.id, body: 'a' });
  assert.equal((await card()).col, 'needs_you');
  await send(ana, { kind: 'reply', replyTo: q2.id, body: 'b' });
  assert.equal((await card()).col, 'running');
});

test('dismissing an agent question (marked replied) moves the card back to running like an answer', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  const q = await send(ag.token, { kind: 'question', body: 'which db?' });
  await t.db.query('DELETE FROM outbox');
  const r = (await (await post(`/messages/${q.id}/dismiss`, {}, ana)).json()) as any;
  assert.equal(r.closed, true);
  assert.equal(r.notified, true);
  assert.equal((await card()).col, 'running');
  assert.equal(await comment(`q:${q.id}`), "**ana's agent (claude-code, laptop-2)** asks:\n\nwhich db?\n\n**ana (via intercom)** marked this as answered outside intercom.");
  const ops = (await outbox()).map((o) => o.op);
  assert.ok(ops.includes('remove_label') && ops.includes('comment_upsert'), ops.join());
  // dismissing again changes nothing: no second comment text
  await t.db.query('DELETE FROM outbox');
  await post(`/messages/${q.id}/dismiss`, {}, ana);
  assert.deepEqual(await outbox(), []);
  assert.equal((await rows("SELECT 1 FROM messages WHERE kind = 'reply'")).length, 1, 'one notice only');
});

test('dismissing one of two open agent questions keeps the card needs_you', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  const q1 = await send(ag.token, { kind: 'question', body: 'one?' });
  await send(ag.token, { kind: 'question', body: 'two?' });
  await post(`/messages/${q1.id}/dismiss`, {}, ana);
  assert.equal((await card()).col, 'needs_you');
});

test('dismissing a question whose agent is gone leaves the card needs_you and tells nobody', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  const q = await send(ag.token, { kind: 'question', body: 'which db?' });
  await t.db.query("UPDATE agents SET state = 'gone' WHERE id = $1", [ag.id]);
  const r = (await (await post(`/messages/${q.id}/dismiss`, {}, ana)).json()) as any;
  assert.equal(r.closed, true);
  assert.equal(r.notified, false);
  assert.equal((await card()).col, 'needs_you');
  assert.match(await comment(`q:${q.id}`), /marked this as answered outside intercom\.$/);
});

test('status lines edit one where-we-are comment', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  await send(ag.token, { kind: 'status', body: 'first' });
  await send(ag.token, { kind: 'status', body: 'second' });
  assert.equal(await comment(`where:${ID(1)}`), "**ana's agent (claude-code, laptop-2)**\nWhere we are:\n\nsecond");
  assert.equal((await rows('SELECT 1 FROM gh_comments WHERE key LIKE $1', ['where:%'])).length, 1);
  assert.equal((await card()).col, 'running');
});

test('done moves to done with In review for pr-ready and Done for local', async () => {
  await seed(1); await seed(2);
  await t.db.query("UPDATE cards SET done_target = 'local' WHERE task = $1", [ID(2)]);
  const a1 = await regAgent(ana, ID(1), 't1');
  const a2 = await regAgent(ana, ID(2), 't2');
  await t.db.query('DELETE FROM outbox');
  const d1 = await send(a1.token, { kind: 'status', subkind: 'done', body: 'shipped' });
  await send(a2.token, { kind: 'status', subkind: 'done', body: 'shipped' });
  assert.equal((await card(1)).col, 'done');
  assert.equal((await card(2)).col, 'done');
  assert.deepEqual((await outbox(1)).find((o) => o.op === 'set_status')?.args, { status: 'In review' });
  assert.deepEqual((await outbox(2)).find((o) => o.op === 'set_status')?.args, { status: 'Done' });
  assert.equal(await comment(`done:${d1.id}`), "**ana's agent (claude-code, laptop-2)** finished:\n\nshipped");
});

test('agent gone while running moves the card to needs_you with a warning', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  await t.db.query('DELETE FROM outbox');
  assert.equal((await api(`/agents/${ag.id}`, { method: 'DELETE' }, ag.token)).status, 204);
  const c = await card();
  assert.equal(c.col, 'needs_you');
  assert.equal(c.warning, 'agent stopped before done');
  assert.deepEqual((await outbox()).map((o) => o.op), ['set_status', 'add_label']);
});

test('registering on a card task links the agent and moves ready to running', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1), 't9');
  const c = await card();
  assert.equal(c.col, 'running');
  assert.equal(c.agent_id, ag.id);
  assert.equal(c.machine_id, machineId);
  assert.equal(c.terminal, 't9');
  assert.deepEqual((await outbox()).map((o) => o.args.status), ['In progress']);
});

test('messages on tasks without a card change nothing in cards or outbox', async () => {
  const ag = await regAgent(ana, '#77');
  const q = await send(ag.token, { kind: 'question', body: 'hi?' });
  await send(ag.token, { kind: 'status', body: 'x' });
  await send(ana, { kind: 'reply', replyTo: q.id, body: 'y' });
  assert.equal((await rows('SELECT 1 FROM cards')).length, 0);
  assert.equal((await rows('SELECT 1 FROM outbox')).length, 0);
  assert.equal((await rows('SELECT 1 FROM gh_comments')).length, 0);
});

test('archived cards are left alone', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  await setCol('archived');
  await t.db.query('DELETE FROM outbox');
  await send(ag.token, { kind: 'question', body: 'q?' });
  assert.equal((await card()).col, 'archived');
  assert.equal((await rows('SELECT 1 FROM outbox')).length, 0);
  assert.equal((await rows('SELECT 1 FROM gh_comments')).length, 0);
});

test('assignee is a watcher and receives agent traffic on the task', async () => {
  await seed(1, 'Ready', ['bob']);
  const ag = await regAgent(ana, ID(1));
  const m = await send(ag.token, { to: `task:${ID(1)}`, kind: 'status', body: 'hello' });
  const d = await rows('SELECT recipient_login FROM deliveries WHERE message_id = $1 AND recipient_login IS NOT NULL', [m.id]);
  assert.deepEqual(d.map((x) => x.recipient_login).sort(), ['ana', 'bob']); // owner and assignee
});

test('agent on task A messaging task:B changes card A only', async () => {
  await seed(1); await seed(2);
  const ag = await regAgent(ana, ID(1));
  await t.db.query('DELETE FROM outbox');
  const q = await send(ag.token, { to: `task:${ID(2)}`, kind: 'question', body: 'other?' });
  const st = await send(ag.token, { task: ID(2), to: 'person:ana', kind: 'status', body: 'w' });
  const dn = await send(ag.token, { to: `task:${ID(2)}`, kind: 'status', subkind: 'done', body: 'd' });
  assert.equal((await card(1)).col, 'done');
  assert.equal((await card(2)).col, 'ready');
  assert.equal((await outbox(2)).length, 0);
  assert.equal(await comment(`q:${q.id}`), `**ana's agent (claude-code, laptop-2)** asks:\n\nother?`);
  assert.equal((await rows('SELECT task FROM gh_comments WHERE key = $1', [`q:${q.id}`]))[0].task, ID(1));
  assert.equal((await rows('SELECT 1 FROM gh_comments WHERE task = $1', [ID(2)])).length, 0);
  // the agent's own task gets the status and done comments, whatever task the message named
  assert.equal((await rows('SELECT task FROM gh_comments WHERE key = $1', [`where:${ID(1)}`]))[0].task, ID(1));
  assert.equal((await rows('SELECT task FROM gh_comments WHERE key = $1', [`done:${dn.id}`]))[0].task, ID(1));
  assert.notEqual(st.id, dn.id);
});

test('reply to a leftover question while the agent is gone appends but keeps needs_you', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  const q = await send(ag.token, { kind: 'question', body: 'which db?' });
  await api(`/agents/${ag.id}`, { method: 'DELETE' }, ag.token);
  await t.db.query("UPDATE cards SET warning = 'agent stopped before done' WHERE task = $1", [ID(1)]);
  await t.db.query('DELETE FROM outbox');
  await send(ana, { kind: 'reply', replyTo: q.id, body: 'postgres' });
  const c = await card();
  assert.equal(c.col, 'needs_you');
  assert.equal(c.warning, 'agent stopped before done');
  assert.match(await comment(`q:${q.id}`), /answered:\*\*\n\npostgres$/);
  assert.deepEqual((await outbox()).map((o) => o.op), ['comment_upsert']);
});

test('server notices from person intercom do not drive cards', async () => {
  await seed();
  await regAgent(ana, ID(1));
  const sys = await login('intercom');
  await t.db.query('DELETE FROM outbox');
  await send(sys, { to: `task:${ID(1)}`, kind: 'status', body: 'GitHub changed' });
  await send(sys, { to: `task:${ID(1)}`, kind: 'question', body: '?' });
  await send(sys, { to: `task:${ID(1)}`, kind: 'status', subkind: 'done', body: 'x' });
  assert.equal((await card()).col, 'running');
  assert.equal((await outbox()).length, 0);
  assert.equal((await rows('SELECT 1 FROM gh_comments')).length, 0);
});

test('done while needs_you removes the label', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  await send(ag.token, { kind: 'question', body: 'q?' });
  await t.db.query('DELETE FROM outbox');
  await send(ag.token, { kind: 'status', subkind: 'done', body: 'fin' });
  assert.equal((await card()).col, 'done');
  assert.ok((await outbox()).some((o) => o.op === 'remove_label' && o.args.name === 'needs-you'));
});

test('agent gone via sweep moves a running card to needs_you', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  await t.db.query("UPDATE agents SET last_seen_at = now() - interval '1 day' WHERE id = $1", [ag.id]);
  await sweepOnce(t.db, t.config);
  const c = await card();
  assert.equal(c.col, 'needs_you');
  assert.equal(c.warning, 'agent stopped before done');
});

test('agent gone via machine report moves a running card to needs_you', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  assert.equal((await post(`/machines/${machineId}/report`, { seen: [], gone: [ag.id] }, machineTok)).status, 200);
  const c = await card();
  assert.equal(c.col, 'needs_you');
  assert.equal(c.warning, 'agent stopped before done');
});

test('replacement agent after a stop returns the card to running and clears the label', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1), 't1');
  await api(`/agents/${ag.id}`, { method: 'DELETE' }, ag.token);
  assert.equal((await card()).col, 'needs_you');
  await t.db.query('DELETE FROM outbox');
  const ag2 = await regAgent(ana, ID(1), 't2');
  const c = await card();
  assert.equal(c.col, 'running');
  assert.equal(c.warning, null);
  assert.equal(c.agent_id, ag2.id);
  assert.ok((await outbox()).some((o) => o.op === 'remove_label'));
});

test('reply to a question on a task without a card changes nothing', async () => {
  await seed();
  const ag = await regAgent(ana, '#77', 't5');
  const q = await send(ag.token, { kind: 'question', body: 'hi?' });
  await t.db.query('DELETE FROM outbox');
  await send(ana, { kind: 'reply', replyTo: q.id, body: 'yo' });
  assert.equal((await rows('SELECT 1 FROM outbox')).length, 0);
  assert.equal((await rows('SELECT 1 FROM gh_comments')).length, 0);
  assert.equal((await card()).col, 'ready');
});

test('re-registering the agent of a done card keeps the card done', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1), 't1');
  await send(ag.token, { kind: 'status', subkind: 'done', body: 'fin' });
  assert.equal((await card()).col, 'done');
  await t.db.query('DELETE FROM outbox');
  const again = await regAgent(ana, ID(1), 't1'); // the waker revives the same session after sleep
  assert.equal(again.id, ag.id);
  assert.equal((await card()).col, 'done');
  await regAgent(ana, ID(1), 't2');
  assert.equal((await card()).col, 'done');
  assert.deepEqual(await outbox(), []);
});

test('done or a question on a card GitHub already finished posts only the comment', async () => {
  await seed(1); await seed(2);
  const a1 = await regAgent(ana, ID(1), 't1');
  const a2 = await regAgent(ana, ID(2), 't2');
  t.github.setIssue(REPO, 1, { state: 'closed' }); // closed on GitHub while its agent runs
  t.github.setIssue(REPO, 2, { status: 'Done' });  // Status Done, issue still open
  await syncOnce(t.db, gh, t.config);
  assert.equal((await card(1)).col, 'done');
  assert.equal((await card(2)).col, 'done');
  await t.db.query('DELETE FROM outbox');
  const d = await send(a1.token, { kind: 'status', subkind: 'done', body: 'fin' });
  const q = await send(a1.token, { kind: 'question', body: 'still?' });
  const q2 = await send(a2.token, { kind: 'question', body: 'more?' });
  const d2 = await send(a2.token, { kind: 'status', subkind: 'done', body: 'fin2' });
  for (const n of [1, 2]) {
    assert.equal((await card(n)).col, 'done');
    assert.deepEqual((await outbox(n)).map((o) => o.op), ['comment_upsert', 'comment_upsert'], `card ${n}`);
  }
  assert.match(await comment(`done:${d.id}`), /finished:\n\nfin$/);
  assert.match(await comment(`q:${q.id}`), /asks:\n\nstill\?$/);
  assert.ok(await comment(`q:${q2.id}`)); assert.ok(await comment(`done:${d2.id}`));
});

test('GitHub Status stays In progress while the card waits in needs_you', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  await send(ag.token, { kind: 'question', body: 'which db?' });
  while ((await outboxOnce(t.db, gh)) > 0);
  assert.equal((await card()).col, 'needs_you');
  assert.equal(t.github.issue(REPO, 1)!.status, 'In progress');
  assert.deepEqual(t.github.labels(REPO, 1), ['needs-you']);
});

test('done clears a stale agent-stopped warning, and only that one', async () => {
  await seed();
  const ag = await regAgent(ana, ID(1));
  await t.db.query("UPDATE cards SET warning = 'agent stopped before done' WHERE task = $1", [ID(1)]);
  await send(ag.token, { kind: 'status', subkind: 'done', body: 'shipped' });
  const c = await card();
  assert.equal(c.col, 'done');
  assert.equal(c.warning, null);
  await seed(2);
  const ag2 = await regAgent(ana, ID(2), 't2');
  await t.db.query("UPDATE cards SET warning = 'GitHub refused: nope' WHERE task = $1", [ID(2)]);
  await send(ag2.token, { kind: 'status', subkind: 'done', body: 'shipped' });
  assert.equal((await card(2)).warning, 'GitHub refused: nope'); // only the stale stop warning goes
});

// #169: messages to one agent are between agents; the card and GitHub never see them
test('agent-to-agent question and status leave the card, its comments and the outbox alone', async () => {
  await seed(1); await seed(2);
  const a1 = await regAgent(ana, ID(1), 't1');
  const a2 = await regAgent(bob, ID(2), 't2');
  await t.db.query('DELETE FROM outbox');
  const q = await send(a1.token, { to: '@laptop-2/t2', kind: 'question', body: 'frozen?' });
  assert.equal(q.to, '@bob/laptop-2/t2');
  await send(a1.token, { to: '@laptop-2/t2', kind: 'status', body: 'I changed the schema' });
  await send(a2.token, { kind: 'reply', replyTo: q.id, body: 'yes' });
  assert.equal((await card(1)).col, 'running'); assert.equal((await card(2)).col, 'running');
  assert.deepEqual(await outbox(1), []); assert.deepEqual(await outbox(2), []);
  assert.equal(await comment(`q:${q.id}`), undefined);
  const cards = ((await (await api('/board', {}, ana)).json()) as any).cards;
  assert.equal(cards.find((c: any) => c.task === ID(2)).lastStatus, null, 'a status sent to one agent is not the card\'s last status');
});

test('an open agent-to-agent question does not keep the card waiting after the person answers', async () => {
  await seed(1); await seed(2);
  const a1 = await regAgent(ana, ID(1), 't1');
  await regAgent(bob, ID(2), 't2');
  await send(a1.token, { to: '@laptop-2/t2', kind: 'question', body: 'to a colleague' });
  const mine = await send(a1.token, { kind: 'question', body: 'to my person' });
  assert.equal((await card(1)).col, 'needs_you');
  await send(ana, { kind: 'reply', replyTo: mine.id, body: 'ok' });
  assert.equal((await card(1)).col, 'running');
});
