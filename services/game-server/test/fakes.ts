/** The escrow contract, the signer, the gas account and the engine, with the rules the server relies on. */
import { decodeRecord } from "@duskchess/game-record";
import type { AnalyzeRequest, AnalyzeResponse } from "@duskchess/protocol/engine";
import { createHash, randomBytes } from "node:crypto";
import { ARGUMENT_BYTES, deriveMatchId, type Chain, type ChainCall, type CreateArgs, type EscrowCall, type MatchRecord, type OutcomeName } from "../src/chain.ts";
import type { Engine, Relayer, Signer, SignerStatus, Submitted } from "../src/clients.ts";

export const DUSK = 1_000_000_000n;
const U64_MAX = (1n << 64n) - 1n;
const JOIN_WINDOW = 360n;
const SETTLEMENT_WINDOW = 2_700n;
const OUTCOMES = { 1: "WhiteWin", 2: "BlackWin", 3: "Draw", 4: "Void" } as const;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export type Deposit = CreateArgs;

/** Every call gets a block of its own, and a block is final once another one follows it. */
export class FakeChain implements Chain {
  readonly contractId = "ce".repeat(32);
  height = 1_000n;
  paused = false;
  /** Reads fail, as when the node is unreachable. */
  down = false;
  cap = 100n * DUSK;
  maxStakeLux = 2n * DUSK;
  outageMarginBlocks = 2_160n;
  /** How many blocks behind the tip the last final one is. */
  finalityLag = 1n;
  /** Holds the last final block here, however many others follow. */
  frozenAt: bigint | null = null;
  signer!: FakeSigner;
  readonly balances = new Map<string, bigint>();
  readonly matches = new Map<string, Mutable<MatchRecord>>();
  readonly #blocks = new Map<bigint, ChainCall[]>();
  readonly #txs = new Map<string, { blockHeight: number; call: ChainCall }>();

  mine(blocks = 1n): void {
    this.height += blocks;
  }
  get locked(): bigint {
    return [...this.matches.values()].reduce((sum, m) => sum + m.whiteLux + m.blackLux, 0n);
  }
  lux = (account: string): bigint => this.balances.get(account) ?? 10n * DUSK;

  // ---- what the server reads

