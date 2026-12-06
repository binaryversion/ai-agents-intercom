import { createPrivateKey, sign } from 'node:crypto';
import type { Config } from './config.ts';
import { classify, ghError, type GhError } from './github.ts';

export type Installation = { id: number; account: string; accountType: 'Organization' | 'User'; permissions: Record<string, string> };

export type TokenSource = {
  mode: 'token' | 'app';
  token(): Promise<string>;
  invalidate(token: string): void;
  app?(): Promise<{ slug: string; name: string }>;
  installation?(): Promise<Installation>;
};

const RENEW_BEFORE_MS = 5 * 60_000;

/** A fatal GitHub App error: a bad key or App ID, App not installed, installation suspended. */
const credentialError = (status: number, message: string): GhError => Object.assign(ghError('fatal', status, message), { credential: true as const });

const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url');

export function appJwt(appId: string, privateKeyPem: string, nowMs: number): string {
  const sec = Math.floor(nowMs / 1000);
  const data = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64(JSON.stringify({ iat: sec - 60, exp: sec + 540, iss: appId }))}`;
  return `${data}.${b64(sign('sha256', Buffer.from(data), createPrivateKey(privateKeyPem)))}`;
}

export function createTokenSource(config: Config, fetchFn: typeof fetch, opts: { now?: () => number; timeoutMs?: number; log?: (line: string) => void } = {}): TokenSource {
  const sync = config.sync;
  if (!sync) throw new Error('createTokenSource requires GitHub sync to be configured');
  const auth = sync.auth;
  if (auth.kind === 'token') {
    const t = auth.token;
    return { mode: 'token', token: async () => t, invalidate() {} };
  }

  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const log = opts.log ?? ((l: string) => console.error(l));
  const owner = sync.projectOwner;
  const base = config.githubApiUrl;
  let install: { id: number; account: string; accountType: 'Organization' | 'User' } | null = null;
  let permissions: Record<string, string> = {};
  let cache: { token: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  const notInstalled = `GitHub App: not installed on ${owner}; install the App on ${owner} (or check INTERCOM_GITHUB_APP_INSTALLATION_ID)`;

  async function api(what: string, method: string, path: string, jwt: string): Promise<any> {
    let res: Response;
    try {
      res = await fetchFn(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${jwt}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'intercom-server',
          'x-github-api-version': '2022-11-28',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw ghError('retry', 0, `GitHub App: ${what}: network error: ${(e as Error).message}`);
    }
    let text: string;
    try { text = await res.text(); } catch (e) {
      throw ghError('retry', 0, `GitHub App: ${what}: network error reading response: ${(e as Error).message}`);
    }
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    if (!res.ok) {
      const err = classify(res, what, typeof json?.message === 'string' ? json.message : '');
      if (err.kind === 'retry') { err.message = err.message.replace(/^GitHub /, 'GitHub App: '); throw err; }
      if (res.status === 401) {
        throw credentialError(401, `GitHub App: GitHub rejected the App credentials (${what}); check INTERCOM_GITHUB_APP_ID, that the private key belongs to that App, and that the server clock is correct`);
      }
      if (res.status === 404) throw credentialError(404, notInstalled);
      throw credentialError(res.status, `GitHub App: ${what} was refused (HTTP ${res.status}); the installation may be suspended or lack permissions`);
    }
    if (text && json === undefined) throw credentialError(res.status, `GitHub App: ${what}: response is not JSON`);
    return json;
  }

  const jwt = () => appJwt(auth.kind === 'app' ? auth.appId : '', auth.kind === 'app' ? auth.privateKeyPem : '', now());

  async function discover(): Promise<{ id: number; account: string; accountType: 'Organization' | 'User' }> {
    if (install) return install;
    const o = encodeURIComponent(owner);
    let body: any;
    if (auth.kind === 'app' && auth.installationId !== null) {
      body = await api('installation lookup', 'GET', `/app/installations/${auth.installationId}`, jwt());
    } else {
      try {
        body = await api('installation discovery', 'GET', `/orgs/${o}/installation`, jwt());
      } catch (e) {
        if ((e as GhError).status !== 404) throw e;
        body = await api('installation discovery', 'GET', `/users/${o}/installation`, jwt());
      }
    }
    const login = body?.account?.login;
    if (!Number.isSafeInteger(body?.id) || body.id <= 0 || typeof login !== 'string' || login === '') {
      throw ghError('retry', 0, 'GitHub App: installation response is malformed (no id or account login)');
    }
    install = { id: body.id, account: login, accountType: body.account.type === 'User' ? 'User' : 'Organization' };
    return install;
  }

  async function mint(): Promise<string> {
    // a configured id needs no lookup to mint; discovery only runs for installation()
    const id = auth.kind === 'app' && auth.installationId !== null ? auth.installationId : (await discover()).id;
    let body: any;
    try {
      body = await api('installation token', 'POST', `/app/installations/${id}/access_tokens`, jwt());
    } catch (e) {
      if ((e as GhError).status === 404) install = null; // rediscover next time
      throw e;
    }
    const expiresAt = Date.parse(body?.expires_at);
    if (typeof body?.token !== 'string' || !Number.isFinite(expiresAt)) {
      // a glitch on GitHub's side, not a bad credential: retried like a network error
      throw ghError('retry', 0, 'GitHub App: installation token response is malformed');
    }
    permissions = body.permissions ?? {};
    cache = { token: body.token, expiresAt };
    return body.token;
  }

  const self: TokenSource = {
    mode: 'app',
    async token() {
      if (cache && cache.expiresAt - now() > RENEW_BEFORE_MS) return cache.token;
      inflight ??= mint().catch((e: GhError) => {
        // inside the renewal window the old token still works until it really expires, whatever made the mint fail
        if (cache && now() < cache.expiresAt) {
          log(`GitHub App: could not renew the installation token (${e.message}); using the cached installation token until it expires`);
          return cache.token;
        }
        throw e;
      }).finally(() => { inflight = null; });
      return inflight;
    },
    invalidate(token) {
      if (cache?.token === token) cache = null;
    },
    async app() {
      const body = await api('app lookup', 'GET', '/app', jwt());
      if (typeof body?.slug !== 'string' || body.slug === '') throw ghError('retry', 0, 'GitHub App: app response is malformed (no slug)');
      return { slug: body.slug, name: typeof body.name === 'string' ? body.name : body.slug };
    },
    async installation() {
      await self.token();
      const i = await discover();
      return { ...i, permissions };
    },
  };
  return self;
}
