/** Pings, floods, broken frames, the places kept for players, and one visitor with several pages open. */
import type { ServerMessageOf } from "@duskchess/protocol";
import { TERMINATION } from "@duskchess/game-record";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FRAMES, hasRoom, LIMITS, TokenBucket } from "../src/limits.ts";
import { CASUAL, Client, createSchema, nextIp, outage, play, seat, startTestServer, TestClock, type TestServer } from "./helpers.ts";

let schema: Awaited<ReturnType<typeof createSchema>>;
let server: TestServer;
const lines: { level: number; code?: string; err?: unknown }[] = [];
beforeAll(async () => {
  schema = await createSchema();
  server = await startTestServer(schema.schema, {}, { logger: { write: (line) => void lines.push(JSON.parse(line)) } });
});
afterAll(async () => {
  await server.stop();
  await schema.drop();
});
const settled = () => new Promise((resolve) => setTimeout(resolve, 150));
const frame = (t: string, d: unknown = {}): string => JSON.stringify({ v: 1, id: randomUUID(), t, d });
/** Another page of the same visitor. */
const tabOf = async (client: Client): Promise<Client> => {
  const tab = Object.assign(new Client(server.url, client.ip), { cookie: client.cookie, session: client.session });
  await tab.connect();
  return tab;
};

describe("a ping", () => {
  it("gets an ack, and nothing else happens", async () => {
    const client = await server.client();
    const id = randomUUID();
    expect(await client.send("ping", {}, id)).toEqual({});
    expect(client.log).toEqual([{ v: 1, t: "ack", id, d: {} }]);
  });

  it("is answered while an earlier message still waits for the database, and when the other messages are used up", async () => {
    const client = await server.client();
    const db = server.db as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = db;
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    db.query = async (...args) => (String(args[0]).includes("FROM matches m") && (await held), query.apply(server.db, args));
    try {
      const slow = client.send("match.state", { matchId: randomUUID() }).catch((error: Error) => error.message);
      await client.send("ping");
      expect(client.log).toHaveLength(1);
      release();
      expect(await slow).toBe("NOT_FOUND");
    } finally {
      release();
      db.query = query;
    }
    await Promise.all(Array.from({ length: LIMITS.other.burst }, () => client.send("match.state", { matchId: randomUUID() }).catch(() => {})));
    await expect(client.send("match.state", { matchId: randomUUID() })).rejects.toThrow("RATE_LIMITED");
    await client.send("ping");
  });

  it("is answered without the database, which it says nothing about", async () => {
    const client = await server.client();
    const back = outage(server);
    try {
      await client.send("ping");
    } finally {
      back();
    }
  });
});

describe("a flood", () => {
  it.each([
    ["pings", () => frame("ping")],
    ["nonsense", () => "{"],
    ["binary frames", () => Buffer.from([1, 2, 3])],
  ])("of %s is cut off with 1008, and not answered to the end", async (_, make) => {
    const client = await server.client();
    const bystander = await server.client({ ip: client.ip });
    for (let i = 0; i < 400; i++) client.socket.send(make());
    await expect.poll(() => client.closed).toBe(1008);
    expect(client.log.length).toBeGreaterThanOrEqual(FRAMES.burst);
    // What came in while it lasted, and a little for the time that took.
    expect(client.log.length).toBeLessThan(FRAMES.burst + 40);
    // It is this socket's own allowance. The visitor may come back, and their neighbours never noticed.
    await bystander.send("ping");
    await client.connect();
    await client.send("ping");
  });

  it("isn't what a client that uses up every allowance at once looks like", () => {
    const { other, move, seekJoin, seekCreateSession } = LIMITS;
    expect(FRAMES.burst).toBeGreaterThan(other.burst + move.burst + seekJoin.burst + seekCreateSession.burst);
    expect(FRAMES.perMs).toBeGreaterThan(other.perMs + move.perMs + seekJoin.perMs + seekCreateSession.perMs);
  });

  it("is measured by an allowance that comes back over time", async () => {
    const clock = new TestClock();
    const bucket = new TokenBucket(clock, { burst: 3, perMs: 1 / 1_000 });
    expect([bucket.take(), bucket.take(), bucket.take()]).toEqual([0, 0, 0]);
    expect(bucket.take()).toBeGreaterThan(900);
    expect(bucket.full).toBe(false);
    await clock.advance(2_000);
    expect([bucket.take(), bucket.take()]).toEqual([0, 0]);
    expect(bucket.take()).toBeGreaterThan(0);
    await clock.advance(3_100);
    expect(bucket.full).toBe(true);
  });
});

