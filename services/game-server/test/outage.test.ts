/** The database goes away while games are running (K11). It is never a player's fault, whoever is to move or away. */
import { TERMINATION as T, verifyRecordReplay } from "@duskchess/game-record";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, createSchema, loseNextCommit, outage, play, seat, startTestServer, type TestServer } from "./helpers.ts";

let schema: Awaited<ReturnType<typeof createSchema>>;
let server: TestServer;
const running: TestServer[] = [];
const start = async (): Promise<TestServer> => {
  const next = await startTestServer(schema.schema);
  running.push(next);
  return next;
};
beforeEach(async () => {
  schema = await createSchema();
  server = await start();
});
afterEach(async () => {
  for (const each of running.splice(0)) await each.stop();
  await schema.drop();
});

const state = async (client: Client, matchId: string) => {
  const from = client.mark;
  await client.send("match.state", { matchId });
  return (await client.on("match.state", (d) => d.matchId === matchId, from)).d;
};
const ended = async (client: Client) => (await client.on("match.state", (d) => d.end !== null)).d;
/** Longer than the heartbeat, so the server has noticed. */
const BEAT = 5_200;
const PAUSED = { phase: "LIVE", end: null, pausedByServer: true, clocks: { running: null } };

describe("an outage of up to 120 s", () => {
  it("doesn't cost a disconnected player the game", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5 g1f3");
    await black.leave();
    const back = outage(server);
    // Longer than the 45 s after which someone who is away loses.
    await server.clock.advance(56_000);
    expect(await state(white, matchId)).toMatchObject({ ...PAUSED, opponentOnline: false });
    const from = white.mark;
    back();
    await server.clock.advance(BEAT);
    const { d } = await white.on("match.state", (s) => !s.pausedByServer, from);
    expect(d).toMatchObject({ phase: "LIVE", end: null, clocks: { running: "black" }, opponentOnline: false });
    // Black's clock goes on from the last move. None of the outage is on it.
    expect(d.clocks.black).toBeGreaterThan(179_000);
    // The 45 s begin when the clocks do.
    await server.clock.advance(38_000);
    expect(await state(white, matchId)).toMatchObject({ phase: "LIVE", end: null });
    await black.connect();
    await play(white, black, matchId, "b8c6 f1c4", 4);
    await black.leave();
    await server.clock.advance(45_500);
    expect((await ended(white)).end).toMatchObject({ result: 1, termination: T.ABANDONMENT });
  }, 40_000);

  it("stops every game, also the ones in which nobody does anything", async () => {
    const fresh = await seat(server);
    const bullet = await seat(server, { time: "1+0" });
    await play(bullet.white, bullet.black, bullet.matchId, "e2e4 e7e5");
    const back = outage(server);
    const games = [fresh, bullet];
    await server.clock.advance(BEAT);
    for (const { white, black } of games) {
      for (const player of [white, black]) expect((await player.on("match.state", (d) => d.pausedByServer)).d).toMatchObject(PAUSED);
    }
    // Longer than the 60 s for a first move and a whole bullet clock.
    await server.clock.advance(80_000);
    for (const { white, matchId } of games) expect(await state(white, matchId)).toMatchObject(PAUSED);
    await expect(bullet.white.move(bullet.matchId, 3, "g1f3")).rejects.toThrow("SERVER_RESTARTING");
    expect((await state(fresh.white, fresh.matchId)).firstMoveLeftMs).toBe(60_000);
    back();
    await server.clock.advance(BEAT);
    await fresh.white.move(fresh.matchId, 1, "d2d4");
    await bullet.white.move(bullet.matchId, 3, "g1f3");
    expect((await bullet.black.on("match.move", (d) => d.ply === 3)).d.clocks.white).toBeGreaterThan(50_000);
  }, 40_000);

  it.each([
    ["a flag", "1+0", "e2e4 e7e5", 58_800],
    ["the 60 s for a first move", "3+0", "", 58_800],
  ])("gives back %s that fell before anyone had noticed", async (_, time, moves, used) => {
    const { white, black, matchId } = await seat(server, { time });
    if (moves) await play(white, black, matchId, moves);
    await server.clock.advance(used);
    const back = outage(server);
    await server.clock.advance(1_500);
    // The end can't be stored, and that is how the server learns what happened.
    expect((await black.on("match.state", (d) => d.pausedByServer)).d).toMatchObject(PAUSED);
    await server.clock.advance(20_000);
    back();
    const from = white.mark;
    await server.clock.advance(BEAT);
    await white.on("match.state", (d) => !d.pausedByServer, from);
    const ply = moves ? 3 : 1;
    await white.move(matchId, ply, "g1f3");
    expect((await black.on("match.move", (d) => d.ply === ply)).d.elapsedMs).toBeLessThan(BEAT + 500);
    expect(white.log.some((m) => m.t === "match.state" && m.d.end)).toBe(false);
  }, 40_000);

  it("gives back the 45 s of someone away that ran out before anyone had noticed", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    await black.leave();
    await server.clock.advance(44_000);
    const back = outage(server);
    await server.clock.advance(1_500);
    expect(await state(white, matchId)).toMatchObject(PAUSED);
    back();
    const from = white.mark;
    await server.clock.advance(BEAT);
    await white.on("match.state", (d) => !d.pausedByServer, from);
    expect(await state(white, matchId)).toMatchObject({ phase: "LIVE", end: null, pausedByServer: false });
    await black.connect();
    await play(white, black, matchId, "g1f3 b8c6", 3);
  }, 40_000);

  it("isn't held against a connection whose silence is noticed only afterwards", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    // Black's network is gone too. The server finds out after 20 s, and counts from the first ping without an answer.
    black.socket.pong = () => {};
    (black.socket as unknown as { _receiver: { removeAllListeners(event: string): void } })._receiver.removeAllListeners("ping");
    const back = outage(server);
    await server.clock.advance(13_000);
    back();
    // Going on some time before 18.5 s. From there 45 s are at least 58 s, and from the ping they'd be 50 s.
    await server.clock.advance(BEAT);
    await white.on("match.state", (d) => !d.pausedByServer, white.mark - 1);
    await server.clock.advance(36_000);
    expect(await state(white, matchId)).toMatchObject({ phase: "LIVE", opponentOnline: false });
    await server.clock.advance(11_000);
    expect((await ended(white)).end).toMatchObject({ result: 1, termination: T.ABANDONMENT });
  }, 40_000);

  it("doesn't start the clocks that wait for both players after a restart", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    await server.stop();
    const next = await start();
    const here = Object.assign(new Client(next.url, white.ip), { cookie: white.cookie });
    await here.connect();
    expect((await here.on("match.state")).d).toMatchObject(PAUSED);
    const back = outage(next);
    await next.clock.advance(70_000);
    back();
    await next.clock.advance(BEAT);
    expect(await state(here, matchId)).toMatchObject(PAUSED);
    const from = here.mark;
    await Object.assign(new Client(next.url, black.ip), { cookie: black.cookie }).connect();
    await here.on("match.state", (d) => !d.pausedByServer, from);
  }, 40_000);
});

