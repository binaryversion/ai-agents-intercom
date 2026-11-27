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
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Route = { method: string; parts: string[]; handler: Handler };

export class Router {
  routes: Route[] = [];
  authenticate: (headers: http.IncomingHttpHeaders) => Promise<Auth | null> = async () => null;

  route(method: string, pattern: string, handler: Handler): void {
    this.routes.push({ method: method.toUpperCase(), parts: pattern.split('/').filter(Boolean), handler });
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null {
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
      if (ok) return { handler: r.handler, params };
    }
    return null;
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const m = this.match((req.method ?? 'GET').toUpperCase(), url.pathname);
      if (!m) throw new HttpError(404, 'not_found', 'no such route');
      const body = await readJson(req);
      const auth = await this.authenticate(req.headers);
      const out = await m.handler({ params: m.params, query: url.searchParams, body, auth, headers: req.headers });
      send(res, out.status, out.body);
    } catch (e) {
      if (e instanceof HttpError) {
        send(res, e.status, { error: { code: e.code, message: e.message } });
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
