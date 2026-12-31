/** Casual games over real sockets: moves, clocks, draws and people who leave. */
import { hashRecordHex, TERMINATION as T, verifyRecordReplay } from "@duskchess/game-record";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSchema, MATE, play, seat, startTestServer, type Client, type TestServer } from "./helpers.ts";

let schema: Awaited<ReturnType<typeof createSchema>>;
let server: TestServer;
beforeAll(async () => {
  schema = await createSchema();
  server = await startTestServer(schema.schema);
});
afterAll(async () => {
  await server.stop();
  await schema.drop();
});

const over = (client: Client, matchId: string) => client.on("match.state", (d) => d.matchId === matchId && d.end !== null).then((m) => m.d);
const state = async (client: Client, matchId: string) => {
  const from = client.mark;
  await client.send("match.state", { matchId });
  return (await client.on("match.state", (d) => d.matchId === matchId, from)).d;
};
/** What the server stored has to pass the check a browser runs. */
async function expectRecord(client: Client, matchId: string, end: { result: number; termination: number }) {
  const { status, body } = await client.http("GET", `/api/matches/${matchId}/record`);
  expect(status).toBe(200);
  const bytes = Buffer.from(body.record, "base64");
  expect(hashRecordHex(bytes)).toBe(body.gameHash);
  const replay = verifyRecordReplay(bytes);
  expect(replay).toMatchObject({ ok: true, record: { ...end, chainId: 0, serverMatchId: matchId } });
  return { body, record: replay.ok ? replay.record : null! };
}

describe("a game", () => {
  it("runs from an open table to checkmate, with the same hash on both sides", async () => {
    const { white, black, matchId } = await seat(server);
    expect(white.last("match.state")!.d).toMatchObject({ you: "white", phase: "LIVE", time: "3+0", kind: "CASUAL", escrow: null, opponentOnline: true });
    expect(black.last("match.state")!.d).toMatchObject({ you: "black", clocks: { white: 180_000, black: 180_000, running: null } });
    await play(white, black, matchId, MATE);

    const [w, b] = await Promise.all([over(white, matchId), over(black, matchId)]);
    expect(w.end).toMatchObject({ result: 1, termination: T.CHECKMATE });
    expect(b.end).toEqual(w.end);
    expect(w.moves.map((m) => m.san)).toEqual(["e4", "e5", "Qh5", "Nc6", "Bc4", "Nf6", "Qxf7#"]);
    expect(white.log.filter((m) => m.t === "match.move").map((m) => m.d.clocks.running)).toEqual([null, "white", "black", "white", "black", "white", null]);

    const { body, record } = await expectRecord(white, matchId, { result: 1, termination: T.CHECKMATE });
    expect(body.gameHash).toBe(w.end!.gameHash);
    expect(record.plies.map((p) => p.elapsedMs)).toEqual(w.moves.map((m) => m.elapsedMs));
    expect(body.pgn).toContain(`[White "${w.white}"]`);
    expect(body.pgn).toMatch(/4\. Qxf7#\s\{ \[%clk /);
    // Both are free again at once.
    await black.send("seek.create", { kind: "CASUAL", visibility: "PRIVATE", time: "1+0", side: "random", stakeLux: "0" });
  });

  it("numbers every message of a match without a gap, on each socket", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    await state(white, matchId);
    await white.send("match.resign", { matchId });
    await over(black, matchId);
    for (const client of [white, black]) {
      const seqs = client.log.flatMap((m) => (m.t.startsWith("match.") && "seq" in m ? [m.seq] : []));
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    }
  });

  it("adds the increment at 2+1 and charges real time", async () => {
    const { white, black, matchId } = await seat(server, { time: "2+1" });
    await play(white, black, matchId, "e2e4 e7e5");
    await server.clock.advance(10_000);
    await white.move(matchId, 3, "g1f3");
    const { d } = await black.on("match.move", (m) => m.ply === 3);
    expect(d.elapsedMs).toBeGreaterThanOrEqual(10_000);
    expect(d.elapsedMs).toBeLessThan(11_000);
    expect(d.clocks).toEqual({ white: 120_000 - d.elapsedMs + 1_000, black: 120_000, running: "black" });
    await server.clock.advance(5_000);
    const view = await state(white, matchId);
    expect(view.clocks.black).toBeLessThanOrEqual(115_000);
    expect(view.clocks.black).toBeGreaterThan(114_000);
    expect(view.clocks.white).toBe(d.clocks.white);
    await white.send("match.resign", { matchId });
  });

  it("refuses bad moves and leaves the position and the clock alone", async () => {
    const { white, black, matchId } = await seat(server);
    const stranger = await server.client();
    await expect(black.move(matchId, 1, "e7e5")).rejects.toThrow("NOT_YOUR_TURN");
    await expect(white.move(matchId, 1, "e2e5")).rejects.toThrow("ILLEGAL_MOVE");
    await expect(white.move(matchId, 1, "e2e4q")).rejects.toThrow("ILLEGAL_MOVE");
    await expect(white.move(matchId, 2, "e2e4")).rejects.toThrow("STALE_PLY");
    await expect(stranger.move(matchId, 1, "e2e4")).rejects.toThrow("NOT_YOURS");
    await expect(white.move(randomUUID(), 1, "e2e4")).rejects.toThrow("NOT_FOUND");
    for (const t of ["match.state", "match.resign"]) await expect(stranger.send(t, { matchId })).rejects.toThrow("NOT_YOURS");
    await expect(stranger.send("match.draw_offer", { matchId, action: "offer" })).rejects.toThrow("NOT_YOURS");

    await play(white, black, matchId, "e2e4 e7e5 g1f3");
    const before = (await state(black, matchId)).clocks;
    await expect(black.move(matchId, 4, "e5e4")).rejects.toThrow("ILLEGAL_MOVE");
    await expect(white.move(matchId, 4, "f3e5")).rejects.toThrow("NOT_YOUR_TURN");
    const after = await state(black, matchId);
    expect(after).toMatchObject({ ply: 3, clocks: { white: before.white, running: "black" } });
    expect(before.black - after.clocks.black).toBeLessThan(500);
    await black.send("match.resign", { matchId });
  });

  it("counts a move once however often it is sent, even after the game", async () => {
    const { white, black, matchId } = await seat(server);
    const id = randomUUID();
    const first = await white.move(matchId, 1, "e2e4", id);
    expect(await white.move(matchId, 1, "e2e4", id)).toEqual(first);
    // The same ID can't stand for something else, and it isn't the opponent's to use.
    await expect(white.move(matchId, 3, "g1f3", id)).rejects.toThrow("BAD_MESSAGE");
    await expect(black.move(matchId, 1, "e2e4", id)).rejects.toThrow("BAD_MESSAGE");
    expect((await state(white, matchId)).ply).toBe(1);

    await play(white, black, matchId, MATE.split(" ").slice(1, -1).join(" "), 2);
    const last = randomUUID();
    await white.move(matchId, 7, "h5f7", last);
    await over(white, matchId);
    expect(await white.move(matchId, 7, "h5f7", last)).toEqual({ matchId });
    await expect(white.move(matchId, 7, "h5f7")).rejects.toThrow("MATCH_OVER");
    await expect(black.move(matchId, 8, "e8f7")).rejects.toThrow("MATCH_OVER");
  });
});

