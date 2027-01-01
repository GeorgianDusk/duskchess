/** From the outcome to the money: transactions that vanish, fail or are reverted, and restarts in between (§2.7). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GameServer } from "../src/server.ts";
import { DEFAULT_TIMING } from "../src/settlement-worker.ts";
import { DUSK, FakeRelayer } from "./fakes.ts";
import { play } from "./helpers.ts";
import { balancesIn, createWorld, fund, jobOf, restart, runIn, settleUntil, sit, view, wonBy, type Finished, type Table, type World } from "./staked.ts";

let world: World;
beforeAll(async () => {
  world = await createWorld();
});
afterAll(() => world.end());

const won = (w = world) => wonBy(w);
const balances = (table: Table, w = world) => balancesIn(w, table);
const run = (times: number, w: Pick<World, "worker" | "chain"> = world) => runIn(w, times);

describe("transactions", () => {
  it("that vanish are sent again, and nobody is paid twice", async () => {
    const game = await won();
    const settles = () => world.relayer.calls.filter((c) => c.fn === "settle" && c.matchId === game.escrowId).length;
    world.relayer.dropped = "settle";
    await settleUntil(world, game.matchId, "SUBMIT_SETTLE");
    await run(6);
    expect(settles()).toBe(1);
    expect((await jobOf(world, game.matchId)).step).toBe("SUBMIT_SETTLE");
    world.relayer.dropped = null;
    await world.clock.advance(DEFAULT_TIMING.resendMs);
    await settleUntil(world, game.matchId, "DONE");
    expect(settles()).toBe(2);
    expect(balances(game)).toEqual([11n, 9n]);
    expect(world.relayer.calls.filter((c) => c.fn === "claim_for" && c.matchId === game.escrowId)).toHaveLength(1);
  });

  it("that fail are tried again later, with the reason on record", async () => {
    const game = await won();
    world.relayer.mode = "refuse";
    await run(4);
    expect(await jobOf(world, game.matchId)).toMatchObject({ step: "SUBMIT_VERIFY", last_error: "no gas left" });
    world.relayer.mode = "ok";
    await settleUntil(world, game.matchId, "DONE");
    expect((await jobOf(world, game.matchId)).last_error).toBeNull();
  });

  it("never sent before the deadline end in a full refund", async () => {
    const game = await won();
    world.relayer.mode = "refuse";
    await run(3);
    world.chain.height = world.chain.matches.get(game.escrowId)!.settlementDeadline;
    world.relayer.mode = "ok";
    await settleUntil(world, game.matchId, "EXPIRED");
    expect(world.chain.matches.get(game.escrowId)!).toMatchObject({ state: "Claimed", resolution: "Expired" });
    expect(balances(game)).toEqual([10n, 10n]);
  });

  /** Puts a stake back into the escrow, as when the block with its payout is replaced. */
  const revertClaim = (game: Finished, state: "Settled" | "Expired" | "Void", lux: { white: bigint; black: bigint }) => {
    expect(world.chain.drop(game.escrowId, "claim_for", "claim")).toBeGreaterThan(0);
    const match = world.chain.matches.get(game.escrowId)!;
    Object.assign(match, { state, whiteLux: lux.white, blackLux: lux.black });
    for (const [client, back] of [[game.creator, lux.white], [game.opponent, lux.black]] as const) {
      world.chain.balances.set(client.session.account!, world.chain.lux(client.session.account!) - back);
    }
  };
  const claimAll = (game: Finished) => {
    const { whiteLux, blackLux } = world.chain.matches.get(game.escrowId)!;
    if (whiteLux) world.chain.send({ fn: "claim_for", matchId: game.escrowId, player: game.creator.session.account! });
    if (blackLux) world.chain.send({ fn: "claim_for", matchId: game.escrowId, player: game.opponent.session.account! });
  };

  it.each(["DONE", "EXPIRED"] as const)("whose payout is reverted don't count as final at the height of the first one (%s)", async (last) => {
    const game = await won();
    if (last === "EXPIRED") {
      world.relayer.mode = "refuse";
      await run(2);
      world.chain.height = world.chain.matches.get(game.escrowId)!.settlementDeadline;
      world.relayer.mode = "ok";
    }
    const claimed = () => world.chain.matches.get(game.escrowId)!.state === "Claimed";
    try {
      if (last === "DONE") {
        // Wait until the match is Settled (so signer finality checks have already passed) before raising finalityLag.
        await expect
          .poll(async () => (await run(1), world.chain.matches.get(game.escrowId)!.state), { timeout: 15_000 })
          .toBe("Settled");
      }
      // Nothing becomes final for a while, so the worker sees the payout and waits instead of finalizing it before we revert.
      world.chain.finalityLag = 60n;
      await expect.poll(async () => (await run(1), claimed()), { timeout: 15_000 }).toBe(true);
      await run(4);
      expect((await jobOf(world, game.matchId)).step).not.toBe(last);
      // That block is replaced. The payout happens again, 40 blocks later.
      revertClaim(game, last === "DONE" ? "Settled" : "Expired", last === "DONE" ? { white: 2n * DUSK, black: 0n } : { white: DUSK, black: DUSK });
      await run(3);
      world.chain.mine(40n);
      claimAll(game);
      const again = world.chain.height;
      // Final is now everything up to the first payout, and not the second.
      while (world.chain.height - world.chain.finalityLag < again - 20n) world.chain.mine();
      await run(4);
      expect((await jobOf(world, game.matchId)).step).not.toBe(last);
    } finally {
      world.chain.finalityLag = 1n;
    }
    await settleUntil(world, game.matchId, last);
    expect(balances(game)).toEqual(last === "DONE" ? [11n, 9n] : [10n, 10n]);
  });

  /** One look at the job, once it is due again. */
  const lookAt = async (game: Pick<Finished, "matchId">, w: Pick<World, "worker" | "db"> = world) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await w.worker.settleDue();
    return (await jobOf({ ...world, ...w }, game.matchId)).step;
  };

  it("whose payout is reverted and made again by somebody else count from the block of the second one", async () => {
    const { chain } = world;
    const game = await won();
    await settleUntil(world, game.matchId, "PAYOUT");
    const match = chain.matches.get(game.escrowId)!;
    const first = chain.heightOf("claim_for", game.escrowId)!;
    chain.frozenAt = first - 1n;
    try {
      expect(match.state).toBe("Claimed");
      for (let i = 0; i < 3; i++) expect(await lookAt(game)).toBe("PAYOUT");
      // That block is replaced, and a few blocks later the winner claims from their own page.
      revertClaim(game, "Settled", { white: 2n * DUSK, black: 0n });
      chain.height = first + 3n;
      chain.claim(game.creator.session.account!, game.escrowId);
      expect([match.state, chain.heightOf("claim", game.escrowId)]).toEqual(["Claimed", first + 4n]);
      // The height of the first one is final, and another block. The payout isn't.
      for (const finalized of [first, first + 1n, first + 3n]) {
        chain.frozenAt = finalized;
        for (let i = 0; i < 4; i++) expect(await lookAt(game)).toBe("PAYOUT");
      }
      chain.frozenAt = first + 4n;
      await expect.poll(() => lookAt(game)).toBe("DONE");
    } finally {
      chain.frozenAt = null;
    }
    expect(balances(game)).toEqual([11n, 9n]);
    expect(world.relayer.count("claim_for", game.escrowId)).toBe(1);
  });

  it("whose result is reverted and submitted again by somebody else count from the block of the second one", async () => {
    const { chain } = world;
    const game = await won();
    await settleUntil(world, game.matchId, "SUBMIT_SETTLE");
    const match = chain.matches.get(game.escrowId)!;
    const first = chain.heightOf("settle", game.escrowId)!;
    chain.frozenAt = first - 1n;
    try {
      expect([match.state, await lookAt(game)]).toEqual(["Settled", "SUBMIT_SETTLE"]);
      expect(chain.drop(game.escrowId, "settle")).toBe(1);
      Object.assign(match, { state: "Verification", resolution: "Pending", whiteLux: DUSK, blackLux: DUSK });
      chain.height = first + 3n;
      const { settle_sig: signature } = await jobOf(world, game.matchId);
      // This page leaves something in a gap of the arguments, and the contract doesn't mind.
      const odd = (args: string) => `${args.slice(0, -2)}${args.endsWith("ff") ? "00" : "ff"}`;
      chain.send({ fn: "settle", matchId: game.escrowId, outcome: "WhiteWin", gameHash: match.gameHash, signature }, odd);
      expect([match.state, chain.heightOf("settle", game.escrowId)]).toEqual(["Settled", first + 4n]);
      for (const finalized of [first, first + 3n]) {
        chain.frozenAt = finalized;
        for (let i = 0; i < 4; i++) expect(await lookAt(game)).toBe("SUBMIT_SETTLE");
      }
      chain.frozenAt = first + 4n;
      await expect.poll(() => lookAt(game)).toBe("PAYOUT");
    } finally {
      chain.frozenAt = null;
    }
    await settleUntil(world, game.matchId, "DONE");
    expect(balances(game)).toEqual([11n, 9n]);
  });

  it("have to be final for both players after a draw, whoever claimed and however long ago", async () => {
    const other = await createWorld({ relayer: false });
    const { chain } = other;
    try {
      const table = await sit(other);
      const escrowId = await fund(other, table);
      const { creator, opponent, matchId } = table;
      await play(creator, opponent, matchId, "e2e4 e7e5");
      await creator.send("match.draw_offer", { matchId, action: "offer" });
      await opponent.send("match.draw_offer", { matchId, action: "accept" });
      const { gameHash } = (await creator.on("match.state", (d) => d.end !== null)).d.end!;
      await settleUntil(other, matchId, "SUBMIT_VERIFY");
      // Straight from `Funded`, as the contract allows from the review cutoff on.
      chain.height = BigInt((await jobOf(other, matchId)).review_cutoff);
      await settleUntil(other, matchId, "SUBMIT_SETTLE");
      chain.send({ fn: "settle", matchId: escrowId, outcome: "Draw", gameHash, signature: (await jobOf(other, matchId)).settle_sig });
      await settleUntil(other, matchId, "PAYOUT");
      chain.claim(creator.session.account!, escrowId);
      // Many more blocks than one look goes through.
      chain.mine(150n);
      const early = chain.height;
      chain.claim(opponent.session.account!, escrowId);
      expect(chain.matches.get(escrowId)!.state).toBe("Claimed");
      chain.frozenAt = early;
      for (let i = 0; i < 12; i++) expect(await lookAt(table, other)).toBe("PAYOUT");
      chain.frozenAt = null;
      chain.mine();
      await expect.poll(() => lookAt(table, other)).toBe("DONE");
      expect(balances(table, other)).toEqual([10n, 10n]);
    } finally {
      await other.end();
    }
  });

  it("still reaches older finalized draw claims even when 34+ new blocks arrive between polls (R3)", async () => {
    const other = await createWorld({ relayer: false });
    const { chain } = other;
    try {
      const table = await sit(other);
      const escrowId = await fund(other, table);
      const { creator, opponent, matchId } = table;
      await play(creator, opponent, matchId, "e2e4 e7e5");
      await creator.send("match.draw_offer", { matchId, action: "offer" });
      await opponent.send("match.draw_offer", { matchId, action: "accept" });
      const { gameHash } = (await creator.on("match.state", (d) => d.end !== null)).d.end!;
      await settleUntil(other, matchId, "SUBMIT_VERIFY");
      chain.height = BigInt((await jobOf(other, matchId)).review_cutoff);
      await settleUntil(other, matchId, "SUBMIT_SETTLE");
      chain.send({ fn: "settle", matchId: escrowId, outcome: "Draw", gameHash, signature: (await jobOf(other, matchId)).settle_sig });
      await settleUntil(other, matchId, "PAYOUT");
      chain.claim(creator.session.account!, escrowId);
      chain.mine(180n);
      chain.claim(opponent.session.account!, escrowId);
      chain.mine(5n);
      let step = "PAYOUT";
      for (let i = 0; i < 12 && step !== "DONE"; i++) {
        chain.mine(35n);
        step = await lookAt(table, other);
      }
      expect(step).toBe("DONE");
      expect(balances(table, other)).toEqual([10n, 10n]);
    } finally {
      await other.end();
    }
  });

  it("have to be final for both players after a draw, also when only one of them was paid by us", async () => {
    const other = await createWorld();
    const { chain, relayer } = other;
    const { submit } = relayer;
    try {
      const table = await sit(other);
      const escrowId = await fund(other, table);
      const { creator, opponent, matchId } = table;
      await play(creator, opponent, matchId, "e2e4 e7e5");
      await creator.send("match.draw_offer", { matchId, action: "offer" });
      await opponent.send("match.draw_offer", { matchId, action: "accept" });
      // What we send for the opponent gets lost, and they don't wait for us.
      relayer.submit = (call, options) =>
        call.fn === "claim_for" && call.player === opponent.session.account ? Promise.resolve({ txHash: "ab".repeat(32), nonce: null }) : submit(call, options);
      await settleUntil(other, matchId, "PAYOUT");
      chain.mine(5n);
      chain.frozenAt = chain.height;
      chain.claim(opponent.session.account!, escrowId);
      expect(chain.matches.get(escrowId)!.state).toBe("Claimed");
      expect(chain.heightOf("claim_for", escrowId)).toBeLessThan(chain.finalized);
      for (let i = 0; i < 5; i++) expect(await lookAt(table, other)).toBe("PAYOUT");
      chain.frozenAt = null;
      chain.mine();
      await expect.poll(() => lookAt(table, other)).toBe("DONE");
      expect(balances(table, other)).toEqual([10n, 10n]);
    } finally {
      await other.end();
    }
  });

  describe("after a restart", () => {
    const rowsOf = async (w: Pick<World, "db">, matchId: string) =>
      (await w.db.query("SELECT op_key, fn, encode(tx_hash, 'hex') AS tx, nonce::int FROM relayer_submissions WHERE match_id = $1 ORDER BY nonce", [matchId])).rows;
    /** Runs `test` on a world of its own that is stopped and started again, with a relayer that remembers nothing. */
    const restarted = async (test: (w: World, again: () => Promise<{ next: World; relayer: FakeRelayer }>) => Promise<void>) => {
      const other = await createWorld();
      const servers: GameServer[] = [];
      const again = async () => {
        await (servers.at(-1) ?? other).stop();
        const relayer = Object.assign(new FakeRelayer(other.chain), { dropped: other.relayer.dropped });
        const next = await restart(other, { staked: { chain: other.chain, signer: other.signer, relayer } });
        servers.push(next);
        return { next: { ...other, ...next, relayer }, relayer };
      };
      try {
        await test(other, again);
      } finally {
        await servers.at(-1)?.stop();
        await other.end();
      }
    };

    it("no payout is sent twice, not even while nothing has reached a block", () =>
      restarted(async (first, again) => {
        const table = await sit(first);
        const escrowId = await fund(first, table);
        const { creator, opponent, matchId } = table;
        await play(creator, opponent, matchId, "e2e4 e7e5");
        await creator.send("match.draw_offer", { matchId, action: "offer" });
        await opponent.send("match.draw_offer", { matchId, action: "accept" });
        first.relayer.dropped = "claim_for";
        await expect.poll(async () => (await run(1, first), first.relayer.count("claim_for", escrowId)), { timeout: 6_000 }).toBe(2);
        const last = first.relayer.nonce;
        const rows = await rowsOf(first, matchId);
        expect(rows.map((r) => r.fn)).toEqual(["begin_verification", "settle", "claim_for", "claim_for"]);
        expect(rows.slice(2).map((r) => r.op_key).sort()).toEqual([creator, opponent].map((c) => `${matchId}:claim_for:${c.session.account}`).sort());

        const { next, relayer } = await again();
        await run(8, next);
        expect(relayer.calls).toEqual([]);
        expect((await jobOf(next, matchId)).step).toBe("PAYOUT");
        // Neither is in a block, so after two minutes both are lost. The nonces were still kept free until then.
        relayer.dropped = null;
        await first.clock.advance(DEFAULT_TIMING.resendMs);
        await settleUntil(next, matchId, "DONE");
        expect(relayer.calls.map((c) => c.fn)).toEqual(["claim_for", "claim_for"]);
        expect(relayer.lost).toEqual([true, true]);
        expect([...relayer.reserved].sort()).toEqual([last - 1n, last].sort());
        expect(balances(table, first)).toEqual([10n, 10n]);
        // Nothing is left to remember.
        expect(await rowsOf(next, matchId)).toEqual([]);
      }), 30_000);

    it("a payout in a block that isn't final is waited for, and not paid for again", () =>
      restarted(async (first, again) => {
        const game = await won(first);
        await settleUntil(first, game.matchId, "PAYOUT");
        first.chain.finalityLag = 60n;
        await expect.poll(async () => (await first.worker.settleDue(), first.relayer.count("claim_for", game.escrowId))).toBe(1);
        const { next, relayer } = await again();
        await first.clock.advance(DEFAULT_TIMING.resendMs);
        await run(4, next);
        expect((await jobOf(next, game.matchId)).step).toBe("PAYOUT");
        // Its block is replaced by one without it, and it is still waiting to get into the next one.
        expect(first.chain.drop(game.escrowId, "claim_for")).toBe(1);
        Object.assign(first.chain.matches.get(game.escrowId)!, { state: "Settled", whiteLux: 2n * DUSK });
        first.chain.balances.set(game.creator.session.account!, 9n * DUSK);
        const { relayer: third, next: last } = await again();
        await run(4, last);
        expect([...relayer.calls, ...third.calls]).toEqual([]);
      }), 30_000);

    it("the refund of an unjoined match isn't expired or paid twice, and isn't looked at for ever", () =>
      restarted(async (first, again) => {
        const game = await won(first);
        first.relayer.mode = "refuse";
        await run(2, first);
        first.chain.height = first.chain.matches.get(game.escrowId)!.settlementDeadline;
        Object.assign(first.relayer, { mode: "ok", dropped: "expire" });
        await expect.poll(async () => (await first.worker.settleDue(), first.relayer.count("expire", game.escrowId)), { timeout: 6_000 }).toBe(1);
        expect(await rowsOf(first, game.matchId)).toMatchObject([{ fn: "expire", op_key: `${game.matchId}:expire` }]);
        const { next, relayer } = await again();
        await run(6, next);
        expect(relayer.calls).toEqual([]);
        // It lands after all.
        relayer.dropped = null;
        first.chain.send({ fn: "expire", matchId: game.escrowId });
        await settleUntil(next, game.matchId, "EXPIRED");
        expect(relayer.calls.map((c) => c.fn)).toEqual(["claim_for", "claim_for"]);
        expect(balances(game, first)).toEqual([10n, 10n]);
        expect(await rowsOf(next, game.matchId)).toEqual([]);
      }), 30_000);
  });

  it("that were stored before a restart aren't sent again while they may still land", async () => {
    const other = await createWorld();
    let next: GameServer | null = null;
    try {
      const game = await won(other);
      const sent = () => other.relayer.calls.flatMap((c, i) => (c.fn === "settle" ? [other.relayer.lost[i]] : []));
      other.relayer.dropped = "settle";
      await settleUntil(other, game.matchId, "SUBMIT_SETTLE");
      await expect.poll(async () => (await other.worker.settleDue(), (await jobOf(other, game.matchId)).settle_tx)).not.toBeNull();
      expect(sent()).toEqual([false]);
      await other.stop();

      next = await restart(other);
      const after = { ...other, ...next };
      await run(6, after);
      expect(sent()).toEqual([false]);
      expect((await jobOf(after, game.matchId)).step).toBe("SUBMIT_SETTLE");
      // Two minutes later it is lost, and the gas account hears about the hole in its nonces.
      other.relayer.dropped = null;
      await other.clock.advance(DEFAULT_TIMING.resendMs);
      await settleUntil(after, game.matchId, "DONE");
      expect(sent()).toEqual([false, true]);
      expect(balances(game, other)).toEqual([11n, 9n]);
    } finally {
      await next?.stop();
      await other.end();
    }
  }, 30_000);

  it("that were stored before a restart and have failed are sent again at once", async () => {
    const other = await createWorld();
    let next: GameServer | null = null;
    try {
      const game = await won(other);
      other.relayer.mode = "refuse";
      await settleUntil(other, game.matchId, "SUBMIT_VERIFY");
      const failed = other.chain.include("begin_verification", game.escrowId, () => {
        throw new Error("OutOfGas");
      });
      other.chain.mine(2n);
      await other.stop();
      await other.schema.admin.query("UPDATE settlement_jobs SET verify_tx = $2, attempts = 0, next_attempt_at = now(), lease_until = NULL WHERE match_id = $1", [
        game.matchId,
        Buffer.from(failed, "hex"),
      ]);
      other.relayer.mode = "ok";
      next = await restart(other);
      await settleUntil({ ...other, ...next }, game.matchId, "DONE");
      expect(other.relayer.calls.filter((c) => c.fn === "begin_verification")).toHaveLength(1);
      expect(other.relayer.lost).not.toContain(true);
    } finally {
      await next?.stop();
      await other.end();
    }
  }, 30_000);

  it("can all come from the players when there is no gas account", async () => {
    const other = await createWorld({ relayer: false });
    try {
      const game = await won(other);
      const { gameHash } = (await view(game.creator, game.matchId)).end!;
      await settleUntil(other, game.matchId, "SUBMIT_VERIFY");
      const sent = async () => (await view(game.creator, game.matchId)).escrow!.settlement!;
      const call = { matchId: game.escrowId, gameHash };
      other.chain.send({ fn: "begin_verification", ...call, signature: (await sent()).verifySignature! });
      await settleUntil(other, game.matchId, "SUBMIT_SETTLE");
      other.chain.send({ fn: "settle", ...call, outcome: "WhiteWin", signature: (await sent()).settleSignature! });
      await settleUntil(other, game.matchId, "PAYOUT");
      other.chain.send({ fn: "claim_for", matchId: game.escrowId, player: game.creator.session.account! });
      await settleUntil(other, game.matchId, "DONE");
      expect(balances(game, other)).toEqual([11n, 9n]);
      expect(other.relayer.calls).toEqual([]);
    } finally {
      await other.end();
    }
  });
});
