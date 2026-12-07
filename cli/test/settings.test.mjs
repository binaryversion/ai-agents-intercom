import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startTestApp, resetDb, tempHome, run, closedPort, fakeHc, startFaultProxy, CLI } from './helpers.mjs';
import { maestroArgv, tomlString, startPrompt } from '../intercom.mjs';
import { DEFAULTS } from '../../server/src/settings.ts';

let app, h;
before(async () => {
  app = await startTestApp({ defaultRepo: 'acme/api' });
  app.github.addUser('gh-ana', 'ana', { member: true });
});
after(() => app.close());
beforeEach(async () => {
  await resetDb(app.db);
  h = tempHome();
  assert.equal((await cli(['setup', app.url])).code, 0);
  assert.equal((await cli(['login', '--token', 'gh-ana'])).code, 0);
});
afterEach(() => h.cleanup());

const cli = (args, env = {}) => run(args, { home: h.dir, env: { HC_TERMINAL_ID: null, INTERCOM_USER: null, ...env } });
const stored = async (key) => (await app.db.query('SELECT value, updated_by FROM settings WHERE key = $1', [key])).rows[0];

/** The CLI with `input` on stdin. */
function withStdin(args, input) {
  return new Promise((resolve) => {
    const env = { ...process.env, INTERCOM_HOME: h.dir, INTERCOM_RETRY_BASE_MS: '10' };
    delete env.HC_TERMINAL_ID; delete env.INTERCOM_USER;
    const p = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr }));
    p.stdin.end(input);
  });
}

test('config get lists every setting with its status; get <key> prints the value', async () => {
  const all = await cli(['config']);
  assert.equal(all.code, 0, all.stderr);
  assert.match(all.stdout, /^start_prompt\.claude-code \(default\):\n {2}\/factory-lead \{issues\}$/m);
  assert.match(all.stdout, /^maestro_prompt \(default\):$/m);
  const one = await cli(['config', 'get', 'start_prompt.claude-code']);
  assert.equal(one.stdout, '/factory-lead {issues}\n');
  const json = (await cli(['config', 'get', '--json'])).stdout;
  assert.equal(JSON.parse(json)['start_prompt.codex'].value, DEFAULTS['start_prompt.codex']);
  const bad = await cli(['config', 'get', 'nope']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown setting "nope"/);
});

test('config set (words, stdin, --file) and reset', async () => {
  const s = await cli(['config', 'set', 'start_prompt.claude-code', '/factory-lead', '{issues}', 'now']);
  assert.equal(s.code, 0, s.stderr);
  assert.match(s.stdout, /^start_prompt\.claude-code: changed by ana, \d{4}-\d\d-\d\d · 1 past change$/m);
  assert.deepEqual(await stored('start_prompt.claude-code'), { value: '/factory-lead {issues} now', updated_by: 'ana' });

  const multi = 'Conduct the Space.\nStay inside it.\n';
  const st = await withStdin(['config', 'set', 'maestro_prompt', '-'], multi);
  assert.equal(st.code, 0, st.stderr);
  assert.equal((await stored('maestro_prompt')).value, multi);

  const f = path.join(h.dir, 'p.txt');
  fs.writeFileSync(f, 'From a file {title}');
  assert.equal((await cli(['config', 'set', 'start_prompt.codex', '--file', f])).code, 0);
  assert.equal((await stored('start_prompt.codex')).value, 'From a file {title}');
  const j = JSON.parse((await cli(['config', 'get', 'start_prompt.codex', '--json'])).stdout);
  assert.equal(j.isDefault, false); assert.equal(j.updatedBy, 'ana');

  const r = await cli(['config', 'reset', 'start_prompt.codex']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'start_prompt.codex: default · 2 past changes\n');
  assert.equal(await stored('start_prompt.codex'), undefined);

  const unknown = await cli(['config', 'set', 'nope', 'x']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown setting "nope"/);
  assert.equal((await withStdin(['config', 'set', 'maestro_prompt', '-'], '  \n')).code, 1); // empty: use reset
  assert.equal((await cli(['config', 'set', 'maestro_prompt'])).code, 1);
  assert.equal((await cli(['config', 'frob'])).code, 1);
});

