/** Matches that nobody runs, a node that hangs, and a start without one. Casual games go on through all of it. */
import { TERMINATION as T } from "@duskchess/game-record";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashToken } from "../src/auth.ts";
import { startServer, type GameServer } from "../src/server.ts";
import { claimSeat, loadBinding, seekBy } from "../src/store.ts";
import { DUSK } from "./fakes.ts";
import { CASUAL, Client, fakeVerifier, loseNextCommit, MATE, play, seat, testConfig } from "./helpers.ts";
import { awaitDeposit, balancesIn, createWorld, deposit, FAST, fund, jobOf, restart, settleUntil, STAKED, view, wallet, wonBy, type World } from "./staked.ts";

const phaseOf = async (world: World, matchId: string): Promise<string> =>
  ((await world.db.query("SELECT phase FROM matches WHERE id = $1", [matchId])).rows[0] as { phase: string }).phase;
const busy = async (world: World, clients: Client[]): Promise<(string | null)[]> => {
  const { rows } = await world.db.query<{ active_match_id: string | null }>("SELECT active_match_id FROM sessions WHERE token_hash = ANY($1::bytea[])", [
    clients.map((c) => hashToken(c.cookie.split("=")[1]!)),
  ]);
  return rows.map((row) => row.active_match_id);
};

