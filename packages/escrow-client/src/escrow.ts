/**
 * The escrow client: pinned driver, exact values, one configured chain only.
 *
 * Every write runs the same path: check the node's chain, read the match, the status and the tip,
 * refuse what would fail, then ask the wallet with the account and chain pinned.
 */
import {
  accountToHex,
  bytesToHex,
  createDuskApp,
  hexToBytes,
  toDuskError,
  type DuskContract,
  type DuskErrorReason,
  type DuskWallet,
} from "@dusk-network/connect";
import { createDuskNode, type DuskNode } from "@dusk-network/dusk-node";
import { argsOf, canonicalAction, depositOf, evaluateAction, matchIdOf, type EscrowAction } from "#actions";
import {
  parseHex64,
  resolveClientConfig,
  type ContractEntry,
  type EscrowClientConfig,
  type ResolvedEscrowClientConfig,
} from "#config";
import { checkFunding, type ExpectedFunding, type FundingVerdict } from "#funding";
import { decodeFundsPage, readAllPages, type FundsList } from "#pages";
import { decodeMatch, decodeStatus, type EscrowStatus, type MatchRecord } from "#records";
import { bytes32, formatDusk, hexOfBytes32, parseAccount, parseBytes32Hex, ValueError } from "#values";

/** The node, contract or build isn't what this app was made for. Nothing may be sent. */
export class DeploymentError extends Error {
  override readonly name = "DeploymentError";
}

/** The contract couldn't be read. This never means that a match doesn't exist. */
export class ContractReadError extends Error {
  override readonly name = "ContractReadError";
}

export type NodeFacts = Readonly<{ version: string; features: readonly string[] }>;

export type SubmitResult =
  | Readonly<{ kind: "sent"; hash: string }>
  /** It may or may not have been sent. Read the chain. Never send it again automatically. */
  | Readonly<{ kind: "unknown"; message: string; hash: string | null }>
  | Readonly<{ kind: "not_sent"; reason: DuskErrorReason | "preflight"; message: string }>;

export type EscrowClient = Readonly<{
  entry: ContractEntry;
  /** What `submit` uses. Pass it to `evaluateAction` and `recoveryCommand`, so that a button or command never disagrees. */
  config: ResolvedEscrowClientConfig;
  nodeUrl: string;
  node: DuskNode;
  /** Throws unless the node is on the configured chain right now. */
  checkNode(): Promise<NodeFacts>;
  readHeight(): Promise<bigint>;
  readBalance(account: string): Promise<bigint>;
  readStatus(): Promise<EscrowStatus>;
  readMatch(matchId: string): Promise<MatchRecord | null>;
  /**
   * Every match that holds this account's money, through the paged read where the contract has it. `after` is the
   * `nextCursor` of an earlier list that was cut short.
   */
  matchesWithFunds(account: string, after?: string): Promise<FundsList>;
  /** The exact call arguments in hex, for the command line. */
  encodeHex(action: EscrowAction): Promise<string>;
  verifyFunding(want: Omit<ExpectedFunding, "contractId">): Promise<FundingVerdict>;
  /** Sends one action once. `account` is the account the person approved this with. */
  submit(action: EscrowAction, account: string): Promise<SubmitResult>;
}>;

/**
 * V1 match ID derivation: `SHA-256(domain ‖ contract_id ‖ creator[96] ‖ salt)`.
 *
 * Targets V1-ABI escrow contracts (`contracts/chess-escrow`). V2 neutral contracts
 * (`crates/escrow-1v1`) additionally bind `chain_id` and `app_id`.
 */
export async function deriveMatchId(
  contractId: string,
  creator: string,
  salt: string,
  domain = "DUSKCHESS_MATCH_V1"
): Promise<string> {
  const preimage = Uint8Array.from([
    ...new TextEncoder().encode(domain),
    ...hexToBytes(parseBytes32Hex(contractId, "The contract ID")),
    ...hexToBytes(accountToHex(parseAccount(creator, "The creator"))),
    ...hexToBytes(parseBytes32Hex(salt, "The salt")),
  ]);
  return bytesToHex(await crypto.subtle.digest("SHA-256", preimage));
}

export const randomSalt = (): string => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

/** A transaction hash from a wallet error as 64 lowercase hex characters, with or without 0x. Null for anything else. */
const txHashOf = (value: unknown): string | null =>
  (typeof value === "string" && /^(?:0x)?([0-9a-f]{64})$/i.exec(value.trim())?.[1]?.toLowerCase()) || null;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What the wallet shows before someone approves, in the words of the app: an entry each, and a prize for the winner. */
