#!/usr/bin/env node
// intercom CLI: Node >= 18, standard library only.
// Exit codes: 0 ok, 1 usage/API error, 2 server unreachable after retries.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

// ---------- errors & output ----------

class CliError extends Error {
  constructor(message, code = 1) { super(message); this.exitCode = code; }
}
const out = (s) => process.stdout.write(s + '\n');
const printJson = (v) => out(JSON.stringify(v, null, 2));

// ---------- argument parsing ----------

const BOOLEAN_FLAGS = new Set(['json', 'force']);
export function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (inline !== undefined) flags[k] = inline;
      else if (BOOLEAN_FLAGS.has(k)) flags[k] = true;
      else if (i + 1 < argv.length) flags[k] = argv[++i];
      else throw new CliError(`--${k} needs a value`);
    } else pos.push(a);
  }
  return { pos, flags };
}

// ---------- config / identity files (all under INTERCOM_HOME, mode 600) ----------

const home = () => process.env.INTERCOM_HOME || path.join(os.homedir(), '.config', 'intercom');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new CliError(`cannot read ${file}: ${e.message}`);
  }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

const configFile = () => path.join(home(), 'config.json');
const machineFile = () => path.join(home(), 'machine.json');
const credFile = (login) => path.join(home(), 'credentials', `${login}.json`);
const agentFile = (terminal) => path.join(home(), 'agents', `${terminal}.json`);

export function serverUrl() {
  const cfg = readJson(configFile());
  if (!cfg?.server) throw new CliError('no server configured: run `intercom setup <server-url>`');
  return cfg.server.replace(/\/+$/, '');
}

export function listLogins() {
  const dir = path.join(home(), 'credentials');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* none */ }
  return files.map((f) => readJson(path.join(dir, f))).filter(Boolean);
}

/** Person identity: --as, INTERCOM_USER, the only credentials file. Returns { login, token }. */
export function personIdentity(flags) {
  const logins = listLogins();
  const wanted = flags.as || process.env.INTERCOM_USER;
  if (wanted) {
    const c = logins.find((l) => l.login === wanted);
    if (!c) throw new CliError(`not logged in as ${wanted}: run \`intercom login\``);
    return c;
  }
  if (logins.length === 0) throw new CliError('not logged in: run `intercom login`');
  if (logins.length > 1) throw new CliError('several people are logged in here: use --as <login>');
  return logins[0];
}