describe("time", () => {
  it("tells a page that was reloaded how much of the 60 s for a first move is left", async () => {
    const { white, black, matchId } = await seat(server);
    expect(white.last("match.state")!.d.firstMoveLeftMs).toBeGreaterThan(59_000);
    await server.clock.advance(7_000);
    for (const [player, other, uci, ply] of [[white, black, "e2e4", 1], [black, white, "e7e5", 2]] as const) {
      // The socket is new, and the server shows the match without being asked.
      await player.leave();
      const from = player.mark;
      await player.connect();
      const { firstMoveLeftMs, clocks, readyStakeLux } = (await player.on("match.state", () => true, from)).d;
      expect(firstMoveLeftMs).toBeLessThanOrEqual(53_000);
      expect(firstMoveLeftMs).toBeGreaterThan(51_000);
      expect([clocks, readyStakeLux]).toEqual([{ white: 180_000, black: 180_000, running: null }, null]);
      await player.move(matchId, ply, uci);
      await other.on("match.move", (d) => d.ply === ply);
      if (ply === 1) await server.clock.advance(7_000);
    }
    // From ply 3 on the ordinary clocks say everything.
    expect((await state(white, matchId)).firstMoveLeftMs).toBeNull();
    await white.send("match.resign", { matchId });
    expect((await over(white, matchId)).firstMoveLeftMs).toBeNull();
  });

  it.each([
    ["White doesn't move", "", 0],
    ["Black doesn't answer", "e2e4", 1],
  ])("voids a game when %s within 60 s", async (_, moves, ply) => {
    const { white, black, matchId } = await seat(server);
    if (moves) await play(white, black, matchId, moves);
    await server.clock.advance(59_000);
    expect((await state(white, matchId)).phase).toBe("LIVE");
    await server.clock.advance(1_100);
    expect((await over(white, matchId)).end).toMatchObject({ result: 4, termination: T.NO_FIRST_MOVE });
    const { record } = await expectRecord(black, matchId, { result: 4, termination: T.NO_FIRST_MOVE });
    expect([record.tailMs, record.plies.length]).toEqual([60_000, ply]);
  });

  it("ends the game when a flag falls, and refuses the move that comes too late", async () => {
    const { white, black, matchId } = await seat(server, { time: "1+0" });
    await play(white, black, matchId, "e2e4 e7e5");
    await server.clock.advance(59_000);
    expect((await state(white, matchId)).phase).toBe("LIVE");
    await server.clock.advance(1_000);
    await expect(white.move(matchId, 3, "g1f3")).rejects.toThrow("MATCH_OVER");
    expect((await over(black, matchId)).end).toMatchObject({ result: 2, termination: T.TIMEOUT });
    const { record } = await expectRecord(white, matchId, { result: 2, termination: T.TIMEOUT });
    expect(record.tailMs).toBe(60_000);
  });
});

