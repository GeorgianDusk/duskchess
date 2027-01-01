/**
 * From a claimed staked seat to a live game: ready-check, pre-flight, and two deposits. No game starts on a
 * hash, an event or "executed", only when `checkFunding` says `funded`.
 */
import { timeControlOf, type ClientMessageOf } from "@duskchess/protocol";
import type { FastifyBaseLogger } from "fastify";
import { createHmac } from "node:crypto";
import { checkFunding, deriveMatchId, findCall, findCreate, type Chain, type MatchRecord, type Tip } from "./chain.ts";
import { elapsedMs, Mutex, type Clock } from "./clock.ts";
import type { Db } from "./db.ts";
import type { Hub } from "./hub.ts";
import type { Cooldowns } from "./limits.ts";
import { cooldownKeys, type Lobby } from "./lobby.ts";
import { matchTopic, type MatchManager } from "./match-manager.ts";
import { opponentOf, type Color } from "./rules.ts";
import { marginProblem } from "./settlement-worker.ts";
import {
  abortMatch,
  identityOf,
  loadBinding,
  loadMatch,
  markCreated,
  markFunded,
  markSeenOnChain,
  promisedLux,
  Refused,
  setReady,
  startFunding,
  type BindingRow,
  type FullMatch,
  type SeekAfterAbort,
} from "./store.ts";
import { colorIn } from "./views.ts";

export const READY_CHECK_MS = 60_000;
export const SEND_LIMIT_MS = 90_000;
export const SEND_LIMIT_BLOCKS = 30n;
/** Two calls at the full gas limit, 0.06 DUSK. */
export const GAS_RESERVE_LUX = 60_000_000n;

export type CoordinatorDeps = Readonly<{
  db: Db;
  clock: Clock;
  hub: Hub;
  lobby: Lobby;
  matches: MatchManager;
  cooldowns: Cooldowns;
  chain: Chain;
  epoch: bigint;
  serverSecret: string;
  /** `outage_margin_blocks` of the deployed contract. Reviews end this long before the settlement deadline. */
  outageMarginBlocks: number;
  log: FastifyBaseLogger;
}>;

type Funding = {
  readonly row: FullMatch;
  binding: BindingRow;
  readonly creator: Color;
  /** When the wait for the current deposit began. The height is filled in by the first poll after it. */
  since: { atNs: bigint; height: bigint | null };
  /** The current depositor's wallet sent something, or can't say. Then a missing deposit gets 30 more blocks. */
  reported: boolean;
  /** What the opponent's wallet reported. It is only a hint, and the chain decides. */
  joinTx: string | null;
  /** The chain has said something final about the current deposit. From then on hints change nothing. */
  onChain: "create" | "join" | null;
};

const sessionOf = (row: FullMatch, color: Color): string => (color === "white" ? row.white_session_id : row.black_session_id);
const creatorColor = (row: FullMatch): Color => colorIn(row, row.creator_session_id)!;

export class EscrowCoordinator {
  readonly #deps: CoordinatorDeps;
  /** One lock per ready-check, so a late "ready" and the timeout can't both decide. */
  readonly #checks = new Map<string, { lock: Mutex; cancel: () => void }>();
  readonly #funding = new Map<string, Funding>();
  /** Matches whose ready-check is over, but whose next step failed on the way to the database. The next poll finishes it. */
  readonly #unsettled = new Set<string>();
  /** Matches between two of the lists above, for example during a pre-flight. */
  readonly #busy = new Set<string>();
  /** Two pre-flight checks at once could both see room for only one more pot. */
  readonly #preflight = new Mutex();
  readonly #polling = new Mutex();
  #stopped = false;

  constructor(deps: CoordinatorDeps) {
    this.#deps = deps;
  }

  /** Whether this match is being looked after. */
  tracks = (matchId: string): boolean =>
    this.#checks.has(matchId) || this.#funding.has(matchId) || this.#unsettled.has(matchId) || this.#busy.has(matchId);

