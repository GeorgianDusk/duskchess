/**
 * What happens after a game: the engine check, and for staked games the way to an exact payout (§2.7).
 *
 * Every step reads the chain first and treats "someone already did this" as success. Two rules hold whatever
 * the configuration says. The only outcomes ever signed are the board result and `Void`, so engine evidence
 * can't move a stake to the other player. And a void needs an engine flag, so reports from users decide nothing.
 */
import { decodeRecord } from "@duskchess/game-record";
import type { FastifyBaseLogger } from "fastify";
import { findCalls, type Chain, type EscrowCall, type EscrowStatus, type MatchRecord } from "./chain.ts";
import { SignerError, type Engine, type Relayer, type Signer } from "./clients.ts";
import { elapsedMs, nsOf, type Clock } from "./clock.ts";
import type { Db } from "./db.ts";
import {
  abandonedBindings,
  countSignatures,
  decideJob,
  finishJob,
  leaseJob,
  leaseReport,
  loadBinding,
  loadMatch,
  loadSubmissions,
  markReturned,
  markSeenOnChain,
  relayedCalls,
  relayedMatches,
  releaseJob,
  releaseReport,
  saveJob,
  saveSubmission,
  storeReport,
  type BindingRow,
  type JobChange,
  type JobRow,
  type ReportRow,
  type Submission,
  type Verdict,
} from "./store.ts";
import { OUTCOME_NAMES } from "./views.ts";

const STARTING = "starting";
const NOT_CONFIGURED = "not configured";
const VOID = 4;
/** One retry, as §2.4 asks. */
const MAX_ANALYSES = 2;
/** How many blocks one look at a job may search for a transaction that someone else sent. */
const SEARCH_BLOCKS = 40;
/** A node may show a new state a moment before the block that made it, so the newest blocks are searched again. */
const SEARCH_AGAIN = 5n;
/** A call that failed this often on the chain will fail again, and every time costs gas. */
const MAX_FAILED_RELAYS = 3;
const KEEPS_FAILING = "one of its calls keeps failing on the chain";
/** Stop polling never-deposited abandoned bindings once past any realistic mempool inclusion window. */
const NEVER_DEPOSITED_CUTOFF_MS = 3 * 24 * 3_600_000;
/** Maximum abandoned bindings inspected per reclaim tick before advancing the pagination cursor. */
const RECLAIM_BATCH = 50;

export type WorkerTiming = Readonly<{
  /** The least time a staked result is held back for the engine check. */
  holdMs: number;
  /** Between two looks at the same job. */
  pollMs: number;
  /** After a failure, doubled each time. */
  retryMs: number;
  /** How long a transaction may stay unseen before it is sent again. */
  resendMs: number;
  /** A job or an analysis whose worker went silent is free again after this. */
  leaseMs: number;
}>;
export const DEFAULT_TIMING: WorkerTiming = { holdMs: 60_000, pollMs: 2_000, retryMs: 2_000, resendMs: 120_000, leaseMs: 180_000 };

/** What the gas account pays for. Beyond that nothing is lost: the players can make the same calls from their wallets. */
export type RelayLimits = Readonly<{
  /** Matches with a smaller entry aren't worth their gas. 0 leaves none out. */
  minEntryLux: bigint;
  /** In 24 hours, for each player. */
  matchesPerAccount: number;
  /** In 24 hours, for everybody together. */
  callsPerDay: number;
}>;

export type WorkerDeps = Readonly<{
  db: Db;
  clock: Clock;
  log: FastifyBaseLogger;
  engine: Engine | null;
  /** Null on a server without staked play. Then only casual games are scored. */
  staked: Readonly<{ chain: Chain; signer: Signer; relayer: Relayer | null }> | null;
  /** What every review cutoff is counted with. It has to be the deployed contract's own number. */
  outageMarginBlocks: number;
  /** Whether that was compared at the start. Otherwise the first health check that can do it opens settlement. */
  marginVerified: boolean;
  timing?: Partial<WorkerTiming>;
  relayLimits: RelayLimits;
  /** Aborted when the server starts shutting down so workers stop acquiring leases immediately. */
  signal?: AbortSignal;
  /** The players see every step, and get each signature as soon as it exists. */
  onProgress(matchId: string): Promise<void>;
}>;

