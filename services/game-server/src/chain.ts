/**
 * What the server reads from `dusk:2`. Decoding and `checkFunding` follow Phase 0's `records.ts` and
 * `funding.ts`: exact values only, and a match counts as funded only when every fact agrees.
 */
import {
  accountToHex,
  bytesToHex,
  createDuskContract,
  createDuskNodeClient,
  hexToBytes,
  loadWasmDataDriver,
  normalizeContractId,
} from "@dusk-network/connect";
import { createDuskNode, fieldOf, type NodeTransaction } from "@dusk-network/dusk-node";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const U64_MAX = (1n << 64n) - 1n;
const CHAIN_NUMBER = 2;

/** The contract answered with something this build doesn't understand. */
export class ValueError extends Error {
  override readonly name = "ValueError";
}

const MATCH_STATES = ["Created", "Funded", "Verification", "Settled", "Drawn", "Void", "Expired", "Claimed"] as const;
const RESOLUTIONS = ["Pending", "WhiteWin", "BlackWin", "Draw", "Void", "Expired", "Cancelled"] as const;
export type MatchState = (typeof MATCH_STATES)[number];
export type Resolution = (typeof RESOLUTIONS)[number];
export type OutcomeName = "WhiteWin" | "BlackWin" | "Draw" | "Void";

export type MatchRecord = Readonly<{
  white: string;
  black: string;
  creatorSide: "White" | "Black";
  state: MatchState;
  resolution: Resolution;
  stakeLux: bigint;
  whiteLux: bigint;
  blackLux: bigint;
  createdAt: bigint;
  joinDeadline: bigint;
  fundedAt: bigint;
  settlementDeadline: bigint;
  verificationAt: bigint;
  gameHash: string;
}>;

export type EscrowStatus = Readonly<{
  chainId: number;
  contractId: string;
  refereePk: string;
  outageMarginBlocks: bigint;
  paused: boolean;
  totalLockedLux: bigint;
  maxStakeLux: bigint;
  maxTotalLockedLux: bigint;
}>;

/** Both heights come from one answer. Read them before the contract, so finality can't be claimed for a later state. */
export type Tip = Readonly<{ height: bigint; finalized: bigint }>;

/** A contract call that a block contains, with its result. */
export type ChainCall = Readonly<{ hash: string; error: string | null; contractId: string; fnName: string; data: string }>;

export type EscrowCall =
  | Readonly<{ fn: "create_match"; salt: string; opponent: string; creatorSide: "White" | "Black"; stakeLux: bigint }>
  | Readonly<{ fn: "begin_verification"; matchId: string; gameHash: string; signature: string }>
  | Readonly<{ fn: "settle"; matchId: string; outcome: OutcomeName; gameHash: string; signature: string }>
  | Readonly<{ fn: "expire"; matchId: string }>
  | Readonly<{ fn: "claim_for"; matchId: string; player: string }>;

export type CreateArgs = Readonly<{ salt: string; opponent: string; creatorSide: "White" | "Black"; stakeLux: bigint }>;

export type Chain = Readonly<{
  /** 64 lowercase hex characters. */
  contractId: string;
  tip(): Promise<Tip>;
  status(): Promise<EscrowStatus>;
  balance(account: string): Promise<bigint>;
  /** Null only when the contract itself says there is no such match. Throws `ValueError` if it can't be decoded. */
  match(matchId: string): Promise<MatchRecord | null>;
  transaction(hash: string): Promise<Pick<NodeTransaction, "blockHeight" | "isFinal" | "error" | "callData"> | null>;
  callsAt(height: bigint): Promise<ChainCall[]>;
  /** The exact argument bytes in hex. */
  encode(call: EscrowCall): Promise<string>;
  /** What the contract read from the bytes of a `create_match`. Null if that isn't one it could have taken as it says. */
  decodeCreateMatch?(dataHex: string): Promise<CreateArgs | null>;
}>;

// ---------------------------------------------------------------- values

export function toU64(value: unknown, label: string): bigint {
  let n: bigint;
  if (typeof value === "bigint") n = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === "string" && /^(?:0|[1-9]\d{0,19})$/.test(value)) n = BigInt(value);
  else throw new ValueError(`${label} is not an exact integer`);
  if (n < 0n || n > U64_MAX) throw new ValueError(`${label} is outside the u64 range`);
  return n;
}

const objectOf = (raw: unknown, label: string): Record<string, unknown> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ValueError(`${label} can't be read`);
  return raw as Record<string, unknown>;
};
const textOf = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value === "") throw new ValueError(`${label} is missing`);
  return value;
};
function oneOf<const T extends readonly string[]>(known: T, value: unknown, label: string): T[number] {
  const found = known.find((name) => name === value);
  if (found === undefined) throw new ValueError(`${label} is not a known value`);
  return found;
}
/** `[u8; 32]` as the driver takes it. A `Uint8Array` would serialise as an object. */
const bytes32 = (hex: string): number[] => {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new ValueError("expected 32 bytes of lowercase hex");
  return Array.from(hexToBytes(hex));
};

