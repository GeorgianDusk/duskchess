/**
 * Funding evidence. A hash, an event or "executed" proves nothing: a match counts as funded only
 * when the join is final, succeeded, called this contract for this match, and the state agrees.
 */
import { bytesToHex, hexToBytes, normalizeContractId, type DuskContract } from "@dusk-network/connect";
import { fieldOf, type DuskNode, type NodeTransaction } from "@dusk-network/dusk-node";
import { decodeMatch, type MatchRecord } from "#records";
import { bytes32 } from "#values";

export type ExpectedFunding = Readonly<{
  joinTxHash: string;
  contractId: string;
  /** 64 lowercase hex characters, no 0x. */
  matchId: string;
  white: string;
  black: string;
  stakeLux: bigint;
}>;

export type FundingVerdict =
  | Readonly<{ status: "pending"; why: string }>
  | Readonly<{ status: "rejected"; why: string }>
  | Readonly<{ status: "funded"; blockHeight: number; settlementDeadline: bigint }>;

const pending = (why: string): FundingVerdict => ({ status: "pending", why });
const rejected = (why: string): FundingVerdict => ({ status: "rejected", why });

function sameContract(a: string, b: string): boolean {
  try {
    return normalizeContractId(a) === normalizeContractId(b);
  } catch {
    return false;
  }
}

function hexOrNull(data: string): string | null {
  try {
    return bytesToHex(hexToBytes(data));
  } catch {
    return null;
  }
}

/**
 * Whether a `join_match` call was for this match. The contract reads a fixed-size archive from the end of what it is
 * sent, so it also runs a call with extra bytes in front. Someone else's deposit made that way is just as real, so it
 * has to be recognised. Our own calls are held to `callMismatch` instead.
 */
function joins(data: string, matchId: string): boolean {
  return /^[0-9a-f]{64}$/.test(matchId) && (hexOrNull(data)?.endsWith(matchId) ?? false);
}

/** The one call a transaction is expected to make. `argsHex` comes from the pinned driver. */
export type ExpectedCall = Readonly<{ contractId: string; fnName: string; argsHex: string }>;

/** Why a transaction isn't the expected call, or null when contract, function and every argument byte match. */
export function callMismatch(tx: Pick<NodeTransaction, "callData">, want: ExpectedCall): string | null {
  const call = tx.callData;
  if (!call) return "it carries no contract call";
  if (!sameContract(call.contractId, want.contractId)) return "it called another contract";
  if (call.fnName !== want.fnName) return `it called ${call.fnName}, not ${want.fnName}`;
  const sent = hexOrNull(call.data);
  if (sent === null || sent !== hexOrNull(want.argsHex)) return `it called ${want.fnName} with other arguments`;
  return null;
}

export async function checkFunding(
  node: Pick<DuskNode, "transaction">,
  escrow: Pick<DuskContract, "read">,
  want: ExpectedFunding
): Promise<FundingVerdict> {
  // An unanswered read proves nothing either way, so it stays pending.
  let tx: NodeTransaction | null;
  try {
    tx = await node.transaction(want.joinTxHash);
  } catch {
    return pending("the node didn't answer");
  }
  if (!tx) return pending("not in a block yet");
  if (tx.isFinal !== true) return pending(`in block ${tx.blockHeight}, not final`);
  if (tx.error !== null) return rejected(tx.error);
  if (!tx.callData || !sameContract(tx.callData.contractId, want.contractId)) return rejected("other contract");
  if (tx.callData.fnName !== "join_match") return rejected(`other function: ${tx.callData.fnName}`);
  if (!joins(tx.callData.data, want.matchId)) return rejected("other match");

  // Reads run at the tip, so this comes after finality.
  let raw: unknown;
  try {
    raw = await escrow.read("get_match", bytes32(want.matchId));
  } catch {
    return pending("the contract couldn't be read");
  }
  let match: MatchRecord | null;
  try {
    match = decodeMatch(raw);
  } catch (error) {
    return rejected(error instanceof Error ? error.message : "unreadable match");
  }
  if (!match) return rejected("no such match on chain");
  if (match.state !== "Funded") return rejected(`state is ${match.state}`);
  if (match.white !== want.white || match.black !== want.black) return rejected("players differ");
  if (match.stakeLux !== want.stakeLux || match.whiteLux !== want.stakeLux || match.blackLux !== want.stakeLux) {
    return rejected("The entry doesn't match the amount shown.");
  }
  if (match.fundedAt !== BigInt(tx.blockHeight)) return rejected("funded in another block");
  return { status: "funded", blockHeight: tx.blockHeight, settlementDeadline: match.settlementDeadline };
}

/**
 * Looks in the block a match says it was funded in for the join that did it. This only finds a
 * hash to check: `checkFunding` still has to accept it.
 */
export async function findJoinTx(
  node: Pick<DuskNode, "query">,
  contractId: string,
  matchId: string,
  fundedAt: bigint
): Promise<string | null> {
  const data = await node.query(
    `query { block(height: ${fundedAt}) { transactions { id err tx { callData { contractId fnName data } } } } }`
  );
  const txs = fieldOf(data, "block", "transactions");
  if (!Array.isArray(txs)) return null;
  for (const tx of txs as unknown[]) {
    const call = fieldOf(tx, "tx", "callData");
    const id = fieldOf(tx, "id");
    if (
      typeof id === "string" &&
      !fieldOf(tx, "err") &&
      fieldOf(call, "fnName") === "join_match" &&
      sameContract(String(fieldOf(call, "contractId")), contractId) &&
      joins(String(fieldOf(call, "data")), matchId)
    ) {
      return id;
    }
  }
  return null;
}

export type TxProgress =
  | Readonly<{ stage: "waiting" }>
  /** In a block that can still be reverted. `error` is provisional too. */
  | Readonly<{ stage: "in_block"; tx: NodeTransaction }>
  | Readonly<{ stage: "node_unreachable" }>;

export type FinalityResult =
  | Readonly<{ status: "final"; tx: NodeTransaction }>
  | Readonly<{ status: "failed"; tx: NodeTransaction; error: string }>
  /** Says nothing about the transaction. It may still land. */
  | Readonly<{ status: "timeout" }>
  | Readonly<{ status: "stopped" }>;

/** Follows one transaction until it is final. A failed read is retried and never counts as an answer. */
export async function pollFinality(
  node: Pick<DuskNode, "transaction">,
  hash: string,
  options: {
    intervalMs?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: (progress: TxProgress) => void;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {}
): Promise<FinalityResult> {
  const { intervalMs = 2_000, timeoutMs = 300_000, signal, onProgress } = options;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const stopAt = now() + timeoutMs;

  while (!signal?.aborted) {
    let progress: TxProgress;
    try {
      const tx = await node.transaction(hash);
      if (tx?.isFinal === true) {
        return tx.error === null ? { status: "final", tx } : { status: "failed", tx, error: tx.error };
      }
      progress = tx ? { stage: "in_block", tx } : { stage: "waiting" };
    } catch {
      progress = { stage: "node_unreachable" };
    }
    if (signal?.aborted) break;
    onProgress?.(progress);
    if (now() + intervalMs > stopAt) return { status: "timeout" };
    await sleep(intervalMs);
  }
  return { status: "stopped" };
}
