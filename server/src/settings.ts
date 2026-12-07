import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db.ts';
import type { Queryable } from './tasks.ts';
import { HttpError } from './http.ts';

/** The longest value a setting may hold, in characters. */
export const SETTING_MAX = 20_000;

/** Today's built-in Codex first prompt, as a template. */
const CODEX_START = 'Work on GitHub issue {repo}#{number}: {title}.\n\n{body}\n\nDone target: {target}. '
  + 'You are registered with intercom on {repo}#{number}; use intercom status for progress, intercom ask when you need a person, '
  + 'intercom done when the target is reached. '
  + 'Write intercom status as three short lines: "◎ <goal>", "✓ <what is done>", "→ <next step>".';

/** The known keys and their defaults. A key without a row in `settings` has its default. */
export const DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  'start_prompt.claude-code': '/factory-lead {issues}',
  'start_prompt.codex': CODEX_START,
  maestro_prompt: fs.readFileSync(path.join(import.meta.dirname, 'maestro-default.md'), 'utf8'),
});

/** changes: how many writes (set or reset) the key's history holds. */
export type Setting = { value: string; default: string; isDefault: boolean; updatedBy: string | null; updatedAt: string | null; changes: number };
export type HistoryEntry = { action: 'set' | 'reset'; value: string | null; by: string; at: string };

const entry = (key: string, row: any, changes: number): Setting => row
  ? { value: row.value, default: DEFAULTS[key], isDefault: false, updatedBy: row.updated_by, updatedAt: new Date(row.updated_at).toISOString(), changes }
  : { value: DEFAULTS[key], default: DEFAULTS[key], isDefault: true, updatedBy: null, updatedAt: null, changes };

async function changeCounts(c: Queryable, key?: string): Promise<Map<string, number>> {
  const r = key
    ? await c.query('SELECT key, count(*)::int AS n FROM settings_history WHERE key = $1 GROUP BY key', [key])
    : await c.query('SELECT key, count(*)::int AS n FROM settings_history GROUP BY key');
  return new Map(r.rows.map((x) => [x.key, x.n]));
}

export async function readSettings(c: Queryable): Promise<Record<string, Setting>> {
  const rows = new Map((await c.query('SELECT key, value, updated_by, updated_at FROM settings')).rows.map((r) => [r.key, r]));
  const counts = await changeCounts(c);
  return Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, entry(k, rows.get(k), counts.get(k) ?? 0)]));
}

const known = (key: string) => {
  if (!Object.hasOwn(DEFAULTS, key)) throw new HttpError(400, 'bad_request', `unknown setting "${key}"; known: ${Object.keys(DEFAULTS).join(', ')}`);
};

/** The start prompt template of every harness that has one, by settings key (read before start jobs are claimed). */
export async function startTemplates(c: Queryable): Promise<Map<string, string>> {
  const keys = Object.keys(DEFAULTS).filter((k) => k.startsWith('start_prompt.'));
  const rows = new Map((await c.query('SELECT key, value FROM settings WHERE key = ANY($1)', [keys])).rows.map((r) => [r.key, r.value]));
  return new Map(keys.map((k) => [k, rows.get(k) ?? DEFAULTS[k]]));
}

/**
 * Sets a known key. null, a blank string or the default itself resets it (the row goes). Every write, a reset
 * included, is added to settings_history in the same transaction, and logged as one line without the value.
 */
export async function writeSetting(db: Db, login: string, key: string, value: unknown, log: (l: string) => void = console.log): Promise<Setting> {
  known(key);
  if (value === undefined) throw new HttpError(400, 'bad_request', 'value is required (null resets to the default)');
  if (value !== null && typeof value !== 'string') throw new HttpError(400, 'bad_request', 'value must be a string, or null to reset');
  if (typeof value === 'string' && value.length > SETTING_MAX) throw new HttpError(400, 'bad_request', `value is longer than ${SETTING_MAX} characters`);
  const reset = value === null || !value.trim() || value === DEFAULTS[key];
  const out = await db.tx(async (c) => {
    let row = null;
    if (reset) await c.query('DELETE FROM settings WHERE key = $1', [key]);
    else {
      row = (await c.query(
        `INSERT INTO settings(key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
         RETURNING value, updated_by, updated_at`,
        [key, value, login],
      )).rows[0];
    }
    await c.query('INSERT INTO settings_history(key, value, action, by_login) VALUES ($1, $2, $3, $4)', [key, reset ? null : value, reset ? 'reset' : 'set', login]);
    return entry(key, row, (await changeCounts(c, key)).get(key) ?? 0);
  });
  log(`settings: ${key} ${reset ? 'reset' : 'set'} by ${login} (${reset ? 0 : (value as string).length} chars)`);
  return out;
}

/** A key's writes, newest first (at most `limit`). */
export async function settingHistory(c: Queryable, key: string, limit = 100): Promise<HistoryEntry[]> {
  known(key);
  const r = await c.query('SELECT action, value, by_login, at FROM settings_history WHERE key = $1 ORDER BY at DESC, id DESC LIMIT $2', [key, limit]);
  return r.rows.map((x) => ({ action: x.action, value: x.value, by: x.by_login, at: new Date(x.at).toISOString() }));
}

export type PromptJob = { repo: string; number: number; title: string | null; body: string | null; doneTarget: string | null };

const PLACEHOLDER = /\{(issues|number|repo|title|body|target)\}/g;

/**
 * Fills a start prompt template: {issues} (`#N`), {number}, {repo}, {title}, {body}, {target}. One pass, so text put
 * in (an issue body that mentions `{title}`) is not filled again; other brace text stays as written.
 */
export function renderStartPrompt(template: string, job: PromptJob): string {
  const values: Record<string, string> = {
    issues: `#${job.number}`, number: String(job.number), repo: job.repo ?? '',
    title: job.title ?? '', body: job.body ?? '', target: job.doneTarget ?? '',
  };
  return template.replace(PLACEHOLDER, (_m, name: string) => values[name]);
}

/** The settings key of a harness's start prompt, or null for a harness without one. */
export const startPromptKey = (harness: string): string | null => {
  const k = `start_prompt.${harness}`;
  return Object.hasOwn(DEFAULTS, k) ? k : null;
};
