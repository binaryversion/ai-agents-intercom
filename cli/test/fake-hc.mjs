#!/usr/bin/env node
// Fake `hc` for tests. State lives in the JSON file named by FAKE_HC_STATE:
// { terminals: [{ address, agent, status, labels, sendFails? }], sends: [{ terminal, text, if }] }
// Supports: run --bg --json (records runs, adds a terminal; runFails; runFinishes {exit_code,text} makes every run finish at once, or an array of such objects/null consumed one per run; rmFails makes rm fail), read <t> --json, kill, rm, ls --json, get <t> --json, label <t> k=v..., send [--if idle] [--json] <t> <text>.
// Statuses as real hc: idle, working, done (turn ended, waiting for input), blocked, error; plain send refuses blocked.
import fs from 'node:fs';

const file = process.env.FAKE_HC_STATE;
const load = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (s) => fs.writeFileSync(file, JSON.stringify(s, null, 2));
const fail = (code, kind, message) => {
  process.stdout.write(JSON.stringify({ error: { kind, message, hint: 'nothing was typed' } }) + '\n');
  process.exit(code);
};

const [cmd, ...rest] = process.argv.slice(2);
const opts = {};
const pos = [];
let runCmd = [];
for (let i = 0; i < rest.length; i++) {
  if (cmd === 'run') {
    // run [--bg] [--json] [--no-parent] [--no-notify] [--name X] [--cwd D] <cmd...>: the command starts at the first other word
    if (['--bg', '--no-parent', '--no-notify'].includes(rest[i])) continue;
    if (rest[i] === '--json') { opts.json = true; continue; }
    if (rest[i] === '--name') { opts.name = rest[++i]; continue; }
    if (rest[i] === '--cwd') { opts.cwd = rest[++i]; continue; }
    runCmd = rest.slice(i);
    break;
  }
  if (rest[i] === '--json') opts.json = true;
  else if (rest[i] === '--if') opts.if = rest[++i];
  else pos.push(rest[i]);
}
const state = load();
state.terminals ??= [];
state.sends ??= [];
const find = (t) => state.terminals.find((x) => x.address === t);

if (cmd === 'ls') {
  if (state.lsFailsOnce) { delete state.lsFailsOnce; save(state); fail(1, 'failed', 'ls failed'); }
  const terminals = state.terminals.map((t) => ({ address: t.address, agent: t.agent, name: t.name ?? null, cwd: t.cwd ?? null, state: 'live', status: t.status ?? null }));
  process.stdout.write(JSON.stringify({ hidden_finished: 0, terminals }) + '\n');
} else if (cmd === 'get') {
  const t = find(pos[0]);
  if (!t) fail(1, 'not_found', `no terminal ${pos[0]}`);
  // like real hc: `get` gives the status as an object, `ls` as a string
  const gs = t.getStatus ?? t.status; // getStatus: what `get` reports when it differs from `ls` (the terminal changed in between)
  const status = gs ? { app: t.agent, state: gs } : null;
  const fin = t.finished ? { exit_code: t.finished.exit_code } : {};
  // like real hc: `where` and the Space id are labels in `get` (a top-level field only in `ls`)
  const labels = { ...(t.labels ?? {}), ...(t.where ? { where: t.where } : {}), ...(t.space ? { 'herdr.space': t.space } : {}) };
  process.stdout.write(JSON.stringify({ address: t.address, name: t.name ?? null, cwd: t.cwd ?? null, state: t.finished ? 'finished' : 'live', status, labels, ...fin }) + '\n');
} else if (cmd === 'read') {
  const t = find(pos[0]);
  if (!t) fail(1, 'not_found', `no terminal ${pos[0]}`);
  process.stdout.write(JSON.stringify({ complete: true, how: 'screen', text: t.finished?.text ?? '' }) + '\n');
} else if (cmd === 'label') {
  const t = find(pos[0]);
  if (!t) fail(1, 'not_found', `no terminal ${pos[0]}`);
  t.labels ??= {};
  for (const kv of pos.slice(1)) {
    const [k, v] = kv.split(/=(.*)/s);
    if (v) t.labels[k] = v; else delete t.labels[k];
  }
  save(state);
  process.stdout.write(JSON.stringify({ labels: t.labels }) + '\n');
} else if (cmd === 'send') {
  const [address, text] = pos;
  const t = find(address);
  if (!t) fail(1, 'not_found', `no terminal ${address}`);
  if (opts.if && t.status !== opts.if) fail(1, 'status_mismatch', `${address} is ${t.status ?? 'silent'}, not ${opts.if}`);
  if (t.status === 'blocked') fail(1, 'blocked', `${address} is blocked`);
  if (t.sendFails) fail(1, 'failed', 'send failed');
  state.sends.push({ terminal: address, text, if: opts.if ?? null });
  save(state);
  process.stdout.write(JSON.stringify({ started: null, status: t.status ?? null, turn: 0 }) + '\n');
} else if (cmd === 'run') {
  if (opts.name !== undefined && !/^[a-z0-9_-]{1,32}$/.test(opts.name)) fail(1, 'bad_name', `invalid --name ${opts.name}: 1-32 chars of [a-z0-9-_]`);
  if (state.runFails) fail(1, 'failed', 'run failed');
  if (state.runClobbersLock) fs.writeFileSync(state.runClobbersLock, '999 other-wake\n'); // another wake takes the lock over
  const garbled = state.runGarbled; // hc creates the terminal, then prints something that is not JSON and exits 1
  state.runs ??= [];
  state.runs.push({ cwd: opts.cwd ?? null, name: opts.name ?? null, cmd: runCmd });
  let finished = state.runFinishes ?? undefined; // { exit_code, text }: the program ends at once; an array applies one entry per run
  if (Array.isArray(finished)) { finished = state.runFinishes.shift() ?? undefined; }
  const n = state.terminals.reduce((m, t) => Math.max(m, Number(t.address.slice(1)) || 0), 100) + 1;
  // like hc, report the program `env VAR=x prog` runs, not env
  // (same rule as programName in cli/intercom.mjs: skip env options, their values and VAR=val words)
  const envProgram = () => { for (let i = 1; i < runCmd.length; i++) { const w = runCmd[i]; if (['-u', '-C', '-S', '--unset', '--chdir', '--split-string'].includes(w)) { i++; continue; } if (!w.startsWith('-') && !w.includes('=')) return w; } return undefined; };
  const program = (runCmd[0] === 'env' ? envProgram() : runCmd[0])?.split('/').pop();
  state.terminals.push({ address: `t${n}`, agent: program === 'claude' ? 'claude-code' : program, status: 'idle', labels: {}, name: opts.name ?? null, cwd: opts.cwd ?? null, ...(finished ? { finished } : {}) });
  save(state);
  if (garbled) { process.stderr.write('hc: something odd\n'); process.exit(1); }
  process.stdout.write(JSON.stringify({ address: `t${n}` }) + '\n');
} else if (cmd === 'kill' || cmd === 'rm') {
  if (!find(pos[0])) fail(1, 'not_found', `no terminal ${pos[0]}`);
  if (cmd === 'rm' && state.rmFails) fail(1, 'failed', 'rm failed');
  (state[cmd === 'kill' ? 'kills' : 'rms'] ??= []).push(pos[0]);
  if (cmd === 'rm') state.terminals = state.terminals.filter((x) => x.address !== pos[0]);
  save(state);
  process.stdout.write('{}\n');
} else {
  process.stderr.write(`fake hc: unsupported command ${cmd}\n`);
  process.exit(2);
}
