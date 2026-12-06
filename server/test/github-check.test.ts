import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, type Config } from '../src/config.ts';
import { checkGithub } from '../src/github-check.ts';
import { FakeGithub, STATUS_OPTIONS, testKeyPair } from './helpers.ts';
import { spawn, spawnSync } from 'node:child_process';

let gh: FakeGithub;
before(async () => { gh = new FakeGithub(); await gh.start(); });
after(async () => { await gh.close(); });

const PERMS = { issues: 'write', metadata: 'read', organization_projects: 'write' };

beforeEach(() => {
  gh.app = null;
  gh.botLogin = 'intercom-bot';
  gh.botScopes = 'repo, project';
  gh.statusOptions = [...STATUS_OPTIONS];
  gh.projectOwner = 'acme';
  gh.projectNumber = 1;
  gh.installations = [{ id: 777, account: 'acme', accountType: 'Organization', permissions: { ...PERMS } }];
  gh.tokenTtlMs = 3_600_000;
});

function botConfig(): Config {
  return loadConfig({
    DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana', INTERCOM_GITHUB_API_URL: gh.url,
    INTERCOM_GITHUB_BOT_TOKEN: gh.botToken, INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1',
  });
}

function appConfig(): Config {
  gh.useApp(testKeyPair().publicKeyPem);
  const c = botConfig();
  c.sync = { ...c.sync!, auth: { kind: 'app', appId: '12345', privateKeyPem: testKeyPair().privateKeyPem, installationId: null } };
  return c;
}

const has = (lines: string[], sub: string) => lines.some((l) => l.includes(sub));

test('check bot: identity, scopes, project and Status options are ok', async () => {
  const r = await checkGithub(botConfig(), fetch);
  assert.ok(has(r.lines, 'identity: bot intercom-bot'), r.lines.join('\n'));
  assert.ok(has(r.lines, 'project: acme/1 found'));
  assert.ok(has(r.lines, 'status options: ok'));
  assert.equal(r.problems, 0);
});

test('check bot: a missing scope is a problem', async () => {
  gh.botScopes = 'repo';
  const r = await checkGithub(botConfig(), fetch);
  assert.ok(has(r.lines, 'PROBLEM token lacks scope project'));
  assert.ok(!has(r.lines, 'lacks scope repo'));
  assert.equal(r.problems, 1);
});

test('check bot: a token that reports no scopes is a note, not a problem', async () => {
  gh.botScopes = null;
  const r = await checkGithub(botConfig(), fetch);
  assert.equal(r.problems, 0);
});

test('check bot: /user answering non-2xx is one identity problem and stops', async () => {
  for (const status of [401, 500]) {
    gh.failNext('/user', status);
    const r = await checkGithub(botConfig(), fetch);
    assert.deepEqual(r.lines, [`PROBLEM identity: GET /user answered HTTP ${status}; check INTERCOM_GITHUB_BOT_TOKEN`]);
    assert.equal(r.problems, 1);
  }
});

test('check bot: an unreadable project is a problem', async () => {
  gh.projectNumber = 9;
  const r = await checkGithub(botConfig(), fetch);
  assert.ok(has(r.lines, 'PROBLEM project acme/1 not found or not readable'), r.lines.join('\n'));
  assert.equal(r.problems, 1);
});

test('check: missing Status field, missing option, extra option', async () => {
  gh.statusOptions = null;
  let r = await checkGithub(botConfig(), fetch);
  assert.ok(has(r.lines, 'project: acme/1 found'));
  assert.ok(has(r.lines, 'PROBLEM Status field missing'));
  assert.equal(r.problems, 1);

  gh.statusOptions = ['Backlog', 'Ready', 'Done', 'In review'];
  r = await checkGithub(botConfig(), fetch);
  assert.ok(has(r.lines, 'PROBLEM Status option missing: In progress'));
  assert.ok(!has(r.lines, 'status options: ok'));
  assert.equal(r.problems, 1);

  gh.statusOptions = [...STATUS_OPTIONS, 'Blocked'];
  r = await checkGithub(botConfig(), fetch);
  assert.ok(has(r.lines, 'note: extra Status option: Blocked'));
  assert.ok(has(r.lines, 'status options: ok'));
  assert.equal(r.problems, 0);
});

