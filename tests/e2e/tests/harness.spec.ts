/** The harness itself: what a failed test leaves behind, and a stand-in that has to refuse what the real one refuses. */
import { encodeRecord, RESULT, STANDARD_FEN, TERMINATION, type GameRecord } from "@duskchess/game-record";
import { expect, test } from "@playwright/test";
import pg from "pg";
import { DATABASE_URL } from "../../../services/game-server/test/database-url.ts";
import { realDriver } from "../../../packages/escrow-client/test/chain.ts";
import { ALICE, BOB, CONTRACT_ID, STAKE } from "../harness/accounts.ts";
import { Chain } from "../harness/chain.ts";
import { Database } from "../harness/database.ts";
import { freePort } from "../harness/http.ts";
import { SIGNER_TOKEN, SignerServer } from "../harness/referee.ts";

test("a lock that a failed test never released doesn't outlive it", async () => {
  const db = new Database();
  await db.open();
  const url = { connectionString: DATABASE_URL, options: `-c search_path=${db.schema}` };
  const [server, outside] = [new pg.Client(url), new pg.Client({ connectionString: DATABASE_URL })];
  server.on("error", () => {});
  await Promise.all([server.connect(), outside.connect()]);
  try {
    await db.rows("CREATE TABLE things (id int PRIMARY KEY, n int NOT NULL)");
    await db.rows("INSERT INTO things VALUES (1, 0), (2, 0), (3, 0)");
    const released = await db.hold("SELECT id FROM things WHERE id = 1 FOR UPDATE", []);
    await released.release();
    // Nobody releases these two. The first has a statement waiting for it, and the second lost its connection.
    const held = await db.hold("SELECT id FROM things WHERE id = 2 FOR UPDATE", []);
    const cut = await db.hold("SELECT id FROM things WHERE id = 3 FOR UPDATE", []);
    const waits = server.query("UPDATE things SET n = 1 WHERE id = 2").then(() => "done", () => "ended");
    await expect.poll(async () => (await held.waiting()).length, { intervals: [20] }).toBe(1);
    await outside.query("SELECT pg_terminate_backend($1)", [cut.pid]);
    await expect(db.hold("SELECT id FROM things WHERE id = 9 FOR UPDATE", [])).rejects.toThrow("nothing to lock");

    const began = Date.now();
    await db.close();
    expect(Date.now() - began).toBeLessThan(8_000);
    expect(await waits).toBe("done");
    // Again changes nothing, and nothing of this test is left in the database.
    await Promise.all([held.release(), cut.release(), released.release()]);
    expect((await outside.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [db.schema])).rowCount).toBe(0);
    expect(
      (
        await outside.query("SELECT 1 FROM pg_stat_activity WHERE pid = ANY($1::int[]) AND state LIKE 'idle in transaction%'", [
          [released.pid, held.pid, cut.pid],
        ])
      ).rowCount
    ).toBe(0);
  } finally {
    await db.close();
    await Promise.all([server.end(), outside.end()]);
  }
});

test("the stand-in signer settles only the game that the chain has committed to", async () => {
  const chain = new Chain(await realDriver("phase1"));
  const signer = new SignerServer(chain);
  await signer.start(await freePort());
  const matchId = "11".repeat(32);
  const record: GameRecord = {
    chainId: 2,
    contractId: CONTRACT_ID,
    matchId,
    serverMatchId: "00112233-4455-6677-8899-aabbccddeeff",
    variant: 0,
    startFen: STANDARD_FEN,
    baseMs: 180_000,
    incrementMs: 0,
    startedAtMs: 1_798_761_600_000,
    result: RESULT.BlackWin,
    termination: TERMINATION.RESIGNATION,
    tailMs: 5_000,
    plies: [],
  };
  const settle = async (played: GameRecord) => {
    const body = JSON.stringify({ matchId, record: Buffer.from(encodeRecord(played)).toString("base64"), outcome: "BlackWin" });
    const reply = await fetch(`${signer.url}/v1/settle`, { method: "POST", headers: { authorization: `Bearer ${SIGNER_TOKEN}` }, body });
    return { status: reply.status, ...((await reply.json()) as { gameHash?: string; error?: string }) };
  };
  try {
    const match = {
      white: ALICE,
      black: BOB,
      creatorSide: "White",
      state: "Verification",
      resolution: "Pending",
      stakeLux: STAKE,
      whiteLux: STAKE,
      blackLux: STAKE,
      createdAt: 9_900n,
      joinDeadline: 10_260n,
      fundedAt: 9_950n,
      settlementDeadline: 12_650n,
      verificationAt: 9_990n,
      gameHash: "ab".repeat(32),
    } as const;
    // The journal is empty, so only the chain can say that another game was committed.
    chain.matches.set(matchId, { ...match });
    expect(await settle(record)).toEqual({ status: 500, error: "verification game_hash mismatch" });
    expect(signer.journal.size).toBe(0);
    chain.matches.set(matchId, { ...match, state: "Funded" });
    const { gameHash } = await settle(record);
    signer.journal.clear();
    chain.matches.set(matchId, { ...match, gameHash: gameHash! });
    expect(await settle(record)).toMatchObject({ status: 200, gameHash });
    expect(await settle({ ...record, tailMs: 5_001 })).toMatchObject({ status: 500, error: "verification game_hash mismatch" });
  } finally {
    await signer.close();
  }
});
