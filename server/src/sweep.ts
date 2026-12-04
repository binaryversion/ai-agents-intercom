import type { Db } from './db.ts';
import type { Config } from './config.ts';
import { markGone, unbindGoneDeliveries } from './agents.ts';
import { expireJobs } from './cards.ts';

// Fails stale start jobs, then marks agents that no machine has reported recently as gone and unbinds their pending
// deliveries (once any lease lapses).
export async function sweepOnce(db: Db, config: Pick<Config, 'agentGoneMinutes'>): Promise<number> {
  await expireJobs(db); // start jobs on machines that stopped polling
  return db.tx(async (c) => {
    const r = await c.query(
      "SELECT id FROM agents WHERE state = 'active' AND last_seen_at < now() - make_interval(secs => $1) ORDER BY id FOR UPDATE",
      [config.agentGoneMinutes * 60],
    );
    await markGone(c, r.rows.map((x) => x.id));
    // rows held by already-gone agents whose claim lease has since expired
    await unbindGoneDeliveries(c, null);
    return r.rowCount ?? 0;
  });
}

export function startSweep(db: Db, config: Pick<Config, 'agentGoneMinutes'>, everyMs = 60_000): { stop(): void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweepOnce(db, config).catch((e) => console.error('sweep failed', e)).finally(() => { running = false; });
  }, everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
