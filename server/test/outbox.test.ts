import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, resetDb, testKeyPair } from './helpers.ts';
import { createGithub } from '../src/github.ts';
import { syncOnce } from '../src/sync.ts';
import { UNEXPECTED_MAX_ATTEMPTS, outboxOnce, enqueueStatus, enqueueLabel, setComment, appendComment, enqueueBody } from '../src/outbox.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let gh: ReturnType<typeof createGithub>;
const REPO = 'acme/app';
const ID = (n: number) => `${REPO}#${n}`;

before(async () => {
  t = await startTestApp();
  t.config.sync = { auth: { kind: 'token', token: t.github.botToken }, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
  gh = createGithub(t.config, fetch);
});
after(async () => { await t.close(); });
beforeEach(async () => { gh = createGithub(t.config, fetch); await resetDb(t.db); t.github.issues = []; t.github.calls = []; t.github.repoLabels.clear(); });

const rows = async (task = ID(1)) => (await t.db.query('SELECT * FROM outbox WHERE task = $1 ORDER BY id', [task])).rows;
const tx = <T>(fn: (c: any) => Promise<T>) => t.db.tx(fn);

async function seed(n = 1) {
  const issue = t.github.addIssue({ repo: REPO, number: n, title: 'T', body: 'b', assignees: ['ana'], status: 'Backlog' });
  await syncOnce(t.db, gh, t.config);
  return issue;
}

test('outbox: set_status writes the option id to the project item', async () => {
  const issue = await seed();
  await tx((c) => enqueueStatus(c, ID(1), 'In progress'));
  assert.equal(await outboxOnce(t.db, gh), 1);
  assert.equal(issue.status, 'In progress');
  assert.equal((await rows())[0].state, 'done');
  assert.equal((await t.db.query('SELECT status FROM tasks WHERE id = $1', [ID(1)])).rows[0].status, 'In progress');
  await tx((c) => enqueueStatus(c, ID(1), 'In progress')); // equal: skipped
  assert.equal((await rows()).length, 1);
});

test('outbox: set_status with an unknown option fails the row', async () => {
  await seed();
  await tx((c) => enqueueStatus(c, ID(1), 'Nonsense'));
  await outboxOnce(t.db, gh);
  assert.equal((await rows())[0].state, 'failed');
  assert.match((await t.db.query('SELECT warning FROM cards WHERE task = $1', [ID(1)])).rows[0].warning, /^GitHub refused: /);
});

test('outbox: needs-you label is created when missing, removed idempotently', async () => {
  const issue = await seed();
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', true));
  await outboxOnce(t.db, gh);
  assert.ok(t.github.repoLabels.get(REPO)!.has('needs-you'));
  assert.deepEqual(issue.labels, ['needs-you']);
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', false));
  await outboxOnce(t.db, gh);
  assert.deepEqual(issue.labels, []);
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', false)); // already gone: 404 counts as done
  await outboxOnce(t.db, gh);
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', true)); // label exists: 422 is fine
  await outboxOnce(t.db, gh);
  assert.deepEqual((await rows()).map((r) => r.state), ['done', 'done', 'done', 'done']);
  assert.deepEqual(issue.labels, ['needs-you']);
});

test('outbox: comment_upsert creates once and then edits the same comment', async () => {
  await seed();
  await tx((c) => setComment(c, ID(1), 'start:#1', "**ana's agent (claude-code, m)**\nStarted"));
  await outboxOnce(t.db, gh);
  const [first] = t.github.comments(REPO, 1);
  assert.equal(first.body, "**ana's agent (claude-code, m)**\nStarted\n\n<!-- intercom:start:#1 -->");
  await tx((c) => appendComment(c, ID(1), 'start:#1', '\nMore'));
  await outboxOnce(t.db, gh);
  const all = t.github.comments(REPO, 1);
  assert.equal(all.length, 1);
  assert.equal(all[0].id, first.id);
  assert.match(all[0].body, /Started\nMore\n\n<!-- intercom:start:#1 -->$/);
});

test('outbox: comment_upsert coalesces pending rows for one key', async () => {
  await seed();
  await tx((c) => setComment(c, ID(1), 'k', '**x**\none'));
  await tx((c) => appendComment(c, ID(1), 'k', '\ntwo'));
  assert.equal(await outboxOnce(t.db, gh), 2);
  assert.equal(t.github.calls.filter((x) => x.method === 'POST' && x.path.endsWith('/comments')).length, 1);
  assert.match(t.github.comments(REPO, 1)[0].body, /one\ntwo/);
  assert.deepEqual((await rows()).map((r) => r.state), ['done', 'done']);
});

test('outbox: comment_upsert after crash finds marker and edits', async () => {
  await seed();
  // more comments than one page, so the marker is on page 2
  const issue = t.github.issue(REPO, 1)!;
  for (let i = 0; i < 120; i++) issue.comments.push({ id: 9000 + i, body: `human ${i}`, createdAt: new Date().toISOString() });
  await tx((c) => setComment(c, ID(1), 'start:#1', '**x**\nfirst'));
  await outboxOnce(t.db, gh);
  assert.equal(t.github.comments(REPO, 1).length, 121);
  await t.db.query("UPDATE gh_comments SET comment_id = NULL, body = '**x**\nedited' WHERE key = 'start:#1'"); // crash before the id was stored
  await t.db.query("INSERT INTO outbox(task, op, args) VALUES ($1, 'comment_upsert', '{\"key\":\"start:#1\"}')", [ID(1)]);
  await outboxOnce(t.db, gh);
  const all = t.github.comments(REPO, 1);
  assert.equal(all.length, 121);
  assert.match(all[120].body, /edited/);
  assert.ok((await t.db.query("SELECT comment_id FROM gh_comments WHERE key = 'start:#1'")).rows[0].comment_id);
});

test('outbox: rows for one task are sent in order; a retry delays only that task', async () => {
  const a = await seed(1);
  const b = await seed(2);
  await tx((c) => enqueueStatus(c, ID(1), 'Ready'));
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', true));
  await tx((c) => enqueueStatus(c, ID(2), 'Ready'));
  t.github.failNextGraphql([{ message: 'boom' }]); // first graphql call (task 1 status) is transient
  await outboxOnce(t.db, gh);
  const r1 = await rows(ID(1));
  assert.equal(r1[0].state, 'pending');
  assert.equal(r1[0].attempts, 1);
  assert.ok(new Date(r1[0].next_at).getTime() > Date.now());
  assert.equal(r1[1].state, 'pending'); // the label waits behind the status
  assert.deepEqual(a.labels, []);
  assert.equal(b.status, 'Ready'); // other task unaffected
  await t.db.query("UPDATE outbox SET next_at = now() WHERE task = $1", [ID(1)]);
  await outboxOnce(t.db, gh);
  assert.equal(a.status, 'Ready');
  assert.deepEqual(a.labels, []);
  await outboxOnce(t.db, gh);
  assert.deepEqual(a.labels, ['needs-you']);
});

test('outbox: 403 without rate-limit headers marks failed and sets the card warning', async () => {
  await seed();
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', true));
  t.github.failNext(`/repos/${REPO}/labels`, 403);
  await outboxOnce(t.db, gh);
  const [r] = await rows();
  assert.equal(r.state, 'failed');
  assert.match(r.last_error, /403/);
  assert.match((await t.db.query('SELECT warning FROM cards WHERE task = $1', [ID(1)])).rows[0].warning, /^GitHub refused: .*403/);
});

test("outbox: set_body stores GitHub's new updatedAt and the sent body", async () => {
  const issue = await seed();
  await tx((c) => enqueueBody(c, ID(1), 'new body'));
  await outboxOnce(t.db, gh);
  assert.equal(issue.body, 'new body');
  const tr = (await t.db.query('SELECT gh_updated_at, body FROM tasks WHERE id = $1', [ID(1)])).rows[0];
  assert.equal(new Date(tr.gh_updated_at).toISOString(), issue.updatedAt);
  assert.equal(tr.body, 'new body', 'the sent body is stored with its updatedAt');
});

test('outbox: enqueueStatus compares against the newest pending set_status, not only tasks.status', async () => {
  const issue = await seed(); // Backlog
  await tx((c) => enqueueStatus(c, ID(1), 'Ready'));
  await tx((c) => enqueueStatus(c, ID(1), 'Backlog')); // must not be skipped
  await tx((c) => enqueueStatus(c, ID(1), 'Backlog')); // duplicate of the newest pending: skipped
  assert.equal((await rows()).length, 2);
  while ((await outboxOnce(t.db, gh)) > 0);
  assert.equal(issue.status, 'Backlog');
});

test('outbox: a 403 secondary rate limit is retried, not failed', async () => {
  await seed();
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', false));
  t.github.failNext(`/repos/${REPO}/issues`, 403, {}, 'You have exceeded a secondary rate limit.');
  await outboxOnce(t.db, gh);
  const [r] = await rows();
  assert.equal(r.state, 'pending');
  assert.equal(r.attempts, 1);
  assert.equal((await t.db.query('SELECT warning FROM cards WHERE task = $1', [ID(1)])).rows[0].warning, null);
});

test('outbox: App mode comment is created, and after a crash the marker search edits it, not duplicates', async () => {
  t.github.useApp(testKeyPair().publicKeyPem);
  t.github.installations = [{ id: 777, account: 'acme', accountType: 'Organization', permissions: { issues: 'write' } }];
  try {
    const config = { ...t.config, sync: { ...t.config.sync!, auth: { kind: 'app' as const, appId: '12345', privateKeyPem: testKeyPair().privateKeyPem, installationId: null } } };
    const app = createGithub(config, fetch);
    t.github.addIssue({ repo: REPO, number: 1, title: 'T', body: 'b', assignees: ['ana'], status: 'Backlog' });
    await syncOnce(t.db, app, config);
    await tx((c) => setComment(c, ID(1), 'start:#1', '**x**\nfirst'));
    await outboxOnce(t.db, app);
    assert.equal(t.github.comments(REPO, 1).length, 1);
    await t.db.query("UPDATE gh_comments SET comment_id = NULL, body = '**x**\nedited' WHERE key = 'start:#1'");
    await t.db.query("INSERT INTO outbox(task, op, args) VALUES ($1, 'comment_upsert', '{\"key\":\"start:#1\"}')", [ID(1)]);
    await outboxOnce(t.db, app);
    const all = t.github.comments(REPO, 1);
    assert.equal(all.length, 1);
    assert.match(all[0].body, /edited/);
    assert.equal(t.github.mints, 1);
  } finally { t.github.app = null; t.github.installations = []; t.github.mints = 0; }
});

test('outbox: a GitHub App credential failure keeps the row pending, backs off and warns nothing', async (tc) => {
  await seed(); // with the bot client, before the fake switches to App mode
  t.github.useApp(testKeyPair().publicKeyPem);
  t.github.installations = []; // App not installed: the mint is a fatal credential error
  const lines: string[] = [];
  tc.mock.method(console, 'error', (...a: unknown[]) => { lines.push(a.join(' ')); });
  try {
    const config = { ...t.config, sync: { ...t.config.sync!, auth: { kind: 'app' as const, appId: '12345', privateKeyPem: testKeyPair().privateKeyPem, installationId: null } } };
    const app = createGithub(config, fetch);
    await tx((c) => enqueueLabel(c, ID(1), 'needs-you', true));
    await outboxOnce(t.db, app);
    const [r] = await rows();
    assert.equal(r.state, 'pending');
    assert.equal(r.attempts, 1);
    assert.match(r.last_error, /^GitHub App:/);
    assert.ok(new Date(r.next_at).getTime() - Date.now() > 3000, 'backed off');
    assert.equal((await t.db.query('SELECT warning FROM cards WHERE task = $1', [ID(1)])).rows[0].warning, null);
    assert.ok(lines.some((l) => /credential/i.test(l) && l.includes(ID(1)) && l.includes('GitHub App:')), lines.join('\n'));
    assert.ok(!lines.join('\n').includes('PRIVATE KEY'));
    // the admin fixes the installation: the same row goes through
    t.github.installations = [{ id: 777, account: 'acme', accountType: 'Organization', permissions: { issues: 'write' } }];
    await t.db.query('UPDATE outbox SET next_at = now() WHERE id = $1', [r.id]);
    await outboxOnce(t.db, app);
    assert.equal((await rows())[0].state, 'done');
  } finally { t.github.app = null; t.github.installations = []; t.github.mints = 0; }
});

test('outbox: the needs-you label is created once per repo, not on every add', async () => {
  await seed();
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', true));
  await outboxOnce(t.db, gh);
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', false));
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', true));
  while ((await outboxOnce(t.db, gh)) > 0);
  const creates = t.github.calls.filter((x: any) => /POST .*\/labels$/.test(`${x.method} ${x.path}`) && !/issues/.test(x.path));
  assert.equal(creates.length, 1);
});

test('outbox: a failure that is not a GitHub error is retried a bounded number of times, then shown on the card', async () => {
  await seed();
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', true));
  const broken = { ...gh, rest: async () => { throw new TypeError('boom'); } } as typeof gh;
  const err = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < UNEXPECTED_MAX_ATTEMPTS; i++) {
      await t.db.query("UPDATE outbox SET next_at = now() WHERE state = 'pending'");
      await outboxOnce(t.db, broken);
    }
  } finally { console.error = err; }
  const [r] = await rows();
  assert.equal(r.state, 'failed');
  assert.match((await t.db.query('SELECT warning FROM cards WHERE task = $1', [ID(1)])).rows[0].warning, /^GitHub update failed: boom/);
});