  #read<T>(value: T): Promise<T> {
    return this.down ? Promise.reject(new Error("the node is unreachable")) : Promise.resolve(structuredClone(value));
  }
  get finalized(): bigint {
    return this.frozenAt ?? this.height - this.finalityLag;
  }
  tip = () => this.#read({ height: this.height, finalized: this.finalized });
  balance = (account: string) => this.#read(this.lux(account));
  match = (id: string) => this.#read<MatchRecord | null>(this.matches.get(id) ?? null);
  callsAt = (height: bigint) => this.#read(this.#blocks.get(height) ?? []);
  status = () =>
    this.#read({
      chainId: 2,
      contractId: this.contractId,
      refereePk: "referee",
      outageMarginBlocks: this.outageMarginBlocks,
      paused: this.paused,
      totalLockedLux: this.locked,
      maxStakeLux: this.maxStakeLux,
      maxTotalLockedLux: this.cap,
    });
  transaction = (hash: string) => {
    const tx = this.#txs.get(hash);
    if (!tx) return this.#read(null);
    const { contractId, fnName, data, error } = tx.call;
    return this.#read({ blockHeight: tx.blockHeight, isFinal: BigInt(tx.blockHeight) <= this.finalized, error, callData: { contractId, fnName, data } });
  };
  encode = async (call: EscrowCall): Promise<string> => argsHex(call);
  /** The real archive ignores what is in its gaps. This one ignores white space between its words. */
  decodeCreateMatch = async (dataHex: string): Promise<CreateArgs | null> => {
    try {
      const { fn, stakeLux, ...rest } = JSON.parse(Buffer.from(dataHex, "hex").toString("utf8")) as CreateArgs & { fn: string };
      return fn === "create_match" ? { ...rest, stakeLux: BigInt(stakeLux) } : null;
    } catch {
      return null;
    }
  };

  // ---- what wallets and the gas account send

  /** Runs `effect` in a new block. A throw becomes the transaction's error, and the block exists either way. */
  include(fnName: string, data: string, effect: () => void, contractId = this.contractId): string {
    this.height++;
    let error: string | null = null;
    try {
      effect();
    } catch (failure) {
      error = `Panic: ${(failure as Error).message}`;
    }
    const call: ChainCall = { hash: randomBytes(32).toString("hex"), error, contractId, fnName, data };
    this.#blocks.set(this.height, [call]);
    this.#txs.set(call.hash, { blockHeight: Number(this.height), call });
    return call.hash;
  }

  /**
   * The blocks with this match's calls to `fns` are replaced, and nothing in the new ones says they ever ran. What they
   * did to the match is for the test to undo. Returns how many there were.
   */
  drop(matchId: string, ...fns: string[]): number {
    const gone = [...this.#txs].filter(([, { call }]) => fns.includes(call.fnName) && call.data.includes(matchId));
    for (const [hash, { blockHeight }] of gone) {
      this.#txs.delete(hash);
      this.#blocks.delete(BigInt(blockHeight));
    }
    return gone.length;
  }
  /** Where the latest successful call of `fn` about this match is. */
  heightOf(fn: string, matchId: string): bigint | null {
    const tx = [...this.#txs.values()].findLast(({ call }) => call.fnName === fn && call.error === null && call.data.includes(matchId));
    return tx ? BigInt(tx.blockHeight) : null;
  }

  /** `shown` is the call data the block shows, for a client that builds its own. The contract runs all the same. */
  create(creator: string, d: Deposit, shown: (args: string) => string = (args) => args): string {
    return this.include("create_match", shown(argsHex({ fn: "create_match", ...d })), () => {
      need(!this.paused, "Paused");
      const id = deriveMatchId(this.contractId, creator, d.salt);
      need(!this.matches.has(id), "MatchExists");
      need(d.stakeLux > 0n && 2n * d.stakeLux <= U64_MAX && (!this.maxStakeLux || d.stakeLux <= this.maxStakeLux), "StakeOutOfRange");
      this.#checkRoom(2n * d.stakeLux);
      this.#pay(creator, -d.stakeLux);
      const white = d.creatorSide === "White";
      this.matches.set(id, {
        white: white ? creator : d.opponent,
        black: white ? d.opponent : creator,
        creatorSide: d.creatorSide,
        state: "Created",
        resolution: "Pending",
        stakeLux: d.stakeLux,
        whiteLux: white ? d.stakeLux : 0n,
        blackLux: white ? 0n : d.stakeLux,
        createdAt: this.height,
        joinDeadline: this.height + JOIN_WINDOW,
        fundedAt: 0n,
        settlementDeadline: 0n,
        verificationAt: 0n,
        gameHash: "0".repeat(64),
      });
    });
  }

  #checkRoom(lux: bigint): void {
    const projected = this.locked + lux;
    need(projected <= U64_MAX && (this.cap === 0n || projected <= this.cap), "ContractCapExceeded");
  }

  join(account: string, id: string, shown: (args: string) => string = (args) => args): string {
    return this.include("join_match", shown(id), () => {
      const m = this.#get(id);
      need(!this.paused, "Paused");
      need(m.state === "Created", "WrongState");
      need(account === (m.creatorSide === "White" ? m.black : m.white), "NotOpponent");
      need(this.height < m.joinDeadline, "JoinClosed");
      this.#checkRoom(m.stakeLux);
      this.#pay(account, -m.stakeLux);
      m.whiteLux = m.blackLux = m.stakeLux;
      m.state = "Funded";
      m.fundedAt = this.height;
      m.settlementDeadline = this.height + SETTLEMENT_WINDOW;
    });
  }

  cancel(account: string, id: string): string {
    return this.include("cancel_match", id, () => {
      const m = this.#get(id);
      need(m.state === "Created", "WrongState");
      need(account === (m.creatorSide === "White" ? m.white : m.black), "NotCreator");
      m.state = "Void";
      m.resolution = "Cancelled";
    });
  }

  /** What a player's own page sends. Its arguments name nobody. */
  claim(account: string, id: string): string {
    return this.include("claim", id, () => this.#payOut(this.#get(id), account));
  }

  /** The four calls anybody may make. */
  send(call: Exclude<EscrowCall, { fn: "create_match" }>, shown: (args: string) => string = (args) => args): string {
    return this.include(call.fn, shown(argsHex(call)), () => {
      const m = this.#get(call.matchId);
      const open = m.state === "Funded" || m.state === "Verification";
      switch (call.fn) {
        case "begin_verification":
          need(m.state === "Funded", "WrongState");
          need(this.height < m.settlementDeadline, "SettlementClosed");
          need(this.signer.signed(call.signature, call.matchId, call.gameHash, null), "BadAttestation");
          Object.assign(m, { state: "Verification", verificationAt: this.height, gameHash: call.gameHash });
          return;
        case "settle": {
          need(open, "WrongState");
          need(this.height < m.settlementDeadline, "SettlementClosed");
          need(m.state === "Funded" || m.gameHash === call.gameHash, "GameHashMismatch");
          need(this.signer.signed(call.signature, call.matchId, call.gameHash, call.outcome), "BadAttestation");
          const pot = m.whiteLux + m.blackLux;
          if (call.outcome === "WhiteWin") Object.assign(m, { whiteLux: pot, blackLux: 0n });
          if (call.outcome === "BlackWin") Object.assign(m, { whiteLux: 0n, blackLux: pot });
          m.state = call.outcome === "Draw" ? "Drawn" : call.outcome === "Void" ? "Void" : "Settled";
          m.resolution = call.outcome;
          m.gameHash = call.gameHash;
          return;
        }
        case "expire":
          need(m.state === "Created" || open, "WrongState");
          need(this.height >= (open ? m.settlementDeadline : m.joinDeadline), "NotExpired");
          m.state = m.resolution = "Expired";
          return;
        case "claim_for":
          this.#payOut(m, call.player);
      }
    });
  }
  #payOut(m: Mutable<MatchRecord>, player: string): void {
    need(["Settled", "Drawn", "Void", "Expired"].includes(m.state), "NotClaimable");
    const slot = player === m.white ? "whiteLux" : player === m.black ? "blackLux" : null;
    need(slot, "NotPlayer");
    need(m[slot!] > 0n, "NothingToClaim");
    this.#pay(player, m[slot!]);
    m[slot!] = 0n;
    if (m.whiteLux + m.blackLux === 0n) m.state = "Claimed";
  }

  #get(id: string): Mutable<MatchRecord> {
    const m = this.matches.get(id);
    need(m, "UnknownMatch");
    return m!;
  }
  #pay(account: string, change: bigint): void {
    const now = this.lux(account) + change;
    need(now >= 0n, "DepositRejected");
    this.balances.set(account, now);
  }
}

