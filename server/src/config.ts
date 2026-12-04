export type Config = {
  databaseUrl: string;
  port: number;
  githubApiUrl: string;
  githubOrg: string | null;
  allowedUsers: string[];
  defaultRepo: string | null;
  staleMinutes: number;
  agentGoneMinutes: number;
  sync: null | { token: string; projectOwner: string; projectNumber: number; pollSeconds: number };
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
  const syncVars = ['INTERCOM_GITHUB_BOT_TOKEN', 'INTERCOM_GITHUB_PROJECT_OWNER', 'INTERCOM_GITHUB_PROJECT_NUMBER'];
  const setVars = syncVars.filter((k) => env[k]);
  let sync: Config['sync'] = null;
  if (setVars.length > 0) {
    const missing = syncVars.filter((k) => !env[k]);
    if (missing.length > 0) throw new Error(`GitHub sync is partially configured; missing ${missing.join(', ')}`);
    sync = {
      token: env.INTERCOM_GITHUB_BOT_TOKEN!,
      projectOwner: env.INTERCOM_GITHUB_PROJECT_OWNER!,
      projectNumber: num(env.INTERCOM_GITHUB_PROJECT_NUMBER, 0, 'INTERCOM_GITHUB_PROJECT_NUMBER'),
      pollSeconds: num(env.INTERCOM_SYNC_POLL_SECONDS, 30, 'INTERCOM_SYNC_POLL_SECONDS'),
    };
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
    sync,
  };
}
