/** Deposits that arrive in odd ways, at bad moments, or from people who would like to be in the way (§3.4). */
import { TERMINATION as T } from "@duskchess/game-record";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { READY_CHECK_MS } from "../src/escrow-coordinator.ts";
import { marginProblem } from "../src/settlement-worker.ts";
import { abortMatch, loadBinding, loadMatch, markCreated, promisedLux } from "../src/store.ts";
import { DUSK } from "./fakes.ts";
import { CASUAL, loseNextCommit, outage } from "./helpers.ts";
import { awaitDeposit, bothReady, createWorld, deposit, fund, restart, settleUntil, sit, STAKED, view, type Table, type World } from "./staked.ts";

let world: World;
beforeAll(async () => {
  world = await createWorld();
});
afterAll(() => world.end());

type Waiting = Table & { escrowId: string };
const stateOf = async ({ creator, matchId }: Table) => {
  const { phase, escrow } = await view(creator, matchId);
  return `${phase} ${escrow?.state ?? "-"}`;
};
const poll = async (blocks = 1n) => {
  world.chain.mine(blocks);
  await world.coordinator!.poll();
};
const join = (table: Waiting, shown?: (args: string) => string) => world.chain.join(table.opponent.session.account!, table.escrowId, shown);
const bindingOf = async (matchId: string) => (await loadBinding(world.db, matchId))!;
/** The creator's deposit is final, and the server waits for the opponent's. */
const created = async (): Promise<Waiting> => {
  const table = await awaitDeposit(world);
  await deposit(world, table);
  await poll();
  expect(await stateOf(table)).toBe("FUNDING AWAITING_JOIN");
  return table;
};
/** After the 90 s and the 30 blocks that anything on its way gets. */
const waitLong = async () => {
  await world.clock.advance(91_000);
  await poll(30n);
};
const giveBack = async (table: Waiting) => {
  for (let i = 0; i < 3; i++) await world.worker.reclaim();
  expect(world.chain.matches.get(table.escrowId)!.state).toBe("Claimed");
  for (const player of [table.creator, table.opponent]) expect(world.chain.lux(player.session.account!)).toBe(10n * DUSK);
};

describe("a deposit with bytes in front of its arguments", () => {
  it("counts, because the contract took it", async () => {
    const table = await awaitDeposit(world);
    const createTx = await deposit(world, table, (args) => `deadbeef${args}`);
    await poll();
    expect(await stateOf(table)).toBe("FUNDING AWAITING_JOIN");
    const joinTx = join(table, (args) => `${"00".repeat(64)}${args}`);
    await poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    const { create_tx, join_tx } = await bindingOf(table.matchId);
    expect([create_tx, join_tx].map((tx) => tx!.toString("hex"))).toEqual([createTx, joinTx]);
    await table.creator.send("match.resign", { matchId: table.matchId });
  });

  it("counts when the wallet reported its hash as well", async () => {
    const table = await created();
    const txHash = join(table, (args) => `ff${args}`);
    await table.opponent.send("match.escrow_tx", { matchId: table.matchId, fn: "join_match", submission: "sent", txHash });
    await poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    await table.creator.send("match.resign", { matchId: table.matchId });
  });
});