it("closes the socket on a frame it can't take, with one line in the log and no error", async () => {
  const from = lines.length;
  const large = await server.client();
  large.socket.send("x".repeat(100_000));
  await expect.poll(() => large.closed).toBe(1009);
  // A text frame that isn't UTF-8.
  const broken = await server.client();
  broken.socket.send(Buffer.from([0xff, 0xfe]), { binary: false });
  await expect.poll(() => broken.closed).toBe(1007);
  // Not even a frame: reserved bits are set.
  const garbled = await server.client();
  (garbled.socket as unknown as { _socket: { write(data: Buffer): void } })._socket.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0]));
  await expect.poll(() => garbled.closed).toBe(1002);
  const said = lines.slice(from).filter((line) => line.level >= 40);
  expect(said.map((line) => [line.level, line.code, line.err])).toEqual([
    [40, "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH", undefined],
    [40, "WS_ERR_INVALID_UTF8", undefined],
    [40, "WS_ERR_UNEXPECTED_RSV_2_3", undefined],
  ]);
});

describe("places for players", () => {
  it("are kept free by everyone else, on the whole server and at one address", () => {
    const room = (total: number, playing: boolean, ofSession = 0, ofIp = 0) => hasRoom({ total, ofSession, ofIp }, playing);
    expect([449, 450, 499, 500].map((total) => room(total, false))).toEqual([true, false, false, false]);
    expect([449, 450, 499, 500].map((total) => room(total, true))).toEqual([true, true, true, false]);
    expect([19, 20, 400].map((ofIp) => room(400, false, 0, ofIp))).toEqual([true, false, false]);
    expect([19, 20, 400].map((ofIp) => room(400, true, 0, ofIp))).toEqual([true, true, true]);
    for (const playing of [true, false]) expect([room(10, playing, 4), room(10, playing, 5)]).toEqual([true, false]);
  });

  it("let someone back into their game from an address that is full", async () => {
    const ip = nextIp();
    const status = (client: Client) =>
      client.connect().then(
        () => 101,
        (error: Error) => Number(/(\d{3})/.exec(error.message)?.[1])
      );
    const { white, matchId } = await seat(server);
    await white.leave();
    const crowd = await Promise.all(Array.from({ length: 4 }, () => server.client({ ip })));
    for (const each of crowd) for (let i = 0; i < 4; i++) await tabOf(each);
    const stranger = new Client(server.url, ip);
    await stranger.login();
    expect(await status(stranger)).toBe(429);
    const back = Object.assign(new Client(server.url, ip), { cookie: white.cookie });
    for (let i = 0; i < 5; i++) expect(await status(back)).toBe(101);
    await back.on("match.state", (d) => d.matchId === matchId && d.phase === "LIVE");
    // Five at a time is all anyone gets.
    const { socket } = back;
    expect(await status(back)).toBe(429);
    await Object.assign(back, { socket }).send("match.resign", { matchId });
    expect(await status(stranger)).toBe(429);
  });
});

