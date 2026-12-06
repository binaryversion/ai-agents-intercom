import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import type { Queryable } from './tasks.ts';
import { HttpError, type Auth } from './http.ts';

export type { Auth };
type Kind = Auth['kind'];
const PREFIX: Record<Kind, string> = { person: 'icp_', agent: 'ica_', machine: 'icm_' };
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function issueToken(
  db: Queryable,
  kind: Kind,
  opts: { login: string; agentId?: string; machineId?: string; ttlHours?: number },
): Promise<string> {
  const token = PREFIX[kind] + randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO tokens(hash, kind, login, agent_id, machine_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::float8 IS NULL THEN NULL ELSE now() + $6::float8 * interval '1 hour' END)`,
    [sha256(token), kind, opts.login, opts.agentId ?? null, opts.machineId ?? null, opts.ttlHours ?? null],
  );
  return token;
}

export async function authenticate(db: Db, header: string | undefined): Promise<Auth | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  if (!m) return null;
  // agent tokens slide: every use extends expiry to now + 24h. A token outlives its agent going `gone` on purpose:
  // a session the sweep wrongly gave up on (machine asleep) keeps working until it re-registers or the token expires.
  const r = await db.query(
    `UPDATE tokens SET last_used_at = now(),
       expires_at = CASE WHEN kind = 'agent' THEN now() + interval '24 hours' ELSE expires_at END
     WHERE hash = $1 AND (expires_at IS NULL OR expires_at > now())
     RETURNING kind, login, agent_id, machine_id`,
    [sha256(m[1])],
  );
  const row = r.rows[0];
  if (!row) return null;
  const auth: Auth = { kind: row.kind, login: row.login };
  if (row.agent_id) auth.agentId = row.agent_id;
  if (row.machine_id) auth.machineId = row.machine_id;
  return auth;
}

export function headerAuthenticator(db: Db) {
  return (headers: http.IncomingHttpHeaders) => authenticate(db, headers.authorization);
}

// Verifies the GitHub token and membership; returns the GitHub login.
export async function githubLogin(config: Config, fetchFn: typeof fetch, githubToken: string): Promise<string> {
  const gh = (path: string) =>
    fetchFn(`${config.githubApiUrl}${path}`, {
      headers: { authorization: `Bearer ${githubToken}`, accept: 'application/vnd.github+json', 'user-agent': 'intercom' },
    });
  const u = await gh('/user');
  if (u.status === 401 || u.status === 403) throw new HttpError(401, 'unauthorized', 'GitHub rejected the token');
  if (!u.ok) throw new HttpError(502, 'upstream_error', `GitHub returned ${u.status}`);
  const login = String(((await u.json()) as any).login ?? '');
  if (!login) throw new HttpError(401, 'unauthorized', 'GitHub token has no login');
  if (config.allowedUsers.some((a) => a.toLowerCase() === login.toLowerCase())) return login;
  if (config.githubOrg) {
    const m = await gh(`/orgs/${encodeURIComponent(config.githubOrg)}/members/${encodeURIComponent(login)}`);
    if (m.status === 204 || m.status === 200) return login;
    if (m.status !== 404 && m.status !== 302) throw new HttpError(502, 'upstream_error', `GitHub returned ${m.status}`);
  }
  throw new HttpError(403, 'forbidden', `${login} is not allowed to use this server`);
}

export async function registerMachine(db: Db, login: string, name: string): Promise<{ id: string; name: string; token: string }> {
  const id = randomUUID();
  await db.query('INSERT INTO machines(id, name, created_by) VALUES ($1, $2, $3)', [id, name, login]);
  const token = await issueToken(db, 'machine', { login, machineId: id });
  return { id, name, token };
}
