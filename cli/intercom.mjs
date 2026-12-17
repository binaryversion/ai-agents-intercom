#!/usr/bin/env node
// intercom CLI: Node >= 18, standard library only.
// Exit codes: 0 ok, 1 usage/API error, 2 server unreachable after retries.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

// ---------- errors & output ----------

class CliError extends Error {
  // status: the HTTP status when the server answered with an error
  constructor(message, code = 1, status = null) { super(message); this.exitCode = code; this.status = status; }
}
const out = (s) => process.stdout.write(s + '\n');
const printJson = (v) => out(JSON.stringify(v, null, 2));

// ---------- argument parsing ----------

const BOOLEAN_FLAGS = new Set(['json', 'force', 'quiet', 'keep', 'fast', 'silent', 'here', 'mine']);
// flags that may be given more than once: their value is the list of every value, in order
const REPEATABLE_FLAGS = new Set(['option']);
export function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      let v;
      if (inline !== undefined) v = inline;
      else if (BOOLEAN_FLAGS.has(k)) v = true;
      else if (i + 1 < argv.length) v = argv[++i];
      else throw new CliError(`--${k} needs a value`);
      if (REPEATABLE_FLAGS.has(k)) (flags[k] ??= []).push(v);
      else flags[k] = v;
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

/** The hc terminal this command runs in (HC_TERMINAL_ID, e.g. `t7`). */
function hcTerminal() {
  const t = process.env.HC_TERMINAL_ID;
  if (!t) throw new CliError('not inside an hc terminal');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(t)) throw new CliError(`bad HC_TERMINAL_ID: ${t}`);
  return t;
}

/** Agent identity of this terminal: agents/<terminal>.json → { agentId, token, task, owner, terminal }. */
export function agentIdentity() {
  const terminal = hcTerminal();
  const reg = readJson(agentFile(terminal));
  if (!reg) throw new CliError(`no agent is registered in terminal ${terminal}: run \`intercom register\``);
  return { ...reg, terminal };
}

/**
 * For commands people and agents share: this terminal's agent, unless --as names a person. A leftover
 * agents/<terminal>.json counts only while the terminal still carries that agent's intercom.agent label.
 */
function callerIdentity(flags) {
  if (!flags.as && process.env.HC_TERMINAL_ID) {
    let me = null;
    try { me = agentIdentity(); } catch { /* not an agent terminal */ }
    if (me && hc(['get', me.terminal, '--json']).json?.labels?.['intercom.agent'] === me.agentId) return me;
  }
  return personIdentity(flags);
}

// ---------- hc ----------

/**
 * Runs `hc <args>`; never throws. Returns { code, json, detail } (json: parsed stdout or null).
 * INTERCOM_HC (written into the installed wrapper) is hc's absolute path: systemd user units lack ~/.local/bin.
 */
function hc(args, timeoutMs = 20000) {
  const r = spawnSync(process.env.INTERCOM_HC || 'hc', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  const detail = r.error ? r.error.message
    : json?.error?.message || (r.stderr || r.stdout || '').trim() || `exit ${r.status}`;
  return { code: r.error ? -1 : r.status, json, detail };
}

// ---------- HTTP ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * api(method, path, body, token, opts): retries network errors and 5xx (3 retries, 0.5/1/2 s).
 * opts.attempts (default 4) and opts.timeoutMs (per attempt) shorten that for callers that have a fallback.
 */
export async function api(method, apiPath, body, token, opts = {}) {
  const base = serverUrl();
  const baseMs = Number(process.env.INTERCOM_RETRY_BASE_MS ?? 500);
  const timeoutMs = Math.min(Number(process.env.INTERCOM_TIMEOUT_MS ?? 15000), opts.timeoutMs ?? Infinity);
  const attempts = opts.attempts ?? 4;
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(baseMs * 2 ** (attempt - 1));
    let res, text;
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
      text = await res.text(); // a reset or timeout while reading the body is retried too
    } catch (e) {
      last = new CliError(`cannot reach ${base}: ${e.cause?.code || e.message}`, 2);
      continue;
    }
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (res.status >= 500) {
      last = new CliError(data?.error?.message || `server error ${res.status}`, 1, res.status);
      continue;
    }
    if (!res.ok) throw new CliError(data?.error?.message || `request failed (${res.status})`, 1, res.status);
    return data;
  }
  throw last;
}

/** --fast (the Herdr panel's polls): 2 tries of at most 5 s, so a read ends well inside the panel's 20 s limit. */
const readOpts = (flags) => (flags.fast ? { attempts: 2, timeoutMs: 5000 } : {});

// ---------- rendering ----------

export function age(iso, now = Date.now()) {
  const s = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** `<short> <task|to> <kind> <from.label>[ → <agent address>] <age> — <first line of body>` */
export function renderMsg(m) {
  const first = String(m.body).split('\n')[0];
  const toAgent = m.toAgent ? ` → ${m.to}` : '';
  return `${m.short} ${m.task || m.to} ${m.kind} ${m.from.label}${toAgent} ${age(m.createdAt)} — ${first}`;
}

// ---------- addresses ----------

// @x goes to the server as written: it is the person x when x is someone's login, else an agent address
// (@owner/machine/terminal, @machine/terminal, @terminal, @issue-N, @adhoc-N). agent:<id> names one agent exactly.
export function toAddress(to) {
  if (to === 'all') return 'all';
  if (to.startsWith('@') || to.startsWith('agent:')) return to;
  if (/^(person|task):/.test(to)) return to;
  return `task:${to}`; // #142, adhoc-3, owner/repo#1
}

/** An agent address: written as `@owner/machine/terminal`, or `agent:<id8>` when a part has characters an address cannot hold. */
export function agentAddressOf(owner, machine, terminal, id) {
  const ok = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) && s.length <= 64;
  return ok(owner) && ok(machine) && ok(terminal) ? `@${owner}/${machine}/${terminal}` : `agent:${String(id).replace(/-/g, '').slice(0, 8)}`;
}

// What a server from before agent addresses says to any @… it does not know.
const OLD_SERVER_TO = /to must be task:<id>, person:<login> or all$/;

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

/** POST /messages with one clientId per command invocation (reused by api()'s retries and the fallback below). */
async function sendMessage(who, body, clientId = randomUUID()) {
  const to = body.to;
  const payload = { clientId, ...body };
  // a person's @terminal means a terminal on this machine: tell the server which one this is
  if (typeof to === 'string' && to.startsWith('@')) {
    const m = readJson(machineFile());
    if (m?.id) payload.here = m.id;
  }
  try {
    return await api('POST', '/messages', payload, who.token);
  } catch (e) {
    if (!(e.status === 400 && OLD_SERVER_TO.test(e.message) && typeof to === 'string' && (to.startsWith('@') || to.startsWith('agent:')))) throw e;
    // a server from before agent addresses: @login still reaches the person; anything else needs the newer server
    if (/^@[^/]+$/.test(to)) return api('POST', '/messages', { ...payload, to: `person:${to.slice(1)}` }, who.token);
    throw new CliError(`the server does not know agent addresses like ${to}: update the server`);
  }
}

async function postMessage(flags, who, body) {
  // One clientId per command invocation, reused by api()'s retries. --client-id <id> (the Herdr panel) makes a
  // repeated command idempotent too: the server returns the message already sent with that id.
  const given = typeof flags['client-id'] === 'string' ? flags['client-id'].trim() : '';
  if (flags['client-id'] !== undefined && !given) throw new CliError('--client-id needs a value');
  const msg = await sendMessage(who, body, given || randomUUID());
  flags.json ? printJson(msg) : out(renderMsg(msg));
}

// --option, repeatable: the answers proposed with a question or request (the person can pick one or write another)
function withOptions(body, flags) {
  const options = flags.option ?? [];
  if (options.length === 0) return body;
  if (body.kind !== 'question' && body.kind !== 'request') throw new CliError('--option goes with a question or a request');
  return { ...body, options };
}

cmd('send', async ({ pos, flags }) => {
  if (pos.length < 2) throw new CliError('usage: intercom send <to> <text> [--kind k] [--sub s] [--task t] [--option text]... [--client-id id]\n(to: all, @login, #task, person:login, or an agent: @owner/machine/terminal, @machine/terminal, @terminal, @issue-N, agent:<id>)');
  if (!pos[0].trim()) throw new CliError('send needs a recipient: all, @login, #task, person:login or an agent (@machine/t3, @owner/machine/t3, agent:<id>)');
  const who = callerIdentity(flags); // from an agent terminal (a Maestro, say): the agent sends it
  const body = { to: toAddress(pos[0].trim()), kind: flags.kind || 'status', body: pos.slice(1).join(' ') };
  if (flags.sub) body.subkind = flags.sub;
  if (flags.task) body.task = flags.task;
  await postMessage(flags, who, withOptions(body, flags));
});