describe("a visitor with two pages open", () => {
  type Own = ServerMessageOf<"lobby.snapshot">["d"]["openSeek"];
  const own = (client: Client): Own | undefined => client.last("lobby.snapshot")?.d.openSeek;

  it.each(["PUBLIC", "PRIVATE"])("sees a %s table appear and go on both, wherever it was opened or closed", async (visibility) => {
    const first = await server.client();
    // One page shows the lobby, and the other has never asked for it.
    const [second, third] = [await tabOf(first), await tabOf(first)];
    await second.send("lobby.subscribe");
    await second.on("lobby.snapshot", (d) => d.openSeek === null);
    const stranger = await server.client();
    await stranger.send("lobby.subscribe");
    await stranger.on("lobby.snapshot");
    const from = stranger.mark;

    const { seekId, code } = await first.send("seek.create", { ...CASUAL, visibility });
    for (const page of [first, second, third]) {
      const { d } = await page.on("lobby.snapshot", (s) => s.openSeek?.seekId === seekId);
      expect(d.openSeek).toEqual({ seekId, code });
      expect(d.seeks.map((s) => s.seekId)).toContain(seekId);
    }
    // Closed on another page than the one that opened it.
    await second.send("seek.cancel", { seekId });
    for (const page of [first, second, third]) await expect.poll(() => own(page)).toBeNull();
    expect(third.last("lobby.snapshot")!.d.seeks.map((s) => s.seekId)).not.toContain(seekId);
    await settled();
    // Nobody else is told whose it was, or hears of a private one at all.
    const heard = stranger.log.slice(from);
    expect(heard.filter((m) => m.t === "lobby.snapshot")).toEqual([]);
    expect(heard.map((m) => m.t)).toEqual(visibility === "PUBLIC" ? ["lobby.seek.upsert", "lobby.seek.remove"] : []);
    for (const page of [second, stranger]) {
      const seqs = page.log.flatMap((m) => ("seq" in m && m.t.startsWith("lobby.") ? [m.seq] : []));
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    }
  });

  it("sees it go when somebody sits down, and when it runs out", async () => {
    const [first, joiner] = [await server.client(), await server.client()];
    const second = await tabOf(first);
    const { seekId } = await first.send("seek.create", CASUAL);
    await expect.poll(() => own(second)?.seekId).toBe(seekId);
    const { matchId } = await joiner.send("seek.join", { seekId });
    await expect.poll(() => own(second)).toBeNull();
    await second.on("match.state", (d) => d.matchId === matchId);
    await second.send("match.resign", { matchId });

    const again = await first.send("seek.create", CASUAL);
    await expect.poll(() => own(second)?.seekId).toBe(again.seekId);
    await server.db.query("UPDATE lobby_seeks SET expires_at = now() WHERE id = $1", [again.seekId]);
    await server.clock.advance(5_100);
    await expect.poll(() => own(second)).toBeNull();
  });
});