export function decodeMatch(raw: unknown): MatchRecord | null {
  if (raw === null) return null;
  const m = objectOf(raw, "the match");
  if (!Array.isArray(m.game_hash) || m.game_hash.length !== 32) throw new ValueError("game_hash is not 32 bytes");
  return {
    white: textOf(m.white, "white"),
    black: textOf(m.black, "black"),
    creatorSide: oneOf(["White", "Black"], m.creator_side, "the creator's side"),
    state: oneOf(MATCH_STATES, m.state, "the match state"),
    resolution: oneOf(RESOLUTIONS, m.resolution, "the resolution"),
    stakeLux: toU64(m.stake_lux, "stake_lux"),
    whiteLux: toU64(m.white_lux, "white_lux"),
    blackLux: toU64(m.black_lux, "black_lux"),
    createdAt: toU64(m.created_at, "created_at"),
    joinDeadline: toU64(m.join_deadline, "join_deadline"),
    fundedAt: toU64(m.funded_at, "funded_at"),
    settlementDeadline: toU64(m.settlement_deadline, "settlement_deadline"),
    verificationAt: toU64(m.verification_at, "verification_at"),
    gameHash: bytesToHex(m.game_hash as number[]),
  };
}

export function decodeStatus(raw: unknown): EscrowStatus {
  const s = objectOf(raw, "the escrow status");
  if (typeof s.paused !== "boolean") throw new ValueError("paused is not a known value");
  return {
    chainId: Number(toU64(s.chain_id, "chain_id")),
    contractId: normalizeContractId(textOf(s.contract_id, "contract_id")).slice(2),
    refereePk: textOf(s.referee_pk, "referee_pk"),
    outageMarginBlocks: toU64(objectOf(s.timing, "the timing").outage_margin_blocks, "outage_margin_blocks"),
    paused: s.paused,
    totalLockedLux: toU64(s.total_locked_lux, "total_locked_lux"),
    maxStakeLux: toU64(s.max_stake_lux, "max_stake_lux"),
    maxTotalLockedLux: toU64(s.max_total_locked_lux, "max_total_locked_lux"),
  };
}

/** `SHA-256("DUSKCHESS_MATCH_V1" ‖ contract_id ‖ creator[96] ‖ salt)`, as the contract derives it. */
export const deriveMatchId = (contractId: string, creator: string, salt: string): string =>
  createHash("sha256")
    .update("DUSKCHESS_MATCH_V1")
    .update(Buffer.from(bytes32(contractId)))
    .update(Buffer.from(accountToHex(creator).slice(2), "hex"))
    .update(Buffer.from(bytes32(salt)))
    .digest("hex");

// ---------------------------------------------------------------- funding evidence

const sameContract = (a: string, b: string): boolean => {
  try {
    return normalizeContractId(a) === normalizeContractId(b);
  } catch {
    return false;
  }
};
const hexOrNull = (data: string): string | null => {
  try {
    return bytesToHex(hexToBytes(data));
  } catch {
    return null;
  }
};

/**
 * Whether a call carried exactly these arguments. The contract reads a fixed-size archive from the end of what it is
 * sent, so it also runs a call with extra bytes in front. Such a call counts here too, or anyone could make a
 * deposit that is real on chain and that we never recognise.
 */
function carries(data: string, argsHex: string): boolean {
  const sent = hexOrNull(data);
  return sent !== null && argsHex !== "" && sent.length % 2 === 0 && argsHex.length % 2 === 0 && sent.endsWith(argsHex);
}

export type ExpectedFunding = Readonly<{ joinTxHash: string; matchId: string; white: string; black: string; stakeLux: bigint }>;
export type FundingVerdict =
  | Readonly<{ status: "pending" | "rejected"; why: string }>
  | Readonly<{ status: "funded"; blockHeight: number; settlementDeadline: bigint }>;

/**
 * A hash, an event or "executed" proves nothing. A match is funded only when the join is final, succeeded,
 * called this contract for this match, and the contract's own state agrees.
 */
