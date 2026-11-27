import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

export type Db = {
  query(sql: string, params?: unknown[]): Promise<pg.QueryResult<any>>;
  tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T>;
  migrate(): Promise<void>;
  close(): Promise<void>;
};

const MIGRATIONS_DIR = path.join(import.meta.dirname, '..', 'migrations');

export function createDb(url: string): Db {
  const pool = new pg.Pool({ connectionString: url });
  return {
    query: (sql, params) => pool.query(sql, params as any[]),
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await fn(c);
        await c.query('COMMIT');
        return r;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
    async migrate() {
      const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
      const c = await pool.connect();
      try {
        // serialise concurrent migrators
        await c.query('SELECT pg_advisory_lock(727274)');
        await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
        const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
        for (const f of files) {
          if (done.has(f)) continue;
          const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
          try {
            await c.query('BEGIN');
            await c.query(sql);
            await c.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
            await c.query('COMMIT');
          } catch (e) {
            await c.query('ROLLBACK').catch(() => {});
            throw e;
          }
        }
      } finally {
        await c.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
        c.release();
      }
    },
    close: () => pool.end(),
  };
}
