import http from 'node:http';
import type { Config } from './config.ts';
import { createDb, type Db } from './db.ts';
import { Router } from './http.ts';

export type Deps = { db?: Db; fetch?: typeof fetch };
export type App = { server: http.Server; db: Db; router: Router; close(): Promise<void> };

export async function buildApp(config: Config, deps: Deps = {}): Promise<App> {
  const ownsDb = !deps.db;
  const db = deps.db ?? createDb(config.databaseUrl);
  await db.migrate();

  const router = new Router();
  router.route('GET', '/api/v1/health', async () => ({ status: 200, body: { ok: true } }));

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
