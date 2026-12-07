import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeGithub, testKeyPair } from './helpers.ts';
import { loadConfig } from '../src/config.ts';
import { createGithub, type GhError } from '../src/github.ts';

let gh: FakeGithub;
before(async () => { gh = new FakeGithub(); await gh.start(); });
after(async () => { await gh.close(); });
beforeEach(() => { gh.app = null; gh.installations = []; gh.rejectApi = false; gh.mints = 0; gh.issues = []; gh.extraItems = []; gh.labelInfo.clear(); gh.repoLabels.clear(); gh.unreadableRepos.clear(); gh.pageSize = 100; gh.calls = []; });

function client(fetchFn: typeof fetch = fetch, token = gh.botToken, timeoutMs?: number) {
  const config = loadConfig({
    DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana', INTERCOM_GITHUB_API_URL: gh.url,
    INTERCOM_GITHUB_BOT_TOKEN: token, INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1',
  });
  return createGithub(config, fetchFn, timeoutMs === undefined ? undefined : { timeoutMs });
}

async function fails(p: Promise<unknown>): Promise<GhError> {
  try { await p; } catch (e) { return e as GhError; }
  assert.fail('expected rejection');
}

test('github: projectItems maps issue items', async () => {
  gh.addIssue({ repo: 'acme/app', number: 7, title: 'Seven', body: 'b', assignees: ['ana', 'bo'], state: 'closed', status: 'Ready', priority: 'P1', size: 'M' });
  const items = await client().projectItems();
  assert.equal(items.length, 1);
  const i = items[0];
  assert.deepEqual({ ...i, itemId: '', projectId: '', issueNodeId: '', updatedAt: '', createdAt: null }, {
    itemId: '', projectId: '', issueNodeId: '', repo: 'acme/app', number: 7, title: 'Seven', body: 'b',
    url: 'https://github.com/acme/app/issues/7', state: 'closed', assignees: ['ana', 'bo'], status: 'Ready', priority: 'P1', size: 'M', labels: [], subTotal: 0, subDone: 0, updatedAt: '', createdAt: null,
  });
  assert.equal(i.createdAt, '2024-01-01T00:00:00Z');
  assert.equal(i.projectId, gh.projectId);
  assert.equal(i.itemId, gh.issue('acme/app', 7)!.itemId);
  assert.equal(i.issueNodeId, gh.issue('acme/app', 7)!.nodeId);
});

test('github: projectItems pages through more than 100 items', async () => {
  for (let n = 1; n <= 205; n++) gh.addIssue({ repo: 'acme/app', number: n, title: `T${n}`, body: '', assignees: [] });
  const items = await client().projectItems();
  assert.equal(items.length, 205);
  assert.equal(new Set(items.map((i) => i.number)).size, 205);
  assert.equal(gh.calls.filter((c) => c.path === '/graphql').length, 3);
});

test('github: projectItems skips drafts, pull requests and null content; updatedAt is the later of item and issue', async () => {
  const a = gh.addIssue({ repo: 'acme/app', number: 1, title: 'A', body: '', assignees: [] });
  gh.addExtraItem('DraftIssue'); gh.addExtraItem('PullRequest'); gh.addExtraItem(null);
  const b = gh.addIssue({ repo: 'acme/app', number: 2, title: 'B', body: '', assignees: [] });
  b.itemUpdatedAt = new Date(Date.parse(b.updatedAt) + 60_000).toISOString();
  const items = await client().projectItems();
  assert.deepEqual(items.map((i) => i.number), [1, 2]);
  assert.equal(items[0].updatedAt, a.updatedAt);
  assert.equal(items[1].updatedAt, b.itemUpdatedAt);
  b.itemUpdatedAt = '2000-01-01T00:00:00.000Z';
  assert.equal((await client().projectItems())[1].updatedAt, b.updatedAt);
});