describe("a create_match with something in the gaps between its arguments", () => {
  /** Other bytes, and the same arguments to the contract. */
  const gaps = (args: string) => Buffer.from(JSON.stringify(JSON.parse(Buffer.from(args, "hex").toString()), null, 2)).toString("hex");

  it("counts, because the contract doesn't read those", async () => {
    const table = await awaitDeposit(world);
    let shown = "";
    const createTx = await deposit(world, table, (args) => ((shown = gaps(args)), expect(shown.endsWith(args)).toBe(false), shown));
    await poll();
    expect(await stateOf(table)).toBe("FUNDING AWAITING_JOIN");
    expect((await bindingOf(table.matchId)).create_tx!.toString("hex")).toBe(createTx);
    join(table);
    await poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    await table.creator.send("match.resign", { matchId: table.matchId });
  });

  it("still has to be the one that was asked for, and to have worked", async () => {
    const table = await awaitDeposit(world);
    const { escrow } = await view(table.creator, table.matchId);
    const terms = { salt: escrow!.salt, opponent: escrow!.opponentAccount, creatorSide: "White", stakeLux: String(DUSK) } as const;
    const others = [{ salt: "ab".repeat(32) }, { opponent: table.creator.session.account! }, { creatorSide: "Black" }, { stakeLux: "1" }];
    const sent = [...others.map((change) => ({ ...terms, ...change })), terms].map((args) =>
      Buffer.from(JSON.stringify({ fn: "create_match", ...args }, null, 1)).toString("hex")
    );
    // All in the block that made the match: four with another argument, and the right one, which failed.
    await deposit(world, table, () => "00");
    const { chain } = world;
    const { callsAt } = chain;
    chain.callsAt = async (height) => [
      ...(await callsAt(height)),
      ...sent.map((data, i) => ({ hash: `${i}`.repeat(64), error: i === 4 ? "Panic: TvlCap" : null, contractId: chain.contractId, fnName: "create_match", data })),
    ];
    try {
      await poll();
      expect(await stateOf(table)).toBe("FUNDING AWAITING_CREATE");
    } finally {
      chain.callsAt = callsAt;
    }
    await waitLong();
    expect(await stateOf(table)).toBe("ABORTED ABANDONED");
  });
});

describe("a place in the escrow", () => {
  /** A deposit that the contract took and that this server can't recognise. */
  const strange = (args: string) => `${args}00`;

  it("is free again as soon as the match is cancelled, whatever the server had seen of it", async () => {
    const before = await promisedLux(world.db);
    const table = await awaitDeposit(world);
    expect(await promisedLux(world.db)).toBe(before + 2n * DUSK);
    await deposit(world, table, strange);
    world.chain.cancel(table.creator.session.account!, table.escrowId);
    await poll();
    expect(await stateOf(table)).toBe("ABORTED ABANDONED");
    expect(await promisedLux(world.db)).toBe(before);
    await giveBack(table);
    // The opponent isn't stuck with it either.
    await table.opponent.send("seek.create", CASUAL);
  });

  it("isn't held forever by a deposit the server can't recognise", async () => {
    const before = await promisedLux(world.db);
    const table = await awaitDeposit(world);
    await world.clock.advance(89_000);
    await deposit(world, table, strange);
    await poll(30n);
    // It was sent at the last moment, so the wait begins again when it is first seen.
    await world.clock.advance(80_000);
    await poll(30n);
    expect(await stateOf(table)).toBe("FUNDING AWAITING_CREATE");
    await waitLong();
    expect(await stateOf(table)).toBe("ABORTED ABANDONED");
    expect(await promisedLux(world.db)).toBe(before);
    world.chain.mine(360n);
    await giveBack(table);
  });

  it("isn't promised twice over: a deposit that lands during the check is counted, not lost", async () => {
    const { db, chain } = world;
    const order: string[] = [];
    const query = db.query.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const status = chain.status;
    const patched = db as unknown as { query: typeof query };
    patched.query = async (...args) => {
      const reply = await query(...args);
      if (String(args[0]).includes("SUM(stake_lux")) {
        // Whatever is slow about it, the contract may only be read afterwards.
        await new Promise((resolve) => setTimeout(resolve, 60));
        order.push("promises");
      }
      return reply;
    };
    chain.status = () => (order.push("contract"), status());
    try {
      await awaitDeposit(world);
    } finally {
      Object.assign(patched, { query });
      chain.status = status;
    }
    expect(order).toEqual(["promises", "contract"]);
  });
});