/** What is wrong with a contract that counts its margin differently, or null. */
export const marginProblem = (status: EscrowStatus, outageMarginBlocks: number): string | null =>
  status.outageMarginBlocks === BigInt(outageMarginBlocks)
    ? null
    : `the contract's outage margin is ${status.outageMarginBlocks} blocks, but this server is set to ${outageMarginBlocks}`;

/** Someone has to look at this. The job stays where it is and is tried again. */
class HaltError extends Error {}

const open = (m: MatchRecord): boolean => m.state === "Funded" || m.state === "Verification";
const refunded = (m: MatchRecord): boolean => m.resolution === "Expired" || m.resolution === "Cancelled";
const owed = (m: MatchRecord): { player: string; lux: bigint }[] =>
  [
    { player: m.white, lux: m.whiteLux },
    { player: m.black, lux: m.blackLux },
  ].filter(({ lux }) => lux > 0n);
/** How many payouts empty a match. A winner gets everything at once, and nobody else had paid if it was never joined. */
const payoutsOf = (m: MatchRecord): number => (m.resolution === "WhiteWin" || m.resolution === "BlackWin" || m.fundedAt === 0n ? 1 : 2);

/** What can be final, and the calls that do it. Players can claim for themselves too. */
const DONE_BY = { settle: ["settle"], payout: ["claim", "claim_for"] } as const;
type Effect = keyof typeof DONE_BY;
/** The way through the blocks, from the tip down. `low` is the next one, and `high` was the tip at the last look. */
type Search = { readonly hashes: Set<string>; high: bigint | null; low: bigint | null };

type Sent = Omit<Submission, "failures"> & { failures: number; readonly atNs: bigint; saved: boolean };

export class SettlementWorker {
  readonly #deps: WorkerDeps;
  readonly #timing: WorkerTiming;
  /** The latest transaction for each call, so nothing is paid for twice. The database has them too, once `saved`. */
  readonly #sent = new Map<string, Sent>();
  /** Matches that the gas account doesn't pay for, and why. Only so the log says it once. */
  readonly #unpaid = new Map<string, string>();
  /** Abandoned matches already observed on chain during this process, never aged out as never-deposited on a lagging node read. */
  readonly #seenOnChain = new Set<string>();
  /** Matches whose transactions from before a restart were read. */
  readonly #recalled = new Set<string>();
  /** For effects that somebody else's transactions had. */
  readonly #searches = new Map<string, Search>();
  /** Done once: the relayer knows which nonces an earlier process has used. */
  #nonces: Promise<void> | null = null;
  #marginVerified: boolean;
  /** In words for the log. Null means healthy, and nothing counts as healthy before its first check. */
  #engineProblem: string | null;
  #signerProblem: string | null;
  /** Our token may ask how the signer is and may not sign. Its status alone can look fine all the same. */
  #mayNotSign: string | null = null;
  /** Stable pagination cursor across reclaim ticks so sub-minimum or stuck rows cannot starve later bindings. */
  #reclaimAfter: { updatedAtCursor: string; matchId: string } | null = null;

  constructor(deps: WorkerDeps) {
    this.#deps = deps;
    this.#timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.#marginVerified = deps.marginVerified;
    this.#engineProblem = deps.engine ? STARTING : NOT_CONFIGURED;
    this.#signerProblem = deps.staked ? STARTING : NOT_CONFIGURED;
  }