test('check app: identity, permissions, project and Status options are ok', async () => {
  const r = await checkGithub(appConfig(), fetch);
  assert.ok(has(r.lines, 'identity: app acme-intercom (Acme Intercom), installation 777 on acme'), r.lines.join('\n'));
  assert.ok(has(r.lines, 'project: acme/1 found'));
  assert.ok(has(r.lines, 'status options: ok'));
  assert.equal(r.problems, 0);
});

test('check app: permission problems', async () => {
  gh.installations[0].permissions = { issues: 'read', organization_projects: 'read' };
  const r = await checkGithub(appConfig(), fetch);
  assert.ok(has(r.lines, 'PROBLEM app permission issues is read, needs write'));
  assert.ok(has(r.lines, 'PROBLEM app permission metadata is missing, needs read'));
  assert.ok(has(r.lines, 'PROBLEM app permission organization_projects is read, needs write'));
  assert.equal(r.problems, 3);
});

test('check app: admin access to organization projects is accepted', async () => {
  gh.installations[0].permissions = { issues: 'write', metadata: 'read', organization_projects: 'admin' };
  const r = await checkGithub(appConfig(), fetch);
  assert.ok(!has(r.lines, 'organization_projects'));
  assert.equal(r.problems, 0);
});

test('check app: a user account does not need organization_projects', async () => {
  gh.installations = [{ id: 5, account: 'acme', accountType: 'User', permissions: { issues: 'write', metadata: 'read' } }];
  const r = await checkGithub(appConfig(), fetch);
  assert.ok(!has(r.lines, 'organization_projects'));
  assert.equal(r.problems, 0);
});

test('check app: an App that is not installed is a problem and never prints secrets', async () => {
  gh.installations = [];
  const r = await checkGithub(appConfig(), fetch);
  assert.ok(has(r.lines, 'PROBLEM GitHub App:'), r.lines.join('\n'));
  assert.ok(r.problems >= 1);
  assert.ok(!r.lines.join('\n').includes('PRIVATE KEY'));
});

test('check: run directly with sync off prints the line and exits 1', () => {
  const r = spawnSync(process.execPath, ['src/github-check.ts'], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
    env: { PATH: process.env.PATH, INTERCOM_ALLOWED_USERS: 'x', DATABASE_URL: 'postgres://x' },
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /GitHub sync is not configured/);
});

/** Runs `node src/github-check.ts` without blocking this process, so FakeGithub can answer. */
function runCheck(env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['src/github-check.ts'], {
      cwd: new URL('..', import.meta.url), env: { PATH: process.env.PATH, DATABASE_URL: 'postgres://x', INTERCOM_ALLOWED_USERS: 'ana', ...env },
    });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const directEnv = () => ({
  INTERCOM_GITHUB_API_URL: gh.url, INTERCOM_GITHUB_BOT_TOKEN: gh.botToken,
  INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1',
});

test('check: run directly with no problems prints the lines and exits 0', async () => {
  const r = await runCheck(directEnv());
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /identity: bot intercom-bot/);
  assert.match(r.stdout, /status options: ok/);
});

test('check: run directly with a problem prints PROBLEM and exits 1', async () => {
  gh.statusOptions = ['Backlog', 'Done'];
  const r = await runCheck(directEnv());
  assert.equal(r.status, 1);
  assert.match(r.stdout, /PROBLEM Status option missing: Ready/);
});

test('check: run directly with an invalid configuration prints one line, no stack, exits 1', async () => {
  const r = await runCheck({ ...directEnv(), INTERCOM_GITHUB_APP_ID: '1' });
  assert.equal(r.status, 1);
  const out = (r.stdout + r.stderr).trim();
  assert.match(out, /INTERCOM_GITHUB_/);
  assert.equal(out.split('\n').length, 1, out);
  assert.doesNotMatch(out, /\bat .*\.ts|node:internal/);
});