describe("hints from a client", () => {
  it("checks each reported deposit immediately and starts only after both are final", async () => {
    const table = await awaitDeposit(world);
    const { matchId, creator, opponent } = table;
    const row = (await loadMatch(world.db, matchId))!;
    const coordinator = world.coordinator!;
    const createTx = await deposit(world, table);
    world.chain.mine();
    // Report directly so the regular 2 s timer cannot fire between sending the hints and counting polls.
    const checks = vi.spyOn(coordinator, "poll");
    try {
      await coordinator.reported(row.white_session_id, { matchId, fn: "create_match", submission: "not_sent", txHash: null });
      await coordinator.reported(row.black_session_id, { matchId, fn: "join_match", submission: "unknown", txHash: null });
      expect(checks).not.toHaveBeenCalled();
      const report = { matchId, fn: "create_match", submission: "sent", txHash: createTx } as const;
      await coordinator.reported(row.white_session_id, report);
      await coordinator.reported(row.white_session_id, report);
      expect(checks).toHaveBeenCalledTimes(1);
      await opponent.on("match.state", (d) => d.matchId === matchId && d.escrow?.state === "AWAITING_JOIN");
      const joinTx = join(table);
      world.chain.mine();
      checks.mockClear();
      await coordinator.reported(row.black_session_id, { matchId, fn: "join_match", submission: "sent", txHash: joinTx });
      expect(checks).toHaveBeenCalledTimes(1);
      await creator.on("match.state", (d) => d.matchId === matchId && d.phase === "LIVE");
      const binding = await bindingOf(matchId);
      expect([binding.create_tx!.toString("hex"), binding.join_tx!.toString("hex")]).toEqual([createTx, joinTx]);
    } finally {
      checks.mockRestore();
    }
    await creator.send("match.resign", { matchId });
  });

  it("can't hide a real deposit, however many wrong ones it sends", async () => {
    const table = await created();
    const { matchId, opponent, escrowId } = table;
    const report = (txHash: string) => opponent.send("match.escrow_tx", { matchId, fn: "join_match", submission: "sent", txHash });
    // One that no block has, and one that is final, successful and about this match without being the deposit.
    const real = world.chain.include("join_match", escrowId, () => {});
    await report("ab".repeat(32));
    await poll();
    const joinTx = join(table);
    await report(real);
    world.chain.mine();
    await report("cd".repeat(32));
    // A single look is enough.
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    expect((await bindingOf(matchId)).join_tx!.toString("hex")).toBe(joinTx);
    await opponent.send("match.resign", { matchId });
  });

  it("don't count any more once the chain shows the deposit", async () => {
    const table = await created();
    const { matchId, opponent } = table;
    const { chain } = world;
    const report = (txHash: string) => opponent.send("match.escrow_tx", { matchId, fn: "join_match", submission: "sent", txHash });
    // The node knows the match, but has nothing to say about the block yet.
    const callsAt = chain.callsAt;
    chain.callsAt = async () => [];
    const asked: string[] = [];
    const transaction = chain.transaction;
    chain.transaction = (hash) => (asked.push(hash), transaction(hash));
    try {
      join(table);
      await report("ab".repeat(32));
      await poll();
      for (let i = 0; i < 5; i++) {
        await report("cd".repeat(32));
        await poll();
      }
      expect(asked).toEqual(["ab".repeat(32)]);
    } finally {
      Object.assign(chain, { callsAt, transaction });
    }
    await poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    await opponent.send("match.resign", { matchId });
  });

  it("don't keep a match waiting whose funding can't be confirmed: both stakes come back at the deadline", async () => {
    const table = await created();
    const { matchId, opponent } = table;
    join(table, (args) => `${args}00`);
    await poll();
    for (let i = 0; i < 4; i++) {
      await opponent.send("match.escrow_tx", { matchId, fn: "join_match", submission: "sent", txHash: "ef".repeat(32) });
      await world.clock.advance(20_000);
      await poll(5n);
    }
    expect(await stateOf(table)).toBe("FUNDING AWAITING_JOIN");
    await world.clock.advance(12_000);
    await poll(12n);
    expect(await stateOf(table)).toBe("ABORTED ABANDONED");
    await world.worker.reclaim();
    expect(world.chain.matches.get(table.escrowId)!.state).toBe("Funded");
    world.chain.mine(2_700n);
    await giveBack(table);
  });
});