test('github: projectItems carries the labels, sorted; repoLabels returns colours and fails for an unreadable repo', async () => {
  gh.addIssue({ repo: 'acme/app', number: 1, title: 'A', body: '', assignees: [] }).labels.push('b', 'a');
  gh.setLabelColor('acme/app', 'a', 'AABBCC', 'desc');
  assert.deepEqual((await client().projectItems())[0].labels, ['a', 'b']);
  assert.deepEqual(await client().repoLabels('acme/app'), [{ name: 'a', color: 'aabbcc', description: 'desc' }, { name: 'b', color: 'ededed', description: null }]);
  gh.unreadableRepos.add('acme/app');
  assert.equal((await fails(client().repoLabels('acme/app'))).kind, 'fatal');
});

test('github: statusField returns option ids and is cached', async () => {
  const c = client();
  const f = await c.statusField();
  assert.equal(f.fieldId, gh.statusFieldId);
  assert.equal(f.options['In review'], 'opt_in_review');
  assert.deepEqual(Object.keys(f.options), ['Backlog', 'Ready', 'In progress', 'In review', 'Done']);
  const n = gh.calls.length;
  await c.statusField();
  assert.equal(gh.calls.length, n);
});

test('github: graphql sends the status mutation and rest works with and without a body', async () => {
  const issue = gh.addIssue({ repo: 'acme/app', number: 3, title: 'C', body: '', assignees: [] });
  const c = client();
  const f = await c.statusField();
  await c.graphql('SetStatus', 'mutation SetStatus($project: ID!, $item: ID!, $field: ID!, $option: String!) { x }',
    { project: gh.projectId, item: issue.itemId, field: f.fieldId, option: f.options['Done'] });
  assert.equal(issue.status, 'Done');
  const created = await c.rest<{ id: number }>('POST', '/repos/acme/app/issues/3/comments', { body: 'hi' });
  assert.ok(created.id);
  assert.equal(gh.comments('acme/app', 3)[0].body, 'hi');
  const list = await c.rest<{ id: number }[]>('GET', '/repos/acme/app/issues/3/comments');
  assert.equal(list.length, 1);
});

test('github: 5xx and rate-limit responses are kind retry with retryAfterMs', async () => {
  const c = client();
  gh.failNext('/repos/', 502);
  let e = await fails(c.rest('GET', '/repos/acme/app/issues/1/comments'));
  assert.equal(e.kind, 'retry'); assert.equal(e.status, 502); assert.equal(e.retryAfterMs, null);

  gh.failNext('/repos/', 403, { 'retry-after': '12' });
  e = await fails(c.rest('GET', '/repos/acme/app/issues/1/comments'));
  assert.equal(e.kind, 'retry'); assert.equal(e.status, 403); assert.equal(e.retryAfterMs, 12_000);

  const reset = Math.floor(Date.now() / 1000) + 90;
  gh.failNext('/graphql', 429, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) });
  e = await fails(c.projectItems());
  assert.equal(e.kind, 'retry'); assert.equal(e.status, 429);
  assert.ok(e.retryAfterMs! > 60_000 && e.retryAfterMs! <= 91_000, String(e.retryAfterMs));

  gh.failNext('/repos/', 403, { 'x-ratelimit-remaining': '0' });
  e = await fails(c.rest('GET', '/repos/acme/app/issues/1/comments'));
  assert.equal(e.kind, 'retry'); assert.equal(e.retryAfterMs, null);

  gh.failNext('/repos/', 403);
  e = await fails(c.rest('GET', '/repos/acme/app/issues/1/comments'));
  assert.equal(e.kind, 'fatal', 'plain 403 is a permission problem');
});

test('github: network error is kind retry', async () => {
  const c = client(async () => { throw new TypeError('fetch failed'); });
  const e = await fails(c.rest('GET', '/repos/acme/app/issues/1'));
  assert.equal(e.kind, 'retry'); assert.equal(e.status, 0); assert.equal(e.retryAfterMs, null);
});

