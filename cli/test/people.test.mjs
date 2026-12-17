import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestApp, resetDb, tempHome, run, startDroppingProxy, startFaultProxy, closedPort } from './helpers.mjs';

let app, h;
before(async () => {
  app = await startTestApp({ defaultRepo: 'acme/api' });
  app.github.addUser('gh-ana', 'ana', { member: true });
  app.github.addUser('gh-bob', 'bob', { member: true });
});
after(() => app.close());
beforeEach(async () => { await resetDb(app.db); h = tempHome(); });
afterEach(() => h.cleanup());

const cli = (args, opts = {}) => run(args, { home: h.dir, ...opts });
const setupAndLogin = async (...who) => {
  assert.equal((await cli(['setup', app.url])).code, 0);
  for (const w of who) assert.equal((await cli(['login', '--token', `gh-${w}`])).code, 0);
};
const count = async () => Number((await app.db.query('SELECT count(*) FROM messages')).rows[0].count);

test('login writes credentials file mode 600', async () => {
  await setupAndLogin('ana');
  const f = path.join(h.dir, 'credentials', 'ana.json');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  const c = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(c.login, 'ana');
  assert.match(c.token, /^icp_/);
});

test('two logins then send without --as fails with several people message; with --as works', async () => {
  await setupAndLogin('ana', 'bob');
  const bad = await cli(['send', '@bob', 'hi']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /several people are logged in here: use --as <login>/);
  const ok = await cli(['send', '@bob', 'hi', '--as', 'ana']);
  assert.equal(ok.code, 0, ok.stderr);
});

