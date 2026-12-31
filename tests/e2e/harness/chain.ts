/**
 * A small `dusk:2` with one escrow in it. The rules follow `contracts/chess-escrow/src/lib.rs` check by check, in the
 * same order and with the same error codes. Arguments are decoded by the real Phase 1 driver, gas is charged, and no
 * LUX can appear or vanish.
 *
 * It is not the compiled contract. That one runs in `contracts/chess-escrow/tests`.
 */
import type { MatchRecord, Side } from "@duskchess/escrow-client";
import type { DuskDataDriver } from "@dusk-network/connect";
import { createHash, randomBytes } from "node:crypto";
import { CONTRACT_ID, REFEREE, base58 } from "./accounts.ts";
import { attestation, keyBytes, sign, type Outcome } from "./signatures.ts";

/** P1-D2, in blocks. */
export const TIMING = { joinWindow: 360n, maxGame: 360n, verificationHold: 180n, outageMargin: 2_160n } as const;
const SETTLEMENT_WINDOW = TIMING.maxGame + TIMING.verificationHold + TIMING.outageMargin;
const U64_MAX = (1n << 64n) - 1n;
/** What a call that works costs. One that fails burns its whole limit, as on the real chain. */
const GAS_SPENT = 1_840_000n;

export type Transaction = Readonly<{
  hash: string;
  signer: string;
  nonce: bigint;
  gasLimit: bigint;
  gasPrice: bigint;
  deposit: bigint;
  contractId: string;
  fnName: string;
  /** Exactly the bytes that were sent, in hex. */
  data: string;
}>;
export type Receipt = Readonly<{ tx: Transaction; blockHeight: bigint; error: string | null; gasSpent: bigint }>;
type Writable<T> = { -readonly [K in keyof T]: T[K] };

const need = (ok: unknown, code: string): void => {
  if (!ok) throw new Error(code);
};
const hexOf = (bytes: unknown): string => Buffer.from(bytes as number[]).toString("hex");
const isOpen = (m: MatchRecord): boolean => m.state === "Funded" || m.state === "Verification";

export class Chain {
  readonly maxStakeLux: bigint;
  readonly maxTotalLockedLux: bigint;
  height = 10_000n;
  paused = false;
  readonly matches = new Map<string, Writable<MatchRecord>>();
  readonly receipts = new Map<string, Receipt>();
  readonly #driver: DuskDataDriver;
  readonly #accounts = new Map<string, { balance: bigint; nonce: bigint }>();
  #waiting: Transaction[] = [];
  #burned = 0n;
  #supply = 0n;
  /** `total_locked_lux`, counted the way the contract counts it. */
  locked = 0n;
  #finalized = 9_998n;
  #held = false;
  #timer: NodeJS.Timeout | null = null;

  constructor(driver: DuskDataDriver, { maxStakeLux = 0n, maxTotalLockedLux = 0n } = {}) {
    need(maxStakeLux >= 0n && maxStakeLux * 2n <= U64_MAX, "InvalidCaps");
    need(maxTotalLockedLux <= U64_MAX && (maxTotalLockedLux === 0n || maxStakeLux * 2n <= maxTotalLockedLux), "InvalidCaps");
    this.maxStakeLux = maxStakeLux;
    this.maxTotalLockedLux = maxTotalLockedLux;
    this.#driver = driver;
  }

  // ---------------------------------------------------------------- blocks

  /** A block every `ms`, until `stop`. */
  start(ms: number): void {
    this.#timer ??= setInterval(() => this.mine(), ms);
  }
  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** The last final block is two behind the tip, unless a test holds it back. */
  get finalized(): bigint {
    return this.#finalized;
  }
  holdFinality(): void {
    this.#held = true;
  }
  releaseFinality(): void {
    this.#held = false;
    this.#finalize();
  }
  #finalize(): void {
    if (!this.#held) this.#finalized = this.height - 2n;
  }

  mine(): void {
    this.height++;
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const tx of waiting) {
      // One account's transactions run in the order of their nonces, and a gap waits.
      if (tx.nonce === this.#account(tx.signer).nonce + 1n) this.#execute(tx);
      else this.#waiting.push(tx);
    }
    this.#finalize();
    this.check();
  }

  /** Jumps to a height, as if that many empty blocks had passed. */
  advanceTo(height: bigint): void {
    if (height <= this.height) throw new Error(`the chain is at ${this.height}, past ${height}`);
    this.height = height - 1n;
    this.mine();
  }

  receiptsIn(height: bigint): Receipt[] {
    return [...this.receipts.values()].filter((r) => r.blockHeight === height);
  }

  // ---------------------------------------------------------------- accounts

