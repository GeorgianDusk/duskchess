/** Staked matches from the click on a table to a live game, with every way it can go wrong (§3.4). */
import { decodeRecord } from "@duskchess/game-record";
import { MAX_STAKE_LUX } from "@duskchess/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deriveMatchId } from "../src/chain.ts";
import { GAS_RESERVE_LUX, READY_CHECK_MS } from "../src/escrow-coordinator.ts";
import { loadBinding, loadMatch, promisedLux, seekBy } from "../src/store.ts";
import { DUSK } from "./fakes.ts";
import { ALICE, CASUAL, MATE, play, type Client } from "./helpers.ts";
import { awaitDeposit, bothReady, createWorld, deposit, fund, jobOf, restart, settleUntil, sit, STAKED, view, wallet, type Table, type World } from "./staked.ts";

let world: World;
beforeAll(async () => {
  world = await createWorld({ config: { publicStakedLobbyEnabled: true } });
});
afterAll(() => world.end());

const stateOf = async ({ creator, matchId }: Table) => {
  const { phase, escrow } = await view(creator, matchId);
  return `${phase} ${escrow?.state ?? "-"}`;
};
const lastError = (client: Client) => client.last("error")?.d.code;

it("derives the match ID the contract derives", () => {
  // Matches the golden vector in crates/escrow-types/tests/vectors.rs.
  expect(deriveMatchId("ce".repeat(32), ALICE, "33".repeat(32))).toBe("09f0af4f03b7558bb41bab053cc5c3bd3043af7846d55612b7fc8e6da8752620");
});

describe("flexible entries", () => {
  let game: World;
  const entry = 500n * DUSK;
  beforeEach(async () => {
    game = await createWorld();
    game.chain.maxStakeLux = 0n;
    game.chain.cap = 0n;
  });
  afterEach(() => game.end());

  const invite = async (stake: bigint, shortBy = 0n) => {
    const [creator, opponent] = await Promise.all([wallet(game), wallet(game)]);
    game.chain.balances.set(creator.session.account!, stake + GAS_RESERVE_LUX);
    game.chain.balances.set(opponent.session.account!, stake + GAS_RESERVE_LUX - shortBy);
    return sit(game, { stakeLux: String(stake) }, [creator, opponent]);
  };

  it("funds a 500 DUSK entry with exactly enough for gas on an uncapped deployment", async () => {
    const table = await invite(entry);
    const { creator, matchId, seekId } = table;
    expect(await seekBy(game.db, { seekId })).toMatchObject({ status: "MATCHED", stake_lux: String(entry) });
    expect(await loadBinding(game.db, matchId)).toMatchObject({ state: "AWAITING_CREATE", stake_lux: String(entry) });
    expect(await promisedLux(game.db)).toBe(2n * entry);
    await fund(game, table);
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    expect(game.chain.locked).toBe(2n * entry);
    expect(await promisedLux(game.db)).toBe(0n);
    await creator.send("match.resign", { matchId });
    await settleUntil(game, matchId, "DONE");
    expect(game.chain.locked).toBe(0n);
  });

  it("refuses a player one LUX short of the entry plus gas before funding", async () => {
    const { matchId, opponent } = await invite(entry, 1n);
    expect(lastError(opponent)).toBe("BALANCE_LOW");
    expect(await loadBinding(game.db, matchId)).toBeNull();
  });

  it("enforces a per-player cap even without an aggregate cap", async () => {
    game.chain.maxStakeLux = entry - 1n;
    const { creator, opponent, matchId } = await invite(entry);
    expect([lastError(creator), lastError(opponent)]).toEqual(["ESCROW_FULL", "ESCROW_FULL"]);
    expect(await loadBinding(game.db, matchId)).toBeNull();
  });

  it("sums promised pots beyond signed bigint and refuses the first pot that would overflow u64", async () => {
    await invite(MAX_STAKE_LUX);
    await invite(MAX_STAKE_LUX);
    expect(await promisedLux(game.db)).toBe(4n * MAX_STAKE_LUX);
    // Three LUX of room remain. One more two-LUX pot fits.
    await invite(1n);
    expect(await promisedLux(game.db)).toBe(4n * MAX_STAKE_LUX + 2n);
    const { creator, opponent, matchId } = await invite(1n);
    expect([lastError(creator), lastError(opponent)]).toEqual(["ESCROW_FULL", "ESCROW_FULL"]);
    expect(await loadBinding(game.db, matchId)).toBeNull();
  });
});