function displayFields(action: EscrowAction, cfg: ResolvedEscrowClientConfig): { label: string; value: string }[] {
  const fields: { label: string; value: string }[] = [];
  const matchId = matchIdOf(action);
  const deposit = depositOf(action);
  if (matchId) fields.push({ label: "Match", value: matchId });
  if (deposit !== null) fields.push({ label: "Entry", value: formatDusk(deposit) }, { label: "Prize", value: formatDusk(2n * deposit) });
  if (action.fn === "create_match") {
    fields.push({ label: "Opponent", value: action.opponent }, { label: "Your side", value: action.creatorSide });
  }
  if (action.fn === "settle") fields.push({ label: "Outcome", value: action.outcome });
  if (action.fn === "claim_for") fields.push({ label: "Paid to", value: action.player });
  if (action.fn === "set_paused") fields.push({ label: "New funding", value: action.paused ? "Paused" : "Open" });
  fields.push({ label: "Network", value: `${cfg.chain.networkLabel} (${cfg.chain.chainId})` });
  return fields;
}

/** The most `matches_with_funds` ever returns. A full list may be missing some. */
const UNPAGED_LIMIT = 500;

export type EscrowClientParts = Readonly<{
  entry: ContractEntry;
  node: DuskNode;
  contract: DuskContract;
  wallet: DuskWallet | null;
  config: EscrowClientConfig;
}>;

