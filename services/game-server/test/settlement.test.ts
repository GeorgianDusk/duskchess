/** After the game: the engine check, reviews, the signer's journal and what a person can still change (§2.4, §2.7). */
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SignerError } from "../src/clients.ts";
import { DEFAULT_TIMING } from "../src/settlement-worker.ts";
import type { Tx } from "../src/db.ts";
import { decideJob, reviewReport, takeOver, type JobRow, type Verdict } from "../src/store.ts";
import { DATABASE_URL } from "./database-url.ts";
import { FakeEngine } from "./fakes.ts";
import { createSchema, fakeVerifier, MATE, play, seat, startTestServer } from "./helpers.ts";
import { balancesIn, createWorld, fund, jobOf, reportOf, runIn, settleUntil, sit, STAKED, view, wallet, wonBy, type Table, type World } from "./staked.ts";

let world: World;
beforeAll(async () => {
  world = await createWorld({ config: { publicStakedLobbyEnabled: true } });
});
afterAll(() => world.end());
afterEach(async () => {
  world.engine.status = "CLEAR";
  world.relayer.mode = "ok";
  await world.worker.checkHealth();
});

const won = () => wonBy(world);
const balances = (table: Table) => balancesIn(world, table);
const run = (times: number) => runIn(world, times);
/** Until some other connection waits for a row that `holder` has locked. */
const blockedBy = async (holder: Tx): Promise<void> => {
  const { pid } = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!;
  await expect
    // The server's own loop, which looks once a second, may be the first to find the job due.
    .poll(async () => (await world.db.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount, { interval: 10, timeout: 5_000 })
    .toBeGreaterThan(0);
};

describe("the engine's verdict", () => {
  it.each(["CLEAR", "INSUFFICIENT_DATA"] as const)("%s pays the board result", async (status) => {
    world.engine.status = status;
    const game = await won();
    await settleUntil(world, game.matchId, "DONE");
    expect(await reportOf(world, game.matchId)).toMatchObject({ status, decision: "AUTO_CLEAR" });
    expect(balances(game)).toEqual([11n, 9n]);
    const request = world.engine.requests.findLast((r) => r.matchId === game.matchId)!;
    expect(request.moves.map((m) => m.uci).join(" ")).toBe(MATE);
    expect(JSON.stringify(request)).not.toContain(game.creator.session.account);
  });

  it("FAILED twice pays the board result and stops new public staked tables until the engine is back", async () => {
    world.engine.status = "FAILED";
    const game = await won();
    await settleUntil(world, game.matchId, "DONE");
    expect(await reportOf(world, game.matchId)).toMatchObject({ status: "FAILED", decision: "AUTO_CLEAR", attempts: 2 });
    expect(world.engine.requests.filter((r) => r.matchId === game.matchId)).toHaveLength(2);
    expect(balances(game)).toEqual([11n, 9n]);
    const someone = await wallet(world);
    await expect(someone.send("seek.create", { ...STAKED, visibility: "PUBLIC" })).rejects.toThrow("PUBLIC_STAKED_DISABLED");
    await someone.send("seek.create", STAKED);
    await someone.send("seek.cancel", { seekId: someone.last("ack")!.d.seekId });
    world.engine.status = "CLEAR";
    await world.worker.checkHealth();
    await someone.send("seek.create", { ...STAKED, visibility: "PUBLIC" });
  });

  it("takes open public staked tables off the board while the engine is away, and refuses hand-written joins", async () => {
    const [owner, lobby, joiner] = await Promise.all([wallet(world), world.client(), wallet(world)]);
    await lobby.send("lobby.subscribe");
    const { seekId } = await owner.send("seek.create", { ...STAKED, visibility: "PUBLIC" });
    await lobby.on("lobby.seek.upsert", (d) => d.seekId === seekId);
    expect(lobby.last("lobby.snapshot")!.d.publicStakedEnabled).toBe(true);
    world.engine.status = "down";
    await world.worker.checkHealth();
    const from = lobby.mark;
    await world.clock.advance(5_100);
    const gone = (await lobby.on("lobby.snapshot", () => true, from)).d;
    expect([gone.publicStakedEnabled, gone.seeks.some((s) => s.seekId === seekId)]).toEqual([false, false]);
    await expect(joiner.send("seek.join", { seekId })).rejects.toThrow("PUBLIC_STAKED_DISABLED");
    world.engine.status = "CLEAR";
    await world.worker.checkHealth();
    await world.clock.advance(5_100);
    await lobby.on("lobby.snapshot", (d) => d.publicStakedEnabled && d.seeks.some((s) => s.seekId === seekId), from);
    await owner.send("seek.cancel", { seekId });
  });

  it("FLAGGED waits for a person, and an upheld flag gives both players their own stake back", async () => {
    world.engine.status = "FLAGGED";
    const game = await won();
    await settleUntil(world, game.matchId, "HOLD");
    await run(5);
    expect(await jobOf(world, game.matchId)).toMatchObject({ step: "HOLD", outcome: null, settle_sig: null });
    expect(await reviewReport(world.db, game.matchId, "MANUAL_VOID", "engine lines throughout")).toBe(true);
    expect(await reviewReport(world.db, game.matchId, "MANUAL_CLEAR", "changed my mind")).toBe(false);
    await settleUntil(world, game.matchId, "DONE");
    expect(world.chain.matches.get(game.escrowId)!.resolution).toBe("Void");
    expect(balances(game)).toEqual([10n, 10n]);
    // The hash of what happened on the board stays, and so does its result.
    expect(await view(game.creator, game.matchId)).toMatchObject({ end: { result: 1 }, escrow: { settlement: { outcome: "Void" } } });
  });

  it("FLAGGED and cleared pays the board result", async () => {
    world.engine.status = "FLAGGED";
    const game = await won();
    await settleUntil(world, game.matchId, "HOLD");
    await run(2);
    expect(await reviewReport(world.db, game.matchId, "MANUAL_CLEAR", "a well-known line")).toBe(true);
    await settleUntil(world, game.matchId, "DONE");
    expect(balances(game)).toEqual([11n, 9n]);
  });

  it("FLAGGED with no review is void at the cutoff, and not a block sooner", async () => {
    world.engine.status = "FLAGGED";
    const game = await won();
    await settleUntil(world, game.matchId, "HOLD");
    await run(2);
    const cutoff = BigInt((await jobOf(world, game.matchId)).review_cutoff);
    expect(world.chain.matches.get(game.escrowId)!.settlementDeadline - cutoff).toBe(2_160n);
    world.chain.height = cutoff - 2n;
    await world.worker.settleDue();
    expect(await jobOf(world, game.matchId)).toMatchObject({ step: "HOLD" });
    await settleUntil(world, game.matchId, "DONE");
    expect(await reportOf(world, game.matchId)).toMatchObject({ status: "FLAGGED", decision: "TIMEOUT_VOID" });
    expect(balances(game)).toEqual([10n, 10n]);
  });

  it("never arrives: the board result stands at the cutoff", async () => {
    const game = await won();
    // Another worker took the check and died with it. Counted as one attempt more here and below, so that the answer to a
    // check which the server's own loop has begun already comes too late.
    await world.db.query("UPDATE anticheat_reports SET status = 'RUNNING', attempts = attempts + 1, lease_until = now() + interval '1 day' WHERE match_id = $1", [game.matchId]);
    await settleUntil(world, game.matchId, "HOLD");
    await run(3);
    expect((await jobOf(world, game.matchId)).step).toBe("HOLD");
    world.chain.height = BigInt((await jobOf(world, game.matchId)).review_cutoff);
    await settleUntil(world, game.matchId, "DONE");
    expect(await reportOf(world, game.matchId)).toMatchObject({ status: "FAILED", decision: "AUTO_CLEAR" });
    expect(balances(game)).toEqual([11n, 9n]);
  });

  it("arrives as a flag in the very moment of the cutoff, and that still voids the game", async () => {
    const game = await won();
    await world.db.query("UPDATE anticheat_reports SET status = 'RUNNING', attempts = attempts + 1, lease_until = now() + interval '1 day' WHERE match_id = $1", [game.matchId]);
    await settleUntil(world, game.matchId, "HOLD");
    // The engine's answer is on its way into the database while the worker looks at the report for the last time.
    const late = await world.db.connect();
    await late.query("BEGIN");
    await late.query("UPDATE anticheat_reports SET status = 'FLAGGED', lease_until = NULL WHERE match_id = $1 AND status = 'RUNNING'", [game.matchId]);
    world.chain.height = BigInt((await jobOf(world, game.matchId)).review_cutoff);
    const deciding = world.worker.settleDue();
    await blockedBy(late);
    await late.query("COMMIT");
    late.release();
    await deciding;
    await settleUntil(world, game.matchId, "DONE");
    expect(await reportOf(world, game.matchId)).toMatchObject({ status: "FLAGGED", decision: "TIMEOUT_VOID" });
    expect((await jobOf(world, game.matchId)).outcome).toBe(4);
    expect(balances(game)).toEqual([10n, 10n]);
  });

  it("arrives as a flag before the cutoff, and then a person still has the time to look", async () => {
    const game = await won();
    await world.db.query("UPDATE anticheat_reports SET status = 'RUNNING', attempts = attempts + 1, lease_until = now() + interval '1 day' WHERE match_id = $1", [game.matchId]);
    await settleUntil(world, game.matchId, "HOLD");
    await world.db.query("UPDATE anticheat_reports SET status = 'FLAGGED' WHERE match_id = $1", [game.matchId]);
    await run(4);
    expect(await jobOf(world, game.matchId)).toMatchObject({ step: "HOLD", outcome: null });
    expect(await reviewReport(world.db, game.matchId, "MANUAL_CLEAR", "just good")).toBe(true);
    await settleUntil(world, game.matchId, "DONE");
    expect(balances(game)).toEqual([11n, 9n]);
  });

  it("takes a crashed worker's check over once its lease is out", async () => {
    const game = await won();
    await world.db.query("UPDATE anticheat_reports SET status = 'RUNNING', attempts = 1, lease_until = now() - interval '1 s' WHERE match_id = $1", [game.matchId]);
    await settleUntil(world, game.matchId, "DONE");
    expect(await reportOf(world, game.matchId)).toMatchObject({ status: "CLEAR", attempts: 2 });
  });

  it("keeps the production hold at a minute and polls settlement every two seconds", () => {
    expect(DEFAULT_TIMING.holdMs).toBe(60_000);
    expect(DEFAULT_TIMING.pollMs).toBe(2_000);
  });
});

describe("a decision", () => {
  type Status = "RUNNING" | "FLAGGED" | "CLEAR";
  /** A game whose job is held by this test alone, with the report in `status`. */
  async function held(status: Status) {
    const game = await won();
    await world.db.query("UPDATE anticheat_reports SET status = 'RUNNING', attempts = attempts + 1, lease_until = now() + interval '1 day' WHERE match_id = $1", [game.matchId]);
    await settleUntil(world, game.matchId, "HOLD");
    let job: JobRow | undefined;
    await expect
      .poll(async () => {
        const { rows } = await world.db.query<JobRow>(
          `UPDATE settlement_jobs SET lease_until = date_trunc('milliseconds', now() + interval '1 h')
            WHERE match_id = $1 AND (lease_until IS NULL OR lease_until < now()) RETURNING *`,
          [game.matchId]
        );
        return (job = rows[0]);
      })
      .toBeDefined();
    // Only now, because the server's own loop would settle a game that is clear as soon as it sees one.
    await world.db.query("UPDATE anticheat_reports SET status = $2 WHERE match_id = $1", [game.matchId, status]);
    return { game, job: job!, free: () => world.db.query("UPDATE settlement_jobs SET lease_until = NULL WHERE match_id = $1", [game.matchId]) };
  }
  const untouched = async (matchId: string, status: Status) => {
    expect(await reportOf(world, matchId)).toMatchObject({ status, decision: null, decided_at: null });
    expect(await jobOf(world, matchId)).toMatchObject({ step: "HOLD", outcome: null });
  };

  it("changes nothing for a worker whose lease ran out, and the next one settles the game", async () => {
    const { game, job, free } = await held("RUNNING");
    let asked = 0;
    const judge = (): Verdict => (asked++, { outcome: 1, decision: "AUTO_CLEAR", failed: true });
    const stale = { ...job, lease_until: new Date(job.lease_until!.getTime() - 1_000) };
    expect(await decideJob(world.db, stale, judge)).toBe(false);
    expect(asked).toBe(0);
    await untouched(game.matchId, "RUNNING");
    await free();
    world.chain.height = BigInt(job.review_cutoff);
    await settleUntil(world, game.matchId, "DONE");
    expect(balances(game)).toEqual([11n, 9n]);
  });

  it("is stored as a whole or not at all", async () => {
    const { game, job, free } = await held("RUNNING");
    // The lease disappears between the decision and the job, which only a mistake could do.
    const judge = (): Verdict => ({ outcome: 1, decision: "AUTO_CLEAR", failed: true });
    await world.db.query(
      `CREATE FUNCTION lose_lease() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN UPDATE settlement_jobs SET lease_until = now() WHERE match_id = NEW.match_id; RETURN NEW; END $$;
       CREATE TRIGGER lose_lease AFTER UPDATE OF decision ON anticheat_reports FOR EACH ROW EXECUTE FUNCTION lose_lease()`
    );
    try {
      await expect(decideJob(world.db, job, judge)).rejects.toThrow(/lease was lost/);
    } finally {
      await world.db.query("DROP TRIGGER lose_lease ON anticheat_reports; DROP FUNCTION lose_lease()");
    }
    await untouched(game.matchId, "RUNNING");
    await free();
  });

  it("can't clear a flagged game by itself, or void one without a flag, even if the judge says so", async () => {
    for (const [status, verdict] of [
      ["FLAGGED", { outcome: 1, decision: "AUTO_CLEAR" }],
      ["FLAGGED", { outcome: 1, decision: "AUTO_CLEAR", failed: true }],
      ["CLEAR", { outcome: 4, decision: "TIMEOUT_VOID" }],
    ] as const) {
      const { game, job, free } = await held(status);
      const seen: unknown[] = [];
      await expect(decideJob(world.db, job, (report) => (seen.push(report?.status), verdict))).rejects.toThrow(/match/);
      expect(seen).toEqual([status]);
      await untouched(game.matchId, status);
      await free();
    }
  });

  it("can't be changed by a review that comes too late", async () => {
    const { game, job, free } = await held("FLAGGED");
    // Decided a moment ago, and not committed yet. The review waits, and then it is too late.
    const deciding = await world.db.connect();
    await deciding.query("BEGIN");
    await deciding.query("UPDATE settlement_jobs SET step = 'SIGN_SETTLE', outcome = 4, lease_until = now() + interval '1 h' WHERE match_id = $1", [game.matchId]);
    const review = reviewReport(world.db, game.matchId, "MANUAL_CLEAR", "too late");
    await blockedBy(deciding);
    await deciding.query("COMMIT");
    deciding.release();
    expect(await review).toBe(false);
    expect((await reportOf(world, game.matchId)).decision).toBeNull();
    // And after the whole thing is over.
    await free();
    await settleUntil(world, game.matchId, "DONE");
    expect(await reviewReport(world.db, game.matchId, "MANUAL_CLEAR", "far too late")).toBe(false);
    expect(balances(game)).toEqual([10n, 10n]);
    expect(job.outcome).toBeNull();
  });

  it("goes to the review that was stored just before the cutoff", async () => {
    const { game, job, free } = await held("FLAGGED");
    expect(await reviewReport(world.db, game.matchId, "MANUAL_CLEAR", "at the last moment")).toBe(true);
    world.chain.height = BigInt(job.review_cutoff);
    await free();
    await settleUntil(world, game.matchId, "DONE");
    expect(await reportOf(world, game.matchId)).toMatchObject({ status: "FLAGGED", decision: "MANUAL_CLEAR" });
    expect(balances(game)).toEqual([11n, 9n]);
  });
});

describe("a review and its cutoff at block 500", () => {
  let low: World;
  beforeAll(async () => {
    low = await createWorld();
    low.engine.status = "FLAGGED";
  });
  afterAll(() => low.end());

  /** A flagged game in `HOLD`, on a chain that is still below block 500. */
  const flagged = async () => {
    low.chain.height = 100n;
    const game = await wonBy(low);
    await settleUntil(low, game.matchId, "HOLD");
    await runIn(low, 2);
    await low.db.query("UPDATE settlement_jobs SET review_cutoff = 500 WHERE match_id = $1", [game.matchId]);
    expect(low.chain.height).toBeLessThan(450n);
    return game;
  };

  it("comes too late one block after it, even if the worker hasn't been there yet, and the game is void", async () => {
    const game = await flagged();
    low.chain.height = 501n;
    for (const height of [501n, 500n]) {
      expect(await reviewReport(low.db, game.matchId, "MANUAL_CLEAR", "too late", height)).toBe(false);
      expect(await reviewReport(low.db, game.matchId, "MANUAL_VOID", "too late", height)).toBe(false);
    }
    expect(await reportOf(low, game.matchId)).toMatchObject({ status: "FLAGGED", decision: null, review_note: null, decided_at: null });
    await settleUntil(low, game.matchId, "DONE");
    expect(await reportOf(low, game.matchId)).toMatchObject({ decision: "TIMEOUT_VOID" });
    expect((await jobOf(low, game.matchId)).outcome).toBe(4);
    expect(balancesIn(low, game)).toEqual([10n, 10n]);
  });

  it("counts one block before it, and pays the winner on the board", async () => {
    const game = await flagged();
    low.chain.height = 499n;
    expect(await reviewReport(low.db, game.matchId, "MANUAL_CLEAR", "a known line", 499n)).toBe(true);
    // The cutoff passes before the worker looks again. The decision was in time, so it stands.
    low.chain.height = 505n;
    await settleUntil(low, game.matchId, "DONE");
    expect(await reportOf(low, game.matchId)).toMatchObject({ decision: "MANUAL_CLEAR", review_note: "a known line" });
    expect(balancesIn(low, game)).toEqual([11n, 9n]);
  });

  it("is checked by `pnpm review` against the node, and nothing is stored if that doesn't answer", async () => {
    const game = await flagged();
    let height: number | null = 500;
    const node = createServer((request, reply) => {
      const info = request.url === "/on/node/info";
      if (height === null) return void reply.writeHead(503).end();
      reply.end(JSON.stringify(info ? { chain_id: 2, version: "1.7.5", vm_config: {} } : { lastBlockPair: { json: { last_block: [height, "aa"], last_finalized_block: [height - 1, "bb"] } } }));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => node.once("listening", resolve));
    const review = (env: Record<string, string>) =>
      new Promise<{ code: number; out: string }>((resolve) => {
        const args = [fileURLToPath(new URL("../src/review.ts", import.meta.url)), game.matchId, "clear", "a known line"];
        const url = `${DATABASE_URL}?options=${encodeURIComponent(`-c search_path=${low.schema.schema}`)}`;
        const { NODE_URL: _, ...rest } = process.env;
        execFile(process.execPath, args, { env: { ...rest, DATABASE_URL: url, ...env } }, (error, stdout, stderr) =>
          resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr })
        );
      });
    const env = { NODE_URL: `http://127.0.0.1:${(node.address() as AddressInfo).port}` };
    try {
      expect(await review(env)).toEqual({ code: 1, out: expect.stringMatching(/isn't SIGN_VERIFY, SUBMIT_VERIFY or HOLD, or its review cutoff has passed/) });
      height = null;
      expect(await review(env)).toEqual({ code: 1, out: expect.stringMatching(/nothing changed: the node can't say how high the chain is/) });
      expect((await reportOf(low, game.matchId)).decision).toBeNull();
      height = 499;
      expect(await review(env)).toMatchObject({ code: 0, out: expect.stringMatching(/stored: clear/) });
      expect(await reportOf(low, game.matchId)).toMatchObject({ decision: "MANUAL_CLEAR", review_note: "a known line" });
    } finally {
      node.close();
    }
  });
});

describe("reports from users", () => {
  it("count once per player and game, only from its players, and change no result", async () => {
    const game = await won();
    const report = (client = game.opponent) => client.http("POST", `/api/matches/${game.matchId}/report`);
    expect((await report()).body).toEqual({ counted: true });
    for (let i = 0; i < 5; i++) expect((await report()).body).toEqual({ counted: false });
    expect((await report(game.creator)).body).toEqual({ counted: true });
    expect((await report(await world.client())).status).toBe(403);
    // Even hundreds of them, put there by hand.
    await world.db.query("UPDATE anticheat_reports SET user_reports = user_reports + 500 WHERE match_id = $1", [game.matchId]);
    expect(await reviewReport(world.db, game.matchId, "MANUAL_VOID", "so many reports")).toBe(false);
    await settleUntil(world, game.matchId, "DONE");
    expect(await reportOf(world, game.matchId)).toMatchObject({ user_reports: 502, status: "CLEAR", decision: "AUTO_CLEAR" });
    expect(balances(game)).toEqual([11n, 9n]);
  });

  it("are refused while a game is running", async () => {
    const table = await sit(world);
    await fund(world, table);
    expect((await table.creator.http("POST", `/api/matches/${table.matchId}/report`)).status).toBe(409);
    await table.creator.send("match.resign", { matchId: table.matchId });
  });

  it("don't make the engine check of a casual game matter", async () => {
    world.engine.status = "FLAGGED";
    const { white, black, matchId } = await seat(world);
    await play(white, black, matchId, MATE);
    await white.on("match.state", (d) => d.end !== null);
    await expect.poll(async () => (await world.worker.analyzeNext(), (await reportOf(world, matchId)).status)).toBe("FLAGGED");
    expect(await jobOf(world, matchId)).toBeUndefined();
    expect((await view(white, matchId)).end).toMatchObject({ result: 1 });
  });
});

describe("a server that has just started", () => {
  it("doesn't call the engine or the signer healthy before it has asked them", async () => {
    const other = await createSchema();
    const { chain, signer, relayer } = world;
    let answer = (): void => {};
    const engine = new FakeEngine();
    engine.busy = new Promise((resolve) => (answer = resolve));
    const config = { publicStakedLobbyEnabled: true };
    const server = await startTestServer(other.schema, config, { verifySignature: fakeVerifier, engine, staked: { chain, signer, relayer } });
    try {
      const client = await server.client();
      const health = async () => (await client.http("GET", "/healthz")).body;
      const lobby = async () => {
        const from = client.mark;
        await client.send("lobby.subscribe");
        return (await client.on("lobby.snapshot", () => true, from)).d.publicStakedEnabled;
      };
      expect([server.worker.fitForPublicStakes, await lobby()]).toEqual([false, false]);
      expect(await health()).toMatchObject({ ok: false, engine: "starting" });
      answer();
      await expect.poll(() => server.worker.fitForPublicStakes).toBe(true);
      expect(await health()).toMatchObject({ ok: true, engine: "ok", signer: "ok" });
      expect(await lobby()).toBe(true);
    } finally {
      await server.stop();
      await other.drop();
    }
  });

  it("tells people who are already in the lobby when it changes its mind between two sweeps", async () => {
    const [first, second] = [await world.client(), await world.client()];
    await first.send("lobby.subscribe");
    expect((await first.on("lobby.snapshot")).d.publicStakedEnabled).toBe(true);
    world.engine.status = "down";
    await world.worker.checkHealth();
    // The next one to look is what brings it up.
    await second.send("lobby.subscribe");
    await first.on("lobby.snapshot", (d) => !d.publicStakedEnabled);
    expect(second.log.filter((m) => m.t === "lobby.snapshot")).toHaveLength(1);
  });
});

describe("the signer", () => {
  it("signs nothing more while its journal has forgotten decisions", async () => {
    const game = await won();
    const journal = new Map(world.signer.journal);
    world.signer.journal = new Map([...journal].slice(0, 1));
    const asked = world.signer.requests;
    await run(4);
    expect(world.signer.requests).toBe(asked);
    expect(await jobOf(world, game.matchId)).toMatchObject({ step: "SIGN_VERIFY", verify_sig: null, last_error: expect.stringMatching(/journal has 1 entries/) });
    // Anyone can read this, so it says that something is wrong and not what.
    const health = (await game.creator.http("GET", "/healthz")).body;
    const relayer = { enabled: true, callsToday: expect.any(Number), callsPerDay: 200 };
    expect(health).toEqual({ ok: false, database: "ok", engine: "ok", signer: "unhealthy", node: "ok", relayer });
    await expect((await wallet(world)).send("seek.create", { ...STAKED, visibility: "PUBLIC" })).rejects.toThrow("PUBLIC_STAKED_DISABLED");
    // Put right by hand, it goes on by itself.
    world.signer.journal = journal;
    await settleUntil(world, game.matchId, "DONE");
    expect(balances(game)).toEqual([11n, 9n]);
  });

  const refusing = async (test: () => Promise<void>) => {
    try {
      await test();
    } finally {
      Object.assign(world.signer, { role: "signer", refusal: null });
      await world.worker.checkHealth();
    }
    expect(world.worker.fitForPublicStakes).toBe(true);
  };
  const healthOf = async () => (await (await world.client()).http("GET", "/healthz")).body;

  it("isn't healthy with a token that may only ask how it is, and no signature is asked for with that", () =>
    refusing(async () => {
      expect(world.worker.fitForPublicStakes).toBe(true);
      world.signer.role = "status";
      await world.worker.checkHealth();
      expect(world.worker.fitForPublicStakes).toBe(false);
      expect(await healthOf()).toMatchObject({ ok: false, signer: "unhealthy" });
      await expect((await wallet(world)).send("seek.create", { ...STAKED, visibility: "PUBLIC" })).rejects.toThrow("PUBLIC_STAKED_DISABLED");
      const game = await won();
      const asked = world.signer.requests;
      await run(3);
      expect(world.signer.requests).toBe(asked);
      expect(await jobOf(world, game.matchId)).toMatchObject({ step: "SIGN_VERIFY", last_error: "signer token is status-only and cannot sign" });
      world.signer.role = "signer";
      await settleUntil(world, game.matchId, "DONE");
    }));

  it.each([
    ["/v1/verify", "SIGN_VERIFY"],
    ["/v1/settle", "SIGN_SETTLE"],
  ] as const)("is unhealthy the moment %s answers 401", (_, step) =>
    refusing(async () => {
      const game = await won();
      if (step === "SIGN_SETTLE") {
        world.engine.status = "FLAGGED";
        await settleUntil(world, game.matchId, "HOLD");
        await run(2);
        await reviewReport(world.db, game.matchId, "MANUAL_CLEAR", "fine");
      }
      await world.worker.checkHealth();
      world.engine.status = "CLEAR";
      expect(world.worker.fitForPublicStakes).toBe(true);
      world.signer.refusal = new SignerError(401);
      // A signer that is too old to say what the token may do. Asking for its status works, as before.
      world.signer.role = undefined;
      await expect.poll(async () => (await world.worker.settleDue(), (await jobOf(world, game.matchId)).last_error)).toBe("the signer answered 401");
      expect((await jobOf(world, game.matchId)).step).toBe(step);
      expect(world.worker.fitForPublicStakes).toBe(false);
      expect(await healthOf()).toMatchObject({ ok: false, signer: "unhealthy" });
      // The next health check gets a good answer from the same signer, and that proves nothing about signing.
      await world.worker.checkHealth();
      expect(world.worker.fitForPublicStakes).toBe(false);
      // A signature does.
      world.signer.refusal = null;
      await settleUntil(world, game.matchId, "DONE");
      await world.worker.checkHealth();
      expect(world.worker.fitForPublicStakes).toBe(true);
    })
  );

  it("is only ever asked for the board result or a void", async () => {
    for (const { outcome } of world.signer.journal.values()) expect(["WhiteWin", "BlackWin", "Void", "Draw", null]).toContain(outcome);
    const { rows } = await world.db.query("SELECT m.result, j.outcome FROM settlement_jobs j JOIN matches m ON m.id = j.match_id WHERE j.outcome IS NOT NULL");
    expect(rows.length).toBeGreaterThan(5);
    for (const { result, outcome } of rows) expect([result, 4]).toContain(outcome);
  });

  it("releases the settlement lease on shutdown even if a chain read never answers", async () => {
    const other = await createWorld();
    try {
      const game = await wonBy(other);
      let reading = false;
      other.chain.tip = () => {
        reading = true;
        return new Promise(() => {});
      };
      await other.clock.advance(1_100);
      await expect.poll(() => reading).toBe(true);
      await other.stop();
      const { rows } = await other.schema.admin.query("SELECT lease_until FROM settlement_jobs WHERE match_id = $1", [game.matchId]);
      expect(rows).toEqual([{ lease_until: null }]);
    } finally {
      await other.end();
    }
  }, 8_000);

  it("drains an in-flight broadcast and persists the nonce before exiting after fencing", async () => {
    let exited = false;
    const shutdown = new AbortController();
    const other = await createWorld({ shutdown, onFenced: () => { exited = true; } });
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => (release = resolve));
    let hash: string | undefined;
    const submit = other.relayer.submit;
    other.relayer.submit = async (...args) => {
      const sent = await submit(...args);
      hash = sent.txHash;
      await delayed;
      return sent;
    };
    try {
      const game = await wonBy(other);
      await other.clock.advance(1_100);
      await expect.poll(() => hash).toBeDefined();
      await takeOver(other.db);
      await other.clock.advance(5_100);
      await expect.poll(() => shutdown.signal.aborted).toBe(true);
      await other.clock.advance(1_500);
      expect(exited).toBe(false);
      const drain = other.stop();
      expect(other.stop()).toBe(drain);
      release();
      await drain;
      expect(exited).toBe(true);
      expect(other.db.ended).toBe(true);
      const { rows } = await other.schema.admin.query("SELECT encode(tx_hash, 'hex') AS hash, nonce FROM relayer_submissions WHERE match_id = $1", [game.matchId]);
      expect(rows).toEqual([{ hash, nonce: "1" }]);
    } finally {
      release();
      await other.end();
    }
  }, 30_000);

  it("releases analysis attempts and settlement leases cleanly when interrupted by shutdown", async () => {
    const other = await createWorld();
    try {
      let releaseEngine = (): void => {};
      let releaseSigner = (): void => {};
      let engineStarted = false;
      let signerStarted = false;
      other.engine.analyze = () => {
        engineStarted = true;
        return new Promise((_, reject) => {
          releaseEngine = () => reject(new Error("aborted"));
        });
      };
      other.signer.verify = () => {
        signerStarted = true;
        return new Promise((_, reject) => {
          releaseSigner = () => reject(new Error("aborted"));
        });
      };
      const game = await wonBy(other);
      // Let the server's own background loops lease both jobs so `other.stop()` drains them before `db.end()`.
      await other.clock.advance(1_100);
      await expect.poll(() => engineStarted && signerStarted).toBe(true);
      const stopping = other.stop();
      releaseEngine();
      releaseSigner();
      await stopping;

      const report = (
        await other.schema.admin.query<{ status: string; attempts: number; lease_until: Date | null }>(
          "SELECT status, attempts, lease_until FROM anticheat_reports WHERE match_id = $1",
          [game.matchId]
        )
      ).rows[0]!;
      expect(report).toEqual({ status: "QUEUED", attempts: 0, lease_until: null });
      const job = (
        await other.schema.admin.query<{ lease_until: Date | null }>("SELECT lease_until FROM settlement_jobs WHERE match_id = $1", [game.matchId])
      ).rows[0]!;
      expect(job.lease_until).toBeNull();
    } finally {
      await other.schema.drop();
    }
  }, 30_000);
});