describe("a game", () => {
  it("starts only if there is time left to settle it", async () => {
    // The fake gives 2,700 blocks to settle, and 2,160 of them are the margin.
    for (const [blocks, state] of [[539n, "LIVE FUNDED"], [540n, "ABORTED ABANDONED"], [2_700n, "ABORTED ABANDONED"]] as const) {
      const table = await created();
      join(table);
      world.chain.height = world.chain.matches.get(table.escrowId)!.fundedAt + blocks;
      await world.coordinator!.poll();
      expect(await stateOf(table)).toBe(state);
      if (state === "LIVE FUNDED") await table.creator.send("match.resign", { matchId: table.matchId });
      else {
        world.chain.mine(2_700n);
        await giveBack(table);
      }
    }
  });

  /** `markFunded` is committed and nobody hears of it. */
  const ambiguous = async () => {
    const table = await created();
    join(table);
    world.chain.mine();
    loseNextCommit(world);
    await world.coordinator!.poll();
    const { rows } = await world.db.query("SELECT phase, started_at IS NOT NULL AS started FROM matches WHERE id = $1", [table.matchId]);
    expect(rows).toEqual([{ phase: "LIVE", started: true }]);
    return { ...table, deadline: world.chain.matches.get(table.escrowId)!.settlementDeadline };
  };

  it("goes on although it was started without an answer from the database, as long as it can still be settled", async () => {
    const table = await ambiguous();
    // The last block from which a result can still be reviewed and settled.
    world.chain.height = table.deadline - 2_161n;
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    await table.creator.move(table.matchId, 1, "e2e4");
    await table.creator.send("match.resign", { matchId: table.matchId });
  });

  it.each([
    ["the time to settle it is up", async ({ deadline }: { deadline: bigint }) => void (world.chain.height = deadline - 2_160n)],
    ["its escrow is past the deadline", async ({ deadline }: { deadline: bigint }) => void (world.chain.height = deadline)],
    [
      "someone expired its escrow",
      async ({ deadline, escrowId }: { deadline: bigint; escrowId: string }) => {
        world.chain.height = deadline;
        world.chain.send({ fn: "expire", matchId: escrowId });
      },
    ],
  ])("never begins once %s, even if the database already calls it live", async (_, happens) => {
    const table = await ambiguous();
    await happens(table);
    const from = table.creator.mark;
    await world.coordinator!.poll();
    for (const player of [table.creator, table.opponent]) {
      const { d } = await player.on("match.state", (s) => s.matchId === table.matchId && s.end !== null);
      expect(d).toMatchObject({ phase: "ENDED", ply: 0, end: { result: 4, termination: T.SERVER_ABORT } });
    }
    expect(table.creator.log.slice(from).some((m) => m.t === "match.state" && m.d.phase === "LIVE")).toBe(false);
    // Nobody is to blame and nobody is stuck: both can sit down again, for a stake too.
    const { rows } = await world.db.query("SELECT active_match_id FROM sessions WHERE account = ANY($1)", [[table.creator, table.opponent].map((c) => c.session.account)]);
    expect(rows).toEqual([{ active_match_id: null }, { active_match_id: null }]);
    await table.opponent.send("seek.create", STAKED);
    if (world.chain.height < table.deadline) world.chain.height = table.deadline;
    await settleUntil(world, table.matchId, "EXPIRED");
    for (const player of [table.creator, table.opponent]) expect(world.chain.lux(player.session.account!)).toBe(10n * DUSK);
  });

  it("isn't judged while the node is silent, and nothing starts until it answers", async () => {
    const table = await ambiguous();
    world.chain.height = table.deadline;
    world.chain.down = true;
    await world.coordinator!.poll();
    expect((await view(table.creator, table.matchId)).phase).toBe("LIVE");
    world.chain.down = false;
    await world.coordinator!.poll();
    expect(await stateOf(table)).toBe("ENDED FUNDED");
  });
});

describe("the binding", () => {
  it("only moves on for the process that owns the match", async () => {
    const table = await awaitDeposit(world);
    const tx = "12".repeat(32);
    expect(await markCreated(world.db, table.matchId, world.epoch - 1n, tx)).toBe(false);
    expect(await markCreated(world.db, table.matchId, world.epoch + 1n, tx)).toBe(false);
    expect(await bindingOf(table.matchId)).toMatchObject({ state: "AWAITING_CREATE", create_tx: null });
    expect(await markCreated(world.db, table.matchId, world.epoch, tx)).toBe(true);
    expect(await markCreated(world.db, table.matchId, world.epoch, tx)).toBe(false);
  });

  it("is read again if it had moved on without this process hearing of it", async () => {
    const table = await awaitDeposit(world);
    const createTx = await deposit(world, table);
    // Stored by an earlier poll whose answer got lost.
    expect(await markCreated(world.db, table.matchId, world.epoch, createTx)).toBe(true);
    await poll();
    await table.opponent.on("match.state", (d) => d.escrow?.state === "AWAITING_JOIN");
    join(table);
    await poll();
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    await table.creator.send("match.resign", { matchId: table.matchId });
  });
});

