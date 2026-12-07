import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { startTestApp, resetDb, testKeyPair } from './helpers.ts';
import { createGithub, ghError, type GhError } from '../src/github.ts';
import { syncOnce, startSync, backoffMs, reposDue, NOTICE_MAX_TRIES, LABELS_REFRESH_MS } from '../src/sync.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let gh: ReturnType<typeof createGithub>;
const REPO = 'acme/app';
const ID = (n: number) => `${REPO}#${n}`;

before(async () => {
  t = await startTestApp();
  t.config.sync = { auth: { kind: 'token', token: t.github.botToken }, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
  gh = createGithub(t.config, fetch);
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await resetDb(t.db); t.github.issues = []; t.github.calls = [];
  t.github.repoLabels.clear(); t.github.labelInfo.clear(); t.github.unreadableRepos.clear(); t.github.labelPageSize = 100;
});

const sync = () => syncOnce(t.db, gh, t.config);
const card = async (n: number) => (await t.db.query('SELECT * FROM cards WHERE task = $1', [ID(n)])).rows[0];
const msgs = async (to: string) => (await t.db.query('SELECT * FROM messages WHERE to_addr = $1 ORDER BY created_at', [to])).rows;

async function runningCard(n: number, assignees = ['ana']) {
  const issue = t.github.addIssue({ repo: REPO, number: n, title: 'T', body: 'b', assignees, status: 'Ready' });
  await sync();
  for (const l of assignees) await t.db.query('INSERT INTO persons(login) VALUES ($1) ON CONFLICT DO NOTHING', [l]);
  const mid = randomUUID(), aid = randomUUID();
  await t.db.query('INSERT INTO machines(id, name, created_by) VALUES ($1, $2, $3)', [mid, 'm', assignees[0]]);
  await t.db.query('INSERT INTO agents(id, owner, task, machine_id, terminal, harness) VALUES ($1,$2,$3,$4,$5,$6)', [aid, assignees[0], ID(n), mid, 't1', 'claude-code']);
  await t.db.query("UPDATE cards SET col = 'running', agent_id = $2 WHERE task = $1", [ID(n), aid]);
  return issue;
}

test('sync: assigned issue becomes a todo card with its fields', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: 'text', assignees: ['ana', 'bo'], priority: 'P1', size: 'M' });
  t.github.addIssue({ repo: REPO, number: 2, title: 'Nobody', body: '', assignees: [] });
  const r = await sync();
  assert.equal(r.removed, 0);
  const task = (await t.db.query('SELECT * FROM tasks WHERE id = $1', [ID(1)])).rows[0];
  assert.equal(task.title, 'One');
  assert.equal(task.body, 'text');
  assert.deepEqual(task.assignees, ['ana', 'bo']);
  assert.equal(task.priority, 'P1');
  assert.equal(task.size, 'M');
  assert.equal(task.issue_state, 'open');
  assert.equal(task.repo, REPO);
  assert.equal(task.issue_number, 1);
  assert.equal(task.in_project, true);
  assert.equal((await card(1)).col, 'todo');
  assert.equal(await card(2), undefined);
});

test('sync: Status Ready on GitHub moves an idle card to ready', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  await sync();
  t.github.setIssue(REPO, 1, { status: 'Ready' });
  const r = await sync();
  assert.equal(r.changed, 1);
  assert.equal((await card(1)).col, 'ready');
});

test("sync: closing a running card's issue moves it to done and messages the agent", async () => {
  await runningCard(1);
  t.github.setIssue(REPO, 1, { state: 'closed' });
  await sync();
  assert.equal((await card(1)).col, 'done');
  const m = await msgs(`task:${ID(1)}`);
  assert.equal(m.length, 1);
  assert.equal(m[0].sender_login, 'intercom');
  assert.equal(m[0].kind, 'status');
  assert.match(m[0].body, /closed/);
  const agent = (await t.db.query('SELECT state FROM agents')).rows[0];
  assert.equal(agent.state, 'active');
  const dels = (await t.db.query('SELECT * FROM deliveries WHERE message_id = $1 AND recipient_agent_id IS NOT NULL', [m[0].id])).rows;
  assert.equal(dels.length, 1);
});

