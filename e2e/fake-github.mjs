// Stand-in for the GitHub API used by the e2e stack. Token gh-<login> is <login>; the sync credential is an App installation token.
// Serves what the server's GitHub client uses (same shapes as server/test/helpers.ts FakeGithub): the project's
// GraphQL ProjectItems and SetStatus, and the REST label, comment and issue routes. State is in memory.
// App mode as in FakeGithub: GET /app, GET /orgs|users/:owner/installation, POST /app/installations/:id/access_tokens, with the
// App JWT verified against the public key in /keys/public.pem; installation tokens (ghs_N, 1 h) are accepted on /graphql and /repos.
// Control routes (no auth): POST /_test/issues, GET /_test/issues/:owner/:repo/:number.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createPublicKey, verify } from 'node:crypto';

const USERS = { 'gh-ana': 'ana', 'gh-bob': 'bob' };
const APP = { id: '12345', slug: 'acme-intercom', name: 'Acme Intercom' };
const INSTALLATION = { id: 777, account: 'acme', type: 'Organization', permissions: { issues: 'write', metadata: 'read', organization_projects: 'write' } };
const APP_PUBLIC_KEY = createPublicKey(readFileSync(process.env.APP_PUBLIC_KEY_FILE ?? '/keys/public.pem', 'utf8'));
const minted = new Map(); // installation token -> expiry (ms)
let mints = 0;
const PROJECT_OWNER = 'acme';
const PROJECT_NUMBER = 1;
const PROJECT_ID = 'PVT_kwDOAbCdEf4AAWxy';
const STATUS_FIELD_ID = 'PVTSSF_lADOAbCdEf4AAWxyzgAbCdE';
const STATUS_OPTIONS = ['Backlog', 'Ready', 'In progress', 'In review', 'Done'];
const optionId = (name) => 'opt_' + name.toLowerCase().replace(/\W+/g, '_');

const issues = [];
const repoLabels = new Map();
let lastTime = 0;
let nextCommentId = 1_700_000_001;
let nextNode = 1;
const now = () => { lastTime = Math.max(Date.now(), lastTime + 1); return new Date(lastTime).toISOString(); };
const find = (repo, number) => issues.find((i) => i.repo === repo && i.number === number);

function itemNode(i) {
  const fv = (field, name) => (name === null ? [] : [{ __typename: 'ProjectV2ItemFieldSingleSelectValue', name, field: { name: field } }]);
  return {
    id: i.itemId, updatedAt: i.updatedAt,
    fieldValues: { nodes: [...fv('Status', i.status), ...fv('Priority', i.priority), ...fv('Size', i.size)] },
    content: {
      __typename: 'Issue', id: i.nodeId, number: i.number, title: i.title, body: i.body,
      state: i.state === 'open' ? 'OPEN' : 'CLOSED', createdAt: i.createdAt ?? '2024-01-01T00:00:00Z', updatedAt: i.updatedAt,
      url: `https://github.com/${i.repo}/issues/${i.number}`,
      repository: { nameWithOwner: i.repo },
      assignees: { nodes: i.assignees.map((login) => ({ login })) },
      labels: { nodes: (i.labels ?? []).map((name) => ({ name })) },
      subIssuesSummary: { total: i.subIssues?.total ?? 0, completed: i.subIssues?.completed ?? 0 },
    },
  };
}

function jwtValid(token) {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    if (!verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), APP_PUBLIC_KEY, Buffer.from(parts[2], 'base64url'))) return false;
    const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    return c.iss === APP.id && c.iat <= now && c.exp > now && c.exp - c.iat <= 600;
  } catch { return false; }
}

function appEndpoint(method, path, token, json) {
  if (!jwtValid(token)) return json(401, { message: 'A JSON web token could not be decoded' });
  const inst = () => ({ id: INSTALLATION.id, account: { login: INSTALLATION.account, type: INSTALLATION.type }, permissions: INSTALLATION.permissions });
  if (path === '/app' && method === 'GET') return json(200, { id: Number(APP.id), slug: APP.slug, name: APP.name });
  let m = path.match(/^\/(orgs|users)\/([^/]+)\/installation$/);
  if (m && method === 'GET') return m[2] === INSTALLATION.account && (m[1] === 'users' || INSTALLATION.type === 'Organization') ? json(200, inst()) : json(404, { message: 'Not Found' });
  m = path.match(/^\/app\/installations\/(\d+)$/);
  if (m && method === 'GET') return Number(m[1]) === INSTALLATION.id ? json(200, inst()) : json(404, { message: 'Not Found' });
  m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
  if (m && method === 'POST') {
    if (Number(m[1]) !== INSTALLATION.id) return json(404, { message: 'Not Found' });
    const t = `ghs_${++mints}`;
    const expires = Date.now() + 3_600_000;
    minted.set(t, expires);
    return json(201, { token: t, expires_at: new Date(expires).toISOString(), permissions: INSTALLATION.permissions });
  }
  json(404, { message: 'Not Found' });
}

