import { loadConfig } from './config.ts';
import { buildApp } from './app.ts';
import { startSweep } from './sweep.ts';

const config = loadConfig(process.env);
const app = await buildApp(config);
app.server.listen(config.port, () => console.log(`intercom listening on :${config.port}`));
const sweep = startSweep(app.db, config);

async function shutdown() {
  sweep.stop();
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
