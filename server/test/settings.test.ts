import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestApp, resetDb } from './helpers.ts';
import { renderStartPrompt, writeSetting, DEFAULTS, SETTING_MAX } from '../src/settings.ts';

let t: Awaited<ReturnType<typeof startTestApp>>;
let ana: string;

const api = (p: string, init: RequestInit = {}, token?: string) =>
  fetch(`${t.url}/api/v1${p}`, { ...init, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
const post = (p: string, body: unknown, token?: string) => api(p, { method: 'POST', body: JSON.stringify(body) }, token);
const put = (key: string, body: unknown, token = ana) => api(`/settings/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify(body) }, token);
const get = async (token = ana) => (await (await api('/settings', {}, token)).json()) as any;

before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.github.addUser('gh-ana', 'ana', { member: true });
  ana = ((await (await post('/login', { githubToken: 'gh-ana' })).json()) as any).token;
});

test('settings: every known key starts at its default', async () => {
  const s = await get();
  assert.deepEqual(Object.keys(s).sort(), ['maestro_prompt', 'start_prompt.claude-code', 'start_prompt.codex']);
  assert.deepEqual(s['start_prompt.claude-code'], { value: '/factory-lead {issues}', default: '/factory-lead {issues}', isDefault: true, updatedBy: null, updatedAt: null, changes: 0 });
  assert.match(s['start_prompt.codex'].value, /^Work on GitHub issue \{repo\}#\{number\}: \{title\}\./);
  const file = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'maestro-default.md'), 'utf8');
  assert.equal(s.maestro_prompt.value, file);
  assert.equal(DEFAULTS.maestro_prompt, file);
});

test('settings: put stores a value with who and when; null, blank or the default reset it', async () => {
  const r = await put('maestro_prompt', { value: 'Conduct.' });
  assert.equal(r.status, 200);
  const e = (await r.json()) as any;
  assert.equal(e.value, 'Conduct.'); assert.equal(e.isDefault, false); assert.equal(e.updatedBy, 'ana');
  assert.ok(Date.parse(e.updatedAt));
  const s = await get();
  assert.equal(s.maestro_prompt.value, 'Conduct.');
  assert.equal(s.maestro_prompt.default, DEFAULTS.maestro_prompt);
  assert.equal(s.maestro_prompt.updatedBy, 'ana');
  for (const value of [null, '', '  \n']) {
    await put('maestro_prompt', { value: 'x' });
    const back = (await (await put('maestro_prompt', { value })).json()) as any;
    assert.equal(back.isDefault, true, JSON.stringify(value));
    assert.equal((await get()).maestro_prompt.isDefault, true);
  }
  await put('start_prompt.codex', { value: 'x' });
  await put('start_prompt.codex', { value: DEFAULTS['start_prompt.codex'] });
  assert.deepEqual((await t.db.query('SELECT key FROM settings')).rows, []);
});

test('settings: every set and reset is kept in the history, newest first; a log line never has the value', async () => {
  await put('maestro_prompt', { value: 'one' });
  await put('maestro_prompt', { value: 'two two' });
  await put('maestro_prompt', { value: null });
  const s = await get();
  assert.equal(s.maestro_prompt.changes, 3);
  assert.equal(s.maestro_prompt.isDefault, true);
  assert.equal(s['start_prompt.codex'].changes, 0);
  const r = await api('/settings/maestro_prompt/history', {}, ana);
  assert.equal(r.status, 200);
  const h = ((await r.json()) as any).history;
  assert.deepEqual(h.map((x: any) => [x.action, x.value, x.by]), [['reset', null, 'ana'], ['set', 'two two', 'ana'], ['set', 'one', 'ana']]);
  assert.ok(h.every((x: any) => Date.parse(x.at)));
  assert.equal((await api('/settings/nope/history', {}, ana)).status, 400);
  const m = (await (await post('/machines', { name: 'laptop' }, ana)).json()) as any;
  assert.equal((await api('/settings/maestro_prompt/history', {}, m.token)).status, 403);
  // the log line names the key, the person and the length, not the text
  const lines: string[] = [];
  const e = await writeSetting(t.db, 'ana', 'start_prompt.codex', 'secret text', (l) => lines.push(l));
  assert.equal(e.changes, 1);
  await writeSetting(t.db, 'ana', 'start_prompt.codex', null, (l) => lines.push(l));
  assert.deepEqual(lines, ['settings: start_prompt.codex set by ana (11 chars)', 'settings: start_prompt.codex reset by ana (0 chars)']);
});

test('settings: unknown key, missing or non-string value, or too long is 400', async () => {
  const unknown = await put('nope', { value: 'x' });
  assert.equal(unknown.status, 400);
  assert.match(((await unknown.json()) as any).error.message, /unknown setting "nope"/);
  assert.equal((await put('maestro_prompt', {})).status, 400);
  assert.equal((await put('maestro_prompt', { value: 3 })).status, 400);
  assert.equal((await put('maestro_prompt', { value: 'x'.repeat(SETTING_MAX) })).status, 200);
  const long = await put('maestro_prompt', { value: 'x'.repeat(SETTING_MAX + 1) });
  assert.equal(long.status, 400);
  assert.match(((await long.json()) as any).error.message, /20000/);
});

test('settings: machines read, agents cannot read or write, machines cannot write', async () => {
  const m = (await (await post('/machines', { name: 'laptop' }, ana)).json()) as any;
  assert.equal((await api('/settings', {}, m.token)).status, 200);
  assert.equal((await put('maestro_prompt', { value: 'x' }, m.token)).status, 403);
  const agent = (await (await post('/agents', { task: 'adhoc-1', machineId: m.id, terminal: 't1', harness: 'claude-code' }, ana)).json()) as any;
  assert.ok(agent.token);
  assert.equal((await put('maestro_prompt', { value: 'x' }, agent.token)).status, 403);
  assert.equal((await api('/settings', {}, agent.token)).status, 403);
  assert.equal((await api('/settings')).status, 401);
});

test('renderStartPrompt fills the placeholders once and leaves other braces', () => {
  const job = { repo: 'acme/api', number: 42, title: 'Add {body}', body: 'Body with {title} and {x}', doneTarget: 'pr-ready' };
  assert.equal(renderStartPrompt('/factory-lead {issues}', job), '/factory-lead #42');
  assert.equal(
    renderStartPrompt('{repo}#{number} {issues} "{title}" -> {target}\n{body}\n{unknown} {{issues}} {Issues}', job),
    'acme/api#42 #42 "Add {body}" -> pr-ready\nBody with {title} and {x}\n{unknown} {#42} {Issues}',
  );
  assert.equal(renderStartPrompt('{title}|{body}|{target}', { repo: 'a/b', number: 1, title: null, body: null, doneTarget: null }), '||');
});
