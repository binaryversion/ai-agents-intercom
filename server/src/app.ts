import http from 'node:http';
import type { Config } from './config.ts';
import { createDb, type Db } from './db.ts';
import { Router, HttpError, requireAuth } from './http.ts';
import { githubLogin, headerAuthenticator, issueToken, registerMachine } from './auth.ts';

export type Deps = { db?: Db; fetch?: typeof fetch };
export type App = { server: http.Server; db: Db; router: Router; close(): Promise<void> };

export async function buildApp(config: Config, deps: Deps = {}): Promise<App> {
  const ownsDb = !deps.db;
  const db = deps.db ?? createDb(config.databaseUrl);
  await db.migrate();

  const router = new Router();
  const fetchFn = deps.fetch ?? fetch;
  router.authenticate = headerAuthenticator(db);
  router.route('GET', '/api/v1/health', async () => ({ status: 200, body: { ok: true } }), 'none');

  router.route('POST', '/api/v1/login', async (req) => {
    const githubToken = req.body?.githubToken;
    if (typeof githubToken !== 'string' || !githubToken) throw new HttpError(400, 'bad_request', 'githubToken is required');
    const login = await githubLogin(config, fetchFn, githubToken);
    await db.query('INSERT INTO persons(login) VALUES ($1) ON CONFLICT DO NOTHING', [login]);
    const token = await issueToken(db, 'person', { login, ttlHours: 90 * 24 });
    return { status: 200, body: { login, token } };
  }, 'none');

  router.route('GET', '/api/v1/me', async (req) => {
    const a = requireAuth(req);
    const body: Record<string, string> = { kind: a.kind, login: a.login };
    if (a.agentId) body.agentId = a.agentId;
    if (a.machineId) body.machineId = a.machineId;
    return { status: 200, body };
  });

  router.route('POST', '/api/v1/machines', async (req) => {
    const a = requireAuth(req, 'person');
    const name = req.body?.name;
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'bad_request', 'name is required');
    return { status: 200, body: await registerMachine(db, a.login, name.trim()) };
  }, ['person']);

  const server = http.createServer((req, res) => { void router.handle(req, res); });

  return {
    server,
    db,
    router,
    async close() {
      await new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections();
      });
      if (ownsDb) await db.close();
    },
  };
}
