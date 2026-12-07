import { randomUUID } from 'node:crypto';
import type { Db } from './db.ts';
import type { Github, GhError } from './github.ts';
import { HttpError, type Auth } from './http.ts';
import { setComment, outboxDoneListeners } from './outbox.ts';

/** How long one issue read from GitHub is served from memory. */
export const ISSUE_CACHE_MS = 60_000;
const PAGE = 100;
const MAX_ITEMS = 300;
const MAX_COMMENT = 65_000;
const MAX_CLIENT_ID = 100;

export type TimelineEntry = { kind: string; actor: string | null; at: string; [field: string]: unknown };
export type IssueView = {
  number: number; repo: string; title: string; state: 'open' | 'closed'; stateReason: string | null;
  author: string | null; createdAt: string; body: string; assignees: string[]; labels: { name: string; color: string }[];
  timeline: TimelineEntry[]; truncated: boolean;
};

const SUBJECT = `__typename ... on Issue { number title url repository { nameWithOwner } } ... on PullRequest { number title url repository { nameWithOwner } }`;
const ASSIGNEE = `assignee { ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Organization { login } }`;

const QUERY = `query IssueTimeline($owner: String!, $name: String!, $number: Int!, $cursor: String, $head: Boolean!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number title body state stateReason createdAt
      author @include(if: $head) { login }
      assignees(first: 20) @include(if: $head) { nodes { login } }
      labels(first: 50) @include(if: $head) { nodes { name color } }
      timelineItems(last: ${PAGE}, before: $cursor, itemTypes: [ISSUE_COMMENT, CLOSED_EVENT, REOPENED_EVENT, LABELED_EVENT, UNLABELED_EVENT,
          ASSIGNED_EVENT, UNASSIGNED_EVENT, RENAMED_TITLE_EVENT, CROSS_REFERENCED_EVENT, REFERENCED_EVENT, CONNECTED_EVENT,
          PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          __typename
          ... on IssueComment { createdAt body author { login } }
          ... on ClosedEvent { createdAt stateReason actor { login } }
          ... on ReopenedEvent { createdAt actor { login } }
          ... on LabeledEvent { createdAt actor { login } label { name color } }
          ... on UnlabeledEvent { createdAt actor { login } label { name color } }
          ... on AssignedEvent { createdAt actor { login } ${ASSIGNEE} }
          ... on UnassignedEvent { createdAt actor { login } ${ASSIGNEE} }
          ... on RenamedTitleEvent { createdAt actor { login } previousTitle currentTitle }
          ... on CrossReferencedEvent { createdAt actor { login } source { ${SUBJECT} } }
          ... on ReferencedEvent { createdAt actor { login } commit { abbreviatedOid messageHeadline url repository { nameWithOwner } } }
          ... on ConnectedEvent { createdAt actor { login } subject { ${SUBJECT} } }
          ... on ProjectV2ItemStatusChangedEvent { createdAt actor { login } previousStatus status }
        }
      }
    }
  }
}`;

type Page = { repository: null | { issue: null | any } };

const ref = (s: any) => s && s.number != null
  ? { number: s.number, title: s.title ?? '', url: s.url ?? null, repo: s.repository?.nameWithOwner ?? null, type: s.__typename === 'PullRequest' ? 'pull' : 'issue' }
  : null;
const lower = (v: unknown) => (v ? String(v).toLowerCase() : null);

/** One GraphQL timeline node as a `{kind, actor, at, ...}` entry; null for a type this view does not show. */
export function timelineEntry(n: any): TimelineEntry | null {
  const base = { actor: n.actor?.login ?? null, at: String(n.createdAt) };
  const label = { name: n.label?.name ?? '', color: n.label?.color ?? 'ededed' };
  switch (n.__typename) {
    case 'IssueComment': return { kind: 'comment', actor: n.author?.login ?? null, at: base.at, body: n.body ?? '' };
    case 'ClosedEvent': return { kind: 'closed', ...base, stateReason: lower(n.stateReason) };
    case 'ReopenedEvent': return { kind: 'reopened', ...base };
    case 'LabeledEvent': return { kind: 'labeled', ...base, label };
    case 'UnlabeledEvent': return { kind: 'unlabeled', ...base, label };
    case 'AssignedEvent': return { kind: 'assigned', ...base, assignee: n.assignee?.login ?? null };
    case 'UnassignedEvent': return { kind: 'unassigned', ...base, assignee: n.assignee?.login ?? null };
    case 'RenamedTitleEvent': return { kind: 'renamed', ...base, from: n.previousTitle ?? '', to: n.currentTitle ?? '' };
    case 'CrossReferencedEvent': return { kind: 'cross_referenced', ...base, source: ref(n.source) };
    case 'ReferencedEvent': return {
      kind: 'referenced', ...base,
      commit: n.commit ? { oid: n.commit.abbreviatedOid, message: n.commit.messageHeadline ?? '', url: n.commit.url ?? null, repo: n.commit.repository?.nameWithOwner ?? null } : null,
    };
    case 'ConnectedEvent': return { kind: 'connected', ...base, subject: ref(n.subject) };
    case 'ProjectV2ItemStatusChangedEvent': return { kind: 'status_changed', ...base, from: n.previousStatus ?? null, to: n.status ?? null };
    default: return null;
  }
}