describe("an outage of more than 120 s", () => {
  it("voids every game, although nobody tried to move and every clock would have run out", async () => {
    const bullet = await seat(server, { time: "1+0" });
    await play(bullet.white, bullet.black, bullet.matchId, "e2e4 e7e5");
    const fresh = await seat(server);
    const deserted = await seat(server);
    await play(deserted.white, deserted.black, deserted.matchId, "e2e4 e7e5 g1f3");
    await deserted.black.leave();
    const back = outage(server);
    await server.clock.advance(130_000);
    for (const { white, matchId } of [bullet, fresh, deserted]) expect(await state(white, matchId)).toMatchObject(PAUSED);
    back();
    await server.clock.advance(BEAT);
    for (const { white, matchId } of [bullet, fresh, deserted]) {
      expect((await ended(white)).end).toMatchObject({ result: 4, termination: T.SERVER_ABORT });
      const { body } = await white.http("GET", `/api/matches/${matchId}/record`);
      expect(verifyRecordReplay(Buffer.from(body.record, "base64"))).toMatchObject({ ok: true, record: { result: 4, tailMs: 0 } });
    }
    // Everyone is free again, and the next game is an ordinary one.
    const { seekId } = await bullet.white.send("seek.create", { kind: "CASUAL", visibility: "PUBLIC", time: "3+0", side: "white", stakeLux: "0" });
    const { matchId } = await fresh.white.send("seek.join", { seekId });
    await bullet.white.on("match.state", (d) => d.matchId === matchId && !d.pausedByServer);
    await bullet.white.move(matchId!, 1, "e2e4");
  }, 40_000);

  it("counts a move that was stored although its answer got lost", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    const db = server.db as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = db;
    let back = (): void => {};
    db.query = async (...args) => {
      await query.apply(server.db, args);
      db.query = query;
      back = outage(server);
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    };
    const sent = white.move(matchId, 3, "g1f3").catch((error: Error) => error.message);
    await black.on("match.state", (d) => d.pausedByServer);
    await server.clock.advance(130_000);
    back();
    await server.clock.advance(6_000);
    // Without looking again, the server would try to end the game at ply 2, take the refusal for a new owner and quit.
    expect(await sent).toEqual({ matchId });
    expect(await ended(black)).toMatchObject({ ply: 3, end: { result: 4, termination: T.SERVER_ABORT } });
    expect([white.closed, black.closed]).toEqual([null, null]);
  }, 40_000);
});