describe("a match that nobody runs", () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld({ config: { publicStakedLobbyEnabled: true } });
  });
  afterAll(() => world.end());

  it("reopens a private invite on restart if the seat was claimed but funding never began", async () => {
    const first = await createWorld();
    try {
      const [creator, opponent] = await Promise.all([wallet(first), wallet(first)]);
      const { seekId } = await creator.send("seek.create", STAKED);
      loseNextCommit(first);
      await expect(opponent.send("seek.join", { seekId })).rejects.toThrow("SERVER_RESTARTING");
      const [matchId] = await busy(first, [creator]);
      expect(await phaseOf(first, matchId!)).toBe("READY_CHECK");
      await first.stop();
      const next = await restart(first);
      try {
        const resumed = { ...first, db: next.db };
        expect(await phaseOf(resumed, matchId!)).toBe("ABORTED");
        expect(await busy(resumed, [creator, opponent])).toEqual([null, null]);
        expect(await seekBy(next.db, { seekId: seekId! })).toMatchObject({ status: "OPEN", visibility: "PRIVATE" });
        expect(await loadBinding(next.db, matchId!)).toBeNull();
        expect(first.chain.locked).toBe(0n);
      } finally {
        await next.stop();
      }
    } finally {
      await first.end();
    }
  });

  it("in its ready-check is given up on once the time is up, and the table opens again", async () => {
    const [creator, opponent, watcher] = [await wallet(world), await wallet(world), await wallet(world)];
    await creator.send("lobby.subscribe");
    const { seekId } = await creator.send("seek.create", STAKED);
    // Committed, and the process never got as far as `coordinator.begin`.
    const sessionOf = async (c: Client) => (await world.db.query("SELECT id FROM sessions WHERE account = $1", [c.session.account])).rows[0].id as string;
    const { matchId, seek } = await claimSeat(world.db, {
      seekId: seekId!,
      joinerId: await sessionOf(opponent),
      epoch: world.epoch,
      publicStakedEnabled: false,
      readyCheckMs: 700,
    });
    expect(world.coordinator!.tracks(matchId)).toBe(false);
    // While its time runs, the claim's answer may still be on its way. Only the table that is taken goes at once.
    const from = creator.mark;
    await world.reconcile();
    expect(await phaseOf(world, matchId)).toBe("READY_CHECK");
    await creator.on("lobby.seek.remove", (d) => d.seekId === seekId && d.version === seek.version, from);

    await new Promise((resolve) => setTimeout(resolve, 750));
    await world.reconcile();
    for (const player of [creator, opponent]) await player.on("match.state", (d) => d.matchId === matchId && d.phase === "ABORTED");
    expect(await phaseOf(world, matchId)).toBe("ABORTED");
    expect(await busy(world, [creator, opponent])).toEqual([null, null]);
    await creator.on("lobby.seek.upsert", (d) => d.seekId === seekId && d.version > seek.version, from);
    // Nobody missed anything, so nobody has a cooldown, and someone else can sit down.
    expect((await watcher.send("seek.join", { seekId })).matchId).toBeDefined();
    await opponent.send("seek.create", STAKED);
  });

  it("does not reopen an orphaned ready-check after the creator's disconnect grace", async () => {
    const [creator, joiner] = await Promise.all([wallet(world), wallet(world)]);
    const { seekId } = await creator.send("seek.create", STAKED);
    const joinerId = (await world.db.query("SELECT id FROM sessions WHERE account = $1", [joiner.session.account])).rows[0].id;
    const { matchId } = await claimSeat(world.db, { seekId: seekId!, joinerId, epoch: world.epoch, publicStakedEnabled: false, readyCheckMs: 60_000 });
    await creator.leave();
    await world.clock.advance(21_000);
    await world.db.query("UPDATE matches SET ready_deadline = now() - interval '1 minute' WHERE id = $1", [matchId]);
    await world.reconcile();
    expect(await phaseOf(world, matchId)).toBe("ABORTED");
    expect((await seekBy(world.db, { seekId: seekId! }))?.status).toBe("CANCELLED");
  });

  it.each(["PUBLIC", "PRIVATE"] as const)("leaves a slow %s pre-flight alone, even on reconnect", async (visibility) => {
    const table = await Promise.all([wallet(world), wallet(world)]);
    const { seekId } = await table[0].send("seek.create", { ...STAKED, visibility });
    const { status } = world.chain;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    world.chain.status = async () => {
      entered();
      await blocked;
      return status();
    };
    try {
      const { matchId } = await table[1].send("seek.join", { seekId });
      if (visibility === "PUBLIC") {
        await Promise.all(table.map((c) => c.on("match.ready_check")));
        await Promise.all(table.map((c) => c.send("match.ready_check", { matchId, ready: true })));
      }
      await started;
      await world.db.query("UPDATE matches SET ready_deadline = now() - interval '1 minute' WHERE id = $1", [matchId]);
      await world.reconcile();
      expect(await phaseOf(world, matchId!)).toBe("READY_CHECK");
      if (visibility === "PRIVATE") {
        await table[0].leave();
        await table[0].connect();
        await table[0].send("match.state", { matchId });
        expect(table[0].last("match.ready_check")).toBeUndefined();
        expect(table[0].last("match.state")).toBeUndefined();
      }
      release();
      await table[0].on("match.state", (d) => d.phase === "FUNDING");
    } finally {
      release();
      world.chain.status = status;
    }
  });

  it("while it waits for deposits is followed again, and becomes a game", async () => {
    const table = await awaitDeposit(world);
    // As if the answer to `startFunding` had been lost, and with it every trace in memory.
    world.coordinator!.stop();
    await deposit(world, table);
    world.chain.mine();
    await world.coordinator!.poll();
    expect((await loadBinding(world.db, table.matchId))!.state).toBe("AWAITING_CREATE");
    await world.reconcile();
    await world.coordinator!.poll();
    expect((await loadBinding(world.db, table.matchId))!.state).toBe("AWAITING_JOIN");
    world.chain.join(table.opponent.session.account!, table.escrowId);
    world.chain.mine();
    await world.coordinator!.poll();
    expect(await phaseOf(world, table.matchId)).toBe("LIVE");
    await table.creator.move(table.matchId, 1, "e2e4");
    await table.creator.send("match.resign", { matchId: table.matchId });
  });

  it("and is live is played, although the answer to the claim got lost", async () => {
    const [white, black, lobby] = await Promise.all([world.client(), world.client(), world.client()]);
    await lobby.send("lobby.subscribe");
    const { seekId } = await white.send("seek.create", CASUAL);
    // The joiner had a table too. The claim closed it, and that answer was the same one.
    const own = await black.send("seek.create", CASUAL);
    await lobby.on("lobby.seek.upsert", (d) => d.seekId === own.seekId);
    loseNextCommit(world);
    await expect(black.send("seek.join", { seekId })).rejects.toThrow("SERVER_RESTARTING");
    const [matchId] = await busy(world, [white]);
    expect(await phaseOf(world, matchId!)).toBe("LIVE");
    await expect(white.move(matchId!, 1, "e2e4")).rejects.toThrow();

    const from = lobby.mark;
    await world.clock.advance(10_100);
    for (const player of [white, black]) await player.on("match.state", (d) => d.matchId === matchId && d.phase === "LIVE" && !d.pausedByServer);
    for (const gone of [seekId, own.seekId]) await lobby.on("lobby.seek.remove", (d) => d.seekId === gone, from);
    await play(white, black, matchId!, MATE);
    expect((await black.on("match.state", (d) => d.end !== null)).d.end).toMatchObject({ result: 1, termination: T.CHECKMATE });
    // A finished game isn't picked up again, and a second look at a running one changes nothing.
    const next = await seat(world);
    await play(next.white, next.black, next.matchId, "e2e4");
    const quiet = next.white.mark;
    await Promise.all([world.reconcile(), world.reconcile()]);
    expect(await phaseOf(world, matchId!)).toBe("ENDED");
    expect(next.white.log.slice(quiet).filter((m) => m.t === "match.state")).toEqual([]);
    await play(next.white, next.black, next.matchId, "e7e5", 2);
  });

  it("and is live for a stake is only played if its stakes are still good", async () => {
    for (const late of [false, true]) {
      const table = await awaitDeposit(world);
      await deposit(world, table);
      world.chain.mine();
      await world.coordinator!.poll();
      world.chain.join(table.opponent.session.account!, table.escrowId);
      world.chain.mine();
      loseNextCommit(world);
      await world.coordinator!.poll();
      world.coordinator!.stop();
      expect(await phaseOf(world, table.matchId)).toBe("LIVE");
      if (late) world.chain.height = world.chain.matches.get(table.escrowId)!.settlementDeadline;
      await world.reconcile();
      const { phase, end } = await view(table.creator, table.matchId);
      expect({ phase, end }).toMatchObject(late ? { phase: "ENDED", end: { result: 4, termination: T.SERVER_ABORT } } : { phase: "LIVE", end: null });
      if (!late) await table.creator.send("match.resign", { matchId: table.matchId });
    }
  });

  it("belongs to the process that owns it, and an older one leaves it alone", async () => {
    const [creator, opponent] = [await wallet(world), await wallet(world)];
    const { seekId } = await creator.send("seek.create", STAKED);
    const id = (await world.db.query("SELECT id FROM sessions WHERE account = $1", [opponent.session.account])).rows[0].id as string;
    const { matchId } = await claimSeat(world.db, { seekId: seekId!, joinerId: id, epoch: world.epoch, publicStakedEnabled: false, readyCheckMs: 1 });
    await world.db.query("UPDATE matches SET owner_epoch = owner_epoch + 1 WHERE id = $1", [matchId]);
    await world.reconcile();
    expect(await phaseOf(world, matchId)).toBe("READY_CHECK");
    expect((await seekBy(world.db, { seekId: seekId! }))!.status).toBe("MATCHED");
    await world.db.query("UPDATE matches SET owner_epoch = owner_epoch - 1 WHERE id = $1", [matchId]);
    await world.reconcile();
    expect(await phaseOf(world, matchId)).toBe("ABORTED");
  });

  it("restores a committed seek whose reply was lost before lobby publication", async () => {
    const [owner, watcher, joiner] = await Promise.all([world.client(), world.client(), world.client()]);
    await owner.send("lobby.subscribe");
    await watcher.send("lobby.subscribe");
    await Promise.all([owner, watcher].map((c) => c.on("lobby.snapshot")));
    loseNextCommit(world);
    await expect(owner.send("seek.create", CASUAL)).rejects.toThrow("SERVER_RESTARTING");
    expect((await owner.http("POST", "/api/session")).body.openSeek).toBeNull();

    const fromOwner = owner.mark;
    const fromWatcher = watcher.mark;
    await world.reconcile();
    const { d: upserted } = await watcher.on("lobby.seek.upsert", () => true, fromWatcher);
    const { d: snap } = await owner.on("lobby.snapshot", (s) => s.openSeek?.seekId === upserted.seekId, fromOwner);
    expect(snap.openSeek?.seekId).toBe(upserted.seekId);
    const { matchId } = await joiner.send("seek.join", { seekId: upserted.seekId });
    expect(matchId).toBeDefined();
    await joiner.on("match.state", (d) => d.matchId === matchId && d.phase === "LIVE");
    await joiner.send("match.resign", { matchId: matchId! });
  });

  it("closes a lost-ack seek when its owner disconnects past the 20 s grace before reconciliation runs", async () => {
    const [owner, watcher] = await Promise.all([world.client(), world.client()]);
    await watcher.send("lobby.subscribe");
    await watcher.on("lobby.snapshot");
    loseNextCommit(world);
    await expect(owner.send("seek.create", CASUAL)).rejects.toThrow("SERVER_RESTARTING");
    await owner.leave();
    // Disconnect grace expires before reconcile() restores the lost-ack seek into memory.
    await world.clock.advance(21_000);
    const from = watcher.mark;
    await world.reconcile();
    expect(watcher.log.slice(from).filter((m) => m.t === "lobby.seek.upsert")).toEqual([]);
    const { rows } = await world.db.query<{ status: string }>(
      "SELECT status FROM lobby_seeks k JOIN sessions s ON s.id = k.creator_session_id WHERE s.token_hash = $1",
      [hashToken(owner.cookie.split("=")[1]!)]
    );
    expect(rows).toEqual([{ status: "CANCELLED" }]);
  });
});

