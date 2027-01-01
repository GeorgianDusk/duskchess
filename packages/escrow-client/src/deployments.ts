/**
 * Every escrow ever deployed, and the constants of `dusk:2`. Everything here is public.
 *
 * Caps and stakes aren't here on purpose: they come from the contract's own `get_status()`.
 */

import {
  BLOCK_SECONDS,
  DEADLINE_SAFETY_BUFFER_BLOCKS,
  DEFAULT_GAS_LIMIT,
  DEFAULT_GAS_PRICE,
  parseHex64,
  type ContractEntry,
  type ContractRegistry,
} from "#config";

export {
  BLOCK_SECONDS,
  DEADLINE_SAFETY_BUFFER_BLOCKS,
  DEFAULT_GAS_LIMIT,
  DEFAULT_GAS_PRICE,
  parseHex64,
  type ContractEntry,
  type ContractRegistry,
};

export const TESTNET_CHAIN_ID = "dusk:2";
/** The same chain as `node.info().chainId` reports it. */
export const TESTNET_CHAIN_NUMBER = 2;

export const DEFAULT_NODE_URL = "https://testnet.nodes.dusk.network";

export const PHASE0_CONTRACT_ID = "6f25c02399c6b9b5ed327755db3e8b9cece53233a4e2ce5ffc12ee68724edd7f";
export const PHASE0_DRIVER_SHA256 = "92c3a18a22ab50853e87c6b951a30f7110519b9ff23969e8acd39eefdca2fd92";
export const PHASE0_DRIVER_FILE = "chess_escrow_p0_driver.wasm";

/** `chess_escrow_data_driver.wasm` in `contracts/chess-escrow/artifacts/manifest.json`. A rebuild has to change both. */
export const PHASE1_DRIVER_SHA256 = "93bd2d0174e9cfc99c83970c352fb5f124b1320c7a42e9ff3f386d02d7ca11cc";
export const PHASE1_DRIVER_FILE = "chess_escrow_p1_driver.wasm";

/**
 * The Phase 1 contract plus everything before it. The Phase 0 contract is always listed, whatever the
 * build says. A missing or malformed Phase 1 ID leaves its slot empty instead of guessing.
 */
export function buildRegistry(options: {
  /** Where the driver files are, with a trailing slash. */
  driverBase: string;
  phase1ContractId: string | undefined;
}): ContractRegistry {
  const { driverBase, phase1ContractId } = options;
  const phase0: ContractEntry = Object.freeze({
    id: "phase0",
    label: "Older matches",
    contractId: PHASE0_CONTRACT_ID,
    driverUrl: `${driverBase}${PHASE0_DRIVER_FILE}`,
    driverSha256: PHASE0_DRIVER_SHA256,
    supportsPaging: false,
    active: false,
  });
  const contractId = parseHex64(phase1ContractId);
  const problem = !phase1ContractId
    ? "The Phase 1 contract ID is not set."
    : !contractId
      ? "The Phase 1 contract ID must be exactly 64 hex characters, without 0x."
      : contractId === PHASE0_CONTRACT_ID
        ? "The Phase 1 contract ID is the Phase 0 contract."
        : null;
  if (!contractId || problem) {
    return Object.freeze({ contracts: Object.freeze([phase0]), active: null, problems: Object.freeze([problem ?? ""]) });
  }
  const phase1: ContractEntry = Object.freeze({
    id: "phase1",
    label: "Current matches",
    contractId,
    driverUrl: `${driverBase}${PHASE1_DRIVER_FILE}`,
    driverSha256: PHASE1_DRIVER_SHA256,
    supportsPaging: true,
    active: true,
  });
  return Object.freeze({ contracts: Object.freeze([phase1, phase0]), active: phase1, problems: Object.freeze([]) });
}