describe("draw offers", () => {
  const offer = (client: Client, matchId: string, action = "offer") => client.send("match.draw_offer", { matchId, action });

  it("stay open until the opponent moves, one at a time and three per player", async () => {
    const { white, black, matchId } = await seat(server);
    const moves = "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 d2d3 g8f6 b1c3 d7d6".split(" ");
    let ply = 1;
    const next = async () => {
      await play(white, black, matchId, moves[ply - 1]!, ply);
      ply++;
    };
    for (let round = 0; round < 3; round++) {
      await offer(white, matchId);
      // Asking again changes nothing and costs nothing.
      await offer(white, matchId);
      await next();
      // White's own move leaves the offer open.
      expect((await state(black, matchId)).drawOffer).toBe("white");
      const from = white.mark;
      await next();
      expect((await white.on("match.draw_offer", () => true, from)).d).toMatchObject({ by: "white", action: "lapsed" });
      expect((await state(black, matchId)).drawOffer).toBeNull();
      await expect(offer(black, matchId, "accept")).rejects.toThrow("STALE_PLY");
    }
    await expect(offer(white, matchId)).rejects.toThrow("RATE_LIMITED");
    // Black still has three.
    await offer(black, matchId);
    await offer(white, matchId, "decline");
    expect((await black.on("match.draw_offer", (d) => d.action === "decline")).d.by).toBe("white");
    await offer(black, matchId);
    await expect(offer(black, matchId, "accept")).rejects.toThrow("STALE_PLY");
    await offer(white, matchId, "accept");
    expect((await over(black, matchId)).end).toMatchObject({ result: 3, termination: T.AGREEMENT });
    await expectRecord(white, matchId, { result: 3, termination: T.AGREEMENT });
  });

  it("end the game when both players make one", async () => {
    const { white, black, matchId } = await seat(server);
    await offer(white, matchId);
    await black.on("match.draw_offer");
    await offer(black, matchId);
    expect((await over(white, matchId)).end).toMatchObject({ result: 3, termination: T.AGREEMENT });
    await expect(offer(white, matchId)).rejects.toThrow("MATCH_OVER");
  });
});

it("ends with a win for the other side when someone resigns", async () => {
  const { white, black, matchId } = await seat(server);
  await play(white, black, matchId, "e2e4 e7e5 g1f3");
  await white.send("match.resign", { matchId });
  expect((await over(black, matchId)).end).toMatchObject({ result: 2, termination: T.RESIGNATION });
  await expectRecord(black, matchId, { result: 2, termination: T.RESIGNATION });
  await expect(black.send("match.resign", { matchId })).rejects.toThrow("MATCH_OVER");
});