test('sync: echo of our own In progress write sends nothing to a running agent', async () => {
  await runningCard(1);
  t.github.setIssue(REPO, 1, { status: 'In progress' });
  await sync();
  assert.equal((await card(1)).col, 'running');
  assert.equal((await msgs(`task:${ID(1)}`)).length, 0);
});

test('sync: unchanged items do not touch cards', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'], status: 'Ready' });
  await sync();
  await t.db.query("UPDATE cards SET col = 'done', updated_at = '2020-01-01'");
  const r = await sync();
  assert.equal(r.changed, 0);
  const c = await card(1);
  assert.equal(c.col, 'done');
  assert.equal(new Date(c.updated_at).getFullYear(), 2020);
});

test('sync: a missing createdAt never nulls a stored creation time', async () => {
  const issue = t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'], status: 'Ready' });
  issue.createdAt = '2025-03-04T05:06:07.000Z';
  await sync();
  const created = async () => (await t.db.query('SELECT gh_created_at FROM tasks WHERE id = $1', [ID(1)])).rows[0].gh_created_at;
  assert.equal(new Date(await created()).toISOString(), '2025-03-04T05:06:07.000Z');
  // GitHub no longer reports a creation time (the fake serves null for a null createdAt)
  issue.createdAt = null as any;
  t.github.setIssue(REPO, 1, { title: 'Two' });
  await sync();
  assert.equal(new Date(await created()).toISOString(), '2025-03-04T05:06:07.000Z');
});

test('sync: unassigned card is archived; running card stays and assignee is told', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'Idle', body: '', assignees: ['ana'] });
  await runningCard(2, ['ana', 'bo']);
  await sync();
  t.github.setIssue(REPO, 1, { assignees: [] });
  t.github.setIssue(REPO, 2, { assignees: ['bo'] });
  await sync();
  assert.equal((await card(1)).col, 'archived');
  assert.equal((await card(2)).col, 'running');
  const toAna = await msgs('person:ana');
  assert.equal(toAna.length, 1);
  assert.match(toAna[0].body, /unassigned/);
  assert.equal((await msgs(`task:${ID(2)}`)).length, 1);
  await sync();
  assert.equal((await msgs('person:ana')).length, 1);
});

test('sync: item removed from the project archives the card', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  await runningCard(2);
  await sync();
  t.github.removeFromProject(REPO, 1);
  t.github.removeFromProject(REPO, 2);
  const r = await sync();
  assert.equal(r.removed, 2);
  assert.equal((await card(1)).col, 'archived');
  assert.equal((await t.db.query('SELECT in_project FROM tasks WHERE id = $1', [ID(1)])).rows[0].in_project, false);
  assert.equal((await card(2)).col, 'running');
  assert.equal((await msgs(`task:${ID(2)}`)).length, 1);
  assert.equal((await msgs('person:ana')).length, 1);
  assert.equal((await sync()).removed, 0);
});

test('sync: reopened issue goes back to todo', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'], status: 'Done', state: 'closed' });
  await sync();
  assert.equal(await card(1), undefined); // closed issues get no new card
  t.github.setIssue(REPO, 1, { state: 'open' });
  await sync();
  assert.equal((await card(1)).col, 'todo');
  t.github.setIssue(REPO, 1, { status: 'Done', state: 'closed' });
  await sync();
  assert.equal((await card(1)).col, 'done');
  t.github.setIssue(REPO, 1, { state: 'open' });
  await sync();
  assert.equal((await card(1)).col, 'todo');
});

test('sync: poller makes no outbox rows', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  await runningCard(2);
  await sync();
  t.github.setIssue(REPO, 1, { status: 'Ready' });
  t.github.setIssue(REPO, 2, { state: 'closed' });
  await sync();
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM outbox')).rows[0].n, 0);
  assert.equal(t.github.calls.filter((c) => c.method !== 'POST' || c.path !== '/graphql').length, 0);
});