cmd('reply', async ({ pos, flags }) => {
  if (pos.length < 2) throw new CliError('usage: intercom reply [--client-id id] <msg> <text>');
  const who = callerIdentity(flags);
  const orig = await api('GET', `/messages/${encodeURIComponent(pos[0])}`, undefined, who.token);
  await postMessage(flags, who, { kind: 'reply', replyTo: orig.id, body: pos.slice(1).join(' ') });
});

// Handled outside intercom ("mark replied"): closes the question; a person's dismiss tells the asking agent, unless
// --silent. In an agent's terminal (no --as) it is the agent closing its own question, answered in its session.
cmd('dismiss', async ({ pos, flags }) => {
  if (pos.length !== 1) throw new CliError('usage: intercom dismiss [--silent] <msg>');
  const who = callerIdentity(flags);
  const r = await api('POST', `/messages/${encodeURIComponent(pos[0])}/dismiss`, flags.silent ? { notify: false } : {}, who.token);
  flags.json ? printJson(r) : out(`dismissed ${pos[0]}${r.closed ? ' (closed)' : ''}${r.dropped ? ` (${r.dropped} undelivered dropped)` : ''}${r.notified ? ' (agent told)' : ''}`);
});

cmd('inbox', async ({ flags }) => {
  const who = callerIdentity(flags);
  const r = await api('GET', '/inbox', undefined, who.token, readOpts(flags));
  if (flags.json) return printJson(r);
  if (r.items.length === 0) return out('inbox is empty');
  for (const i of r.items) out(renderMsg(i.msg));
});

cmd('read', async ({ pos, flags }) => {
  if (pos.length === 0) throw new CliError('usage: intercom read <deliveryId…>');
  const who = callerIdentity(flags);
  // Accept a message short id as well as a delivery id.
  const inbox = await api('GET', '/inbox', undefined, who.token);
  const ids = pos.map((p) => {
    const hit = inbox.items.find((i) => i.deliveryId === p || i.msg.short === p || i.msg.id === p);
    if (!hit) throw new CliError(`${p} is not in your inbox (already read, or not addressed to you)`);
    return hit.deliveryId;
  });
  await api('POST', '/deliveries/read', { ids }, who.token);
  flags.json ? printJson({ read: ids }) : out(`marked ${ids.length} read`);
});

cmd('ls', async ({ flags }) => {
  const who = personIdentity(flags);
  const r = await api('GET', '/overview', undefined, who.token, readOpts(flags));
  if (flags.json) return printJson(r);
  const section = (title, lines) => { out(`${title} (${lines.length})`); lines.forEach((l) => out('  ' + l)); };
  section('needs you', r.needsYou.map((m) => renderMsg(m) + (m.options?.length ? ` [options: ${m.options.join(' | ')}]` : '')));
  section('waiting on others', (r.waitingOnOthers ?? []).map((m) => `${renderMsg(m)}${m.to && !m.toAgent ? ` [to ${m.to}]` : ''}`));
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
  const agent = agentReg ? { id: agentReg.agentId, task: agentReg.task, terminal, address: agentAddressOf(agentReg.owner, m?.name, terminal, agentReg.agentId) } : null;
  if (flags.json) return printJson({ server, people, machine, agent });
  out(`server:  ${server ?? '(not set)'}`);
  out(`people:  ${people.join(', ') || '(none)'}`);
  out(`machine: ${machine ? `${machine.name} (${machine.id})` : '(not registered)'}`);
  out(`agent:   ${agent ? `${agent.id} on ${agent.task ?? '?'} (${terminal})` : '(none)'}`);
  if (agent) out(`address: ${agent.address}`);
});

// ---------- addresses: who can be addressed, and who am I ----------

async function fetchAgents(who) {
  try {
    return (await api('GET', '/agents', undefined, who.token)).agents;
  } catch (e) {
    if (e.status === 404) throw new CliError('the server does not list agents yet: update the server');
    throw e;
  }
}

cmd('agents', async ({ pos, flags }) => {
  if (pos.length !== 0) throw new CliError('usage: intercom agents [--here] [--mine] [--task t] [--json]');
  const who = callerIdentity(flags);
  let list = await fetchAgents(who);
  if (flags.here) {
    const m = readJson(machineFile());
    if (!m) throw new CliError('--here: this computer is not registered as a machine');
    list = list.filter((a) => a.machineId === m.id);
  }
  if (flags.mine) list = list.filter((a) => a.login.toLowerCase() === (who.owner ?? who.login).toLowerCase());
  if (flags.task) {
    // #7 matches a task shown as #7 or other/repo#7; acme/api#7 matches one shown as #7 (the default repo)
    const t = String(flags.task).trim();
    list = list.filter((a) => a.task === t || (t.startsWith('#') && a.task.endsWith(t)) || (a.task.startsWith('#') && t.endsWith(a.task)));
  }
  if (flags.json) return printJson({ agents: list });
  if (list.length === 0) return out('no agents');
  for (const a of list) {
    const state = a.status ? `${a.status} ${age(a.statusAt ?? a.lastSeenAt)}` : `seen ${age(a.lastSeenAt)}`;
    out(`${a.address}  ${a.task}  ${a.harness}  ${state}${a.you ? '  (you)' : ''}`);
  }
});
commands.set('who', commands.get('agents'));

cmd('whoami', async ({ pos, flags }) => {
  if (pos.length !== 0) throw new CliError('usage: intercom whoami [--json]');
  const who = callerIdentity(flags);
  let r;
  if (who.agentId) {
    // the server's word when it has one (same address as from.address on what this agent sends)
    let entry = null;
    try { entry = (await fetchAgents(who)).find((a) => a.agentId === who.agentId) ?? null; } catch { /* older server or offline */ }
    const m = readJson(machineFile());
    const address = entry?.address ?? agentAddressOf(who.owner, m?.name, who.terminal, who.agentId);
    r = { kind: 'agent', address, id: `agent:${String(who.agentId).replace(/-/g, '').slice(0, 8)}`, agentId: who.agentId, login: who.owner ?? null, task: entry?.task ?? who.task ?? null, terminal: who.terminal };
  } else {
    r = { kind: 'person', address: `@${who.login}`, login: who.login };
  }
  if (flags.json) return printJson(r);
  out(r.address);
});

// ---------- agents ----------

/** --quiet (used by harness hooks): no output and exit 0 whatever happens. */
async function quietly(flags, fn) {
  try { await fn(); } catch (e) { if (!flags.quiet) throw e; }
}

// One lock file in INTERCOM_HOME serialises wake passes, and keeps a wake from checking a terminal's label
// while `register` is between creating the agent and labelling its terminal.
const LOCK_STALE_MS = 5 * 60 * 1000;
const lockFile = () => path.join(home(), 'wake.lock');

// The lock holds `<pid> <token>`; only the holder of the token removes or refreshes it.
const lockToken = `${process.pid} ${randomUUID()}`;
const ownLock = () => { try { return fs.readFileSync(lockFile(), 'utf8').trim() === lockToken; } catch { return false; } };

export function tryLock() {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(lockFile(), 'wx', 0o600);
      fs.writeSync(fd, `${lockToken}\n`);
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw new CliError(`cannot create ${lockFile()}: ${e.message}`);
      let st;
      try { st = fs.statSync(lockFile()); } catch { continue; } // just released: try again
      if (Date.now() - st.mtimeMs < LOCK_STALE_MS) return false;
      try { fs.unlinkSync(lockFile()); } catch { /* someone else took it over */ }
    }
  }
  return false;
}
export function unlock() {
  if (ownLock()) { try { fs.unlinkSync(lockFile()); } catch { /* gone already */ } }
}

/** Marks the lock fresh so a long pass is not taken for stale; false if it is no longer ours. */
export function refreshLock() {
  if (!ownLock()) return false;
  const now = new Date();
  try { fs.utimesSync(lockFile(), now, now); return true; } catch { return false; }
}

/** Runs fn holding the lock. waitMs 0: false when the lock is busy. Otherwise waits, then throws; never runs unlocked. */
async function withLock(waitMs, fn) {
  const until = Date.now() + waitMs;
  let held = tryLock();
  while (!held && Date.now() < until) { await sleep(200); held = tryLock(); }
  if (!held) {
    if (waitMs === 0) return false;
    throw new CliError(`another intercom wake or register is running (${lockFile()} still held after ${Math.round(waitMs / 1000)} s); try again`);
  }
  try { await fn(); } finally { unlock(); }
  return true;
}

const HARNESSES = ['claude-code', 'codex'];
const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'fish', 'ksh', 'tcsh', 'pwsh']);
/** True when hc reports a plain shell (`bash`, `/bin/zsh`, `-zsh`) as the terminal's program: the agent exited. */
const isShell = (program) => typeof program === 'string' && SHELLS.has(program.split('/').pop().replace(/^-/, '').toLowerCase());

