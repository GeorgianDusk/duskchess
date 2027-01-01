/**
 * Application-agnostic constants, policy validation, client configuration, and registry builder.
 *
 * DuskChess-specific defaults (`PHASE0_*`, `PHASE1_*`, `buildRegistry`) live in `#deployments`.
 */
import type { EscrowFn } from "#actions";
import { toU64, ValueError } from "#values";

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

/** Strict 64-digit hex, lowercased. Null for anything else, including an all-zero placeholder. */
export function parseHex64(value: unknown): string | null {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) return null;
  return /^0+$/.test(value) ? null : value.toLowerCase();
}

export type ContractRegistry = Readonly<{
  /** Newest first. */
  contracts: readonly ContractEntry[];
  /** Null until the build names a valid active contract. Then no staked match can start. */
  active: ContractEntry | null;
  problems: readonly string[];
}>;

export type ValidatedPolicy = Readonly<{
  gasLimit: bigint;
  gasPrice: bigint;
  deadlineSafetyBufferBlocks: bigint;
}>;

/**
 * Validates optional fee and deadline policy overrides.
 * A tx sent at tip `height` lands no earlier than `height + 1` and the contract requires
 * `now < deadline`, so `deadlineSafetyBufferBlocks` must be at least `1n`.
 */
export function validatePolicyOverrides(overrides?: {
  gasLimit?: bigint | undefined;
  gasPrice?: bigint | undefined;
  deadlineSafetyBufferBlocks?: bigint | undefined;
}): ValidatedPolicy {
  const gasLimit = toU64(overrides?.gasLimit ?? DEFAULT_GAS_LIMIT, "The gas limit");
  if (gasLimit === 0n) throw new ValueError("The gas limit must be more than zero.");
  const gasPrice = toU64(overrides?.gasPrice ?? DEFAULT_GAS_PRICE, "The gas price");
  if (gasPrice === 0n) throw new ValueError("The gas price must be more than zero.");
  const deadlineSafetyBufferBlocks = toU64(
    overrides?.deadlineSafetyBufferBlocks ?? DEADLINE_SAFETY_BUFFER_BLOCKS,
    "The deadline safety buffer"
  );
  if (deadlineSafetyBufferBlocks < 1n) {
    throw new ValueError("The deadline safety buffer must be at least 1 block.");
  }
  return Object.freeze({ gasLimit, gasPrice, deadlineSafetyBufferBlocks });
}

export type EscrowChainConfig = Readonly<{
  chainId: string;
  chainNumber: number;
  networkLabel: string;
  /** `--network` profile for `rusk-wallet`, or `null` for stock `rusk-wallet`'s unnamed mainnet default. */
  walletNetwork: string | null;
}>;

export type EscrowDisplayConfig = Readonly<{
  appName: string;
  titles?: Partial<Readonly<Record<EscrowFn, string>>>;
}>;

export type EscrowClientConfig = Readonly<{
  chain?: EscrowChainConfig;
  display?: EscrowDisplayConfig;
  gasLimit?: bigint;
  gasPrice?: bigint;
  deadlineSafetyBufferBlocks?: bigint;
}>;

export type ResolvedEscrowClientConfig = Readonly<{
  chain: EscrowChainConfig;
  appName: string;
  titles: Readonly<Record<EscrowFn, string>>;
  gasLimit: bigint;
  gasPrice: bigint;
  deadlineSafetyBufferBlocks: bigint;
}>;

export const DUSK_TESTNET_CHAIN: EscrowChainConfig = Object.freeze({
  chainId: "dusk:2",
  chainNumber: 2,
  networkLabel: "Dusk Testnet",
  walletNetwork: "testnet",
});

export const DEFAULT_APP_NAME = "Dusk.Chess";

export function defaultTitlesForApp(appName: string): Readonly<Record<EscrowFn, string>> {
  return Object.freeze({
    create_match: `Deposit your ${appName} entry`,
    join_match: `Deposit your ${appName} entry`,
    cancel_match: `Cancel ${appName} match`,
    begin_verification: `Submit ${appName} game`,
    settle: `Submit ${appName} result`,
    expire: `Close ${appName} match`,
    claim: `Claim your $DUSK from ${appName}`,
    claim_for: `Send ${appName} payout to its owner`,
    set_paused: `Change ${appName} pause setting`,
  });
}