/** The client over ready-made parts. The app uses `openEscrow`, which adds the driver pin. */
export function createEscrowClient(parts: EscrowClientParts): EscrowClient {
  const { entry, node, contract, wallet } = parts;
  const cfg = resolveClientConfig(parts.config);

  const checkNode: EscrowClient["checkNode"] = async () => {
    const info = await node.info();
    if (info.chainId !== cfg.chain.chainNumber) {
      throw new DeploymentError(
        `This node is on ${info.chainId === null ? "an unknown chain" : `chain ${info.chainId}`}. ${cfg.appName} only works on ${cfg.chain.chainId}.`
      );
    }
    const config = info.json.vm_config;
    const features = typeof config === "object" && config !== null && "features" in config ? config.features : null;
    return Object.freeze({
      version: info.version,
      features: typeof features === "object" && features !== null ? Object.keys(features).sort() : [],
    });
  };

  // Reads share one successful check. A failed one is forgotten, so the next read tries again.
  let checked: Promise<NodeFacts> | null = null;
  const onExpectedChain = (): Promise<NodeFacts> => {
    checked ??= checkNode().catch((error: unknown) => {
      checked = null;
      throw error;
    });
    return checked;
  };

  async function read(fnName: string, args?: unknown): Promise<unknown> {
    await onExpectedChain();
    try {
      return await contract.read(fnName, args);
    } catch (error) {
      throw new ContractReadError(`Couldn't read the contract: ${messageOf(error)}`, { cause: error });
    }
  }

  const readHeight = async (): Promise<bigint> => {
    await onExpectedChain();
    return BigInt((await node.latestBlock()).height);
  };

  const readStatus = async (): Promise<EscrowStatus> => {
    const status = decodeStatus(await read("get_status"));
    if (status.chainId !== cfg.chain.chainNumber || status.contractId !== entry.contractId) {
      throw new DeploymentError("The contract reports a different chain or contract ID than this build expects.");
    }
    return status;
  };

  const readMatch = async (matchId: string): Promise<MatchRecord | null> =>
    decodeMatch(await read("get_match", bytes32(parseBytes32Hex(matchId, "The match ID"))));

  const readBalance = async (account: string): Promise<bigint> => {
    await onExpectedChain();
    return (await node.account(parseAccount(account))).balance;
  };

  const refuse = (message: string): SubmitResult => ({ kind: "not_sent", reason: "preflight", message });

  const submit: EscrowClient["submit"] = async (given, account) => {
    const connected = (): boolean => {
      const session = wallet?.state.session;
      return session?.status === "connected" && session.profile.account === account;
    };
    if (!wallet || !connected()) return refuse("Connect the account you want to use, then try again.");

    let action: EscrowAction;
    let args: unknown;
    let deposit: bigint | null;
    try {
      action = canonicalAction(given);
      args = argsOf(action);
      deposit = depositOf(action);
      await checkNode();
      const matchId = matchIdOf(action);
      const [match, status, height, balanceLux] = await Promise.all([
        matchId ? readMatch(matchId) : null,
        readStatus(),
        readHeight(),
        // Only a courtesy check. The wallet and the node enforce it, so a failed read doesn't block an exit.
        readBalance(account).catch(() => undefined),
      ]);
      const verdict = evaluateAction(action, {
        match,
        status,
        height,
        account,
        balanceLux,
        config: cfg,
      });
      if (!verdict.ok) return refuse(verdict.reason);
    } catch (error) {
      return refuse(messageOf(error));
    }
    if (!connected()) return refuse("The connected account changed. Check the details, then try again.");

    try {
      const { hash } = await contract.write(action.fn, args, {
        privacy: "public",
        // The stake goes in `deposit`. `amount` is a separate transfer and stays unset.
        ...(deposit !== null ? { deposit } : {}),
        gas: { limit: cfg.gasLimit, price: cfg.gasPrice },
        chain: { chainId: cfg.chain.chainId },
        expected: { chainId: cfg.chain.chainId, account },
        display: { title: cfg.titles[action.fn], fields: displayFields(action, cfg) },
      });
      return { kind: "sent", hash };
    } catch (raw) {
      const error = toDuskError(raw);
      if (error.submission === "not_sent") {
        const message = error.reason === "user_rejected" ? "You declined the request. Nothing was sent." : error.message;
        return { kind: "not_sent", reason: error.reason, message };
      }
      // Anything not proven unsent counts as unknown.
      const data = error.data;
      const hash = typeof data === "object" && data !== null && "hash" in data ? data.hash : null;
      return {
        kind: "unknown",
        message: "The wallet couldn't confirm whether this was sent. Check the chain before trying again.",
        hash: txHashOf(hash),
      };
    }
  };

  return Object.freeze({
    entry,
    config: cfg,
    nodeUrl: node.url,
    node,
    checkNode,
    readHeight,
    readBalance,
    readStatus,
    readMatch,
    async matchesWithFunds(account, after) {
      const player = parseAccount(account);
      if (entry.supportsPaging) {
        return readAllPages(async (cursor) => decodeFundsPage(await read("matches_with_funds_page", [player, bytes32(cursor)])), after);
      }
      // Without this, the same first 500 would come back and look like the ones behind them.
      if (after !== undefined) throw new ValueError("This contract can't load more matches.");
      const ids = await read("matches_with_funds", player);
      if (!Array.isArray(ids)) throw new ValueError("The list of matches can't be read.");
      return { ids: ids.map((id) => hexOfBytes32(id, "A match ID")), truncated: ids.length >= UNPAGED_LIMIT, nextCursor: null };
    },
    encodeHex: async (action) => bytesToHex(await contract.encode(action.fn, argsOf(action))),
    async verifyFunding(want) {
      await checkNode();
      return checkFunding(node, contract, { ...want, matchId: parseBytes32Hex(want.matchId, "The match ID"), contractId: entry.contractId });
    },
    submit,
  });
}

export type OpenEscrowOptions = Readonly<{
  entry: ContractEntry;
  nodeUrl: string;
  wallet: DuskWallet;
  fetch?: typeof fetch;
  config: EscrowClientConfig;
}>;

/**
 * Opens one escrow of the registry. Refuses before any request if either ID is missing or malformed,
 * and the SDK hashes the driver against the pin before running it.
 */
export function openEscrow(options: OpenEscrowOptions): EscrowClient {
  const { entry, nodeUrl, wallet, config } = options;
  const cfg = resolveClientConfig(config);
  const contractId = parseHex64(entry.contractId);
  const driverSha256 = parseHex64(entry.driverSha256);
  if (!contractId) throw new DeploymentError("The contract ID is missing or malformed.");
  if (!driverSha256) throw new DeploymentError("The driver has no valid SHA-256 pin, so it won't be loaded.");
  const custom = options.fetch ? { fetch: options.fetch } : {};
  const app = createDuskApp({
    nodeUrl,
    wallet,
    contracts: {
      escrow: { contractId, driverUrl: entry.driverUrl, driverSha256, chain: { chainId: cfg.chain.chainId } },
    },
    ...custom,
  });
  return createEscrowClient({
    entry: { ...entry, contractId, driverSha256 },
    node: createDuskNode({ url: nodeUrl, ...custom }),
    contract: app.contract("escrow"),
    wallet,
    config,
  });
}