describe("a public ready-check", () => {
  // Faults in other tests can leave the public lobby closed until the next health check.
  let publicWorld: World;
  beforeEach(async () => {
    publicWorld = await createWorld({ config: { publicStakedLobbyEnabled: true } });
  });
  afterEach(() => publicWorld.end());

  it("shows the stake again to a page that was reloaded, and only then", async () => {
    const table = await sit(publicWorld, { visibility: "PUBLIC", stakeLux: String(2n * DUSK) });
    const { opponent, creator } = table;
    await opponent.leave();
    const from = opponent.mark;
    await opponent.connect();
    const { d } = await opponent.on("match.state", () => true, from);
    expect(d).toMatchObject({ phase: "READY_CHECK", readyStakeLux: String(2n * DUSK), escrow: null, firstMoveLeftMs: null });
    expect(d.readyDeadline).toBeGreaterThan(0);
    await bothReady(table);
    const later = await creator.on("match.state", (s) => s.phase === "FUNDING");
    expect([later.d.readyStakeLux, later.d.escrow!.stakeLux]).toEqual([null, String(2n * DUSK)]);
  });

  /** Runs `break_` when the second player is ready, just before funding is stored. */
  const failing = async (break_: () => () => void) => {
    const table = await sit(publicWorld, { visibility: "PUBLIC" });
    const { chain } = publicWorld;
    const { status } = chain;
    let mend = (): void => {};
    chain.status = async () => {
      chain.status = status;
      const answer = await status();
      mend = break_();
      return answer;
    };
    await table.creator.send("match.ready_check", { matchId: table.matchId, ready: true });
    await table.opponent.send("match.ready_check", { matchId: table.matchId, ready: true });
    await expect.poll(() => table.opponent.log.findLast((m) => m.t === "error")?.d.code).toBe("SERVER_RESTARTING");
    mend();
    return table;
  };

  it("lets both players go if the next step fails unexpectedly", async () => {
    const table = await failing(() => outage(publicWorld));
    await publicWorld.coordinator!.poll();
    for (const player of [table.creator, table.opponent]) await player.on("match.state", (d) => d.phase === "ABORTED");
    // Nobody was at fault, so the table is open again, without a cooldown for anyone.
    const { matchId } = await table.opponent.send("seek.join", { seekId: table.seekId });
    await table.opponent.send("match.ready_check", { matchId, ready: false });
  });

  it("goes on to the deposits if only the answer got lost", async () => {
    const table = await failing(() => (loseNextCommit(publicWorld), () => {}));
    await publicWorld.coordinator!.poll();
    expect(await stateOf(table)).toBe("FUNDING AWAITING_CREATE");
    await fund(publicWorld, table);
    expect(await stateOf(table)).toBe("LIVE FUNDED");
    await table.creator.send("match.resign", { matchId: table.matchId });
  });

  it("ends for good when its time runs out during an outage", async () => {
    const table = await sit(publicWorld, { visibility: "PUBLIC" });
    const back = outage(publicWorld);
    await publicWorld.clock.advance(READY_CHECK_MS + 500);
    back();
    await publicWorld.coordinator!.poll();
    for (const player of [table.creator, table.opponent]) await player.on("match.state", (d) => d.phase === "ABORTED");
    await table.creator.send("seek.create", STAKED).catch((error: Error) => expect(error.message).toBe("SEEK_LIMIT"));
  });
});