test('sync: rate-limited poll backs off and the next poll succeeds', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  t.github.failNext('/graphql', 429, { 'retry-after': '7' });
  const err = await syncOnce(t.db, gh, t.config).then(() => null, (e) => e as GhError);
  assert.equal(err?.kind, 'retry');
  assert.equal(backoffMs(err, 1, 30), 7000);
  assert.equal(await card(1), undefined);
  await sync();
  assert.equal((await card(1)).col, 'todo');
  const e5 = Object.assign(new Error('x'), { kind: 'retry', retryAfterMs: null });
  assert.equal(backoffMs(e5, 1, 30), 10_000);
  assert.equal(backoffMs(e5, 3, 30), 40_000);
  assert.equal(backoffMs(e5, 9, 30), 300_000);
  assert.equal(backoffMs(new Error('x'), 1, 30), 30_000);
});

test('sync: startSync polls on a timer, holds the lock, and releases it on stop', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  const cfg = { ...t.config, sync: { ...t.config.sync!, pollSeconds: 0.05 } };
  const probe = new pg.Client({ connectionString: t.config.databaseUrl });
  await probe.connect();
  const tryLock = async () => (await probe.query('SELECT pg_try_advisory_lock(727275) AS ok')).rows[0].ok as boolean;
  const s = startSync(t.db, gh, cfg);
  try {
    for (let i = 0; i < 100 && !(await card(1)); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await card(1)).col, 'todo');
    assert.equal(await tryLock(), false);
    let polledBySecond = 0;
    const s2 = startSync(t.db, { ...gh, projectItems: async () => { polledBySecond++; return []; } }, cfg);
    // wait for the first poller to poll a few more times (progress, not a fixed sleep), then check the second never did
    const before = t.github.calls.length;
    for (let i = 0; i < 200 && t.github.calls.length - before < 4; i++) await new Promise((r) => setTimeout(r, 25));
    s2.stop();
    assert.ok(t.github.calls.length - before >= 4, 'the first poller keeps polling');
    assert.equal(polledBySecond, 0);
  } finally { s.stop(); }
  let free = false;
  for (let i = 0; i < 40 && !free; i++) { free = await tryLock(); if (!free) await new Promise((r) => setTimeout(r, 25)); }
  assert.equal(free, true);
  await probe.query('SELECT pg_advisory_unlock(727275)');
  await probe.end();
});

test('sync: reassigned card returns to the Status-mapped column', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'], status: 'Ready' });
  await sync();
  t.github.setIssue(REPO, 1, { assignees: [] });
  await sync();
  assert.equal((await card(1)).col, 'archived');
  t.github.setIssue(REPO, 1, { assignees: ['bo'] });
  await sync();
  assert.equal((await card(1)).col, 'ready');
});

test('sync: removed then re-added item comes back', async () => {
  const issue = t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  await sync();
  const itemId = issue.itemId;
  t.github.removeFromProject(REPO, 1);
  await sync();
  assert.equal((await card(1)).col, 'archived');
  issue.itemId = itemId; // re-added with the same updatedAt
  await sync();
  assert.equal((await card(1)).col, 'todo');
});

test('sync: a user-archived card is not revived by an unrelated GitHub edit', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  await sync();
  await t.db.query("UPDATE cards SET col = 'archived'");
  t.github.setIssue(REPO, 1, { title: 'Renamed' });
  await sync();
  assert.equal((await card(1)).col, 'archived');
});

test('sync: a failed notice does not abort the poll and is delivered on a later poll', async () => {
  await runningCard(1, ['ana', 'bo']);
  t.github.addIssue({ repo: REPO, number: 2, title: 'Two', body: '', assignees: ['ana'] });
  await t.db.query(`CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`);
  await t.db.query("CREATE TRIGGER boom BEFORE INSERT ON messages FOR EACH ROW WHEN (NEW.to_addr = 'person:ana') EXECUTE FUNCTION boom()");
  try {
    t.github.setIssue(REPO, 1, { assignees: ['bo'] });
    await sync(); // must not throw
    assert.equal((await card(2)).col, 'todo');
    assert.equal((await msgs('person:ana')).length, 0);
  } finally {
    await t.db.query('DROP TRIGGER boom ON messages');
    await t.db.query('DROP FUNCTION boom()');
  }
  await sync();
  const m = await msgs('person:ana');
  assert.equal(m.length, 1);
  assert.match(m[0].body, /unassigned/);
  await sync();
  assert.equal((await msgs('person:ana')).length, 1);
});

