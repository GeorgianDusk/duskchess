/**
 * `services/game-server/src/main.ts` with one difference: shorter waits for the settlement worker, which production
 * has no setting for. Configuration, clients, chain reads and the child processes are the server's own.
 */
import { openChain } from "../../../services/game-server/src/chain.ts";
import { engineClient, helperRelayer, helperVerifier, signerClient } from "../../../services/game-server/src/clients.ts";
import { loadConfig } from "../../../services/game-server/src/config.ts";
import { startServer } from "../../../services/game-server/src/server.ts";

const config = loadConfig();
const { escrow, chainHelper, engineUrl } = config;
if (!escrow || !chainHelper || !engineUrl) throw new Error("the staked server needs every setting");
const chain = await openChain(escrow);
const server = await startServer(config, {
  logger: true,
  verifySignature: helperVerifier(chainHelper),
  engine: engineClient(engineUrl),
  staked: {
    chain,
    signer: signerClient(escrow.signerUrl, escrow.signerToken),
    relayer: config.gasRelayerEnabled ? helperRelayer(chainHelper, escrow.nodeUrl, chain) : null,
  },
  timing: { holdMs: 200, pollMs: 150, retryMs: 200, resendMs: 15_000 },
  validate: true,
  onFenced: () => setTimeout(() => process.exit(3), 1_000),
});
await server.app.listen({ host: config.host, port: config.port });
