import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig, type Config } from '../src/config.ts';
import { createDb, type Db } from '../src/db.ts';
import { buildApp } from '../src/app.ts';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test@localhost:55432/postgres';

const TABLES = ['deliveries', 'messages', 'tokens', 'agents', 'tasks', 'machines', 'persons'];

export async function resetDb(db: Db): Promise<void> {
  await db.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
  await db.query('ALTER SEQUENCE adhoc_seq RESTART WITH 1');
}

// Minimal fake of the GitHub REST endpoints the server uses.
export class FakeGithub {
  users = new Map<string, { login: string; member: boolean }>();
  server: http.Server;
  url = '';

  constructor() {
    this.server = http.createServer((req, res) => {
      const token = (req.headers.authorization ?? '').replace(/^(Bearer|token) /i, '');
      const u = this.users.get(token);
      const json = (status: number, body?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? undefined : JSON.stringify(body));
      };
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (path === '/user') return u ? json(200, { login: u.login }) : json(401, { message: 'Bad credentials' });
      const m = path.match(/^\/user\/memberships\/orgs\/([^/]+)$/);
      if (m) return u && u.member ? json(200, { state: 'active' }) : json(404, { message: 'Not Found' });
      const m2 = path.match(/^\/orgs\/([^/]+)\/members\/([^/]+)$/);
      if (m2) return u && u.login === m2[2] && u.member ? json(204) : json(404, { message: 'Not Found' });
      json(404, { message: 'Not Found' });
    });
  }

  addUser(token: string, login: string, opts: { member: boolean }): void {
    this.users.set(token, { login, member: opts.member });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((r) => { this.server.close(() => r()); this.server.closeAllConnections(); });
  }
}

export async function startTestApp(overrides: Partial<Config> = {}) {
  const github = new FakeGithub();
  await github.start();
  const config: Config = {
    ...loadConfig({ DATABASE_URL: TEST_DATABASE_URL, INTERCOM_GITHUB_ORG: 'acme', INTERCOM_GITHUB_API_URL: github.url }),
    ...overrides,
  };
  const db = createDb(config.databaseUrl);
  await db.migrate();
  await resetDb(db);
  const app = await buildApp(config, { db });
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    url,
    db,
    github,
    config,
    async close() {
      await app.close();
      await db.close();
      await github.close();
    },
  };
}