function graphql(body, json) {
  const q = body.query ?? '';
  const v = body.variables ?? {};
  if (/\bProjectItems\b/.test(q)) {
    if (v.login !== PROJECT_OWNER || v.number !== PROJECT_NUMBER) {
      return json(200, { data: { repositoryOwner: { projectV2: null } }, errors: [{ type: 'NOT_FOUND', path: ['repositoryOwner', 'projectV2'], message: 'Could not resolve to a ProjectV2' }] });
    }
    const start = v.cursor ? Number(Buffer.from(String(v.cursor), 'base64').toString('utf8')) : 0;
    const page = issues.slice(start, start + 100);
    const end = start + page.length;
    return json(200, { data: { repositoryOwner: { projectV2: {
      id: PROJECT_ID,
      field: { id: STATUS_FIELD_ID, name: 'Status', options: STATUS_OPTIONS.map((name) => ({ id: optionId(name), name })) },
      items: {
        pageInfo: { hasNextPage: end < issues.length, endCursor: Buffer.from(String(end)).toString('base64') },
        nodes: page.map(itemNode),
      },
    } } } });
  }
  if (/\bRepoLabels\b/.test(q)) {
    const repo = `${v.owner}/${v.name}`;
    const names = new Set([...(repoLabels.get(repo) ?? []), ...issues.filter((i) => i.repo === repo).flatMap((i) => i.labels ?? [])]);
    return json(200, { data: { repository: { labels: { nodes: [...names].map((name) => ({ name, color: 'ededed', description: null })) } } } });
  }
  if (/\bSetStatus\b/.test(q)) {
    const issue = issues.find((i) => i.itemId === v.item);
    const option = STATUS_OPTIONS.find((n) => optionId(n) === v.option);
    if (v.project !== PROJECT_ID || v.field !== STATUS_FIELD_ID || !issue || !option) {
      return json(200, { data: null, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve project item, field or option' }] });
    }
    issue.status = option;
    issue.updatedAt = now();
    return json(200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: issue.itemId } } } });
  }
  json(200, { data: null, errors: [{ message: 'Unknown operation in fake' }] });
}

function rest(method, url, body, json) {
  const path = url.pathname;
  const notFound = () => json(404, { message: 'Not Found' });
  let m = path.match(/^\/repos\/([^/]+\/[^/]+)\/labels$/);
  if (m) {
    const set = repoLabels.get(m[1]) ?? new Set();
    if (method === 'GET') return json(200, [...set].map((name) => ({ name })));
    if (method === 'POST') {
      if (set.has(body.name)) return json(422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] });
      set.add(body.name);
      repoLabels.set(m[1], set);
      return json(201, { name: body.name, color: body.color });
    }
    return notFound();
  }
  m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/);
  if (m && method === 'PATCH') {
    const c = issues.filter((i) => i.repo === m[1]).flatMap((i) => i.comments).find((x) => x.id === Number(m[2]));
    if (!c) return notFound();
    c.body = body.body;
    return json(200, { id: c.id, body: c.body });
  }
  m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)(\/comments|\/labels|\/labels\/([^/]+))?$/);
  if (!m) return notFound();
  const issue = find(m[1], Number(m[2]));
  if (!issue) return notFound();
  const sub = m[3] === undefined ? '' : m[3].startsWith('/labels/') ? '/labels/:name' : m[3];
  if (sub === '' && method === 'PATCH') {
    if (body.body !== undefined) issue.body = body.body;
    if (body.title !== undefined) issue.title = body.title;
    issue.updatedAt = now();
    return json(200, { number: issue.number, body: issue.body, updated_at: issue.updatedAt });
  }
  if (sub === '/comments' && method === 'GET') {
    const per = Number(url.searchParams.get('per_page') ?? 30), pg = Number(url.searchParams.get('page') ?? 1);
    return json(200, issue.comments.slice((pg - 1) * per, pg * per).map((c) => ({ id: c.id, body: c.body, created_at: c.createdAt, user: { login: 'intercom-bot' } })));
  }
  if (sub === '/comments' && method === 'POST') {
    const c = { id: nextCommentId++, body: String(body.body), createdAt: now() };
    issue.comments.push(c);
    return json(201, { id: c.id, body: c.body, created_at: c.createdAt });
  }
  if (sub === '/labels' && method === 'POST') {
    for (const l of body.labels ?? []) if (!issue.labels.includes(l)) issue.labels.push(l);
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

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const json = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? undefined : JSON.stringify(body));
    const url = new URL(req.url ?? '/', 'http://x');
    const method = req.method ?? 'GET';
    const path = url.pathname;
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { return json(400, { message: 'Problems parsing JSON' }); }

    if (path === '/_test/issues' && method === 'POST') {
      const n = nextNode++;
      const issue = {
        repo: body.repo, number: body.number, nodeId: `I_kwDOAbCdEf${String(n).padStart(6, '0')}`,
        itemId: `PVTI_lADOAbCdEf4AAWxyzgAb${String(n).padStart(4, '0')}`,
        title: body.title, body: body.body ?? '', assignees: body.assignees ?? [], state: 'open',
        status: body.status ?? null, priority: null, size: null, createdAt: body.createdAt ?? now(), updatedAt: now(), comments: [], labels: [], subIssues: body.subIssues,
      };
      issues.push(issue);
      return json(201, { number: issue.number });
    }
    const t = path.match(/^\/_test\/issues\/([^/]+\/[^/]+)\/(\d+)$/);
    if (t && method === 'GET') {
      const i = find(t[1], Number(t[2]));
      return i ? json(200, { status: i.status, state: i.state, labels: i.labels, comments: i.comments.map((c) => c.body) }) : json(404, { message: 'Not Found' });
    }

    const token = (req.headers.authorization ?? '').replace(/^(Bearer|token) /i, '');
    const login = USERS[token];
    if (path === '/app' || path.startsWith('/app/') || /^\/(orgs|users)\/[^/]+\/installation$/.test(path)) return appEndpoint(method, path, token, json);
    if (path === '/user') return login ? json(200, { login }) : json(401, { message: 'Bad credentials' });
    if (path === '/graphql' || path.startsWith('/repos/')) {
      if (!((minted.get(token) ?? 0) > Date.now())) return json(401, { message: 'Bad credentials' });
      return path === '/graphql' && method === 'POST' ? graphql(body, json) : rest(method, url, body, json);
    }
    json(404, { message: 'Not Found' });
  });
}).listen(8080, () => console.log('fake github on :8080'));
