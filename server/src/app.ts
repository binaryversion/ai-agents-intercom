import http from 'node:http';
import { CATALOG } from './catalog.ts';
import type { Config } from './config.ts';
import { createDb, type Db } from './db.ts';
import { Router, HttpError, requireAuth } from './http.ts';
import { createAdhoc, normalizeTask, displayTask } from './tasks.ts';
import { registerAgent, markGone } from './agents.ts';
import { sendMessage, getMessage, listMessages, dismissMessage } from './messages.ts';
import { inbox, machineAgents, machineReport, claim, ack, release, markRead } from './deliveries.ts';
import { board, approveCard, startCard, archiveCard, saveBody, machineJobs, ackJob, machineCleanups, ackCleanup } from './cards.ts';
import { readSyncStatus } from './sync.ts';
import { overview } from './overview.ts';
import { createGithub, type Github } from './github.ts';
import { createIssueReader } from './issue.ts';
import { attachWs } from './ws.ts';
import { readSettings, settingHistory, writeSetting } from './settings.ts';
import { SEGMENT, listAgents } from './addresses.ts';
import { githubLogin, headerAuthenticator, issueToken, registerMachine } from './auth.ts';

/** pollNow asks the running sync loop to poll at once; now is the clock (ms) for the issue cache and the forced-poll rate limit. */
export type Deps = { db?: Db; fetch?: typeof fetch; github?: Github; now?: () => number; pollNow?: () => void };

/** At most one forced poll per this many ms. */
export const FORCED_POLL_GAP_MS = 10_000;
export type App = { server: http.Server; db: Db; router: Router; close(): Promise<void> };

