/** What the gas account pays for and where it stops. The players can always finish a game from their own wallets. */
import { healthResponse } from "@duskchess/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, type ServerConfig } from "../src/config.ts";
import { DEFAULT_TIMING } from "../src/settlement-worker.ts";
import { DUSK } from "./fakes.ts";
import { MATE, newAccount, ORIGIN, play, testConfig } from "./helpers.ts";
import { awaitDeposit, balancesIn, createWorld, deposit, fund, jobOf, restart, runIn, settleUntil, sit, view, wallet, type Finished, type World } from "./staked.ts";
import type { Client } from "./helpers.ts";

const worlds: World[] = [];
const worldWith = async (change: Partial<ServerConfig["relayLimits"]>): Promise<World & { limits: Partial<ServerConfig> }> => {
  const limits = { relayLimits: { ...testConfig().relayLimits, ...change } };
  const world = await createWorld({ config: limits });
  worlds.push(world);
  return { ...world, limits };
};
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const won = async (world: World, stakeLux = DUSK, seats?: [Client, Client]): Promise<Finished> => {
  const seated = await sit(world, { stakeLux: String(stakeLux) }, seats);
  const escrowId = await fund(world, seated);
  await play(seated.creator, seated.opponent, seated.matchId, MATE);
  await seated.creator.on("match.state", (d) => d.end !== null);
  return { ...seated, escrowId };
};
/** What the page sends for a player, with the signatures the server shows them. */
const playersSettle = async (world: World, game: Finished): Promise<void> => {
  await settleUntil(world, game.matchId, "SUBMIT_VERIFY");
  const shown = async () => (await view(game.creator, game.matchId)).escrow!.settlement!;
  const { gameHash, verifySignature } = await shown();
  world.chain.send({ fn: "begin_verification", matchId: game.escrowId, gameHash, signature: verifySignature! });
  await settleUntil(world, game.matchId, "SUBMIT_SETTLE");
  world.chain.send({ fn: "settle", matchId: game.escrowId, gameHash, outcome: "WhiteWin", signature: (await shown()).settleSignature! });
  await settleUntil(world, game.matchId, "PAYOUT");
  world.chain.claim(game.creator.session.account!, game.escrowId);
  await settleUntil(world, game.matchId, "DONE");
};
const callsFor = (world: World, game: Finished): string[] => world.relayer.calls.filter((c) => c.matchId === game.escrowId).map((c) => c.fn);
const status = async (world: World) => {
  // The page is remembered for 2 s.
  await world.clock.advance(2_000);
  return healthResponse.parse(await (await fetch(`${world.url}/healthz`)).json()).relayer;
};

describe("a small entry", () => {
  it("isn't paid for, and the players still get their money by themselves", async () => {
    const world = await worldWith({});
    const small = await won(world, DUSK - 1n);
    await playersSettle(world, small);
    expect(callsFor(world, small)).toEqual([]);
    expect(world.chain.lux(small.creator.session.account!)).toBe(11n * DUSK - 1n);
    expect(await status(world)).toEqual({ enabled: true, callsToday: 0, callsPerDay: 200 });
    // The minimum itself is enough.
    const enough = await won(world, DUSK);
    await settleUntil(world, enough.matchId, "DONE");
    expect(callsFor(world, enough)).toEqual(["begin_verification", "settle", "claim_for"]);
    expect(await status(world)).toEqual({ enabled: true, callsToday: 3, callsPerDay: 200 });
  }, 30_000);

  it("is paid for when there is no minimum", async () => {
    const world = await worldWith({ minEntryLux: 0n });
    const game = await won(world, 1n);
    await settleUntil(world, game.matchId, "DONE");
    expect(callsFor(world, game)).toEqual(["begin_verification", "settle", "claim_for"]);
  });

  it("isn't paid back by the gas account either, when the other player never came", async () => {
    const world = await worldWith({ minEntryLux: 2n * DUSK });
    const seated = await awaitDeposit(world);
    await deposit(world, seated);
    world.chain.mine();
    await world.coordinator!.poll();
    await world.clock.advance(91_000);
    await world.coordinator!.poll();
    world.chain.mine(360n);
    await world.worker.reclaim();
    expect(world.relayer.calls).toEqual([]);
    world.chain.cancel(seated.creator.session.account!, seated.escrowId);
    world.chain.claim(seated.creator.session.account!, seated.escrowId);
    expect(balancesIn(world, seated)).toEqual([10n, 10n]);
  });
});