  #account(address: string): { balance: bigint; nonce: bigint } {
    const found = this.#accounts.get(address) ?? { balance: 0n, nonce: 0n };
    this.#accounts.set(address, found);
    return found;
  }
  endow(address: string, lux: bigint): void {
    this.#account(address).balance += lux;
    this.#supply += lux;
  }
  balance = (address: string): bigint => this.#account(address).balance;
  nonce = (address: string): bigint => this.#account(address).nonce;
  /** Everything this account ever sent that is in a block, oldest first. */
  sentBy = (address: string): Receipt[] => [...this.receipts.values()].filter((r) => r.tx.signer === address);
  gasPaidBy = (address: string): bigint => this.sentBy(address).reduce((sum, r) => sum + r.gasSpent * r.tx.gasPrice, 0n);

  /** Every LUX is in an account, in the escrow or burned as gas. */
  check(): void {
    const held = [...this.matches.values()].reduce((sum, m) => sum + m.whiteLux + m.blackLux, 0n);
    if (held !== this.locked) throw new Error(`total_locked_lux is ${this.locked}, but the matches hold ${held}`);
    const inAccounts = [...this.#accounts.values()].reduce((sum, a) => sum + a.balance, 0n);
    if (inAccounts + this.locked + this.#burned !== this.#supply) throw new Error("LUX appeared or vanished");
  }

  // ---------------------------------------------------------------- transactions

  /** What the node checks before it passes a transaction on. Throws in words. */
  propagate(sent: Omit<Transaction, "hash">): string {
    const { balance, nonce } = this.#account(sent.signer);
    if (sent.nonce <= nonce || this.#waiting.some((w) => w.signer === sent.signer && w.nonce === sent.nonce)) throw new Error("nonce already used");
    if (sent.gasPrice < 1n || balance < sent.deposit + sent.gasLimit * sent.gasPrice) throw new Error("not enough balance");
    const tx = { ...sent, hash: randomBytes(32).toString("hex") };
    this.#waiting.push(tx);
    return tx.hash;
  }

  #execute(tx: Transaction): void {
    const account = this.#account(tx.signer);
    account.nonce = tx.nonce;
    const before = { matches: structuredClone([...this.matches]), locked: this.locked, paused: this.paused };
    const balances = structuredClone([...this.#accounts]);
    let error: string | null = null;
    let left = tx.deposit;
    try {
      need(tx.contractId === CONTRACT_ID, "UnknownContract");
      this.#call(tx, (lux) => {
        need(left === lux, "DepositRejected");
        left = 0n;
        this.#account(tx.signer).balance -= lux;
      });
      need(left === 0n, "DepositRejected");
    } catch (failure) {
      // A panic undoes everything but the gas.
      error = `Panic: ${(failure as Error).message}`;
      this.matches.clear();
      for (const [id, match] of before.matches) this.matches.set(id, match);
      this.#accounts.clear();
      for (const [address, held] of balances) this.#accounts.set(address, held);
      ({ locked: this.locked, paused: this.paused } = before);
    }
    const gasSpent = error === null ? GAS_SPENT : tx.gasLimit;
    this.#account(tx.signer).balance -= gasSpent * tx.gasPrice;
    this.#burned += gasSpent * tx.gasPrice;
    this.receipts.set(tx.hash, { tx, blockHeight: this.height, error, gasSpent });
  }

  // ---------------------------------------------------------------- the contract

  #call({ signer, fnName, data }: Transaction, takeDeposit: (lux: bigint) => void): void {
    const now = this.height;
    const args = this.#driver.decodeInputFn(fnName, new Uint8Array(Buffer.from(data, "hex"))) as never;
    const lock = (lux: bigint): void => {
      // Check both seats on creation, but lock only the deposit sent by this call.
      const projected = this.locked + (fnName === "create_match" ? 2n * lux : lux);
      need(projected <= U64_MAX && (this.maxTotalLockedLux === 0n || projected <= this.maxTotalLockedLux), "ContractCapExceeded");
      this.locked += lux;
    };
    const find = (id: string): Writable<MatchRecord> => {
      const found = this.matches.get(id);
      need(found, "UnknownMatch");
      return found!;
    };
    switch (fnName) {
      case "create_match": {
        const a = args as { salt: number[]; opponent: string; creator_side: Side; stake_lux: number | string };
        const stakeLux = BigInt(a.stake_lux);
        need(!this.paused, "Paused");
        need(a.opponent !== signer, "SelfMatch");
        need(stakeLux > 0n && (this.maxStakeLux === 0n || stakeLux <= this.maxStakeLux) && stakeLux * 2n <= U64_MAX, "StakeOutOfRange");
        const id = createHash("sha256")
          .update("DUSKCHESS_MATCH_V1")
          .update(Buffer.from(CONTRACT_ID, "hex"))
          .update(keyBytes(signer))
          .update(Buffer.from(a.salt))
          .digest("hex");
        need(!this.matches.has(id), "MatchExists");
        lock(stakeLux);
        const white = a.creator_side === "White";
        this.matches.set(id, {
          white: white ? signer : a.opponent,
          black: white ? a.opponent : signer,
          creatorSide: a.creator_side,
          state: "Created",
          resolution: "Pending",
          stakeLux,
          whiteLux: white ? stakeLux : 0n,
          blackLux: white ? 0n : stakeLux,
          createdAt: now,
          joinDeadline: now + TIMING.joinWindow,
          fundedAt: 0n,
          settlementDeadline: 0n,
          verificationAt: 0n,
          gameHash: "00".repeat(32),
        });
        return takeDeposit(stakeLux);
      }
      case "join_match": {
        need(!this.paused, "Paused");
        const m = find(hexOf(args));
        need(m.state === "Created", "WrongState");
        need(now < m.joinDeadline, "JoinClosed");
        need(signer === (m.creatorSide === "White" ? m.black : m.white), "NotOpponent");
        m.whiteLux = m.blackLux = m.stakeLux;
        Object.assign(m, { state: "Funded", fundedAt: now, settlementDeadline: now + SETTLEMENT_WINDOW });
        lock(m.stakeLux);
        return takeDeposit(m.stakeLux);
      }
      case "cancel_match": {
        const m = find(hexOf(args));
        need(m.state === "Created", "WrongState");
        need(signer === (m.creatorSide === "White" ? m.white : m.black), "NotCreator");
        return void Object.assign(m, { state: "Void", resolution: "Cancelled" });
      }
      case "begin_verification": {
        const a = args as { match_id: number[]; game_hash: number[]; signature: string };
        const [matchId, gameHash] = [hexOf(a.match_id), hexOf(a.game_hash)];
        const m = find(matchId);
        need(m.state === "Funded", "WrongState");
        need(now < m.settlementDeadline, "SettlementClosed");
        need(this.#attested(m, matchId, gameHash, null, a.signature), "BadAttestation");
        return void Object.assign(m, { state: "Verification", verificationAt: now, gameHash });
      }
      case "settle": {
        const a = args as { match_id: number[]; outcome: Outcome; game_hash: number[]; signature: string };
        const [matchId, gameHash] = [hexOf(a.match_id), hexOf(a.game_hash)];
        const m = find(matchId);
        need(isOpen(m), "WrongState");
        need(now < m.settlementDeadline, "SettlementClosed");
        need(m.state === "Funded" || m.gameHash === gameHash, "GameHashMismatch");
        need(this.#attested(m, matchId, gameHash, a.outcome, a.signature), "BadAttestation");
        const pot = m.whiteLux + m.blackLux;
        if (a.outcome === "WhiteWin") Object.assign(m, { whiteLux: pot, blackLux: 0n });
        if (a.outcome === "BlackWin") Object.assign(m, { whiteLux: 0n, blackLux: pot });
        const state = a.outcome === "Draw" ? "Drawn" : a.outcome === "Void" ? "Void" : "Settled";
        return void Object.assign(m, { state, resolution: a.outcome, gameHash });
      }
      case "expire": {
        const m = find(hexOf(args));
        need(m.state === "Created" || isOpen(m), "WrongState");
        need(now >= (m.state === "Created" ? m.joinDeadline : m.settlementDeadline), "NotExpired");
        return void Object.assign(m, { state: "Expired", resolution: "Expired" });
      }
      case "claim":
        return this.#pay(find(hexOf(args)), signer);
      case "claim_for": {
        const [id, player] = args as [number[], string];
        return this.#pay(find(hexOf(id)), player);
      }
      default:
        throw new Error("NotInThisTest");
    }
  }

  #attested(m: MatchRecord, matchId: string, gameHash: string, outcome: Outcome | null, signature: string): boolean {
    const { white, black, stakeLux } = m;
    return signature === base58(sign(REFEREE, attestation({ contractId: CONTRACT_ID, matchId, white, black, stakeLux, gameHash }, outcome)));
  }

  #pay(m: Writable<MatchRecord>, player: string): void {
    need(["Settled", "Drawn", "Void", "Expired"].includes(m.state), "NotClaimable");
    const slot = player === m.white ? "whiteLux" : player === m.black ? "blackLux" : null;
    if (!slot) throw new Error("NotPlayer");
    const lux = m[slot];
    need(lux > 0n, "NothingToClaim");
    m[slot] = 0n;
    if (m.whiteLux === 0n && m.blackLux === 0n) m.state = "Claimed";
    this.locked -= lux;
    this.#account(player).balance += lux;
  }
}