describe("time-sensitive move ordering", () => {
  /** Open a real second connection, holding only its post-upgrade cookie check. Pings still flush receipts. */
  async function revalidating(client: Client) {
    const db = server.db as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = db;
    let checks = 0;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    db.query = async (...args) => {
      if (String(args[0]).includes("FROM sessions WHERE token_hash = $1") && ++checks === 2) await waiting;
      return query.apply(server.db, args);
    };
    try {
      const tab = await tabOf(client);
      await expect.poll(() => checks).toBe(2);
      return { tab, release };
    } finally {
      db.query = query;
    }
  }

  it("does not let White's obsolete timer flag Black while Black's timely reply is revalidating", async () => {
    const { white, black, matchId } = await seat(server, { time: "1+0" });
    await play(white, black, matchId, "e2e4 e7e5 g1f3");
    await server.clock.advance(58_000);
    await black.move(matchId, 4, "b8c6");
    const w = await revalidating(white);
    const offer = await revalidating(black);
    const reply = await revalidating(black);
    try {
      await server.clock.advance(58_000);
      const moving = w.tab.move(matchId, 5, "f1c4");
      await w.tab.send("ping");
      const drawing = offer.tab.send("match.draw_offer", { matchId, action: "offer" });
      await offer.tab.send("ping");
      await server.clock.advance(2_100); // White's flag callback waits for both reservations.
      w.release();
      await moving;
      const responding = reply.tab.move(matchId, 6, "g8f6");
      await reply.tab.send("ping");
      await server.clock.advance(2_100); // Black's own timer must also wait for the reply.
      offer.release();
      await drawing;
      await offer.tab.send("match.state", { matchId });
      reply.release();
      await responding;
      expect((await white.on("match.move", (m) => m.ply === 6)).d.uci).toBe("g8f6");
      await white.send("match.resign", { matchId });
    } finally {
      w.release();
      offer.release();
      reply.release();
    }
  }, 30_000);

  it("preserves a 45 s abandonment when a timely action delays adjudication past the reconnect", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    const offer = await revalidating(white);
    try {
      await black.leave();
      await server.clock.advance(44_850); // leave() also waits 30 ms for the server to observe the close.
      const drawing = offer.tab.send("match.draw_offer", { matchId, action: "offer" });
      await offer.tab.send("ping");
      await server.clock.advance(200);
      expect(white.last("match.state")?.d.end).toBeNull();
      await black.connect();
      await black.send("ping");
      offer.release();
      await drawing;
      expect((await white.on("match.state", (s) => !!s.end)).d.end).toMatchObject({ result: 1, termination: TERMINATION.ABANDONMENT });
    } finally {
      offer.release();
    }
  });

  it("admits a timely move even if a reconnecting socket's initial session recheck crosses the flag deadline", async () => {
    const { white, black, matchId } = await seat(server, { time: "1+0" });
    await play(white, black, matchId, "e2e4 e7e5");
    // Spend 40 s online, then disconnect for 19.5 s (< 45 s abandonment) so 500 ms remain on White's clock.
    await server.clock.advance(40_000);
    await white.leave();
    await server.clock.advance(19_500);

    const db = server.db as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = db;
    let sessionChecks = 0;
    let heldPostUpgrade = false;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    db.query = async (...args) => {
      const sql = typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string })?.text ?? "");
      if (sql.includes("FROM sessions WHERE token_hash = $1")) {
        sessionChecks++;
        // Call 1 is preValidation; call 2 is the post-upgrade cookie recheck inside `/ws`.
        if (sessionChecks === 2) {
          heldPostUpgrade = true;
          await gate;
        }
      }
      return query.apply(server.db, args);
    };
    try {
      await white.connect();
      await expect.poll(() => heldPostUpgrade).toBe(true);
      // White's move arrives with 500 ms remaining while the post-upgrade session lookup is still pending.
      const moving = white.move(matchId, 3, "g1f3");
      // Give the frame a moment to reach `receive()` and stamp `receivedNs` before advancing past the flag.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await server.clock.advance(1_000);
      // After White's flag time, already-connected Black sends a draw offer that would call `#timeUsed()` if it
      // bypassed the pending-action barrier.
      const blackOffer = black.send("match.draw_offer", { matchId, action: "offer" });
      await new Promise((resolve) => setTimeout(resolve, 25));
      release();
      await moving;
      await blackOffer;
      const { d } = await black.on("match.move", (m) => m.ply === 3);
      expect(d.uci).toBe("g1f3");
      await black.send("match.resign", { matchId });
    } finally {
      release();
      db.query = query;
    }
  }, 30_000);

  it("keeps a later-received timely move ahead of the flag when it authenticates before an earlier pending action", async () => {
    const { white, black, matchId } = await seat(server, { time: "1+0" });
    await play(white, black, matchId, "e2e4 e7e5");
    await server.clock.advance(40_000);
    await white.leave();
    await black.leave();
    await server.clock.advance(19_500);

    const db = server.db as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = db;
    let sessionChecks = 0;
    let releaseA = (): void => {};
    let releaseB = (): void => {};
    const gateA = new Promise<void>((resolve) => (releaseA = resolve));
    const gateB = new Promise<void>((resolve) => (releaseB = resolve));
    let heldA = false;
    let heldB = false;
    db.query = async (...args) => {
      const sql = typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string })?.text ?? "");
      if (sql.includes("FROM sessions WHERE token_hash = $1")) {
        sessionChecks++;
        // Calls 1 & 2 are Black preValidation + post-upgrade; calls 3 & 4 are White preValidation + post-upgrade.
        if (sessionChecks === 2) {
          heldA = true;
          await gateA;
        } else if (sessionChecks === 4) {
          heldB = true;
          await gateB;
        }
      }
      return query.apply(server.db, args);
    };
    try {
      await black.connect();
      await expect.poll(() => heldA).toBe(true);
      await white.connect();
      await expect.poll(() => heldB).toBe(true);
      // Black sends action A at T=10 (harmless draw offer), then White sends timely move B at T=20 (< flag at T=30).
      const actionA = black.send("match.draw_offer", { matchId, action: "offer" });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const moveB = white.move(matchId, 3, "g1f3");
      await new Promise((resolve) => setTimeout(resolve, 15));
      // Flag deadline passes while both sockets are still authenticating.
      await server.clock.advance(1_000);
      // White (B) finishes authenticating BEFORE Black (A), so B must wait on A without releasing its own barrier to the flag timer.
      releaseB();
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseA();
      await actionA;
      await moveB;
      const { d } = await black.on("match.move", (m) => m.ply === 3);
      expect(d.uci).toBe("g1f3");
      await black.send("match.resign", { matchId });
    } finally {
      releaseB();
      releaseA();
      db.query = query;
    }
  }, 30_000);
});