describe("a private staked game", () => {
  it("goes straight from a private invite to funding without a ready-check", async () => {
    const table = await sit(world);
    for (const player of [table.creator, table.opponent]) {
      expect(player.last("match.ready_check")).toBeUndefined();
      expect(player.log.find((m) => m.t === "match.state")).toMatchObject({
        d: { matchId: table.matchId, phase: "FUNDING", readyDeadline: null, readyStakeLux: null, escrow: { state: "AWAITING_CREATE" } },
      });
    }
    await fund(world, table);
    await table.creator.send("match.resign", { matchId: table.matchId });
    await settleUntil(world, table.matchId, "DONE");
  });

  it.each(["BALANCE_LOW", "ESCROW_FULL", "ESCROW_PAUSED"] as const)("releases both seats on %s before asking for a deposit", async (code) => {
    const [creator, opponent] = await Promise.all([wallet(world), wallet(world)]);
    const { chain, db } = world;
    const cap = chain.cap;
    if (code === "BALANCE_LOW") chain.balances.set(opponent.session.account!, DUSK);
    if (code === "ESCROW_FULL") chain.cap = 2n * DUSK - 1n;
    if (code === "ESCROW_PAUSED") chain.paused = true;
    try {
      const { matchId, seekId } = await sit(world, {}, [creator, opponent]);
      for (const player of [creator, opponent]) {
        expect(player.last("match.ready_check")).toBeUndefined();
        expect(player.log.find((m) => m.t === "match.state")).toMatchObject({ d: { matchId, phase: "ABORTED", escrow: null } });
      }
      expect(lastError(creator)).toBe(code === "BALANCE_LOW" ? undefined : code);
      expect(lastError(opponent)).toBe(code);
      expect(await loadBinding(db, matchId)).toBeNull();
      expect((await seekBy(db, { seekId }))?.status).toBe(code === "BALANCE_LOW" ? "OPEN" : "CANCELLED");
      expect((await db.query("SELECT id FROM sessions WHERE active_match_id = $1", [matchId])).rowCount).toBe(0);
      expect(chain.locked).toBe(0n);
    } finally {
      chain.cap = cap;
      chain.paused = false;
    }
  });

  it("goes from the table to an exact payout without anyone touching a server", async () => {
    const table = await sit(world, { side: "black" });
    const { creator, opponent, matchId } = table;
    const escrowId = await fund(world, table);
    const live = creator.last("match.state")!.d;
    expect(live).toMatchObject({
      phase: "LIVE",
      you: "black",
      kind: "STAKED",
      escrow: { state: "FUNDED", creator: "black", escrowMatchId: escrowId, opponentAccount: opponent.session.account, stakeLux: String(DUSK), settlement: null },
    });
    expect(live.escrow!.escrowMatchId).toBe(deriveMatchId(world.chain.contractId, creator.session.account!, live.escrow!.salt));

    await play(opponent, creator, matchId, MATE);
    const { end } = (await creator.on("match.state", (d) => d.end !== null)).d;
    await settleUntil(world, matchId, "DONE");

    const onChain = world.chain.matches.get(escrowId)!;
    expect(onChain).toMatchObject({ state: "Claimed", resolution: "WhiteWin", gameHash: end!.gameHash, whiteLux: 0n, blackLux: 0n });
    expect([world.chain.lux(opponent.session.account!), world.chain.lux(creator.session.account!)]).toEqual([11n * DUSK, 9n * DUSK]);
    const record = decodeRecord(Buffer.from((await creator.http("GET", `/api/matches/${matchId}/record`)).body.record, "base64"));
    expect(record).toMatchObject({ chainId: 2, contractId: world.chain.contractId, matchId: escrowId, result: 1 });

    // Both players followed every step, and had each signature in hand before it was needed.
    const steps = creator.log.flatMap((m) => (m.t === "match.state" && m.d.escrow?.settlement ? [m.d.escrow.settlement] : []));
    expect(steps.map((s) => s.step)).toEqual(["SUBMIT_VERIFY", "HOLD", "SIGN_SETTLE", "SUBMIT_SETTLE", "PAYOUT", "DONE"]);
    expect(steps[0]!.verifySignature).toMatch(/^\w{64}$/);
    expect(steps.at(-1)).toMatchObject({ outcome: "WhiteWin", gameHash: end!.gameHash, settleSignature: expect.stringMatching(/^\w{64}$/) });
    expect(world.chain.locked).toBe(0n);
  });

  it("pays each player their own stake after a draw, and after a game that never started", async () => {
    for (const how of ["draw", "void"] as const) {
      const table = await sit(world, { stakeLux: String(2n * DUSK) });
      const { creator, opponent, matchId } = table;
      const escrowId = await fund(world, table);
      if (how === "draw") {
        await creator.send("match.draw_offer", { matchId, action: "offer" });
        await opponent.send("match.draw_offer", { matchId, action: "accept" });
      } else await world.clock.advance(60_100);
      await settleUntil(world, matchId, "DONE");
      expect(world.chain.matches.get(escrowId)!.resolution).toBe(how === "draw" ? "Draw" : "Void");
      for (const player of [creator, opponent]) expect(world.chain.lux(player.session.account!)).toBe(10n * DUSK);
    }
  });
});

