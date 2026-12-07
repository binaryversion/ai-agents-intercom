import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, resetDb, tempHome, run } from './helpers.mjs';

let app, h, polls;
let clock = 1_000_000; // the server's forced-poll limit runs on this clock; each test starts 1 min later
before(async () => {
  app = await startTestApp({}, { pollNow: () => { polls++; }, now: () => clock });
  app.config.sync = { auth: { kind: 'token', token: app.github.botToken }, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
  app.github.addUser('gh-ana', 'ana', { member: true });
});
after(() => app.close());
beforeEach(async () => {
  await resetDb(app.db);
  polls = 0;
  clock += 60_000;
  h = tempHome();
  for (const a of [['setup', app.url], ['login', '--token', 'gh-ana']]) assert.equal((await cli(a)).code, 0);
});
afterEach(() => h.cleanup());
const cli = (args) => run(args, { home: h.dir, env: { HC_TERMINAL_ID: null, INTERCOM_RETRY_BASE_MS: '1' } });

test('sync asks the server to poll GitHub now', async () => {
  const r = await cli(['sync']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /sync requested/);
  assert.equal(polls, 1);
});

test('a second sync within 10 s says it was already requested', async () => {
  assert.match((await cli(['sync'])).stdout, /sync requested/);
  const r = await cli(['sync']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /sync already requested in the last 10 s/);
  assert.equal(polls, 1);
});

test('sync --json prints ok', async () => {
  const r = await cli(['sync', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true });
});

test('sync fails when GitHub sync is not configured on the server', async () => {
  const saved = app.config.sync;
  app.config.sync = null;
  try {
    const r = await cli(['sync']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not configured/);
    assert.equal(polls, 0);
  } finally { app.config.sync = saved; }
});
