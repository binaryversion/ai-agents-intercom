import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startBackground } from '../src/background.ts';
import { loadConfig } from '../src/config.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeGithub, testKeyPair } from './helpers.ts';

const base = { DATABASE_URL: 'postgres://x', INTERCOM_ALLOWED_USERS: 'ana' };
const syncEnv = { INTERCOM_GITHUB_BOT_TOKEN: 't', INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1' };

function run(env: Record<string, string>) {
  const started: string[] = [];
  const stopped: string[] = [];
  const args: Record<string, unknown[]> = {};
  const mk = (name: string) => (...a: unknown[]) => { started.push(name); args[name] = a; return { stop() { stopped.push(name); } }; };
  const db = { marker: 'db' };
  const config = loadConfig(env);
  const app = { db } as never;
  const bg = startBackground(app, config, {
    fetch: (async () => new Response('{}')) as typeof fetch, log() {},
    startSweep: mk('sweep') as never, startSync: mk('sync') as never, startOutbox: mk('outbox') as never,
  });
  return { started, stopped, bg, args, db, config };
}

test('main: sync loops start only when sync is configured', () => {
  const off = run(base);
  assert.deepEqual(off.started, ['sweep']);
  off.bg.stop();
  assert.deepEqual(off.stopped, ['sweep']);

  const on = run({ ...base, ...syncEnv });
  assert.deepEqual(on.started, ['sweep', 'sync', 'outbox']);
  // each loop gets the app's database; sync and outbox share one GitHub client; sweep and sync get the config
  assert.deepEqual(on.args.sweep, [on.db, on.config]);
  assert.equal(on.args.sync[0], on.db);
  assert.equal(on.args.sync[2], on.config);
  assert.equal(on.args.outbox[0], on.db);
  assert.equal(on.args.outbox[1], on.args.sync[1]);
  assert.equal(typeof (on.args.sync[1] as { projectItems: unknown }).projectItems, 'function');
  on.bg.stop();
  assert.deepEqual(on.stopped, ['sweep', 'sync', 'outbox']);
});

test('main: App mode starts the sync loops with a client that can poll', async () => {
  const gh = new FakeGithub();
  await gh.start();
  try {
    gh.useApp(testKeyPair().publicKeyPem);
    gh.installations = [{ id: 777, account: 'acme', accountType: 'Organization', permissions: { issues: 'write' } }];
    gh.addIssue({ repo: 'acme/app', number: 1, title: 'One', body: '', assignees: ['ana'] });
    const keyFile = join(mkdtempSync(join(tmpdir(), 'ic-key-')), 'app.pem');
    writeFileSync(keyFile, testKeyPair().privateKeyPem);
    const config = loadConfig({
      ...base, INTERCOM_GITHUB_API_URL: gh.url, INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '1',
      INTERCOM_GITHUB_APP_ID: '12345', INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE: keyFile,
    });
    const started: string[] = [];
    let polled: Promise<unknown> | null = null;
    const bg = startBackground({ db: {} } as never, config, {
      log() {},
      startSweep: (() => { started.push('sweep'); return { stop() {} }; }) as never,
      startSync: ((_db: unknown, client: { projectItems(): Promise<unknown> }) => { started.push('sync'); polled = client.projectItems(); return { stop() {} }; }) as never,
      startOutbox: (() => { started.push('outbox'); return { stop() {} }; }) as never,
    });
    assert.deepEqual(started, ['sweep', 'sync', 'outbox']);
    assert.equal(((await polled) as unknown[]).length, 1);
    assert.equal(gh.mints, 1);
    bg.stop();
  } finally { await gh.close(); }
});

test('main: the GitHub check is logged once at start with its prefix', async () => {
  const gh = new FakeGithub();
  await gh.start();
  try {
    gh.statusOptions = null;
    const config = loadConfig({ ...base, ...syncEnv, INTERCOM_GITHUB_BOT_TOKEN: gh.botToken, INTERCOM_GITHUB_API_URL: gh.url });
    const logged: string[] = [];
    const bg = startBackground({ db: {} } as never, config, {
      log: (l) => logged.push(l),
      startSweep: (() => ({ stop() {} })) as never, startSync: (() => ({ stop() {} })) as never, startOutbox: (() => ({ stop() {} })) as never,
    });
    for (let i = 0; i < 100 && !logged.some((l) => l.includes('Status field missing')); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(logged.includes('github check: identity: bot intercom-bot'), logged.join('\n'));
    assert.ok(logged.includes('github check: PROBLEM Status field missing'));
    bg.stop();
  } finally { await gh.close(); }
});

test('main: a check that throws is logged and does not crash', async () => {
  const config = loadConfig({ ...base, ...syncEnv });
  const logged: string[] = [];
  const bg = startBackground({ db: {} } as never, config, {
    fetch: (async () => { throw new Error('boom'); }) as typeof fetch, log: (l) => logged.push(l),
    startSweep: (() => ({ stop() {} })) as never, startSync: (() => ({ stop() {} })) as never, startOutbox: (() => ({ stop() {} })) as never,
  });
  for (let i = 0; i < 100 && logged.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(logged.length > 0 && logged.every((l) => l.startsWith('github check: ')), logged.join('\n'));
  bg.stop();
});
