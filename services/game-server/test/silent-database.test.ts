/** A database that takes a statement and never answers, as one behind a broken network does. Its limit runs in real time. */
import { TERMINATION as T } from "@duskchess/game-record";
import { expect, it } from "vitest";
import { createSchema, play, seat, startTestServer } from "./helpers.ts";

it("counts as gone once the heartbeat has waited 5 s, and the games go on when it answers", { timeout: 40_000 }, async () => {
  const schema = await createSchema();
  const server = await startTestServer(schema.schema);
  try {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    // Nothing fails here. The heartbeat's row is locked, so that statement just hangs.
    const lock = schema.admin;
    await lock.query("BEGIN");
    await lock.query("SELECT 1 FROM server_heartbeat FOR UPDATE");
    await server.clock.advance(5_100);
    const { d } = await white.find((m) => m.t === "match.state" && m.d.pausedByServer, 0, 12_000).then((m) => m as Extract<typeof m, { t: "match.state" }>);
    expect(d).toMatchObject({ phase: "LIVE", end: null, clocks: { running: null } });
    await lock.query("COMMIT");
    const from = black.mark;
    await server.clock.advance(5_200);
    await black.on("match.state", (s) => !s.pausedByServer, from);
    await play(white, black, matchId, "g1f3", 3);
    await black.send("match.resign", { matchId });
    expect((await white.on("match.state", (s) => s.end !== null)).d.end!.termination).toBe(T.RESIGNATION);
  } finally {
    await server.stop();
    await schema.drop();
  }
});
