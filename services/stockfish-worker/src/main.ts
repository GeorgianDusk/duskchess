import { hashEngine, loadConfig } from "./config.ts";
import { buildWorker } from "./server.ts";

const config = loadConfig();
const app = buildWorker({ ...config, engineSha256: config.engineSha256 ?? (await hashEngine(config.engine)) }, { logger: true });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close().then(() => process.exit(0)));
await app.listen({ host: config.host, port: config.port });