test('config history lists every set and reset, newest first; status shows the count', async () => {
  assert.match((await cli(['config', 'history', 'maestro_prompt'])).stdout, /never changed/);
  await cli(['config', 'set', 'maestro_prompt', 'first']);
  await cli(['config', 'set', '--', 'maestro_prompt', '--keep  two  spaces']); // -- lets a value start with --
  assert.equal((await stored('maestro_prompt')).value, '--keep  two  spaces');
  const r = await cli(['config', 'reset', 'maestro_prompt']);
  assert.equal(r.stdout, 'maestro_prompt: default · 3 past changes\n');
  const h = await cli(['config', 'history', 'maestro_prompt']);
  assert.equal(h.code, 0, h.stderr);
  const lines = h.stdout.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\d{4}-\d\d-\d\dT\S+ {2}ana {2}reset$/);
  assert.match(lines[1], /ana {2}set \(19 chars\): --keep {2}two {2}spaces$/);
  assert.match(lines[2], /ana {2}set \(5 chars\): first$/);
  const j = JSON.parse((await cli(['config', 'history', 'maestro_prompt', '--json'])).stdout);
  assert.deepEqual(j.history.map((x) => x.action), ['reset', 'set', 'set']);
  assert.equal((await cli(['config', 'history', 'nope'])).code, 1);
});

test('maestroArgv: Claude Code gets the prompt text, Codex gets developer_instructions as a TOML string', () => {
  assert.deepEqual(maestroArgv('claude-code', ['claude'], 'text\nmore', ['--model', 'opus']),
    ['claude', '--append-system-prompt', 'text\nmore', '--model', 'opus']);
  assert.deepEqual(maestroArgv('codex', ['codex'], 'Say "hi"\n\\ok\tx\u0001', ['-m', 'x']),
    ['codex', '-c', 'developer_instructions="Say \\"hi\\"\\n\\\\ok\\tx\\u0001"', '-m', 'x']);
  assert.equal(tomlString('ünï ✓'), '"ünï ✓"');
});

test('startPrompt: the server\'s prompt, else the built-in one', () => {
  const job = { task: 'acme/api#1', title: 'T', body: 'B', doneTarget: 'local' };
  assert.equal(startPrompt({ ...job, prompt: '/factory-lead #1' }), '/factory-lead #1');
  assert.match(startPrompt(job), /^Work on GitHub issue acme\/api#1: T\.\n\nB\n\nDone target: local\. /);
});

const DRY = { INTERCOM_MAESTRO_DRY_RUN: '1', INTERCOM_HARNESS_CMD_CLAUDE_CODE: 'claude', INTERCOM_HARNESS_CMD_CODEX: 'codex' };

test('maestro fetches the prompt, caches it (mode 600) and builds the harness argv; flags go to the harness', async () => {
  await cli(['config', 'set', 'maestro_prompt', 'Be the conductor.']);
  const c = await cli(['maestro', 'claude', '--model', 'opus', '--json'], DRY);
  assert.equal(c.code, 0, c.stderr);
  assert.deepEqual(JSON.parse(c.stdout).argv, ['claude', '--append-system-prompt', 'Be the conductor.', '--model', 'opus', '--json']);
  const file = path.join(h.dir, 'maestro.md');
  assert.equal(fs.readFileSync(file, 'utf8'), 'Be the conductor.');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const x = await cli(['maestro', '--as', 'ana', 'codex', '--search'], DRY);
  assert.equal(x.code, 0, x.stderr);
  assert.deepEqual(JSON.parse(x.stdout).argv, ['codex', '-c', 'developer_instructions="Be the conductor."', '--search']);
  assert.equal((await cli(['maestro', 'vim'], DRY)).code, 1);
});

test('maestro is an agent of its own: one ad-hoc task per person and Space, registered by the session hook', async () => {
  const hc = fakeHc(h.dir, [
    { address: 't5', agent: 'claude-code', status: 'idle', where: 'Ops / 2', space: 'sp-ops' },
    { address: 't6', agent: 'codex', status: 'idle', where: 'Web / 1', space: 'sp-web' },
    { address: 't7', agent: 'claude-code', status: 'idle', where: 'Ops renamed / 3', space: 'sp-ops' },
    { address: 't8', agent: 'claude-code', status: 'idle', where: 'Web / 2' },
  ]);
  assert.equal((await cli(['machine', 'add', 'laptop'])).code, 0);
  const inT = (t, args, env = {}) => cli(args, { ...hc.env, HC_TERMINAL_ID: t, ...env });
  const first = await inT('t5', ['maestro', 'claude'], DRY);
  assert.equal(first.code, 0, first.stderr);
  const env = JSON.parse(first.stdout).env;
  assert.match(env.INTERCOM_TASK, /^adhoc-\d+$/);
  assert.equal(env.INTERCOM_USER, 'ana');
  // the same Space again: the same task; another Space: another
  assert.deepEqual(JSON.parse((await inT('t5', ['maestro', 'claude'], DRY)).stdout).env, env);
  const other = JSON.parse((await inT('t6', ['maestro', 'codex'], DRY)).stdout).env;
  assert.notEqual(other.INTERCOM_TASK, env.INTERCOM_TASK);
  // the Space id, not its name, picks the task: a renamed Space keeps it
  assert.deepEqual(JSON.parse((await inT('t7', ['maestro', 'claude'], DRY)).stdout).env, env);
  // no Space id: the name from `where` (a Space name is not an id, so this is a task of its own)
  const byName = JSON.parse((await inT('t8', ['maestro', 'claude'], DRY)).stdout).env;
  assert.notEqual(byName.INTERCOM_TASK, env.INTERCOM_TASK);
  // what the SessionStart hook runs with that environment, then the Maestro's own messages
  const reg = await inT('t5', ['register', '--task', env.INTERCOM_TASK, '--harness', 'claude-code', '--quiet'], { INTERCOM_USER: 'ana' });
  assert.equal(reg.code, 0, reg.stderr);
  const st = await inT('t5', ['status', 'watching 3 agents', '--json']);
  assert.equal(st.code, 0, st.stderr);
  assert.equal(JSON.parse(st.stdout).from.kind, 'agent');
  const sent = await inT('t5', ['send', '@ana', 'all quiet', '--json']);
  assert.equal(sent.code, 0, sent.stderr);
  const from = JSON.parse(sent.stdout).from;
  assert.equal(from.kind, 'agent');
  assert.match(from.label, new RegExp(`^ana's agent on ${env.INTERCOM_TASK} \\(claude-code, laptop/t5\\)$`));
  // outside an hc terminal, or with several people and no --as: no identity, said so
  const plain = await cli(['maestro', 'claude'], DRY);
  assert.deepEqual(JSON.parse(plain.stdout).env, {});
  assert.match(plain.stderr, /not inside an hc terminal/);
});

test('maestro with several logins and no --as uses the machine token and has no identity', async () => {
  app.github.addUser('gh-bob', 'bob', { member: true });
  assert.equal((await cli(['login', '--token', 'gh-bob'])).code, 0);
  assert.equal((await cli(['machine', 'add', 'laptop', '--as', 'ana'])).code, 0);
  const r = await cli(['maestro', 'claude'], { ...DRY, HC_TERMINAL_ID: 't5' });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).argv[2], DEFAULTS.maestro_prompt);
  assert.match(r.stderr, /several people are logged in here/);
});