cmd('register', async ({ flags }) => quietly(flags, async () => {
  const terminal = hcTerminal();
  const machine = readJson(machineFile());
  if (!machine) throw new CliError('this computer is not registered as a machine: run `intercom machine add <name>`');
  const who = personIdentity(flags);
  const task = flags.task || process.env.INTERCOM_TASK || (await api('POST', '/tasks', {}, who.token)).id;
  let harness = flags.harness;
  if (!harness) {
    const ls = hc(['ls', '--json']);
    harness = ls.json?.terminals?.find((t) => t.address === terminal)?.agent;
    if (!harness) throw new CliError(`cannot tell which harness runs in ${terminal} (${ls.detail}): pass --harness claude-code|codex`);
  }
  let label;
  // Hold the wake lock (waiting up to 15 s; the hooks allow 30) so a wake pass never sees the new agent before its
  // terminal label. A wake can hold the lock longer (typing into a terminal waits up to 90 s): then this fails with
  // "still held", and the next session start (or `intercom register`) tries again. Waiting longer would outlast the hook.
  await withLock(Number(process.env.INTERCOM_LOCK_WAIT_MS ?? 15000), async () => {
    const r = await api('POST', '/agents', { task, machineId: machine.id, terminal, harness }, who.token);
    writeJson(agentFile(terminal), { agentId: r.id, token: r.token, task: r.task, owner: who.login, harness });
    const l = hc(['label', terminal, `intercom.agent=${r.id}`]);
    if (l.code !== 0) {
      await api('DELETE', `/agents/${r.id}`, undefined, r.token).catch(() => {});
      fs.rmSync(agentFile(terminal), { force: true });
      throw new CliError(`could not label terminal ${terminal}: ${l.detail}`);
    }
    label = { agentId: r.id, task: r.task, terminal, label: `${who.login}'s agent on ${r.task} (${harness}, ${machine.name}/${terminal})` };
  });
  if (flags.quiet) return;
  flags.json ? printJson(label) : out(`registered as ${label.label}`);
}));

cmd('unregister', async ({ flags }) => quietly(flags, async () => {
  const me = agentIdentity();
  let failure = null;
  try { await api('DELETE', `/agents/${me.agentId}`, undefined, me.token); } catch (e) { failure = e; }
  // Clean up locally either way: without the label the waker reports this agent gone on its next pass.
  if (hc(['get', me.terminal, '--json']).json?.labels?.['intercom.agent'] === me.agentId) {
    hc(['label', me.terminal, 'intercom.agent=']);
  }
  fs.rmSync(agentFile(me.terminal), { force: true });
  if (failure) throw failure;
  if (!flags.quiet) flags.json ? printJson({ unregistered: me.agentId }) : out(`unregistered ${me.agentId}`);
}));

const textArg = (pos, usage) => {
  if (pos.length === 0) throw new CliError(`usage: ${usage}`);
  return pos.join(' ');
};

// --to <address>: ask or request another agent (or a person) instead of your own person
function withTo(body, flags) {
  if (flags.to === undefined) return body;
  const to = String(flags.to).trim();
  if (!to) throw new CliError('--to needs an address: @machine/terminal, @owner/machine/terminal, agent:<id> or @login');
  return { ...body, to: toAddress(to) };
}

cmd('ask', async ({ pos, flags }) => {
  const body = textArg(pos, 'intercom ask <question> [--to address] [--option text]...');
  const me = agentIdentity();
  const msg = await sendMessage(me, withTo(withOptions({ kind: 'question', body }, flags), flags));
  const to = flags.to !== undefined ? ` to ${msg.to}` : '';
  flags.json ? printJson(msg) : out(`Question sent${to} (${msg.short}). End your turn now; the answer will be typed here.`);
});

cmd('request', async ({ pos, flags }) => {
  const usage = 'intercom request review|verify <text> [--to address] [--option text]...';
  if (!['review', 'verify'].includes(pos[0])) throw new CliError(`usage: ${usage}`);
  const body = textArg(pos.slice(1), usage);
  await postMessage(flags, agentIdentity(), withTo(withOptions({ kind: 'request', subkind: pos[0], body }, flags), flags));
});

cmd('status', async ({ pos, flags }) => {
  const body = textArg(pos, 'intercom status <text>');
  await postMessage(flags, agentIdentity(), withOptions({ kind: 'status', body }, flags));
});

cmd('done', async ({ pos, flags }) => {
  const body = textArg(pos, 'intercom done <summary>');
  await postMessage(flags, agentIdentity(), withOptions({ kind: 'status', subkind: 'done', body }, flags));
});

// ---------- repos (which GitHub repos have a checkout on this machine) ----------

const reposFile = () => path.join(home(), 'repos.json');
const readRepos = () => readJson(reposFile()) ?? {};
const isGitWorkTree = (dir) => {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return r.status === 0 && r.stdout.trim() === 'true';
};

cmd('repo', async ({ pos, flags }) => {
  const usage = 'intercom repo add <owner/repo> <path> | rm <owner/repo> | ls [--json]';
  const [sub, repo, dir] = pos;
  const repos = readRepos();
  if (sub === 'add') {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !dir) throw new CliError(`usage: ${usage}`);
    const abs = path.resolve(dir);
    if (!isGitWorkTree(abs)) throw new CliError(`${abs} is not a git work tree`);
    repos[repo] = abs;
    writeJson(reposFile(), repos);
    out(`${repo} -> ${abs}`);
  } else if (sub === 'rm') {
    if (!repo) throw new CliError(`usage: ${usage}`);
    if (!(repo in repos)) throw new CliError(`${repo} is not in the repo list`);
    delete repos[repo];
    writeJson(reposFile(), repos);
    out(`removed ${repo}`);
  } else if (sub === 'ls') {
    if (flags.json) printJson(repos);
    else for (const [r, d] of Object.entries(repos)) out(`${r}  ${d}`);
  } else throw new CliError(`usage: ${usage}`);
});

// ---------- board ----------

const COLUMNS = ['todo', 'ready', 'running', 'needs_you', 'done'];
const taskPath = (task) => encodeURIComponent(task);