// ---------- HTTP ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** api(method, path, body, token): retries network errors and 5xx (3 retries, 0.5/1/2 s). */
export async function api(method, apiPath, body, token) {
  const base = serverUrl();
  const baseMs = Number(process.env.INTERCOM_RETRY_BASE_MS ?? 500);
  const timeoutMs = Number(process.env.INTERCOM_TIMEOUT_MS ?? 15000);
  let last;
  for (let attempt = 0; attempt <= 3; attempt++) {
    if (attempt > 0) await sleep(baseMs * 2 ** (attempt - 1));
    let res;
    try {
      res = await fetch(base + '/api/v1' + apiPath, {
        method,
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      last = new CliError(`cannot reach ${base}: ${e.cause?.code || e.message}`, 2);
      continue;
    }
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (res.status >= 500) {
      last = new CliError(data?.error?.message || `server error ${res.status}`, 1);
      continue;
    }
    if (!res.ok) throw new CliError(data?.error?.message || `request failed (${res.status})`);
    return data;
  }
  throw last;
}

// ---------- rendering ----------

export function age(iso, now = Date.now()) {
  const s = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** `<short> <task|to> <kind> <from.label> <age> — <first line of body>` */
export function renderMsg(m) {
  const first = String(m.body).split('\n')[0];
  return `${m.short} ${m.task || m.to} ${m.kind} ${m.from.label} ${age(m.createdAt)} — ${first}`;
}

// ---------- addresses ----------

export function toAddress(to) {
  if (to === 'all') return 'all';
  if (to.startsWith('@')) return `person:${to.slice(1)}`;
  if (/^(person|task):/.test(to)) return to;
  return `task:${to}`; // #142, adhoc-3, owner/repo#1
}

// ---------- commands ----------

const commands = new Map();
const cmd = (name, fn) => commands.set(name, fn);

cmd('setup', async ({ pos, flags }) => {
  if (!pos[0]) throw new CliError('usage: intercom setup <server-url>');
  const server = pos[0].replace(/\/+$/, '');
  writeJson(configFile(), { server });
  flags.json ? printJson({ server }) : out(`server set to ${server}`);
});

cmd('login', async ({ flags }) => {
  let githubToken = flags.token;
  if (!githubToken) {
    try {
      githubToken = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { throw new CliError('no GitHub token: pass --token or run `gh auth login`'); }
  }
  const r = await api('POST', '/login', { githubToken });
  writeJson(credFile(r.login), { login: r.login, token: r.token });
  flags.json ? printJson({ login: r.login }) : out(`logged in as ${r.login}`);
});

cmd('machine', async ({ pos, flags }) => {
  if (pos[0] !== 'add' || !pos[1]) throw new CliError('usage: intercom machine add <name> [--force]');
  if (readJson(machineFile()) && !flags.force) throw new CliError('this computer is already registered as a machine (use --force to replace)');
  const who = personIdentity(flags);
  const r = await api('POST', '/machines', { name: pos[1] }, who.token);
  writeJson(machineFile(), { id: r.id, name: r.name, token: r.token });
  flags.json ? printJson({ id: r.id, name: r.name }) : out(`registered machine ${r.name} (${r.id})`);
});

async function postMessage(flags, who, body) {
  // One clientId per command invocation, reused by api()'s retries.
  const msg = await api('POST', '/messages', { clientId: randomUUID(), ...body }, who.token);
  flags.json ? printJson(msg) : out(renderMsg(msg));
}

cmd('send', async ({ pos, flags }) => {
  if (pos.length < 2) throw new CliError('usage: intercom send <to> <text> [--kind k] [--sub s] [--task t]');
  const who = personIdentity(flags);
  const body = { to: toAddress(pos[0]), kind: flags.kind || 'status', body: pos.slice(1).join(' ') };
  if (flags.sub) body.subkind = flags.sub;
  if (flags.task) body.task = flags.task;
  await postMessage(flags, who, body);
});

cmd('reply', async ({ pos, flags }) => {
  if (pos.length < 2) throw new CliError('usage: intercom reply <msg> <text>');
  const who = personIdentity(flags);
  const orig = await api('GET', `/messages/${encodeURIComponent(pos[0])}`, undefined, who.token);
  await postMessage(flags, who, { kind: 'reply', replyTo: orig.id, body: pos.slice(1).join(' ') });
});

cmd('inbox', async ({ flags }) => {
  const who = personIdentity(flags);
  const r = await api('GET', '/inbox', undefined, who.token);
  if (flags.json) return printJson(r);
  if (r.items.length === 0) return out('inbox is empty');
  for (const i of r.items) out(renderMsg(i.msg));
});

cmd('read', async ({ pos, flags }) => {
  if (pos.length === 0) throw new CliError('usage: intercom read <deliveryId…>');
  const who = personIdentity(flags);
  // Accept a message short id as well as a delivery id.
  const inbox = await api('GET', '/inbox', undefined, who.token);
  const ids = pos.map((p) => inbox.items.find((i) => i.msg.short === p)?.deliveryId ?? p);
  await api('POST', '/deliveries/read', { ids }, who.token);
  flags.json ? printJson({ read: ids }) : out(`marked ${ids.length} read`);
});

cmd('ls', async ({ flags }) => {
  const who = personIdentity(flags);
  const r = await api('GET', '/overview', undefined, who.token);
  if (flags.json) return printJson(r);
  const section = (title, lines) => { out(`${title} (${lines.length})`); lines.forEach((l) => out('  ' + l)); };
  section('needs you', r.needsYou.map(renderMsg));
  section('waiting', r.waiting.map((w) => `${renderMsg(w.msg)} [${w.reason}]`));
  section('recent', r.recent.map(renderMsg));
});

cmd('history', async ({ pos, flags }) => {
  const who = personIdentity(flags);
  const q = pos[0] ? `?task=${encodeURIComponent(pos[0])}` : '';
  const r = await api('GET', `/messages${q}`, undefined, who.token);
  if (flags.json) return printJson(r);
  for (const m of [...r.messages].reverse()) out(renderMsg(m));
});

cmd('me', async ({ flags }) => {
  const server = readJson(configFile())?.server ?? null;
  const people = listLogins().map((l) => l.login);
  const m = readJson(machineFile());
  const machine = m ? { id: m.id, name: m.name } : null;
  const terminal = process.env.HC_TERMINAL_ID;
  const agentReg = terminal ? readJson(agentFile(terminal)) : null;
  const agent = agentReg ? { id: agentReg.id, task: agentReg.task, terminal } : null;
  if (flags.json) return printJson({ server, people, machine, agent });
  out(`server:  ${server ?? '(not set)'}`);
  out(`people:  ${people.join(', ') || '(none)'}`);
  out(`machine: ${machine ? `${machine.name} (${machine.id})` : '(not registered)'}`);
  out(`agent:   ${agent ? `${agent.id} on ${agent.task ?? '?'} (${terminal})` : '(none)'}`);
});

// ---------- main ----------

export async function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const name = pos.shift();
  const fn = commands.get(name);
  if (!fn) throw new CliError(`usage: intercom <${[...commands.keys()].join('|')}> [--json]`);
  await fn({ pos, flags });
}

if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('intercom.mjs')) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`intercom: ${e.message}\n`);
    process.exit(e instanceof CliError ? e.exitCode : 1);
  });
}