test('sync: a pending set_status row keeps the board column over a stale GitHub Status', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'], status: 'Backlog' });
  await sync();
  await t.db.query("UPDATE cards SET col = 'ready'");
  await t.db.query("INSERT INTO outbox(task, op, args) VALUES ($1, 'set_status', '{}')", [ID(1)]);
  t.github.setIssue(REPO, 1, { title: 'Renamed' });
  await sync();
  assert.equal((await card(1)).col, 'ready');
  assert.equal((await t.db.query('SELECT title FROM tasks WHERE id = $1', [ID(1)])).rows[0].title, 'Renamed');
  t.github.setIssue(REPO, 1, { state: 'closed' });
  await sync();
  assert.equal((await card(1)).col, 'done');
});

test('sync: backoff has a floor of one second (retry-after: 0, reset already passed)', () => {
  assert.equal(backoffMs(Object.assign(new Error('x'), { kind: 'retry', retryAfterMs: 0 }), 1, 30), 1000);
  assert.equal(backoffMs(Object.assign(new Error('x'), { kind: 'retry', retryAfterMs: 400 }), 1, 30), 1000);
  assert.equal(backoffMs(Object.assign(new Error('x'), { kind: 'retry', retryAfterMs: 7000 }), 1, 30), 7000);
});

test('sync: GitHub moving a needs_you card out of needs_you removes the needs-you label', async () => {
  await runningCard(1);
  await t.db.query("UPDATE cards SET col = 'needs_you' WHERE task = $1", [ID(1)]);
  t.github.setIssue(REPO, 1, { state: 'closed' });
  await sync();
  assert.equal((await card(1)).col, 'done');
  const ob = (await t.db.query('SELECT op, args FROM outbox WHERE task = $1 ORDER BY id', [ID(1)])).rows;
  assert.deepEqual(ob, [{ op: 'remove_label', args: { name: 'needs-you' } }]);
});

test('sync: a renamed repo moves the item to the new task id and archives the old card', async () => {
  const issue = t.github.addIssue({ repo: REPO, number: 1, title: 'T', body: 'b', assignees: ['ana'], status: 'Ready' });
  await sync();
  t.github.setIssue(REPO, 1, { title: 'T again' });
  issue.repo = 'acme/app2'; // same project item, new repository name
  await sync();
  const neu = (await t.db.query('SELECT item_id, title FROM tasks WHERE id = $1', ['acme/app2#1'])).rows[0];
  assert.equal(neu.item_id, issue.itemId);
  assert.equal(neu.title, 'T again');
  assert.equal((await t.db.query('SELECT col FROM cards WHERE task = $1', ['acme/app2#1'])).rows[0].col, 'ready');
  assert.equal((await t.db.query('SELECT item_id FROM tasks WHERE id = $1', [ID(1)])).rows[0].item_id, null);
  assert.equal((await card(1)).col, 'archived');
});

test('sync: one item that cannot be stored does not stop the others', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'bad\u0000title', body: '', assignees: ['ana'] });
  t.github.addIssue({ repo: REPO, number: 2, title: 'fine', body: '', assignees: ['ana'] });
  const errors: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    const r = await sync();
    assert.equal(r.items, 2);
  } finally { console.error = orig; }
  assert.equal((await card(2)).col, 'todo');
  assert.equal(errors.length, 1);
  assert.match(String((errors[0] as unknown[])[0]), /acme\/app#1/);
  // the failed item is still seen: it is not treated as removed from the project
  assert.equal((await t.db.query('SELECT 1 FROM tasks WHERE id = $1 AND in_project = false', [ID(1)])).rowCount, 0);
});

