import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig, type Config } from '../src/config.ts';
import { createDb, type Db } from '../src/db.ts';
import { buildApp, type Deps } from '../src/app.ts';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test@localhost:55432/postgres';

const TABLES = ['settings_history', 'settings', 'cleanup_jobs', 'start_jobs', 'outbox', 'gh_comments', 'cards', 'machine_repos', 'sync_state', 'repo_labels', 'deliveries', 'messages', 'tokens', 'agents', 'tasks', 'machines', 'persons'];

export async function resetDb(db: Db): Promise<void> {
  await db.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
  await db.query('ALTER SEQUENCE adhoc_seq RESTART WITH 1');
}

/*
 * Fake of the GitHub endpoints the server uses.
 *
 * REST: /user, org membership (login verification) and the bot's issue endpoints
 * (comments, labels, issue PATCH). Bot endpoints require `Authorization: Bearer <botToken>`.
 *
 * GraphQL (POST /graphql) is matched by operation name in the query text, not parsed.
 * The responses mirror GitHub's real JSON so the real client works unchanged.
 *
 * ProjectItems  variables { login, number, cursor }
 *   { data: { repositoryOwner: { projectV2: {
 *       id: "PVT_...",
 *       field: { id: "PVTSSF_...", name: "Status", options: [{ id, name }] },   // field(name: "Status")
 *       items: {
 *         pageInfo: { hasNextPage, endCursor },
 *         nodes: [{
 *           id: "PVTI_...", updatedAt,
 *           fieldValues: { nodes: [{ __typename: "ProjectV2ItemFieldSingleSelectValue",
 *                                    name: "Ready", field: { name: "Status" } }, ...Priority, Size] },
 *           content: { __typename: "Issue", id: "I_...", number, title, body, state: "OPEN"|"CLOSED",
 *                      updatedAt, url, repository: { nameWithOwner },
 *                      assignees: { nodes: [{ login }] } }
 *         }] } } } } }
 *   Fields without a value are absent from fieldValues. Wrong login/number: repositoryOwner.projectV2 is null.
 *
 * SetStatus  variables { project, item, field, option }   (option is the option id)
 *   { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id } } } }
 *
 * RepoLabels  variables { owner, name }
 *   { data: { repository: { labels: { pageInfo: { hasNextPage, endCursor }, nodes: [{ name, color, description }] } } } }  (variables also cursor)
 *   Colours come from setLabelColor (default ededed); repos in `unreadableRepos` answer repository null plus a NOT_FOUND error.
 *   Items carry labels: { nodes: [{ name }] }.
 *
 * Non-issue items: addExtraItem('DraftIssue'|'PullRequest'|null) adds items whose content is that type (content: { __typename } / null).
 * Item updatedAt may differ from content.updatedAt (FakeIssue.itemUpdatedAt).
 * GraphQL errors: failNextGraphql(errors) answers the next /graphql with 200 + errors; unresolved project returns NOT_FOUND errors with projectV2: null.
 * Errors: failNext(pathPrefix, status, headers, message?) answers the next matching request with that status and
 * body { message } (default 'Injected failure'). Bad bot token: 401 { message: "Bad credentials" }.
 */
export const STATUS_OPTIONS = ['Backlog', 'Ready', 'In progress', 'In review', 'Done'];

export type FakeIssue = {
  repo: string; number: number; nodeId: string; itemId: string | null;
  title: string; body: string; assignees: string[]; state: 'open' | 'closed';
  status: string | null; priority: string | null; size: string | null;
  updatedAt: string;
  comments: { id: number; body: string; createdAt: string }[];
  labels: string[];
  /** subIssuesSummary of the project item content. */
  subIssues?: { total: number; completed: number };
  /** IssueTimeline: author login, createdAt, stateReason (COMPLETED|NOT_PLANNED), label colors by name (default ededed). */
  author?: string; createdAt?: string; stateReason?: string; labelColors?: Record<string, string>;
  /** IssueTimeline: raw GraphQL timeline nodes (with __typename and createdAt), served `first` at a time. */
  timeline: any[];
  /** When set, the project item's updatedAt (content.updatedAt stays `updatedAt`). */
  itemUpdatedAt?: string;
  /** The bot cannot read this issue: its item has content null plus a FORBIDDEN error under items.nodes[i].content. */
  inaccessible?: boolean;
};

