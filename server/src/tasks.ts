import type { Db } from './db.ts';
import { HttpError } from './http.ts';

// Anything with .query: the Db wrapper or a transaction client.
export type Queryable = { query(sql: string, params?: any[]): Promise<{ rows: any[] }> };
export type { Db };

const FULL = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+#[1-9]\d*$/;
const SHORT = /^#([1-9]\d*)$/;
const ADHOC = /^adhoc-[1-9]\d*$/;

export function normalizeTask(input: string, defaultRepo: string | null): string {
  const s = String(input ?? '').trim();
  if (SHORT.test(s)) {
    if (!defaultRepo) throw new HttpError(400, 'bad_request', `${s} needs a repo: no default repo is configured, use owner/repo${s}`);
    return `${defaultRepo}${s}`;
  }
  if (FULL.test(s) || ADHOC.test(s)) return s;
  throw new HttpError(400, 'bad_request', `invalid task id "${s}": use #N, owner/repo#N or adhoc-N`);
}

export function displayTask(id: string, defaultRepo: string | null): string {
  if (defaultRepo && id.startsWith(`${defaultRepo}#`)) return id.slice(defaultRepo.length);
  return id;
}

export async function ensureTask(c: Queryable, id: string): Promise<void> {
  await c.query('INSERT INTO tasks(id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
}

export async function createAdhoc(c: Queryable): Promise<string> {
  const r = await c.query("INSERT INTO tasks(id) VALUES ('adhoc-' || nextval('adhoc_seq')) RETURNING id");
  return r.rows[0].id;
}