cmd('board', async ({ flags }) => {
  const who = personIdentity(flags);
  const b = await api('GET', '/board', undefined, who.token, readOpts(flags));
  if (flags.json) return printJson(b);
  const rank = (c) => { const i = COLUMNS.indexOf(c.column); return i < 0 ? COLUMNS.length : i; };
  const multi = new Set(b.cards.map((c) => c.repo)).size > 1;
  for (const c of [...b.cards].sort((x, y) => rank(x) - rank(y) || x.number - y.number)) {
    const where = c.machine ? `  [${c.machine.name}${c.terminal ? `/${c.terminal}` : ''}]` : '';
    out(`${multi ? c.task : `#${c.number}`}  ${c.column}  ${c.title}${where}`);
  }
});

cmd('sync', async ({ pos, flags }) => {
  if (pos.length !== 0) throw new CliError('usage: intercom sync');
  const who = personIdentity(flags);
  const r = await api('POST', '/sync', {}, who.token);
  if (flags.json) printJson(r ?? { ok: true });
  else out(r?.throttled ? 'sync already requested in the last 10 s' : 'sync requested');
});

const printCard = (flags, c) => (flags.json ? printJson(c) : out(`${c.task}  ${c.column}  ${c.title}`));

cmd('approve', async ({ pos, flags }) => {
  if (pos.length !== 1) throw new CliError('usage: intercom approve <task> [--target T] [--harness H] [--model M] [--effort E]');
  const who = personIdentity(flags);
  const body = {};
  if (flags.target) body.doneTarget = flags.target;
  for (const k of ['harness', 'model', 'effort']) if (flags[k] !== undefined) body[k] = flags[k]; // "" clears model/effort
  printCard(flags, await api('POST', `/cards/${taskPath(pos[0])}/approve`, body, who.token));
});

cmd('start', async ({ pos, flags }) => {
  if (pos.length !== 1 || !flags.machine) throw new CliError('usage: intercom start <task> --machine <name|id>');
  const who = personIdentity(flags);
  const { machines } = await api('GET', '/board', undefined, who.token);
  const m = machines.find((x) => x.id === flags.machine) ?? machines.find((x) => x.name === flags.machine);
  if (!m) throw new CliError(`no machine ${flags.machine} of yours (have: ${machines.map((x) => x.name).join(', ') || 'none'})`);
  printCard(flags, await api('POST', `/cards/${taskPath(pos[0])}/start`, { machineId: m.id }, who.token));
});

cmd('archive', async ({ pos, flags }) => {
  if (pos.length !== 1) throw new CliError('usage: intercom archive [--keep] <task>');
  const who = personIdentity(flags);
  const card = await api('POST', `/cards/${taskPath(pos[0])}/archive`, flags.keep ? { keep: true } : {}, who.token);
  printCard(flags, card);
  if (!flags.json && card.cleanupQueued) out(`cleanup queued on ${card.machine.name}`);
});

cmd('issue', async ({ pos, flags }) => {
  if (pos.length !== 1) throw new CliError('usage: intercom issue <task> [--json]');
  const who = personIdentity(flags);
  const i = await api('GET', `/tasks/${taskPath(pos[0])}/issue`, undefined, who.token);
  if (flags.json) return printJson(i);
  out(`${i.repo}#${i.number}  ${i.title}  [${i.state}${i.stateReason ? `: ${i.stateReason}` : ''}]  opened by ${i.author ?? 'unknown'} ${i.createdAt}`);
  if (i.body) out(`\n${i.body}`);
  for (const e of i.timeline) out(`\n${e.at}  ${e.actor ?? 'someone'}  ${e.kind}${e.body ? `\n${e.body}` : ''}`);
});

cmd('comment', async ({ pos, flags }) => {
  const usage = 'usage: intercom comment <task> <text> | intercom comment <task> --file <path> | intercom comment <task> - (reads stdin) [--client-id id]\n(the same --client-id again edits that comment instead of adding another)';
  if (pos.length < 1) throw new CliError(usage);
  let text;
  if (flags.file) {
    if (pos.length !== 1) throw new CliError(usage);
    try { text = fs.readFileSync(flags.file, 'utf8'); } catch (e) { throw new CliError(`cannot read ${flags.file}: ${e.message}`); }
  } else if (pos.length === 2 && pos[1] === '-') text = fs.readFileSync(0, 'utf8');
  else if (pos.length >= 2) text = pos.slice(1).join(' ');
  else throw new CliError(usage);
  if (!text.trim()) throw new CliError('the comment is empty');
  const who = personIdentity(flags);
  // one clientId per command (or the caller's own): api()'s retries and a repeated command are one comment
  const clientId = typeof flags['client-id'] === 'string' && flags['client-id'] ? flags['client-id'] : randomUUID();
  const r = await api('POST', `/tasks/${taskPath(pos[0])}/comment`, { body: text, clientId }, who.token);
  flags.json ? printJson(r) : out(`comment queued on ${pos[0]}`);
});

// ---------- settings ----------

const changesText = (n) => (n ? ` · ${n} past change${n === 1 ? '' : 's'}` : '');
const settingStatus = (e) => (e.isDefault ? 'default' : `changed by ${e.updatedBy ?? '?'}, ${String(e.updatedAt ?? '').slice(0, 10)}`) + changesText(e.changes);

cmd('config', async ({ pos, flags }) => {
  const usage = 'usage: intercom config [get [key]] [--json] | intercom config set <key> <value> | intercom config set <key> - (reads stdin)'
    + ' | intercom config set <key> --file <path> | intercom config reset <key> | intercom config history <key> [--json]'
    + '\n(a value that starts with -- or needs its spacing kept: use - or --file, or put -- before the key: intercom config set -- <key> <value>)';
  const sub = pos[0] ?? 'get';
  const who = personIdentity(flags);
  const settingPath = (key) => `/settings/${encodeURIComponent(key)}`;
  const done = (key, e) => (flags.json ? printJson(e) : out(`${key}: ${settingStatus(e)}`));
  if (sub === 'get') {
    if (pos.length > 2) throw new CliError(usage);
    const all = await api('GET', '/settings', undefined, who.token);
    if (pos[1]) {
      const e = all[pos[1]];
      if (!e) throw new CliError(`unknown setting "${pos[1]}"; known: ${Object.keys(all).join(', ')}`);
      if (flags.json) return printJson(e);
      return process.stdout.write(e.value.endsWith('\n') ? e.value : e.value + '\n');
    }
    if (flags.json) return printJson(all);
    for (const [k, e] of Object.entries(all)) {
      out(`${k} (${settingStatus(e)}):`);
      for (const l of e.value.replace(/\n+$/, '').split('\n')) out(`  ${l}`);
    }
    return;
  }
  if (sub === 'set') {
    let value;
    if (flags.file) {
      if (pos.length !== 2) throw new CliError(usage);
      try { value = fs.readFileSync(flags.file, 'utf8'); } catch (e) { throw new CliError(`cannot read ${flags.file}: ${e.message}`); }
    } else if (pos.length === 3 && pos[2] === '-') value = fs.readFileSync(0, 'utf8');
    else if (pos.length >= 3) value = pos.slice(2).join(' ');
    else throw new CliError(usage);
    if (!value.trim()) throw new CliError(`the value is empty (to go back to the default: intercom config reset ${pos[1]})`);
    return done(pos[1], await api('PUT', settingPath(pos[1]), { value }, who.token));
  }
  if (sub === 'reset') {
    if (pos.length !== 2) throw new CliError(usage);
    return done(pos[1], await api('PUT', settingPath(pos[1]), { value: null }, who.token));
  }
  if (sub === 'history') {
    if (pos.length !== 2) throw new CliError(usage);
    const r = await api('GET', `${settingPath(pos[1])}/history`, undefined, who.token);
    if (flags.json) return printJson(r);
    if (r.history.length === 0) return out(`${pos[1]}: never changed (default)`);
    for (const h of r.history) {
      out(`${h.at}  ${h.by}  ${h.action}${h.action === 'set' ? ` (${h.value.length} chars): ${firstLine(h.value, 60)}` : ''}`);
    }
    return;
  }
  throw new CliError(usage);
});

// ---------- maestro ----------

const maestroFile = () => path.join(home(), 'maestro.md');
const maestroTasksFile = () => path.join(home(), 'maestro-tasks.json');
const MAESTRO_HARNESS = { claude: 'claude-code', 'claude-code': 'claude-code', codex: 'codex' };
// the Maestro has a fallback (its cached prompt): it does not wait out api()'s full retries
const MAESTRO_API = { timeoutMs: 5000, attempts: 2 };

/** A TOML basic string (for codex's -c key=value, whose value is parsed as TOML). */
export function tomlString(s) {
  return '"' + String(s).replace(/[\\"\u0000-\u001f\u007f]/g, (c) => {
    if (c === '\\') return '\\\\';
    if (c === '"') return '\\"';
    if (c === '\n') return '\\n';
    if (c === '\t') return '\\t';
    if (c === '\r') return '\\r';
    return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
  }) + '"';
}

/**
 * The harness command line for a Maestro session: the prompt as Claude Code's --append-system-prompt, or as
 * Codex's developer_instructions config value.
 */
export function maestroArgv(harness, base, text, extra) {
  if (harness === 'claude-code') return [...base, '--append-system-prompt', text, ...extra];
  return [...base, '-c', `developer_instructions=${tomlString(text)}`, ...extra];
}

/**
 * The person the Maestro acts for: --as, INTERCOM_USER, or the only login. Several logins and no choice: null
 * (the prompt is fetched with the machine token, and the Maestro gets no agent identity).
 */
function maestroPerson(as) {
  if (as || process.env.INTERCOM_USER) return personIdentity({ as });
  const logins = listLogins();
  return logins.length === 1 ? logins[0] : null;
}

/**
 * The Maestro prompt from the server, cached in maestro.md (mode 600). The cache is used when the server cannot be
 * reached or answers 5xx (a proxy's 502/503). Any other refusal, such as a 404 from a server older than the
 * settings, is an error.
 */
async function maestroPrompt(person) {
  const token = person?.token ?? readJson(machineFile())?.token;
  if (!token) throw new CliError('not logged in: run `intercom login`');
  try {
    let s;
    try { s = await api('GET', '/settings', undefined, token, MAESTRO_API); } catch (e) {
      if (e.status === 404) throw new CliError('this server has no settings (it is older than intercom maestro): update the server', 1, 404);
      throw e;
    }
    const text = s?.maestro_prompt?.value;
    if (typeof text !== 'string') throw new CliError('the server has no maestro_prompt setting (update the server)');
    fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(maestroFile(), text, { mode: 0o600 });
    fs.chmodSync(maestroFile(), 0o600);
    return { text, cached: false };
  } catch (e) {
    if (!(e.exitCode === 2 || e.status >= 500)) throw e;
    let text;
    try { text = fs.readFileSync(maestroFile(), 'utf8'); } catch { throw new CliError(`${e.message}, and there is no cached Maestro prompt (${maestroFile()})`, 2); }
    log(`intercom: ${e.message}; using the cached Maestro prompt`);
    return { text, cached: true };
  }
}

/**
 * The Herdr Space of this terminal, from `hc get`'s labels: its stable id (`herdr.space`, kept across renames), else
 * the Space name, the part of `where` ("<Space> / <tab>") before the slash; null if unknown.
 */
function hcSpace(terminal) {
  const labels = hc(['get', terminal, '--json']).json?.labels ?? {};
  const id = labels['herdr.space'];
  if (typeof id === 'string' && id.trim()) return id.trim();
  const where = labels.where;
  if (typeof where !== 'string' || !where.trim()) return null;
  return where.split(' / ')[0].trim() || null;
}

/**
 * The Maestro's identity: an agent registered on an ad-hoc task by the harness's SessionStart hook (the same path as
 * card agents), through INTERCOM_TASK and INTERCOM_USER. One ad-hoc task per person and Space, made once and kept in
 * maestro-tasks.json, so a restarted Maestro has the same task and thread. Returns the env to add, or null (with a
 * warning) when it cannot have one.
 */
async function maestroIdentity(person) {
  const terminal = process.env.HC_TERMINAL_ID;
  if (!person) { log('intercom: several people are logged in here: the Maestro runs without an agent identity (use intercom maestro --as <login> ...)'); return null; }
  if (!terminal) { log('intercom: not inside an hc terminal: the Maestro runs without an agent identity'); return null; }
  // the SessionStart hook registers the agent with this machine's token, and hides a failure: say it here
  if (!readJson(machineFile())) { log('intercom: this computer is not registered as a machine (intercom machine add <name>): the Maestro runs without an agent identity'); return null; }
  const space = hcSpace(terminal) ?? '(no space)';
  const key = `${person.login}\n${space}`;
  const known = readJson(maestroTasksFile()) ?? {};
  let task = known[key];
  if (!task) {
    try { task = (await api('POST', '/tasks', {}, person.token, MAESTRO_API)).id; } catch (e) {
      log(`intercom: ${e.message}: the Maestro runs without an agent identity`);
      return null;
    }
    writeJson(maestroTasksFile(), { ...known, [key]: task });
  }
  return { INTERCOM_TASK: task, INTERCOM_USER: person.login };
}

/** Replaces this process with argv (execve) when Node can; otherwise runs it with this terminal and exits with its code. */
function execHarness(argv, extraEnv) {
  const env = { ...process.env, ...extraEnv };
  if (process.env.INTERCOM_MAESTRO_DRY_RUN) { printJson({ argv, env: extraEnv }); return; }
  let file = argv[0];
  if (!file.includes('/')) {
    file = whichIn(file, process.env.PATH || '');
    if (!file) throw new CliError(`${argv[0]} not found on PATH`);
  }
  if (typeof process.execve === 'function') process.execve(file, argv, env); // does not return
  const child = spawn(file, argv.slice(1), { stdio: 'inherit', env });
  // Ctrl+C reaches the harness from the terminal itself; this process only waits for it
  process.on('SIGINT', () => {});
  for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  child.on('error', (e) => { log(`intercom: cannot start ${argv[0]}: ${e.message}`); process.exit(1); });
  child.on('exit', (code, signal) => process.exit(code ?? 128 + (os.constants.signals[signal] ?? 0)));
}

/** `intercom maestro [--as login] claude|codex [harness args...]`: the arguments after the harness go to it untouched. */
async function maestro(argv) {
  const usage = 'usage: intercom maestro [--as login] claude|codex [harness args...]';
  let as = null;
  let i = 0;
  if (argv[0] === '--as') { as = argv[1]; i = 2; if (!as) throw new CliError(usage); }
  else if (argv[0]?.startsWith('--as=')) { as = argv[0].slice(5); i = 1; }
  const harness = MAESTRO_HARNESS[argv[i]];
  if (!harness) throw new CliError(usage);
  const bin = HARNESS_BIN[harness];
  const base = (process.env[bin[1]] || bin[0]).split(/\s+/).filter(Boolean);
  const person = maestroPerson(as);
  const p = await maestroPrompt(person);
  const identity = await maestroIdentity(person);
  execHarness(maestroArgv(harness, base, p.text, argv.slice(i + 1)), identity ?? {});
}

// ---------- waker ----------

const log = (s) => process.stderr.write(s + '\n');
const KIND_TITLE = { question: 'Question', request: 'Request', status: 'Status', reply: 'Reply' };

const firstLine = (text, max = 80) => {
  const l = String(text).split('\n')[0];
  return l.length > max ? l.slice(0, max - 1) + '…' : l;
};

/** The text typed into an agent's terminal: one block per item (oldest first), then one footer. */
export function formatDelivery(items) {
  const blocks = items.map(({ msg, inReplyTo }) => {
    const where = msg.task || (msg.to === 'all' ? 'all' : msg.to);
    const about = msg.kind === 'reply' && inReplyTo ? ` (to your ${inReplyTo.kind} "${firstLine(inReplyTo.body)}")` : '';
    const title = (KIND_TITLE[msg.kind] ?? msg.kind) + (msg.kind === 'request' && msg.subkind ? ` (${msg.subkind})` : '');
    return `[intercom] ${title} from ${msg.from.label} on ${where}${about} [msg ${msg.short}]:\n${msg.body}`;
  });
  const lastMsg = items[items.length - 1].msg;
  const last = lastMsg.short;
  // from another agent: say how to write to it as well (a person's message keeps the plain footer)
  const sender = lastMsg.from?.kind === 'agent' && lastMsg.from.address ? `; to write to the sender: intercom send ${lastMsg.from.address} "…"` : '';
  return `${blocks.join('\n\n')}\n(answer with: intercom reply ${last} "…"${sender}; more: intercom inbox)`;
}

// Deliveries typed whose ack did not reach the server: acked before anything else on the next pass, so the
// report (which hands them out again once the claim lease runs out) cannot get them typed a second time.
const unackedFile = () => path.join(home(), 'unacked.json');

async function flushUnacked(token) {
  const pending = readJson(unackedFile());
  if (!pending?.ids?.length) return;
  try {
    await api('POST', '/deliveries/ack', { ids: pending.ids }, token);
  } catch (e) {
    // Only a 4xx is a real refusal. Network failure or 5xx: keep the file and stop this pass, since the
    // report could hand these deliveries out again and they would be typed twice.
    if (!(e.status >= 400 && e.status < 500)) throw e;
    log(`wake: dropping unacked ids the server refused: ${e.message}`);
  }
  fs.rmSync(unackedFile(), { force: true });
}

function rememberUnacked(ids) {
  const prev = readJson(unackedFile())?.ids ?? [];
  writeJson(unackedFile(), { ids: [...new Set([...prev, ...ids])] });
}

// hc statuses: idle (started, no turn yet), working, done (its last turn ended; waiting for input), blocked, error.
// idle and done both mean the agent waits for input. `hc ls` gives the state as a string, `hc get` as { state }.
const READY = new Set(['idle', 'done']);
const stateOf = (status) => (typeof status === 'string' ? status : status?.state) || 'unknown';

/** Fresh look at one terminal: { ok, agent (its intercom.agent label), state } or { ok: false, detail }. */
const look = (terminal) => {
  const g = hc(['get', terminal, '--json']);
  return g.code === 0 && g.json
    ? { ok: true, agent: g.json.labels?.['intercom.agent'], state: stateOf(g.json.status) }
    : { ok: false, detail: g.detail };
};

/** Claim → type → ack (or release) one agent's group. Returns a log phrase. Only claimed items are typed. */
async function deliver(machine, group, terminal) {
  const tok = machine.token;
  const { claimed } = await api('POST', '/deliveries/claim', { ids: group.items.map((i) => i.deliveryId) }, tok);
  const mine = new Set(claimed);
  const items = group.items.filter((i) => mine.has(i.deliveryId));
  if (items.length === 0) return 'nothing claimed (another wake has it)';
  const ids = items.map((i) => i.deliveryId);
  // Look once more right before typing: the terminal must still belong to this agent and wait for input.
  const now = look(terminal);
  if (!now.ok || now.agent !== group.agentId || !READY.has(now.state)) {
    await api('POST', '/deliveries/release', { ids }, tok);
    const why = !now.ok ? `hc get: ${now.detail}` : now.agent !== group.agentId ? 'terminal label changed' : `now ${now.state}`;
    return `not typed (${why}), released ${ids.length}`;
  }
  // `--if idle` makes hc itself refuse if the agent got busy meanwhile. hc has no `--if done`, so for a done
  // agent the look just above is the check; plain `hc send` still refuses a blocked program, and both forms wait
  // for a person's unfinished draft. Timeout well under the 2-minute claim lease.
  const guard = now.state === 'idle' ? ['--if', 'idle'] : [];
  const s = hc(['send', ...guard, '--json', terminal, formatDelivery(items)], 90000);
  if (s.code !== 0 || s.json?.error) {
    await api('POST', '/deliveries/release', { ids }, tok);
    return `not typed (${s.detail}), released ${ids.length}`;
  }
  try {
    await api('POST', '/deliveries/ack', { ids }, tok);
  } catch (e) {
    rememberUnacked(ids);
    throw new CliError(`typed ${ids.length} but ack failed, will ack next pass: ${e.message}`, e.exitCode);
  }
  return `typed ${ids.length} message${ids.length === 1 ? '' : 's'}`;
}

/** This machine's agent files: [{ terminal, reg }]. */
function localAgents() {
  const dir = path.join(home(), 'agents');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* none */ }
  return files.map((f) => ({ terminal: f.slice(0, -5), reg: readJson(path.join(dir, f)) })).filter((x) => x.reg?.agentId);
}