test('github: 404 and bad credentials are kind fatal', async () => {
  gh.addIssue({ repo: 'acme/app', number: 1, title: 'A', body: '', assignees: [] });
  let e = await fails(client().rest('GET', '/repos/acme/app/issues/99/comments'));
  assert.equal(e.kind, 'fatal'); assert.equal(e.status, 404);
  e = await fails(client(fetch, 'wrong').projectItems());
  assert.equal(e.kind, 'fatal'); assert.equal(e.status, 401);
  assert.doesNotMatch(e.message, /wrong/);
});

test('github: graphql errors array becomes a GhError', async () => {
  const c = client();
  gh.failNextGraphql([{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }]);
  let e = await fails(c.projectItems());
  assert.equal(e.kind, 'retry'); assert.equal(e.status, 200); assert.match(e.message, /rate limit/i);

  gh.failNextGraphql([{ type: 'NOT_FOUND', message: 'Could not resolve' }]);
  e = await fails(c.projectItems());
  assert.equal(e.kind, 'fatal');

  gh.projectNumber = 2; // configured project 1 no longer resolves
  try {
    e = await fails(c.projectItems());
    assert.equal(e.kind, 'fatal'); assert.match(e.message, /Could not resolve/);
  } finally { gh.projectNumber = 1; }
});

test('github: partial page with an inaccessible item still returns the other items', async () => {
  gh.addIssue({ repo: 'acme/app', number: 1, title: 'A', body: '', assignees: [] });
  gh.addIssue({ repo: 'acme/secret', number: 2, title: 'B', body: '', assignees: [] }).inaccessible = true;
  gh.addIssue({ repo: 'acme/app', number: 3, title: 'C', body: '', assignees: [] });
  assert.deepEqual((await client().projectItems()).map((i) => i.number), [1, 3]);
});

test('github: typeless and INTERNAL graphql errors are kind retry', async () => {
  const c = client();
  gh.failNextGraphql([{ message: 'Something went wrong while executing your query.' }]);
  let e = await fails(c.projectItems());
  assert.equal(e.kind, 'retry');
  gh.failNextGraphql([{ type: 'INTERNAL', message: 'timeout' }]);
  e = await fails(c.projectItems());
  assert.equal(e.kind, 'retry');
  gh.failNextGraphql([{ type: 'FORBIDDEN', message: 'nope' }]);
  e = await fails(c.graphql('SetStatus', 'mutation SetStatus { x }', {}));
  assert.equal(e.kind, 'fatal');
});

test('github: a request that never answers is kind retry within the timeout', async () => {
  const hang = http.createServer(() => {});
  await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
  try {
    const config = loadConfig({
      DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana', INTERCOM_GITHUB_API_URL: `http://127.0.0.1:${(hang.address() as AddressInfo).port}`,
      INTERCOM_GITHUB_BOT_TOKEN: 't', INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1',
    });
    const started = Date.now();
    const e = await fails(createGithub(config, fetch, { timeoutMs: 100 }).projectItems());
    assert.equal(e.kind, 'retry'); assert.equal(e.status, 0);
    assert.ok(Date.now() - started < 3000);
  } finally { hang.closeAllConnections(); hang.close(); }
});

