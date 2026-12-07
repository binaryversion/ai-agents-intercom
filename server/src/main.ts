import { loadConfig } from './config.ts';
import { buildApp } from './app.ts';
import { startBackground } from './background.ts';

const config = loadConfig(process.env);
let background: ReturnType<typeof startBackground> | undefined;
const app = await buildApp(config, { pollNow: () => background?.pollNow() });
app.server.listen(config.port, () => console.log(`intercom listening on :${config.port}`));
background = startBackground(app, config);

async function shutdown() {
  background?.stop();
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