describe("a node that hangs", () => {
  it("for 8 s doesn't keep the health page from answering at once, first or later", async () => {
    const world = await createWorld();
    const { tip } = world.chain;
    const health = async () => {
      const began = performance.now();
      const reply = await fetch(`${world.url}/healthz`);
      return { status: reply.status, ms: performance.now() - began, ...((await reply.json()) as Record<string, unknown>) };
    };
    const hanging = () => new Promise<Awaited<ReturnType<typeof tip>>>((_, reject) => setTimeout(() => reject(new Error("too late")), 8_000).unref());
    try {
      world.chain.tip = hanging;
      // Nothing is known yet, and that isn't "ok".
      const first = await health();
      expect(first).toMatchObject({ status: 200, ok: false, database: "ok", node: "starting" });
      expect(first.ms).toBeLessThan(1_500);
      // The same question is still open. Asking again doesn't open another.
      const second = await health();
      expect(second).toMatchObject({ status: 200, node: "starting" });
      expect(second.ms).toBeLessThan(1_500);
      // People play all the while.
      const { white, black, matchId } = await seat(world);
      await play(white, black, matchId, "e2e4 e7e5");

      world.chain.tip = tip;
      await world.clock.advance(15_100);
      expect(await health()).toMatchObject({ status: 200, ok: true, node: "ok" });
      // It answered a moment ago, so that is still what is known, for as long as an answer may take.
      world.chain.tip = hanging;
      await world.clock.advance(15_100);
      const later = await health();
      expect(later).toMatchObject({ status: 200, ok: true, node: "ok" });
      expect(later.ms).toBeLessThan(1_500);
      await world.clock.advance(15_100);
      expect(await health()).toMatchObject({ status: 200, ok: false, node: "not answering" });
    } finally {
      world.chain.tip = tip;
      await world.end();
    }
  });
});