describe("a stake that was given back", () => {
  it("is looked at until that is final, and sent again if the block is replaced", async () => {
    const table = await created();
    await waitLong();
    expect(await stateOf(table)).toBe("ABORTED ABANDONED");
    world.chain.mine(360n);
    await world.worker.reclaim();
    await world.worker.reclaim();
    const match = world.chain.matches.get(table.escrowId)!;
    expect(match.state).toBe("Claimed");
    // Seen, but not final. Then the block is gone, and the stake is in the escrow again.
    world.chain.finalityLag = 50n;
    try {
      await world.worker.reclaim();
      expect(world.chain.drop(table.escrowId, "claim_for")).toBe(1);
      Object.assign(match, { state: "Expired", whiteLux: DUSK });
      world.chain.balances.set(table.creator.session.account!, 9n * DUSK);
      await world.worker.reclaim();
      await world.clock.advance(121_000);
      await world.worker.reclaim();
      expect(match.state).toBe("Claimed");
      expect(world.chain.lux(table.creator.session.account!)).toBe(10n * DUSK);
    } finally {
      world.chain.finalityLag = 1n;
    }
    // Once it is final, nobody asks about it again.
    await world.worker.reclaim();
    world.chain.mine(2n);
    await world.worker.reclaim();
    const { chain } = world;
    const read = chain.match;
    const asked: string[] = [];
    chain.match = (id) => (asked.push(id), read(id));
    try {
      await world.worker.reclaim();
    } finally {
      chain.match = read;
    }
    expect(asked).not.toContain(table.escrowId);
  }, 30_000);

  it("is still reclaimed when abandoned more than 3 days ago, while never-deposited bindings stop polling after 3 days", async () => {
    const funded = await created();
    await waitLong();
    expect(await stateOf(funded)).toBe("ABORTED ABANDONED");
    // Backdate past the old 3-day SQL cutoff.
    await world.db.query("UPDATE escrow_bindings SET updated_at = now() - interval '10 days' WHERE match_id = $1", [funded.matchId]);
    world.chain.mine(360n);
    await giveBack(funded);

    const unfunded = await awaitDeposit(world);
    await waitLong();
    expect(await stateOf(unfunded)).toBe("ABORTED ABANDONED");
    await world.db.query("UPDATE escrow_bindings SET updated_at = now() - interval '10 days' WHERE match_id = $1", [unfunded.matchId]);
    await world.worker.reclaim();
    const { rows } = await world.db.query<{ returned_at: Date | null }>("SELECT returned_at FROM escrow_bindings WHERE match_id = $1", [unfunded.matchId]);
    expect(rows[0]!.returned_at).not.toBeNull();
  }, 30_000);

  it("never marks a confirmed deposit returned on a lagging node null read, and pages past >50 sub-minimum bindings", async () => {
    const confirmed = await created();
    await waitLong();
    expect(await stateOf(confirmed)).toBe("ABORTED ABANDONED");
    await world.db.query("UPDATE escrow_bindings SET updated_at = now() - interval '10 days' WHERE match_id = $1", [confirmed.matchId]);
    // Simulate a lagging node returning null for an older binding whose create_tx is already confirmed.
    const realMatch = world.chain.match;
    world.chain.match = async () => null;
    try {
      await world.worker.reclaim();
    } finally {
      world.chain.match = realMatch;
    }
    const afterLag = await world.db.query<{ returned_at: Date | null }>("SELECT returned_at FROM escrow_bindings WHERE match_id = $1", [confirmed.matchId]);
    expect(afterLag.rows[0]!.returned_at).toBeNull();

    // Insert 55 older sub-minimum bindings that the relayer declines, before our eligible match.
    const { rows: [template] } = await world.db.query(
      "SELECT seek_id, white_session_id, black_session_id, white_account, black_account FROM matches WHERE id = $1",
      [confirmed.matchId]
    );
    const { rows: [binding] } = await world.db.query(
      "SELECT contract_id, creator_account, opponent_account FROM escrow_bindings WHERE match_id = $1",
      [confirmed.matchId]
    );
    for (let i = 0; i < 55; i++) {
      const { rows: [m] } = await world.db.query<{ id: string }>(
        `INSERT INTO matches (seek_id, kind, base_ms, increment_ms, start_fen, white_session_id, black_session_id, white_account, black_account, phase, owner_epoch, white_ms, black_ms)
         VALUES ($1, 'STAKED', 180000, 0, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', $2, $3, $4, $5, 'ABORTED', $6, 180000, 180000)
         RETURNING id`,
        [template.seek_id, template.white_session_id, template.black_session_id, template.white_account, template.black_account, world.epoch]
      );
      const idBytes = Buffer.alloc(32);
      idBytes.writeUInt32BE(i + 1, 0);
      await world.db.query(
        `INSERT INTO escrow_bindings (match_id, contract_id, escrow_match_id, salt, creator_account, opponent_account, creator_side, stake_lux, state, updated_at)
         VALUES ($1, $2, $3, $3, $4, $5, 'White', 1, 'ABANDONED', now() - interval '20 days' + $6 * interval '1 second')`,
        [m!.id, binding.contract_id, idBytes, binding.creator_account, binding.opponent_account, i]
      );
    }
    world.chain.mine(360n);
    // Page 1 (50 sub-minimum rows) + Page 2 (5 sub-minimum + our confirmed binding), then claim + finality.
    for (let i = 0; i < 8; i++) await world.worker.reclaim();
    expect(world.chain.matches.get(confirmed.escrowId)!.state).toBe("Claimed");
    expect(world.chain.lux(confirmed.creator.session.account!)).toBe(10n * DUSK);
  }, 30_000);
});