describe("the public ready-check", () => {
  it("gives both players 60 s and requires both confirmations before funding", async () => {
    const table = await sit(world, { visibility: "PUBLIC" });
    const { creator, opponent, matchId } = table;
    expect(READY_CHECK_MS).toBe(60_000);
    const check = creator.last("match.ready_check")!.d;
    expect(check).toMatchObject({ matchId, stakeLux: String(DUSK), time: "3+0" });
    expect(opponent.last("match.ready_check")!.d).toEqual(check);
    const row = (await loadMatch(world.db, matchId))!;
    expect(check.deadline - row.created_at.getTime()).toBe(READY_CHECK_MS);
    await creator.send("match.ready_check", { matchId, ready: true });
    await world.clock.advance(READY_CHECK_MS - 1_000);
    expect(await stateOf(table)).toBe("READY_CHECK -");
    expect(await loadBinding(world.db, matchId)).toBeNull();
    await opponent.send("match.ready_check", { matchId, ready: true });
    await creator.on("match.state", (d) => d.phase === "FUNDING" && d.escrow?.state === "AWAITING_CREATE");
    await fund(world, table);
    await creator.send("match.resign", { matchId });
    await settleUntil(world, matchId, "DONE");
  });

  it("reopens the table when the opponent isn't ready in 60 s", async () => {
    const { creator, opponent, matchId, seekId } = await sit(world, { visibility: "PUBLIC" });
    await creator.send("match.ready_check", { matchId, ready: true });
    await world.clock.advance(READY_CHECK_MS + 100);
    await Promise.all([creator, opponent].map((c) => c.on("match.state", (d) => d.phase === "ABORTED")));
    // The same table, for someone else.
    const other = await wallet(world);
    expect((await other.send("seek.join", { seekId })).matchId).toBeDefined();
    await expect(opponent.send("match.ready_check", { matchId, ready: true })).rejects.toThrow("MATCH_OVER");
  });

  it("closes the table when its creator isn't ready", async () => {
    const { creator, opponent, matchId, seekId } = await sit(world, { visibility: "PUBLIC" });
    await opponent.send("match.ready_check", { matchId, ready: true });
    await world.clock.advance(READY_CHECK_MS + 100);
    await creator.on("match.state", (d) => d.phase === "ABORTED");
    await expect((await wallet(world)).send("seek.join", { seekId })).rejects.toThrow("SEEK_GONE");
    // Both are free again.
    await opponent.send("seek.create", CASUAL);
    await creator.send("seek.create", CASUAL);
  });

  it("costs 5 minutes after two misses in 10, for staked tables only", async () => {
    const lazy = await wallet(world);
    for (const miss of ["timeout", "decline"]) {
      const { matchId } = await sit(world, { visibility: "PUBLIC" }, [await wallet(world), lazy]);
      if (miss === "timeout") await world.clock.advance(READY_CHECK_MS + 100);
      else await lazy.send("match.ready_check", { matchId, ready: false });
      await lazy.on("match.state", (d) => d.matchId === matchId && d.phase === "ABORTED");
    }
    await expect(lazy.send("seek.create", STAKED)).rejects.toThrow("COOLDOWN");
    expect(lazy.last("error")!.d.retryAfterMs).toBeGreaterThan(290_000);
    // Another browser with the same account has the same cooldown.
    await expect((await wallet(world, lazy.session.account!)).send("seek.create", STAKED)).rejects.toThrow("COOLDOWN");
    await lazy.send("seek.create", CASUAL);
    await lazy.send("seek.cancel", { seekId: lazy.last("ack")!.d.seekId });
    await world.clock.advance(300_100);
    await lazy.send("seek.create", STAKED);
  }, 30_000);
});