/**
 * An agent file whose agent the server no longer lists as active (the machine slept past the gone threshold):
 * if the terminal still carries the agent's label and still runs its harness, register it again with the owner's
 * credentials and relabel; otherwise the file is stale and removed. Returns true when it re-registered.
 */
async function revive(machine, { terminal, reg }, live) {
  const tag = `wake: ${terminal} ${reg.agentId.slice(0, 8)}`;
  const t = live.get(terminal);
  const harness = reg.harness ?? t?.agent; // files from before the harness was recorded
  let why = null;
  if (!t) why = 'terminal missing';
  else {
    const lab = look(terminal);
    if (!lab.ok) { log(`${tag}: skipped (hc get: ${lab.detail})`); return false; }
    if (lab.agent !== reg.agentId) why = 'terminal no longer labelled for this agent';
    else if (HARNESSES.includes(harness) && t.agent === harness) { /* still running: revive below */ }
    else if (isShell(t.agent) || (reg.harness && !HARNESSES.includes(reg.harness))) why = `terminal runs ${t.agent ?? 'nothing'}`;
    else { log(`${tag}: skipped (terminal runs ${t.agent})`); return false; } // unknown program: try again next pass
  }
  const cred = !why && reg.owner ? listLogins().find((l) => l.login === reg.owner) : null;
  if (!why && !cred) why = `${reg.owner ?? 'its owner'} is not logged in here`;
  if (why) {
    fs.rmSync(agentFile(terminal), { force: true });
    log(`wake: ${terminal}: dropped stale agent file (${why})`);
    return false;
  }
  const r = await api('POST', '/agents', { task: reg.task, machineId: machine.id, terminal, harness }, cred.token);
  writeJson(agentFile(terminal), { agentId: r.id, token: r.token, task: r.task, owner: reg.owner, harness });
  const l = hc(['label', terminal, `intercom.agent=${r.id}`]);
  if (l.code !== 0) {
    await api('DELETE', `/agents/${r.id}`, undefined, r.token).catch(() => {});
    fs.rmSync(agentFile(terminal), { force: true });
    log(`${tag}: could not relabel (${l.detail}); dropped`);
    return false;
  }
  log(`${tag}: revived as ${r.id.slice(0, 8)} on ${r.task}`);
  return true;
}


