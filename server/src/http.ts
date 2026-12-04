import http from 'node:http';

export type Auth = {
  kind: 'person' | 'agent' | 'machine';
  login: string;
  agentId?: string;
  machineId?: string;
};

export type Req = {
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  auth: Auth | null;
  headers: http.IncomingHttpHeaders;
};

export type Res = { status: number; body?: unknown };
export type Handler = (req: Req) => Promise<Res>;

export class HttpError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export type AuthKind = Auth['kind'];
// 'none' = public route; otherwise the token kinds allowed (empty = any authenticated caller)
export type RouteAuth = 'none' | AuthKind[];

type Route = { method: string; parts: string[]; handler: Handler; auth: RouteAuth };

export function requireAuth(req: Pick<Req, 'auth'>, ...kinds: AuthKind[]): Auth {
  if (!req.auth) throw new HttpError(401, 'unauthorized', 'missing or invalid token');
  if (kinds.length > 0 && !kinds.includes(req.auth.kind)) throw new HttpError(403, 'forbidden', `not allowed for ${req.auth.kind} tokens`);
  return req.auth;
}

export class Router {
  routes: Route[] = [];
  authenticate: (headers: http.IncomingHttpHeaders) => Promise<Auth | null> = async () => null;

  route(method: string, pattern: string, handler: Handler, auth: RouteAuth = []): void {
    this.routes.push({ method: method.toUpperCase(), parts: pattern.split('/').filter(Boolean), handler, auth });
  }

  match(method: string, pathname: string): { handler: Handler; auth: RouteAuth; params: Record<string, string> } | null {
    const segs = pathname.split('/').filter(Boolean);
    for (const r of this.routes) {
      if (r.method !== method || r.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = r.parts[i];
        if (p.startsWith(':')) {
          try { params[p.slice(1)] = decodeURIComponent(segs[i]); } catch { ok = false; break; }
        } else if (p !== segs[i]) { ok = false; break; }
      }
      if (ok) return { handler: r.handler, auth: r.auth, params };
    }
    return null;
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const m = this.match((req.method ?? 'GET').toUpperCase(), url.pathname);
      if (!m) throw new HttpError(404, 'not_found', 'no such route');
      // authenticate before touching the body: 401/403 win over body errors
      const auth = m.auth === 'none' ? null : await this.authenticate(req.headers);
      if (m.auth !== 'none') requireAuth({ auth }, ...m.auth);
      const body = await readJson(req);
      const out = await m.handler({ params: m.params, query: url.searchParams, body, auth, headers: req.headers });
      send(res, out.status, out.body);
    } catch (e) {
      if (e instanceof HttpError) {
        send(res, e.status, { error: { code: e.code, message: e.message }, ...e.extra });
      } else {
        console.error(e);
        send(res, 500, { error: { code: 'internal', message: 'internal error' } });
      }
    }
  }
}

function send(res: http.ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }).end(data);
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new HttpError(400, 'bad_request', 'body too large');
    chunks.push(c);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request', 'invalid JSON body');
  }
}