describe("a start without a node", () => {
  /** Two finished staked games on a server that has stopped, one with a job that has just begun and one without any. */
  const stopped = async () => {
    const world = await createWorld();
    // Keep both games funded until restart. A background tick while playing the second game could otherwise
    // send the first verification before we remove its job, leaving a different on-chain state for this test.
    world.worker.settleDue = async () => 0;
    const [done, begun] = [await wonBy(world), await wonBy(world)];
    await world.db.query("DELETE FROM settlement_jobs WHERE match_id = $1", [done.matchId]);
    await world.stop();
    expect([done, begun].map((game) => world.chain.matches.get(game.escrowId)?.state)).toEqual(["Funded", "Funded"]);
    world.chain.down = true;
    return { world, done, begun };
  };
  const startAgain = ({ chain, signer, relayer, engine, clock, schema }: World): Promise<GameServer> =>
    startServer(testConfig(), { schema: schema.schema, clock, verifySignature: fakeVerifier, engine, staked: { chain, signer, relayer }, timing: FAST });

  it("settles nothing and makes no jobs until the contract's margin is known, and casual games don't wait for it", async () => {
    const { world, done, begun } = await stopped();
    const next = await startAgain(world);
    const after = { ...world, ...next };
    try {
      await next.app.listen({ host: "127.0.0.1", port: 0 });
      const url = next.app.listeningOrigin;
      const [white, black] = [await Client.open(url), await Client.open(url)];
      const { seekId } = await white.send("seek.create", CASUAL);
      const { matchId } = await black.send("seek.join", { seekId });
      for (const player of [white, black]) await player.on("match.state", (d) => d.phase === "LIVE");
      await play(white, black, matchId!, MATE);
      await white.on("match.state", (d) => d.end !== null);

      await next.worker.checkHealth();
      await next.reconcile();
      expect([next.worker.marginBlocks, await next.worker.settleDue()]).toEqual([null, 0]);
      expect(await jobOf(after, done.matchId)).toBeUndefined();

      // The node is back, and every step would work. But nobody has compared the margin yet.
      world.chain.down = false;
      const before = await jobOf(after, begun.matchId);
      await world.clock.advance(3_000);
      expect(await next.worker.settleDue()).toBe(0);
      expect(await jobOf(after, begun.matchId)).toEqual(before);
      // One good answer is enough, even while the signer is away.
      world.signer.refusal = new Error("connection refused");
      await next.worker.checkHealth();
      expect(next.worker.marginBlocks).toBe(2_160);
      await next.reconcile();
      const job = await jobOf(after, done.matchId);
      expect(BigInt(job.review_cutoff)).toBe(world.chain.matches.get(done.escrowId)!.settlementDeadline - 2_160n);
      world.signer.refusal = null;
      for (const game of [done, begun]) {
        await settleUntil(after, game.matchId, "DONE");
        expect(balancesIn(world, game)).toEqual([11n, 9n]);
      }
    } finally {
      await next.stop();
      await world.end();
    }
  }, 30_000);

  it("never settles with a margin that turns out to be wrong, also not a game that ends meanwhile", async () => {
    const world = await createWorld();
    const table = await awaitDeposit(world);
    await deposit(world, table);
    world.chain.mine();
    await world.coordinator!.poll();
    world.chain.join(table.opponent.session.account!, table.escrowId);
    world.chain.mine();
    await world.coordinator!.poll();
    await table.creator.on("match.state", (d) => d.phase === "LIVE");
    await play(table.creator, table.opponent, table.matchId, "e2e4");
    await world.stop();
    world.chain.down = true;
    world.chain.outageMarginBlocks = 1_455n;
    const next = await startAgain(world);
    try {
      await next.app.listen({ host: "127.0.0.1", port: 0 });
      const back = Object.assign(new Client(next.app.listeningOrigin, table.creator.ip), { cookie: table.creator.cookie });
      await back.connect();
      await Object.assign(new Client(next.app.listeningOrigin, table.opponent.ip), { cookie: table.opponent.cookie }).connect();
      await back.on("match.state", (d) => !d.pausedByServer);
      await back.send("match.resign", { matchId: table.matchId });
      world.chain.down = false;
      await next.worker.checkHealth();
      expect(next.worker.fitForPublicStakes).toBe(false);
      await next.reconcile();
      expect([next.worker.marginBlocks, await next.worker.settleDue()]).toEqual([null, 0]);
      // A job made now would have its review cutoff at the wrong block for good.
      expect(await jobOf({ ...world, ...next }, table.matchId)).toBeUndefined();
      expect(world.chain.matches.get(table.escrowId)!).toMatchObject({ state: "Funded", whiteLux: DUSK, blackLux: DUSK });
    } finally {
      await next.stop();
      await world.end();
    }
  }, 30_000);

  it("keeps startup downtime when reconciliation picks up a live game that startup couldn't read (R1)", async () => {
    const world = await createWorld();
    const { white, black, matchId } = await seat(world);
    await play(white, black, matchId, "e2e4 e7e5");
    // Simulate 130 s of server downtime, plus a transient failure on the first move-history load.
    await world.db.query("UPDATE server_heartbeat SET alive_at = clock_timestamp() - interval '130 seconds'");
    // Temporarily sabotage ply 2's UCI so startup's `matches.recover` fails, then restore it before reconcile().
    await world.db.query("ALTER TABLE match_moves DROP CONSTRAINT match_moves_uci_check");
    await world.db.query("UPDATE match_moves SET uci = 'z9z9' WHERE match_id = $1 AND ply = 2", [matchId]);
    await world.stop();
    const next = await startAgain(world);
    try {
      // Restore valid history and run reconciliation — it must remember the 130 s downtime and void the match.
      await next.db.query("UPDATE match_moves SET uci = 'e7e5' WHERE match_id = $1 AND ply = 2", [matchId]);
      await next.reconcile();
      const row = (await next.db.query<{ phase: string; result: number; termination: number }>("SELECT phase, result, termination FROM matches WHERE id = $1", [matchId])).rows[0]!;
      expect(row).toEqual({ phase: "ENDED", result: 4, termination: 13 });
    } finally {
      await next.stop();
      await world.end();
    }
  }, 30_000);

  it.each([false, true])("retries a missing finalized escrow after restart and caps the wait (recovers=%s)", async (recovers) => {
    const world = await createWorld();
    const table = await awaitDeposit(world);
    await fund(world, table);
    await world.stop();
    const read = world.chain.match;
    world.chain.match = async () => null;
    const next = await startAgain(world);
    const resumed = { ...world, ...next };
    try {
      await next.app.listen({ host: "127.0.0.1", port: 0 });
      await world.clock.advance(30_000);
      await next.reconcile();
      expect(await phaseOf(resumed, table.matchId)).toBe("LIVE");
      expect(await busy(resumed, [table.creator, table.opponent])).toEqual([table.matchId, table.matchId]);
      if (recovers) {
        world.chain.match = read;
        const [white, black] = [table.creator, table.opponent].map((c) => Object.assign(new Client(next.app.listeningOrigin, c.ip), { cookie: c.cookie }));
        await Promise.all([white!.connect(), black!.connect()]);
        await next.reconcile();
        await white!.on("match.state", (s) => !s.pausedByServer);
        await white!.move(table.matchId, 1, "e2e4");
      } else {
        await world.clock.advance(95_000);
        await next.reconcile();
        await expect.poll(() => busy(resumed, [table.creator, table.opponent])).toEqual([null, null]);
        const { rows } = await next.db.query("SELECT result, termination FROM matches WHERE id = $1", [table.matchId]);
        expect(rows).toEqual([{ result: 4, termination: T.SERVER_ABORT }]);
        expect(await jobOf(resumed, table.matchId)).toBeDefined();
      }
    } finally {
      await next.stop();
      await world.end();
    }
  }, 30_000);

  it("aborts a zero-ply staked match on restart if its escrow already expired (I3)", async () => {
    const world = await createWorld();
    const table = await awaitDeposit(world);
    await deposit(world, table);
    world.chain.mine();
    await world.coordinator!.poll();
    world.chain.join(table.opponent.session.account!, table.escrowId);
    world.chain.mine();
    await world.coordinator!.poll();
    await table.creator.on("match.state", (d) => d.phase === "LIVE");
    await world.stop();
    world.chain.height = world.chain.matches.get(table.escrowId)!.settlementDeadline + 5n;
    const next = await startAgain(world);
    try {
      const row = (await next.db.query<{ phase: string; result: number; termination: number }>("SELECT phase, result, termination FROM matches WHERE id = $1", [table.matchId])).rows[0]!;
      expect(row).toEqual({ phase: "ENDED", result: 4, termination: 13 });
    } finally {
      await next.stop();
      await world.end();
    }
  }, 30_000);

  it.each([false, true])("keeps a zero-ply staked match unstarted during a node outage until reconciliation checks the chain (expired=%s)", async (expired) => {
    const world = await createWorld();
    const table = await awaitDeposit(world);
    await deposit(world, table);
    world.chain.mine();
    await world.coordinator!.poll();
    world.chain.join(table.opponent.session.account!, table.escrowId);
    world.chain.mine();
    await world.coordinator!.poll();
    await table.creator.on("match.state", (d) => d.phase === "LIVE");
    await world.stop();
    world.chain.down = true;
    const next = await startAgain(world);
    try {
      await next.app.listen({ host: "127.0.0.1", port: 0 });
      const white = Object.assign(new Client(next.app.listeningOrigin, table.creator.ip), { cookie: table.creator.cookie });
      const black = Object.assign(new Client(next.app.listeningOrigin, table.opponent.ip), { cookie: table.opponent.cookie });
      await Promise.all([white.connect(), black.connect()]);
      // Node is down, so the zero-ply staked game shows pausedByServer and refuses moves with SERVER_RESTARTING.
      const pendingState = await view(white, table.matchId);
      expect(pendingState).toMatchObject({ phase: "LIVE", pausedByServer: true });
      await expect(white.move(table.matchId, 1, "e2e4")).rejects.toThrow("SERVER_RESTARTING");
      if (expired) world.chain.height = world.chain.matches.get(table.escrowId)!.settlementDeadline + 5n;
      world.chain.down = false;
      await next.reconcile();
      if (expired) {
        const { d } = await white.on("match.state", (s) => s.end !== null);
        expect(d.end).toMatchObject({ result: 4, termination: T.SERVER_ABORT });
      } else {
        await white.on("match.state", (s) => s.phase === "LIVE" && !s.pausedByServer);
        await white.move(table.matchId, 1, "e2e4");
        await white.send("match.resign", { matchId: table.matchId });
      }
    } finally {
      await next.stop();
      await world.end();
    }
  }, 30_000);
});
