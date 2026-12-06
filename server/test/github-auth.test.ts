import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { loadConfig } from '../src/config.ts';
import { appJwt, createTokenSource } from '../src/github-auth.ts';
import type { GhError } from '../src/github.ts';
import { FakeGithub, testKeyPair } from './helpers.ts';

let gh: FakeGithub;
before(async () => { gh = new FakeGithub(); await gh.start(); });
after(async () => { await gh.close(); });
beforeEach(() => {
  gh.useApp(testKeyPair().publicKeyPem);
  gh.installations = [{ id: 777, account: 'acme', accountType: 'Organization', permissions: { issues: 'write', metadata: 'read', organization_projects: 'write' } }];
  gh.tokenTtlMs = 3_600_000;
  gh.mints = 0;
  gh.calls = [];
});


function source(extra: Record<string, string> = {}, opts: { now?: () => number; privateKeyPem?: string; appId?: string; fetch?: typeof fetch; log?: (l: string) => void } = {}) {
  const config = loadConfig({
    DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana', INTERCOM_GITHUB_API_URL: gh.url,
    INTERCOM_GITHUB_BOT_TOKEN: gh.botToken, INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1',
  });
  // build the App credential directly: loadConfig reads key files, tests supply the PEM
  config.sync = { ...config.sync!, auth: {
    kind: 'app', appId: opts.appId ?? '12345', privateKeyPem: opts.privateKeyPem ?? testKeyPair().privateKeyPem,
    installationId: extra.installationId ? Number(extra.installationId) : null,
  } };
  return createTokenSource(config, opts.fetch ?? fetch, { now: opts.now, log: opts.log });
}

async function fails(p: Promise<unknown>): Promise<GhError> {
  try { await p; } catch (e) { return e as GhError; }
  assert.fail('expected rejection');
}

test('appJwt: header and claims are exact and the signature verifies', () => {
  const nowMs = 1_800_000_000_000;
  const jwt = appJwt('12345', testKeyPair().privateKeyPem, nowMs);
  const [h, c, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url').toString()), { iat: 1_800_000_000 - 60, exp: 1_800_000_000 + 540, iss: '12345' });
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), createPublicKey(testKeyPair().publicKeyPem), Buffer.from(sig, 'base64url')));
  assert.ok(!jwt.includes('=') && !jwt.includes('+') && !jwt.includes('/'));
});

test('token mode returns the bot token and has no app or installation', async () => {
  const config = loadConfig({
    DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana', INTERCOM_GITHUB_API_URL: gh.url,
    INTERCOM_GITHUB_BOT_TOKEN: 'abc', INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1',
  });
  const ts = createTokenSource(config, fetch);
  assert.equal(ts.mode, 'token');
  assert.equal(await ts.token(), 'abc');
  ts.invalidate('abc');
  assert.equal(await ts.token(), 'abc');
  assert.equal(ts.app, undefined);
  assert.equal(ts.installation, undefined);
});

test('installation is discovered through /orgs and cached', async () => {
  const ts = source();
  assert.equal(ts.mode, 'app');
  assert.match(await ts.token(), /^ghs_/);
  assert.deepEqual(gh.calls.map((c) => `${c.method} ${c.path}`), ['GET /orgs/acme/installation', 'POST /app/installations/777/access_tokens']);
  gh.tokenTtlMs = 1000;
  const first = await ts.token();
  assert.equal(first, 'ghs_1');
});

test('installation discovery falls back to /users on 404', async () => {
  gh.installations = [{ id: 888, account: 'acme', accountType: 'User', permissions: { issues: 'write', metadata: 'read' } }];
  const ts = source();
  await ts.token();
  assert.deepEqual(gh.calls.map((c) => `${c.method} ${c.path}`), ['GET /orgs/acme/installation', 'GET /users/acme/installation', 'POST /app/installations/888/access_tokens']);
  assert.equal((await ts.installation!()).accountType, 'User');
});

test('a configured installation id skips discovery', async () => {
  const ts = source({ installationId: '777' });
  await ts.token();
  assert.deepEqual(gh.calls.map((c) => `${c.method} ${c.path}`), ['POST /app/installations/777/access_tokens']);
  const inst = await ts.installation!();
  assert.deepEqual([inst.id, inst.account, inst.accountType], [777, 'acme', 'Organization']);
});

test('token is reused while more than 5 minutes are left and renewed at 5 minutes or less', async () => {
  gh.tokenTtlMs = 330_000; // 5.5 minutes
  let drift = 0;
  const ts = source({}, { now: () => Date.now() + drift });
  const a = await ts.token();
  assert.equal(await ts.token(), a);
  assert.equal(gh.mints, 1);
  drift = 29_000; // 301 s left
  assert.equal(await ts.token(), a);
  assert.equal(gh.mints, 1);
  drift = 30_000; // 300 s left
  const b = await ts.token();
  assert.notEqual(b, a);
  assert.equal(gh.mints, 2);
});