  /** Whether strangers may open more staked games. One missing check is enough to say no. */
  get fitForPublicStakes(): boolean {
    return this.#engineProblem === null && this.#signerProblem === null;
  }
  /** For everyone to read, so it never says why. The reason is in the log. */
  get health(): { engine: string; signer: string } {
    const word = (problem: string | null): string =>
      problem === null ? "ok" : problem === STARTING || problem === NOT_CONFIGURED ? problem : "unhealthy";
    return { engine: word(this.#engineProblem), signer: word(this.#signerProblem) };
  }

  /** The margin that jobs may be made with, or null while it hasn't been compared with the contract's. */
  get marginBlocks(): number | null {
    return this.#marginVerified ? this.#deps.outageMarginBlocks : null;
  }

  /** The transport aborts real requests. Also release a lease promptly if an SDK read is stalled outside fetch. */
  async #read<T>(read: () => Promise<T>): Promise<T> {
    const { signal } = this.#deps;
    if (!signal) return read();
    signal.throwIfAborted();
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([read(), stopped]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /** Whether there is a gas account, and how much of its day is used up. Asks the database, so it fails when that is gone. */
  async relayerStatus(): Promise<{ enabled: boolean; callsToday: number; callsPerDay: number }> {
    const { db, staked, relayLimits } = this.#deps;
    return { enabled: Boolean(staked?.relayer), callsToday: await relayedCalls(db), callsPerDay: relayLimits.callsPerDay };
  }

  /** Asks the engine and the signer how they are. Public staked tables come back only through this. */
  async checkHealth(): Promise<void> {
    const { engine, staked } = this.#deps;
    if (engine) {
      this.#engineIs(await problemOf(engine.health()));
    }
    if (staked) {
      // Both, because settling needs only the margin to be known, whatever the signer is doing.
      const [journal, margin] = await Promise.all([problemOf(this.#checkJournal()), problemOf(this.#checkMargin())]);
      this.#signerIs(journal ?? margin ?? this.#mayNotSign);
    }
  }

  /** Runs every settlement step that is due once. Returns how many there were. */
  async settleDue(): Promise<number> {
    const { db, staked, log, signal } = this.#deps;
    // Every cutoff was counted with the margin. With a wrong one a flagged game could be paid out, or its review cut off.
    if (!staked || !this.#marginVerified || signal?.aborted) return 0;
    let done = 0;
    // Bounded, so one busy job can't keep this loop from ever returning.
    for (
      let job = await leaseJob(db, this.#timing.leaseMs);
      job;
      job = done < 100 && !signal?.aborted ? await leaseJob(db, this.#timing.leaseMs) : null
    ) {
      done++;
      try {
        await this.#step(job);
      } catch (error) {
        if (signal?.aborted) {
          await releaseJob(db, job).catch(() => {});
          break;
        }
        log[error instanceof HaltError ? "error" : "warn"]({ err: error, matchId: job.match_id, step: job.step }, "settlement step failed");
        const waitMs = Math.min(60_000, this.#timing.retryMs * 2 ** Math.min(job.attempts, 10));
        await saveJob(db, job, { error: messageOf(error).slice(0, 500), waitMs });
      }
    }
    return done;
  }

  /** Scores the next finished game. False when there is none. */
  async analyzeNext(): Promise<boolean> {
    const { db, engine, log, signal } = this.#deps;
    if (!engine || signal?.aborted) return false;
    const job = await leaseReport(db, this.#timing.leaseMs);
    if (!job) return false;
    const { match_id: matchId, attempts: attempt } = job;
    if (attempt > MAX_ANALYSES) {
      await storeReport(db, { matchId, attempt, status: "FAILED" });
      return true;
    }
    let failure: string | null = null;
    try {
      const match = await loadMatch(db, matchId);
      const record = decodeRecord(match!.transcript!);
      const result = await engine.analyze({
        matchId,
        moves: record.plies.map(({ uci, elapsedMs: used }) => ({ uci, elapsedMs: used })),
        baseMs: record.baseMs,
        incrementMs: record.incrementMs,
        startFen: record.startFen,
      });
      if (result.matchId !== matchId) failure = "the engine worker answered for another match";
      else if (result.status === "FAILED") failure = result.error ?? "FAILED";
      else {
        const { status, engineSha256, params, white, black } = result;
        await storeReport(db, { matchId, attempt, status, engineSha256, params, white, black });
      }
    } catch (error) {
      if (signal?.aborted) {
        await releaseReport(db, matchId, attempt).catch(() => {});
        return true;
      }
      failure = messageOf(error);
    }
    if (failure) {
      log.warn({ matchId, attempt, failure }, "the engine check failed");
      this.#engineIs(failure);
      await storeReport(db, { matchId, attempt, status: attempt < MAX_ANALYSES ? "QUEUED" : "FAILED" });
    }
    return true;
  }

  /** Sends back whatever is stuck in matches that nobody will play. Anyone could make these calls. */
  async reclaim(): Promise<void> {
    const { db, staked, log, signal } = this.#deps;
    if (!staked?.relayer || signal?.aborted) return;
    let batch = await abandonedBindings(db, staked.chain.contractId, this.#reclaimAfter, RECLAIM_BATCH);
    if (batch.length === 0 && this.#reclaimAfter !== null) {
      this.#reclaimAfter = null;
      batch = await abandonedBindings(db, staked.chain.contractId, null, RECLAIM_BATCH);
    }
    let completed = 0;
    for (const binding of batch) {
      if (signal?.aborted) break;
      completed++;
      try {
        const tip = await this.#read(() => staked.chain.tip());
        const match = await this.#read(() => staked.chain.match(binding.escrow_match_id.toString("hex")));
        if (!match) {
          // Only bindings with no confirmed creation and never observed on chain can age out as never-deposited;
          // if `create_tx` is set or the match was already seen on chain, a `null` read means a lagging node.
          if (
            binding.create_tx === null &&
            binding.seen_on_chain_at === null &&
            !this.#seenOnChain.has(binding.match_id) &&
            this.#deps.clock.wallMs() - binding.updated_at.getTime() > NEVER_DEPOSITED_CUTOFF_MS
          ) {
            if (await markReturned(db, binding.match_id, "never-deposited")) this.#forget(binding.match_id);
          }
          continue;
        }
        if (!this.#seenOnChain.has(binding.match_id)) {
          await markSeenOnChain(db, binding);
          if (this.#seenOnChain.size < 10_000) this.#seenOnChain.add(binding.match_id);
        }
        if (match.state === "Claimed") {
          // The block that paid it back can still be reverted, and nobody would look at this match again.
          if (!(await this.#isFinal(binding, match, "payout"))) continue;
          await markReturned(db, binding.match_id, "claimed");
          this.#forget(binding.match_id);
          continue;
        }
        this.#searches.delete(`${binding.match_id}:payout`);
        if (match.state === "Created" ? tip.height >= match.joinDeadline : open(match) && tip.height >= match.settlementDeadline) {
          await this.#send(binding, { fn: "expire", matchId: binding.escrow_match_id.toString("hex") });
        } else if (match.state !== "Created" && !open(match)) await this.#payOut(binding, match);
      } catch (error) {
        if (signal?.aborted) break;
        log.warn({ err: error, matchId: binding.match_id }, "couldn't return an abandoned stake");
      }
    }
    if (completed === RECLAIM_BATCH) {
      const last = batch[batch.length - 1]!;
      this.#reclaimAfter = { updatedAtCursor: last.updated_at_cursor, matchId: last.match_id };
    } else if (!signal?.aborted) {
      this.#reclaimAfter = null;
    }
  }

  // -------------------------------------------------------------- one step

  async #step(job: JobRow): Promise<void> {
    const { db } = this.#deps;
    const { chain, signer } = this.#deps.staked!;
    const binding = (await loadBinding(db, job.match_id))!;
    const escrowId = binding.escrow_match_id.toString("hex");
    const gameHash = job.game_hash.toString("hex");
    // The tip comes first, so a height in the match is only called final if it already was before it was read.
    const tip = await this.#read(() => chain.tip());
    const match = await this.#read(() => chain.match(escrowId));
    if (!match) throw new HaltError("the contract has no such match");
    await markSeenOnChain(db, binding);

    if (refunded(match) || (open(match) && tip.height >= match.settlementDeadline)) return this.#expire(job, binding, match);
    const cutoff = tip.height >= BigInt(job.review_cutoff);
    const settled = !open(match);
    if (settled && !job.settle_sig) throw new HaltError("the match was settled with a signature this database doesn't have");
    if (match.state !== "Funded" && match.gameHash !== gameHash) throw new HaltError("the contract holds another game hash");

    switch (job.step) {
      case "SIGN_VERIFY": {
        // Too late to be worth it. The contract settles straight from `Funded` as well (ED-04).
        if (cutoff) return this.#save(job, { step: "HOLD", holdMs: 0, waitMs: 0 });
        const signed = await this.#sign(job, (record) => signer.verify(escrowId, record));
        return this.#save(job, { step: "SUBMIT_VERIFY", verifySig: signed, waitMs: 0 });
      }
      case "SUBMIT_VERIFY": {
        if (match.state === "Verification" ? match.verificationAt <= tip.finalized : cutoff) {
          return this.#save(job, { step: "HOLD", holdMs: this.#timing.holdMs, waitMs: 0 });
        }
        if (match.state === "Verification") return this.#save(job, { waitMs: this.#timing.pollMs });
        const verifyTx = await this.#send(binding, { fn: "begin_verification", matchId: escrowId, gameHash, signature: job.verify_sig! }, job.verify_tx);
        return this.#save(job, { ...(verifyTx ? { verifyTx } : {}), waitMs: this.#timing.pollMs });
      }
      case "HOLD":
        return this.#decide(job, cutoff);
      case "SIGN_SETTLE": {
        const outcome = OUTCOME_NAMES[job.outcome!];
        const signed = await this.#sign(job, (record) => signer.settle(escrowId, record, outcome));
        return this.#save(job, { step: "SUBMIT_SETTLE", settleSig: signed, waitMs: 0 });
      }
      case "SUBMIT_SETTLE": {
        const outcome = OUTCOME_NAMES[job.outcome!];
        if (settled) {
          if (match.resolution !== outcome) throw new HaltError(`the contract settled ${match.resolution}, not ${outcome}`);
          if (!(await this.#isFinal(binding, match, "settle", job.settle_tx))) return this.#save(job, { waitMs: this.#timing.pollMs });
          return this.#save(job, { step: "PAYOUT", waitMs: 0 });
        }
        this.#searches.delete(`${job.match_id}:settle`);
        const settleTx = await this.#send(binding, { fn: "settle", matchId: escrowId, outcome, gameHash, signature: job.settle_sig! }, job.settle_tx);
        return this.#save(job, { ...(settleTx ? { settleTx } : {}), waitMs: this.#timing.pollMs });
      }
      case "PAYOUT": {
        // Back in an open state means the block that settled it was reverted.
        if (!settled) {
          this.#searches.delete(`${job.match_id}:payout`);
          return this.#save(job, { step: "SUBMIT_SETTLE", waitMs: 0 });
        }
        if (owed(match).length === 0) {
          if (!(await this.#isFinal(binding, match, "payout"))) return this.#save(job, { waitMs: this.#timing.pollMs });
          return this.#close(job, "DONE");
        }
        // Money is owed, so a payout that was seen before has been reverted. The next one has to become final itself.
        this.#searches.delete(`${job.match_id}:payout`);
        await this.#payOut(binding, match);
        return this.#save(job, { waitMs: this.#timing.pollMs });
      }
      case "DONE":
      case "EXPIRED":
        return;
    }
  }

  /**
   * The outcome, decided once and stored. An engine flag alone changes nothing until a person upholds it or
   * the time to review it runs out.
   */
  async #decide(job: JobRow, cutoff: boolean): Promise<void> {
    const { db, clock, engine } = this.#deps;
    const board = (await loadMatch(db, job.match_id))!.result!;
    const heldLongEnough = cutoff || job.hold_until === null || job.hold_until.getTime() <= clock.wallMs();

    /** Runs on the locked report, so it judges what is stored and never something that was read a moment earlier. */
    const judge = (report: ReportRow | null): Verdict | "WAIT" => {
      // A game that was void on the board has nothing to check.
      if (board === VOID) return { outcome: VOID };
      if (report?.status === "FLAGGED") {
        if (report.decision === "MANUAL_VOID") return { outcome: VOID };
        if (report.decision === "MANUAL_CLEAR") return { outcome: board };
        return cutoff ? { outcome: VOID, decision: "TIMEOUT_VOID" } : "WAIT";
      }
      const unfinished = report === null || report.status === "QUEUED" || report.status === "RUNNING";
      if (!heldLongEnough || (unfinished && !cutoff && engine)) return "WAIT";
      // Clear, too short to say, or no evidence at all: no void without a flag.
      return { outcome: board, decision: "AUTO_CLEAR", failed: unfinished };
    };

    const verdict = await decideJob(db, job, judge);
    // Another worker has this job now.
    if (!verdict) return;
    if (verdict === "WAIT") return this.#save(job, { waitMs: this.#timing.pollMs });
    if (verdict.failed && this.#engineProblem === null) this.#engineIs("a check never finished");
    await this.#deps.onProgress(job.match_id);
  }

  /** The deadline passed, or someone expired the match already. Both players get their own stake back. */
  async #expire(job: JobRow, binding: BindingRow, match: MatchRecord): Promise<void> {
    // As in `PAYOUT`: while anything is open or owed, an earlier payout can't have been the final one.
    if (open(match) || owed(match).length > 0) this.#searches.delete(`${job.match_id}:payout`);
    if (open(match)) await this.#send(binding, { fn: "expire", matchId: binding.escrow_match_id.toString("hex") });
    else if (owed(match).length > 0) await this.#payOut(binding, match);
    else if (await this.#isFinal(binding, match, "payout")) return this.#close(job, "EXPIRED");
    return this.#save(job, { waitMs: this.#timing.pollMs });
  }

  async #payOut(binding: BindingRow, match: MatchRecord): Promise<void> {
    for (const { player } of owed(match)) {
      await this.#send(binding, { fn: "claim_for", matchId: binding.escrow_match_id.toString("hex"), player });
    }
  }

  // -------------------------------------------------------------- helpers

  async #save(job: JobRow, change: JobChange): Promise<void> {
    const saved = await saveJob(this.#deps.db, job, change);
    if (saved && change.step) await this.#deps.onProgress(job.match_id);
  }

  async #close(job: JobRow, step: "DONE" | "EXPIRED"): Promise<void> {
    if (!(await finishJob(this.#deps.db, job, step))) return;
    this.#forget(job.match_id);
    await this.#deps.onProgress(job.match_id);
  }

  /**
   * A journal with fewer entries than we hold signatures has forgotten decisions, as a restored volume
   * would. Signing on top of it could produce two conflicting results, so nothing is signed until it is fixed.
   */
  async #checkJournal(): Promise<void> {
    const { chain, signer } = this.#deps.staked!;
    // Counted first, so a signature stored in between can't make a good journal look short.
    const ours = await countSignatures(this.#deps.db, chain.contractId);
    const status = await signer.status();
    if (status.role === "status") throw new HaltError("signer token is status-only and cannot sign");
    if (status.role === "signer") this.#mayNotSign = null;
    if (status.contractId !== chain.contractId) throw new HaltError("the signer works for another contract");
    if (status.journalEntries < ours) {
      throw new HaltError(`the signer's journal has ${status.journalEntries} entries, but ${ours} signatures are stored here`);
    }
  }

  /** With another margin than the contract's, every review would end at the wrong block. */
  async #checkMargin(): Promise<void> {
    const problem = marginProblem(await this.#read(() => this.#deps.staked!.chain.status()), this.#deps.outageMarginBlocks);
    if (problem) throw new HaltError(problem);
    // The contract never changes it, so once is enough.
    this.#marginVerified = true;
  }

  #engineIs(problem: string | null): void {
    if (problem !== null && problem !== this.#engineProblem) this.#deps.log.error({ problem }, "the engine isn't healthy");
    this.#engineProblem = problem;
  }
  #signerIs(problem: string | null): void {
    if (problem !== null && problem !== this.#signerProblem) this.#deps.log.error({ problem }, "the signer isn't healthy");
    this.#signerProblem = problem;
  }

  /** A signer that doesn't sign stops new public stakes at once, and not only at the next health check. */
  async #sign(job: JobRow, ask: (record: Uint8Array) => Promise<{ gameHash: string; signature: string }>): Promise<string> {
    const record = (await loadMatch(this.#deps.db, job.match_id))!.transcript!;
    try {
      await this.#checkJournal();
      const signed = await ask(record);
      if (signed.gameHash !== job.game_hash.toString("hex")) throw new HaltError("the signer hashed the record differently");
      this.#mayNotSign = null;
      return signed.signature;
    } catch (error) {
      if (error instanceof SignerError && (error.status === 401 || error.status === 403)) this.#mayNotSign = error.message;
      this.#signerIs(messageOf(error));
      throw error;
    }
  }

  /** Why the gas account doesn't pay for this match now, or null. The daily limits are counted over the last 24 hours. */
  async #refusal(binding: BindingRow): Promise<string | null> {
    const { db, relayLimits } = this.#deps;
    if (BigInt(binding.stake_lux) < relayLimits.minEntryLux) return "its entry is under the minimum";
    if ((await relayedCalls(db)) >= relayLimits.callsPerDay) return "the daily limit for all matches is reached";
    if ((await relayedMatches(db, binding)) >= relayLimits.matchesPerAccount) return "the daily limit of one of its players is reached";
    return null;
  }

  #gaveUp = (matchId: string): boolean => [...this.#sent.values()].some((s) => s.matchId === matchId && s.failures >= MAX_FAILED_RELAYS);

  /** The job looks again every few seconds, so each reason is logged once. */
  #decline(matchId: string, fn: string, refusal: string): null {
    if (this.#unpaid.get(matchId) !== refusal) this.#deps.log.warn({ matchId, fn, refusal }, "the gas account doesn't pay for this match");
    this.#unpaid.set(matchId, refusal);
    return null;
  }

  /**
   * Null when nothing was sent: no gas account, or one that doesn't pay for this, or the last attempt may still land.
   * `stored` is the hash a job has for this call. It only counts for one that was sent before submissions had a table of
   * their own.
   */
  async #send(binding: BindingRow, call: Exclude<EscrowCall, { fn: "create_match" }>, stored: Buffer | null = null): Promise<string | null> {
    const { chain, relayer } = this.#deps.staked!;
    // Either player can send the same call from the page, and anybody else can too.
    if (!relayer) return null;
    const { clock } = this.#deps;
    const matchId = binding.match_id;
    const key = `${matchId}:${call.fn}${call.fn === "claim_for" ? `:${call.player}` : ""}`;
    await this.#recall(matchId);
    if (this.#gaveUp(matchId)) return this.#decline(matchId, call.fn, KEEPS_FAILING);
    if (stored && !this.#sent.has(key)) {
      this.#sent.set(key, { key, matchId, fn: call.fn, txHash: stored.toString("hex"), nonce: null, failures: 0, atNs: clock.nowNs(), saved: true });
    }
    const before = this.#sent.get(key);
    let lost = false;
    let failures = 0;
    if (before) {
      await this.#note(before);
      const tx = await this.#read(() => chain.transaction(before.txHash));
      const waited = elapsedMs(before.atNs, clock.nowNs()) >= this.#timing.resendMs;
      // It is in a block and worked, so the match was read just before that. If the block is replaced, `tx` is null again.
      if (tx?.error === null && !(tx.isFinal && waited)) return null;
      const failed = tx?.isFinal === true && tx.error !== null;
      if (!failed && !waited) return null;
      lost = tx === null;
      failures = before.failures + (tx !== null && tx.error !== null ? 1 : 0);
      if (failures >= MAX_FAILED_RELAYS) {
        // Stored, so a restart doesn't start paying again.
        Object.assign(before, { failures, saved: false });
        await this.#note(before);
        return this.#decline(matchId, call.fn, KEEPS_FAILING);
      }
    }
    const refusal = await this.#refusal(binding);
    if (refusal) return this.#decline(matchId, call.fn, refusal);
    this.#unpaid.delete(matchId);
    this.#nonces ??= this.#reserveNonces(relayer).catch((error: unknown) => {
      this.#nonces = null;
      throw error;
    });
    await this.#nonces;
    this.#deps.signal?.throwIfAborted();
    const { txHash, nonce } = await relayer.submit(call, { lost });
    const sent = { key, matchId, fn: call.fn, txHash, nonce, failures, atNs: clock.nowNs(), saved: false };
    // In memory first: if it can't be stored, this process at least knows what it sent.
    this.#sent.set(key, sent);
    await this.#note(sent);
    return txHash;
  }

  async #note(sent: Sent): Promise<void> {
    if (sent.saved) return;
    await saveSubmission(this.#deps.db, sent);
    sent.saved = true;
  }

  /** What an earlier process sent for this match. */
  async #recall(matchId: string): Promise<void> {
    if (this.#recalled.has(matchId)) return;
    const now = this.#deps.clock.nowNs();
    for (const { ageMs, ...sent } of await loadSubmissions(this.#deps.db, matchId)) {
      if (!this.#sent.has(sent.key)) this.#sent.set(sent.key, { ...sent, atNs: now - nsOf(ageMs), saved: true });
    }
    this.#recalled.add(matchId);
  }

  /** Transactions of an earlier process may still be waiting. The node doesn't count those, and their nonces aren't free. */
  async #reserveNonces(relayer: Relayer): Promise<void> {
    for (const { txHash, nonce } of await loadSubmissions(this.#deps.db)) {
      if (nonce !== null && (await this.#read(() => this.#deps.staked!.chain.transaction(txHash)))?.isFinal !== true) relayer.taken(nonce);
    }
  }

  /**
   * True once the transactions that did this are in final blocks. That the match shows it at some height isn't enough: the
   * block can be replaced and the same thing happen again later, and then that height is final long before the money is.
   */
  async #isFinal(binding: BindingRow, match: MatchRecord, effect: Effect, stored: Buffer | null = null): Promise<boolean> {
    const { chain } = this.#deps.staked!;
    const { match_id: matchId } = binding;
    const key = `${matchId}:${effect}`;
    const needed = effect === "settle" ? 1 : payoutsOf(match);
    await this.#recall(matchId);
    const ours = [...this.#sent.values()].filter((s) => s.matchId === matchId && (DONE_BY[effect] as readonly string[]).includes(s.fn));
    const known = new Set(ours.map((s) => s.txHash));
    if (stored) known.add(stored.toString("hex"));

    const search = this.#searches.get(key) ?? { hashes: new Set(), high: null, low: null };
    this.#searches.set(key, search);
    /** Every one of these calls can work only once, so as many as it takes are all there is. */
    const count = async (): Promise<{ inBlocks: number; final: number }> => {
      let [inBlocks, final] = [0, 0];
      for (const hash of new Set([...known, ...search.hashes])) {
        const tx = await this.#read(() => chain.transaction(hash));
        if (tx?.error === null) {
          inBlocks++;
          if (tx.isFinal === true) final++;
        } else if (search.hashes.delete(hash)) {
          // Its block was replaced, so whatever did it now is somewhere near the tip.
          search.high = search.low = null;
        }
      }
      return { inBlocks, final };
    };
    const before = await count();
    if (before.inBlocks >= needed) return before.final >= needed;
    await this.#searchBlocks(search, match, effect, binding.escrow_match_id.toString("hex"), needed);
    return (await count()).final >= needed;
  }

  /** One part of the way from the tip back to the last height the match itself names. Starts again when it gets there. */
  async #searchBlocks(search: Search, match: MatchRecord, effect: Effect, escrowId: string, needed: number): Promise<void> {
    const { chain } = this.#deps.staked!;
    const first = [match.createdAt, match.fundedAt, match.verificationAt].reduce((a, b) => (a > b ? a : b));
    // Read after the match, so the block that did it can't be above this.
    const { height: tip } = await this.#read(() => chain.tip());
    let left = SEARCH_BLOCKS;
    const goOn = (): boolean => left > 0 && search.hashes.size < needed;
    const look = async (height: bigint): Promise<void> => {
      left--;
      for (const hash of await this.#read(() => findCalls(chain, height, DONE_BY[effect], escrowId))) search.hashes.add(hash);
    };
    // Reserve half of every poll's budget for historical progress so fast block advancement can't starve older claims.
    const recentCap = Math.floor(SEARCH_BLOCKS / 2);
    let recentUsed = 0;
    const newest = search.high === null ? tip : search.high - SEARCH_AGAIN;
    for (let height = tip; height >= first && height >= newest && recentUsed < recentCap && goOn(); height--) {
      recentUsed++;
      await look(height);
    }
    search.high = tip;
    search.low ??= tip - 1n;
    for (; search.low >= first && goOn(); search.low--) await look(search.low);
    if (search.low >= first) return;
    search.low = null;
    if (goOn()) this.#deps.log.warn({ escrowId, effect, first: String(first) }, "the match shows it, but no block has the transaction. Searching again");
  }

  #forget(matchId: string): void {
    this.#recalled.delete(matchId);
    this.#unpaid.delete(matchId);
    this.#seenOnChain.delete(matchId);
    for (const map of [this.#sent, this.#searches]) for (const key of map.keys()) if (key.startsWith(`${matchId}:`)) map.delete(key);
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const problemOf = (check: Promise<unknown>): Promise<string | null> => check.then(() => null, messageOf);