test('github: a 403 secondary rate limit without headers is kind retry', async () => {
  const c = client();
  gh.failNext('/repos/', 403, {}, 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.');
  let e = await fails(c.rest('GET', '/repos/acme/app/issues/1/comments'));
  assert.equal(e.kind, 'retry'); assert.equal(e.status, 403); assert.equal(e.retryAfterMs, null);
  gh.failNext('/graphql', 403, {}, 'API rate limit exceeded for installation ID 1.');
  e = await fails(c.projectItems());
  assert.equal(e.kind, 'retry');
  gh.failNext('/repos/', 403, {}, 'Resource not accessible by integration');
  e = await fails(c.rest('GET', '/repos/acme/app/issues/1/comments'));
  assert.equal(e.kind, 'fatal');
});

function appClient(fetchFn: typeof fetch = fetch) {
  gh.useApp(testKeyPair().publicKeyPem);
  gh.installations = [{ id: 777, account: 'acme', accountType: 'Organization', permissions: { issues: 'write', metadata: 'read', organization_projects: 'write' } }];
  const config = loadConfig({
    DATABASE_URL: 'x', INTERCOM_ALLOWED_USERS: 'ana', INTERCOM_GITHUB_API_URL: gh.url,
    INTERCOM_GITHUB_BOT_TOKEN: gh.botToken, INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1',
  });
  config.sync = { ...config.sync!, auth: { kind: 'app', appId: '12345', privateKeyPem: testKeyPair().privateKeyPem, installationId: null } };
  return createGithub(config, fetchFn);
}

test('github app: projectItems and a REST write use installation tokens', async () => {
  gh.addIssue({ repo: 'acme/app', number: 1, title: 'One', body: '', assignees: [] });
  const c = appClient();
  assert.equal((await c.projectItems()).length, 1);
  await c.rest('POST', '/repos/acme/app/issues/1/comments', { body: 'hi' });
  assert.equal(gh.comments('acme/app', 1).length, 1);
  assert.equal(gh.mints, 1);
});

test('github app: the bot token is not accepted in App-mode tests', async () => {
  gh.useApp(testKeyPair().publicKeyPem);
  const err = await fails(client().projectItems());
  assert.equal(err.status, 401);
});

test('github app: an expired installation token is replaced after one 401 and the call succeeds', async () => {
  gh.addIssue({ repo: 'acme/app', number: 1, title: 'One', body: '', assignees: [] });
  const c = appClient();
  await c.projectItems();
  gh.revokeInstallationTokens();
  gh.calls = [];
  assert.equal((await c.projectItems()).length, 1);
  assert.equal(gh.mints, 2);
  assert.equal(gh.calls.filter((x) => x.path === '/graphql').length, 2);
});

test('github app: second 401 is fatal', async () => {
  const c = appClient();
  gh.rejectApi = true;
  const err = await fails(c.projectItems());
  assert.equal(err.kind, 'fatal');
  assert.equal(err.status, 401);
  assert.equal(gh.calls.filter((x) => x.path === '/graphql').length, 2);
  assert.ok(gh.mints <= 2);
});

test('github bot mode: 401 is fatal with no retry', async () => {
  const err = await fails(client(fetch, 'wrong').projectItems());
  assert.equal(err.kind, 'fatal');
  assert.equal(err.status, 401);
  assert.equal(gh.calls.filter((x) => x.path === '/graphql').length, 1);
});

test('github: a typeless error under an item content path skips that item instead of retrying forever', async () => {
  const c = client();
  gh.addIssue({ repo: 'acme/app', number: 1, title: 'A', body: '', assignees: [] });
  const ok = gh.issue('acme/app', 1)!;
  const node = {
    id: ok.itemId, updatedAt: ok.updatedAt, fieldValues: { nodes: [] },
    content: { __typename: 'Issue', id: ok.nodeId, number: 1, title: 'A', body: '', state: 'OPEN', updatedAt: ok.updatedAt, url: 'u', repository: { nameWithOwner: 'acme/app' }, assignees: { nodes: [] } },
  };
  const hidden = { id: 'PVTI_hidden', updatedAt: ok.updatedAt, fieldValues: { nodes: [] }, content: null };
  gh.failNextGraphql(
    [{ message: 'Resource not accessible', path: ['repositoryOwner', 'projectV2', 'items', 'nodes', 1, 'content'] }],
    { repositoryOwner: { projectV2: { id: gh.projectId, field: null, items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node, hidden] } } } },
  );
  assert.deepEqual((await c.projectItems()).map((i) => i.number), [1]);
});

test('github: the Status options are refreshed on every poll', async () => {
  const c = client();
  assert.ok((await c.statusField()).options['Ready']);
  gh.statusOptions = ['Backlog', 'Ready', 'Done', 'Blocked'];
  try {
    await c.projectItems();
    assert.ok((await c.statusField()).options['Blocked']);
  } finally { gh.statusOptions = ['Backlog', 'Ready', 'In progress', 'In review', 'Done']; }
});