export async function checkFunding(chain: Pick<Chain, "contractId" | "transaction" | "match">, want: ExpectedFunding): Promise<FundingVerdict> {
  const pending = (why: string): FundingVerdict => ({ status: "pending", why });
  const rejected = (why: string): FundingVerdict => ({ status: "rejected", why });

  // An unanswered read proves nothing either way, so it stays pending.
  let tx: Awaited<ReturnType<Chain["transaction"]>>;
  try {
    tx = await chain.transaction(want.joinTxHash);
  } catch {
    return pending("the node didn't answer");
  }
  if (!tx) return pending("not in a block yet");
  if (tx.isFinal !== true) return pending(`in block ${tx.blockHeight}, not final`);
  if (tx.error !== null) return rejected(tx.error);
  if (!tx.callData || !sameContract(tx.callData.contractId, chain.contractId)) return rejected("other contract");
  if (tx.callData.fnName !== "join_match") return rejected(`other function: ${tx.callData.fnName}`);
  if (!carries(tx.callData.data, want.matchId)) return rejected("other match");

  // Reads run at the tip, so this comes after finality.
  let match: MatchRecord | null;
  try {
    match = await chain.match(want.matchId);
  } catch (error) {
    return error instanceof ValueError ? rejected(error.message) : pending("the contract couldn't be read");
  }
  if (!match) return rejected("no such match on chain");
  if (match.state !== "Funded") return rejected(`state is ${match.state}`);
  if (match.white !== want.white || match.black !== want.black) return rejected("players differ");
  if (match.stakeLux !== want.stakeLux || match.whiteLux !== want.stakeLux || match.blackLux !== want.stakeLux) return rejected("stake differs");
  if (match.fundedAt !== BigInt(tx.blockHeight)) return rejected("funded in another block");
  return { status: "funded", blockHeight: tx.blockHeight, settlementDeadline: match.settlementDeadline };
}

/** The successful call in a block that did exactly this, whoever told us about it. */
export async function findCall(chain: Pick<Chain, "contractId" | "callsAt">, height: bigint, fnName: string, argsHex: string): Promise<string | null> {
  const found = (await chain.callsAt(height)).find(
    (call) => call.error === null && call.fnName === fnName && sameContract(call.contractId, chain.contractId) && carries(call.data, argsHex)
  );
  return found?.hash ?? null;
}

/**
 * The successful `create_match` in a block with these terms. Whatever built it may have left anything in the bytes that
 * an archive skips between its fields. The contract doesn't read those, so they can't make it another deposit.
 */
export async function findCreate(
  chain: Pick<Chain, "contractId" | "callsAt" | "encode" | "decodeCreateMatch">,
  height: bigint,
  want: CreateArgs
): Promise<string | null> {
  const exact = await chain.encode({ fn: "create_match", ...want });
  for (const call of await chain.callsAt(height)) {
    if (call.error !== null || call.fnName !== "create_match" || !sameContract(call.contractId, chain.contractId)) continue;
    if (carries(call.data, exact)) return call.hash;
    const sent = await chain.decodeCreateMatch?.(call.data);
    if (sent && sent.salt === want.salt && sent.opponent === want.opponent && sent.creatorSide === want.creatorSide && sent.stakeLux === want.stakeLux) {
      return call.hash;
    }
  }
  return null;
}

/** How long the arguments of these calls are as the contract reads them. The match ID always comes first. */
export const ARGUMENT_BYTES = { settle: 176, claim: 32, claim_for: 232 } as const;

/**
 * Every successful call of these functions about one match in a block, whoever sent it. The other arguments don't matter:
 * the contract took them, and the match itself says what came of it.
 */
export async function findCalls(
  chain: Pick<Chain, "contractId" | "callsAt">,
  height: bigint,
  fns: readonly (keyof typeof ARGUMENT_BYTES)[],
  matchId: string
): Promise<string[]> {
  return (await chain.callsAt(height)).flatMap((call) => {
    const fn = fns.find((name) => name === call.fnName);
    if (!fn || call.error !== null || !sameContract(call.contractId, chain.contractId)) return [];
    const sent = hexOrNull(call.data) ?? "";
    const size = ARGUMENT_BYTES[fn] * 2;
    return sent.length >= size && sent.slice(-size).startsWith(matchId) ? [call.hash] : [];
  });
}

// ---------------------------------------------------------------- the real chain

export function callArguments(call: EscrowCall): unknown {
  switch (call.fn) {
    case "create_match":
      return { salt: bytes32(call.salt), opponent: call.opponent, creator_side: call.creatorSide, stake_lux: call.stakeLux };
    case "begin_verification":
      return { match_id: bytes32(call.matchId), game_hash: bytes32(call.gameHash), signature: call.signature };
    case "settle":
      return { match_id: bytes32(call.matchId), outcome: call.outcome, game_hash: bytes32(call.gameHash), signature: call.signature };
    case "expire":
      return bytes32(call.matchId);
    case "claim_for":
      return [bytes32(call.matchId), call.player];
  }
}

/** Where the archive of `create_match` ends, and the bytes in it that belong to no field. */
const CREATE_BYTES = 248;
const CREATE_PADDING = [[225, 232], [241, 248]] as const;

type NodeOptions = Readonly<{ nodeUrl: string; fetch?: typeof fetch }>;

