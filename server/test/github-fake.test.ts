import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeGithub } from './helpers.ts';

let gh: FakeGithub;
// a fresh fake per test: no test depends on what an earlier one left behind
beforeEach(async () => {
  gh = new FakeGithub(); await gh.start();
  gh.addIssue({ repo: 'acme/app', number: 1, title: 'One', body: 'b1', assignees: ['ana'], status: 'Ready', priority: 'P1', size: 'M' });
  gh.addIssue({ repo: 'acme/app', number: 2, title: 'Two', body: '', assignees: [] });
});
afterEach(async () => { await gh.close(); });

const PROJECT_ITEMS = 'query ProjectItems($login: String!, $number: Int!, $cursor: String) { repositoryOwner(login: $login) { ... } }';

function gql(query: string, variables: unknown, token = gh.botToken) {
  return fetch(`${gh.url}/graphql`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
}

test('fake github: project query returns added issues with Status field values', async () => {
  const res = await gql(PROJECT_ITEMS, { login: 'acme', number: 1, cursor: null });
  assert.equal(res.status, 200);
  const j: any = await res.json();
  const p = j.data.repositoryOwner.projectV2;
  assert.equal(p.field.name, 'Status');
  assert.deepEqual(p.field.options.map((o: any) => o.name), ['Backlog', 'Ready', 'In progress', 'In review', 'Done']);
  assert.equal(p.items.pageInfo.hasNextPage, false);
  const n = p.items.nodes[0];
  assert.equal(n.content.number, 1);
  assert.equal(n.content.repository.nameWithOwner, 'acme/app');
  assert.deepEqual(n.content.assignees.nodes, [{ login: 'ana' }]);
  const byField = Object.fromEntries(n.fieldValues.nodes.map((v: any) => [v.field.name, v.name]));
  assert.deepEqual(byField, { Status: 'Ready', Priority: 'P1', Size: 'M' });
  assert.deepEqual(p.items.nodes[1].fieldValues.nodes, []);
});

test('fake github: project query paginates and drops removed items', async () => {
  gh.pageSize = 1;
  const seen: number[] = [];
  let cursor: string | null = null;
  for (;;) {
    const j: any = await (await gql(PROJECT_ITEMS, { login: 'acme', number: 1, cursor })).json();
    const items = j.data.repositoryOwner.projectV2.items;
    seen.push(...items.nodes.map((x: any) => x.content.number));
    if (!items.pageInfo.hasNextPage) break;
    cursor = items.pageInfo.endCursor;
  }
  gh.pageSize = 100;
  assert.deepEqual(seen, [1, 2]);
  gh.removeFromProject('acme/app', 2);
  const j: any = await (await gql(PROJECT_ITEMS, { login: 'acme', number: 1, cursor: null })).json();
  assert.deepEqual(j.data.repositoryOwner.projectV2.items.nodes.map((x: any) => x.content.number), [1]);
});

test('fake github: SetStatus updates the item and requires the bot token', async () => {
  const bad = await gql('mutation SetStatus { x }', {}, 'nope');
  assert.equal(bad.status, 401);
  const p: any = (await (await gql(PROJECT_ITEMS, { login: 'acme', number: 1 })).json()).data.repositoryOwner.projectV2;
  const opt = p.field.options.find((o: any) => o.name === 'In review').id;
  const before = gh.issue('acme/app', 1)!.updatedAt;
  const res = await gql('mutation SetStatus($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: {}) { projectV2Item { id } } }',
    { project: p.id, item: p.items.nodes[0].id, field: p.field.id, option: opt });
  const j: any = await res.json();
  assert.equal(j.data.updateProjectV2ItemFieldValue.projectV2Item.id, p.items.nodes[0].id);
  assert.equal(gh.issue('acme/app', 1)!.status, 'In review');
  assert.notEqual(gh.issue('acme/app', 1)!.updatedAt, before);
});

test('fake github: failNext returns the injected status once', async () => {
  gh.failNext('/graphql', 502, { 'retry-after': '1' });
  const r1 = await gql(PROJECT_ITEMS, { login: 'acme', number: 1 });
  assert.equal(r1.status, 502);
  assert.equal(r1.headers.get('retry-after'), '1');
  const r2 = await gql(PROJECT_ITEMS, { login: 'acme', number: 1 });
  assert.equal(r2.status, 200);
});

function rest(method: string, path: string, body?: unknown, token = gh.botToken) {
  return fetch(`${gh.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('fake github: comments, labels and issue patch over REST', async () => {
  const c: any = await (await rest('POST', '/repos/acme/app/issues/1/comments', { body: 'hello' })).json();
  assert.equal(typeof c.id, 'number');
  await rest('PATCH', `/repos/acme/app/issues/comments/${c.id}`, { body: 'edited' });
  const list: any = await (await rest('GET', '/repos/acme/app/issues/1/comments')).json();
  assert.deepEqual(list.map((x: any) => [x.id, x.body]), [[c.id, 'edited']]);
  assert.deepEqual(gh.comments('acme/app', 1).map((x) => x.body), ['edited']);

  assert.equal((await rest('POST', '/repos/acme/app/labels', { name: 'needs-you', color: 'f97316' })).status, 201);
  assert.equal((await rest('POST', '/repos/acme/app/labels', { name: 'needs-you', color: 'f97316' })).status, 422);
  const all: any = await (await rest('GET', '/repos/acme/app/labels')).json();
  assert.deepEqual(all.map((x: any) => x.name), ['needs-you']);
  await rest('POST', '/repos/acme/app/issues/1/labels', { labels: ['needs-you'] });
  assert.deepEqual(gh.labels('acme/app', 1), ['needs-you']);
  assert.equal((await rest('DELETE', '/repos/acme/app/issues/1/labels/needs-you')).status, 200);
  assert.deepEqual(gh.labels('acme/app', 1), []);

  await rest('PATCH', '/repos/acme/app/issues/1', { body: 'new body' });
  assert.equal(gh.issue('acme/app', 1)!.body, 'new body');
  assert.equal((await rest('GET', '/repos/acme/app/issues/1/comments', undefined, 'bad')).status, 401);
});

test('fake github: a label put on an issue is created in the repo when missing', async () => {
  await rest('POST', '/repos/acme/app/issues/1/labels', { labels: ['bug'] });
  const all: any = await (await rest('GET', '/repos/acme/app/labels')).json();
  assert.deepEqual(all.map((x: any) => x.name), ['bug']);
  assert.equal((await rest('POST', '/repos/acme/app/labels', { name: 'bug', color: 'f97316' })).status, 422);
});