it("reclaims row 51 on tick two when every persistent abandoned row shares the same microsecond", async () => {
  const other = await createWorld();
  try {
    const table = await awaitDeposit(other);
    await other.db.query(
      `WITH copies AS (
         INSERT INTO matches (seek_id, kind, base_ms, increment_ms, start_fen, white_session_id, black_session_id,
                              white_account, black_account, phase, owner_epoch, white_ms, black_ms)
         SELECT seek_id, kind, base_ms, increment_ms, start_fen, white_session_id, black_session_id,
                white_account, black_account, 'ABORTED', owner_epoch, white_ms, black_ms
           FROM matches CROSS JOIN generate_series(1, 51) WHERE id = $1 RETURNING id
       )
       INSERT INTO escrow_bindings (match_id, contract_id, escrow_match_id, salt, creator_account, opponent_account,
                                    creator_side, stake_lux, state, updated_at, seen_on_chain_at)
       SELECT id, contract_id, sha256(uuid_send(id)), salt, creator_account, opponent_account,
              creator_side, 1, 'ABANDONED', '2027-01-01T00:00:00.123456Z', now()
         FROM copies CROSS JOIN escrow_bindings WHERE match_id = $1`,
      [table.matchId]
    );
    const { rows } = await other.db.query<{ id: string }>(
      "SELECT encode(escrow_match_id, 'hex') AS id FROM escrow_bindings WHERE state = 'ABANDONED' ORDER BY updated_at, match_id"
    );
    const reads: string[] = [];
    other.chain.match = async (id) => { if (id !== table.escrowId) reads.push(id); return null; };
    await other.worker.reclaim();
    expect(reads).toEqual(rows.slice(0, 50).map((row) => row.id));
    await other.worker.reclaim();
    expect(reads.slice(50)).toEqual([rows[50]!.id]);
    expect((await other.db.query("SELECT 1 FROM escrow_bindings WHERE state = 'ABANDONED' AND returned_at IS NULL")).rowCount).toBe(51);
  } finally {
    await other.end();
  }
});

it("rechecks the durable deposit observation when a lagging null read races another poll", async () => {
  const other = await createWorld();
  try {
    const table = await awaitDeposit(other);
    await abortMatch(other.db, table.matchId, other.epoch, "KEEP");
    await other.db.query("UPDATE escrow_bindings SET updated_at = now() - interval '10 days' WHERE match_id = $1", [table.matchId]);
    other.chain.match = async () => {
      await other.db.query("UPDATE escrow_bindings SET seen_on_chain_at = now() WHERE match_id = $1", [table.matchId]);
      return null;
    };
    await other.worker.reclaim();
    const { rows } = await other.db.query("SELECT returned_at, seen_on_chain_at FROM escrow_bindings WHERE match_id = $1", [table.matchId]);
    expect(rows).toEqual([{ returned_at: null, seen_on_chain_at: expect.any(Date) }]);
  } finally {
    await other.end();
  }
});