test("send '#142' creates a task message; send @ana goes to person:ana", async () => {
  await setupAndLogin('ana');
  const a = await cli(['send', '#142', 'hello task', '--json']);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(a.json().to, 'task:#142');
  assert.equal(a.json().kind, 'status');
  const b = await cli(['send', '@ana', 'note to self', '--json']);
  assert.equal(b.json().to, 'person:ana');
  const plain = await cli(['send', '#142', 'line one\nline two']);
  assert.match(plain.stdout, /^[0-9a-f]{8} #142 status ana \d+s — line one$/m);
});

test('send with a blank recipient fails before reaching the server', async () => {
  await setupAndLogin('ana');
  for (const to of ['', '  ']) {
    const r = await cli(['send', to, 'hello']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /send needs a recipient/);
  }
  assert.equal((await cli(['history', '--json'])).json().messages.length, 0);
});

test('reply by short id and inbox/read round trip', async () => {
  await setupAndLogin('ana', 'bob');
  const q = (await cli(['send', '@bob', 'ready?', '--kind', 'question', '--as', 'ana', '--json'])).json();
  const inbox = (await cli(['inbox', '--as', 'bob', '--json'])).json();
  assert.equal(inbox.items.length, 1);
  const r = await cli(['reply', q.short, 'yes', '--as', 'bob', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json().replyTo, q.id);
  // replying read it: it left bob's inbox
  assert.equal((await cli(['inbox', '--as', 'bob', '--json'])).json().items.length, 0);
  const s = (await cli(['send', '@bob', 'fyi', '--as', 'ana', '--json'])).json();
  assert.equal((await cli(['read', s.short, '--as', 'bob'])).code, 0);
  assert.equal((await cli(['inbox', '--as', 'bob', '--json'])).json().items.length, 0);
  const hist = await cli(['history', '--as', 'ana']);
  assert.equal(hist.stdout.trim().split('\n').length, 3);
});

test('dismiss closes an open question by short id', async () => {
  await setupAndLogin('ana', 'bob');
  const q = (await cli(['send', '@ana', 'ready?', '--kind', 'question', '--as', 'bob', '--json'])).json();
  const r = await cli(['dismiss', q.short, '--as', 'ana', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json(), { ok: true, closed: true, dropped: 0, notified: false });
  assert.equal((await cli(['dismiss', q.id, '--as', 'ana'])).code, 0);
  assert.equal((await cli(['dismiss', 'ffffffff', '--as', 'ana'])).code, 1);
  assert.equal((await cli(['dismiss', '--as', 'ana'])).code, 1);
});

test('reply and send with the same --client-id twice create one message each', async () => {
  await setupAndLogin('ana', 'bob');
  const q = (await cli(['send', '@ana', 'ready?', '--kind', 'question', '--as', 'bob', '--client-id', 'panel-1', '--json'])).json();
  const again = await cli(['send', '@ana', 'ready?', '--kind', 'question', '--as', 'bob', '--client-id', 'panel-1', '--json']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.json().id, q.id);
  const r1 = await cli(['reply', '--as', 'ana', '--client-id', 'panel-2', '--json', '--', q.id, 'yes']);
  assert.equal(r1.code, 0, r1.stderr);
  const r2 = await cli(['reply', '--as', 'ana', '--client-id', 'panel-2', '--json', '--', q.id, 'yes']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(r2.json().id, r1.json().id);
  assert.equal(await count(), 2);
  assert.equal((await cli(['send', '@ana', 'x', '--as', 'bob', '--client-id', ''])).code, 1);
});

test('send retried after first attempt times out creates one message', async () => {
  await setupAndLogin('ana');
  const proxy = await startDroppingProxy(app.url);
  try {
    assert.equal((await cli(['setup', proxy.url])).code, 0);
    const r = await cli(['send', '@ana', 'once only']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(proxy.dropped, 1);
    assert.equal(await count(), 1);
  } finally { await proxy.close(); }
});

test('ls --json returns needsYou/waiting/recent', async () => {
  await setupAndLogin('ana');
  const r = await cli(['ls', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const j = r.json();
  for (const k of ['needsYou', 'waiting', 'recent']) assert.ok(Array.isArray(j[k]), k);
});

test('unreachable server exits 2', async () => {
  await setupAndLogin('ana');
  await cli(['setup', `http://127.0.0.1:${await closedPort()}`]);
  const r = await cli(['send', '@ana', 'x']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /cannot reach/);
});

test('--fast (the panel\'s reads) tries twice instead of four times, and still exits 2 when unreachable', async () => {
  await setupAndLogin('ana');
  let hits = 0;
  const proxy = await startFaultProxy(app.url, () => { hits++; return 'drop'; });
  try {
    await cli(['setup', proxy.url]);
    for (const args of [['ls', '--json'], ['inbox', '--json'], ['board', '--json']]) {
      hits = 0;
      const fast = await cli([...args, '--fast']);
      assert.equal(fast.code, 2, fast.stderr);
      assert.equal(hits, 2, `${args[0]} --fast`);
    }
    hits = 0;
    assert.equal((await cli(['ls', '--json'])).code, 2);
    assert.equal(hits, 4);
    // --fast takes no value: a flag after it is still read
    await cli(['setup', app.url]);
    const ok = await cli(['ls', '--fast', '--json']);
    assert.equal(ok.code, 0, ok.stderr);
    assert.ok(Array.isArray(ok.json().needsYou));
  } finally { await proxy.close(); }
});

test('machine add refuses to overwrite without --force; me reports state', async () => {
  await setupAndLogin('ana');
  const a = await cli(['machine', 'add', 'laptop']);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(fs.statSync(path.join(h.dir, 'machine.json')).mode & 0o777, 0o600);
  assert.equal((await cli(['machine', 'add', 'other'])).code, 1);
  assert.equal((await cli(['machine', 'add', 'other', '--force'])).code, 0);
  fs.mkdirSync(path.join(h.dir, 'agents'));
  fs.writeFileSync(path.join(h.dir, 'agents', 't7.json'), JSON.stringify({ agentId: 'ag1', task: '#142' }));
  const me = (await cli(['me', '--json'], { env: { HC_TERMINAL_ID: 't7' } })).json();
  assert.equal(me.server, app.url);
  assert.deepEqual(me.people, ['ana']);
  assert.equal(me.machine.name, 'other');
  assert.equal(me.agent.id, 'ag1');
  assert.equal((await cli(['me', '--json'])).json().agent, null);
});

test('API errors exit 1 with server message', async () => {
  await setupAndLogin('ana');
  const r = await cli(['send', '@ana', 'x', '--kind', 'bogus']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /kind must be one of/);
});

test('bare intercom prints usage on stderr and exits 1; --help exits 0', async () => {
  const bare = await cli([]);
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /usage: intercom/);
  const help = await cli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /usage: intercom/);
  assert.match(help.stdout, /--/);
});

test('send @login still reaches that person (the server decides @x is a person before trying agents)', async () => {
  await setupAndLogin('ana', 'bob');
  const r = await cli(['send', '@bob', 'hi', '--as', 'ana', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json().to, 'person:bob');
  assert.equal(r.json().toAgent, null);
});

test('a server from before agent addresses: @login falls back to person:login once, same clientId; agent forms ask for an update', async () => {
  await setupAndLogin('ana', 'bob');
  const OLD = 'to must be task:<id>, person:<login> or all';
  const posts = [];
  const proxy = await startFaultProxy(app.url, (req, body) => {
    if (req.method !== 'POST' || !req.url.endsWith('/messages')) return null;
    posts.push(body);
    return /^(@|agent:)/.test(body.to) ? { status: 400, message: OLD } : null;
  });
  try {
    assert.equal((await cli(['setup', proxy.url])).code, 0);
    const r = await cli(['send', '@bob', 'hi', '--as', 'ana', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json().to, 'person:bob');
    assert.deepEqual(posts.map((p) => p.to), ['@bob', 'person:bob']);
    assert.equal(posts[0].clientId, posts[1].clientId);
    const bad = await cli(['send', '@laptop/t3', 'hi', '--as', 'ana']);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /does not know agent addresses like @laptop\/t3: update the server/);
    assert.equal(posts.length, 3);
  } finally { await proxy.close(); }
});