test('concurrent calls share one mint', async () => {
  const ts = source();
  const tokens = await Promise.all(Array.from({ length: 20 }, () => ts.token()));
  assert.equal(gh.mints, 1);
  assert.equal(new Set(tokens).size, 1);
});

test('invalidate drops the cache only when it still holds that token', async () => {
  const ts = source();
  const a = await ts.token();
  ts.invalidate('some-other-token');
  assert.equal(await ts.token(), a);
  assert.equal(gh.mints, 1);
  ts.invalidate(a);
  const b = await ts.token();
  assert.notEqual(b, a);
  assert.equal(gh.mints, 2);
  ts.invalidate(a); // stale: must not drop b
  assert.equal(await ts.token(), b);
  assert.equal(gh.mints, 2);
});

test('mint 401 (bad key) is fatal and says what to check', async () => {
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const e = await fails(source({}, { privateKeyPem: other }).token());
  assert.equal(e.kind, 'fatal');
  assert.equal(e.status, 401);
  assert.match(e.message, /^GitHub App: /);
  assert.match(e.message, /INTERCOM_GITHUB_APP_ID/);
  assert.match(e.message, /private key/);
  assert.match(e.message, /clock/);
});

test('mint 404 (App not installed) is fatal and names the owner', async () => {
  gh.installations = [];
  const e = await fails(source().token());
  assert.equal(e.kind, 'fatal');
  assert.match(e.message, /^GitHub App: /);
  assert.match(e.message, /install the App on acme/i);
  gh.installations = [{ id: 777, account: 'acme', accountType: 'Organization', permissions: {} }];
  const e2 = await fails(source({ installationId: '999' }).token());
  assert.equal(e2.kind, 'fatal');
  assert.match(e2.message, /install the App on acme/i);
});

test('mint 500 is retryable and the next call can succeed', async () => {
  const ts = source({ installationId: '777' });
  gh.failNext('/app/installations/', 500);
  const e = await fails(ts.token());
  assert.equal(e.kind, 'retry');
  assert.match(await ts.token(), /^ghs_/);
});

test('mint error message has no token or jwt', async () => {
  const jwtSeen: string[] = [];
  const spy: typeof fetch = async (url, init) => {
    jwtSeen.push(String((init?.headers as Record<string, string>).authorization).replace(/^Bearer /, ''));
    return fetch(url, init);
  };
  const config = loadConfig({
    DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana', INTERCOM_GITHUB_API_URL: gh.url,
    INTERCOM_GITHUB_BOT_TOKEN: 'x', INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1',
  });
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  config.sync = { ...config.sync!, auth: { kind: 'app', appId: '12345', privateKeyPem: pem, installationId: 777 } };
  const e = await fails(createTokenSource(config, spy).token());
  assert.ok(jwtSeen.length === 1 && jwtSeen[0].split('.').length === 3);
  for (const text of [e.message, e.stack ?? '']) {
    assert.ok(!text.includes(jwtSeen[0]), 'jwt leaked');
    assert.ok(!text.includes(jwtSeen[0].split('.')[2]), 'signature leaked');
    assert.ok(!text.includes('BEGIN'), 'key leaked');
  }
  // a successful token never shows up in a later failure
  const ts = source({ installationId: '777' });
  const tok = await ts.token();
  gh.installations = [];
  ts.invalidate(tok);
  const e2 = await fails(ts.token());
  assert.ok(!e2.message.includes(tok) && !(e2.stack ?? '').includes(tok));
});

test('installation() returns account, type and permissions from the last mint', async () => {
  const ts = source();
  const inst = await ts.installation!();
  assert.deepEqual(inst, { id: 777, account: 'acme', accountType: 'Organization', permissions: { issues: 'write', metadata: 'read', organization_projects: 'write' } });
  gh.installations[0].permissions = { issues: 'read', metadata: 'read' };
  ts.invalidate(await ts.token());
  assert.deepEqual((await ts.installation!()).permissions, { issues: 'read', metadata: 'read' });
});

test('app() returns the slug and name', async () => {
  assert.deepEqual(await source().app!(), { slug: 'acme-intercom', name: 'Acme Intercom' });
});

/** fetch that answers requests whose path matches with a fixed 200 JSON body, and passes the rest to the fake. */
const answering = (pathRe: RegExp, body: unknown): typeof fetch => async (url, init) =>
  pathRe.test(new URL(String(url)).pathname) ? new Response(JSON.stringify(body), { status: 200 }) : fetch(url, init);

function assertRetryApp(e: GhError) {
  assert.equal(e.name, 'Error');
  assert.equal(e.kind, 'retry');
  assert.match(e.message, /^GitHub App: /);
}

test('malformed installation discovery bodies are retryable GitHub App errors', async () => {
  const bad: unknown[] = [{}, { id: 'x', account: { login: 'acme' } }, { id: -3, account: { login: 'acme' } }, { id: 0, account: { login: 'acme' } }, { id: 7.5, account: { login: 'acme' } }, { id: 5 }, { id: 5, account: { login: '' } }, null, []];
  for (const body of bad) {
    assertRetryApp(await fails(source({}, { fetch: answering(/\/orgs\/acme\/installation$/, body) }).token()));
  }
});

