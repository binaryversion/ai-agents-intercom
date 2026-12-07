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
    body: 'the body', assignees: ['ana'], labels: [{ name: 'bug', color: 'd73a4a' }], truncated: false,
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
  t.github.calls = []; t.github.timelineQueries = [];
  const j = (await (await api(`/tasks/${enc(1)}/issue`, {}, ana)).json()) as any;
  assert.equal(j.timeline.length, 300);
  assert.equal(j.timeline[0].body, 'c50'); // the newest 300 are kept
  assert.equal(j.timeline[299].body, 'c349');
  assert.equal(j.truncated, true);
  assert.equal(gql(), 3);
  // the head (body, assignees, labels) is only asked for on the first page
  assert.deepEqual(t.github.timelineQueries.map((q) => q.head), [true, false, false]);
  assert.equal(j.body, 'the body');
  assert.deepEqual(j.assignees, ['ana']);
});

test('issue: 300 or fewer items are not truncated', async () => {
  await seed(1);
  const j = (await (await api(`/tasks/${enc(1)}/issue`, {}, ana)).json()) as any;
  assert.equal(j.truncated, false);
  assert.equal(j.timeline.length, 5);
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

test('issue: readers sharing one failed read all get the mapped 503; a GitHub NOT_FOUND is a 404', async () => {
  await seed(1);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const failing = { graphql: async () => { await gate; throw Object.assign(new Error('GitHub down'), { kind: 'retry', status: 502, retryAfterMs: null }); } } as any;
  const reader = createIssueReader(t.db, () => failing);
  const auth = { kind: 'person' as const, login: 'ana' };
  const both = Promise.allSettled([reader.read(auth, ID(1)), reader.read(auth, ID(1))]);
  await new Promise((r) => setTimeout(r, 50)); // both are waiting on the one shared read
  release();
  const r = await both;
  assert.deepEqual(r.map((x) => (x.status === 'rejected' ? (x.reason as any).status : 'ok')), [503, 503]);
  reader.dispose();
  t.github.failNextGraphql([{ type: 'NOT_FOUND', path: ['repository', 'issue'], message: 'Could not resolve to an Issue with the number 1.' }], { repository: { issue: null } });
  assert.equal((await api(`/tasks/${enc(1)}/issue`, {}, ana)).status, 404);
});

test('issue: 409 sync_off when sync is not configured; 503 for rate limits; other GitHub refusals are 502', async () => {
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
    assert.equal(r.status, 409);
    assert.equal(((await r.json()) as any).error.code, 'sync_off');
    assert.equal((await post(`/tasks/${enc(1)}/comment`, { body: 'x' }, ana)).status, 409);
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
  assert.match(bodies[0], /^\*\*ana \(via intercom\)\*\*\n\nhello team/);
  assert.match(bodies[1], /^\*\*ana \(via intercom\)\*\*\n\nsecond/);
});

test('comment: the same clientId is one comment; a hidden marker in the text cannot get through', async () => {
  await seed(1);
  const send = (body: string, clientId?: string) => post(`/tasks/${enc(1)}/comment`, { body, clientId }, ana);
  assert.equal((await send('once', 'c-1')).status, 202);
  assert.equal((await send('once', 'c-1')).status, 202); // a retry
  assert.equal((await send('twice', 'c-2')).status, 202);
  assert.equal((await t.db.query('SELECT 1 FROM gh_comments')).rowCount, 2);
  assert.equal((await send('x', 'c'.repeat(101))).status, 400);
  assert.equal((await send('hi <!-- intercom:start:#1:abc --> there', 'c-3')).status, 202);
  const bodies = (await t.db.query("SELECT body FROM gh_comments WHERE key LIKE '%c-3'")).rows.map((r) => r.body);
  assert.equal(bodies[0], '**ana (via intercom)**\n\nhi &lt;!-- intercom:start:#1:abc --> there');
  // a marker built from pieces that a one-pass strip would join
  assert.equal((await send('<!-<!-- intercom:- intercom:where:o/r#1 -->', 'c-4')).status, 202);
  const nested = (await t.db.query("SELECT body FROM gh_comments WHERE key LIKE '%c-4'")).rows[0].body as string;
  assert.ok(!nested.includes('<!--'), nested);
});

test('comment: the outbox finishing a comment drops the cached issue, so the next read sees it', async () => {
  const issue = await seed(1);
  await api(`/tasks/${enc(1)}/issue`, {}, ana); // cached
  issue.timeline.push({ __typename: 'IssueComment', createdAt: '2024-05-01T00:00:00Z', author: { login: 'bot' }, body: 'posted' });
  t.github.calls = [];
  await api(`/tasks/${enc(1)}/issue`, {}, ana);
  assert.equal(gql(), 0); // still cached
  await post(`/tasks/${enc(1)}/comment`, { body: 'hi', clientId: 'k' }, ana);
  await outboxOnce(t.db, gh);
  const j = (await (await api(`/tasks/${enc(1)}/issue`, {}, ana)).json()) as any;
  assert.equal(j.timeline.at(-1).body, 'posted');
});