test('sync: App mode polls through an installation token', async () => {
  t.github.useApp(testKeyPair().publicKeyPem);
  t.github.installations = [{ id: 777, account: 'acme', accountType: 'Organization', permissions: { issues: 'write' } }];
  try {
    const config = { ...t.config, sync: { ...t.config.sync!, auth: { kind: 'app' as const, appId: '12345', privateKeyPem: testKeyPair().privateKeyPem, installationId: null } } };
    t.github.addIssue({ repo: REPO, number: 5, title: 'App', body: '', assignees: ['ana'], status: 'Ready' });
    await syncOnce(t.db, createGithub(config, fetch), config);
    assert.equal((await card(5)).col, 'ready');
    assert.equal(t.github.mints, 1);
  } finally { t.github.app = null; t.github.installations = []; t.github.mints = 0; }
});

test('sync: a needs_you card removed from the project keeps its state and is told so', async () => {
  await runningCard(1);
  await t.db.query("UPDATE cards SET col = 'needs_you' WHERE task = $1", [ID(1)]);
  t.github.removeFromProject(REPO, 1);
  await sync();
  assert.equal((await card(1)).col, 'needs_you');
  assert.match((await msgs(`task:${ID(1)}`))[0].body, /removed from the GitHub Project.*stays needs you/);
  assert.match((await msgs('person:ana'))[0].body, /removed from the GitHub Project/);
});

test('sync: every assignee removed from a running card tells each of them once and keeps the card running', async () => {
  await runningCard(1, ['ana', 'bo']);
  t.github.setIssue(REPO, 1, { assignees: [] });
  await sync();
  await sync();
  assert.equal((await card(1)).col, 'running');
  for (const who of ['ana', 'bo']) {
    const m = await msgs(`person:${who}`);
    assert.equal(m.length, 1);
    assert.match(m[0].body, /unassigned/);
  }
  assert.equal((await msgs(`task:${ID(1)}`)).length, 2);
});

test('sync: a notice that keeps failing is dropped after a bounded number of polls', async () => {
  await runningCard(1, ['ana', 'bo']);
  await t.db.query(`CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`);
  await t.db.query("CREATE TRIGGER boom BEFORE INSERT ON messages FOR EACH ROW WHEN (NEW.to_addr = 'person:ana') EXECUTE FUNCTION boom()");
  const queued = async () => ((await t.db.query("SELECT value FROM sync_state WHERE key = 'notices'")).rows[0]?.value ?? []).length;
  const log = console.error;
  console.error = () => {};
  try {
    t.github.setIssue(REPO, 1, { assignees: ['bo'] });
    await sync();
    assert.equal(await queued(), 1);
    let polls = 1;
    while ((await queued()) > 0 && polls <= NOTICE_MAX_TRIES) { await sync(); polls++; } // each poll tries it up to twice
    assert.equal(await queued(), 0);
    assert.ok(polls <= NOTICE_MAX_TRIES, `dropped after ${polls} polls`);
  } finally {
    console.error = log;
    await t.db.query('DROP TRIGGER boom ON messages');
    await t.db.query('DROP FUNCTION boom()');
  }
  await sync();
  assert.equal((await msgs('person:ana')).length, 0);
});

test('sync: a renamed repo with a live agent on the old card tells the agent and takes the label off', async () => {
  const issue = await runningCard(1);
  await t.db.query("UPDATE cards SET col = 'needs_you' WHERE task = $1", [ID(1)]);
  t.github.setIssue(REPO, 1, { title: 'T again' });
  issue.repo = 'acme/app2';
  await sync();
  assert.equal((await card(1)).col, 'archived');
  assert.match((await msgs(`task:${ID(1)}`))[0].body, /moved to acme\/app2#1.*not stopped/);
  assert.deepEqual((await t.db.query("SELECT op FROM outbox WHERE task = $1", [ID(1)])).rows.map((r) => r.op), ['remove_label']);
});

test('sync: an archived card comes back when its issue is reassigned to someone else', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  await sync();
  await t.db.query("UPDATE cards SET col = 'archived' WHERE task = $1", [ID(1)]);
  t.github.setIssue(REPO, 1, { title: 'edited' });
  await sync();
  assert.equal((await card(1)).col, 'archived'); // an unrelated edit does not revive it
  t.github.setIssue(REPO, 1, { assignees: ['bo'] });
  await sync();
  assert.equal((await card(1)).col, 'todo');
});

