import type { Config } from './config.ts';
import type { App } from './app.ts';
import { createGithub } from './github.ts';
import { createTokenSource } from './github-auth.ts';
import { checkGithub } from './github-check.ts';
import { startSweep } from './sweep.ts';
import { startSync } from './sync.ts';
import { startOutbox } from './outbox.ts';

type Stoppable = { stop(): void };
export type Background = Stoppable & { pollNow(): void };
export type BackgroundDeps = {
  fetch?: typeof fetch;
  /** Receives the `github check: ` lines (default console.log / console.error). */
  log?: (line: string) => void;
  startSweep?: typeof startSweep;
  startSync?: typeof startSync;
  startOutbox?: typeof startOutbox;
};

/** Starts the sweep, and the GitHub sync loops only when sync is configured. */
export function startBackground(app: App, config: Config, deps: BackgroundDeps = {}): Background {
  const loops: Stoppable[] = [(deps.startSweep ?? startSweep)(app.db, config)];
  let pollNow = () => {};
  if (config.sync) {
    const f = deps.fetch ?? fetch;
    const tokens = createTokenSource(config, f);
    const gh = createGithub(config, f, { tokens });
    const log = deps.log ?? ((l: string) => (l.startsWith('github check: PROBLEM') ? console.error(l) : console.log(l)));
    // once, alongside the loops; a failing check never stops the server
    checkGithub(config, f, { tokens })
      .then((r) => { for (const l of r.lines) log(`github check: ${l}`); })
      .catch((e) => log(`github check: failed: ${(e as Error).message}`));
    const sync = (deps.startSync ?? startSync)(app.db, gh, config);
    loops.push(sync);
    pollNow = () => sync.pollNow?.();
    loops.push((deps.startOutbox ?? startOutbox)(app.db, gh));
  }
  return { stop() { for (const l of loops) l.stop(); }, pollNow: () => pollNow() };
}
