import type { Config } from './config.ts';
import { createTokenSource, type TokenSource } from './github-auth.ts';

/** `credential`: the GitHub App credential or installation is at fault (not the call), so queued work should wait, not fail. */
export type GhError = Error & { kind: 'retry' | 'fatal'; status: number; retryAfterMs: number | null; credential?: true };

/** Message of the error statusField() throws when the project has no Status field; github-check matches on it. */
export const NO_STATUS_FIELD = 'GitHub project has no Status field';

export type ProjectItem = {
  itemId: string; projectId: string; issueNodeId: string; repo: string; number: number; title: string; body: string;
  url: string; state: 'open' | 'closed'; assignees: string[]; status: string | null; priority: string | null; size: string | null;
  updatedAt: string; createdAt: string | null; labels: string[];
  /** subIssuesSummary: how many sub-issues, how many completed (0/0 when none). */
  subTotal: number; subDone: number;
};

export type RepoLabel = { name: string; color: string; description: string | null };

export type Github = {
  graphql<T>(operationName: string, query: string, variables: object): Promise<T>;
  rest<T>(method: string, path: string, body?: object): Promise<T>;
  projectItems(): Promise<ProjectItem[]>;
  /** The labels of a repo (first 100) with their colours; throws like graphql() when the repo is not readable. */
  repoLabels(repo: string): Promise<RepoLabel[]>;
  statusField(): Promise<{ projectId: string; fieldId: string; options: Record<string, string> }>;
};

export function ghError(kind: 'retry' | 'fatal', status: number, message: string, retryAfterMs: number | null = null): GhError {
  return Object.assign(new Error(message), { kind, status, retryAfterMs });
}

function retryAfter(h: Headers): number | null {
  const ra = h.get('retry-after');
  if (ra !== null && Number.isFinite(Number(ra))) return Math.max(0, Number(ra) * 1000);
  const reset = h.get('x-ratelimit-reset');
  if (h.get('x-ratelimit-remaining') === '0' && reset !== null && Number.isFinite(Number(reset))) {
    return Math.max(0, Number(reset) * 1000 - Date.now());
  }
  return null;
}

export function classify(res: Response, what: string, detail: string): GhError {
  const msg = `GitHub ${what}: HTTP ${res.status}${detail ? ` ${detail}` : ''}`;
  // secondary rate limits may come with neither header; their message says so
  const limited = res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after') || /rate limit/i.test(detail);
  if (res.status >= 500) return ghError('retry', res.status, msg, retryAfter(res.headers));
  if (res.status === 429 || (res.status === 403 && limited)) return ghError('retry', res.status, msg, retryAfter(res.headers));
  return ghError('fatal', res.status, msg);
}

const ITEMS_QUERY = `query ProjectItems($login: String!, $number: Int!, $cursor: String) {
  repositoryOwner(login: $login) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        id
        field(name: "Status") { ... on ProjectV2SingleSelectField { id name options { id name } } }
        items(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            updatedAt
            fieldValues(first: 50) {
              nodes {
                __typename
                ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } }
              }
            }
            content {
              __typename
              ... on Issue {
                id number title body state createdAt updatedAt url
                repository { nameWithOwner }
                assignees(first: 20) { nodes { login } }
                labels(first: 50) { nodes { name } }
                subIssuesSummary { total completed }
              }
            }
          }
        }
      }
    }
  }
}`;

/** The most labels of one repo that are read (5 pages of 100). */
const MAX_REPO_LABELS = 500;

const LABELS_QUERY = `query RepoLabels($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    labels(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { name color description } }
  }
}`;

type ItemsPage = {
  repositoryOwner: null | { projectV2: null | {
    id: string;
    field: null | { id: string; name: string; options: { id: string; name: string }[] };
    items: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: any[] };
  } };
};