function need(ok: unknown, code: string): void {
  if (!ok) throw new Error(code);
}
/** As long as the real archives, with the match ID in front, and different for every other argument. */
function argsHex(call: EscrowCall): string {
  const text = JSON.stringify(call, (_, value: unknown) => (typeof value === "bigint" ? String(value) : value));
  if (call.fn === "expire") return call.matchId;
  if (call.fn === "create_match") return Buffer.from(text).toString("hex");
  const size = call.fn === "begin_verification" ? 168 : ARGUMENT_BYTES[call.fn];
  return (call.matchId + createHash("sha256").update(text).digest("hex").repeat(8)).slice(0, size * 2);
}

/** Follows §2.5: strict records, only the board result or `Void`, one decision per match and domain, ever. */
export class FakeSigner implements Signer {
  readonly #chain: FakeChain;
  journal = new Map<string, { gameHash: string; outcome: OutcomeName | null; signature: string }>();
  requests = 0;
  /** What the server's token may do. Signers from before that was asked don't say. */
  role: SignerStatus["role"] = "signer";
  /** Thrown instead of signing, as when the token isn't good for that. */
  refusal: Error | null = null;

  constructor(chain: FakeChain) {
    this.#chain = chain;
    chain.signer = this;
  }

  signed = (signature: string, matchId: string, gameHash: string, outcome: OutcomeName | null): boolean =>
    signature === signatureOf(matchId, gameHash, outcome) && this.journal.get(`${matchId}:${outcome ? "settle" : "verify"}`)?.signature === signature;

