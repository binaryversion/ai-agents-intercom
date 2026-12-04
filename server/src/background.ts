import type { Config } from './config.ts';
import type { App } from './app.ts';
import { createGithub } from './github.ts';
import { createTokenSource } from './github-auth.ts';
import { startSweep } from './sweep.ts';
import { startSync } from './sync.ts';
import { startOutbox } from './outbox.ts';

type Stoppable = { stop(): void };
export type BackgroundDeps = {
  fetch?: typeof fetch;
  startSweep?: typeof startSweep;
  startSync?: typeof startSync;
  startOutbox?: typeof startOutbox;
};

/** Starts the sweep, and the GitHub sync loops only when sync is configured. */
export function startBackground(app: App, config: Config, deps: BackgroundDeps = {}): Stoppable {
  const loops: Stoppable[] = [(deps.startSweep ?? startSweep)(app.db, config)];
  if (config.sync) {
    const f = deps.fetch ?? fetch;
    const gh = createGithub(config, f, { tokens: createTokenSource(config, f) });
    loops.push((deps.startSync ?? startSync)(app.db, gh, config));
    loops.push((deps.startOutbox ?? startOutbox)(app.db, gh));
  }
  return { stop() { for (const l of loops) l.stop(); } };
}
