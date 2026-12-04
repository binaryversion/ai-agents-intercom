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
  const mk = (name: string) => () => { started.push(name); return { stop() { stopped.push(name); } }; };
  const app = { db: {} } as never;
  const bg = startBackground(app, loadConfig(env), {
    fetch: (async () => new Response('{}')) as typeof fetch,
    startSweep: mk('sweep') as never, startSync: mk('sync') as never, startOutbox: mk('outbox') as never,
  });
  return { started, stopped, bg };
}

test('main: sync loops start only when sync is configured', () => {
  const off = run(base);
  assert.deepEqual(off.started, ['sweep']);
  off.bg.stop();
  assert.deepEqual(off.stopped, ['sweep']);

  const on = run({ ...base, ...syncEnv });
  assert.deepEqual(on.started, ['sweep', 'sync', 'outbox']);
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