  verify = async (matchId: string, record: Uint8Array) => this.#sign(matchId, record, null);
  settle = async (matchId: string, record: Uint8Array, outcome: OutcomeName) => this.#sign(matchId, record, outcome);
  status = async (): Promise<SignerStatus> => ({
    refereePk: "referee",
    contractId: this.#chain.contractId,
    journalEntries: this.journal.size,
    nodeTip: Number(this.#chain.height),
    ...(this.role ? { role: this.role } : {}),
  });

  #sign(matchId: string, bytes: Uint8Array, outcome: OutcomeName | null) {
    this.requests++;
    if (this.refusal) throw this.refusal;
    const record = decodeRecord(bytes);
    need(record.chainId === 2 && record.contractId === this.#chain.contractId && record.matchId === matchId, "record binding mismatch");
    need(outcome === null || outcome === "Void" || outcome === OUTCOMES[record.result], "outcome mismatch");
    const match = this.#chain.matches.get(matchId);
    need(match?.state === "Funded" || (outcome && match?.state === "Verification"), `cannot sign in state ${match?.state}`);
    need(match!.fundedAt < this.#chain.height, "funding is not final");
    need(this.#chain.height + 6n <= match!.settlementDeadline, "too close to the deadline");
    const gameHash = createHash("sha256").update(bytes).digest("hex");
    for (const [key, decision] of this.journal) {
      if (!key.startsWith(matchId)) continue;
      need(decision.gameHash === gameHash, "another game hash is on record");
      if (key.endsWith("settle") && outcome) need(decision.outcome === outcome, "another outcome is on record");
    }
    const signature = signatureOf(matchId, gameHash, outcome);
    this.journal.set(`${matchId}:${outcome ? "settle" : "verify"}`, { gameHash, outcome, signature });
    return { gameHash, signature };
  }
}

const signatureOf = (matchId: string, gameHash: string, outcome: OutcomeName | null): string =>
  createHash("sha256").update(`${matchId}${gameHash}${outcome}`).digest("hex").replaceAll("0", "z");

export class FakeRelayer implements Relayer {
  readonly calls: Exclude<EscrowCall, { fn: "create_match" }>[] = [];
  /** For each call, whether an earlier attempt at it was reported as lost. */
  readonly lost: boolean[] = [];
  /** "refuse" fails before anything is sent. */
  mode: "ok" | "refuse" = "ok";
  /** Calls to this function get a hash that never lands. */
  dropped: EscrowCall["fn"] | null = null;
  /** Nonces that an earlier process used, as the server reports them after a restart. */
  readonly reserved: bigint[] = [];
  nonce = 0n;
  readonly #chain: FakeChain;

  constructor(chain: FakeChain) {
    this.#chain = chain;
  }
  taken = (nonce: bigint): void => void this.reserved.push(nonce);
  submit = async (call: Exclude<EscrowCall, { fn: "create_match" }>, { lost = false }: { lost?: boolean } = {}): Promise<Submitted> => {
    if (this.mode === "refuse") throw new Error("no gas left");
    this.calls.push(call);
    this.lost.push(lost);
    const txHash = this.dropped === call.fn ? randomBytes(32).toString("hex") : this.#chain.send(call);
    return { txHash, nonce: ++this.nonce };
  };
  /** How often it was asked for this call. */
  count = (fn: EscrowCall["fn"], matchId: string): number => this.calls.filter((c) => c.fn === fn && c.matchId === matchId).length;
}

export class FakeEngine implements Engine {
  status: AnalyzeResponse["status"] | "down" = "CLEAR";
  readonly requests: AnalyzeRequest[] = [];

  analyze = async (request: AnalyzeRequest): Promise<AnalyzeResponse> => {
    this.requests.push(request);
    if (this.status === "down") throw new Error("connection refused");
    const failed = this.status === "FAILED";
    return {
      matchId: request.matchId,
      status: this.status,
      engine: "Fakefish 1",
      engineSha256: "ab".repeat(32),
      params: { calibrated: false },
      white: null,
      black: null,
      durationMs: 1,
      error: failed ? "TIMEOUT" : null,
    };
  };
  /** The health check doesn't answer before this does. */
  busy: Promise<void> = Promise.resolve();
  health = async (): Promise<void> => {
    await this.busy;
    if (this.status === "down" || this.status === "FAILED") throw new Error("connection refused");
  };
}
