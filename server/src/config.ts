export type Config = {
  databaseUrl: string;
  port: number;
  githubApiUrl: string;
  githubOrg: string | null;
  allowedUsers: string[];
  defaultRepo: string | null;
  staleMinutes: number;
  agentGoneMinutes: number;
};

function num(v: string | undefined, def: number, name: string): number {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const githubOrg = env.INTERCOM_GITHUB_ORG || null;
  const allowedUsers = (env.INTERCOM_ALLOWED_USERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!githubOrg && allowedUsers.length === 0) {
    throw new Error('Set INTERCOM_GITHUB_ORG and/or INTERCOM_ALLOWED_USERS: at least one is required');
  }
  return {
    databaseUrl,
    port: num(env.PORT, 8080, 'PORT'),
    githubApiUrl: (env.INTERCOM_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
    githubOrg,
    allowedUsers,
    defaultRepo: env.INTERCOM_DEFAULT_REPO || null,
    staleMinutes: num(env.INTERCOM_STALE_MINUTES, 15, 'INTERCOM_STALE_MINUTES'),
    agentGoneMinutes: num(env.INTERCOM_AGENT_GONE_MINUTES, 10, 'INTERCOM_AGENT_GONE_MINUTES'),
  };
}