/** The part that needs no contract. Every read first makes sure, once, that this is a node of `dusk:2`. */
function openNode({ nodeUrl, fetch }: NodeOptions) {
  const node = createDuskNode({ url: nodeUrl, ...(fetch ? { fetch } : {}) });
  // Every read shares one successful check. A failed one is forgotten, so the next read tries again.
  let checked: Promise<void> | null = null;
  const onTestnet = (): Promise<void> =>
    (checked ??= (async () => {
      const { chainId } = await node.info();
      if (chainId !== CHAIN_NUMBER) throw new Error(`the node is on chain ${chainId}, not dusk:2`);
    })().catch((error: unknown) => {
      checked = null;
      throw error;
    }));
  const tip = async (): Promise<Tip> => {
    await onTestnet();
    const pair = fieldOf(await node.query("query { lastBlockPair { json } }"), "lastBlockPair", "json");
    const heightOf = (name: string): bigint => {
      const block = fieldOf(pair, name);
      return toU64(Array.isArray(block) ? block[0] : null, name);
    };
    const now = { height: heightOf("last_block"), finalized: heightOf("last_finalized_block") };
    if (now.finalized > now.height) throw new ValueError("the final block is above the tip");
    return now;
  };
  return { node, onTestnet, tip };
}

/** How high the chain is, for a program that needs nothing else from it. */
export const readTip = (options: NodeOptions): Promise<Tip> => openNode(options).tip();

/** Opens the pinned contract. The SDK hashes the driver against the pin before it runs it. */
export async function openChain(options: NodeOptions & Readonly<{ contractId: string; driverPath: string; driverSha256: string }>): Promise<Chain> {
  const { node, onTestnet, tip } = openNode(options);
  const driver = await loadWasmDataDriver(new Uint8Array(await readFile(options.driverPath)), { sha256: options.driverSha256 });
  // A driver passed in ready-made has to be started by whoever loaded it.
  driver.init?.();
  const contract = createDuskContract({
    contractId: `0x${options.contractId}`,
    driver,
    node: createDuskNodeClient({ baseUrl: options.nodeUrl, ...(options.fetch ? { fetch: options.fetch } : {}) }),
  });
  const encode = async (call: EscrowCall): Promise<string> => bytesToHex(await contract.encode(call.fn, callArguments(call)));

  return {
    contractId: options.contractId,
    tip,
    async status() {
      await onTestnet();
      const status = decodeStatus(await contract.read("get_status"));
      if (status.chainId !== CHAIN_NUMBER || status.contractId !== options.contractId) throw new ValueError("the contract is not the configured one");
      return status;
    },
    async balance(account) {
      await onTestnet();
      return (await node.account(account)).balance;
    },
    async match(matchId) {
      await onTestnet();
      return decodeMatch(await contract.read("get_match", bytes32(matchId)));
    },
    async transaction(hash) {
      await onTestnet();
      return node.transaction(hash);
    },
    async callsAt(height) {
      await onTestnet();
      const data = await node.query(`query { block(height: ${height}) { transactions { id err tx { callData { contractId fnName data } } } } }`);
      const txs = fieldOf(data, "block", "transactions");
      return (Array.isArray(txs) ? (txs as unknown[]) : []).flatMap((tx) => {
        const call = fieldOf(tx, "tx", "callData");
        const hash = fieldOf(tx, "id");
        if (!call || typeof hash !== "string") return [];
        const err = fieldOf(tx, "err");
        return [
          {
            hash: hash.replace(/^0x/, "").toLowerCase(),
            error: err === null || err === undefined ? null : String(err),
            contractId: String(fieldOf(call, "contractId")),
            fnName: String(fieldOf(call, "fnName")),
            data: String(fieldOf(call, "data")),
          },
        ];
      });
    },
    encode,
    async decodeCreateMatch(dataHex) {
      try {
        const sent = hexToBytes(dataHex).slice(-CREATE_BYTES);
        const raw = objectOf(driver.decodeInputFn("create_match", sent), "create_match");
        if (!Array.isArray(raw.salt)) return null;
        const args: CreateArgs = {
          salt: bytesToHex(raw.salt as number[]),
          opponent: textOf(raw.opponent, "opponent"),
          creatorSide: oneOf(["White", "Black"], raw.creator_side, "the creator's side"),
          stakeLux: toU64(raw.stake_lux, "stake_lux"),
        };
        // Only the gaps may differ from what we would send. The driver names a key by half of its bytes, and the contract
        // compares all of them: with the other half wrong, a match shows our opponent and refuses their deposit.
        for (const [from, to] of CREATE_PADDING) sent.fill(0, from, to);
        return bytesToHex(sent) === (await encode({ fn: "create_match", ...args })) ? args : null;
      } catch {
        return null;
      }
    },
  };
}
