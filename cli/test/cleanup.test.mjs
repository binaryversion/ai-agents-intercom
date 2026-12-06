import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startTestApp, resetDb, tempHome, run, fakeHc, makeRepo, startFaultProxy } from './helpers.mjs';
import { createGithub } from '../../server/src/github.ts';
import { syncOnce } from '../../server/src/sync.ts';

let app, gh, h, hc, repo, agentBin, userHome;
const REPO = 'acme/api';
const TASK = `${REPO}#142`;
before(async () => {
  app = await startTestApp({ defaultRepo: REPO });
  app.config.sync = { auth: { kind: 'token', token: app.github.botToken }, projectOwner: 'acme', projectNumber: 1, pollSeconds: 30 };
  gh = createGithub(app.config, fetch);
  app.github.addUser('gh-ana', 'ana', { member: true });
});
after(() => app.close());
beforeEach(async () => {
  await resetDb(app.db);
  app.github.issues = []; app.github.calls = []; app.github.repoLabels.clear();
  h = tempHome();
  hc = fakeHc(h.dir, []);
  userHome = path.join(h.dir, 'userhome'); // the real ~/.local/bin may hold a real claude
  agentBin = path.join(h.dir, 'agent-bin');
  fs.mkdirSync(agentBin, { recursive: true });
  fs.writeFileSync(path.join(agentBin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  repo = makeRepo(h.dir);
  for (const a of [['setup', app.url], ['login', '--token', 'gh-ana'], ['machine', 'add', 'laptop-2'], ['repo', 'add', REPO, repo]]) {
    assert.equal((await cli(a)).code, 0);
  }
  assert.equal((await cli(['wake'])).code, 0);
  app.github.addIssue({ repo: REPO, number: 142, title: 'Add the thing', body: 'Make it so.', assignees: ['ana'], status: 'Backlog' });
  await syncOnce(app.db, gh, app.config);
});
afterEach(() => h.cleanup());
const cli = (args, env = {}) => run(args, { home: h.dir, env: { HC_TERMINAL_ID: null, INTERCOM_HARNESS_CMD_CLAUDE_CODE: 'claude --stand-in', INTERCOM_AGENT_PATH: agentBin, INTERCOM_START_CHECK_MS: '0', HOME: userHome, ...hc?.env, ...env } });
const startCard = async () => {
  assert.equal((await cli(['approve', '#142'])).code, 0);
  const s = await cli(['start', '#142', '--machine', 'laptop-2']);
  assert.equal(s.code, 0, s.stderr);
};
const wt = () => path.join(h.dir, 'app-worktrees', 'issue-142');
const card = async () => (await app.db.query('SELECT col, terminal, agent_id, warning FROM cards WHERE task = $1', [TASK])).rows[0];
const cleanup = async () => (await app.db.query('SELECT state, error FROM cleanup_jobs')).rows[0];
const branches = () => execFileSync('git', ['-C', repo, 'branch', '--list', 'issue-142'], { encoding: 'utf8' }).trim();

/** Starts the card, wakes (agent + worktree exist), marks the agent gone so archive is allowed, archives. Returns the terminal. */
async function startAndArchive(args = []) {
  await startCard();
  assert.equal((await cli(['wake'])).code, 0);
  const { terminal } = await card();
  await app.db.query("UPDATE agents SET state = 'gone'");
  const a = await cli(['archive', ...args, '#142']);
  assert.equal(a.code, 0, a.stderr);
  return { terminal, archived: a };
}

test('cleanup removes a finished terminal of its agent, its agent file and a clean worktree; the branch stays', async () => {
  const { terminal, archived } = await startAndArchive();
  assert.match(archived.stdout, /cleanup queued on laptop-2/);
  hc.update((s) => { s.terminals.find((t) => t.address === terminal).finished = { exit_code: 0 }; });
  const w = await cli(['wake']);
  assert.equal(w.code, 0, w.stderr);
  assert.match(w.stderr, /wake: cleaned #142: terminal removed, worktree removed|cleaned .*142: terminal removed, worktree removed/);
  assert.deepEqual(hc.state().kills, [terminal]);
  assert.deepEqual(hc.state().rms, [terminal]);
  assert.equal(fs.existsSync(path.join(h.dir, 'agents', `${terminal}.json`)), false);
  assert.equal(fs.existsSync(wt()), false);
  assert.equal(branches().includes('issue-142'), true);
  assert.equal((await cleanup()).state, 'done');
  assert.equal((await card()).warning, null);
});

test('cleanup removes a terminal whose program is a shell', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { s.terminals.find((t) => t.address === terminal).agent = 'bash'; });
  assert.equal((await cli(['wake'])).code, 0);
  assert.deepEqual(hc.state().rms, [terminal]);
});

test('cleanup leaves a terminal labelled for another agent', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { const t = s.terminals.find((x) => x.address === terminal); t.agent = 'bash'; t.labels['intercom.agent'] = 'someone-else'; });
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(hc.state().kills, undefined);
  assert.equal(hc.state().terminals.length, 1);
  assert.equal((await card()).warning, `cleanup: left: ${terminal} is not this card's terminal`);
});

