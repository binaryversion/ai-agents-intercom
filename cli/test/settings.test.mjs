import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startTestApp, resetDb, tempHome, run, closedPort, CLI } from './helpers.mjs';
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
  assert.match(s.stdout, /^start_prompt\.claude-code: changed by ana, \d{4}-\d\d-\d\d$/m);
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
  assert.equal(r.stdout, 'start_prompt.codex: default\n');
  assert.equal(await stored('start_prompt.codex'), undefined);

  const unknown = await cli(['config', 'set', 'nope', 'x']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown setting "nope"/);
  assert.equal((await withStdin(['config', 'set', 'maestro_prompt', '-'], '  \n')).code, 1); // empty: use reset
  assert.equal((await cli(['config', 'set', 'maestro_prompt'])).code, 1);
  assert.equal((await cli(['config', 'frob'])).code, 1);
});

test('maestroArgv: Claude Code gets the prompt file, Codex gets developer_instructions as a TOML string', () => {
  assert.deepEqual(maestroArgv('claude-code', ['claude'], '/h/maestro.md', 'text', ['--model', 'opus']),
    ['claude', '--append-system-prompt-file', '/h/maestro.md', '--model', 'opus']);
  assert.deepEqual(maestroArgv('codex', ['codex'], '/h/maestro.md', 'Say "hi"\n\\ok\tx\u0001', ['-m', 'x']),
    ['codex', '-c', 'developer_instructions="Say \\"hi\\"\\n\\\\ok\\tx\\u0001"', '-m', 'x']);
  assert.equal(tomlString('ünï ✓'), '"ünï ✓"');
});

test('startPrompt: the server\'s prompt, else the built-in one', () => {
  const job = { task: 'acme/api#1', title: 'T', body: 'B', doneTarget: 'local' };
  assert.equal(startPrompt({ ...job, prompt: '/factory-lead #1' }), '/factory-lead #1');
  assert.match(startPrompt(job), /^Work on GitHub issue acme\/api#1: T\.\n\nB\n\nDone target: local\. /);
});

test('maestro fetches the prompt, caches it (mode 600) and builds the harness argv; flags go to the harness', async () => {
  await cli(['config', 'set', 'maestro_prompt', 'Be the conductor.']);
  const env = { INTERCOM_MAESTRO_DRY_RUN: '1', INTERCOM_HARNESS_CMD_CLAUDE_CODE: 'claude', INTERCOM_HARNESS_CMD_CODEX: 'codex' };
  const c = await cli(['maestro', 'claude', '--model', 'opus', '--json'], env);
  assert.equal(c.code, 0, c.stderr);
  const file = path.join(h.dir, 'maestro.md');
  assert.deepEqual(JSON.parse(c.stdout).argv, ['claude', '--append-system-prompt-file', file, '--model', 'opus', '--json']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Be the conductor.');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const x = await cli(['maestro', '--as', 'ana', 'codex', '--search'], env);
  assert.equal(x.code, 0, x.stderr);
  assert.deepEqual(JSON.parse(x.stdout).argv, ['codex', '-c', 'developer_instructions="Be the conductor."', '--search']);
  assert.equal((await cli(['maestro', 'vim'], env)).code, 1);
});

test('maestro uses the cache when the server is unreachable, and fails without one', async () => {
  const env = { INTERCOM_MAESTRO_DRY_RUN: '1', INTERCOM_HARNESS_CMD_CLAUDE_CODE: 'claude' };
  const down = `http://127.0.0.1:${await closedPort()}`;
  fs.writeFileSync(path.join(h.dir, 'config.json'), JSON.stringify({ server: down }));
  const none = await cli(['maestro', 'claude'], env);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /no cached Maestro prompt/);
  fs.writeFileSync(path.join(h.dir, 'config.json'), JSON.stringify({ server: app.url }));
  assert.equal((await cli(['maestro', 'claude'], env)).code, 0); // fills the cache with the default
  fs.writeFileSync(path.join(h.dir, 'config.json'), JSON.stringify({ server: down }));
  const cached = await cli(['maestro', 'claude'], env);
  assert.equal(cached.code, 0, cached.stderr);
  assert.match(cached.stderr, /using the cached Maestro prompt/);
  assert.equal(JSON.parse(cached.stdout).argv[2], path.join(h.dir, 'maestro.md'));
  assert.equal(fs.readFileSync(path.join(h.dir, 'maestro.md'), 'utf8'), DEFAULTS.maestro_prompt);
});

test('maestro runs the harness found on PATH with the terminal, and exits with its code', async () => {
  const bin = path.join(h.dir, 'bin');
  fs.mkdirSync(bin);
  const record = path.join(h.dir, 'args.json');
  fs.writeFileSync(path.join(bin, 'claude'),
    `#!/bin/sh\n"${process.execPath}" -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' "${record}" "$@"\nexit 7\n`, { mode: 0o755 });
  const r = await cli(['maestro', 'claude', '--resume'], { PATH: `${bin}:${process.env.PATH}`, INTERCOM_HARNESS_CMD_CLAUDE_CODE: null });
  assert.equal(r.code, 7, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), ['--append-system-prompt-file', path.join(h.dir, 'maestro.md'), '--resume']);
});
