import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestApp, resetDb, tempHome, run, fakeHc, makeRepo } from './helpers.mjs';
import { createGithub } from '../../server/src/github.ts';
import { syncOnce } from '../../server/src/sync.ts';

let app, gh, h, hc;
const REPO = 'acme/api';
before(async () => {
  app = await startTestApp({ defaultRepo: REPO });
  app.config.sync = { auth: { kind: 'token', token: app.github.botToken }, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
  gh = createGithub(app.config, fetch);
  app.github.addUser('gh-ana', 'ana', { member: true });
});
after(() => app.close());
beforeEach(async () => {
  await resetDb(app.db);
  app.github.issues = []; app.github.calls = []; app.github.repoLabels.clear();
  h = tempHome();
  hc = fakeHc(h.dir, []);
  for (const a of [['setup', app.url], ['login', '--token', 'gh-ana'], ['machine', 'add', 'laptop-2'], ['repo', 'add', REPO, makeRepo(h.dir)]]) {
    assert.equal((await cli(a)).code, 0);
  }
  assert.equal((await cli(['wake'])).code, 0); // reports the repo list
});
afterEach(() => h.cleanup());
const cli = (args) => run(args, { home: h.dir, env: { HC_TERMINAL_ID: null, ...hc?.env } });
const seed = async (n, title, status) => {
  app.github.addIssue({ repo: REPO, number: n, title, body: 'b', assignees: ['ana'], status });
  await syncOnce(app.db, gh, app.config);
};

test('board prints cards grouped by column', async () => {
  await seed(2, 'Second', 'Backlog');
  await seed(1, 'First', 'Ready');
  await seed(3, 'Third', 'Backlog');
  await app.db.query("UPDATE cards SET col = 'needs_you', machine_id = (SELECT id FROM machines LIMIT 1), terminal = 't7' WHERE task = $1", [`${REPO}#3`]);
  const r = await cli(['board']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), [
    '#2  todo  Second',
    '#1  ready  First',
    '#3  needs_you  Third  [laptop-2/t7]',
  ]);
  const j = (await cli(['board', '--json'])).json();
  assert.equal(j.cards.length, 3);
  assert.equal(j.machines[0].name, 'laptop-2');
});

test('approve with an empty --model clears the model', async () => {
  await seed(1, 'First', 'Backlog');
  const a = await cli(['approve', '#1', '--model', 'claude-opus-5-5', '--json']);
  assert.equal(a.json().model, 'claude-opus-5-5');
  const b = await cli(['approve', '#1', '--model', '', '--json']);
  assert.equal(b.code, 0, b.stderr);
  assert.equal(b.json().model, null);
});

test('approve and start call the server', async () => {
  await seed(1, 'First', 'Backlog');
  const a = await cli(['approve', '#1', '--target', 'draft-pr', '--harness', 'codex', '--model', 'gpt-5.5', '--json']);
  assert.equal(a.code, 0, a.stderr);
  assert.deepEqual([a.json().column, a.json().doneTarget, a.json().harness, a.json().model], ['ready', 'draft-pr', 'codex', 'gpt-5.5']);
  const bad = await cli(['start', '#1', '--machine', 'nope']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /no machine nope/);
  const s = await cli(['start', '#1', '--machine', 'laptop-2', '--json']);
  assert.equal(s.code, 0, s.stderr);
  assert.equal(s.json().column, 'running');
  assert.equal(s.json().job.state, 'pending');
  assert.equal((await cli(['start', '#1', '--machine', 'laptop-2'])).code, 1); // second start: conflict
  await seed(2, 'Other', 'Backlog');
  const ar = await cli(['archive', '#2', '--json']);
  assert.equal(ar.json().column, 'archived');
});

test('issue prints the GitHub issue and timeline; --json is the server answer', async () => {
  await seed(1, 'First', 'Backlog');
  const issue = app.github.issue(REPO, 1);
  issue.author = 'carol';
  issue.timeline = [{ __typename: 'IssueComment', createdAt: '2024-03-02T10:00:00Z', author: { login: 'bob' }, body: 'hello there' }];
  const j = await cli(['issue', '#1', '--json']);
  assert.equal(j.code, 0, j.stderr);
  assert.equal(j.json().title, 'First');
  assert.equal(j.json().timeline[0].body, 'hello there');
  const r = await cli(['issue', '#1']);
  assert.match(r.stdout, /acme\/api#1  First  \[open\]  opened by carol/);
  assert.match(r.stdout, /bob  comment\nhello there/);
  assert.equal((await cli(['issue', '#99'])).code, 1);
  assert.equal((await cli(['issue'])).code, 1);
});

test('comment queues a comment with the (via intercom) attribution', async () => {
  await seed(1, 'First', 'Backlog');
  const r = await cli(['comment', '#1', 'looks', 'good']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /comment queued/);
  const [row] = (await app.db.query('SELECT body FROM gh_comments')).rows;
  assert.equal(row.body, '**ana (via intercom)**\n\nlooks good');
  assert.equal((await cli(['comment', '#1'])).code, 1);
  assert.equal((await cli(['comment', '#99', 'x'])).code, 1);
});

test('comment reads --file and stdin, and one --client-id is one comment', async () => {
  await seed(1, 'First', 'Backlog');
  const file = path.join(h.dir, 'c.txt');
  fs.writeFileSync(file, 'from a file\n\nsecond paragraph');
  assert.equal((await cli(['comment', '#1', '--file', file, '--client-id', 'k1'])).code, 0);
  assert.equal((await cli(['comment', '#1', '--file', file, '--client-id', 'k1'])).code, 0); // a repeat
  assert.equal((await cli(['comment', '#1', 'other', '--client-id', 'k2'])).code, 0);
  const rows = (await app.db.query('SELECT body FROM gh_comments ORDER BY key')).rows.map((r) => r.body);
  assert.deepEqual(rows, ['**ana (via intercom)**\n\nfrom a file\n\nsecond paragraph', '**ana (via intercom)**\n\nother']);
  const e = await cli(['comment', '#1', '--file', path.join(h.dir, 'missing')]);
  assert.equal(e.code, 1);
  assert.match(e.stderr, /cannot read/);
  fs.writeFileSync(file, '  \n');
  assert.equal((await cli(['comment', '#1', '--file', file])).code, 1);
});