test('cleanup leaves a terminal that still runs the harness', async () => {
  const { terminal } = await startAndArchive();
  const w = await cli(['wake']);
  assert.equal(w.code, 0);
  assert.equal(hc.state().kills, undefined);
  assert.equal(hc.state().terminals.length, 1);
  assert.equal(fs.existsSync(wt()), true); // in use: the worktree is not touched
  assert.match(w.stderr, /worktree left: in use by/);
  assert.equal((await card()).warning, `cleanup: left: ${terminal} still runs claude-code; left: in use by ${terminal}`);
});

test('cleanup of a terminal that is already gone reports gone', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { s.terminals = s.terminals.filter((t) => t.address !== terminal); });
  const w = await cli(['wake']);
  assert.match(w.stderr, /terminal gone, worktree removed/);
  assert.equal((await card()).warning, null);
  assert.equal((await cleanup()).state, 'done');
});

test('cleanup leaves a dirty worktree and warns on the card', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { s.terminals.find((t) => t.address === terminal).agent = 'bash'; });
  fs.writeFileSync(path.join(wt(), 'scratch.txt'), 'unsaved');
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(fs.existsSync(path.join(wt(), 'scratch.txt')), true);
  assert.match((await card()).warning, /^cleanup: left: /);
  assert.equal((await cleanup()).state, 'done');
});

test('archive --keep queues no cleanup and prints no cleanup line', async () => {
  await startCard();
  assert.equal((await cli(['wake'])).code, 0);
  await app.db.query("UPDATE agents SET state = 'gone'");
  const a = await cli(['archive', '--keep', '#142']);
  assert.equal(a.code, 0, a.stderr);
  assert.doesNotMatch(a.stdout, /cleanup queued/);
  assert.equal((await app.db.query('SELECT 1 FROM cleanup_jobs')).rowCount, 0);
  assert.equal(fs.existsSync(wt()), true);
});

test('cleanup runs before a start job in the same pass', async () => {
  // an old worktree exists; a cleanup for it is pending and the card has a new start job
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'issue-142', wt()]);
  await startCard();
  await app.db.query("UPDATE cards SET col = 'archived', machine_id = (SELECT id FROM machines LIMIT 1) WHERE task = $1", [TASK]);
  await app.db.query("INSERT INTO cleanup_jobs(id, task, machine_id, branch) SELECT gen_random_uuid(), $1, id, 'issue-142' FROM machines", [TASK]);
  const w = await cli(['wake']);
  assert.equal(w.code, 0, w.stderr);
  assert.match(w.stderr, /cleaned .*worktree removed/);
  assert.equal(hc.state().runs.length, 1);
  assert.equal(fs.existsSync(wt()), true); // removed by the cleanup, then created again by the start
  assert.equal((await app.db.query('SELECT state FROM start_jobs')).rows[0].state, 'done');
});

test('a failed cleanup ack is resent on the next pass', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { s.terminals.find((t) => t.address === terminal).agent = 'bash'; });
  let failing = true;
  const proxy = await startFaultProxy(app.url, (req) => (failing && req.url.includes('/cleanups/') && req.url.endsWith('/ack') ? 500 : null));
  try {
    assert.equal((await cli(['setup', proxy.url])).code, 0);
    const w = await cli(['wake']);
    assert.equal(w.code, 0, w.stderr);
    assert.equal((await cleanup()).state, 'taken');
    assert.equal(fs.existsSync(path.join(h.dir, 'unacked-cleanups.json')), true);
    failing = false;
    assert.equal((await cli(['wake'])).code, 0);
  } finally { await proxy.close(); }
  assert.equal((await cleanup()).state, 'done');
  assert.equal(fs.existsSync(path.join(h.dir, 'unacked-cleanups.json')), false);
  assert.deepEqual(hc.state().rms, [terminal]); // removed once, not again
});

test('cleanup removes an unlabelled terminal that has the card\'s name and worktree', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { const t = s.terminals.find((x) => x.address === terminal); t.agent = 'bash'; t.labels = {}; });
  assert.equal(hc.terminal(terminal).name, 'issue-142');
  assert.equal(hc.terminal(terminal).cwd, wt());
  assert.equal((await cli(['wake'])).code, 0);
  assert.deepEqual(hc.state().rms, [terminal]);
  assert.equal((await card()).warning, null);
});