test('maestro uses the cache when the server is unreachable or answers 5xx, and fails without one; 404 is an error', async () => {
  const env = { ...DRY };
  const down = `http://127.0.0.1:${await closedPort()}`;
  const point = (url) => fs.writeFileSync(path.join(h.dir, 'config.json'), JSON.stringify({ server: url }));
  point(down);
  const none = await cli(['maestro', 'claude'], env);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /no cached Maestro prompt/);
  point(app.url);
  assert.equal((await cli(['maestro', 'claude'], env)).code, 0); // fills the cache with the default
  point(down);
  const cached = await cli(['maestro', 'claude'], env);
  assert.equal(cached.code, 0, cached.stderr);
  assert.match(cached.stderr, /using the cached Maestro prompt/);
  assert.equal(JSON.parse(cached.stdout).argv[2], DEFAULTS.maestro_prompt);
  let hits = 0;
  for (const status of [502, 503]) {
    const proxy = await startFaultProxy(app.url, (req) => (req.url.startsWith('/api/v1/settings') ? (hits++, status) : null));
    point(proxy.url);
    const r = await cli(['maestro', 'claude'], env);
    await proxy.close();
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, new RegExp(`injected ${status}; using the cached Maestro prompt`));
  }
  assert.equal(hits, 4, 'two attempts each, not four');
  const old = await startFaultProxy(app.url, (req) => (req.url.startsWith('/api/v1/settings') ? 404 : null));
  point(old.url);
  const gone = await cli(['maestro', 'claude'], env);
  await old.close();
  assert.equal(gone.code, 1);
  assert.match(gone.stderr, /older than intercom maestro\): update the server/);
});

test('maestro runs the harness found on PATH with the terminal, and exits with its code', async () => {
  const bin = path.join(h.dir, 'bin');
  fs.mkdirSync(bin);
  const record = path.join(h.dir, 'args.json');
  fs.writeFileSync(path.join(bin, 'claude'),
    `#!/bin/sh\n"${process.execPath}" -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ args: process.argv.slice(2), task: process.env.INTERCOM_TASK ?? null }))' "${record}" "$@"\nexit 7\n`, { mode: 0o755 });
  await cli(['config', 'set', 'maestro_prompt', 'Conduct.']);
  const r = await cli(['maestro', 'claude', '--resume'], { PATH: `${bin}:${process.env.PATH}`, INTERCOM_HARNESS_CMD_CLAUDE_CODE: null });
  assert.equal(r.code, 7, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), { args: ['--append-system-prompt', 'Conduct.', '--resume'], task: null });
});