export class FakeGithub {
  users = new Map<string, { login: string; member: boolean }>();
  botToken = 'bot-token';
  projectId = 'PVT_kwDOAbCdEf4AAWxy';
  statusFieldId = 'PVTSSF_lADOAbCdEf4AAWxyzgAbCdE';
  pageSize = 100;
  calls: { method: string; path: string }[] = [];
  /** The IssueTimeline requests seen: the `head` variable and the cursor. */
  timelineQueries: { head: boolean; cursor: string | null }[] = [];
  issues: FakeIssue[] = [];
  repoLabels = new Map<string, Set<string>>();
  /** Label colour and description per repo and label name; a label without an entry has colour ededed. */
  labelInfo = new Map<string, Map<string, { color: string; description: string | null }>>();
  /** Repos the App cannot read: the RepoLabels query answers repository null. */
  unreadableRepos = new Set<string>();
  /** Labels per RepoLabels page (GitHub allows 100). */
  labelPageSize = 100;
  server: http.Server;
  url = '';
  /** Project items whose content is not an Issue (DraftIssue, PullRequest, or null). */
  extraItems: { itemId: string; kind: 'DraftIssue' | 'PullRequest' | null; updatedAt: string }[] = [];
  /** App mode: set by useApp(). */
  app: { id: string; slug: string; name: string; publicKeyPem: string } | null = null;
  installations: { id: number; account: string; accountType: 'Organization' | 'User'; permissions: Record<string, string> }[] = [];
  tokenTtlMs = 3_600_000;
  mints = 0;
  /** Answer every graphql/repos call with 401 (installation tokens still mint). */
  rejectApi = false;
  /** Bot token identity for GET /user: login and the x-oauth-scopes header (null: header absent). */
  botLogin = 'intercom-bot';
  botScopes: string | null = 'repo, project';
  /** Status options the project reports; null: the project has no Status field. */
  statusOptions: string[] | null = [...STATUS_OPTIONS];
  private minted = new Map<string, number>();
  private gqlErrors: { errors: unknown[]; data: unknown }[] = [];
  private failures: { prefix: string; status: number; headers: Record<string, string>; message: string }[] = [];
  private lastTime = 0;
  private lastUrl = '/';
  private nextCommentId = 1_700_000_001;
  private nextNode = 1;