it.each(["coordinator", "worker"])("remembers a deposit observed by the %s before restart even without a create hash", async (observer) => {
  const other = await createWorld();
  try {
    const table = await awaitDeposit(other);
    await deposit(other, table); // Visible but not yet final.
    if (observer === "coordinator") await other.coordinator!.poll();
    await abortMatch(other.db, table.matchId, other.epoch, "KEEP");
    if (observer === "worker") await other.worker.reclaim();
    const binding = await loadBinding(other.db, table.matchId);
    expect(binding).toMatchObject({ create_tx: null, seen_on_chain_at: expect.any(Date), state: "ABANDONED" });
    await other.db.query("UPDATE escrow_bindings SET updated_at = now() - interval '10 days' WHERE match_id = $1", [table.matchId]);
    await other.stop();
    other.chain.match = async () => null;
    const next = await restart(other);
    try {
      await next.worker.reclaim();
      const { rows } = await next.db.query("SELECT returned_at FROM escrow_bindings WHERE match_id = $1", [table.matchId]);
      expect(rows).toEqual([{ returned_at: null }]);
    } finally {
      await next.stop();
    }
  } finally {
    await other.end();
  }
});

describe("a margin that isn't the contract's", () => {
  it("keeps the server from starting, and leaves the one that runs alone", async () => {
    world.chain.outageMarginBlocks = 1_455n;
    try {
      await expect(restart(world)).rejects.toThrow(/OUTAGE_MARGIN_BLOCKS is wrong: .*1455 blocks.*2160/);
    } finally {
      world.chain.outageMarginBlocks = 2_160n;
    }
    const { rows } = await world.db.query("SELECT epoch::text FROM server_epoch");
    expect(rows).toEqual([{ epoch: String(world.epoch) }]);
    await (await world.client()).send("seek.create", CASUAL);
  });

  it("stops stakes if it shows up only later, after a start without a node", async () => {
    const other = await createWorld({ config: { publicStakedLobbyEnabled: true } });
    try {
      // With the node away the server starts all the same, for casual games.
      await other.stop();
      other.chain.down = true;
      const next = await restart(other);
      try {
        await next.worker.checkHealth();
        expect(next.worker.fitForPublicStakes).toBe(false);
        other.chain.down = false;
        await next.worker.checkHealth();
        expect(next.worker.fitForPublicStakes).toBe(true);
        other.chain.outageMarginBlocks = 1_455n;
        await next.worker.checkHealth();
        expect(next.worker.fitForPublicStakes).toBe(false);
        expect(next.worker.health).toMatchObject({ signer: "unhealthy" });
      } finally {
        await next.stop();
      }
    } finally {
      await other.end();
    }
  });

  it("is noticed before anyone pays into it", async () => {
    world.chain.outageMarginBlocks = 1_455n;
    try {
      const table = await sit(world);
      await table.creator.on("match.state", (d) => d.phase === "ABORTED");
      for (const player of [table.creator, table.opponent]) expect(player.last("error")!.d.code).toBe("ESCROW_PAUSED");
    } finally {
      world.chain.outageMarginBlocks = 2_160n;
    }
    expect(marginProblem(await world.chain.status(), 2_160)).toBeNull();
  });
});

it("leaves a table in READY_CHECK instead of cancelling it when shutdown aborts pre-flight chain reads", async () => {
  const other = await createWorld();
  let holdStarted = false;
  let releaseStatus = (): void => {};
  const gate = new Promise<void>((resolve) => (releaseStatus = resolve));
  const origStatus = other.chain.status.bind(other.chain);
  other.chain.status = async () => {
    holdStarted = true;
    await gate;
    throw new DOMException("The operation was aborted", "AbortError");
  };
  try {
    const sitting = sit(other).catch(() => null);
    await expect.poll(() => holdStarted).toBe(true);
    const stopping = other.stop();
    releaseStatus();
    await stopping;
    await sitting;
    const { rows } = await other.schema.admin.query<{ phase: string; status: string }>(
      "SELECT m.phase, k.status FROM matches m JOIN lobby_seeks k ON k.id = m.seek_id ORDER BY m.created_at DESC LIMIT 1"
    );
    expect(rows).toEqual([{ phase: "READY_CHECK", status: "MATCHED" }]);
  } finally {
    other.chain.status = origStatus;
    releaseStatus();
    await other.end();
  }
});
