/** Production entry point. Every outside service comes from the environment. See `config.ts`. */
import { openChain } from "./chain.ts";
import { engineClient, helperRelayer, helperVerifier, signerClient } from "./clients.ts";
import { loadConfig } from "./config.ts";
import { startServer, type Services } from "./server.ts";

const config = loadConfig();
const shutdown = new AbortController();

async function stakedServices(): Promise<Services["staked"]> {
  if (!config.escrow) return null;
  const { nodeUrl, signerUrl, signerToken } = config.escrow;
  const chain = await openChain(config.escrow);
  const relayer = config.gasRelayerEnabled && config.chainHelper ? helperRelayer(config.chainHelper, nodeUrl, chain, shutdown.signal) : null;
  return { chain, signer: signerClient(signerUrl, signerToken, shutdown.signal), relayer };
}

const server = await startServer(config, {
  logger: true,
  shutdown,
  verifySignature: config.chainHelper ? helperVerifier(config.chainHelper) : null,
  engine: config.engineUrl ? engineClient(config.engineUrl, config.engineToken, shutdown.signal) : null,
  staked: await stakedServices(),
  // The platform starts a fresh process, or already has. Staying alive would only confuse people.
  onFenced: () => setTimeout(() => process.exit(3), 1_000),
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void server.stop().then(() => process.exit(0)));
}
await server.app.listen({ host: config.host, port: config.port });
