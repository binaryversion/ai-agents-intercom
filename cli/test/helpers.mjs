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
import { spawn } from 'node:child_process';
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
    const p = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, INTERCOM_HOME: home, INTERCOM_RETRY_BASE_MS: '10', INTERCOM_TIMEOUT_MS: '3000', ...env },
    });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr, json: () => JSON.parse(stdout) }));
  });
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

/** A port with nothing listening. */
export async function closedPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}