describe("a day", () => {
  it("has only so many matches for one player, whoever they play, and as many again tomorrow", async () => {
    const world = await worldWith({ matchesPerAccount: 2 });
    // Each time from another browser, and on either side of the board.
    const account = newAccount();
    const busy = () => wallet(world, account);
    const first = await won(world, DUSK, [await busy(), await wallet(world)]);
    await settleUntil(world, first.matchId, "DONE");
    const second = await won(world, DUSK, [await wallet(world), await busy()]);
    await settleUntil(world, second.matchId, "DONE");
    const third = await won(world, DUSK, [await busy(), await wallet(world)]);
    expect([callsFor(world, first).length, callsFor(world, second).length]).toEqual([3, 3]);
    await runIn(world, 6);
    expect((await jobOf(world, third.matchId)).step).toBe("SUBMIT_VERIFY");
    expect(callsFor(world, third)).toEqual([]);
    // Nobody else is held back by that.
    const others = await won(world);
    await settleUntil(world, others.matchId, "DONE");
    expect(callsFor(world, others)).toHaveLength(3);
    // A restart doesn't start a new day.
    await world.stop();
    const next = await restart(world, {}, world.limits);
    try {
      const after = { ...world, ...next };
      await runIn(after, 4);
      expect(callsFor(world, third)).toEqual([]);
      const limited = await next.db.query("SELECT count(*)::int AS n FROM relayer_calls");
      expect(limited.rows[0].n).toBe(9);
      await next.db.query("UPDATE relayer_calls SET submitted_at = submitted_at - interval '24 hours' WHERE match_id = $1", [first.matchId]);
      await settleUntil(after, third.matchId, "DONE");
      expect(callsFor(world, third)).toHaveLength(3);
      expect(balancesIn(world, third)).toEqual([11n, 9n]);
    } finally {
      await next.stop();
    }
  }, 40_000);

  it("has only so many calls in all, and a match that is cut off goes on by hand", async () => {
    const world = await worldWith({ callsPerDay: 4 });
    const first = await won(world);
    await settleUntil(world, first.matchId, "DONE");
    const second = await won(world);
    await settleUntil(world, second.matchId, "SUBMIT_SETTLE");
    await runIn(world, 6);
    expect(callsFor(world, second)).toEqual(["begin_verification"]);
    expect(await status(world)).toEqual({ enabled: true, callsToday: 4, callsPerDay: 4 });
    const { gameHash, settleSignature } = (await view(second.creator, second.matchId)).escrow!.settlement!;
    world.chain.send({ fn: "settle", matchId: second.escrowId, gameHash, outcome: "WhiteWin", signature: settleSignature! });
    world.chain.claim(second.creator.session.account!, second.escrowId);
    await settleUntil(world, second.matchId, "DONE");
    expect(world.relayer.calls).toHaveLength(4);
    expect(balancesIn(world, second)).toEqual([11n, 9n]);
  }, 30_000);
});