  constructor() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => this.handle(req, res, Buffer.concat(chunks).toString('utf8')));
    });
  }

  private now(): string {
    this.lastTime = Math.max(Date.now(), this.lastTime + 1);
    return new Date(this.lastTime).toISOString();
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, raw: string): void {
    const json = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body === undefined ? undefined : JSON.stringify(body));
    };
    const method = req.method ?? 'GET';
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    this.lastUrl = req.url ?? '/';
    this.calls.push({ method, path });
    const fi = this.failures.findIndex((f) => path.startsWith(f.prefix));
    if (fi >= 0) {
      const [f] = this.failures.splice(fi, 1);
      return json(f.status, { message: f.message }, f.headers);
    }
    const token = (req.headers.authorization ?? '').replace(/^(Bearer|token) /i, '');
    const u = this.users.get(token);
    if (path === '/user' && !this.app && token === this.botToken && !u) {
      return json(200, { login: this.botLogin }, this.botScopes === null ? {} : { 'x-oauth-scopes': this.botScopes });
    }
    if (path === '/user') return u ? json(200, { login: u.login }) : json(401, { message: 'Bad credentials' });
    const m = path.match(/^\/user\/memberships\/orgs\/([^/]+)$/);
    if (m) return u && u.member ? json(200, { state: 'active' }) : json(404, { message: 'Not Found' });
    const m2 = path.match(/^\/orgs\/([^/]+)\/members\/([^/]+)$/);
    if (m2) return u && u.login === m2[2] && u.member ? json(204) : json(404, { message: 'Not Found' });

    if (path === '/app' || path.startsWith('/app/') || /^\/(orgs|users)\/[^/]+\/installation$/.test(path)) {
      return this.appEndpoint(method, path, token, json);
    }

    // bot endpoints
    if (path === '/graphql' || path.startsWith('/repos/')) {
      const exp = this.minted.get(token);
      const botOk = token === this.botToken && !this.app; // App-mode tests: the bot token is not accepted
      if (this.rejectApi || !(botOk || (exp !== undefined && exp > Date.now()))) return json(401, { message: 'Bad credentials' });
      let body: any = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return json(400, { message: 'Problems parsing JSON' }); }
      if (path === '/graphql') return this.graphql(method, body, json);
      return this.rest(method, path, body, json);
    }
    json(404, { message: 'Not Found' });
  }

  /** Server-side revocation: every installation token minted so far stops working. */
  revokeInstallationTokens(): void {
    this.minted.clear();
  }

  useApp(publicKeyPem: string): void {
    this.app = { id: '12345', slug: 'acme-intercom', name: 'Acme Intercom', publicKeyPem };
  }

  private jwtValid(token: string): boolean {
    if (!this.app) return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    try {
      const ok = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey(this.app.publicKeyPem), Buffer.from(parts[2], 'base64url'));
      if (!ok) return false;
      const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      const now = Math.floor(Date.now() / 1000);
      return c.iss === this.app.id && c.iat <= now && c.exp > now && c.exp - c.iat <= 600;
    } catch { return false; }
  }

  private appEndpoint(method: string, path: string, token: string, json: (s: number, b?: unknown, h?: Record<string, string>) => void): void {
    if (!this.jwtValid(token)) return json(401, { message: 'A JSON web token could not be decoded' });
    if (path === '/app' && method === 'GET') return json(200, { id: Number(this.app!.id), slug: this.app!.slug, name: this.app!.name });
    let m = path.match(/^\/(orgs|users)\/([^/]+)\/installation$/);
    if (m && method === 'GET') {
      const inst = this.installations.find((i) => i.account === m![2] && (m![1] === 'users' || i.accountType === 'Organization'));
      return inst ? json(200, { id: inst.id, account: { login: inst.account, type: inst.accountType }, permissions: inst.permissions }) : json(404, { message: 'Not Found' });
    }
    m = path.match(/^\/app\/installations\/(\d+)$/);
    if (m && method === 'GET') {
      const inst = this.installations.find((i) => i.id === Number(m![1]));
      return inst ? json(200, { id: inst.id, account: { login: inst.account, type: inst.accountType }, permissions: inst.permissions }) : json(404, { message: 'Not Found' });
    }
    m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (m && method === 'POST') {
      const inst = this.installations.find((i) => i.id === Number(m![1]));
      if (!inst) return json(404, { message: 'Not Found' });
      const t = `ghs_${++this.mints}`;
      const expires = Date.now() + this.tokenTtlMs;
      this.minted.set(t, expires);
      return json(201, { token: t, expires_at: new Date(expires).toISOString(), permissions: inst.permissions });
    }
    json(404, { message: 'Not Found' });
  }

  private graphql(method: string, body: any, json: (s: number, b?: unknown) => void): void {
    const q: string = body.query ?? '';
    const v = body.variables ?? {};
    if (method !== 'POST') return json(404, { message: 'Not Found' });
    const injected = this.gqlErrors.shift();
    if (injected) return json(200, { data: injected.data, errors: injected.errors });
    if (/\bProjectItems\b/.test(q)) {
      if (v.login !== this.projectOwner || v.number !== this.projectNumber) return json(200, { data: { repositoryOwner: { projectV2: null } }, errors: [{ type: 'NOT_FOUND', path: ['repositoryOwner', 'projectV2'], message: `Could not resolve to a ProjectV2 with the number ${v.number}.` }] });
      const items: any[] = [...this.issues.filter((i) => i.itemId), ...this.extraItems];
      const start = v.cursor ? Number(Buffer.from(String(v.cursor), 'base64').toString('utf8')) : 0;
      const page = items.slice(start, start + this.pageSize);
      const end = start + page.length;
      const errors = page.flatMap((i, idx) => 'kind' in i || !i.inaccessible ? [] : [{
        type: 'FORBIDDEN', path: ['repositoryOwner', 'projectV2', 'items', 'nodes', idx, 'content'],
        message: `Resource not accessible by personal access token`,
      }]);
      return json(200, { ...(errors.length ? { errors } : {}), data: { repositoryOwner: { projectV2: {
        id: this.projectId,
        field: this.statusOptions === null ? null : { id: this.statusFieldId, name: 'Status', options: this.statusOptions.map((name) => ({ id: this.optionId(name), name })) },
        items: {
          pageInfo: { hasNextPage: end < items.length, endCursor: Buffer.from(String(end)).toString('base64') },
          nodes: page.map((i) => 'kind' in i ? this.extraNode(i) : this.itemNode(i)),
        },
      } } } });
    }
    if (/\bRepoLabels\b/.test(q)) {
      const repo = `${v.owner}/${v.name}`;
      if (this.unreadableRepos.has(repo)) return json(200, { data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'], message: `Could not resolve to a Repository with the name '${repo}'.` }] });
      const names = new Set([...(this.repoLabels.get(repo) ?? []), ...(this.labelInfo.get(repo)?.keys() ?? []), ...this.issues.filter((i) => i.repo === repo).flatMap((i) => i.labels)]);
      const all = [...names].map((name) => {
        const info = this.labelInfo.get(repo)?.get(name);
        return { name, color: info?.color ?? 'ededed', description: info?.description ?? null };
      });
      const start = v.cursor ? Number(Buffer.from(String(v.cursor), 'base64').toString('utf8')) : 0;
      const page = all.slice(start, start + this.labelPageSize);
      const end = start + page.length;
      return json(200, { data: { repository: { labels: {
        pageInfo: { hasNextPage: end < all.length, endCursor: Buffer.from(String(end)).toString('base64') }, nodes: page,
      } } } });
    }
    if (/\bIssueTimeline\b/.test(q)) {
      const issue = this.issue(`${v.owner}/${v.name}`, v.number);
      if (!issue) return json(200, { data: { repository: { issue: null } }, errors: [{ type: 'NOT_FOUND', path: ['repository', 'issue'], message: `Could not resolve to an Issue with the number ${v.number}.` }] });
      // like GitHub's last/before: the page ends where the cursor says (default: the newest end)
      const end = v.cursor ? Number(Buffer.from(String(v.cursor), 'base64').toString('utf8')) : issue.timeline.length;
      const start = Math.max(0, end - this.pageSize);
      const nodes = issue.timeline.slice(start, end);
      this.timelineQueries.push({ head: v.head, cursor: v.cursor ?? null });
      return json(200, { data: { repository: { issue: {
        number: issue.number, title: issue.title, state: issue.state === 'open' ? 'OPEN' : 'CLOSED',
        stateReason: issue.stateReason ?? null, createdAt: issue.createdAt ?? '2024-01-01T00:00:00Z',
        // the @include(if: $head) fields: only asked for on the first page
        ...(v.head === false ? {} : {
          body: issue.body,
          author: issue.author ? { login: issue.author } : null,
          assignees: { nodes: issue.assignees.map((login) => ({ login })) },
          labels: { nodes: issue.labels.map((name) => ({ name, color: issue.labelColors?.[name] ?? 'ededed' })) },
        }),
        timelineItems: { pageInfo: { hasPreviousPage: start > 0, startCursor: Buffer.from(String(start)).toString('base64') }, nodes },
      } } } });
    }
    if (/\bSetStatus\b/.test(q)) {
      const issue = this.issues.find((i) => i.itemId === v.item);
      const option = STATUS_OPTIONS.find((n) => this.optionId(n) === v.option);
      if (v.project !== this.projectId || v.field !== this.statusFieldId || !issue || !option) {
        return json(200, { data: null, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve project item, field or option' }] });
      }
      issue.status = option;
      issue.updatedAt = this.now();
      return json(200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: issue.itemId } } } });
    }
    json(200, { data: null, errors: [{ message: 'Unknown operation in fake' }] });
  }

  projectOwner = 'acme';
  projectNumber = 1;

  private optionId(name: string): string {
    return 'opt_' + name.toLowerCase().replace(/\W+/g, '_');
  }

  private itemNode(i: FakeIssue) {
    const fv = (field: string, name: string | null) => name === null ? [] : [{ __typename: 'ProjectV2ItemFieldSingleSelectValue', name, field: { name: field } }];
    if (i.inaccessible) return { id: i.itemId, updatedAt: i.updatedAt, fieldValues: { nodes: [] }, content: null };
    return {
      id: i.itemId,
      updatedAt: i.itemUpdatedAt ?? i.updatedAt,
      fieldValues: { nodes: [...fv('Status', i.status), ...fv('Priority', i.priority), ...fv('Size', i.size)] },
      content: {
        __typename: 'Issue', id: i.nodeId, number: i.number, title: i.title, body: i.body,
        state: i.state === 'open' ? 'OPEN' : 'CLOSED', createdAt: i.createdAt === null ? null : (i.createdAt ?? '2024-01-01T00:00:00Z'), updatedAt: i.updatedAt,
        url: `https://github.com/${i.repo}/issues/${i.number}`,
        repository: { nameWithOwner: i.repo },
        assignees: { nodes: i.assignees.map((login) => ({ login })) },
        labels: { nodes: i.labels.map((name) => ({ name })) },
        subIssuesSummary: { total: i.subIssues?.total ?? 0, completed: i.subIssues?.completed ?? 0 },
      },
    };
  }

  private extraNode(e: { itemId: string; kind: 'DraftIssue' | 'PullRequest' | null; updatedAt: string }) {
    return {
      id: e.itemId, updatedAt: e.updatedAt, fieldValues: { nodes: [] },
      content: e.kind === null ? null : { __typename: e.kind },
    };
  }

  private rest(method: string, path: string, body: any, json: (s: number, b?: unknown) => void): void {
    const notFound = () => json(404, { message: 'Not Found' });
    let m = path.match(/^\/repos\/([^/]+\/[^/]+)\/labels$/);
    if (m) {
      const set = this.repoLabels.get(m[1]) ?? new Set<string>();
      if (method === 'GET') return json(200, [...set].map((name) => ({ name })));
      if (method === 'POST') {
        if (set.has(body.name)) return json(422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] });
        set.add(body.name);
        this.repoLabels.set(m[1], set);
        this.setLabelColor(m[1], body.name, body.color ?? 'ededed');
      return json(201, { name: body.name, color: body.color });
      }
      return notFound();
    }
    m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/);
    if (m && method === 'PATCH') {
      const c = this.issues.filter((i) => i.repo === m![1]).flatMap((i) => i.comments).find((x) => x.id === Number(m![2]));
      if (!c) return notFound();
      c.body = body.body;
      return json(200, { id: c.id, body: c.body });
    }
    m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)(\/comments|\/labels|\/labels\/([^/]+))?$/);
    if (!m) return notFound();
    const issue = this.issue(m[1], Number(m[2]));
    if (!issue) return notFound();
    const sub = m[3] === undefined ? '' : m[3].startsWith('/labels/') ? '/labels/:name' : m[3];
    if (sub === '' && method === 'PATCH') {
      this.setIssue(issue.repo, issue.number, { ...(body.body !== undefined ? { body: body.body } : {}), ...(body.title !== undefined ? { title: body.title } : {}) });
      return json(200, { number: issue.number, body: issue.body, updated_at: issue.updatedAt });
    }
    if (sub === '/comments' && method === 'GET') {
      const q = new URL(this.lastUrl, 'http://x').searchParams;
      const per = Number(q.get('per_page') ?? 30), pg = Number(q.get('page') ?? 1);
      return json(200, issue.comments.slice((pg - 1) * per, pg * per).map((c) => ({ id: c.id, body: c.body, created_at: c.createdAt, user: { login: 'intercom-bot' } })));
    }
    if (sub === '/comments' && method === 'POST') {
      const c = { id: this.nextCommentId++, body: String(body.body), createdAt: this.now() };
      issue.comments.push(c);
      return json(201, { id: c.id, body: c.body, created_at: c.createdAt });
    }
    if (sub === '/labels' && method === 'POST') {
      for (const l of body.labels ?? []) {
        if (!issue.labels.includes(l)) issue.labels.push(l);
        // like GitHub: a label that does not exist yet is created (default color) when first put on an issue
        this.repoLabels.set(issue.repo, (this.repoLabels.get(issue.repo) ?? new Set<string>()).add(l));
      }
      return json(200, issue.labels.map((name) => ({ name })));
    }
    if (sub === '/labels/:name' && method === 'DELETE') {
      const name = decodeURIComponent(m[4]);
      if (!issue.labels.includes(name)) return json(404, { message: 'Label does not exist' });
      issue.labels = issue.labels.filter((l) => l !== name);
      return json(200, issue.labels.map((n) => ({ name: n })));
    }
    notFound();
  }

  addUser(token: string, login: string, opts: { member: boolean }): void {
    this.users.set(token, { login, member: opts.member });
  }

  addIssue(o: { repo: string; number: number; title: string; body: string; assignees: string[]; state?: 'open' | 'closed'; status?: string; priority?: string; size?: string }): FakeIssue {
    const n = this.nextNode++;
    const issue: FakeIssue = {
      repo: o.repo, number: o.number, nodeId: `I_kwDOAbCdEf${String(n).padStart(6, '0')}`, itemId: `PVTI_lADOAbCdEf4AAWxyzgAb${String(n).padStart(4, '0')}`,
      title: o.title, body: o.body, assignees: [...o.assignees], state: o.state ?? 'open',
      status: o.status ?? null, priority: o.priority ?? null, size: o.size ?? null,
      updatedAt: this.now(), comments: [], labels: [], timeline: [],
    };
    this.issues.push(issue);
    return issue;
  }

  /** Gives a label of a repo its colour (as GitHub returns it: six hex digits, any case) and description. */
  setLabelColor(repo: string, name: string, color: string, description: string | null = null): void {
    const m = this.labelInfo.get(repo) ?? new Map();
    m.set(name, { color, description });
    this.labelInfo.set(repo, m);
    this.repoLabels.set(repo, (this.repoLabels.get(repo) ?? new Set<string>()).add(name));
  }

  removeFromProject(repo: string, number: number): void {
    const i = this.issue(repo, number);
    if (i) i.itemId = null;
  }

  setIssue(repo: string, number: number, patch: Partial<Pick<FakeIssue, 'title' | 'body' | 'assignees' | 'state' | 'status' | 'priority' | 'size' | 'labels' | 'subIssues'>>): FakeIssue {
    const i = this.issue(repo, number);
    if (!i) throw new Error(`no issue ${repo}#${number}`);
    Object.assign(i, patch);
    i.updatedAt = this.now();
    return i;
  }

  issue(repo: string, number: number): FakeIssue | undefined {
    return this.issues.find((i) => i.repo === repo && i.number === number);
  }

  comments(repo: string, number: number): { id: number; body: string }[] {
    return this.issue(repo, number)?.comments ?? [];
  }

  labels(repo: string, number: number): string[] {
    return this.issue(repo, number)?.labels ?? [];
  }

  failNext(pathPrefix: string, status: number, headers: Record<string, string> = {}, message = 'Injected failure'): void {
    this.failures.push({ prefix: pathPrefix, status, headers, message });
  }

  /** Answer the next GraphQL request with HTTP 200 and this `errors` array (e.g. type RATE_LIMITED). */
  failNextGraphql(errors: unknown[], data: unknown = null): void {
    this.gqlErrors.push({ errors, data });
  }

  addExtraItem(kind: 'DraftIssue' | 'PullRequest' | null): void {
    this.extraItems.push({ itemId: `PVTI_extra${this.nextNode++}`, kind, updatedAt: this.now() });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((r) => { this.server.close(() => r()); this.server.closeAllConnections(); });
  }
}

/** Added to the clock the app reads for its issue cache: a test moves it forward to start with an empty cache. */
export const testClock = { offset: 0 };

export async function startTestApp(overrides: Partial<Config> = {}, deps: Omit<Deps, 'db'> = {}) {
  const github = new FakeGithub();
  await github.start();
  const config: Config = {
    ...loadConfig({ DATABASE_URL: TEST_DATABASE_URL, INTERCOM_GITHUB_ORG: 'acme', INTERCOM_GITHUB_API_URL: github.url }),
    ...overrides,
  };
  const db = createDb(config.databaseUrl);
  await db.migrate();
  await resetDb(db);
  const app = await buildApp(config, { now: () => Date.now() + testClock.offset, ...deps, db });
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    url,
    db,
    github,
    config,
    async close() {
      await app.close();
      await db.close();
      await github.close();
    },
  };
}

let cachedKeyPair: { privateKeyPem: string; publicKeyPem: string } | null = null;
/** RSA key pair for GitHub App tests, generated once per process. */
export function testKeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  if (!cachedKeyPair) {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    cachedKeyPair = {
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    };
  }
  return cachedKeyPair;
}
