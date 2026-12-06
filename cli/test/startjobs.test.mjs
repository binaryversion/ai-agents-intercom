import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startTestApp, resetDb, tempHome, run, fakeHc, makeRepo, startFaultProxy } from './helpers.mjs';
import { programName } from '../intercom.mjs';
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
const job = async () => (await app.db.query('SELECT state, terminal, error FROM start_jobs')).rows[0];
const card = async () => (await app.db.query('SELECT col, terminal, agent_id, warning FROM cards WHERE task = $1', [TASK])).rows[0];

test('start job creates the worktree, runs the harness in it, registers and labels', async () => {
  await startCard();
  const w = await cli(['wake']);
  assert.equal(w.code, 0, w.stderr);
  assert.equal(hc.state().runs.length, 1);
  const r = hc.state().runs[0];
  assert.equal(r.cwd, wt());
  assert.equal(r.name, 'issue-142');
  assert.match(r.name, /^[a-z0-9_-]{1,32}$/);
  // the hooks (SessionStart after /clear) re-register from INTERCOM_TASK as INTERCOM_USER
  const local = path.join(userHome, '.local', 'bin');
  assert.deepEqual(r.cmd.slice(0, 6), ['env', `PATH=${local}:${agentBin}`, `INTERCOM_TASK=${TASK}`, 'INTERCOM_USER=ana', path.join(agentBin, 'claude'), '--stand-in']);
  assert.equal(r.cmd.length, 7);
  assert.equal(hc.terminal((await card()).terminal).agent, 'claude-code');
  assert.equal(r.cmd[6], `Work on GitHub issue ${TASK}: Add the thing.\n\nMake it so.\n\nDone target: pr-ready. You are registered with intercom on ${TASK}; use intercom status for progress, intercom ask when you need a person, intercom done when the target is reached. Write intercom status as three short lines: "◎ <goal>", "✓ <what is done>", "→ <next step>".`);
  assert.equal(execFileSync('git', ['-C', wt(), 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim(), 'issue-142');
  const c = await card();
  assert.equal(c.col, 'running');
  assert.match(c.terminal, /^t\d+$/);
  const reg = JSON.parse(fs.readFileSync(path.join(h.dir, 'agents', `${c.terminal}.json`), 'utf8'));
  assert.equal(reg.agentId, c.agent_id);
  assert.equal(reg.task, '#142');
  assert.equal(hc.terminal(c.terminal).labels['intercom.agent'], c.agent_id);
  assert.equal((await job()).state, 'done');
  // a second wake does not start it again
  await cli(['wake']);
  assert.equal(hc.state().runs.length, 1);
});

test('start job reuses an existing worktree and branch', async () => {
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'issue-142', wt()]);
  fs.writeFileSync(path.join(wt(), 'keep.txt'), 'x');
  execFileSync('git', ['-C', wt(), 'add', 'keep.txt']);
  execFileSync('git', ['-C', wt(), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'work on issue']);
  const work = execFileSync('git', ['-C', wt(), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await startCard();
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(hc.state().runs[0].cwd, wt());
  assert.equal(fs.existsSync(path.join(wt(), 'keep.txt')), true);
  assert.equal((await job()).state, 'done');
  // branch exists but no worktree: reused, not reset
  fs.rmSync(wt(), { recursive: true });
  execFileSync('git', ['-C', repo, 'worktree', 'prune']);
  await app.db.query('DELETE FROM start_jobs'); 
  await app.db.query("UPDATE cards SET col = 'ready', terminal = NULL, agent_id = NULL WHERE task = $1", [TASK]);
  await app.db.query('DELETE FROM agents');
  assert.equal((await cli(['start', '#142', '--machine', 'laptop-2'])).code, 0);
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(hc.state().runs.length, 2);
  assert.equal(execFileSync('git', ['-C', wt(), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), work); // -B would reset to main
});

test('start job with missing repo fails and reports', async () => {
  await startCard();
  await cli(['repo', 'rm', REPO]);
  const w = await cli(['wake']);
  assert.equal(w.code, 0, w.stderr);
  assert.equal(hc.state().runs?.length ?? 0, 0);
  const j = await job();
  assert.equal(j.state, 'failed');
  assert.match(j.error, /no checkout of acme\/api/);
  const c = await card();
  assert.equal(c.col, 'needs_you');
  assert.match(c.warning, /no checkout/);
});

test('start job whose owner is not logged in fails before any terminal is created', async () => {
  await startCard();
  fs.rmSync(path.join(h.dir, 'credentials', 'ana.json'));
  const w = await cli(['wake']);
  assert.equal(w.code, 0, w.stderr);
  const s = hc.state();
  assert.equal(s.runs?.length ?? 0, 0);
  assert.equal(s.terminals.length, 0);
  assert.equal(fs.existsSync(wt()), false, 'no worktree either');
  assert.equal(fs.existsSync(path.join(h.dir, 'agents')) && fs.readdirSync(path.join(h.dir, 'agents')).length, false);
  const j = await job();
  assert.equal(j.state, 'failed');
  assert.match(j.error, /ana is not logged in here/);
  assert.equal((await card()).col, 'needs_you');
});

test('start job passes the card effort to codex as a config override', async () => {
  fs.writeFileSync(path.join(agentBin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal((await cli(['approve', '#142', '--harness', 'codex', '--effort', 'xhigh'])).code, 0);
  assert.equal((await cli(['start', '#142', '--machine', 'laptop-2'])).code, 0);
  assert.equal((await cli(['wake'], { INTERCOM_HARNESS_CMD_CODEX: 'codex --stand-in' })).code, 0);
  const cmd = hc.state().runs[0].cmd;
  const i = cmd.indexOf('--stand-in');
  assert.deepEqual(cmd.slice(i + 1, i + 3), ['-c', 'model_reasoning_effort="xhigh"']);
});

test('start job passes the card effort to the harness', async () => {
  assert.equal((await cli(['approve', '#142', '--effort', 'high'])).code, 0);
  assert.equal((await cli(['start', '#142', '--machine', 'laptop-2'])).code, 0);
  assert.equal((await cli(['wake'])).code, 0);
  const cmd = hc.state().runs[0].cmd;
  const i = cmd.indexOf('--stand-in');
  assert.deepEqual(cmd.slice(i + 1, i + 3), ['--effort', 'high']);
});

test('a failed ack does not abort the pass; the next wake resends it and starts nothing twice', async () => {
  await startCard();
  let failing = true;
  const proxy = await startFaultProxy(app.url, (req) => (failing && req.url.includes('/jobs/') && req.url.endsWith('/ack') ? 500 : null));
  try {
    assert.equal((await cli(['setup', proxy.url])).code, 0);
    const w = await cli(['wake']);
    assert.equal(w.code, 0, w.stderr);
    assert.equal(hc.state().runs.length, 1);
    assert.equal((await job()).state, 'taken');
    failing = false;
    const w2 = await cli(['wake']);
    assert.equal(w2.code, 0, w2.stderr);
  } finally { await proxy.close(); }
  assert.equal(hc.state().runs.length, 1);
  assert.equal((await job()).state, 'done');
  const c = await card();
  assert.equal(c.col, 'running');
  assert.match(c.terminal, /^t\d+$/);
  assert.equal(fs.existsSync(path.join(h.dir, 'unacked-jobs.json')), false);
});

test('fake hc rejects run names real hc would refuse', async () => {
  const { spawnSync } = await import('node:child_process');
  const go = (name) => spawnSync('hc', ['run', '--bg', '--json', '--name', name, 'claude'], { env: { ...process.env, ...hc.env }, encoding: 'utf8' });
  assert.equal(go('issue-142').status, 0);
  assert.equal(go('#142 Add the thing').status, 1);
  assert.equal(go('a'.repeat(33)).status, 1);
});

test('start job fails before hc run when the harness is not on the agent PATH', async () => {
  await startCard();
  fs.rmSync(path.join(agentBin, 'claude'));
  assert.equal((await cli(['wake'])).code, 0);
  assert.equal(hc.state().runs?.length ?? 0, 0);
  const j = await job();
  assert.equal(j.state, 'failed');
  assert.equal(j.error, 'claude not found on PATH (re-run integrations/install.sh, or set INTERCOM_HARNESS_CMD_CLAUDE_CODE)');
  assert.match((await card()).warning, /claude not found on PATH/);
});

test('start job uses an absolute harness command as is', async () => {
  await startCard();
  fs.rmSync(path.join(agentBin, 'claude'));
  assert.equal((await cli(['wake'], { INTERCOM_HARNESS_CMD_CLAUDE_CODE: '/opt/x/claude --stand-in' })).code, 0);
  assert.deepEqual(hc.state().runs[0].cmd.slice(4, 6), ['/opt/x/claude', '--stand-in']);
  assert.equal((await job()).state, 'done');
});

test('start job whose harness exits at once fails with the last output line and cleans up', async () => {
  await startCard();
  hc.update((s) => { s.runFinishes = { exit_code: 127, text: "env: 'claude': No such file or directory\n\n" }; });
  assert.equal((await cli(['wake'])).code, 0);
  const s = hc.state();
  assert.equal(s.runs.length, 1);
  assert.equal(s.terminals.length, 0);
  assert.deepEqual(s.rms, s.kills);
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'agents')), []);
  const j = await job();
  assert.equal(j.state, 'failed');
  assert.equal(j.error, "claude exited at once (exit 127): env: 'claude': No such file or directory");
  assert.equal((await app.db.query("SELECT 1 FROM agents WHERE state = 'active'")).rowCount, 0);
  const c = await card();
  assert.equal(c.col, 'needs_you');
  assert.match(c.warning, /exited at once \(exit 127\)/);
});

const oldTerminal = () => hc.update((s) => { s.terminals.push({ address: 't50', agent: 'claude-code', status: 'idle', labels: {}, name: 'issue-142', cwd: wt() }); });

test('failed hc run leaves an older terminal of the same card alone', async () => {
  await startCard();
  oldTerminal();
  hc.update((s) => { s.runFails = true; });
  assert.equal((await cli(['wake'])).code, 0);
  assert.deepEqual(hc.state().terminals.map((t) => t.address), ['t50']);
  assert.equal((await job()).state, 'failed');
});

test('unparsable hc run output removes the terminal hc just made, not an older one of the card', async () => {
  await startCard();
  oldTerminal();
  hc.update((s) => { s.runGarbled = true; });
  assert.equal((await cli(['wake'])).code, 0);
  assert.deepEqual(hc.state().terminals.map((t) => t.address), ['t50']);
  assert.equal((await job()).state, 'failed');
  assert.match((await job()).error, /hc run failed/);
});

test('lost wake lock: every fetched start job is still run and acked, then the pass stops', async () => {
  app.github.addIssue({ repo: REPO, number: 143, title: 'Second', body: 'b', assignees: ['ana'], status: 'Backlog' });
  await syncOnce(app.db, gh, app.config);
  for (const n of ['#142', '#143']) {
    assert.equal((await cli(['approve', n])).code, 0);
    const s = await cli(['start', n, '--machine', 'laptop-2']);
    assert.equal(s.code, 0, s.stderr);
  }
  hc.update((s) => { s.runClobbersLock = path.join(h.dir, 'wake.lock'); });
  const w = await cli(['wake']);
  assert.equal(w.code, 0, w.stderr);
  assert.match(w.stderr, /lost wake\.lock/);
  assert.equal(hc.state().runs.length, 2);
  const states = (await app.db.query('SELECT state FROM start_jobs')).rows.map((r) => r.state);
  assert.deepEqual(states, ['done', 'done']);
});

test('start job: when the first hc ls fails, a failed hc run removes no terminal', async () => {
  await startCard();
  oldTerminal();
  hc.update((s) => { s.lsFailsOnce = true; s.runGarbled = true; });
  assert.equal((await cli(['wake'])).code, 0);
  // the garbled run created t101; with no trustworthy list before the run, nothing is removed
  assert.deepEqual(hc.state().terminals.map((t) => t.address).sort(), ['t101', 't50']);
  assert.equal((await job()).state, 'failed');
});

test('start job with an env-prefixed harness command names the program, not env, when it exits at once', async () => {
  await startCard();
  hc.update((s) => { s.runFinishes = [{ exit_code: 1, text: 'boom\n' }]; });
  assert.equal((await cli(['wake'], { INTERCOM_AGENT_PATH: `${agentBin}:/usr/bin:/bin`, INTERCOM_HARNESS_CMD_CLAUDE_CODE: `env FOO=1 ${path.join(agentBin, 'claude')}` })).code, 0);
  assert.equal((await job()).error, 'claude exited at once (exit 1): boom');
});

test('programName skips env options, their values and VAR=val words', () => {
  assert.equal(programName(['claude']), 'claude');
  assert.equal(programName(['/opt/x/claude', '--stand-in']), 'claude');
  assert.equal(programName(['env', 'FOO=1', 'claude']), 'claude');
  assert.equal(programName(['/usr/bin/env', '-u', 'X', 'claude']), 'claude');
  assert.equal(programName(['env', '-i', '-C', '/tmp', 'FOO=1', '/opt/bin/codex']), 'codex');
  assert.equal(programName(['env', '--unset', 'X', 'claude']), 'claude');
  assert.equal(programName(['env', '--unset=X', 'claude']), 'claude');
});

const twoCards = async () => {
  app.github.addIssue({ repo: REPO, number: 143, title: 'Second', body: 'b', assignees: ['ana'], status: 'Backlog' });
  await syncOnce(app.db, gh, app.config);
  for (const n of ['#142', '#143']) {
    assert.equal((await cli(['approve', n])).code, 0);
    assert.equal((await cli(['start', n, '--machine', 'laptop-2'])).code, 0);
  }
};

test('shared startup wait: a dead harness fails and is cleaned up, its sibling stays running', async () => {
  await twoCards();
  hc.update((s) => { s.runFinishes = [{ exit_code: 3, text: 'dead\n' }, null]; });
  assert.equal((await cli(['wake'])).code, 0);
  const jobs = (await app.db.query('SELECT task, state, terminal, error FROM start_jobs ORDER BY task')).rows;
  assert.equal(jobs[0].state, 'failed');
  assert.equal(jobs[0].error, 'claude exited at once (exit 3): dead');
  assert.equal(jobs[1].state, 'done');
  const s = hc.state();
  assert.equal(s.runs.length, 2);
  assert.deepEqual(s.rms, s.kills);
  assert.equal(s.rms.length, 1);
  assert.deepEqual(s.terminals.map((t) => t.address), [jobs[1].terminal]);
  assert.equal(fs.readdirSync(path.join(h.dir, 'agents')).length, 1);
  const active = (await app.db.query("SELECT terminal FROM agents WHERE state = 'active'")).rows;
  assert.deepEqual(active.map((r) => r.terminal), [jobs[1].terminal]);
});

test('server unreachable at ack time: every result is saved, harnesses stay up, the pass exits 2', async () => {
  await twoCards();
  const proxy = await startFaultProxy(app.url, (req) => (req.url.includes('/jobs/') && req.url.endsWith('/ack') ? 'drop' : null));
  try {
    assert.equal((await cli(['setup', proxy.url])).code, 0);
    const w = await cli(['wake'], { INTERCOM_RETRY_BASE_MS: '1' });
    assert.equal(w.code, 2, w.stderr);
  } finally { await proxy.close(); }
  const acks = JSON.parse(fs.readFileSync(path.join(h.dir, 'unacked-jobs.json'), 'utf8')).acks;
  assert.equal(acks.length, 2);
  assert.ok(acks.every((a) => a.result.ok));
  const s = hc.state();
  assert.equal(s.terminals.length, 2);
  assert.ok(s.terminals.every((t) => t.labels['intercom.agent']));
  assert.equal((await app.db.query("SELECT 1 FROM agents WHERE state = 'active'")).rowCount, 2);
});