it("keeps a result that only time decided, if it was stored and just the answer got lost", async () => {
  const { white, black, matchId } = await seat(server, { time: "1+0" });
  await play(white, black, matchId, "e2e4 e7e5");
  await server.clock.advance(59_000);
  loseNextCommit(server);
  await server.clock.advance(1_500);
  expect((await ended(black)).end).toMatchObject({ result: 2, termination: T.TIMEOUT });
  const { rows } = await server.db.query("SELECT phase, termination FROM matches WHERE id = $1", [matchId]);
  expect(rows).toEqual([{ phase: "ENDED", termination: T.TIMEOUT }]);
  expect([white.closed, black.closed]).toEqual([null, null]);
});

describe("an answer that ends the game", () => {
  it.each([
    ["resigning", "match.resign", {}, { result: 2, termination: T.RESIGNATION }],
    ["accepting a draw", "match.draw_offer", { action: "accept" }, { result: 3, termination: T.AGREEMENT }],
  ])("comes only once %s is stored", async (_, t, extra, end) => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    await black.send("match.draw_offer", { matchId, action: "offer" });
    const back = outage(server);
    const id = randomUUID();
    const from = white.mark;
    white.socket.send(JSON.stringify({ v: 1, id, t, d: { matchId, ...extra } }));
    await black.on("match.state", (d) => d.pausedByServer);
    await server.clock.advance(3_000);
    const answers = () => white.log.slice(from).filter((m) => (m.t === "ack" || m.t === "error") && m.id === id);
    expect(answers()).toEqual([]);
    back();
    await server.clock.advance(6_000);
    await expect.poll(answers).toMatchObject([{ t: "ack" }]);
    expect((await ended(black)).end).toMatchObject(end);
  });

  it("never comes if the server stops first, and then the game goes on", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    const back = outage(server);
    const id = randomUUID();
    white.socket.send(JSON.stringify({ v: 1, id, t: "match.resign", d: { matchId } }));
    await black.on("match.state", (d) => d.pausedByServer);
    back();
    await server.stop();
    expect(white.log.some((m) => m.t === "ack" && m.id === id)).toBe(false);
    const next = await start();
    const again = Object.assign(new Client(next.url, white.ip), { cookie: white.cookie });
    await again.connect();
    expect((await again.on("match.state")).d).toMatchObject({ matchId, phase: "LIVE", end: null });
  });
});

it("a restart doesn't hand out new draw offers", async () => {
  const { white, black, matchId } = await seat(server);
  const offer = (client: Client) => client.send("match.draw_offer", { matchId, action: "offer" });
  const moves = ["e2e4 e7e5", "g1f3 b8c6", "f1c4 f8c5"];
  for (const [i, pair] of moves.entries()) {
    await offer(white);
    await play(white, black, matchId, pair, i * 2 + 1);
  }
  await offer(black);
  await server.stop();
  const next = await start();
  const [w, b] = [white, black].map((c) => Object.assign(new Client(next.url, c.ip), { cookie: c.cookie })) as [Client, Client];
  await w.connect();
  await b.connect();
  await w.on("match.state", (d) => !d.pausedByServer);
  await expect(offer(w)).rejects.toThrow("RATE_LIMITED");
  // Black has used one of three. An offer that was open is gone, but it did count.
  await play(w, b, matchId, "d2d3", 7);
  await offer(b);
  await play(w, b, matchId, "g8f6 b1c3", 8);
  await offer(b);
  await play(w, b, matchId, "d7d6 h2h3", 10);
  await expect(offer(b)).rejects.toThrow("RATE_LIMITED");
});
