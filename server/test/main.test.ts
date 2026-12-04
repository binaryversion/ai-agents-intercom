import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startBackground } from '../src/background.ts';
import { loadConfig } from '../src/config.ts';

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