describe("before anyone signs", () => {
  const start = async (change = {}) => {
    const table = await sit(world, { visibility: "PUBLIC", ...change });
    return { table, done: async () => (await bothReady(table), (await table.creator.on("match.state", (d) => d.phase === "ABORTED" || d.phase === "FUNDING")).d.phase) };
  };

  it("stops when the contract is paused, or can't be read at all", async () => {
    for (const state of ["paused", "down"] as const) {
      const { table, done } = await start();
      world.chain[state] = true;
      expect(await done()).toBe("ABORTED");
      expect([lastError(table.creator), lastError(table.opponent)]).toEqual(["ESCROW_PAUSED", "ESCROW_PAUSED"]);
      world.chain[state] = false;
    }
  });

  it("tells only the player whose balance is too low", async () => {
    for (const poor of ["creator", "opponent"] as const) {
      const { table, done } = await start();
      world.chain.balances.set(table[poor].session.account!, DUSK + 59_999_999n);
      expect(await done()).toBe("ABORTED");
      expect(lastError(table[poor])).toBe("BALANCE_LOW");
      expect(lastError(table[poor === "creator" ? "opponent" : "creator"])).toBeUndefined();
    }
    const { table, done } = await start();
    world.chain.balances.set(table.creator.session.account!, DUSK + 60_000_000n);
    expect(await done()).toBe("FUNDING");
  });

  it("counts pots that were promised but aren't on chain yet towards the cap", async () => {
    // The match above still waits for two deposits of 1 DUSK.
    const { rows } = await world.db.query("SELECT COALESCE(SUM(stake_lux * 2), 0)::text AS promised FROM escrow_bindings WHERE state = 'AWAITING_CREATE'");
    expect(rows[0].promised).toBe(String(2n * DUSK));
    const before = world.chain.cap;
    world.chain.cap = world.chain.locked + 4n * DUSK - 1n;
    const full = await start();
    expect(await full.done()).toBe("ABORTED");
    expect([lastError(full.table.creator), lastError(full.table.opponent)]).toEqual(["ESCROW_FULL", "ESCROW_FULL"]);
    // Two at once, with room for one: exactly one gets it.
    world.chain.cap = world.chain.locked + 4n * DUSK;
    const both = [await start(), await start()];
    expect((await Promise.all(both.map((b) => b.done()))).sort()).toEqual(["ABORTED", "FUNDING"]);
    world.chain.cap = before;
  });
});

