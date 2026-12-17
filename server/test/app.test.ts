import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.ts';
import { loadConfig } from '../src/config.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

test('GET /api/v1/health returns ok', async () => {
  const r = await fetch(`${t.url}/api/v1/health`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
});

test('unknown route returns 404 not_found', async () => {
  const r = await fetch(`${t.url}/api/v1/nope`);
  assert.equal(r.status, 404);
  const j = await r.json() as any;
  assert.equal(j.error.code, 'not_found');
});

test('loadConfig requires org or allowed users', () => {
  assert.throws(() => loadConfig({ DATABASE_URL: 'x' }), /INTERCOM_GITHUB_ORG/);
  const c = loadConfig({ DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana, bo' });
  assert.deepEqual(c.allowedUsers, ['ana', 'bo']);
  assert.equal(c.port, 8080);
  assert.equal(c.githubApiUrl, 'https://api.github.com');
  assert.equal(c.staleMinutes, 15);
  assert.equal(c.agentGoneMinutes, 10);
  assert.equal(c.agentMsgsPerHour, 60);
  assert.equal(c.agentChainMax, 8);
  const set = loadConfig({ DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana', INTERCOM_AGENT_MSGS_PER_HOUR: '5', INTERCOM_AGENT_CHAIN_MAX: '3' });
  assert.equal(set.agentMsgsPerHour, 5);
  assert.equal(set.agentChainMax, 3);
  assert.throws(() => loadConfig({ DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana', INTERCOM_AGENT_CHAIN_MAX: '0' }), /INTERCOM_AGENT_CHAIN_MAX/);
});

test('migrations create schema', async () => {
  const r = await t.db.query(`select count(*)::int n from information_schema.tables where table_name in ('persons','tokens','machines','tasks','agents','messages','deliveries')`);
  assert.equal(r.rows[0].n, 7);
});

test('migration 002 indexes deliveries by message and by state+agent', async () => {
  const r = await t.db.query("SELECT indexdef FROM pg_indexes WHERE tablename = 'deliveries'");
  const defs = r.rows.map((x: any) => x.indexdef).join('\n');
  assert.match(defs, /\(message_id\)/);
  assert.match(defs, /\(state, recipient_agent_id\)/);
});

test('config: sync is null when no sync variables are set', () => {
  const c = loadConfig({ DATABASE_URL: 'x', INTERCOM_GITHUB_ORG: 'acme' });
  assert.equal(c.sync, null);
});

test('config: sync settings load with defaults', () => {
  const c = loadConfig({
    DATABASE_URL: 'x', INTERCOM_GITHUB_ORG: 'acme',
    INTERCOM_GITHUB_BOT_TOKEN: 'tok', INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '7',
  });
  assert.deepEqual(c.sync, { auth: { kind: 'token', token: 'tok' }, projectOwner: 'acme', projectNumber: 7, pollSeconds: 30 });
});

test('config: partial sync settings throw and name the missing variables', () => {
  assert.throws(
    () => loadConfig({ DATABASE_URL: 'x', INTERCOM_GITHUB_ORG: 'acme', INTERCOM_GITHUB_BOT_TOKEN: 'tok' }),
    /INTERCOM_GITHUB_PROJECT_OWNER.*INTERCOM_GITHUB_PROJECT_NUMBER/,
  );
});

test('migration 003 applies on a phase-1 database', async () => {
  await t.db.migrate();
  await t.db.migrate();
  const r = await t.db.query(`select count(*)::int n from information_schema.tables where table_name in ('cards','gh_comments','outbox','start_jobs','machine_repos','sync_state')`);
  assert.equal(r.rows[0].n, 6);
});
