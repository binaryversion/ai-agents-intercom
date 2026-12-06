import type http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Db } from './db.ts';
import { headerAuthenticator } from './auth.ts';
import type { Msg } from './messages.ts';

export type PushDelivery = { login?: string | null; agentId?: string | null; deliveryId: string; msg: Msg };
export type Ws = { notify(d: PushDelivery): void; close(): void };

export function attachWs(server: http.Server, db: Db, path = '/api/v1/ws', pingMs = 30_000): Ws {
  const authenticate = headerAuthenticator(db);
  const wss = new WebSocketServer({ noServer: true });
  const byKey = new Map<string, Set<WebSocket>>();

  let closed = false;
  // keepalive: ping every client each interval and drop those that did not answer the previous one (half-open
  // connections, idle proxies)
  const alive = new WeakSet<WebSocket>();
  const timer = setInterval(() => {
    for (const set of byKey.values()) for (const ws of set) {
      if (!alive.has(ws)) { ws.terminate(); continue; }
      alive.delete(ws);
      try { ws.ping(); } catch { /* closing */ }
    }
  }, pingMs);
  timer.unref();

  const reject = (socket: import('node:stream').Duplex, status: number, text: string) => {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      const u = new URL(req.url ?? '/', 'http://x');
      if (closed) return reject(socket, 503, 'Service Unavailable');
      if (u.pathname !== path) return reject(socket, 404, 'Not Found');
      // the token comes only from the Authorization header (a ?token= query would end up in access logs)
      let auth = null;
      try { auth = await authenticate(req.headers); } catch { /* treated as unauthenticated */ }
      if (!auth || (auth.kind !== 'person' && auth.kind !== 'agent')) return reject(socket, 401, 'Unauthorized');
      if (closed) return reject(socket, 503, 'Service Unavailable'); // close() ran while the token was being checked
      const key = auth.kind === 'agent' ? `agent:${auth.agentId}` : `person:${auth.login}`;
      wss.handleUpgrade(req, socket, head, (ws) => {
        let set = byKey.get(key);
        if (!set) byKey.set(key, (set = new Set()));
        set.add(ws);
        alive.add(ws);
        ws.on('pong', () => alive.add(ws));
        ws.on('close', () => { set.delete(ws); if (set.size === 0) byKey.delete(key); });
        ws.on('error', () => ws.terminate());
      });
    })().catch(() => socket.destroy());
  });

  return {
    notify(d) {
      const key = d.agentId ? `agent:${d.agentId}` : d.login ? `person:${d.login}` : null;
      const set = key ? byKey.get(key) : undefined;
      if (!set) return;
      const frame = JSON.stringify({ type: 'delivery', item: { deliveryId: d.deliveryId, msg: d.msg } });
      for (const ws of set) if (ws.readyState === ws.OPEN) ws.send(frame);
    },
    close() {
      closed = true;
      clearInterval(timer);
      for (const set of byKey.values()) for (const ws of set) ws.terminate();
      byKey.clear();
      wss.close();
    },
  };
}
