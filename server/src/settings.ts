import fs from 'node:fs';
import path from 'node:path';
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

export type Setting = { value: string; default: string; isDefault: boolean; updatedBy: string | null; updatedAt: string | null };

const entry = (key: string, row: any): Setting => row
  ? { value: row.value, default: DEFAULTS[key], isDefault: false, updatedBy: row.updated_by, updatedAt: new Date(row.updated_at).toISOString() }
  : { value: DEFAULTS[key], default: DEFAULTS[key], isDefault: true, updatedBy: null, updatedAt: null };

export async function readSettings(c: Queryable): Promise<Record<string, Setting>> {
  const rows = new Map((await c.query('SELECT key, value, updated_by, updated_at FROM settings')).rows.map((r) => [r.key, r]));
  return Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, entry(k, rows.get(k))]));
}

/** The current value of one known key. */
export async function settingValue(c: Queryable, key: string): Promise<string> {
  const r = (await c.query('SELECT value FROM settings WHERE key = $1', [key])).rows[0];
  return r ? r.value : DEFAULTS[key];
}

/** Sets a known key. null, a blank string or the default itself resets it (the row goes). */
export async function writeSetting(c: Queryable, login: string, key: string, value: unknown): Promise<Setting> {
  if (!Object.hasOwn(DEFAULTS, key)) throw new HttpError(400, 'bad_request', `unknown setting "${key}"; known: ${Object.keys(DEFAULTS).join(', ')}`);
  if (value === undefined) throw new HttpError(400, 'bad_request', 'value is required (null resets to the default)');
  if (value !== null && typeof value !== 'string') throw new HttpError(400, 'bad_request', 'value must be a string, or null to reset');
  if (typeof value === 'string' && value.length > SETTING_MAX) throw new HttpError(400, 'bad_request', `value is longer than ${SETTING_MAX} characters`);
  if (value === null || !value.trim() || value === DEFAULTS[key]) {
    await c.query('DELETE FROM settings WHERE key = $1', [key]);
    return entry(key, null);
  }
  const r = await c.query(
    `INSERT INTO settings(key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
     RETURNING value, updated_by, updated_at`,
    [key, value, login],
  );
  return entry(key, r.rows[0]);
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