describe("no game starts", () => {
  const waiting = () => awaitDeposit(world);
  const created = async () => {
    const table = await waiting();
    await deposit(world, table);
    world.chain.mine();
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("FUNDING AWAITING_JOIN");
    return table;
  };

  it("before each deposit is final", async () => {
    const table = await waiting();
    const createTx = await deposit(world, table);
    await table.creator.send("match.escrow_tx", { matchId: table.matchId, fn: "create_match", submission: "sent", txHash: createTx });
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("FUNDING AWAITING_CREATE");
    world.chain.mine();
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("FUNDING AWAITING_JOIN");
    const joinTx = world.chain.join(table.opponent.session.account!, table.escrowId);
    await table.opponent.send("match.escrow_tx", { matchId: table.matchId, fn: "join_match", submission: "sent", txHash: joinTx });
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("FUNDING AWAITING_JOIN");
    world.chain.mine();
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    const { rows } = await world.db.query("SELECT encode(create_tx, 'hex') AS c, encode(join_tx, 'hex') AS j FROM escrow_bindings WHERE match_id = $1", [table.matchId]);
    expect(rows).toEqual([{ c: createTx, j: joinTx }]);
  });

  it("on a hash that belongs to something else, and a wrong hash can't hold up a real deposit", async () => {
    const table = await created();
    const { matchId, opponent, escrowId } = table;
    const report = (txHash: string) => opponent.send("match.escrow_tx", { matchId, fn: "join_match", submission: "sent", txHash });
    const fakes = [
      "ab".repeat(32),
      world.chain.include("join_match", escrowId, () => {}, "dd".repeat(32)),
      world.chain.include("join_match", "11".repeat(32), () => {}),
      world.chain.include("create_match", escrowId, () => {}),
      world.chain.include("join_match", escrowId, () => {
        throw new Error("JoinClosed");
      }),
      // Final, successful and about this very match, but the contract doesn't say it is funded.
      world.chain.include("join_match", escrowId, () => {}),
    ];
    for (const hash of fakes) {
      world.chain.mine();
      await report(hash);
      await world.coordinator!.poll();
      expect(await stateOf(table)).toBe("FUNDING AWAITING_JOIN");
    }
    world.chain.join(opponent.session.account!, escrowId);
    world.chain.mine();
    await world.coordinator!.poll();
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
  });

  it("on a match with other terms under the same ID", async () => {
    const table = await waiting();
    const { escrow } = await view(table.creator, table.matchId);
    // The right salt and creator, but half the stake.
    world.chain.create(table.creator.session.account!, {
      salt: escrow!.salt,
      opponent: escrow!.opponentAccount,
      creatorSide: "White",
      stakeLux: DUSK / 2n,
    });
    world.chain.mine();
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("ABORTED ABANDONED");
  });

  it("while the node doesn't answer, and nobody is given up on for that", async () => {
    const table = await created();
    world.chain.down = true;
    await world.clock.advance(120_000);
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("FUNDING AWAITING_JOIN");
    world.chain.down = false;
    world.chain.join(table.opponent.session.account!, table.escrowId);
    world.chain.mine();
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
  });

  it("when the creator never pays: both are released after 90 s and 30 blocks", async () => {
    const table = await waiting();
    await world.coordinator!.poll();
    await expect(table.opponent.send("match.escrow_tx", { matchId: table.matchId, fn: "create_match", submission: "sent", txHash: null })).rejects.toThrow("NOT_YOURS");
    await table.creator.send("match.escrow_tx", { matchId: table.matchId, fn: "create_match", submission: "not_sent", txHash: null });
    await world.clock.advance(91_000);
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("FUNDING AWAITING_CREATE");
    world.chain.mine(30n);
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("ABORTED ABANDONED");
    await table.opponent.send("seek.create", CASUAL);
  });

  it("when the opponent never pays: they get a cooldown, and the stake goes back by itself", async () => {
    const table = await created();
    const { creator, opponent, escrowId } = table;
    await world.clock.advance(91_000);
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("ABORTED ABANDONED");
    await expect(opponent.send("seek.create", STAKED)).rejects.toThrow("COOLDOWN");
    // The creator closed the page. The gas account does it once the join window is over.
    await world.worker.reclaim();
    expect(world.chain.matches.get(escrowId)!.state).toBe("Created");
    world.chain.mine(360n);
    await world.worker.reclaim();
    expect(world.chain.matches.get(escrowId)!.state).toBe("Expired");
    await world.worker.reclaim();
    expect(world.chain.matches.get(escrowId)!.state).toBe("Claimed");
    expect(world.chain.lux(creator.session.account!)).toBe(10n * DUSK);
  });

  it("when someone pays after we gave up: both stakes come back at the deadline", async () => {
    const table = await created();
    await world.clock.advance(91_000);
    await world.coordinator!.poll();
    world.chain.join(table.opponent.session.account!, table.escrowId);
    world.chain.mine();
    await world.coordinator!.poll();
    await world.worker.reclaim();
    expect(await stateOf(table)).toBe("ABORTED ABANDONED");
    expect(world.chain.matches.get(table.escrowId)!.state).toBe("Funded");
    world.chain.mine(2_700n);
    for (let i = 0; i < 2; i++) await world.worker.reclaim();
    for (const player of [table.creator, table.opponent]) expect(world.chain.lux(player.session.account!)).toBe(10n * DUSK);
  });
});

it("picks up deposits that happened while the server was down", async () => {
  const table = await sit(world);
  const { d } = await table.creator.on("match.state", (s) => s.phase === "FUNDING");
  await deposit(world, table);
  // Signed, but the hash never reached the server (K5). The next process knows only the match ID.
  await world.stop();
  world.chain.join(table.opponent.session.account!, d.escrow!.escrowMatchId);
  world.chain.mine();
  const next = await restart(world);
  await next.coordinator!.poll();
  const { rows } = await next.db.query("SELECT phase, state FROM matches m JOIN escrow_bindings b ON b.match_id = m.id WHERE m.id = $1", [table.matchId]);
  expect(rows).toEqual([{ phase: "LIVE", state: "FUNDED" }]);
  expect(await jobOf({ ...world, db: next.db }, table.matchId)).toBeUndefined();
  await next.stop();
});