export async function buildApp(config: Config, deps: Deps = {}): Promise<App> {
  const ownsDb = !deps.db;
  const db = deps.db ?? createDb(config.databaseUrl);
  await db.migrate();

  const router = new Router();
  const server = http.createServer((req, res) => { void router.handle(req, res); });
  const ws = attachWs(server, db);
  const fetchFn = deps.fetch ?? fetch;
  router.authenticate = headerAuthenticator(db);
  router.route('GET', '/api/v1/health', async () => ({ status: 200, body: { ok: true } }), 'none');

  router.route('POST', '/api/v1/login', async (req) => {
    const githubToken = req.body?.githubToken;
    if (typeof githubToken !== 'string' || !githubToken) throw new HttpError(400, 'bad_request', 'githubToken is required');
    const login = await githubLogin(config, fetchFn, githubToken);
    await db.query('INSERT INTO persons(login) VALUES ($1) ON CONFLICT DO NOTHING', [login]);
    const token = await issueToken(db, 'person', { login, ttlHours: 90 * 24 });
    return { status: 200, body: { login, token } };
  }, 'none');

  router.route('GET', '/api/v1/me', async (req) => {
    const a = requireAuth(req);
    const body: Record<string, string> = { kind: a.kind, login: a.login };
    if (a.agentId) body.agentId = a.agentId;
    if (a.machineId) body.machineId = a.machineId;
    return { status: 200, body };
  });

  router.route('POST', '/api/v1/machines', async (req) => {
    const a = requireAuth(req, 'person');
    const name = req.body?.name;
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'bad_request', 'name is required');
    // a machine name is part of agent addresses (@ana/laptop/t3); rows from before this rule are left as they are
    if (!SEGMENT.test(name.trim()) || name.trim().length > 64) {
      throw new HttpError(400, 'bad_request', 'a machine name is letters, digits, dot, dash or underscore (starting with a letter or digit), at most 64');
    }
    return { status: 200, body: await registerMachine(db, a.login, name.trim()) };
  }, ['person']);

  router.route('POST', '/api/v1/tasks', async () => {
    return { status: 200, body: { id: await createAdhoc(db) } };
  }, ['person', 'agent']);

  router.route('POST', '/api/v1/agents', async (req) => {
    const a = requireAuth(req, 'person');
    const b = req.body ?? {};
    if (typeof b.task !== 'string') throw new HttpError(400, 'bad_request', 'task is required');
    const task = normalizeTask(b.task, config.defaultRepo);
    const r = await registerAgent(db, a, { task, machineId: b.machineId, terminal: b.terminal, harness: b.harness });
    return { status: 200, body: { ...r, task: displayTask(r.task, config.defaultRepo) } };
  }, ['person']);

  // who can be addressed (#169): every active agent, for people and agents alike
  router.route('GET', '/api/v1/agents', async (req) => {
    const a = requireAuth(req, 'person', 'agent');
    return { status: 200, body: { agents: await listAgents(db, a, config.defaultRepo) } };
  }, ['person', 'agent']);

  router.route('DELETE', '/api/v1/agents/:id', async (req) => {
    const a = requireAuth(req, 'agent');
    if (a.agentId !== req.params.id) throw new HttpError(403, 'forbidden', 'an agent can only unregister itself');
    await db.tx((c) => markGone(c, [a.agentId!]));
    return { status: 204 };
  }, ['agent']);

  router.route('POST', '/api/v1/messages', async (req) => {
    const a = requireAuth(req, 'person', 'agent');
    const r = await sendMessage(db, a, req.body ?? {}, config.defaultRepo, (items) => items.forEach((i) => ws.notify(i)),
      { msgsPerHour: config.agentMsgsPerHour, chainMax: config.agentChainMax });
    return { status: r.created ? 201 : 200, body: r.msg };
  }, ['person', 'agent']);

  router.route('GET', '/api/v1/messages', async (req) => {
    requireAuth(req, 'person');
    const lim = req.query.get('limit');
    const messages = await listMessages(db, {
      task: req.query.get('task'),
      since: req.query.get('since'),
      limit: lim == null ? null : Number(lim),
    }, config.defaultRepo);
    return { status: 200, body: { messages } };
  }, ['person']);

  router.route('GET', '/api/v1/messages/:idOrShort', async (req) => {
    requireAuth(req, 'person', 'agent');
    return { status: 200, body: await getMessage(db, req.params.idOrShort, config.defaultRepo) };
  }, ['person', 'agent']);

  router.route('POST', '/api/v1/messages/:idOrShort/dismiss', async (req) => {
    const a = requireAuth(req, 'person', 'agent'); // an agent: only its own questions (checked in dismissMessage)
    const notify = req.body?.notify !== false;
    return {
      status: 200,
      body: await dismissMessage(db, a, req.params.idOrShort, { notify }, config.defaultRepo, (items) => items.forEach((i) => ws.notify(i))),
    };
  }, ['person', 'agent']);

  const machineOnly = (req: Parameters<typeof requireAuth>[0]) => requireAuth(req, 'machine');
  const ownMachine = (req: Parameters<typeof requireAuth>[0] & { params: Record<string, string> }) => {
    const a = machineOnly(req);
    if (a.machineId !== req.params.id) throw new HttpError(403, 'forbidden', 'token belongs to a different machine');
    return a.machineId!;
  };

  router.route('GET', '/api/v1/machines/:id/agents', async (req) => {
    return { status: 200, body: { agents: await machineAgents(db, ownMachine(req)) } };
  }, ['machine']);

  router.route('POST', '/api/v1/machines/:id/report', async (req) => {
    const id = ownMachine(req);
    return { status: 200, body: await machineReport(db, id, req.body ?? {}, config.defaultRepo) };
  }, ['machine']);

  router.route('GET', '/api/v1/inbox', async (req) => {
    const a = requireAuth(req, 'person', 'agent');
    return { status: 200, body: { items: await inbox(db, a, config.defaultRepo) } };
  }, ['person', 'agent']);

  router.route('POST', '/api/v1/deliveries/claim', async (req) => {
    const a = machineOnly(req);
    return { status: 200, body: { claimed: await claim(db, a.machineId!, req.body?.ids) } };
  }, ['machine']);

  router.route('POST', '/api/v1/deliveries/ack', async (req) => {
    const a = machineOnly(req);
    await ack(db, a.machineId!, req.body?.ids);
    return { status: 204 };
  }, ['machine']);

  router.route('POST', '/api/v1/deliveries/release', async (req) => {
    const a = machineOnly(req);
    await release(db, a.machineId!, req.body?.ids);
    return { status: 204 };
  }, ['machine']);

  router.route('POST', '/api/v1/deliveries/read', async (req) => {
    const a = requireAuth(req, 'person', 'agent');
    await markRead(db, a, req.body?.ids);
    return { status: 204 };
  }, ['person', 'agent']);

  router.route('GET', '/api/v1/overview', async (req) => {
    const a = requireAuth(req, 'person');
    return { status: 200, body: await overview(db, a, config) };
  }, ['person']);

  const syncOn = () => {
    if (!config.sync) throw new HttpError(409, 'sync_off', 'GitHub sync is not configured on this server');
  };
  const cardTask = (req: { params: Record<string, string> }) => normalizeTask(req.params.task, config.defaultRepo);

  router.route('GET', '/api/v1/board', async (req) => {
    const a = requireAuth(req, 'person');
    syncOn();
    const sync = { configured: true, ...(await readSyncStatus(db)) };
    return { status: 200, body: { ...(await board(db, a.login, config)), catalog: CATALOG, sync } };
  }, ['person']);

  let lastForced = -Infinity;
  router.route('POST', '/api/v1/sync', async (req) => {
    requireAuth(req, 'person');
    syncOn();
    if (!deps.pollNow) throw new HttpError(409, 'sync_off', 'GitHub sync is not running on this server');
    const t = (deps.now ?? Date.now)();
    if (t - lastForced < FORCED_POLL_GAP_MS) return { status: 202, body: { ok: true, throttled: true } };
    lastForced = t;
    deps.pollNow();
    return { status: 202, body: { ok: true } };
  }, ['person']);

  router.route('POST', '/api/v1/cards/:task/approve', async (req) => {
    const a = requireAuth(req, 'person');
    syncOn();
    return { status: 200, body: await approveCard(db, a, cardTask(req), req.body ?? {}, config.defaultRepo) };
  }, ['person']);

  router.route('POST', '/api/v1/cards/:task/start', async (req) => {
    const a = requireAuth(req, 'person');
    syncOn();
    return { status: 200, body: await startCard(db, a, cardTask(req), req.body?.machineId, config.defaultRepo) };
  }, ['person']);

  router.route('POST', '/api/v1/cards/:task/archive', async (req) => {
    const a = requireAuth(req, 'person');
    syncOn();
    return { status: 200, body: await archiveCard(db, a, cardTask(req), config.defaultRepo, req.body?.keep === true) };
  }, ['person']);

  router.route('PATCH', '/api/v1/cards/:task/body', async (req) => {
    const a = requireAuth(req, 'person');
    syncOn();
    return { status: 200, body: await saveBody(db, a, cardTask(req), req.body?.body, req.body?.baseUpdatedAt, config.defaultRepo) };
  }, ['person']);

  let ghClient: Github | null = null;
  const issues = createIssueReader(db, () => {
    // built on first use, and only while sync is configured
    if (!deps.github && !config.sync) return null;
    return (ghClient ??= deps.github ?? createGithub(config, fetchFn));
  }, deps.now);

  router.route('GET', '/api/v1/tasks/:task/issue', async (req) => {
    const a = requireAuth(req, 'person');
    return { status: 200, body: await issues.read(a, cardTask(req)) };
  }, ['person']);

  router.route('POST', '/api/v1/tasks/:task/comment', async (req) => {
    const a = requireAuth(req, 'person');
    return { status: 202, body: await issues.comment(a, cardTask(req), req.body?.body, req.body?.clientId) };
  }, ['person']);

  router.route('GET', '/api/v1/settings', async () => {
    return { status: 200, body: await readSettings(db) };
  }, ['person', 'machine']);

  router.route('PUT', '/api/v1/settings/:key', async (req) => {
    const a = requireAuth(req, 'person');
    return { status: 200, body: await writeSetting(db, a.login, req.params.key, req.body?.value) };
  }, ['person']);

  router.route('GET', '/api/v1/settings/:key/history', async (req) => {
    requireAuth(req, 'person');
    return { status: 200, body: { history: await settingHistory(db, req.params.key) } };
  }, ['person']);

  router.route('GET', '/api/v1/machines/:id/jobs', async (req) => {
    const id = ownMachine(req);
    syncOn();
    return { status: 200, body: { jobs: await machineJobs(db, id) } };
  }, ['machine']);

  router.route('POST', '/api/v1/jobs/:id/ack', async (req) => {
    const a = machineOnly(req);
    syncOn();
    await ackJob(db, a.machineId!, req.params.id, req.body ?? {});
    return { status: 204 };
  }, ['machine']);

  router.route('GET', '/api/v1/machines/:id/cleanups', async (req) => {
    const id = ownMachine(req);
    syncOn();
    return { status: 200, body: { cleanups: await machineCleanups(db, id) } };
  }, ['machine']);

  router.route('POST', '/api/v1/cleanups/:id/ack', async (req) => {
    const a = machineOnly(req);
    syncOn();
    await ackCleanup(db, a.machineId!, req.params.id, req.body ?? {});
    return { status: 204 };
  }, ['machine']);

  return {
    server,
    db,
    router,
    async close() {
      issues.dispose();
      ws.close();
      await new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections();
      });
      if (ownsDb) await db.close();
    },
  };
}
