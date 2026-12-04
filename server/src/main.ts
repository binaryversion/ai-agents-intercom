import { loadConfig } from './config.ts';
import { buildApp } from './app.ts';
import { startBackground } from './background.ts';

const config = loadConfig(process.env);
const app = await buildApp(config);
app.server.listen(config.port, () => console.log(`intercom listening on :${config.port}`));
const background = startBackground(app, config);

async function shutdown() {
  background.stop();
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