export function createGithub(config: Config, fetchFn: typeof fetch, opts: { timeoutMs?: number; tokens?: TokenSource } = {}): Github {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const sync = config.sync;
  if (!sync) throw new Error('createGithub requires GitHub sync to be configured');
  const tokens = opts.tokens ?? createTokenSource(config, fetchFn, { timeoutMs });
  const base = config.githubApiUrl;
  let statusCache: { projectId: string; fieldId: string; options: Record<string, string> } | null = null;

  async function call(what: string, method: string, url: string, body: object | undefined): Promise<unknown> {
    const token = await tokens.token();
    try {
      return await send(what, method, url, body, token);
    } catch (e) {
      // App mode: an installation token GitHub no longer accepts is replaced once; bot mode never retries
      if (tokens.mode !== 'app' || (e as GhError).status !== 401) throw e;
      tokens.invalidate(token);
      return await send(what, method, url, body, await tokens.token());
    }
  }

  async function send(what: string, method: string, url: string, body: object | undefined, token: string): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchFn(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'intercom-server',
          'x-github-api-version': '2022-11-28',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw ghError('retry', 0, `GitHub ${what}: network error: ${(e as Error).message}`);
    }
    let text: string;
    try { text = await res.text(); } catch (e) {
      throw ghError('retry', 0, `GitHub ${what}: network error reading response: ${(e as Error).message}`);
    }
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    if (!res.ok) throw classify(res, what, typeof json?.message === 'string' ? json.message : '');
    if (text && json === undefined) throw ghError('fatal', res.status, `GitHub ${what}: response is not JSON`);
    return json;
  }

  type GqlError = { type?: string; message?: string; path?: unknown[] };

  /** Throws on errors, except those `tolerate` accepts when data came back (partial success). */
  async function exec<T>(operationName: string, query: string, variables: object, tolerate: (e: GqlError) => boolean): Promise<T> {
    const json: any = await call(`graphql ${operationName}`, 'POST', `${base}/graphql`, { query, variables });
    const errs: GqlError[] = Array.isArray(json?.errors) ? json.errors : [];
    if (errs.length > 0) {
      // a typeless error counts as transient unless the caller tolerates it (an item whose content the bot cannot read)
      const transient = errs.some((e) => e.type === 'RATE_LIMITED' || e.type === 'INTERNAL' || (e.type === undefined && !tolerate(e)));
      if (transient || json.data == null || !errs.every(tolerate)) {
        const msg = `GitHub graphql ${operationName}: ${errs.map((e) => e.message ?? e.type ?? 'error').join('; ')}`;
        throw ghError(transient ? 'retry' : 'fatal', 200, msg);
      }
    }
    return json?.data as T;
  }

  const graphql = <T>(operationName: string, query: string, variables: object) => exec<T>(operationName, query, variables, () => false);

  /** An empty response body (HTTP 204, e.g. some DELETEs) comes back as `undefined`, whatever `T` says. */
  async function rest<T>(method: string, path: string, body?: object): Promise<T> {
    return (await call(`${method} ${path}`, method, `${base}${path}`, body)) as T;
  }

  function remember(p: NonNullable<NonNullable<ItemsPage['repositoryOwner']>['projectV2']>) {
    // refreshed on every poll, so options an admin adds or renames in the project are picked up without a restart
    if (p.field) {
      statusCache = { projectId: p.id, fieldId: p.field.id, options: Object.fromEntries(p.field.options.map((o) => [o.name, o.id])) };
    }
  }

  async function page(cursor: string | null) {
    // An item whose issue the bot cannot read comes back as content null plus an error under that content.
    const inaccessible = (e: GqlError) => Array.isArray(e.path) && e.path.includes('items') && e.path[e.path.length - 1] === 'content';
    const data = await exec<ItemsPage>('ProjectItems', ITEMS_QUERY, { login: sync!.projectOwner, number: sync!.projectNumber, cursor }, inaccessible);
    const p = data?.repositoryOwner?.projectV2;
    if (!p) throw ghError('fatal', 200, `GitHub project ${sync!.projectOwner}/${sync!.projectNumber} not found`);
    remember(p);
    return p;
  }

  async function projectItems(): Promise<ProjectItem[]> {
    const out: ProjectItem[] = [];
    let cursor: string | null = null;
    for (;;) {
      const p = await page(cursor);
      for (const n of p.items.nodes) {
        const c = n?.content;
        if (c?.__typename !== 'Issue') continue;
        const field = (name: string): string | null =>
          n.fieldValues?.nodes?.find((v: any) => v?.__typename === 'ProjectV2ItemFieldSingleSelectValue' && v.field?.name === name)?.name ?? null;
        const itemAt = String(n.updatedAt), issueAt = String(c.updatedAt);
        out.push({
          itemId: n.id, projectId: p.id, issueNodeId: c.id, repo: c.repository.nameWithOwner, number: c.number,
          title: c.title, body: c.body ?? '', url: c.url, state: c.state === 'CLOSED' ? 'closed' : 'open',
          assignees: (c.assignees?.nodes ?? []).map((a: any) => a.login),
          status: field('Status'), priority: field('Priority'), size: field('Size'),
          // only the first 50 labels of an issue are read; an issue with more shows those 50
          labels: (c.labels?.nodes ?? []).filter((l: any) => typeof l?.name === 'string').map((l: any) => l.name as string).sort(),
          subTotal: Number(c.subIssuesSummary?.total) || 0, subDone: Number(c.subIssuesSummary?.completed) || 0,
          createdAt: typeof c.createdAt === 'string' ? c.createdAt : null,
          updatedAt: Date.parse(itemAt) >= Date.parse(issueAt) ? itemAt : issueAt,
        });
      }
      if (!p.items.pageInfo.hasNextPage) return out;
      cursor = p.items.pageInfo.endCursor;
    }
  }

  async function repoLabels(repo: string): Promise<RepoLabel[]> {
    const [owner, name] = repo.split('/');
    const out: RepoLabel[] = [];
    let cursor: string | null = null;
    while (out.length < MAX_REPO_LABELS) {
      const data: { repository: null | { labels: { pageInfo?: { hasNextPage: boolean; endCursor: string | null }; nodes: any[] } } } =
        await graphql('RepoLabels', LABELS_QUERY, { owner, name, cursor });
      if (!data?.repository) throw ghError('fatal', 200, `GitHub repository ${repo} not found`);
      const l = data.repository.labels;
      for (const n of l?.nodes ?? []) {
        if (typeof n?.name !== 'string') continue;
        out.push({
          name: n.name,
          color: typeof n.color === 'string' && /^[0-9a-f]{6}$/i.test(n.color) ? n.color.toLowerCase() : 'ededed',
          description: typeof n.description === 'string' ? n.description : null,
        });
      }
      if (!l?.pageInfo?.hasNextPage) break;
      cursor = l.pageInfo.endCursor;
    }
    return out.slice(0, MAX_REPO_LABELS);
  }

  async function statusField() {
    if (!statusCache) {
      await page(null);
      if (!statusCache) throw ghError('fatal', 200, NO_STATUS_FIELD);
    }
    return statusCache;
  }

  return { graphql, rest, projectItems, repoLabels, statusField };
}
