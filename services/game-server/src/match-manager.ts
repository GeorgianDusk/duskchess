/**
 * The games being played. Memory holds them, and PostgreSQL is the truth: every move is committed before
 * anyone sees it, and every write carries this process's epoch, so an older process can't write any more.
 */
import { TERMINATION } from "@duskchess/game-record";
import { timeControlOf, type ClientMessageOf, type MatchEnd, type MatchView } from "@duskchess/protocol";
import type { FastifyBaseLogger } from "fastify";
import { elapsedMs, Mutex, nsOf, type Clock } from "./clock.ts";
import { isOutage, uniqueViolation, type Db } from "./db.ts";
import type { Hub } from "./hub.ts";
import {
  ABANDON_MS,
  FIRST_MOVE_MS,
  Game,
  MAX_DRAW_OFFERS,
  MAX_OUTAGE_MS,
  opponentOf,
  RESUME_WAIT_MS,
  winFor,
  type Color,
  type GameEnd,
  type PreparedMove,
} from "./rules.ts";
import { DELAY_SECONDS, type Spectators } from "./spectators.ts";
import {
  commitMove,
  endMatch,
  FencedError,
  findMove,
  loadBinding,
  loadMatch,
  loadMoves,
  Refused,
  saveDrawOffers,
  type BindingRow,
  type FullMatch,
  type MoveRow,
  type SessionRow,
} from "./store.ts";
import { colorIn, escrowView, playerProfiles, storedView } from "./views.ts";

type Seat = { readonly sessionId: string; awayNs: bigint | null };

type PendingAction = Readonly<{ receivedNs: bigint; seq: number; promise: Promise<void>; release: () => void }>;

/** Receipt-order reservation held until a time-sensitive action is queued on `live.lock` or rejected. */
export type ActionSlot = Readonly<{ seq: number; release: () => void }>;

type Live = {
  readonly row: FullMatch;
  readonly game: Game;
  readonly binding: BindingRow | null;
  readonly seats: Record<Color, Seat>;
  readonly lock: Mutex;
  /** Ply of every move this game has accepted, by the ID its client gave it. */
  readonly seen: Map<string, number>;
  /** When the player to move was told it was their turn. */
  turnNs: bigint;
  /** When the clocks last started again. Time before that counts for nobody. */
  resumedNs: bigint;
  paused: boolean;
  /** After a restart: the clocks wait for both players to be back. */
  waiting: boolean;
  /** The database was away for too long, so this game ends without a result. */
  lost: boolean;
  drawOffer: Color | null;
  readonly offers: Record<Color, number>;
  /** The result is decided and nothing that arrives now can change it. `end` follows once it is stored. */
  over: boolean;
  end: MatchEnd | null;
  /** A decided result that the database refused. The game stands still until it is stored. */
  unstored: Readonly<{ end: GameEnd; tailMs: number }> | null;
  /** Received player actions waiting for auth or earlier-received actions before entering `lock`. */
  readonly pending: Set<PendingAction>;
  retryMs: number;
  timerGen: number;
  cancelTimer: () => void;
};

export type MatchDeps = Readonly<{
  db: Db;
  clock: Clock;
  hub: Hub;
  spectators: Spectators;
  epoch: bigint;
  /** The contract's own margin, or null while nobody could compare it. Settlement jobs wait for it. */
  marginBlocks(): number | null;
  log: FastifyBaseLogger;
  /** Another process took over. Nothing here may continue. */
  onFenced(): void;
}>;

const ABORT: GameEnd = { result: 4, termination: TERMINATION.SERVER_ABORT };
const COLORS = ["white", "black"] as const;
/** Between two attempts to store a result that the database refused, doubled up to a minute. */
const RETRY_RESULT_MS = 1_000;
const moverOf = (ply: number): Color => (ply % 2 === 1 ? "white" : "black");
export const matchTopic = (matchId: string): string => `match:${matchId}`;

export class MatchManager {
  readonly #deps: MatchDeps;
  readonly #live = new Map<string, Live>();
  readonly #bySession = new Map<string, Live>();
  #actionSeq = 0;
  #stopped = false;
  #listening = false;
  /** Since when the database hasn't answered, or null while it does. No clock runs in any game meanwhile. */
  #outageNs: bigint | null = null;
  /** Everything that waits for the database. It is woken as soon as that is back, or this process stops. */
  readonly #sleepers = new Set<() => void>();

  constructor(deps: MatchDeps) {
    this.#deps = deps;
  }

  get size(): number {
    return this.#live.size;
  }
  get inDbOutage(): boolean {
    return this.#outageNs !== null;
  }
  has = (matchId: string): boolean => this.#live.has(matchId);

