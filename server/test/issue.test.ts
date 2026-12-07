import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, resetDb, testClock } from './helpers.ts';
import { createGithub } from '../src/github.ts';
import { syncOnce } from '../src/sync.ts';
import { outboxOnce } from '../src/outbox.ts';
import { ISSUE_CACHE_MS, createIssueReader } from '../src/issue.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let gh: ReturnType<typeof createGithub>;
let ana: string, bob: string;
const REPO = 'acme/app';
const ID = (n: number) => `${REPO}#${n}`;
const enc = (n: number) => encodeURIComponent(ID(n));

const api = (path: string, init: RequestInit = {}, token?: string) =>
  fetch(`${t.url}/api/v1${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
const post = (path: string, body: unknown, token?: string) => api(path, { method: 'POST', body: JSON.stringify(body) }, token);
const login = async (u: string) => {
  t.github.addUser(`gh-${u}`, u, { member: true });
  return ((await (await post('/login', { githubToken: `gh-${u}` })).json()) as any).token as string;
};
const gql = () => t.github.calls.filter((c) => c.path === '/graphql').length;

before(async () => {
  t = await startTestApp();
  t.config.sync = { auth: { kind: 'token', token: t.github.botToken }, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
  gh = createGithub(t.config, fetch);
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  testClock.offset += 61_000; // the issue cache of the previous test has expired
  t.github.issues = []; t.github.calls = [];
  ana = await login('ana'); bob = await login('bob');
});

async function seed(n = 1) {
  const issue = t.github.addIssue({ repo: REPO, number: n, title: `T${n}`, body: 'the body', assignees: ['ana'], status: 'Backlog' });
  issue.author = 'carol'; issue.createdAt = '2024-03-01T10:00:00Z';
  issue.labels = ['bug']; issue.labelColors = { bug: 'd73a4a' };
  issue.timeline = [
    { __typename: 'LabeledEvent', createdAt: '2024-03-01T10:01:00Z', actor: { login: 'carol' }, label: { name: 'bug', color: 'd73a4a' } },
    { __typename: 'IssueComment', createdAt: '2024-03-02T10:00:00Z', author: { login: 'bob' }, body: 'looks **bad**' },
    { __typename: 'CrossReferencedEvent', createdAt: '2024-03-03T10:00:00Z', actor: { login: 'bob' }, source: { __typename: 'PullRequest', number: 12, title: 'Fix it', url: 'https://github.com/acme/app/pull/12', repository: { nameWithOwner: REPO } } },
    { __typename: 'ClosedEvent', createdAt: '2024-03-04T10:00:00Z', actor: { login: 'ana' }, stateReason: 'NOT_PLANNED' },
    { __typename: 'ProjectV2ItemStatusChangedEvent', createdAt: '2024-03-02T11:00:00Z', actor: null, previousStatus: 'Backlog', status: 'Ready' },
  ];
  await syncOnce(t.db, gh, t.config);
  return issue;
}

test('issue: returns the issue with a time-ordered timeline of {kind, actor, at, ...} entries', async () => {
  await seed(1);
  const r = await api(`/tasks/${enc(1)}/issue`, {}, ana);
  assert.equal(r.status, 200);
  const j = (await r.json()) as any;
  const { timeline: _t, ...head } = j;
  assert.deepEqual(head, {
    number: 1, repo: REPO, title: 'T1', state: 'open', stateReason: null, author: 'carol', createdAt: '2024-03-01T10:00:00Z',
    body: 'the body', assignees: ['ana'], labels: [{ name: 'bug', color: 'd73a4a' }],
  });
  assert.deepEqual(j.timeline.map((e: any) => e.kind), ['labeled', 'comment', 'status_changed', 'cross_referenced', 'closed']);
  assert.deepEqual(j.timeline[0], { kind: 'labeled', actor: 'carol', at: '2024-03-01T10:01:00Z', label: { name: 'bug', color: 'd73a4a' } });
  assert.deepEqual(j.timeline[1], { kind: 'comment', actor: 'bob', at: '2024-03-02T10:00:00Z', body: 'looks **bad**' });
  assert.deepEqual(j.timeline[2], { kind: 'status_changed', actor: null, at: '2024-03-02T11:00:00Z', from: 'Backlog', to: 'Ready' });
  assert.deepEqual(j.timeline[3].source, { number: 12, title: 'Fix it', url: 'https://github.com/acme/app/pull/12', repo: REPO, type: 'pull' });
  assert.equal(j.timeline[4].stateReason, 'not_planned');
});

test('issue: the short #N task id works with a default repo', async () => {
  t.config.defaultRepo = REPO;
  try {
    await seed(1);
    assert.equal((await api(`/tasks/${encodeURIComponent('#1')}/issue`, {}, ana)).status, 200);
  } finally { t.config.defaultRepo = null; }
});

test('issue: more than 100 items are paged in, and capped at 300', async () => {
  const issue = await seed(1);
  issue.timeline = Array.from({ length: 350 }, (_, i) => ({
    __typename: 'IssueComment', createdAt: new Date(Date.UTC(2024, 4, 1) + i * 1000).toISOString(), author: { login: 'bob' }, body: `c${i}`,
  }));
  t.github.calls = [];
  const j = (await (await api(`/tasks/${enc(1)}/issue`, {}, ana)).json()) as any;
  assert.equal(j.timeline.length, 300);
  assert.equal(j.timeline[0].body, 'c0');
  assert.equal(gql(), 3);
});

test('issue: cached for 60 s, then read again; a failed read is not cached', async () => {
  const issue = await seed(1);
  let now = 1_000_000;
  const reader = createIssueReader(t.db, () => createGithub(t.config, fetch), () => now);
  const auth = { kind: 'person' as const, login: 'ana' };
  t.github.calls = [];
  await reader.read(auth, ID(1));
  issue.body = 'changed';
  assert.equal((await reader.read(auth, ID(1))).body, 'the body');
  assert.equal(gql(), 1);
  now += ISSUE_CACHE_MS + 1;
  assert.equal((await reader.read(auth, ID(1))).body, 'changed');
  assert.equal(gql(), 2);
  now += ISSUE_CACHE_MS + 1;
  t.github.failNext('/graphql', 500);
  await assert.rejects(reader.read(auth, ID(1)), (e: any) => e.status === 503);
  assert.equal((await reader.read(auth, ID(1))).body, 'changed');
});

test('issue: over HTTP the second read is served from memory', async () => {
  await seed(1);
  t.github.calls = [];
  await api(`/tasks/${enc(1)}/issue`, {}, ana);
  await api(`/tasks/${enc(1)}/issue`, {}, ana);
  assert.equal(gql(), 1);
});

test('issue: 404 for an unknown task, 403 for someone not assigned, 401/403 for other tokens', async () => {
  await seed(1);
  assert.equal((await api(`/tasks/${enc(9)}/issue`, {}, ana)).status, 404);
  assert.equal((await api(`/tasks/adhoc-1/issue`, {}, ana)).status, 404);
  assert.equal((await api(`/tasks/${enc(1)}/issue`, {}, bob)).status, 403);
  assert.equal((await api(`/tasks/${enc(1)}/issue`)).status, 401);
  const m = (await (await post('/machines', { name: 'm' }, ana)).json()) as any;
  assert.equal((await api(`/tasks/${enc(1)}/issue`, {}, m.token)).status, 403);
  assert.equal((await api('/tasks/bad%20id/issue', {}, ana)).status, 400);
  await t.db.query("UPDATE cards SET col = 'archived' WHERE task = $1", [ID(1)]);
  assert.equal((await api(`/tasks/${enc(1)}/issue`, {}, ana)).status, 404);
});

test('issue: 503 for rate limits and when sync is not configured; other GitHub refusals are 502', async () => {
  await seed(1);
  t.github.failNext('/graphql', 403, { 'x-ratelimit-remaining': '0' }, 'API rate limit exceeded');
  const rl = await api(`/tasks/${enc(1)}/issue`, {}, ana);
  assert.equal(rl.status, 503);
  assert.equal(((await rl.json()) as any).error.code, 'github_unavailable');
  t.github.failNext('/graphql', 401, {}, 'nope');
  assert.equal((await api(`/tasks/${enc(1)}/issue`, {}, ana)).status, 502);
  const saved = t.config.sync;
  t.config.sync = null;
  try {
    const r = await api(`/tasks/${enc(1)}/issue`, {}, ana);
    assert.equal(r.status, 503);
    assert.match(((await r.json()) as any).error.message, /not configured/);
    assert.equal((await post(`/tasks/${enc(1)}/comment`, { body: 'x' }, ana)).status, 503);
  } finally { t.config.sync = saved; }
});

test('comment: queues a GitHub comment attributed (via intercom); only the assignee, a non-empty body', async () => {
  await seed(1);
  assert.equal((await post(`/tasks/${enc(1)}/comment`, { body: 'hello team' }, bob)).status, 403);
  assert.equal((await post(`/tasks/${enc(1)}/comment`, { body: '  ' }, ana)).status, 400);
  assert.equal((await post(`/tasks/${enc(1)}/comment`, {}, ana)).status, 400);
  assert.equal((await post(`/tasks/${enc(9)}/comment`, { body: 'x' }, ana)).status, 404);
  assert.equal((await post(`/tasks/${enc(1)}/comment`, { body: 'hello team' })).status, 401);
  const r = await post(`/tasks/${enc(1)}/comment`, { body: 'hello team' }, ana);
  assert.equal(r.status, 202);
  assert.equal((await t.db.query("SELECT 1 FROM outbox WHERE op = 'comment_upsert'")).rowCount, 1);
  await post(`/tasks/${enc(1)}/comment`, { body: 'second' }, ana);
  await outboxOnce(t.db, gh);
  await outboxOnce(t.db, gh);
  const bodies = t.github.comments(REPO, 1).map((c) => c.body);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0], /^\*\*ana \(via intercom\)\*\*\nhello team/);
  assert.match(bodies[1], /^\*\*ana \(via intercom\)\*\*\nsecond/);
});