test('cleanup leaves an unlabelled terminal with another name or cwd', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { const t = s.terminals.find((x) => x.address === terminal); t.agent = 'bash'; t.labels = {}; t.name = 'mine'; });
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(hc.state().rms, undefined);
  assert.equal((await card()).warning, `cleanup: left: ${terminal} is not this card's terminal`);
});

test('cleanup leaves a worktree with ignored files that may matter, removes one with only build output', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { s.terminals.find((t) => t.address === terminal).agent = 'bash'; });
  fs.writeFileSync(path.join(wt(), '.gitignore'), '.env.local\nnode_modules/\n');
  execFileSync('git', ['-C', wt(), 'add', '.gitignore']);
  execFileSync('git', ['-C', wt(), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'ignore']);
  fs.writeFileSync(path.join(wt(), '.env.local'), 'SECRET=1');
  fs.mkdirSync(path.join(wt(), 'node_modules'));
  fs.writeFileSync(path.join(wt(), 'node_modules', 'x.js'), '1');
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(fs.existsSync(path.join(wt(), '.env.local')), true);
  assert.equal((await card()).warning, 'cleanup: left: ignored files present (.env.local)');
});

test('cleanup removes a worktree whose only ignored files are build output', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { s.terminals.find((t) => t.address === terminal).agent = 'bash'; });
  fs.writeFileSync(path.join(wt(), '.gitignore'), 'node_modules/\n');
  execFileSync('git', ['-C', wt(), 'add', '.gitignore']);
  execFileSync('git', ['-C', wt(), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'ignore']);
  fs.mkdirSync(path.join(wt(), 'node_modules'));
  fs.writeFileSync(path.join(wt(), 'node_modules', 'x.js'), '1');
  fs.mkdirSync(path.join(wt(), 'pkg', 'web', 'node_modules'), { recursive: true }); // monorepo: nested build output
  fs.writeFileSync(path.join(wt(), 'pkg', 'web', 'node_modules', 'y.js'), '1');
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(fs.existsSync(wt()), false);
  assert.equal((await card()).warning, null);
});

test('cleanup reports a failed hc rm', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { s.terminals.find((t) => t.address === terminal).agent = 'bash'; s.rmFails = true; });
  assert.equal((await cli(['wake'])).code, 0);
  assert.match((await card()).warning, /^cleanup: left: hc rm failed: rm failed/);
});

test('left texts show the home folder as ~', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { s.terminals.find((t) => t.address === terminal).agent = 'bash'; });
  fs.writeFileSync(path.join(wt(), 'scratch.txt'), 'unsaved');
  assert.equal((await cli(['wake'], { HOME: h.dir })).code, 0);
  const warning = (await card()).warning;
  assert.match(warning, /left: fatal: '~\/app-worktrees\/issue-142'/);
  assert.equal(warning.includes(h.dir), false);
});

test('archiving an archived card prints no cleanup line', async () => {
  await startAndArchive();
  const again = await cli(['archive', '#142']);
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /cleanup queued/);
});

test('cleanup keeps the worktree when another terminal works in a folder inside it', async () => {
  const { terminal } = await startAndArchive();
  fs.mkdirSync(path.join(wt(), 'sub'));
  hc.update((s) => {
    s.terminals.find((t) => t.address === terminal).finished = { exit_code: 0 };
    s.terminals.push({ address: 't78', agent: 'zsh', status: 'idle', labels: {}, name: 'other', cwd: path.join(wt(), 'sub') });
  });
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(fs.existsSync(wt()), true);
  assert.match((await card()).warning, /in use by t78/);
});

test('cleanup keeps the worktree when the terminal list cannot be read', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => { s.terminals.find((t) => t.address === terminal).finished = { exit_code: 0 }; s.lsFailsOnce = true; });
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(fs.existsSync(wt()), true);
  assert.match((await card()).warning, /left: cannot list terminals/);
});

test('cleanup keeps the worktree when another terminal has it as its cwd', async () => {
  const { terminal } = await startAndArchive();
  hc.update((s) => {
    s.terminals.find((t) => t.address === terminal).finished = { exit_code: 0 };
    s.terminals.push({ address: 't77', agent: 'zsh', status: 'idle', labels: {}, name: 'other', cwd: wt() });
  });
  const w = await cli(['wake']);
  assert.equal(w.code, 0, w.stderr);
  assert.equal(fs.existsSync(wt()), true);
  assert.match((await card()).warning, /worktree|in use by t77/);
});
