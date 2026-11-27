import { loadConfig } from './config.ts';
import { buildApp } from './app.ts';

const config = loadConfig(process.env);
const app = await buildApp(config);
app.server.listen(config.port, () => console.log(`intercom listening on :${config.port}`));

async function shutdown() {
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