test('malformed configured-installation lookup is a retryable GitHub App error', async () => {
  const ts = source({ installationId: '777' }, { fetch: answering(/^\/app\/installations\/777$/, { id: 'nope' }) });
  assertRetryApp(await fails(ts.installation!()));
});

test('malformed GET /app body is a retryable GitHub App error', async () => {
  for (const body of [{}, { slug: '' }, { slug: 5 }]) {
    assertRetryApp(await fails(source({}, { fetch: answering(/^\/app$/, body) }).app!()));
  }
});

test('renewal inside the 5 minute window falls back to the cached token on a retryable mint failure', async () => {
  gh.tokenTtlMs = 330_000;
  let drift = 0;
  const ts = source({ installationId: '777' }, { now: () => Date.now() + drift });
  const a = await ts.token();
  drift = 40_000; // 290 s left, still valid
  gh.failNext('/app/installations/', 500);
  assert.equal(await ts.token(), a);
  assert.equal(gh.mints, 1);
  drift = 40_000;
  assert.notEqual(await ts.token(), a); // next call mints for real
  assert.equal(gh.mints, 2);
});

test('falling back to the cached token on a retryable mint failure is logged once, without the token', async () => {
  gh.tokenTtlMs = 330_000;
  let drift = 0;
  const logged: string[] = [];
  const ts = source({ installationId: '777' }, { now: () => Date.now() + drift, log: (l) => logged.push(l) });
  const a = await ts.token();
  drift = 40_000;
  gh.failNext('/app/installations/', 500);
  assert.equal(await ts.token(), a);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /GitHub App: .*renew.*using the cached installation token/i);
  assert.ok(!logged[0].includes(a));
});

test('fatal mint errors are credential errors; retry errors and API errors are not', async () => {
  for (const status of [401, 403, 404]) {
    const ts = source({ installationId: '777' });
    gh.failNext('/app/installations/', status);
    const e = await fails(ts.token());
    assert.equal(e.kind, 'fatal');
    assert.equal((e as GhError & { credential?: boolean }).credential, true, `status ${status}`);
  }
  gh.installations = [];
  const none = await fails(source().token());
  assert.equal((none as GhError & { credential?: boolean }).credential, true);
  gh.installations = [{ id: 777, account: 'acme', accountType: 'Organization', permissions: {} }];
  const ts = source({ installationId: '777' });
  gh.failNext('/app/installations/', 500);
  assert.equal((await fails(ts.token())as GhError & { credential?: boolean }).credential, undefined);
});

test('a retryable mint failure after the cached token expired still throws', async () => {
  gh.tokenTtlMs = 330_000;
  let drift = 0;
  const ts = source({ installationId: '777' }, { now: () => Date.now() + drift });
  await ts.token();
  drift = 331_000;
  gh.failNext('/app/installations/', 500);
  assert.equal((await fails(ts.token())).kind, 'retry');
});

test('a fatal mint failure inside the renewal window still uses the valid cached token', async () => {
  gh.tokenTtlMs = 330_000;
  let drift = 0;
  const ts = source({ installationId: '777' }, { now: () => Date.now() + drift });
  const a = await ts.token();
  drift = 40_000;
  gh.failNext('/app/installations/', 403);
  assert.equal(await ts.token(), a);
  drift = 331_000; // expired: now the fatal error surfaces
  gh.failNext('/app/installations/', 403);
  assert.equal((await fails(ts.token())).kind, 'fatal');
});

test('concurrent token() calls share one failing mint and all reject', async () => {
  const ts = source({ installationId: '777' });
  gh.failNext('/app/installations/', 500);
  const r = await Promise.allSettled([ts.token(), ts.token(), ts.token()]);
  assert.ok(r.every((x) => x.status === 'rejected'));
  assert.equal(gh.calls.filter((c) => c.path.endsWith('/access_tokens')).length, 1);
  assert.ok((await ts.token()).length > 0); // the failure is not cached
});

test('a 429 on mint is retryable and carries retry-after and the GitHub App prefix', async () => {
  const ts = source({ installationId: '777' });
  gh.failNext('/app/installations/', 429, { 'retry-after': '7' });
  const e = await fails(ts.token());
  assert.equal(e.kind, 'retry');
  assert.equal(e.retryAfterMs, 7000);
  assert.match(e.message, /^GitHub App: /);
});

test('installation() works detached from the token source', async () => {
  const { installation } = source();
  assert.equal((await installation!()).id, 777);
});

test('the installation id is discovered once across two mints', async () => {
  gh.tokenTtlMs = 1000; // always inside the renewal window
  const ts = source();
  const a = await ts.token();
  const b = await ts.token();
  assert.notEqual(a, b);
  assert.equal(gh.mints, 2);
  assert.equal(gh.calls.filter((c) => c.path === '/orgs/acme/installation').length, 1);
});