  /** Starts reconnection windows for games recovered during startup once the server accepts connections. */
  onListen(totalDownMs = 0): void {
    if (this.#stopped || this.#listening) return;
    this.#listening = true;
    for (const live of this.#live.values()) {
      if (live.paused && !live.over) {
        if (totalDownMs > MAX_OUTAGE_MS) live.lost = true;
        this.#later(live);
      }
    }
  }

  /**
   * Reserves receipt order for a time-sensitive player action so timers and later actions cannot overtake it
   * while upgrade revalidation or earlier-received actions are still entering `live.lock`.
   */
  reserveAction(sessionId: string, matchId: string, receivedNs: bigint): ActionSlot {
    const seq = ++this.#actionSeq;
    const live = this.#live.get(matchId);
    if (!live || !colorIn(live.row, sessionId)) return { seq, release: () => {} };
    let resolve = (): void => {};
    const promise = new Promise<void>((r) => (resolve = r));
    let done = false;
    const release = (): void => {
      if (done) return;
      done = true;
      live.pending.delete(entry);
      resolve();
    };
    const entry: PendingAction = { receivedNs, seq, promise, release };
    live.pending.add(entry);
    return { seq, release };
  }

  /** Waits for any earlier-received actions (breaking equal timestamps by receipt sequence) to enter `live.lock`. */
  async #waitEarlierPending(live: Live, beforeNs: bigint, beforeSeq: number): Promise<void> {
    for (;;) {
      const earlier = [...live.pending].filter(
        (entry) => entry.receivedNs < beforeNs || (entry.receivedNs === beforeNs && entry.seq < beforeSeq)
      );
      if (earlier.length === 0) return;
      await Promise.all(earlier.map((entry) => entry.promise));
    }
  }

  /** Takes over a match that has just become `LIVE`, and tells both players. */
  async start(matchId: string): Promise<void> {
    const { db, clock } = this.#deps;
    // The seats are taken already, so a database hiccup here must not leave a game that nobody runs.
    const found = await this.#ask(`starting match ${matchId}`, async () => {
      const row = await loadMatch(db, matchId);
      if (row?.phase !== "LIVE") throw new Error(`match ${matchId} isn't live`);
      return { row, binding: await this.#bindingOf(row) };
    });
    // `adopt` may have been quicker.
    if (!found || this.#live.has(matchId)) return;
    const live = this.#load(found.row, [], found.binding);
    this.#watch(live.row, live.game, [], clock.nowNs());
    this.#resume(live);
    // The database can have gone away again just now. They should see their board all the same.
    if (live.paused) this.#announce(live);
  }

