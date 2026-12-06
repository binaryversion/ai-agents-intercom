import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { testKeyPair } from './helpers.ts';

let dir: string;
let keyFile: string;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-config-'));
  keyFile = path.join(dir, 'app.pem');
  fs.writeFileSync(keyFile, testKeyPair().privateKeyPem);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const base = { DATABASE_URL: 'x', INTERCOM_GITHUB_ORG: 'acme' };
const project = { INTERCOM_GITHUB_PROJECT_OWNER: 'acme', INTERCOM_GITHUB_PROJECT_NUMBER: '7' };
const app = () => ({ INTERCOM_GITHUB_APP_ID: '123', INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE: keyFile });

test('config: bot token gives token auth', () => {
  const c = loadConfig({ ...base, ...project, INTERCOM_GITHUB_BOT_TOKEN: 'tok' });
  assert.deepEqual(c.sync?.auth, { kind: 'token', token: 'tok' });
});

test('config: App ID and key file give app auth, installation id null or set', () => {
  const c = loadConfig({ ...base, ...project, ...app() });
  assert.deepEqual(c.sync?.auth, { kind: 'app', appId: '123', privateKeyPem: testKeyPair().privateKeyPem, installationId: null });
  const d = loadConfig({ ...base, ...project, ...app(), INTERCOM_GITHUB_APP_INSTALLATION_ID: '42' });
  assert.equal((d.sync!.auth as { installationId: number }).installationId, 42);
});

test('config: both credentials are refused', () => {
  assert.throws(
    () => loadConfig({ ...base, ...project, ...app(), INTERCOM_GITHUB_BOT_TOKEN: 'tok' }),
    /INTERCOM_GITHUB_BOT_TOKEN.*INTERCOM_GITHUB_APP_ID|INTERCOM_GITHUB_APP_ID.*INTERCOM_GITHUB_BOT_TOKEN/,
  );
});

test('config: App ID without key file and key file without App ID are refused', () => {
  assert.throws(() => loadConfig({ ...base, ...project, INTERCOM_GITHUB_APP_ID: '123' }), /INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE/);
  assert.throws(
    () => loadConfig({ ...base, ...project, INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE: keyFile }),
    /INTERCOM_GITHUB_APP_ID/,
  );
});

test('config: a credential without project owner and number is refused', () => {
  assert.throws(() => loadConfig({ ...base, INTERCOM_GITHUB_BOT_TOKEN: 'tok' }), /partially configured/);
  assert.throws(() => loadConfig({ ...base, ...app() }), /partially configured/);
  assert.throws(() => loadConfig({ ...base, ...project }), /partially configured/);
});

test('config: installation id must be a positive integer', () => {
  for (const v of ['0', '-3', '1.5', 'abc', '1e3', '0x10', ' 7']) {
    assert.throws(
      () => loadConfig({ ...base, ...project, ...app(), INTERCOM_GITHUB_APP_INSTALLATION_ID: v }),
      /INTERCOM_GITHUB_APP_INSTALLATION_ID/,
    );
  }
});

test('config: missing key file is refused', () => {
  assert.throws(
    () => loadConfig({ ...base, ...project, INTERCOM_GITHUB_APP_ID: '1', INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE: path.join(dir, 'nope.pem') }),
    /INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE: cannot read /,
  );
});

test('config: invalid key error does not contain the key', () => {
  const bad = path.join(dir, 'bad.pem');
  const secret = 'SUPER-SECRET-KEY-MATERIAL';
  fs.writeFileSync(bad, secret);
  try {
    loadConfig({ ...base, ...project, INTERCOM_GITHUB_APP_ID: '1', INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE: bad });
    assert.fail('should throw');
  } catch (e) {
    const msg = (e as Error).message;
    assert.match(msg, /is not a valid private key/);
    assert.ok(!msg.includes(secret));
  }
});

test('config: nothing set means sync is off', () => {
  assert.equal(loadConfig(base).sync, null);
});

test('config: an installation id with a bot token is refused', () => {
  assert.throws(
    () => loadConfig({ ...base, ...project, INTERCOM_GITHUB_BOT_TOKEN: 'tok', INTERCOM_GITHUB_APP_INSTALLATION_ID: '42' }),
    /INTERCOM_GITHUB_APP_INSTALLATION_ID only applies/,
  );
});

test('config: project number must be a whole number', () => {
  for (const bad of ['1.5', 'abc', '0', '-2']) {
    assert.throws(() => loadConfig({ ...base, ...project, INTERCOM_GITHUB_BOT_TOKEN: 'tok', INTERCOM_GITHUB_PROJECT_NUMBER: bad }), /INTERCOM_GITHUB_PROJECT_NUMBER must be a positive integer/);
  }
});

test('compose: every INTERCOM_ variable the server reads is passed through by deploy/compose.yml', () => {
  const src = fs.readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8');
  const compose = fs.readFileSync(new URL('../../deploy/compose.yml', import.meta.url), 'utf8');
  const names = [...new Set([...src.matchAll(/\b(INTERCOM_[A-Z_]+)\b/g)].map((m) => m[1]))];
  assert.ok(names.length > 5);
  for (const n of names) assert.match(compose, new RegExp(`^\\s+${n}:`, 'm'), `${n} is read by config.ts but not set in deploy/compose.yml`);
});
