import fs from 'node:fs';
import { createPrivateKey } from 'node:crypto';

export type SyncAuth =
  | { kind: 'token'; token: string }
  | { kind: 'app'; appId: string; privateKeyPem: string; installationId: number | null };

export type Config = {
  databaseUrl: string;
  port: number;
  githubApiUrl: string;
  githubOrg: string | null;
  allowedUsers: string[];
  defaultRepo: string | null;
  staleMinutes: number;
  agentGoneMinutes: number;
  /** Agent-to-agent limits (#169): messages one agent may send to agents per rolling hour, and reply chains with no person. */
  agentMsgsPerHour: number;
  agentChainMax: number;
  sync: null | { auth: SyncAuth; projectOwner: string; projectNumber: number; pollSeconds: number };
};

function num(v: string | undefined, def: number, name: string): number {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

function projectNumber(v: string | undefined): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error('INTERCOM_GITHUB_PROJECT_NUMBER must be a positive integer');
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
  const sync = loadSync(env);
  return {
    databaseUrl,
    port: num(env.PORT, 8080, 'PORT'),
    githubApiUrl: (env.INTERCOM_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
    githubOrg,
    allowedUsers,
    defaultRepo: env.INTERCOM_DEFAULT_REPO || null,
    staleMinutes: num(env.INTERCOM_STALE_MINUTES, 15, 'INTERCOM_STALE_MINUTES'),
    agentGoneMinutes: num(env.INTERCOM_AGENT_GONE_MINUTES, 10, 'INTERCOM_AGENT_GONE_MINUTES'),
    agentMsgsPerHour: num(env.INTERCOM_AGENT_MSGS_PER_HOUR, 60, 'INTERCOM_AGENT_MSGS_PER_HOUR'),
    agentChainMax: num(env.INTERCOM_AGENT_CHAIN_MAX, 8, 'INTERCOM_AGENT_CHAIN_MAX'),
    sync,
  };
}

function loadSync(env: Record<string, string | undefined>): Config['sync'] {
  const project = ['INTERCOM_GITHUB_PROJECT_OWNER', 'INTERCOM_GITHUB_PROJECT_NUMBER'];
  const appVars = ['INTERCOM_GITHUB_APP_ID', 'INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE'];
  const hasToken = !!env.INTERCOM_GITHUB_BOT_TOKEN;
  const hasApp = appVars.some((k) => env[k]);
  const anySet = hasToken || hasApp || !!env.INTERCOM_GITHUB_APP_INSTALLATION_ID || project.some((k) => env[k]);
  if (!anySet) return null;
  if (hasToken && hasApp) {
    throw new Error('Set either INTERCOM_GITHUB_BOT_TOKEN or INTERCOM_GITHUB_APP_ID (with INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE), not both');
  }
  if (hasToken && env.INTERCOM_GITHUB_APP_INSTALLATION_ID) {
    throw new Error('INTERCOM_GITHUB_APP_INSTALLATION_ID only applies with INTERCOM_GITHUB_APP_ID; remove it when using INTERCOM_GITHUB_BOT_TOKEN');
  }
  if (hasApp) {
    const missingApp = appVars.filter((k) => !env[k]);
    if (missingApp.length > 0) throw new Error(`GitHub App is partially configured; missing ${missingApp.join(', ')}`);
  }
  const needed = [...project, ...(hasToken || hasApp ? [] : ['INTERCOM_GITHUB_BOT_TOKEN or INTERCOM_GITHUB_APP_ID'])];
  const missing = needed.filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`GitHub sync is partially configured; missing ${missing.join(', ')}`);

  let auth: SyncAuth;
  if (hasToken) {
    auth = { kind: 'token', token: env.INTERCOM_GITHUB_BOT_TOKEN! };
  } else {
    const file = env.INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE!;
    let pem: string;
    try {
      pem = fs.readFileSync(file, 'utf8');
    } catch (e) {
      throw new Error(`INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE: cannot read ${file} (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    try {
      createPrivateKey(pem);
    } catch {
      throw new Error(`INTERCOM_GITHUB_APP_PRIVATE_KEY_FILE: ${file} is not a valid private key`);
    }
    let installationId: number | null = null;
    const raw = env.INTERCOM_GITHUB_APP_INSTALLATION_ID;
    if (raw) {
      installationId = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(installationId) || installationId <= 0) {
        throw new Error('INTERCOM_GITHUB_APP_INSTALLATION_ID must be a positive integer');
      }
    }
    auth = { kind: 'app', appId: env.INTERCOM_GITHUB_APP_ID!, privateKeyPem: pem, installationId };
  }
  return {
    auth,
    projectOwner: env.INTERCOM_GITHUB_PROJECT_OWNER!,
    projectNumber: projectNumber(env.INTERCOM_GITHUB_PROJECT_NUMBER),
    pollSeconds: num(env.INTERCOM_SYNC_POLL_SECONDS, 30, 'INTERCOM_SYNC_POLL_SECONDS'),
  };
}