test('outbox: sending an older body save does not put the old text back while a newer save is queued', async () => {
  await seed();
  await tx(async (c) => {
    await c.query("UPDATE tasks SET body = 'first' WHERE id = $1", [ID(1)]);
    await enqueueBody(c, ID(1), 'first');
    await c.query("UPDATE tasks SET body = 'second' WHERE id = $1", [ID(1)]);
    await enqueueBody(c, ID(1), 'second');
  });
  await outboxOnce(t.db, gh); // one row per task per pass: only 'first' is sent
  assert.equal(t.github.issue(REPO, 1)!.body, 'first');
  assert.equal((await t.db.query('SELECT body FROM tasks WHERE id = $1', [ID(1)])).rows[0].body, 'second');
  await outboxOnce(t.db, gh);
  assert.equal((await t.db.query('SELECT body FROM tasks WHERE id = $1', [ID(1)])).rows[0].body, 'second');
  assert.equal(t.github.issue(REPO, 1)!.body, 'second');
});

test('outbox: many GitHub retries do not count towards giving up on an unexpected error', async () => {
  await seed();
  await tx((c) => enqueueLabel(c, ID(1), 'needs-you', true));
  await t.db.query("UPDATE outbox SET attempts = 50 WHERE state = 'pending'");
  const broken = { ...gh, rest: async () => { throw new TypeError('boom'); } } as typeof gh;
  const err = console.error;
  console.error = () => {};
  try { await outboxOnce(t.db, broken); } finally { console.error = err; }
  const [r] = await rows();
  assert.equal(r.state, 'pending');
  assert.equal(r.attempts, 51);
  assert.equal(r.unexpected_attempts, 1);
});
