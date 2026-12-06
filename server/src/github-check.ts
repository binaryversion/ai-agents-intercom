import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig, type Config } from './config.ts';
import { createGithub, NO_STATUS_FIELD } from './github.ts';
import { createTokenSource, type TokenSource } from './github-auth.ts';

export type CheckResult = { lines: string[]; problems: number };

const REQUIRED_STATUS = ['Backlog', 'Ready', 'In progress', 'In review', 'Done'];

/** Reports whether the configured credential can see the project and whether its Status field fits. Never throws on GitHub problems. */
export async function checkGithub(config: Config, fetchFn: typeof fetch, opts: { tokens?: TokenSource } = {}): Promise<CheckResult> {
  const sync = config.sync;
  if (!sync) throw new Error('checkGithub requires GitHub sync to be configured');
  const tokens = opts.tokens ?? createTokenSource(config, fetchFn);
  const lines: string[] = [];
  let problems = 0;
  const say = (l: string) => { lines.push(l); };
  const problem = (l: string) => { problems++; lines.push(`PROBLEM ${l}`); };
  const why = (e: unknown) => (e as Error).message;

  // 1. identity and 2. permissions / scopes
  if (tokens.mode === 'token') {
    try {
      const res = await fetchFn(`${config.githubApiUrl}/user`, {
        headers: {
          authorization: `Bearer ${await tokens.token()}`, accept: 'application/vnd.github+json',
          'user-agent': 'intercom-server', 'x-github-api-version': '2022-11-28',
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        problem(`identity: GET /user answered HTTP ${res.status}; check INTERCOM_GITHUB_BOT_TOKEN`);
        return { lines, problems };
      }
      const login = ((await res.json()) as { login?: string }).login;
      say(`identity: bot ${login ?? '(unknown)'}`);
      const header = res.headers.get('x-oauth-scopes');
      if (header === null) {
        say('note: the token reports no scopes (fine-grained token?); not checked');
      } else {
        const have = header.split(',').map((s) => s.trim()).filter(Boolean);
        for (const s of ['repo', 'project']) if (!have.includes(s)) problem(`token lacks scope ${s}`);
      }
    } catch (e) {
      problem(`identity: ${why(e)}`);
      return { lines, problems };
    }
  } else {
    try {
      const app = await tokens.app!();
      const inst = await tokens.installation!();
      say(`identity: app ${app.slug} (${app.name}), installation ${inst.id} on ${inst.account}`);
      const want: [string, string[]][] = [['issues', ['write']], ['metadata', ['read', 'write']]];
      if (inst.accountType === 'Organization') want.push(['organization_projects', ['write', 'admin']]);
      for (const [perm, ok] of want) {
        const got = inst.permissions[perm];
        if (!got || !ok.includes(got)) problem(`app permission ${perm} is ${got ?? 'missing'}, needs ${ok[0]}`);
      }
    } catch (e) {
      problem(why(e));
      return { lines, problems };
    }
  }

  // 3. project and 4. Status field
  const id = `${sync.projectOwner}/${sync.projectNumber}`;
  try {
    const f = await createGithub(config, fetchFn, { tokens }).statusField();
    say(`project: ${id} found`);
    const names = Object.keys(f.options);
    const missing = REQUIRED_STATUS.filter((n) => !names.includes(n));
    for (const n of missing) problem(`Status option missing: ${n}`);
    for (const n of names.filter((x) => !REQUIRED_STATUS.includes(x))) say(`note: extra Status option: ${n}`);
    if (missing.length === 0) say('status options: ok');
  } catch (e) {
    if (why(e) === NO_STATUS_FIELD) {
      say(`project: ${id} found`);
      problem('Status field missing');
    } else {
      problem(`project ${id} not found or not readable (${why(e)})`);
    }
  }
  return { lines, problems };
}

// direct run: node src/github-check.ts
const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) {
  try {
    const config = loadConfig(process.env);
    if (!config.sync) {
      console.log('GitHub sync is not configured');
      process.exit(1);
    }
    const r = await checkGithub(config, fetch);
    for (const l of r.lines) console.log(l);
    process.exit(r.problems > 0 ? 1 : 0);
  } catch (e) {
    console.error(`github check failed: ${(e as Error).message}`);
    process.exit(1);
  }
}
