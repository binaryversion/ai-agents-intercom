// How these tests start the server: they import `startTestApp` from
// ../../server/test/helpers.ts (Node type stripping), which boots the real app
// on a random port against the test Postgres (container `intercom-testdb`,
// port 55432; `docker start intercom-testdb`) with a fake GitHub. Run with
// `node --test --test-concurrency=1 cli/test/` since all files share that DB.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
export { startTestApp, resetDb } from '../../server/test/helpers.ts';

export const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'intercom.mjs');

export function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-cli-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Run the CLI; resolves { code, stdout, stderr, json() }. */
export function run(args, { home, env = {} } = {}) {
  return new Promise((resolve) => {
    // env values of null remove the variable (e.g. HC_TERMINAL_ID inherited from an hc terminal)
    const merged = { ...process.env, INTERCOM_HOME: home, INTERCOM_RETRY_BASE_MS: '10', INTERCOM_TIMEOUT_MS: '3000', ...env };
    for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
    const p = spawn(process.execPath, [CLI, ...args], { env: merged });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr, json: () => JSON.parse(stdout) }));
  });
}

/**
 * Fake hc (fake-hc.mjs) behind an `hc` shim in `<dir>/bin`. Returns { env, state(), update(fn) };
 * pass `env` to run() so the CLI finds the shim first on PATH.
 */
export function fakeHc(dir, terminals = []) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const stateFile = path.join(dir, 'fake-hc.json');
  fs.writeFileSync(stateFile, JSON.stringify({ terminals, sends: [] }));
  const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-hc.mjs');
  fs.writeFileSync(path.join(bin, 'hc'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  return {
    bin,
    env: { PATH: `${bin}:${process.env.PATH}`, FAKE_HC_STATE: stateFile },
    state,
    update(fn) { const s = state(); fn(s); fs.writeFileSync(stateFile, JSON.stringify(s)); },
    terminal: (address) => state().terminals.find((t) => t.address === address),
  };
}

/** Proxy to `target` that destroys the socket of the first response after upstream replied to a POST /messages. */
export async function startDroppingProxy(target) {
  const t = new URL(target);
  let dropped = 0;
  const server = http.createServer((req, res) => {
    const up = http.request({ host: t.hostname, port: t.port, method: req.method, path: req.url, headers: req.headers }, (ur) => {
      if (req.method === 'POST' && req.url.endsWith('/messages') && dropped === 0) {
        dropped++;
        ur.resume();
        ur.on('end', () => req.socket.destroy());
        return;
      }
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(res);
    });
    req.pipe(up);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    get dropped() { return dropped; },
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

/**
 * Proxy to `target`; `fault(req, body)` returning a status answers with that error instead of forwarding, and
 * returning { status, message } answers with that message (body: the request body, for POSTs).
 */
export async function startFaultProxy(target, fault) {
  const t = new URL(target);
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    let body = null;
    try { body = raw.length ? JSON.parse(raw.toString('utf8')) : null; } catch { /* not JSON */ }
    const f = fault(req, body);
    const status = typeof f === 'object' && f ? f.status : f;
    if (status === 'drop') { req.socket.destroy(); return; } // the server looks unreachable
    if (status) {
      res.writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { code: status === 400 ? 'bad_request' : 'internal', message: f?.message ?? `injected ${status}` } }));
      return;
    }
    const up = http.request({ host: t.hostname, port: t.port, method: req.method, path: req.url, headers: req.headers }, (ur) => {
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(res);
    });
    up.end(raw);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

/** A port with nothing listening. */
export async function closedPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/** Temp git repo with one commit; returns its path (inside `dir`). */
export function makeRepo(dir, name = 'app') {
  const repo = path.join(dir, name);
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return repo;
}