const labelCalls = () => t.github.calls.filter((c) => c.path === '/graphql').length;
const colors = async () => Object.fromEntries((await t.db.query('SELECT name, color FROM repo_labels WHERE repo = $1', [REPO])).rows.map((r) => [r.name, r.color]));

test('sync: stores the issue labels sorted and the repo label colours lowercased, default ededed', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] }).labels.push('zeta', 'bug', 'plain');
  t.github.setLabelColor(REPO, 'bug', 'D73A4A', 'Something broken');
  t.github.setLabelColor(REPO, 'zeta', '0075CA');
  await sync();
  assert.deepEqual((await t.db.query('SELECT labels FROM tasks WHERE id = $1', [ID(1)])).rows[0].labels, ['bug', 'plain', 'zeta']);
  assert.deepEqual(await colors(), { bug: 'd73a4a', zeta: '0075ca', plain: 'ededed' });
  assert.equal((await t.db.query("SELECT description FROM repo_labels WHERE name = 'bug'")).rows[0].description, 'Something broken');
});

test('sync: a label change on an item whose updatedAt did not move is still stored', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  await sync();
  t.github.issue(REPO, 1)!.labels.push('late');
  await sync();
  assert.deepEqual((await t.db.query('SELECT labels FROM tasks WHERE id = $1', [ID(1)])).rows[0].labels, ['late']);
});

const ago = (ms: number) => t.db.query("UPDATE sync_state SET value = (SELECT jsonb_object_agg(k, jsonb_set(v, '{at}', to_jsonb((extract(epoch FROM now()) * 1000)::bigint - $1::bigint))) FROM jsonb_each(value) e(k, v)) WHERE key = 'repo_labels_tried'", [ms]);

test('sync: label colours are read on first sight, then after 10 minutes or for a label the repo had not shown', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] }).labels.push('bug');
  t.github.setLabelColor(REPO, 'bug', 'ff0000');
  await sync();
  const after1 = labelCalls();
  await sync();
  assert.equal(labelCalls() - after1, 1, 'second poll: only the project items request');
  // a label the repo did not have before: read at once
  t.github.issue(REPO, 1)!.labels.push('new');
  t.github.setLabelColor(REPO, 'new', '00ff00');
  await sync();
  assert.deepEqual(await colors(), { bug: 'ff0000', new: '00ff00' });
  // a colour change is picked up after 10 minutes
  t.github.setLabelColor(REPO, 'bug', '0000FF');
  await sync();
  assert.equal((await colors()).bug, 'ff0000');
  await ago(601_000);
  await sync();
  assert.equal((await colors()).bug, '0000ff');
});

test('sync: a label still missing after a read is settled until the next 10-minute read', async () => {
  const i = t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  i.labels.push('a', 'b', 'c');
  t.github.labelPageSize = 1;
  // a repo with more labels than the read cap: 'zz' is on the issue but never comes back
  for (let n = 0; n < 510; n++) t.github.setLabelColor(REPO, `l${String(n).padStart(3, '0')}`, 'aaaaaa');
  i.labels.push('zz');
  await sync();
  assert.equal((await colors()).zz, undefined);
  const n = labelCalls();
  await sync();
  await sync();
  assert.equal(labelCalls() - n, 2, 'one items request per poll, no label reads');
  await ago(601_000);
  const m = labelCalls();
  await sync();
  assert.ok(labelCalls() - m > 1, 'read again after 10 minutes');
});

test('sync: repoLabels reads every page up to 500 labels', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  for (let n = 0; n < 130; n++) t.github.setLabelColor(REPO, `l${n}`, 'AAAAAA');
  t.github.labelPageSize = 50;
  await sync();
  assert.equal(Object.keys(await colors()).length, 130);
  for (let n = 130; n < 700; n++) t.github.setLabelColor(REPO, `l${n}`, 'aaaaaa');
  await ago(601_000);
  await sync();
  assert.equal(Object.keys(await colors()).length, 500);
});

