import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
before(async () => {
  t = await startTestApp();
  t.github.addUser('gh-ana', 'ana', { member: true });
  t.github.addUser('gh-eve', 'eve', { member: false });
});
after(async () => { await t.close(); });

const api = (path: string, init: RequestInit = {}, token?: string) =>
  fetch(`${t.url}/api/v1${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
const login = async (githubToken: string) => api('/login', { method: 'POST', body: JSON.stringify({ githubToken }) });

test('login with member GitHub token returns icp_ token', async () => {
  const r = await login('gh-ana');
  assert.equal(r.status, 200);
  const j = await r.json() as any;
  assert.equal(j.login, 'ana');
  assert.match(j.token, /^icp_/);
});

test('login of non-member is 403 forbidden', async () => {
  const r = await login('gh-eve');
  assert.equal(r.status, 403);
  assert.equal(((await r.json()) as any).error.code, 'forbidden');
});

test('allowed-users mode accepts listed login without org call', async () => {
  const t2 = await startTestApp({ githubOrg: null, allowedUsers: ['eve'] });
  try {
    t2.github.addUser('gh-eve', 'eve', { member: false });
    t2.github.addUser('gh-zed', 'zed', { member: true });
    const post = (tok: string) => fetch(`${t2.url}/api/v1/login`, { method: 'POST', body: JSON.stringify({ githubToken: tok }) });
    const r = await post('gh-eve');
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as any).login, 'eve');
    assert.equal((await post('gh-zed')).status, 403);
  } finally { await t2.close(); }
});

test('invalid GitHub token is 401', async () => {
  const r = await login('nope');
  assert.equal(r.status, 401);
  assert.equal(((await r.json()) as any).error.code, 'unauthorized');
});

test('GET /me with person token returns {kind:person, login:ana}', async () => {
  const { token } = await (await login('gh-ana')).json() as any;
  const r = await api('/me', {}, token);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { kind: 'person', login: 'ana' });
});

test('expired or unknown token is 401', async () => {
  const { token } = await (await login('gh-ana')).json() as any;
  assert.equal((await api('/me', {}, 'icp_bogus')).status, 401);
  assert.equal((await api('/me')).status, 401);
  await t.db.query(`UPDATE tokens SET expires_at = now() - interval '1 minute'`);
  assert.equal((await api('/me', {}, token)).status, 401);
});

test('POST /machines returns icm_ token; GET /me with it returns kind machine and machineId', async () => {
  const { token } = await (await login('gh-ana')).json() as any;
  const r = await api('/machines', { method: 'POST', body: JSON.stringify({ name: 'jm-laptop' }) }, token);
  assert.equal(r.status, 200);
  const m = await r.json() as any;
  assert.equal(m.name, 'jm-laptop');
  assert.match(m.token, /^icm_/);
  const me = await (await api('/me', {}, m.token)).json() as any;
  assert.deepEqual(me, { kind: 'machine', login: 'ana', machineId: m.id });
});

test('machine token gets 403 forbidden on POST /machines (person-only)', async () => {
  const { token } = await (await login('gh-ana')).json() as any;
  const m = await (await api('/machines', { method: 'POST', body: JSON.stringify({ name: 'x' }) }, token)).json() as any;
  const r = await api('/machines', { method: 'POST', body: JSON.stringify({ name: 'y' }) }, m.token);
  assert.equal(r.status, 403);
  assert.equal(((await r.json()) as any).error.code, 'forbidden');
});

test('401 wins over malformed JSON body on authenticated routes', async () => {
  const r = await fetch(`${t.url}/api/v1/machines`, { method: 'POST', body: '{not json' });
  assert.equal(r.status, 401);
});

test('malformed JSON on /login is 400', async () => {
  const r = await fetch(`${t.url}/api/v1/login`, { method: 'POST', body: '{not json' });
  assert.equal(r.status, 400);
});