describe("people who leave", () => {
  it.each([0, 1])("void after 60 s without a first move even if the mover disconnects at ply %i", async (ply) => {
    const { white, black, matchId } = await seat(server);
    if (ply === 1) await play(white, black, matchId, "e2e4");
    const [mover, other] = ply === 0 ? [white, black] : [black, white];
    await mover.leave();
    await other.on("match.state", (d) => !d.opponentOnline);
    await server.clock.advance(50_000);
    expect(await state(other, matchId)).toMatchObject({ phase: "LIVE", ply, end: null, clocks: { running: null } });
    await server.clock.advance(10_100);
    const end = { result: 4, termination: T.NO_FIRST_MOVE };
    expect((await over(other, matchId)).end).toMatchObject(end);
    const { record } = await expectRecord(other, matchId, end);
    expect([record.tailMs, record.plies.length]).toEqual([60_000, ply]);
  });

  it("get the full 45 s from Black's first move even if White left 55 s earlier", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4");
    await white.leave();
    await black.on("match.state", (d) => !d.opponentOnline);
    await server.clock.advance(55_000);
    await black.move(matchId, 2, "e7e5");
    const { d } = await black.on("match.move", (m) => m.ply === 2);
    expect(d.clocks).toEqual({ white: 180_000, black: 180_000, running: "white" });
    await server.clock.advance(44_000);
    expect(await state(black, matchId)).toMatchObject({ phase: "LIVE", end: null, opponentOnline: false });
    await server.clock.advance(1_100);
    const end = { result: 2, termination: T.ABANDONMENT };
    expect((await over(black, matchId)).end).toMatchObject(end);
    const { record } = await expectRecord(black, matchId, end);
    expect(record.tailMs).toBe(45_000);
  });

  it("get 45 s from ply 2 when a heartbeat reports an earlier disconnect late", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4");
    white.socket.pong = () => {};
    await server.clock.advance(12_000);
    await black.move(matchId, 2, "e7e5");
    await server.clock.advance(44_000);
    expect(await state(black, matchId)).toMatchObject({ phase: "LIVE", end: null, opponentOnline: false });
    await server.clock.advance(1_100);
    const end = { result: 2, termination: T.ABANDONMENT };
    expect((await over(black, matchId)).end).toMatchObject(end);
    const { record } = await expectRecord(black, matchId, end);
    expect(record.tailMs).toBe(45_000);
  });

  it("lose after 45 s away, whoever's turn it is", async () => {
    for (const moves of ["e2e4 e7e5", "e2e4 e7e5 g1f3"]) {
      const { white, black, matchId } = await seat(server);
      await play(white, black, matchId, moves);
      await black.leave();
      expect((await white.on("match.state", (d) => !d.opponentOnline)).d.phase).toBe("LIVE");
      await server.clock.advance(44_000);
      expect((await state(white, matchId)).phase).toBe("LIVE");
      await server.clock.advance(1_200);
      expect((await over(white, matchId)).end).toMatchObject({ result: 1, termination: T.ABANDONMENT });
      const { record } = await expectRecord(white, matchId, { result: 1, termination: T.ABANDONMENT });
      expect(record.tailMs).toBeGreaterThanOrEqual(44_000);
    }
  });

  it("lose on time first if their clock is shorter than that", async () => {
    const { white, black, matchId } = await seat(server, { time: "1+0" });
    await play(white, black, matchId, "e2e4 e7e5");
    await server.clock.advance(30_000);
    await white.leave();
    await server.clock.advance(30_500);
    expect((await over(black, matchId)).end).toMatchObject({ result: 2, termination: T.TIMEOUT });
  });

  it("can come back within 45 s, find their game without asking, and the count starts again", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5 g1f3");
    for (let i = 0; i < 2; i++) {
      await black.leave();
      await server.clock.advance(30_000);
      const from = black.mark;
      await black.connect();
      expect((await black.on("match.state", () => true, from)).d).toMatchObject({ matchId, ply: 3, you: "black", phase: "LIVE" });
    }
    await white.on("match.state", (d) => d.opponentOnline, white.mark - 1);
    // Their clock ran the whole time.
    const { clocks } = await state(black, matchId);
    expect(clocks.black).toBeLessThanOrEqual(120_000);
    await play(white, black, matchId, "b8c6", 4);
    await white.send("match.resign", { matchId });
  });

  it("aren't away while another tab is open", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    const first = black.socket;
    await black.connect();
    first.close();
    await server.clock.advance(50_000);
    expect((await state(white, matchId)).phase).toBe("LIVE");
    await white.send("match.resign", { matchId });
  });

  it("count as gone when their connection goes silent without closing", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    // A client that stops answering pings, as one that lost its network would.
    black.socket.pong = () => {};
    (black.socket as unknown as { _receiver: { removeAllListeners(event: string): void } })._receiver.removeAllListeners("ping");
    await server.clock.advance(21_000);
    await white.on("match.state", (d) => !d.opponentOnline);
    await server.clock.advance(30_000);
    expect((await over(white, matchId)).end).toMatchObject({ result: 1, termination: T.ABANDONMENT });
  });
});
