import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestApp, resetDb, tempHome, run, fakeHc, makeRepo } from './helpers.mjs';

let app, h, hc;
before(async () => {
  app = await startTestApp({ defaultRepo: 'acme/api' });
  app.github.addUser('gh-ana', 'ana', { member: true });
});
after(() => app.close());
beforeEach(async () => {
  await resetDb(app.db);
  h = tempHome();
  hc = fakeHc(h.dir, []);
  assert.equal((await cli(['setup', app.url])).code, 0);
  assert.equal((await cli(['login', '--token', 'gh-ana'])).code, 0);
  assert.equal((await cli(['machine', 'add', 'laptop'])).code, 0);
});
afterEach(() => h.cleanup());
const cli = (args) => run(args, { home: h.dir, env: { HC_TERMINAL_ID: null, ...hc?.env } });

test('repo add rejects a folder that is not a git work tree', async () => {
  const plain = path.join(h.dir, 'plain');
  fs.mkdirSync(plain);
  const r = await cli(['repo', 'add', 'acme/api', plain]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not a git work tree/);
  assert.equal(fs.existsSync(path.join(h.dir, 'repos.json')), false);
});

test('repo add/ls/rm round-trip', async () => {
  const repo = makeRepo(h.dir);
  assert.equal((await cli(['repo', 'add', 'acme/api', repo])).code, 0);
  assert.equal(fs.statSync(path.join(h.dir, 'repos.json')).mode & 0o777, 0o600);
  assert.deepEqual((await cli(['repo', 'ls', '--json'])).json(), { 'acme/api': repo });
  assert.match((await cli(['repo', 'ls'])).stdout, new RegExp(`acme/api  ${repo}`));
  assert.equal((await cli(['repo', 'rm', 'acme/api'])).code, 0);
  assert.deepEqual((await cli(['repo', 'ls', '--json'])).json(), {});
  assert.equal((await cli(['repo', 'rm', 'acme/api'])).code, 1);
});

test('wake report includes the repo list', async () => {
  const repo = makeRepo(h.dir);
  await cli(['repo', 'add', 'acme/api', repo]);
  const w = await cli(['wake']);
  assert.equal(w.code, 0, w.stderr);
  const rows = (await app.db.query('SELECT repo FROM machine_repos')).rows;
  assert.deepEqual(rows, [{ repo: 'acme/api' }]);
});
