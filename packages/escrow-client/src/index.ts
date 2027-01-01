export * from "#core";
export {
  buildRegistry,
  DEFAULT_NODE_URL,
  PHASE0_CONTRACT_ID,
  PHASE0_DRIVER_FILE,
  PHASE0_DRIVER_SHA256,
  PHASE1_DRIVER_FILE,
  PHASE1_DRIVER_SHA256,
  TESTNET_CHAIN_ID,
  TESTNET_CHAIN_NUMBER,
} from "#deployments";
// Named exports win over `export *`, so the root keeps the Dusk.Chess versions of these two.
export { createEscrowClient, DUSKCHESS_CLIENT_CONFIG, openEscrow } from "#preset";
