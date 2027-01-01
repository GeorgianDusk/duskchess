/** Shared test parts. The accounts, signature and match ID are the golden vector from spec §8. */
import {
  createDuskContract,
  createDuskWallet,
  encodeDriverJson,
  type DuskContract,
  type DuskDataDriver,
  type DuskProvider,
  type DuskRpcRequest,
  type DuskWallet,
} from "@dusk-network/connect";
import type { DuskNode, NodeTransaction } from "@dusk-network/dusk-node";
import type { ContractEntry } from "#deployments";
import { argsOf, type EscrowAction } from "#actions";
import type { EscrowClient } from "#escrow";
import { createEscrowClient } from "#index";
import { decodeMatch, type EscrowStatus, type MatchRecord } from "#records";

export const WHITE =
  "21fgJjUnU3xLvL2GHfMZbiqeGudgBNKt9pEfuroZ78hfoyFEYBA5hGKhEjUeqT7N3ggNQ5gn7yM1ZGqtbm27hMxFc2o4on8wnhmu93tXNJf1Sk2zxh8uF2FQgMLZsKAHn9Y6";
export const BLACK =
  "pGZyfpkeZmUfVRDQocDpP9UaGavrFyVrCNWZugtEhd7sVCy3YamN6Z6U7WqATrzzAG9S68wpRnFAoXR7uA9oorP7JAjvTZiojQiVpBX9vJx3B9cRmQPY6NNWRQebSiQFPh7";
/** A valid account that isn't a player. */
export const OUTSIDER =
  "mS1dNRvQS81AJyLWxavvKPkaBMNb38iVqYnAPASANGR1sSWAty97q28pzEhLcqTRQppC8JyFDL71bg3gbAboT35SaH5bgHjMyGziwBYarYpDFVWCcijN9pUrvwcYpYLfNHu";
export const SIGNATURE = "5nLtYqdhZGnRUPotWV2qrqPiGdHVHmVdQXnADPrA2kLSqsqUYuDVJTBcg2vRNij7Qt";
export const CONTRACT = "ce".repeat(32);
export const SALT = "33".repeat(32);
export const GOLDEN_MATCH_ID = "09f0af4f03b7558bb41bab053cc5c3bd3043af7846d55612b7fc8e6da8752620";
export const MATCH_ID = "11".repeat(32);
export const GAME_HASH = "22".repeat(32);
export const TX_HASH = "ab".repeat(32);
export const STAKE = 1_000_000_000n;

/** The Phase 1 shape: 100 DUSK cap and paged reads. */
export const ENTRY: ContractEntry = {
  id: "phase1",
  label: "Current matches",
  contractId: CONTRACT,
  driverUrl: "/drivers/chess_escrow_p1_driver.wasm",
  driverSha256: "dd".repeat(32),
  supportsPaging: true,
  active: true,
};
/** The Phase 0 shape: 20 DUSK cap and no paged read. */
export const OLD_ENTRY: ContractEntry = {
  ...ENTRY,
  id: "phase0",
  label: "Older matches",
  driverUrl: "/drivers/chess_escrow_p0_driver.wasm",
  supportsPaging: false,
  active: false,
};

/** A match as the driver returns it. Funded at 1,000 with the 60-block drill window. */
export const rawMatch = (change: Record<string, unknown> = {}): Record<string, unknown> => ({
  white: WHITE,
  black: BLACK,
  creator_side: "White",
  state: "Funded",
  resolution: "Pending",
  stake_lux: 1_000_000_000,
  white_lux: 1_000_000_000,
  black_lux: 1_000_000_000,
  created_at: 990,
  join_deadline: 1_020,
  funded_at: 1_000,
  settlement_deadline: 1_060,
  verification_at: 0,
  game_hash: Array(32).fill(0),
  ...change,
});

export const CREATED = { state: "Created", black_lux: 0, funded_at: 0, settlement_deadline: 0 };

export const record = (change: Record<string, unknown> = {}): MatchRecord => decodeMatch(rawMatch(change)) as MatchRecord;

export const rawStatus = (change: Record<string, unknown> = {}): Record<string, unknown> => ({
  chain_id: 2,
  contract_id: CONTRACT,
  referee_pk: OUTSIDER,
  timing: { join_window_blocks: 30, max_game_blocks: 24, verification_hold_blocks: 12, outage_margin_blocks: 24 },
  paused: false,
  total_locked_lux: 2_000_000_000,
  match_count: 1,
  max_stake_lux: 2_000_000_000,
  max_total_locked_lux: 100_000_000_000,
  ...change,
});

export const STATUS: EscrowStatus = {
  chainId: 2,
  contractId: CONTRACT,
  refereePk: OUTSIDER,
  joinWindowBlocks: 30n,
  settlementWindowBlocks: 60n,
  outageMarginBlocks: 24n,
  paused: false,
  totalLockedLux: 2_000_000_000n,
  matchCount: 1n,
  maxStakeLux: 2_000_000_000n,
  maxTotalLockedLux: 100_000_000_000n,
};