describe("a call that fails on the chain", () => {
  /** From now on the gas account's calls of this kind reach a block and fail there. */
  const failing = (world: World, fn: string): void => {
    const { submit } = world.relayer;
    world.relayer.submit = async (call, options) => {
      if (call.fn !== fn) return submit(call, options);
      world.relayer.calls.push(call);
      const txHash = world.chain.include(call.fn, call.matchId, () => {
        throw new Error("OutOfGas");
      });
      return { txHash, nonce: ++world.relayer.nonce };
    };
  };

  it("is sent three times and not a fourth, not even after a restart, and nothing else for that match", async () => {
    const world = await worldWith({});
    failing(world, "begin_verification");
    const game = await won(world);
    await expect.poll(async () => (await runIn(world, 1), callsFor(world, game).length), { timeout: 6_000 }).toBe(3);
    await runIn(world, 8);
    await world.clock.advance(DEFAULT_TIMING.resendMs);
    await runIn(world, 4);
    expect(callsFor(world, game)).toEqual(Array(3).fill("begin_verification"));
    expect((await jobOf(world, game.matchId)).step).toBe("SUBMIT_VERIFY");
    // Other matches aren't affected by it.
    const { rows } = await world.db.query("SELECT failures FROM relayer_submissions WHERE match_id = $1", [game.matchId]);
    expect(rows).toEqual([{ failures: 3 }]);

    await world.stop();
    const next = await restart(world);
    try {
      const after = { ...world, ...next };
      // Past the review cutoff the contract settles straight from `Funded`, and that would be a call of another kind.
      world.chain.height = BigInt((await jobOf(after, game.matchId)).review_cutoff);
      await settleUntil(after, game.matchId, "SUBMIT_SETTLE");
      await runIn(after, 5);
      expect(callsFor(world, game)).toHaveLength(3);
      const { game_hash, settle_sig } = await jobOf(after, game.matchId);
      world.chain.send({ fn: "settle", matchId: game.escrowId, gameHash: game_hash.toString("hex"), outcome: "WhiteWin", signature: settle_sig });
      world.chain.claim(game.creator.session.account!, game.escrowId);
      await settleUntil(after, game.matchId, "DONE");
      expect(balancesIn(world, game)).toEqual([11n, 9n]);
    } finally {
      await next.stop();
    }
  }, 40_000);

  it("twice and then works is paid for to the end", async () => {
    const world = await worldWith({});
    const { submit } = world.relayer;
    failing(world, "settle");
    const game = await won(world);
    const settles = () => callsFor(world, game).filter((fn) => fn === "settle").length;
    await expect
      .poll(async () => {
        if (settles() === 2) world.relayer.submit = submit;
        await runIn(world, 1);
        return (await jobOf(world, game.matchId)).step;
      }, { timeout: 8_000, interval: 5 })
      .toBe("DONE");
    expect(callsFor(world, game)).toEqual(["begin_verification", "settle", "settle", "settle", "claim_for"]);
  }, 30_000);
});

it("needs the helper that sends the transactions, and reads its limits from the environment", () => {
  const env = { NODE_ENV: "test", DATABASE_URL: "postgresql://x", ALLOWED_ORIGINS: ORIGIN, SERVER_SECRET: "s".repeat(32) };
  for (const CHAIN_HELPER_BIN of [undefined, ""]) expect(() => loadConfig({ ...env, GAS_RELAYER_ENABLED: "true", CHAIN_HELPER_BIN })).toThrow(/CHAIN_HELPER_BIN/);
  expect(loadConfig({ ...env, GAS_RELAYER_ENABLED: "true", CHAIN_HELPER_BIN: "helper" }).gasRelayerEnabled).toBe(true);
  expect(loadConfig(env).relayLimits).toEqual({ minEntryLux: 1_000_000_000n, matchesPerAccount: 20, callsPerDay: 200 });
  const own = { GAS_RELAY_MIN_ENTRY_LUX: "0", GAS_RELAY_MATCHES_PER_ACCOUNT: "3", GAS_RELAY_CALLS_PER_DAY: "9" };
  expect(loadConfig({ ...env, ...own }).relayLimits).toEqual({ minEntryLux: 0n, matchesPerAccount: 3, callsPerDay: 9 });
  for (const bad of ["-1", "1.5", "1e9", " "]) expect(() => loadConfig({ ...env, GAS_RELAY_MIN_ENTRY_LUX: bad })).toThrow();
});