  /** Private invites go straight to pre-flight. Public tables give both players 60 s to confirm. */
  async begin(matchId: string): Promise<void> {
    const { db, clock, hub, matches, log } = this.#deps;
    const row = await this.#orSettleLater(matchId, () => loadMatch(db, matchId));
    if (row?.phase !== "READY_CHECK") return;
    if (row.visibility === "PRIVATE") {
      await this.#orSettleLater(matchId, () => this.#fund(row));
      return;
    }
    const lock = new Mutex();
    const cancel = clock.after(READY_CHECK_MS, () => {
      void lock
        .run(() => this.#orSettleLater(matchId, () => this.#timeout(matchId)))
        .catch((error: unknown) => log.error({ err: error, matchId }, "a ready-check failed"));
    });
    this.#checks.set(matchId, { lock, cancel });
    for (const color of ["white", "black"] as const) {
      hub.toSession(sessionOf(row, color), matchTopic(matchId), "match.ready_check", {
        matchId,
        deadline: row.ready_deadline!.getTime(),
        stakeLux: row.stake_lux,
        time: timeControlOf(row.base_ms, row.increment_ms),
      });
    }
    await matches.announce(matchId);
  }

  async ready(sessionId: string, d: ClientMessageOf<"match.ready_check">["d"], ack: () => void): Promise<void> {
    const { db, epoch, matches } = this.#deps;
    const row = await loadMatch(db, d.matchId);
    if (!row) throw new Refused("NOT_FOUND");
    const color = colorIn(row, sessionId);
    if (!color) throw new Refused("NOT_YOURS");
    const check = this.#checks.get(d.matchId);
    if (!check) throw new Refused("MATCH_OVER");
    await check.lock.run(async () => {
      if (!this.#checks.has(d.matchId)) throw new Refused("MATCH_OVER");
      if (!d.ready) {
        ack();
        return this.#orSettleLater(d.matchId, () => this.#missed(row, [color]));
      }
      const state = await setReady(db, d.matchId, epoch, color);
      if (!state) throw new Refused("MATCH_OVER");
      ack();
      if (!state.white_ready || !state.black_ready) return matches.announce(d.matchId);
      this.#endCheck(d.matchId);
      await this.#orSettleLater(d.matchId, () => this.#fund(row));
    });
  }

  /** What a wallet said about its transaction. This never moves the match forward by itself. */
  async reported(sessionId: string, d: ClientMessageOf<"match.escrow_tx">["d"]): Promise<void> {
    const funding = this.#funding.get(d.matchId);
    const row = funding?.row ?? (await loadMatch(this.#deps.db, d.matchId));
    if (!row) throw new Refused("NOT_FOUND");
    const color = colorIn(row, sessionId);
    const creator = creatorColor(row);
    if (color !== (d.fn === "create_match" ? creator : opponentOf(creator))) throw new Refused("NOT_YOURS");
    if (!funding || d.submission === "not_sent") return;
    const current = funding.binding.state === "AWAITING_CREATE" ? "create_match" : "join_match";
    // Once the chain shows the deposit, only the chain counts. Otherwise one wrong hash after another could hide it.
    if (d.fn !== current || funding.onChain) return;
    if (d.fn === "join_match" && d.txHash) funding.joinTx = d.txHash;
    if (funding.reported) return;
    funding.reported = true;
    funding.since = { atNs: this.#deps.clock.nowNs(), height: null };
    // Only the first hint per deposit triggers a poll. Repeated reports can't queue more chain reads.
    void this.poll().catch((error: unknown) => this.#deps.log.warn({ err: error, matchId: d.matchId }, "couldn't check a reported deposit"));
  }

  /** Funding that was under way when the last process stopped. The chain knows what happened meanwhile. */
  async resume(row: FullMatch, startup = false): Promise<void> {
    if (row.phase === "READY_CHECK") {
      // Only startup grants a fresh reconnect window. At runtime the original grace still applies.
      await this.#abort(row, startup || this.#deps.hub.isPresent(row.creator_session_id) ? "REOPEN" : "CLOSE");
      return;
    }
    const binding = await loadBinding(this.#deps.db, row.id);
    if (binding) this.#track(row, binding);
  }

  /** Takes on a match that nobody looks after, because the answer to the statement that brought it here got lost. */
  adopt(matchId: string): Promise<void> {
    return this.#polling.run(async () => {
      if (this.tracks(matchId)) return;
      // From here on it is only let go once it is settled, also if this attempt fails.
      this.#unsettled.add(matchId);
      await this.#settle(matchId);
    });
  }

  /**
   * Checks whether a zero-ply staked game still has live, settleable stakes on chain.
   * Returns `false` only when the chain answers and confirms the escrow is no longer playable;
   * returns `null` if the node cannot be reached right now.
   */
  async checkLivePlayable(matchId: string): Promise<boolean | null> {
    const { db, chain, outageMarginBlocks, log } = this.#deps;
    const binding = await loadBinding(db, matchId);
    if (!binding) throw new Error(`staked match ${matchId} has no escrow binding`);
    try {
      const tip = await chain.tip();
      const match = await chain.match(binding.escrow_match_id.toString("hex"));
      if (match) await markSeenOnChain(db, binding);
      else if (binding.state === "FUNDED") return null;
      if (match?.state === "Funded" && tip.height + BigInt(outageMarginBlocks) < match.settlementDeadline) return true;
      log.warn({ matchId, state: match?.state, height: String(tip.height) }, "a live game can't be settled any more, so it ends before it began");
      return false;
    } catch (error) {
      log.warn({ err: error, matchId }, "couldn't check a live game's escrow on chain");
      return null;
    }
  }

  /**
   * Starts or recovers a zero-ply staked game that the database already calls live. Time has passed since
   * the deposits were checked, so the chain is asked again. If the node cannot be reached, this throws so
   * reconciliation retries later while the game stays unstarted. If there is no time left to settle a result,
   * or no stake any more, nobody plays: the game ends without one, and both players are free.
   */
  async startLive(
    matchId: string,
    recover?: Readonly<{ downMs: number; deferTimer?: boolean }>
  ): Promise<void> {
    const { matches } = this.#deps;
    if (matches.has(matchId)) return;
    const playable = await this.checkLivePlayable(matchId);
    if (playable === null) throw new Error(`couldn't verify escrow for match ${matchId}`);
    if (!playable) return matches.abort(matchId);
    if (recover) return matches.adopt(matchId, recover.downMs, { deferTimer: recover.deferTimer });
    return matches.start(matchId);
  }

  /** Looks at every match that waits for a deposit. */
  poll(): Promise<void> {
    return this.#polling.run(async () => {
      for (const matchId of [...this.#unsettled]) {
        await this.#settle(matchId).catch((error: unknown) => this.#deps.log.warn({ err: error, matchId }, "couldn't finish a ready-check"));
      }
      for (const funding of [...this.#funding.values()]) {
        try {
          await this.#check(funding);
        } catch (error) {
          // An unanswered read proves nothing. The next poll asks again.
          this.#deps.log.warn({ err: error, matchId: funding.row.id }, "couldn't check a deposit");
        }
      }
    });
  }

  stop(): void {
    this.#stopped = true;
    for (const { cancel } of this.#checks.values()) cancel();
    this.#checks.clear();
    this.#funding.clear();
    this.#unsettled.clear();
    this.#busy.clear();
  }

  // -------------------------------------------------------------- ready-check

  /** Both players are bound to a match in its ready-check, so a step that fails here must never be the last one. */
  async #orSettleLater<T>(matchId: string, step: () => Promise<T>): Promise<T> {
    this.#busy.add(matchId);
    try {
      return await step();
    } catch (error) {
      this.#endCheck(matchId);
      this.#unsettled.add(matchId);
      throw error;
    } finally {
      this.#busy.delete(matchId);
    }
  }

  /** Reads how far the match really got: the failed step may have been stored before its answer was lost. */
  async #settle(matchId: string): Promise<void> {
    const row = await loadMatch(this.#deps.db, matchId);
    if (row && (row.phase === "READY_CHECK" || row.phase === "FUNDING") && !this.#funding.has(matchId)) {
      await this.resume(row);
      if (row.phase === "FUNDING") await this.#deps.matches.announce(matchId);
    }
    this.#unsettled.delete(matchId);
  }

  #endCheck(matchId: string): void {
    this.#checks.get(matchId)?.cancel();
    this.#checks.delete(matchId);
  }

  async #timeout(matchId: string): Promise<void> {
    if (!this.#checks.has(matchId)) return;
    const row = await loadMatch(this.#deps.db, matchId);
    if (row?.phase !== "READY_CHECK") return this.#endCheck(matchId);
    await this.#missed(row, [...(row.white_ready ? [] : ["white" as const]), ...(row.black_ready ? [] : ["black" as const])]);
  }

  async #missed(row: FullMatch, missing: readonly Color[]): Promise<void> {
    this.#endCheck(row.id);
    for (const color of missing) this.#deps.cooldowns.miss(await this.#keys(row, color));
    // Without its creator (or once their disconnect grace expired) a table has nobody at it.
    const seek = missing.includes(creatorColor(row)) || !this.#deps.hub.isPresent(row.creator_session_id) ? "CLOSE" : "REOPEN";
    await this.#abort(row, seek);
  }

  async #keys(row: FullMatch, color: Color): Promise<string[]> {
    const who = await identityOf(this.#deps.db, sessionOf(row, color));
    return who ? cooldownKeys(who, who.ip_hash) : [];
  }

  /** False if the match had moved on already, and then nothing was changed. */
  async #abort(row: FullMatch, seek: SeekAfterAbort): Promise<boolean> {
    const { db, epoch, lobby, matches } = this.#deps;
    const open = await abortMatch(db, row.id, epoch, seek);
    if (open === false) return false;
    if (open) lobby.show(open);
    await matches.announce(row.id);
    return true;
  }

  // -------------------------------------------------------------- pre-flight

  async #fund(row: FullMatch): Promise<void> {
    const { db, chain, hub, epoch, serverSecret, outageMarginBlocks, matches, log } = this.#deps;
    const creator = creatorColor(row);
    const opponent = opponentOf(creator);
    const account = (color: Color): string => (color === "white" ? row.white_account : row.black_account)!;
    const stake = BigInt(row.stake_lux);

    await this.#preflight.run(async () => {
      const refuse = async (code: "ESCROW_PAUSED" | "ESCROW_FULL" | "BALANCE_LOW", to: readonly Color[], seek: SeekAfterAbort) => {
        for (const color of to) hub.errorToSession(sessionOf(row, color), code);
        await this.#abort(row, seek);
      };
      try {
        // The promises come first. A deposit that lands between the two reads is then counted twice, which only makes
        // this too careful. The other way round it would be counted by neither.
        const promised = await promisedLux(db);
        const [status, creatorLux, opponentLux] = await Promise.all([
          chain.status(),
          chain.balance(account(creator)),
          chain.balance(account(opponent)),
        ]);
        const problem = marginProblem(status, outageMarginBlocks);
        if (problem) log.error({ matchId: row.id, problem }, "no stake may go into this contract");
        if (status.paused || problem) return await refuse("ESCROW_PAUSED", [creator, opponent], "CLOSE");
        // Without the room for both stakes, the creator could pay and find none left for the opponent (ED-08).
        const maxU64 = (1n << 64n) - 1n;
        if (stake <= 0n || stake * 2n > maxU64 || (status.maxStakeLux > 0n && stake > status.maxStakeLux)) {
          return await refuse("ESCROW_FULL", [creator, opponent], "CLOSE");
        }
        const projected = status.totalLockedLux + promised + 2n * stake;
        if (projected > maxU64 || (status.maxTotalLockedLux > 0n && projected > status.maxTotalLockedLux)) {
          return await refuse("ESCROW_FULL", [creator, opponent], "CLOSE");
        }
        if (creatorLux < stake + GAS_RESERVE_LUX) return await refuse("BALANCE_LOW", [creator], "CLOSE");
        if (opponentLux < stake + GAS_RESERVE_LUX) {
          return await refuse("BALANCE_LOW", [opponent], this.#deps.hub.isPresent(row.creator_session_id) ? "REOPEN" : "CLOSE");
        }
      } catch (error) {
        // Shutdown aborts in-flight chain reads; leave the match in READY_CHECK for the next process to resume.
        if (this.#stopped) throw error;
        // If the chain can't be read, nobody may be asked to pay into it.
        log.warn({ err: error, matchId: row.id }, "the pre-flight check couldn't read the chain");
        return refuse("ESCROW_PAUSED", [creator, opponent], "CLOSE");
      }

      // The same match always gets the same salt, so it can never be created twice under two IDs.
      const salt = createHmac("sha256", serverSecret).update(`salt:${row.id}`).digest("hex");
      const started = await startFunding(db, {
        matchId: row.id,
        epoch,
        contractId: chain.contractId,
        escrowMatchId: deriveMatchId(chain.contractId, account(creator), salt),
        salt,
        creatorAccount: account(creator),
        opponentAccount: account(opponent),
        creatorSide: creator === "white" ? "White" : "Black",
        stakeLux: stake,
      });
      if (!started) return;
      this.#track(row, (await loadBinding(db, row.id))!);
      await matches.announce(row.id);
    });
  }

  // -------------------------------------------------------------- deposits

  #track(row: FullMatch, binding: BindingRow): void {
    const since = { atNs: this.#deps.clock.nowNs(), height: null };
    this.#funding.set(row.id, { row, binding, creator: creatorColor(row), since, reported: false, joinTx: null, onChain: null });
  }

  async #check(f: Funding): Promise<void> {
    const { chain } = this.#deps;
    // Before the contract read, so a state is only called final if it already was.
    const tip = await chain.tip();
    f.since.height ??= tip.height;
    const match = await chain.match(f.binding.escrow_match_id.toString("hex"));
    if (match) await markSeenOnChain(this.#deps.db, f.binding);

    if (match && !this.#termsAgree(f, match)) {
      this.#deps.log.warn({ matchId: f.row.id }, "the match on chain has other terms");
      return this.#giveUp(f, f.creator);
    }
    // Cancelled, expired or paid out already. Whatever the server has seen of it, nobody will play this one.
    if (match && match.state !== "Created" && match.state !== "Funded") return this.#giveUp(f, f.creator);
    if (f.binding.state === "AWAITING_CREATE") {
      if (!match) {
        if (this.#waitedEnough(f, tip, true)) await this.#giveUp(f, f.creator);
        return;
      }
      if (match.createdAt > tip.finalized) return;
      if (!(await this.#created(f, match))) {
        // The deposit is there, but not the call that made it. That mustn't hold a place in the escrow forever.
        this.#seenOnChain(f, "create", tip);
        if (this.#waitedEnough(f, tip, true)) await this.#giveUp(f, f.creator);
        return;
      }
    }
    // A match can't disappear once its creation is final, so this is a node that is behind.
    if (!match) return;
    if (match.state === "Created") {
      const closed = tip.height >= match.joinDeadline;
      if (closed || this.#waitedEnough(f, tip, f.reported)) await this.#giveUp(f, opponentOf(f.creator), true);
      return;
    }
    this.#seenOnChain(f, "join", tip);
    if (await this.#funded(f, match, tip)) return;
    // Paid, but not in a way we can confirm. Both stakes come back at the deadline.
    if (this.#waitedEnough(f, tip, true)) await this.#giveUp(f, opponentOf(f.creator));
  }

  /** The wait starts again when the chain first shows a deposit, so one sent at the last moment has time to become final. */
  #seenOnChain(f: Funding, what: "create" | "join", tip: Tip): void {
    if (f.onChain === what) return;
    f.onChain = what;
    f.since = { atNs: this.#deps.clock.nowNs(), height: tip.height };
  }

  #termsAgree(f: Funding, match: MatchRecord): boolean {
    const { row, binding } = f;
    return (
      match.white === row.white_account &&
      match.black === row.black_account &&
      match.creatorSide === binding.creator_side &&
      match.stakeLux === BigInt(binding.stake_lux)
    );
  }

  /** 90 s, and 30 blocks as well whenever something may still be on its way. */
  #waitedEnough(f: Funding, tip: Tip, blocksToo: boolean): boolean {
    if (elapsedMs(f.since.atNs, this.#deps.clock.nowNs()) < SEND_LIMIT_MS) return false;
    return !blocksToo || tip.height >= f.since.height! + SEND_LIMIT_BLOCKS;
  }

  async #created(f: Funding, match: MatchRecord): Promise<boolean> {
    const { db, chain, clock, epoch, matches } = this.#deps;
    const { binding, row } = f;
    const createTx = await findCreate(chain, match.createdAt, {
      salt: binding.salt.toString("hex"),
      opponent: binding.opponent_account,
      creatorSide: binding.creator_side,
      stakeLux: BigInt(binding.stake_lux),
    });
    if (!createTx) return false;
    const marked = await markCreated(db, row.id, epoch, createTx);
    const now = await loadBinding(db, row.id);
    // Not marked, but further along: an earlier poll stored it and never got the answer.
    if (!now || (!marked && now.state !== "AWAITING_JOIN")) return false;
    f.binding = now;
    f.since = { atNs: clock.nowNs(), height: null };
    f.reported = false;
    f.onChain = null;
    await matches.announce(row.id);
    return true;
  }

  /** False while the deposit can't be confirmed. True once this match needs no more looking at. */
  async #funded(f: Funding, match: MatchRecord, tip: Tip): Promise<boolean> {
    const { db, chain, epoch, matches, outageMarginBlocks, log } = this.#deps;
    const { row, binding } = f;
    const matchId = binding.escrow_match_id.toString("hex");
    const check = (joinTxHash: string) =>
      checkFunding(chain, { joinTxHash, matchId, white: row.white_account!, black: row.black_account!, stakeLux: BigInt(binding.stake_lux) });

    // The wallet's hash gets one try. The block that funded the match is where the truth is, so a wrong hash from a
    // client holds nothing up, however many of them it sends.
    let joinTxHash = f.joinTx;
    f.joinTx = null;
    let verdict = joinTxHash ? await check(joinTxHash) : null;
    if (verdict?.status !== "funded") {
      joinTxHash = await findCall(chain, match.fundedAt, "join_match", matchId);
      verdict = joinTxHash ? await check(joinTxHash) : null;
    }
    if (!joinTxHash || verdict?.status !== "funded") {
      log.info({ matchId: row.id, ...verdict }, "not funded yet");
      return false;
    }
    if (tip.height + BigInt(outageMarginBlocks) >= verdict.settlementDeadline) {
      log.warn({ matchId: row.id, height: String(tip.height), deadline: String(verdict.settlementDeadline) }, "funded too late to settle a game");
      await this.#giveUp(f, f.creator);
      return true;
    }
    const started = await markFunded(db, {
      matchId: row.id,
      epoch,
      joinTx: joinTxHash,
      height: verdict.blockHeight,
      settlementDeadline: verdict.settlementDeadline,
    });
    if (started) await matches.start(row.id);
    // An earlier poll got this far and then lost the database.
    else if ((await loadMatch(db, row.id))?.phase === "LIVE") await this.startLive(row.id);
    this.#funding.delete(row.id);
    return true;
  }

  /** Nobody plays. Anything that was paid comes back through `cancel_match`, or `expire` at the deadline. */
  async #giveUp(f: Funding, whose: Color, cooldownNow = false): Promise<void> {
    const { db, cooldowns } = this.#deps;
    const { id } = f.row;
    const keys = await this.#keys(f.row, whose);
    if (!(await this.#abort(f.row, "KEEP")) && (await loadMatch(db, id))?.phase === "LIVE") {
      // An earlier poll had stored that the game is on and never got the answer. Now it is too late for it, or nearly.
      await this.startLive(id);
      this.#funding.delete(id);
      return;
    }
    this.#funding.delete(id);
    if (cooldownNow) cooldowns.start(keys);
    else cooldowns.miss(keys);
  }
}