// ---------- start jobs ----------

const HARNESS_BIN = { 'claude-code': ['claude', 'INTERCOM_HARNESS_CMD_CLAUDE_CODE'], codex: ['codex', 'INTERCOM_HARNESS_CMD_CODEX'] };

/** PATH for agents started from cards: the installer's recorded PATH (hc run gives the harness the Herdr app's own, poorer PATH). */
function agentPath() {
  const dirs = (process.env.INTERCOM_AGENT_PATH || process.env.PATH || '').split(':').filter(Boolean);
  const local = path.join(process.env.HOME || os.homedir(), '.local', 'bin');
  return (dirs.includes(local) ? dirs : [local, ...dirs]).join(':'); // prepended, as the installer does
}

/** Absolute path of an executable program on a PATH string; null when absent. */
function whichIn(program, searchPath) {
  for (const d of searchPath.split(':').filter(Boolean)) {
    const f = path.join(d, program);
    try { if (fs.statSync(f).isFile()) { fs.accessSync(f, fs.constants.X_OK); return f; } } catch { /* next */ }
  }
  return null;
}

const git = (dir, args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** The worktree for issue-<N>: reused when present, else created (reusing the branch when it exists). */
const worktreePath = (repoDir, number) => path.join(path.dirname(repoDir), `${path.basename(repoDir)}-worktrees`, `issue-${number}`);

function ensureWorktree(repoDir, number) {
  const branch = `issue-${number}`;
  const wt = worktreePath(repoDir, number);
  if (fs.existsSync(wt)) return wt;
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  const exists = git(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
  const r = git(repoDir, exists ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '-B', branch, wt]);
  if (r.status !== 0) throw new CliError(`git worktree add failed: ${(r.stderr || r.stdout).trim()}`);
  return wt;
}

const firstPrompt = (job) => `Work on GitHub issue ${job.task}: ${job.title}.\n\n${job.body ?? ''}\n\nDone target: ${job.doneTarget}. `
  + `You are registered with intercom on ${job.task}; use intercom status for progress, intercom ask when you need a person, `
  + 'intercom done when the target is reached. '
  + 'Write intercom status as three short lines: "◎ <goal>", "✓ <what is done>", "→ <next step>".';

/** The first prompt: the one the server rendered from its start prompt setting, or the built-in one (an older server). */
export const startPrompt = (job) => (typeof job.prompt === 'string' && job.prompt ? job.prompt : firstPrompt(job));

/** Undoes a started job: its agent record, agent file and terminal. */
async function abortStarted(terminal, agentId, token) {
  // the start already failed: cleaning up must not hide that error, but a leftover is worth a log line
  if (agentId) await api('DELETE', `/agents/${agentId}`, undefined, token).catch((x) => log(`wake: could not deregister agent ${agentId}: ${x.message}`));
  fs.rmSync(agentFile(terminal), { force: true });
  const k = hc(['kill', terminal]);
  const rm = hc(['rm', terminal]);
  if (rm.code !== 0) log(`wake: could not remove terminal ${terminal} after the failed start (kill ${k.code}): ${rm.detail}`);
}

/** The program a harness command runs: `env FOO=1 claude` is claude, not env. */
export function programName(base) {
  if (base[0].split('/').pop() !== 'env') return base[0].split('/').pop();
  // skip env's own options (-u/-C/-S/--unset/--chdir/--split-string take a value) and VAR=val words
  const withValue = new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string']);
  for (let i = 1; i < base.length; i++) {
    const w = base[i];
    if (withValue.has(w)) { i++; continue; }
    if (w.startsWith('-') || w.includes('=')) continue;
    return w.split('/').pop();
  }
  return base[0].split('/').pop();
}

/** Throws (after cleaning up) when the started harness has already exited. */
async function checkStillRunning(s) {
  const g = hc(['get', s.terminal, '--json']);
  if (g.json?.state !== 'finished') return;
  const out = hc(['read', s.terminal, '--json']).json?.text ?? '';
  const last = out.split('\n').map((x) => x.trim()).filter(Boolean).pop() ?? '';
  await abortStarted(s.terminal, s.agentId, s.token);
  throw new CliError(`${s.program} exited at once (exit ${g.json.exit_code ?? '?'}): ${last.slice(0, 200)}`);
}

/** The harness's own flag for the card's effort (empty = the harness default). */
const effortArgs = (job) => !job.effort ? []
  : job.harness === 'codex' ? ['-c', `model_reasoning_effort="${job.effort}"`] : ['--effort', job.effort];

/** Runs one start job: worktree, `hc run`, register, label. Throws on failure after cleaning up its terminal. The caller checks the harness survived (checkStillRunning). */
async function runJob(machine, job) {
  const repoDir = readRepos()[job.repo];
  if (!repoDir) throw new CliError(`no checkout of ${job.repo} on this machine (intercom repo add)`);
  if (!isGitWorkTree(repoDir)) throw new CliError(`${repoDir} is not a git work tree`);
  const bin = HARNESS_BIN[job.harness];
  if (!bin) throw new CliError(`unknown harness ${job.harness}`);
  // the owner's login is checked before a worktree or terminal exists: a missing login must cost neither
  const cred = listLogins().find((l) => l.login === job.owner);
  if (!cred) throw new CliError(`${job.owner} is not logged in here`);
  const wt = ensureWorktree(repoDir, job.number);
  const base = (process.env[bin[1]] || bin[0]).split(/\s+/).filter(Boolean);
  const aPath = agentPath();
  if (!base[0].includes('/')) {
    const abs = whichIn(base[0], aPath);
    if (!abs) throw new CliError(`${base[0]} not found on PATH (re-run integrations/install.sh, or set ${bin[1]})`);
    base[0] = abs;
  }
  const name = `issue-${job.number}`.slice(0, 32); // hc run --name: 1-32 chars of [a-z0-9-_]
  // hc run takes no environment; the harness hooks (SessionStart after /clear) re-register from these
  const env = ['env', `PATH=${aPath}`, `INTERCOM_TASK=${job.task}`, `INTERCOM_USER=${job.owner}`];
  const lsBefore = hc(['ls', '--json']);
  // without a trustworthy first list every terminal would look new: then a failed run is not cleaned up
  const before = lsBefore.code === 0 && Array.isArray(lsBefore.json?.terminals) ? new Set(lsBefore.json.terminals.map((t) => t.address)) : null;
  const run = hc(['run', '--bg', '--json', '--no-parent', '--no-notify', '--name', name, '--cwd', wt,
    ...env, ...base, ...(job.model ? ['--model', job.model] : []), ...effortArgs(job), startPrompt(job)], 60000);
  const terminal = run.json?.address;
  if (run.code !== 0 || !terminal) {
    // hc may have created the terminal and then failed, or printed something unparsable. Remove only a terminal that
    // is new since before the run, has this card's name and place, and carries no agent label: an older terminal of
    // the same card (a restart) has the same name and place and must survive.
    const made = !before ? [] : (hc(['ls', '--json']).json?.terminals ?? []).filter((t) => !before.has(t.address) && t.name === name && t.cwd === wt);
    for (const m of made) {
      if (hc(['get', m.address, '--json']).json?.labels?.['intercom.agent']) continue;
      hc(['kill', m.address]); hc(['rm', m.address]);
    }
    throw new CliError(`hc run failed: ${run.detail}`);
  }
  let agentId = null, token = null;
  try {
    const r = await api('POST', '/agents', { task: job.task, machineId: machine.id, terminal, harness: job.harness }, cred.token);
    agentId = r.id; token = r.token;
    writeJson(agentFile(terminal), { agentId, token, task: r.task, owner: job.owner, harness: job.harness });
    const l = hc(['label', terminal, `intercom.agent=${agentId}`]);
    if (l.code !== 0) throw new CliError(`could not label terminal ${terminal}: ${l.detail}`);
    return { terminal, agentId, token, program: programName(base) };
  } catch (e) {
    await abortStarted(terminal, agentId, token);
    throw e;
  }
}

const unackedJobsFile = () => path.join(home(), 'unacked-jobs.json');

/** Sends job acks that earlier passes could not deliver; the file keeps the ones still failing. */
async function flushJobAcks(tok) {
  const pending = readJson(unackedJobsFile())?.acks ?? [];
  if (pending.length === 0) return;
  const keep = [];
  for (const a of pending) {
    try { await api('POST', `/jobs/${a.id}/ack`, a.result, tok); } catch (e) {
      if (e.exitCode === 2) { keep.push(a); continue; }
      if (e.status >= 400 && e.status < 500) log(`wake: dropping job ack the server refused: ${e.message}`);
      else keep.push(a);
    }
  }
  if (keep.length) writeJson(unackedJobsFile(), { acks: keep });
  else fs.rmSync(unackedJobsFile(), { force: true });
}

async function startJobs(machine) {
  const tok = machine.token;
  await flushJobAcks(tok);
  let jobs;
  try { jobs = (await api('GET', `/machines/${machine.id}/jobs`, undefined, tok)).jobs ?? []; } catch (e) {
    if (e.exitCode === 2) throw e;
    if (e.status !== 409) log(`wake: could not fetch start jobs: ${e.message}`); // 409: sync is off on this server
    return;
  }
  // The server marked every fetched job taken and fails it after 10 minutes unless acked: finish them all even when
  // the lock is lost (another wake took over), then tell wakePass to stop.
  let lockLost = false;
  const keepLock = () => { if (!refreshLock() && !lockLost) { lockLost = true; log('wake: lost wake.lock to another wake; finishing the fetched start jobs, then stopping'); } };
  // start every job first, then give the harnesses one shared moment to die before checking them
  const started = [];
  const acks = { unreachable: null }; // set when the server cannot be reached: later acks are only saved
  for (const job of jobs) {
    keepLock();
    try { started.push({ job, s: await runJob(machine, job) }); } catch (e) {
      log(`wake: start ${job.task} failed: ${e.message}`);
      await ackJob(job, { ok: false, error: e.message }, tok, acks);
    }
  }
  if (started.length) await sleep(Number(process.env.INTERCOM_START_CHECK_MS ?? 2000));
  for (const { job, s } of started) {
    keepLock();
    let result;
    try {
      await checkStillRunning(s); // a harness that dies at once must not leave a "running" card behind
      log(`wake: started ${job.task} in ${s.terminal}`);
      result = { ok: true, terminal: s.terminal, agentId: s.agentId };
    } catch (e) {
      log(`wake: start ${job.task} failed: ${e.message}`);
      result = { ok: false, error: e.message };
    }
    await ackJob(job, result, tok, acks);
  }
  if (acks.unreachable) throw acks.unreachable; // every result is saved in unacked-jobs.json for the next pass
  return !lockLost;
}

async function ackJob(job, result, tok, st) {
  if (!st.unreachable) {
    try { await api('POST', `/jobs/${job.id}/ack`, result, tok); return; } catch (e) {
      // the agent is running: remember the ack and resend next pass, or the server fails the job after 10 minutes
      log(`wake: ack for ${job.task} failed (${e.message}); will resend`);
      if (e.exitCode === 2) st.unreachable = e; // keep going: finish and save every other job, then fail the pass
    }
  }
  const prev = readJson(unackedJobsFile())?.acks ?? [];
  writeJson(unackedJobsFile(), { acks: [...prev, { id: job.id, result }] });
}

// ---------- cleanup jobs ----------

const tilde = (text) => text.replace(new RegExp(`${os.homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$)`, 'g'), '~');
const IGNORED_OK = new Set(['node_modules', 'dist', 'build', '.next', 'target', '__pycache__', '.venv', 'coverage']);

/**
 * Removes an archived card's terminal when it is the card's and no longer runs a harness. Never forces.
 * The card's: labelled with the job's agent, or unlabelled (a SessionEnd hook clears the label) and named and
 * placed as runJob made it.
 */
function cleanTerminal(job, repoDir) {
  if (!job.terminal) return 'gone';
  const g = hc(['get', job.terminal, '--json']);
  if (g.code !== 0) return 'gone';
  const label = g.json?.labels?.['intercom.agent'];
  const unlabelledOurs = !label && repoDir && g.json?.name === `issue-${job.number}`.slice(0, 32) && g.json?.cwd === worktreePath(repoDir, job.number);
  if (label !== job.agentId && !unlabelledOurs) return `left: ${job.terminal} is not this card's terminal`;
  let program = g.json?.status?.app;
  if (g.json?.state !== 'finished') {
    program ??= hc(['ls', '--json']).json?.terminals?.find((t) => t.address === job.terminal)?.agent;
    if (!isShell(program)) return `left: ${job.terminal} still runs ${program ?? 'a program'}`;
  }
  hc(['kill', job.terminal]);
  const rm = hc(['rm', job.terminal]);
  if (rm.code !== 0) return `left: hc rm failed: ${rm.detail}`;
  if (readJson(agentFile(job.terminal))?.agentId === job.agentId) fs.rmSync(agentFile(job.terminal), { force: true });
  return 'removed';
}

/** Removes the card's worktree with a plain `git worktree remove` (it refuses a dirty one); the branch stays. */
function cleanWorktree(job, repoDir) {
  if (!repoDir) return 'gone';
  const wt = worktreePath(repoDir, job.number);
  if (!fs.existsSync(wt)) return 'gone';
  // git removes ignored files without asking; keep the worktree when they may be someone's (.env.local, ...)
  const ign = git(wt, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory']);
  if (ign.status !== 0) return 'left: cannot list ignored files';
  // rebuildable folders count at any depth (monorepos: pkg/web/node_modules/)
  // --directory also lists the parents of ignored folders (pkg/, pkg/web/ for pkg/web/node_modules/): skip those
  const listed = ign.stdout.split('\n').filter(Boolean);
  const precious = listed.find((f) => !listed.some((o) => o !== f && f.endsWith('/') && o.startsWith(f))
    && !f.split('/').some((seg) => IGNORED_OK.has(seg)));
  if (precious) return `left: ignored files present (${precious})`;
  const r = git(repoDir, ['worktree', 'remove', wt]);
  git(repoDir, ['worktree', 'prune']);
  return r.status === 0 ? 'removed' : `left: ${(r.stderr || r.stdout || 'git worktree remove failed').trim().split('\n')[0]}`;
}

async function runCleanup(machine, job) {
  const repoDir = readRepos()[job.repo];
  const terminal = cleanTerminal(job, repoDir);
  // belt and braces: any terminal other than the job's own (cleanTerminal judged that one) whose cwd is the worktree keeps it
  const wtDir = repoDir ? worktreePath(repoDir, job.number) : null;
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const ls = wtDir ? hc(['ls', '--json']) : null;
  const listed = ls && ls.code === 0 && Array.isArray(ls.json?.terminals);
  const wtReal = wtDir ? real(wtDir) : null;
  const inside = (cwd) => { const c = real(cwd); return c === wtReal || c.startsWith(wtReal + path.sep); };
  const user = listed ? ls.json.terminals.find((t) => t.cwd && t.address !== job.terminal && inside(t.cwd))?.address : null;
  const worktree = / still runs /.test(terminal) ? `left: in use by ${job.terminal}`
    : wtDir && !listed ? 'left: cannot list terminals'
    : user ? `left: in use by ${user}`
    : cleanWorktree(job, repoDir);
  const t = (v) => (v.startsWith('left: ') ? tilde(v) : v);
  return { terminal: t(terminal), worktree: t(worktree) };
}

const unackedCleanupsFile = () => path.join(home(), 'unacked-cleanups.json');

async function flushCleanupAcks(tok) {
  const pending = readJson(unackedCleanupsFile())?.acks ?? [];
  if (pending.length === 0) return;
  const keep = [];
  for (const a of pending) {
    try { await api('POST', `/cleanups/${a.id}/ack`, a.result, tok); } catch (e) {
      if (e.exitCode === 2) { keep.push(a); continue; }
      if (e.status >= 400 && e.status < 500) log(`wake: dropping cleanup ack the server refused: ${e.message}`);
      else keep.push(a);
    }
  }
  if (keep.length) writeJson(unackedCleanupsFile(), { acks: keep });
  else fs.rmSync(unackedCleanupsFile(), { force: true });
}

async function cleanupJobs(machine) {
  const tok = machine.token;
  await flushCleanupAcks(tok);
  let jobs;
  try { jobs = (await api('GET', `/machines/${machine.id}/cleanups`, undefined, tok)).cleanups ?? []; } catch (e) {
    if (e.exitCode === 2) throw e;
    if (e.status !== 404 && e.status !== 409) log(`wake: could not fetch cleanup jobs: ${e.message}`); // 409: sync is off on this server
    return;
  }
  for (const job of jobs) {
    if (!refreshLock()) { log('wake: lost wake.lock to another wake; stopping'); return false; }
    let result;
    try {
      const r = await runCleanup(machine, job);
      log(`wake: cleaned ${job.task}: terminal ${r.terminal}, worktree ${r.worktree}`);
      result = { ok: true, ...r };
    } catch (e) {
      log(`wake: cleanup ${job.task} failed: ${e.message}`);
      result = { ok: false, error: e.message };
    }
    try { await api('POST', `/cleanups/${job.id}/ack`, result, tok); } catch (e) {
      log(`wake: cleanup ack for ${job.task} failed (${e.message}); will resend`);
      const prev = readJson(unackedCleanupsFile())?.acks ?? [];
      writeJson(unackedCleanupsFile(), { acks: [...prev, { id: job.id, result }] });
      if (e.exitCode === 2) throw e;
    }
  }
}

async function wakePass(machine) {
  const tok = machine.token;
  await flushUnacked(tok);
  // cleanup before start jobs: a restarted card must not meet its old worktree being removed; false: lock lost
  if ((await cleanupJobs(machine)) === false) return;
  if ((await startJobs(machine)) === false) return;
  const listAgents = async () => (await api('GET', `/machines/${machine.id}/agents`, undefined, tok)).agents;
  let agents = await listAgents();
  const active = new Set(agents.map((a) => a.id));
  const stale = localAgents().filter((x) => !active.has(x.reg.agentId));
  if (agents.length === 0 && stale.length === 0) {
    // still report: the server derives "online" and the repo list from reports
    await api('POST', `/machines/${machine.id}/report`, { seen: [], gone: [], repos: Object.keys(readRepos()) }, tok);
    return;
  }
  const ls = hc(['ls', '--json']);
  if (ls.code !== 0 || !Array.isArray(ls.json?.terminals)) throw new CliError(`hc ls failed: ${ls.detail}`);
  const live = new Map(ls.json.terminals.filter((t) => !t.state || t.state === 'live').map((t) => [t.address, t]));

  let revived = 0;
  for (const x of stale) {
    if (!refreshLock()) { log('wake: lost wake.lock to another wake; stopping'); return; }
    try { if (await revive(machine, x, live)) revived++; } catch (e) {
      log(`wake: ${x.terminal} ${x.reg.agentId.slice(0, 8)}: could not re-register: ${e.message}`);
      if (e.exitCode === 2) throw e;
    }
  }
  if (revived > 0) agents = await listAgents();

  const tag = (a) => `wake: ${a.terminal} ${a.id.slice(0, 8)}`;
  const seen = [], gone = [], idle = [], goneAgents = [];
  const markGone = (a, why) => { gone.push(a.id); goneAgents.push(a); log(`${tag(a)}: gone (${why})`); };
  for (const a of agents) {
    // nothing was reported yet, so giving up here loses nothing: the next pass redoes it
    if (!refreshLock()) { log('wake: lost wake.lock to another wake; stopping'); return; }
    const t = live.get(a.terminal);
    if (!t) { markGone(a, 'terminal missing'); continue; }
    // the agent program exited (Codex has no SessionEnd hook; crashes): hc now reports a shell, e.g. `bash`.
    // hc's `agent` can briefly be null or `node` for a live session, so anything else is not proof: skip.
    if (a.harness && t.agent !== a.harness) {
      if (isShell(t.agent)) markGone(a, `agent exited; terminal runs ${t.agent}`);
      else log(`${tag(a)}: skipped (terminal runs ${t.agent})`);
      continue;
    }
    const lab = look(a.terminal);
    if (!lab.ok) { log(`${tag(a)}: skipped (hc get: ${lab.detail})`); continue; }
    if (lab.agent !== a.id) { markGone(a, 'terminal no longer labelled for this agent'); continue; }
    const state = stateOf(t.status);
    // the server hands out deliveries only for agents reported "idle", i.e. ready for input
    seen.push({ agentId: a.id, status: READY.has(state) ? 'idle' : state });
    if (READY.has(state)) idle.push(a);
    else log(`${tag(a)}: ${state}, nothing typed`);
  }

  const report = await api('POST', `/machines/${machine.id}/report`, { seen, gone, repos: Object.keys(readRepos()) }, tok);
  // Only after the report succeeded: forget the agents so a later pass cannot revive a different session in the terminal.
  for (const a of goneAgents) {
    const file = agentFile(a.terminal);
    if (readJson(file)?.agentId === a.id) fs.rmSync(file, { force: true });
    if (live.has(a.terminal)) {
      const cur = look(a.terminal);
      if (cur.ok && cur.agent === a.id) { // never clear a label that now belongs to another agent
        const l = hc(['label', a.terminal, 'intercom.agent=']);
        if (l.code !== 0) log(`${tag(a)}: could not clear label (${l.detail})`);
      }
    }
  }
  const groups = new Map(report.deliveries.map((g) => [g.agentId, g]));
  let unreachable = null;
  for (const a of idle) {
    if (!refreshLock()) { log('wake: lost wake.lock to another wake; stopping'); break; }
    const g = groups.get(a.id);
    if (!g || g.items.length === 0) { log(`${tag(a)}: idle, nothing to deliver`); continue; }
    if (g.terminal !== a.terminal) { log(`${tag(a)}: skipped (server says terminal ${g.terminal})`); continue; }
    try {
      log(`${tag(a)}: ${await deliver(machine, g, a.terminal)}`);
    } catch (e) {
      log(`${tag(a)}: error: ${e.message}`);
      if (e.exitCode === 2) unreachable = e;
    }
  }
  if (unreachable) throw unreachable;
}

cmd('wake', async () => {
  const machine = readJson(machineFile());
  if (!machine) throw new CliError('this computer is not registered as a machine: run `intercom machine add <name>`');
  const ran = await withLock(0, () => wakePass(machine));
  if (!ran) log('wake: another wake is running; skipping');
});

// ---------- main ----------

export async function main(argv) {
  const usage = `usage: intercom <${[...commands.keys(), 'maestro'].join('|')}> [--json]\n(text that starts with -- needs a \`--\` before it: intercom ask -- "--force is not working")`;
  if (argv.length > 0 && ['--help', '-h', 'help'].includes(argv[0])) {
    process.stdout.write(usage + '\n');
    return;
  }
  if (argv.length === 0) throw new CliError(usage); // bare `intercom` is a usage error, like an unknown command
  // the Maestro passes everything after the harness to it untouched, flags included
  if (argv[0] === 'maestro') return maestro(argv.slice(1));
  const { pos, flags } = parseArgs(argv);
  const name = pos.shift();
  const fn = commands.get(name);
  if (!fn) throw new CliError(usage);
  await fn({ pos, flags });
}

if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('intercom.mjs')) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`intercom: ${e.message}\n`);
    process.exit(e instanceof CliError ? e.exitCode : 1);
  });
}