test('sync: tried entries of repos that left the project are dropped', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  t.github.addIssue({ repo: 'acme/other', number: 1, title: 'Two', body: '', assignees: ['ana'] });
  await sync();
  const keys = async () => Object.keys((await t.db.query("SELECT value FROM sync_state WHERE key = 'repo_labels_tried'")).rows[0].value).sort();
  assert.deepEqual(await keys(), ['acme/app', 'acme/other']);
  t.github.removeFromProject('acme/other', 1);
  await sync();
  assert.deepEqual(await keys(), ['acme/app']);
});

test('reposDue: first sight, 10 minutes, a label neither stored nor already found missing', () => {
  const known = new Map([['a/b', new Set(['bug'])]]);
  const items = [{ repo: 'a/b', labels: ['bug'] }, { repo: 'c/d', labels: [] }];
  const now = 10_000_000;
  assert.deepEqual(reposDue(items, {}, known, now), ['a/b', 'c/d']);
  assert.deepEqual(reposDue(items, { 'a/b': { at: now - 1000 }, 'c/d': { at: now - 1000 } }, known, now), []);
  assert.deepEqual(reposDue(items, { 'a/b': { at: now - LABELS_REFRESH_MS }, 'c/d': { at: now - 1000 } }, known, now), ['a/b']);
  const unknown = [{ repo: 'a/b', labels: ['bug', 'other'] }];
  assert.deepEqual(reposDue(unknown, { 'a/b': { at: now - 1000 } }, known, now), ['a/b']);
  assert.deepEqual(reposDue(unknown, { 'a/b': { at: now - 1000, unknown: ['other'] } }, known, now), []);
  // a failed read waits the full 10 minutes whatever the labels
  assert.deepEqual(reposDue(unknown, { 'a/b': { at: now - 1000, failed: true } }, known, now), []);
  assert.deepEqual(reposDue(unknown, { 'a/b': { at: now - LABELS_REFRESH_MS, failed: true } }, known, now), ['a/b']);
});

test('sync: a repo whose labels cannot be read does not stall the poll', async () => {
  t.github.addIssue({ repo: 'acme/secret', number: 1, title: 'Hidden', body: '', assignees: ['ana'] }).labels.push('x');
  t.github.addIssue({ repo: REPO, number: 2, title: 'Open', body: '', assignees: ['ana'] }).labels.push('bug');
  t.github.setLabelColor(REPO, 'bug', 'ff0000');
  t.github.unreadableRepos.add('acme/secret');
  const r = await sync();
  assert.equal(r.items, 2);
  assert.equal((await card(2)).col, 'todo');
  assert.deepEqual(await colors(), { bug: 'ff0000' });
  assert.deepEqual((await t.db.query("SELECT labels FROM tasks WHERE id = 'acme/secret#1'")).rows[0].labels, ['x']);
  // not retried on the very next poll
  const n = labelCalls();
  await sync();
  assert.equal(labelCalls() - n, 1);
  await ago(59_000 * 9);
  await sync();
  assert.equal(labelCalls() - n, 2, 'still waiting');
  await ago(601_000);
  await sync();
  assert.equal(labelCalls() - n, 5, 'the unreadable repo and the open one are read again');
});

test('sync: any retryable label error (GraphQL RATE_LIMITED without retry-after, 5xx) is thrown for the back-off, after the items are stored', async () => {
  t.github.addIssue({ repo: REPO, number: 1, title: 'One', body: '', assignees: ['ana'] });
  // the project items come through; the label read right after is answered with the injected error
  const limited = { ...gh, projectItems: async () => { const r = await gh.projectItems(); t.github.failNextGraphql([{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }]); return r; } };
  await assert.rejects(syncOnce(t.db, limited, t.config), (e: any) => e.kind === 'retry' && e.retryAfterMs === null && backoffMs(e, 1, 30) === 10_000);
  assert.equal((await card(1)).col, 'todo');
  // not noted as tried: read at the next poll
  await sync();
  assert.deepEqual(Object.keys(await colors()), []);
  assert.ok((await t.db.query("SELECT 1 FROM sync_state WHERE key = 'repo_labels_tried' AND value ? 'acme/app'")).rowCount === 1);
  const down = { ...gh, repoLabels: async () => { throw ghError('retry', 502, 'bad gateway'); } };
  await t.db.query("DELETE FROM sync_state WHERE key = 'repo_labels_tried'");
  await assert.rejects(syncOnce(t.db, down, t.config), (e: any) => e.status === 502);
});

