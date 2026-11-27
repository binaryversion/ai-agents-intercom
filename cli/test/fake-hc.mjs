#!/usr/bin/env node
// Fake `hc` for tests. State lives in the JSON file named by FAKE_HC_STATE:
// { terminals: [{ address, agent, status, labels, sendFails? }], sends: [{ terminal, text, if }] }
// Supports: ls --json, get <t> --json, label <t> k=v..., send [--if idle] [--json] <t> <text>.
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
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === '--json') opts.json = true;
  else if (rest[i] === '--if') opts.if = rest[++i];
  else pos.push(rest[i]);
}
const state = load();
state.terminals ??= [];
state.sends ??= [];
const find = (t) => state.terminals.find((x) => x.address === t);

if (cmd === 'ls') {
  const terminals = state.terminals.map((t) => ({ address: t.address, agent: t.agent, state: 'live', status: t.status ?? null }));
  process.stdout.write(JSON.stringify({ hidden_finished: 0, terminals }) + '\n');
} else if (cmd === 'get') {
  const t = find(pos[0]);
  if (!t) fail(1, 'not_found', `no terminal ${pos[0]}`);
  // like real hc: `get` gives the status as an object, `ls` as a string
  const status = t.status ? { app: t.agent, state: t.status } : null;
  process.stdout.write(JSON.stringify({ address: t.address, state: 'live', status, labels: t.labels ?? {} }) + '\n');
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
} else {
  process.stderr.write(`fake hc: unsupported command ${cmd}\n`);
  process.exit(2);
}