export function resolveClientConfig(config?: EscrowClientConfig): ResolvedEscrowClientConfig {
  const rawChain = config?.chain ?? DUSK_TESTNET_CHAIN;
  const chainId = rawChain.chainId.trim();
  const networkLabel = rawChain.networkLabel.trim();
  const walletNetwork = rawChain.walletNetwork === null ? null : rawChain.walletNetwork.trim();
  if (!chainId) throw new ValueError("The chain ID must not be empty.");
  if (!Number.isInteger(rawChain.chainNumber) || rawChain.chainNumber < 0 || rawChain.chainNumber > 255) {
    throw new ValueError("The chain number must be an integer between 0 and 255.");
  }
  if (!networkLabel) throw new ValueError("The network label must not be empty.");
  if (walletNetwork !== null && !/^[a-z0-9-]+$/.test(walletNetwork)) {
    throw new ValueError("The wallet network name is not valid.");
  }
  const policy = validatePolicyOverrides(config);
  const appName = config?.display?.appName?.trim() || DEFAULT_APP_NAME;
  const baseTitles = defaultTitlesForApp(appName);
  const overrides = config?.display?.titles;
  let titles = baseTitles;
  if (overrides) {
    const merged: Record<EscrowFn, string> = { ...baseTitles };
    for (const [fnName, title] of Object.entries(overrides) as [EscrowFn, string | undefined][]) {
      const trimmed = title?.trim();
      if (trimmed) merged[fnName] = trimmed;
    }
    titles = Object.freeze(merged);
  }
  return Object.freeze({
    chain: Object.freeze({ chainId, chainNumber: rawChain.chainNumber, networkLabel, walletNetwork }),
    appName,
    titles,
    gasLimit: policy.gasLimit,
    gasPrice: policy.gasPrice,
    deadlineSafetyBufferBlocks: policy.deadlineSafetyBufferBlocks,
  });
}

export type ContractEntrySpec = Readonly<{
  id: string;
  label: string;
  contractId: string | undefined;
  driverUrl: string;
  driverSha256: string;
  supportsPaging: boolean;
  active: boolean;
}>;

/** Validates and freezes an application's pinned escrow deployments (active first, then retired). */
export function createContractRegistry(entries: readonly ContractEntrySpec[]): ContractRegistry {
  const valid: ContractEntry[] = [];
  const problems: string[] = [];
  const seenIds = new Set<string>();
  const seenContracts = new Set<string>();
  let active: ContractEntry | null = null;

  for (const spec of entries) {
    const id = spec.id.trim();
    const label = spec.label.trim();
    const driverUrl = spec.driverUrl.trim();
    if (!id) { problems.push("A contract entry is missing its id."); continue; }
    if (seenIds.has(id)) { problems.push(`Duplicate contract entry id "${id}".`); continue; }
    if (!label) { problems.push(`Contract "${id}" is missing its label.`); continue; }
    if (!driverUrl) { problems.push(`Contract "${id}" is missing its driver URL.`); continue; }
    const contractId = parseHex64(spec.contractId);
    if (!contractId) {
      problems.push(!spec.contractId
        ? `Contract "${id}" ID is not set.`
        : `Contract "${id}" ID must be exactly 64 hex characters, without 0x.`);
      continue;
    }
    const driverSha256 = parseHex64(spec.driverSha256);
    if (!driverSha256) { problems.push(`Contract "${id}" driver SHA-256 pin must be 64 hex characters.`); continue; }
    if (seenContracts.has(contractId)) { problems.push(`Duplicate contract ID in "${id}".`); continue; }
    if (spec.active && active !== null) {
      problems.push(`Multiple active contracts configured ("${active.id}" and "${id}").`);
      continue;
    }
    seenIds.add(id);
    seenContracts.add(contractId);
    const entry: ContractEntry = Object.freeze({
      id, label, contractId, driverUrl, driverSha256, supportsPaging: spec.supportsPaging, active: spec.active,
    });
    if (entry.active) active = entry;
    valid.push(entry);
  }

  const ordered = active ? [active, ...valid.filter((e) => e !== active)] : valid;
  return Object.freeze({ contracts: Object.freeze(ordered), active, problems: Object.freeze(problems) });
}