async function fetchIssue(gh: Github, repo: string, number: number): Promise<IssueView> {
  const [owner, name] = repo.split('/');
  // newest first: the newest MAX_ITEMS entries are kept, and `truncated` says older ones exist on GitHub
  let items: TimelineEntry[] = [];
  let head: any = null;
  let cursor: string | null = null;
  let more = false;
  for (;;) {
    const data: Page = await gh.graphql<Page>('IssueTimeline', QUERY, { owner, name, number, cursor, head: head === null });
    const issue = data?.repository?.issue;
    if (!issue) throw new HttpError(404, 'not_found', `GitHub has no issue ${repo}#${number}`);
    head ??= issue;
    const page: TimelineEntry[] = [];
    for (const n of issue.timelineItems.nodes ?? []) {
      const e = n ? timelineEntry(n) : null;
      if (e) page.push(e);
    }
    items = [...page, ...items];
    more = Boolean(issue.timelineItems.pageInfo.hasPreviousPage);
    if (!more || items.length >= MAX_ITEMS) break;
    cursor = issue.timelineItems.pageInfo.startCursor;
  }
  items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)); // stable: same-second events keep GitHub's order
  return {
    number: head.number, repo, title: head.title, state: head.state === 'CLOSED' ? 'closed' : 'open',
    stateReason: lower(head.stateReason),
    author: head.author?.login ?? null, createdAt: String(head.createdAt), body: head.body ?? '',
    assignees: (head.assignees?.nodes ?? []).map((a: any) => a.login),
    labels: (head.labels?.nodes ?? []).map((l: any) => ({ name: l.name, color: l.color })),
    timeline: items.slice(-MAX_ITEMS), truncated: more || items.length > MAX_ITEMS,
  };
}

/** GitHub failures as the API answers them: a rate limit or outage is 503 (retry later), a missing issue 404, anything else GitHub refused 502. */
export function ghHttpError(e: unknown): unknown {
  const g = e as Partial<GhError>;
  if (e instanceof HttpError || (g.kind !== 'retry' && g.kind !== 'fatal')) return e;
  if (g.kind === 'retry') return new HttpError(503, 'github_unavailable', `${(e as Error).message}; try again shortly`);
  if (g.status === 404 || /Could not resolve to/.test((e as Error).message)) return new HttpError(404, 'not_found', (e as Error).message);
  return new HttpError(502, 'github_error', (e as Error).message);
}

/** The issue behind `task`, if `auth` may see its card on their board (assignee, not archived). 404 for unknown, archived or non-issue tasks, 403 for someone else's. */
async function visibleTask(db: Db, auth: Auth, task: string): Promise<{ repo: string; number: number }> {
  if (auth.kind !== 'person') throw new HttpError(403, 'forbidden', 'only people can read issues');
  const row = (await db.query(
    'SELECT t.repo, t.issue_number, t.assignees, c.col FROM cards c JOIN tasks t ON t.id = c.task WHERE c.task = $1', [task],
  )).rows[0];
  if (!row || row.col === 'archived' || !row.repo || !row.issue_number) throw new HttpError(404, 'not_found', `no card for ${task}`);
  if (!(row.assignees as string[]).some((a) => a.toLowerCase() === auth.login.toLowerCase())) {
    throw new HttpError(403, 'forbidden', `${auth.login} is not assigned to ${task}`);
  }
  return { repo: row.repo, number: row.issue_number };
}

export type IssueReader = {
  read(auth: Auth, task: string): Promise<IssueView>;
  comment(auth: Auth, task: string, body: unknown, clientId?: unknown): Promise<{ queued: true }>;
  dispose(): void;
};

/** `getGh` returns null when GitHub is not configured, so every call is a 409 sync_off. `now` is injectable for tests. */
export function createIssueReader(db: Db, getGh: () => Github | null, now: () => number = Date.now): IssueReader {
  const cache = new Map<string, { at: number; value: Promise<IssueView> }>();
  const need = () => {
    const gh = getGh();
    if (!gh) throw new HttpError(409, 'sync_off', 'GitHub sync is not configured on this server');
    return gh;
  };
  // a comment the outbox just posted makes the cached read stale: the next read goes to GitHub
  const onDone = (task: string, op: string) => { if (op === 'comment_upsert') cache.delete(task); };
  outboxDoneListeners.add(onDone);
  return {
    dispose() { outboxDoneListeners.delete(onDone); },
    async read(auth, task) {
      const g = need();
      const { repo, number } = await visibleTask(db, auth, task);
      const key = `${repo}#${number}`;
      const hit = cache.get(key);
      if (hit && now() - hit.at < ISSUE_CACHE_MS) return hit.value;
      // mapped once, before it is shared: every reader of this promise gets the same HttpError
      const value = fetchIssue(g, repo, number).catch((e) => { throw ghHttpError(e); });
      cache.set(key, { at: now(), value });
      value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); }); // failures are not cached
      return value;
    },
    async comment(auth, task, body, clientId) {
      need();
      if (typeof body !== 'string' || !body.trim()) throw new HttpError(400, 'bad_request', 'body is required');
      if (clientId !== undefined && (typeof clientId !== 'string' || !clientId || clientId.length > MAX_CLIENT_ID)) throw new HttpError(400, 'bad_request', 'clientId must be a short string');
      const { repo, number } = await visibleTask(db, auth, task);
      // The worker finds its own comment by a hidden `<!-- intercom:... -->` marker: user text must not be able to
      // carry one, however it is split or nested, so every `<!--` is written as an entity (one pass, nothing to bypass).
      const text = body.replace(/<!--/g, '&lt;!--').trim();
      // checked after escaping: the escape adds 3 characters per `<!--`, and GitHub refuses comments over 65,536
      if (text.length > MAX_COMMENT) throw new HttpError(400, 'bad_request', `body is longer than ${MAX_COMMENT} characters`);
      // one key per clientId: a retried request edits the same queued comment instead of adding another
      const key = `comment:${task}:${auth.login}:${clientId ?? randomUUID()}`;
      await db.tx((c) => setComment(c, task, key, `**${auth.login} (via intercom)**\n\n${text}`));
      cache.delete(`${repo}#${number}`);
      return { queued: true };
    },
  };
}