  /** After a restart. Clocks go on from the last committed move once both players are back, or after 60 s. */
  async recover(row: FullMatch, downMs: number, options: Readonly<{ deferTimer?: boolean }> = {}): Promise<void> {
    const { db, clock, log } = this.#deps;
    const moves = await loadMoves(db, row.id);
    const binding = await this.#bindingOf(row);
    if (this.#live.has(row.id)) return;
    const live = this.#load(row, moves, binding);
    this.#watch(row, live.game, moves, clock.nowNs());
    log.info({ matchId: row.id, ply: live.game.ply, downMs, outageAbort: row.outage_abort }, "took over a live game");
    await live.lock.run(async () => {
      // The last process may have stopped between the final move and the result.
      if (live.game.end) return void (await this.#finish(live, live.game.end, 0));
      if (row.outage_abort || downMs > MAX_OUTAGE_MS) return void (await this.#finish(live, ABORT, 0));
      live.waiting = true;
      // During startup before the HTTP listener opens, leave recovered games paused until `onListen()`.
      if (options.deferTimer && !this.#listening) return;
      await this.#goOn(live);
      if (live.paused) this.#announce(live);
    });
  }

  /** Takes over a live game that nobody runs, because the answer to the claim that began it got lost, or startup failed. */
  async adopt(matchId: string, downMs = 0, options?: Readonly<{ deferTimer?: boolean }>): Promise<void> {
    if (this.#live.has(matchId)) return;
    // Read after that look and not before, so a game that ends right now can't be taken for one that still runs.
    const row = await loadMatch(this.#deps.db, matchId);
    if (row?.phase === "LIVE") await this.recover(row, downMs, options);
  }

  /** Ends a live game that nobody runs and that can't be played any more. It has no result, and both players are free. */
  async abort(matchId: string): Promise<void> {
    const { db } = this.#deps;
    const found = await this.#ask(`giving up on match ${matchId}`, async () => {
      const row = await loadMatch(db, matchId);
      return { row, moves: await loadMoves(db, matchId), binding: row && (await this.#bindingOf(row)) };
    });
    if (found?.row?.phase !== "LIVE" || this.#live.has(matchId)) return;
    const live = this.#load(found.row, found.moves, found.binding);
    await live.lock.run(() => this.#finish(live, ABORT, 0));
  }

  /** A game that ended shortly before a restart. Its delayed stream still has to reach the end. */
  async showEnded(row: FullMatch): Promise<void> {
    const { db, clock, spectators } = this.#deps;
    const moves = await loadMoves(db, row.id);
    const game = this.#gameOf(row, moves, null);
    const now = clock.nowNs();
    this.#watch(row, game, moves, now);
    const end = { result: row.result!, termination: row.termination!, gameHash: row.game_hash!.toString("hex") } as MatchEnd;
    spectators.push(row.id, { fen: game.fen, lastUci: game.moves.at(-1)?.uci ?? null, clocks: game.clocks, end }, this.#nsAt(row.ended_at!, now));
  }

  /**
   * The database stopped answering. Every game stops with it: moves can't be stored, so no clock may run and nobody
   * may lose for being away, whether or not anyone tries to move.
   */
  onDbOutage(): void {
    if (this.#stopped || this.#outageNs !== null) return;
    this.#outageNs = this.#deps.clock.nowNs();
    this.#deps.log.warn({ games: this.#live.size }, "the database is away, so every game is paused");
    for (const live of this.#live.values()) {
      this.#cancelTimer(live);
      const running = !live.paused;
      // A game that is over keeps its result, and only waits for it to be stored.
      if (!live.over) live.paused = true;
      if (running) this.#announce(live);
    }
  }

  /**
   * It takes writes again. An answer to a read isn't enough, because a standby gives that too. Games go on from their
   * last move, or end without a result if it took more than 120 s.
   */
  onDbRecovered(): void {
    if (this.#stopped || this.#outageNs === null) return;
    const { clock, log } = this.#deps;
    const awayMs = elapsedMs(this.#outageNs, clock.nowNs());
    this.#outageNs = null;
    log.info({ awayMs, games: this.#live.size }, "the database is back");
    for (const live of this.#live.values()) {
      if (awayMs > MAX_OUTAGE_MS) live.lost = true;
      // In turn, because a move or a result may be on its way to the database right now.
      this.#later(live);
    }
    this.#wake();
  }

  /** While a private invite is in pre-flight, wait for the funding or abort announcement. */
  async view(sessionId: string, matchId: string): Promise<MatchView | null> {
    const live = this.#live.get(matchId);
    if (live) return this.#view(live, this.#colorOf(live, sessionId));
    const { db, hub } = this.#deps;
    const row = await loadMatch(db, matchId);
    if (!row) throw new Refused("NOT_FOUND");
    const you = colorIn(row, sessionId);
    if (!you) throw new Refused("NOT_YOURS");
    if (row.visibility === "PRIVATE" && row.phase === "READY_CHECK") return null;
    return storedView(db, row, you, hub.isOnline);
  }

  /** Update presentation fields only. True if the lobby has a visible card to refresh. */
  updateProfile({ id, handle, avatar }: SessionRow): boolean {
    const live = this.#bySession.get(id);
    if (!live) return false;
    const color = this.#colorOf(live, id);
    live.row[`${color}_handle`] = handle;
    live.row[`${color}_avatar`] = avatar;
    this.#announce(live);
    return this.#deps.spectators.updateProfiles(live.row.id, playerProfiles(live.row));
  }

  /** Sends both players the whole match. */
  async announce(matchId: string): Promise<void> {
    const live = this.#live.get(matchId);
    if (live) return this.#announce(live);
    const { db, hub } = this.#deps;
    const row = await loadMatch(db, matchId);
    if (!row) return;
    for (const you of COLORS) {
      const sessionId = you === "white" ? row.white_session_id : row.black_session_id;
      if (hub.isOnline(sessionId)) {
        hub.toSession(sessionId, matchTopic(matchId), "match.state", await storedView(db, row, you, hub.isOnline));
      }
    }
  }

  /** `receivedNs` is when the frame arrived, so waiting in a queue here never costs a player time. */
  async move(sessionId: string, d: ClientMessageOf<"match.move">["d"], receivedNs: bigint, ack: () => void, slot?: ActionSlot): Promise<void> {
    const ticket = slot ?? this.reserveAction(sessionId, d.matchId, receivedNs);
    try {
      const live = this.#live.get(d.matchId);
      if (!live) {
        ticket.release();
        return await this.#resentMove(sessionId, d, ack);
      }
      await this.#waitEarlierPending(live, receivedNs, ticket.seq);
      const queued = live.lock.run(async () => {
        const color = this.#colorOf(live, sessionId);
        const before = live.seen.get(d.clientMoveId);
        if (before !== undefined) {
          // A resend gets the answer the first one should have got.
          if (before !== d.ply || live.game.moves[before - 1]!.uci !== d.uci || moverOf(before) !== color) throw new Refused("BAD_MESSAGE");
          return ack();
        }
        this.#assertRunning(live);
        if (d.ply !== live.game.ply + 1) throw new Refused("STALE_PLY");
        if (live.game.turn !== color) throw new Refused("NOT_YOUR_TURN");
        const used = await this.#timeUsed(live, receivedNs);
        const next = live.game.prepare(d.uci, used);
        if (!next) throw new Refused("ILLEGAL_MOVE");

        if (!(await this.#commit(live, next, d.clientMoveId))) throw new Refused("MATCH_OVER");
        this.#cancelTimer(live);
        live.game.play(next);
        live.seen.set(d.clientMoveId, next.ply);
        ack();
        // Stored, but only after too long. A move that ended the game still did.
        if (live.lost && !next.end) return void (await this.#finish(live, ABORT, 0));
        this.#showMove(live, next);
        if (next.end) await this.#finish(live, next.end, 0);
      });
      // Release only after `live.lock.run(...)` has synchronously queued this task ahead of later waiters.
      ticket.release();
      await queued;
    } finally {
      ticket.release();
    }
  }

  async resign(sessionId: string, matchId: string, receivedNs: bigint, ack: () => void, slot?: ActionSlot): Promise<void> {
    await this.#act(
      sessionId,
      matchId,
      receivedNs,
      async (live, color, used) => {
        const stored = await this.#finish(live, { result: winFor(opponentOf(color)), termination: TERMINATION.RESIGNATION }, used);
        // An `ack` is a promise that a restart can't take back.
        if (!stored) throw new Refused("SERVER_RESTARTING");
        ack();
      },
      slot
    );
  }

  async draw(sessionId: string, d: ClientMessageOf<"match.draw_offer">["d"], receivedNs: bigint, ack: () => void, slot?: ActionSlot): Promise<void> {
    await this.#act(
      sessionId,
      d.matchId,
      receivedNs,
      async (live, color, used) => {
        const theirs = live.drawOffer === opponentOf(color);
        if (d.action === "offer" && !theirs) {
          if (live.drawOffer === color) return ack();
          if (live.offers[color] >= MAX_DRAW_OFFERS) throw new Refused("RATE_LIMITED");
          await this.#countOffer(live, color);
          live.drawOffer = color;
          ack();
          return this.#both(live, "match.draw_offer", { matchId: d.matchId, by: color, action: "offer" });
        }
        if (!theirs) throw new Refused("STALE_PLY");
        live.drawOffer = null;
        if (d.action === "decline") {
          ack();
          return this.#both(live, "match.draw_offer", { matchId: d.matchId, by: color, action: "decline" });
        }
        // Accepting it, or offering one while theirs is open, means both players want the draw.
        if (!(await this.#finish(live, { result: 3, termination: TERMINATION.AGREEMENT }, used))) throw new Refused("SERVER_RESTARTING");
        ack();
      },
      slot
    );
  }

  /** `awayNs` is when the player's last connection ended, or null when they are back. */
  presence(sessionId: string, awayNs: bigint | null): void {
    const live = this.#bySession.get(sessionId);
    if (!live) return;
    const receivedNs = this.#deps.clock.nowNs();
    void live.lock
      .run(async () => {
        if (live.over) return;
        const color = this.#colorOf(live, sessionId);
        // A timer can still be waiting for a timely action. A later reconnect cannot undo that deadline.
        const since = live.seats[color].awayNs;
        if (!live.paused && live.game.charged && since !== null && receivedNs >= since + nsOf(ABANDON_MS)) return;
        // A silent connection is noticed late. If the clocks stood still in between, that time isn't theirs.
        live.seats[color].awayNs = awayNs !== null && awayNs < live.resumedNs ? live.resumedNs : awayNs;
        if (live.paused) {
          if (this.#bothHere(live)) this.#resume(live);
          return;
        }
        this.#arm(live);
        const opponent = opponentOf(color);
        this.#deps.hub.toSession(live.seats[opponent].sessionId, matchTopic(live.row.id), "match.state", this.#view(live, opponent));
      })
      .catch((error: unknown) => this.#failed(live, error));
  }

  /** Stops every timer. The games stay `LIVE` in the database for the next process. */
  stop(): void {
    this.#stopped = true;
    for (const live of this.#live.values()) {
      this.#cancelTimer(live);
      for (const entry of [...live.pending]) entry.release();
    }
    this.#live.clear();
    this.#bySession.clear();
    this.#wake();
  }

  // -------------------------------------------------------------- private

  async #bindingOf(row: FullMatch): Promise<BindingRow | null> {
    if (row.kind !== "STAKED") return null;
    const binding = await loadBinding(this.#deps.db, row.id);
    if (!binding) throw new Error(`staked match ${row.id} has no escrow binding`);
    return binding;
  }

  #load(row: FullMatch, moves: readonly MoveRow[], binding: BindingRow | null): Live {
    const { hub, clock } = this.#deps;
    const now = clock.nowNs();
    const seat = (sessionId: string): Seat => ({ sessionId, awayNs: hub.isOnline(sessionId) ? null : now });
    const live: Live = {
      row,
      binding,
      game: this.#gameOf(row, moves, binding),
      seats: { white: seat(row.white_session_id), black: seat(row.black_session_id) },
      lock: new Mutex(),
      seen: new Map(moves.map((m) => [m.client_move_id, m.ply])),
      turnNs: now,
      resumedNs: now,
      paused: true,
      waiting: false,
      lost: false,
      drawOffer: null,
      offers: { white: row.white_draw_offers, black: row.black_draw_offers },
      over: false,
      end: null,
      unstored: null,
      pending: new Set(),
      retryMs: RETRY_RESULT_MS,
      timerGen: 0,
      cancelTimer: () => {},
    };
    this.#live.set(row.id, live);
    for (const color of COLORS) this.#bySession.set(live.seats[color].sessionId, live);
    return live;
  }

  #gameOf(row: FullMatch, moves: readonly MoveRow[], binding: BindingRow | null): Game {
    return new Game(
      {
        startFen: row.start_fen,
        baseMs: row.base_ms,
        incrementMs: row.increment_ms,
        startedAtMs: (row.started_at ?? row.created_at).getTime(),
        serverMatchId: row.id,
        contractId: binding?.contract_id.toString("hex") ?? null,
        escrowMatchId: binding?.escrow_match_id.toString("hex") ?? null,
      },
      moves.map((m) => ({ uci: m.uci, elapsedMs: m.elapsed_ms }))
    );
  }

  /** A stored time on the clock that never jumps. */
  #nsAt = (date: Date, nowNs: bigint): bigint => nowNs - nsOf(Math.max(0, this.#deps.clock.wallMs() - date.getTime()));

  /** Feeds the delayed stream. After a restart, stored times keep every old move exactly as late as before. */
  #watch(row: FullMatch, game: Game, moves: readonly MoveRow[], nowNs: bigint): void {
    const { spectators } = this.#deps;
    const at = (date: Date): bigint => this.#nsAt(date, nowNs);
    const frameOf = (shown: Game) => ({ fen: shown.fen, lastUci: shown.moves.at(-1)?.uci ?? null, clocks: shown.clocks, end: null });
    spectators.start(
      {
        matchId: row.id,
        ...playerProfiles(row),
        time: timeControlOf(row.base_ms, row.increment_ms),
        kind: row.kind,
        visibility: row.visibility,
      },
      frameOf(new Game(game.setup)),
      moves.length || row.ended_at ? at(row.started_at ?? row.created_at) : nowNs
    );
    // Only the last position that is already public matters, and every one after it.
    const cutoff = nowNs - nsOf(DELAY_SECONDS[row.kind] * 1_000);
    const shown = moves.filter((move) => at(move.received_at) <= cutoff).length;
    const replay = new Game(game.setup, game.moves.slice(0, shown));
    if (shown) spectators.push(row.id, frameOf(replay), at(moves[shown - 1]!.received_at));
    for (const move of moves.slice(shown)) {
      replay.play(replay.prepare(move.uci, move.elapsed_ms)!);
      spectators.push(row.id, frameOf(replay), at(move.received_at));
    }
  }

  #colorOf(live: Live, sessionId: string): Color {
    const color = colorIn(live.row, sessionId);
    if (!color) throw new Refused("NOT_YOURS");
    return color;
  }

  #assertRunning(live: Live): void {
    if (live.over) throw new Refused("MATCH_OVER");
    if (live.paused || this.#stopped) throw new Refused("SERVER_RESTARTING");
  }

  /** How long the player to move has been thinking at `atNs`. If that was too long, the game ends here. */
  async #timeUsed(live: Live, atNs: bigint): Promise<number> {
    const used = elapsedMs(live.turnNs, atNs);
    const deadline = this.#deadline(live);
    if (atNs >= deadline.atNs) {
      const ended = await this.#finish(live, deadline.end, elapsedMs(live.turnNs, deadline.atNs), true);
      throw new Refused(ended ? "MATCH_OVER" : "SERVER_RESTARTING");
    }
    return used;
  }

  /** Uses up one draw offer. It is stored first, so a restart can't give it back. */
  async #countOffer(live: Live, color: Color): Promise<void> {
    const { db, epoch } = this.#deps;
    const offers = live.offers[color] + 1;
    try {
      await saveDrawOffers(db, live.row.id, epoch, color, offers);
    } catch (error) {
      if (error instanceof FencedError) this.#deps.onFenced();
      else if (isOutage(error)) this.onDbOutage();
      else throw error;
      throw new Refused("SERVER_RESTARTING");
    }
    live.offers[color] = offers;
  }

  /** Everything a player can do besides moving. */
  async #act(
    sessionId: string,
    matchId: string,
    receivedNs: bigint,
    run: (live: Live, color: Color, usedMs: number) => Promise<void> | void,
    slot?: ActionSlot
  ): Promise<void> {
    const ticket = slot ?? this.reserveAction(sessionId, matchId, receivedNs);
    try {
      const live = this.#live.get(matchId);
      if (!live) {
        ticket.release();
        const phase = (await this.view(sessionId, matchId))?.phase;
        throw new Refused(phase === "ENDED" || phase === "ABORTED" ? "MATCH_OVER" : phase === "LIVE" ? "SERVER_RESTARTING" : "NOT_YOUR_TURN");
      }
      await this.#waitEarlierPending(live, receivedNs, ticket.seq);
      const queued = live.lock.run(async () => {
        const color = this.#colorOf(live, sessionId);
        this.#assertRunning(live);
        await run(live, color, await this.#timeUsed(live, receivedNs));
      });
      ticket.release();
      await queued;
    } finally {
      ticket.release();
    }
  }

  /** A move for a game that isn't running. The only good answer is the `ack` for one that had counted. */
  async #resentMove(sessionId: string, d: ClientMessageOf<"match.move">["d"], ack: () => void): Promise<void> {
    const { db } = this.#deps;
    const row = await loadMatch(db, d.matchId);
    if (!row) throw new Refused("NOT_FOUND");
    const color = colorIn(row, sessionId);
    if (!color) throw new Refused("NOT_YOURS");
    const stored = await findMove(db, d.matchId, d.clientMoveId);
    if (stored && stored.ply === d.ply && stored.uci === d.uci && moverOf(stored.ply) === color) return ack();
    throw new Refused(row.phase === "ENDED" || row.phase === "ABORTED" ? "MATCH_OVER" : row.phase === "LIVE" ? "SERVER_RESTARTING" : "NOT_YOUR_TURN");
  }

  /**
   * Stores a move. While the database is away the clocks stand still, and after 120 s of that the game is
   * void, whatever the move would have done. False means the game ended here without this move.
   */
  async #commit(live: Live, move: PreparedMove, clientMoveId: string): Promise<boolean> {
    const { db, clock, epoch, log } = this.#deps;
    const matchId = live.row.id;
    /** An earlier attempt may have gone through although its answer was lost. */
    const isStored = async (): Promise<boolean> => {
      const stored = await findMove(db, matchId, clientMoveId);
      return stored?.ply === move.ply && stored.uci === move.uci;
    };
    /** Since when this move has been waiting. Another game may see the database again before this one does. */
    let sinceNs: bigint | null = null;
    for (let wait = 100; ; wait = Math.min(2_000, wait * 2)) {
      try {
        if (await commitMove(db, { ...move, matchId, epoch, clientMoveId })) break;
        // If it isn't there either, this game isn't ours any more.
        if (await isStored()) break;
        throw new FencedError(`ply ${move.ply} of match ${matchId} was refused`);
      } catch (error) {
        if (error instanceof FencedError) {
          this.#deps.onFenced();
          throw new Refused("SERVER_RESTARTING");
        }
        if (this.#stopped) throw new Refused("SERVER_RESTARTING");
        if (!isOutage(error)) {
          // The opponent already used this ID. A paused game goes on with the next heartbeat.
          throw uniqueViolation(error) ? new Refused("BAD_MESSAGE") : error;
        }
        log.warn({ err: error, matchId }, "a move is waiting for the database");
        this.onDbOutage();
        sinceNs ??= this.#outageNs!;
      }
      await this.#sleep(wait);
      if (this.#stopped) throw new Refused("SERVER_RESTARTING");
      // Looked at before every attempt. The database can be back by now, and this move may still come too late.
      if (!live.lost && elapsedMs(sinceNs, clock.nowNs()) <= MAX_OUTAGE_MS) continue;
      live.lost = true;
      const found = await this.#ask(`the last move of match ${matchId}`, async () => ({ stored: await isStored() }));
      if (!found) throw new Refused("SERVER_RESTARTING");
      if (!found.stored) await this.#finish(live, ABORT, 0);
      return found.stored;
    }
    this.onDbRecovered();
    // The move that was waiting is about to be shown, and that starts the opponent's clock.
    if (live.paused) this.#restartClocks(live);
    return true;
  }

  #showMove(live: Live, move: PreparedMove): void {
    const { clock, spectators } = this.#deps;
    const matchId = live.row.id;
    const { uci } = move;
    live.turnNs = clock.nowNs();
    if (move.ply === 2 && !move.end) this.#resetAbsences(live);
    if (live.drawOffer === opponentOf(move.mover)) {
      this.#both(live, "match.draw_offer", { matchId, by: live.drawOffer, action: "lapsed" });
      live.drawOffer = null;
    }
    const clocks = { ...live.game.clocks, running: !move.end && live.game.charged ? live.game.turn : null };
    this.#both(live, "match.move", { matchId, ply: move.ply, uci, san: move.san, elapsedMs: move.elapsedMs, clocks });
    spectators.push(matchId, { fen: move.fen, lastUci: uci, clocks: live.game.clocks, end: null }, live.turnNs);
    if (!move.end) this.#arm(live);
  }

  #bothHere = (live: Live): boolean => COLORS.every((color) => live.seats[color].awayNs === null);

  /** In turn, because a move or a result of this game may be on its way to the database right now. */
  #later(live: Live): void {
    void live.lock.run(() => this.#goOn(live)).catch((error: unknown) => this.#failed(live, error));
  }

  /** What a game that stands still does next. One that runs again already is left alone, so this may be asked twice. */
  async #goOn(live: Live): Promise<void> {
    if (live.over || this.#stopped) return;
    if (live.unstored) await this.#finish(live, live.unstored.end, live.unstored.tailMs);
    else if (live.lost) await this.#finish(live, ABORT, 0);
    else if (!this.#listening || this.#outageNs !== null || !live.paused) return;
    else if (live.waiting && !this.#bothHere(live)) {
      // After a restart the clocks start once both players are back, or after 60 s.
      this.#cancelTimer(live);
      const gen = live.timerGen;
      live.cancelTimer = this.#deps.clock.after(RESUME_WAIT_MS, () => {
        void live.lock.run(async () => {
          if (live.timerGen === gen) this.#resume(live);
        }).catch((error: unknown) => this.#failed(live, error));
      });
    } else this.#resume(live);
  }

  /** Starts or restarts the clock of the player to move. Not while the database is away: `#goOn` does it then. */
  #resume(live: Live): void {
    if (!this.#listening || live.over || live.lost || live.unstored || this.#stopped || this.#outageNs !== null) return;
    this.#restartClocks(live);
    this.#arm(live);
    this.#announce(live);
  }

  /** The clocks have stood still until now. Nobody is charged for that time, or for having been away during it. */
  #restartClocks(live: Live): void {
    this.#cancelTimer(live);
    live.paused = live.waiting = false;
    live.turnNs = this.#deps.clock.nowNs();
    this.#resetAbsences(live);
  }

  /** Count absences from when clocks start, including silence the next heartbeat will report. */
  #resetAbsences(live: Live): void {
    live.resumedNs = live.turnNs;
    for (const color of COLORS) {
      const seat = live.seats[color];
      seat.awayNs = this.#deps.hub.isOnline(seat.sessionId) ? null : live.turnNs;
    }
  }

  /** When the game ends if nobody does anything, and how. */
  #deadline(live: Live): { atNs: bigint; end: GameEnd } {
    const { game } = live;
    const flag = { atNs: live.turnNs + nsOf(game.limitMs), end: game.timeUp() };
    if (!game.charged) return flag;
    return [game.turn, opponentOf(game.turn)].reduce((first, color) => {
      const { awayNs } = live.seats[color];
      if (awayNs === null || awayNs + nsOf(ABANDON_MS) >= first.atNs) return first;
      return { atNs: awayNs + nsOf(ABANDON_MS), end: { result: winFor(opponentOf(color)), termination: TERMINATION.ABANDONMENT } };
    }, flag);
  }

  #cancelTimer(live: Live): void {
    // clearTimeout cannot retract a callback already waiting for reservations or the match lock.
    live.timerGen++;
    live.cancelTimer();
  }

  #arm(live: Live): void {
    this.#cancelTimer(live);
    if (live.over || live.paused || this.#stopped) return;
    const gen = live.timerGen;
    const { clock } = this.#deps;
    const targetNs = this.#deadline(live).atNs;
    const left = Number(targetNs - clock.nowNs()) / 1e6;
    live.cancelTimer = clock.after(left, () => {
      const check = async (): Promise<void> => {
        await this.#waitEarlierPending(live, targetNs, 0);
        await live.lock.run(async () => {
          if (live.timerGen !== gen) return;
          if (live.over || live.paused || this.#stopped) return;
          const { atNs, end } = this.#deadline(live);
          // A move, or a player coming back, may have beaten the timer.
          if (clock.nowNs() < atNs) return this.#arm(live);
          await this.#finish(live, end, elapsedMs(live.turnNs, atNs), true);
        });
      };
      void check().catch((error: unknown) => this.#failed(live, error));
    });
  }

  /**
   * Ends the game. `byClock` means that only time decided it, a flag or an absence. If the database turns out to be
   * away just then, that time wasn't the player's, and the game goes on instead. False unless the result is stored.
   * A result that is refused for any other reason is kept and tried again, so no game stays over without one.
   */
  async #finish(live: Live, end: GameEnd, tailMs: number, byClock = false): Promise<boolean> {
    if (live.over) return live.end !== null;
    const { db, clock, hub, epoch, spectators, marginBlocks, log } = this.#deps;
    const matchId = live.row.id;
    live.over = true;
    this.#cancelTimer(live);
    let gameHash: string;
    try {
      const finished = live.game.finish(end, tailMs);
      gameHash = finished.gameHash;
      const store = async (): Promise<true> => {
        await endMatch(db, { matchId, epoch, ply: live.game.ply, end, ...finished, outageMarginBlocks: marginBlocks() });
        return true;
      };
      if (!(await (byClock ? this.#storeTimeUp(live, store) : this.#persist(`the result of match ${matchId}`, store)))) return false;
    } catch (error) {
      this.#keepResult(live, end, tailMs, error);
      return false;
    }
    live.unstored = null;
    live.end = { ...end, gameHash };
    this.#live.delete(matchId);
    for (const color of COLORS) {
      const { sessionId } = live.seats[color];
      if (this.#bySession.get(sessionId) === live) this.#bySession.delete(sessionId);
      hub.toSession(sessionId, matchTopic(matchId), "match.state", this.#view(live, color));
    }
    spectators.push(
      matchId,
      { fen: live.game.fen, lastUci: live.game.moves.at(-1)?.uci ?? null, clocks: live.game.clocks, end: live.end },
      clock.nowNs()
    );
    log.info({ matchId, ...end, ply: live.game.ply, gameHash }, "game over");
    return true;
  }

  /** One attempt to store an end that only time decided. If it fails, the game is open again and paused. */
  async #storeTimeUp(live: Live, store: () => Promise<true>): Promise<boolean> {
    const matchId = live.row.id;
    try {
      return await store();
    } catch (error) {
      if (error instanceof FencedError) {
        this.#deps.onFenced();
        return false;
      }
      if (!isOutage(error)) throw error;
      this.onDbOutage();
    }
    // The answer may have been lost after the result was stored. Then it stands.
    const found = await this.#ask(`whether match ${matchId} ended`, async () => ({ row: await loadMatch(this.#deps.db, matchId) }));
    if (!found) return false;
    if (found.row?.phase === "ENDED") return true;
    live.over = false;
    live.paused = true;
    return false;
  }

  /** The database is there and refused a decided result. Nothing may change it, so the game stands still and tries again. */
  #keepResult(live: Live, end: GameEnd, tailMs: number, error: unknown): void {
    const { clock, log } = this.#deps;
    log.error({ err: error, matchId: live.row.id, ...end, retryMs: live.retryMs }, "a result couldn't be stored, so it is tried again");
    live.unstored = { end, tailMs };
    live.over = false;
    live.paused = true;
    this.#announce(live);
    if (this.#stopped) return;
    live.cancelTimer = clock.after(live.retryMs, () => this.#later(live));
    live.retryMs = Math.min(60_000, live.retryMs * 2);
  }

  /** Writes until it is stored, which also proves that an outage is over. Null when this process has to stop instead. */
  async #persist<T>(what: string, write: () => Promise<T>): Promise<T | null> {
    const done = await this.#ask(what, write);
    if (done !== null) this.onDbRecovered();
    return done;
  }

  /** Tries until the database answers. Null when this process has to stop instead. */
  async #ask<T>(what: string, ask: () => Promise<T>): Promise<T | null> {
    for (let wait = 100; ; wait = Math.min(5_000, wait * 2)) {
      try {
        return await ask();
      } catch (error) {
        if (error instanceof FencedError) {
          this.#deps.onFenced();
          return null;
        }
        if (!isOutage(error)) throw error;
        if (this.#stopped) return null;
        this.onDbOutage();
        this.#deps.log.warn({ err: error, what }, "waiting for the database");
        await this.#sleep(wait);
        if (this.#stopped) return null;
      }
    }
  }

  /** `ms`, or less if the database comes back or this process stops in the meantime. */
  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        cancel();
        this.#sleepers.delete(wake);
        resolve();
      };
      const cancel = this.#deps.clock.after(ms, wake);
      this.#sleepers.add(wake);
    });
  }
  #wake(): void {
    for (const wake of [...this.#sleepers]) wake();
  }

  #view(live: Live, you: Color): MatchView {
    const { row, game, seats, binding } = live;
    const opponent = opponentOf(you);
    const running = !live.over && !live.paused && game.charged ? game.turn : null;
    const clocks = { ...game.clocks, running };
    const thinking = live.over || live.paused ? 0 : elapsedMs(live.turnNs, this.#deps.clock.nowNs());
    if (running) clocks[running] = Math.max(0, clocks[running] - thinking);
    return {
      matchId: row.id,
      phase: live.end ? "ENDED" : "LIVE",
      you,
      ...playerProfiles(row),
      kind: row.kind,
      time: timeControlOf(row.base_ms, row.increment_ms),
      startFen: row.start_fen,
      ply: game.ply,
      moves: game.moves.map(({ uci, san, elapsedMs: used }) => ({ uci, san, elapsedMs: used })),
      clocks,
      firstMoveLeftMs: live.end || game.charged ? null : Math.max(0, FIRST_MOVE_MS - thinking),
      drawOffer: live.over ? null : live.drawOffer,
      opponentOnline: seats[opponent].awayNs === null,
      pausedByServer: !live.end && (live.paused || live.over),
      readyDeadline: null,
      readyStakeLux: null,
      ready: { white: row.white_ready, black: row.black_ready },
      end: live.end,
      escrow: binding && escrowView(row, binding, null, you),
    };
  }

  #announce(live: Live): void {
    for (const color of COLORS) {
      this.#deps.hub.toSession(live.seats[color].sessionId, matchTopic(live.row.id), "match.state", this.#view(live, color));
    }
  }

  #both(live: Live, ...[t, d]: Parameters<Hub["toSession"]> extends [string, string, infer T, infer D] ? [T, D] : never): void {
    for (const color of COLORS) this.#deps.hub.toSession(live.seats[color].sessionId, matchTopic(live.row.id), t, d);
  }

  #failed(live: Live, error: unknown): void {
    if (error instanceof Refused) return;
    this.#deps.log.error({ err: error, matchId: live.row.id }, "a live game failed");
  }
}