/** A final, successful join of `MATCH_ID`. Like the real node, `callData` has no 0x. */
export const joinTx = (change: Partial<NodeTransaction> = {}): NodeTransaction => ({
  hash: TX_HASH as NodeTransaction["hash"],
  blockHeight: 1_000,
  blockTimestamp: 1_767_100_000,
  error: null,
  isFinal: true,
  gasSpent: 1_840_000n,
  type: "Moonlight",
  memo: null,
  callData: { contractId: CONTRACT, fnName: "join_match", data: MATCH_ID },
  json: null,
  ...change,
});

/** The bytes `jsonDriver` makes of a call's arguments, in hex. */
export const jsonArgs = (args: unknown): string => Buffer.from(encodeDriverJson(args)).toString("hex");

/** A final, successful transaction that made exactly this call through `jsonDriver`. */
export const txFor = (action: EscrowAction, change: Partial<NodeTransaction> = {}): NodeTransaction =>
  joinTx({ callData: { contractId: CONTRACT, fnName: action.fn, data: jsonArgs(argsOf(action)) }, ...change });

/** Passes JSON through, so a test can read exactly what the SDK handed to the driver. */
export function jsonDriver(): DuskDataDriver {
  const encode = (_: string, json: string): Uint8Array => new TextEncoder().encode(json);
  const decode = (_: string, bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));
  return {
    encodeInputFn: encode,
    decodeInputFn: decode,
    decodeOutputFn: decode,
    decodeEvent: decode,
    getSchema: () => ({}),
    getVersion: () => "test",
  };
}

export type Sent = { params: Record<string, unknown>; expected: unknown };

/** The real SDK wallet over a provider that records what it is asked to sign. */
export function fakeWallet(options: {
  account?: string;
  onSend?: () => unknown;
  /** Answers `dusk_signAuth`, which gets the challenge and the pinned context. */
  onAuth?: (params: Record<string, string>, expected: unknown) => unknown;
} = {}): { wallet: DuskWallet; sent: Sent[]; switchAccount(account: string): void } {
  const sent: Sent[] = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const profilesOf = (account: string) => [{ profileId: "p", account }];
  let profiles = profilesOf(options.account ?? WHITE);
  const network = { chainId: "dusk:2", nodeUrl: "https://testnet.nodes.dusk.network" };
  const provider = {
    isDusk: true as const,
    isAuthorized: true,
    chainId: network.chainId,
    node: network,
    get profiles() {
      return profiles;
    },
    on(event: string, handler: (payload: unknown) => void) {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(handler));
    },
    off(event: string, handler: (payload: unknown) => void) {
      listeners.get(event)?.delete(handler);
    },
    async request({ method, params, expected }: DuskRpcRequest) {
      if (method === "dusk_sendTransaction") {
        sent.push({ params: params as Record<string, unknown>, expected });
        return options.onSend ? options.onSend() : { hash: TX_HASH };
      }
      if (method === "dusk_signAuth" && options.onAuth) return options.onAuth(params as Record<string, string>, expected);
      if (method === "dusk_chainId") return network.chainId;
      if (method === "dusk_profiles") return profiles;
      if (method === "dusk_getCapabilities") return { provider: "test", ...network, methods: [] };
      return null;
    },
  };
  const wallet = createDuskWallet({ provider: provider as unknown as DuskProvider });
  return {
    wallet,
    sent,
    switchAccount(account) {
      profiles = profilesOf(account);
      for (const handler of listeners.get("profilesChanged") ?? []) handler(profiles);
    },
  };
}

export type World = {
  chainId: number | null;
  height: number;
  match: Record<string, unknown> | null;
  status: Record<string, unknown>;
  balance: bigint;
  tx: NodeTransaction | null;
  /** Every contract read, in order. */
  reads: string[];
};

export const world = (change: Partial<World> = {}): World => ({
  chainId: 2,
  height: 1_010,
  match: rawMatch(),
  status: rawStatus(),
  balance: 100_000_000_000n,
  tx: null,
  reads: [],
  ...change,
});

export function fakeNode(state: World): DuskNode {
  return {
    url: "https://testnet.nodes.dusk.network",
    info: async () => ({
      chainId: state.chainId,
      version: "1.7.5",
      json: { vm_config: { features: { HARDFORK_BOREAS: 1, BLOB: 1 } } },
    }),
    latestBlock: async () => ({ hash: "00", height: state.height, timestamp: 0 }),
    account: async () => ({ balance: state.balance, nonce: 0n, nextNonce: null }),
    transaction: async () => state.tx,
  } as unknown as DuskNode;
}

/** The app's client over the real SDK contract and wallet, with a fake chain underneath. */
export function clientOver(state: World, wallet: DuskWallet): { client: EscrowClient; contract: DuskContract } {
  const contract = createDuskContract({
    contractId: CONTRACT,
    driver: jsonDriver(),
    wallet,
    node: {
      baseUrl: "https://testnet.nodes.dusk.network",
      contractCall: async (_id: unknown, fnName: string) => {
        state.reads.push(fnName);
        const answer = fnName === "get_status" ? state.status : fnName === "get_match" ? state.match : [];
        return new TextEncoder().encode(JSON.stringify(answer));
      },
    } as unknown as NonNullable<Parameters<typeof createDuskContract>[0]["node"]>,
  });
  return { client: createEscrowClient({ entry: ENTRY, node: fakeNode(state), contract, wallet }), contract };
}

export const textOfHex = (hex: unknown): string => Buffer.from(String(hex).replace(/^0x/, ""), "hex").toString();