const status = async () => (await t.db.query("SELECT value FROM sync_state WHERE key = 'status'")).rows[0]?.value;
const until = async (f: () => boolean | Promise<boolean>) => { for (let i = 0; i < 200 && !(await f()); i++) await new Promise((r) => setTimeout(r, 25)); };

test('sync: startSync records the last ok poll, the last error, and the next poll time', async () => {
  const cfg = { ...t.config, sync: { ...t.config.sync!, pollSeconds: 600 } };
  let fail = false;
  const flaky = { ...gh, projectItems: async () => { if (fail) throw new Error('rate limited'); return []; } };
  const s = startSync(t.db, flaky, cfg);
  try {
    await until(async () => !!(await status())?.nextAt);
    let v = await status();
    assert.ok(Date.parse(v.lastOkAt) > 0);
    assert.ok(Date.parse(v.nextAt) > Date.now() + 500_000);
    assert.equal(v.lastError, undefined);
    fail = true;
    s.pollNow();
    await until(async () => !!(await status())?.lastError);
    v = await status();
    assert.equal(v.lastError, 'rate limited');
    assert.ok(Date.parse(v.lastErrorAt) > 0);
    assert.ok(v.lastOkAt, 'the last ok time is kept');
  } finally { s.stop(); }
});

test('sync: pollNow polls at once, and calls during a poll run exactly one more right after it, never two at once', async () => {
  const cfg = { ...t.config, sync: { ...t.config.sync!, pollSeconds: 600 } };
  let started = 0, active = 0, maxActive = 0;
  let release: (() => void) | null = null;
  let block = false;
  const slow = { ...gh, projectItems: async () => {
    started++; active++; maxActive = Math.max(maxActive, active);
    if (block) await new Promise<void>((r) => { release = r; });
    active--;
    return [];
  } };
  const s = startSync(t.db, slow, cfg);
  try {
    await until(async () => started === 1 && !!(await status())?.nextAt);
    s.pollNow(); // the 600 s timer is cleared and a poll runs now
    await until(() => started === 2);
    assert.equal(started, 2);
    await until(() => active === 0);
    block = true;
    s.pollNow();
    await until(() => started === 3 && release !== null);
    s.pollNow(); s.pollNow(); s.pollNow(); // while one runs: coalesced into one more
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(started, 3);
    block = false;
    (release as (() => void) | null)?.();
    await until(() => started === 4);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(started, 4, 'exactly one more poll');
    assert.equal(maxActive, 1);
  } finally { s.stop(); }
});

test('sync: pollNow during the status write gives no overlap, and no tick runs after stop()', async () => {
  const cfg = { ...t.config, sync: { ...t.config.sync!, pollSeconds: 600 } };
  let started = 0, active = 0, maxActive = 0;
  let writing = 0, releaseWrite: (() => void) | null = null, hold = false;
  const slowDb = { ...t.db, query: async (sql: string, params?: unknown[]) => {
    if (hold && sql.includes("'status'") && sql.includes('INSERT')) {
      writing++;
      await new Promise<void>((r) => { releaseWrite = r; });
    }
    return t.db.query(sql, params);
  } } as typeof t.db;
  const counting = { ...gh, projectItems: async () => { started++; active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 10)); active--; return []; } };
  const s = startSync(slowDb, counting, cfg);
  try {
    await until(async () => started === 1 && !!(await status())?.nextAt);
    hold = true;
    s.pollNow();
    await until(() => writing === 1);
    s.pollNow(); // lands during the status write
    hold = false;
    (releaseWrite as (() => void) | null)?.();
    await until(() => started === 3);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(started, 3, 'the queued poll ran once; no timer was doubled');
    assert.equal(maxActive, 1);
    // stop() while a status write is pending: nothing ticks afterwards
    hold = true;
    s.pollNow();
    await until(() => writing === 2);
    s.stop();
    hold = false;
    (releaseWrite as (() => void) | null)?.();
    s.pollNow();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(started, 4);
  } finally { s.stop(); }
});
