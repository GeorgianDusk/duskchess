/**
 * Every escrow ever deployed, and the constants of `dusk:2`. Everything here is public.
 *
 * Caps and stakes aren't here on purpose: they come from the contract's own `get_status()`.
 */

export const TESTNET_CHAIN_ID = "dusk:2";
/** The same chain as `node.info().chainId` reports it. */
export const TESTNET_CHAIN_NUMBER = 2;

export const DEFAULT_NODE_URL = "https://testnet.nodes.dusk.network";

export const DEFAULT_GAS_LIMIT = 30_000_000n;
export const DEFAULT_GAS_PRICE = 1n;

/** Join, verify and settle are withheld in the last blocks before a deadline: they land in a later block. */
export const DEADLINE_SAFETY_BUFFER_BLOCKS = 3n;

/** Measured on testnet over 60,200 blocks. Used only for "about 5 min" estimates, never for a decision. */
export const BLOCK_SECONDS = 10;

/** One deployed escrow, with the driver that was built for it. */
export type ContractEntry = Readonly<{
  id: string;
  label: string;
  /** 64 lowercase hex characters, no 0x. */
  contractId: string;
  driverUrl: string;
  /** 64 lowercase hex characters. The driver never runs unless its bytes match. */
  driverSha256: string;
  /** Whether the contract has `matches_with_funds_page`. */
  supportsPaging: boolean;
  /** New matches use this one. The others stay listed so that nobody's money is forgotten. */
  active: boolean;
}>;

export const PHASE0_CONTRACT_ID = "6f25c02399c6b9b5ed327755db3e8b9cece53233a4e2ce5ffc12ee68724edd7f";
export const PHASE0_DRIVER_SHA256 = "92c3a18a22ab50853e87c6b951a30f7110519b9ff23969e8acd39eefdca2fd92";
export const PHASE0_DRIVER_FILE = "chess_escrow_p0_driver.wasm";

/** `chess_escrow_data_driver.wasm` in `contracts/chess-escrow/artifacts/manifest.json`. A rebuild has to change both. */
export const PHASE1_DRIVER_SHA256 = "93bd2d0174e9cfc99c83970c352fb5f124b1320c7a42e9ff3f386d02d7ca11cc";
export const PHASE1_DRIVER_FILE = "chess_escrow_p1_driver.wasm";

/** Strict 64-digit hex, lowercased. Null for anything else, including an all-zero placeholder. */
export function parseHex64(value: unknown): string | null {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) return null;
  return /^0+$/.test(value) ? null : value.toLowerCase();
}

export type ContractRegistry = Readonly<{
  /** Newest first. */
  contracts: readonly ContractEntry[];
  /** Null until the build names a valid Phase 1 contract. Then no staked match can start. */
  active: ContractEntry | null;
  problems: readonly string[];
}>;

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
