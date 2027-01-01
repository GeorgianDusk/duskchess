/** The seek board, delayed spectators and everything a socket has to refuse. */
import { TERMINATION as T } from "@duskchess/game-record";
import { inviteView, sessionResponse, type LiveCard } from "@duskchess/protocol";
import { Chess } from "chess.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Lobby } from "../src/lobby.ts";
import { seekBy } from "../src/store.ts";
import WebSocket from "ws";
import {
  ALICE,
  CASUAL,
  Client,
  createSchema,
  fakeVerifier,
  MATE,
  newAccount,
  nextIp,
  ORIGIN,
  play,
  seat,
  startTestServer,
  walletLogin,
  type TestServer,
} from "./helpers.ts";

let schema: Awaited<ReturnType<typeof createSchema>>;
let server: TestServer;
beforeAll(async () => {
  schema = await createSchema();
  server = await startTestServer(schema.schema, { georgeAccounts: [ALICE] }, { verifySignature: fakeVerifier });
});
afterAll(async () => {
  await server.stop();
  await schema.drop();
});

const watcher = async (): Promise<Client> => {
  const client = await server.client();
  await client.send("lobby.subscribe");
  await client.on("lobby.snapshot");
  return client;
};

describe("the seek board", () => {
  it("shows a new table to everyone, takes it down when it is joined, and says who can watch", async () => {
    const lobby = await watcher();
    expect(lobby.last("lobby.snapshot")!.d).toMatchObject({ george: { state: "away" }, publicStakedEnabled: false });
    const [creator, joiner] = [await server.client(), await server.client()];
    const { seekId, code } = await creator.send("seek.create", { ...CASUAL, time: "10+0", side: "black" });
    const { d: card } = await lobby.on("lobby.seek.upsert", (d) => d.seekId === seekId);
    expect(card).toMatchObject({ code, version: 1, handle: creator.session.handle, pinned: false, time: "10+0", side: "black", stakeLux: "0" });
    expect(card.expiresAt - Date.now()).toBeGreaterThan(590_000);
    await joiner.send("seek.join", { seekId });
    expect((await lobby.on("lobby.seek.remove", (d) => d.seekId === seekId)).d.version).toBe(2);
    expect((await joiner.on("match.state")).d).toMatchObject({ you: "white", time: "10+0" });
    // A late arrival never sees it.
    expect((await watcher()).last("lobby.snapshot")!.d.seeks.map((s) => s.seekId)).not.toContain(seekId);
    const seqs = lobby.log.flatMap((m) => ("seq" in m && m.t.startsWith("lobby.") ? [m.seq] : []));
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  });

  it("keeps a private table between its owner and whoever has the link", async () => {
    const lobby = await watcher();
    const owner = await watcher();
    const { seekId, code } = await owner.send("seek.create", { ...CASUAL, visibility: "PRIVATE" });
    await owner.on("lobby.seek.upsert", (d) => d.seekId === seekId);
    // Something public afterwards proves that nothing about the private one is still on its way.
    const other = await server.client();
    const visible = await other.send("seek.create", CASUAL);
    await lobby.on("lobby.seek.upsert", (d) => d.seekId === visible.seekId);
    expect(JSON.stringify([lobby.log, (await watcher()).log])).not.toContain(seekId);

    const invite = await lobby.http("GET", `/api/invite/${code!.toLowerCase()}`);
    expect(inviteView.parse(invite.body)).toMatchObject({ seekId, code, status: "OPEN", kind: "CASUAL", time: "3+0" });
    // A reload finds it again.
    expect(sessionResponse.parse((await owner.http("POST", "/api/session")).body).openSeek).toEqual({ seekId, code });
    await lobby.send("seek.join", { code });
    expect((await lobby.on("match.state")).d.phase).toBe("LIVE");
    expect((await lobby.http("GET", `/api/invite/${code}`)).body.status).toBe("MATCHED");
    expect((await lobby.http("GET", "/api/invite/0000000000")).status).toBe(404);
    expect((await lobby.http("GET", "/api/invite/nonsense")).status).toBe(404);
  });

  it("allows one open table per visitor and per address", async () => {
    const ip = nextIp();
    const [a, b] = [await server.client({ ip }), await server.client({ ip })];
    const { seekId } = await a.send("seek.create", CASUAL);
    await expect(a.send("seek.create", CASUAL)).rejects.toThrow("SEEK_LIMIT");
    await expect(b.send("seek.create", CASUAL)).rejects.toThrow("SEEK_LIMIT");
    await expect(b.send("seek.cancel", { seekId })).rejects.toThrow("SEEK_GONE");
    await expect(a.send("seek.join", { seekId })).rejects.toThrow("SEEK_GONE");
    await a.send("seek.cancel", { seekId });
    const mine = await b.send("seek.create", CASUAL);
    // They can still join each other.
    await a.send("seek.join", { seekId: mine.seekId });
  });

  it("closes a table after 10 minutes", async () => {
    const lobby = await watcher();
    const owner = await server.client();
    const { seekId } = await owner.send("seek.create", CASUAL);
    await server.db.query("UPDATE lobby_seeks SET expires_at = now() WHERE id = $1", [seekId]);
    await server.clock.advance(5_100);
    await lobby.on("lobby.seek.remove", (d) => d.seekId === seekId);
    await expect(lobby.send("seek.join", { seekId })).rejects.toThrow("SEEK_GONE");
  });

  it("closes the table of someone who has been away for 20 s, but not after a reload", async () => {
    const lobby = await watcher();
    const owner = await server.client();
    const { seekId } = await owner.send("seek.create", CASUAL);
    await owner.leave();
    await server.clock.advance(15_000);
    await owner.connect();
    await server.clock.advance(20_000);
    expect(lobby.log.some((m) => m.t === "lobby.seek.remove" && m.d.seekId === seekId)).toBe(false);
    await owner.leave();
    await server.clock.advance(20_500);
    await lobby.on("lobby.seek.remove", (d) => d.seekId === seekId);
  });

  it("cannot evict a new seek after a delayed disconnect lookup and reconnect", async () => {
    const owner = await server.client();
    const first = await owner.send("seek.create", CASUAL);
    await owner.leave();
    const db = server.db as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = db;
    let release!: () => void;
    const delay = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    db.query = async (...args) => {
      if (String(args[0]).includes("WHERE creator_session_id = $1 AND status = 'OPEN' AND NOT pinned")) {
        held = true;
        await delay;
      }
      return query.apply(server.db, args);
    };
    const closing = vi.spyOn(Lobby.prototype, "closeFor");
    try {
      await server.clock.advance(20_500);
      await expect.poll(() => held).toBe(true);
      db.query = query;
      await owner.connect();
      await owner.send("seek.cancel", { seekId: first.seekId });
      const next = await owner.send("seek.create", CASUAL);
      release();
      await Promise.all(closing.mock.results.map((result) => result.value));
      expect((await seekBy(server.db, { seekId: next.seekId! }))?.status).toBe("OPEN");
      await owner.send("seek.cancel", { seekId: next.seekId });
    } finally {
      db.query = query;
      closing.mockRestore();
      release();
    }
  });

  it("ignores stale upserts and removals after a reopen or cancellation", async () => {
    const owner = await server.client();
    const showing = vi.spyOn(Lobby.prototype, "show");
    const { seekId } = await owner.send("seek.create", CASUAL);
    const board = showing.mock.contexts[0] as Lobby;
    const seek = showing.mock.calls[0]![0];
    showing.mockRestore();
    board.remove({ id: seek.id, version: 2 });
    board.show(seek);
    expect(board.openSeekOf(seek.creator_session_id)).toBeNull();
    board.show({ ...seek, version: 4 });
    board.show({ ...seek, code: "STALE", version: 3 });
    board.remove({ id: seek.id, version: 3 });
    expect(board.openSeekOf(seek.creator_session_id)).toEqual({ seekId, code: seek.code });
    board.remove({ id: seek.id, version: 5 });
    await owner.send("seek.cancel", { seekId });
  });

  it("keeps a guest's table open through a login, unless that account has one already", async () => {
    const lobby = await watcher();
    const account = newAccount();
    const [first, second, friend] = [await server.client(), await server.client(), await server.client()];
    const kept = await first.send("seek.create", CASUAL);
    await walletLogin(first, account);
    const extra = await second.send("seek.create", CASUAL);
    await walletLogin(second, account);
    // One per account, so the second one goes, for everybody who had it on their list.
    expect((await lobby.on("lobby.seek.remove", (d) => d.seekId === extra.seekId)).d.version).toBe(2);
    expect((await second.http("POST", "/api/session")).body).toMatchObject({ account, openSeek: null });
    await expect(second.send("seek.create", CASUAL)).rejects.toThrow("SEEK_LIMIT");
    const { matchId } = await friend.send("seek.join", { seekId: kept.seekId });
    await first.on("match.state", (d) => d.matchId === matchId && d.phase === "LIVE");
    await first.send("match.resign", { matchId });
  });

  it("refuses staked tables on a server without an escrow, however the message is written", async () => {
    const guest = await server.client();
    const staked = { ...CASUAL, kind: "STAKED", stakeLux: "1000000000" };
    await expect(guest.send("seek.create", staked)).rejects.toThrow("PUBLIC_STAKED_DISABLED");
    await expect(guest.send("seek.create", { ...staked, visibility: "PRIVATE" })).rejects.toThrow("WALLET_REQUIRED");
    await walletLogin(guest, newAccount());
    await expect(guest.send("seek.create", { ...staked, visibility: "PRIVATE" })).rejects.toThrow("ESCROW_PAUSED");
    await expect(guest.send("match.ready_check", { matchId: randomUUID(), ready: true })).rejects.toThrow("NOT_FOUND");
  });
});

it("keeps George away and opens no table when a configured wallet connects", async () => {
  const george = await server.client();
  await walletLogin(george, ALICE);
  const lobby = await watcher();
  expect(lobby.last("lobby.snapshot")!.d.george).toEqual({ state: "away" });
  expect((await server.db.query("SELECT id FROM lobby_seeks WHERE pinned OR creator_account = $1", [ALICE])).rows).toEqual([]);

  // George can still choose to open a normal table and play a public match.
  const { seekId } = await george.send("seek.create", CASUAL);
  expect((await lobby.on("lobby.seek.upsert", (d) => d.seekId === seekId)).d.pinned).toBe(false);
  const guest = await server.client();
  const { matchId } = await guest.send("seek.join", { seekId });
  await george.on("match.state", (d) => d.phase === "LIVE");
  await server.clock.advance(32_000);
  const live = await lobby.on("lobby.live", (d) => d.live.some((card) => card.matchId === matchId));
  expect(live.d.george).toEqual({ state: "away" });
  expect((await watcher()).last("lobby.snapshot")!.d.george).toEqual({ state: "away" });
  await george.send("match.resign", { matchId });
  await server.clock.advance(32_000);
  expect((await server.db.query("SELECT id FROM lobby_seeks WHERE pinned")).rows).toEqual([]);
  await george.leave();
});

describe("a lobby full of people", () => {
  const settled = () => new Promise((resolve) => setTimeout(resolve, 150));

  it("receives no live updates when a visitor comes, goes or reconnects", async () => {
    const lobby = await watcher();
    await settled();
    const from = lobby.mark;
    const guest = await server.client();
    for (let i = 0; i < 5; i++) {
      await guest.leave();
      await guest.connect();
    }
    await guest.leave();
    await server.clock.advance(20_500);
    await settled();
    expect(lobby.log.slice(from).filter((m) => m.t === "lobby.live")).toEqual([]);
  });

  it("receives no live updates when George connects, opens a second tab or leaves", async () => {
    const lobby = await watcher();
    const george = await server.client();
    const from = lobby.mark;
    await walletLogin(george, ALICE);
    const second = Object.assign(new Client(server.url, george.ip), { cookie: george.cookie });
    await second.connect();
    await second.leave();
    await george.leave();
    await server.clock.advance(20_500);
    await settled();
    expect(lobby.log.slice(from).filter((m) => m.t === "lobby.live")).toEqual([]);
  });

  it("never hears of a private game, which can still be watched by whoever has its ID", async () => {
    const lobby = await watcher();
    const from = lobby.mark;
    const secret = await seat(server, { visibility: "PRIVATE" });
    const open = await seat(server);
    for (const { white, black, matchId } of [secret, open]) await play(white, black, matchId, "e2e4 e7e5");
    await server.clock.advance(32_500);
    await lobby.on("lobby.live", (d) => d.live.some((c) => c.matchId === open.matchId), from);
    expect(JSON.stringify(lobby.log)).not.toContain(secret.matchId);
    expect((await watcher()).last("lobby.snapshot")!.d.live.map((c) => c.matchId)).not.toContain(secret.matchId);
    const friend = await server.client();
    await friend.send("spectate.subscribe", { matchId: secret.matchId });
    expect((await friend.on("spectate.state")).d).toMatchObject({ matchId: secret.matchId, lastUci: "e7e5", end: null });
    for (const { white, matchId } of [secret, open]) await white.send("match.resign", { matchId });
  });

  it("keeps George's private game out of the lobby", async () => {
    const lobby = await watcher();
    const [george, friend] = [await server.client(), await server.client()];
    await walletLogin(george, ALICE);
    const { seekId } = await friend.send("seek.create", { ...CASUAL, visibility: "PRIVATE" });
    const { matchId } = await george.send("seek.join", { seekId });
    await george.on("match.state", (d) => d.matchId === matchId && d.phase === "LIVE");
    const checkLobby = async () => {
      await server.clock.advance(32_000);
      const from = lobby.mark;
      await lobby.send("lobby.subscribe");
      expect((await lobby.on("lobby.snapshot", () => true, from)).d.george).toEqual({ state: "away" });
      expect(JSON.stringify(lobby.log)).not.toContain(matchId);
    };
    await checkLobby();
    await george.send("match.resign", { matchId });
    await checkLobby();
    await george.leave();
  });
});

describe("spectators", () => {
  it("see every move 30 s late and nothing sooner, wherever they look", async () => {
    const lobby = await watcher();
    const { white, black, matchId } = await seat(server);
    const fan = await server.client();
    await fan.send("spectate.subscribe", { matchId });
    await play(white, black, matchId, "e2e4 e7e5 d1h5");

    const live = new Chess();
    const fens = ["", "e2e4", "e7e5", "d1h5"].map((uci) => {
      if (uci) live.move({ from: uci.slice(0, 2), to: uci.slice(2, 4) });
      return live.fen();
    });
    const seen = () => fan.log.flatMap((m) => (m.t === "spectate.state" ? [m.d.fen] : []));
    const cards = (): LiveCard[] => lobby.log.flatMap((m) => (m.t === "lobby.live" ? m.d.live.filter((c) => c.matchId === matchId) : []));

    // Everything a stranger can ask for, while the moves are fresh.
    const nosy = async () => {
      const stranger = await server.client();
      await stranger.send("lobby.subscribe");
      await stranger.send("spectate.subscribe", { matchId });
      await expect(stranger.send("match.state", { matchId })).rejects.toThrow("NOT_YOURS");
      const record = await stranger.http("GET", `/api/matches/${matchId}/record`);
      await stranger.on("spectate.state");
      return JSON.stringify([stranger.log, record.body, lobby.log, fan.log, (await stranger.http("GET", "/healthz")).body]);
    };
    await server.clock.advance(28_000);
    const early = await nosy();
    for (const fen of fens.slice(1)) expect(early).not.toContain(fen.split(" ")[0]);
    expect(new Set(seen())).toEqual(new Set([fens[0]]));
    expect(cards()).toEqual([]);

    await server.clock.advance(3_000);
    await fan.on("spectate.state", (d) => d.fen === fens[3]);
    expect(fan.last("spectate.state")!.d).toMatchObject({ delaySeconds: 30, lastUci: "d1h5", end: null });
    await server.clock.advance(1_100);
    await lobby.on("lobby.live", (d) => d.live.some((c) => c.matchId === matchId && c.fen === fens[3]));

    // The mate is over for the players, and still a secret for everybody else.
    await play(white, black, matchId, MATE.split(" ").slice(3).join(" "), 4);
    await white.on("match.state", (d) => d.end !== null);
    const mated = await nosy();
    expect(mated).not.toContain("Q1pp");
    expect(mated).toContain("NOT_ENDED");
    expect((await white.http("GET", `/api/matches/${matchId}/record`)).status).toBe(200);

    await server.clock.advance(31_000);
    const end = await fan.on("spectate.state", (d) => d.end !== null);
    expect(end.d).toMatchObject({ lastUci: "h5f7", end: { result: 1, termination: T.CHECKMATE } });
    expect((await fan.http("GET", `/api/matches/${matchId}/record`)).body.gameHash).toBe(end.d.end!.gameHash);
    await server.clock.advance(1_100);
    expect((await watcher()).last("lobby.snapshot")!.d.live.map((c) => c.matchId)).not.toContain(matchId);

    // Long after it has left memory, the final position still comes from the record.
    await server.clock.advance(301_000);
    const late = await server.client();
    await late.send("spectate.subscribe", { matchId });
    expect((await late.on("spectate.state")).d).toEqual(end.d);
    await expect(late.send("spectate.subscribe", { matchId: randomUUID() })).rejects.toThrow("NOT_FOUND");
  }, 40_000);
});

describe("a socket", () => {
  const refused = async (client: Client, headers: Record<string, string>): Promise<number> =>
    client.connect(headers).then(
      () => 101,
      (error: Error) => Number(/(\d{3})/.exec(error.message)?.[1])
    );

  it("is refused to pages on other sites, and without a session", async () => {
    const client = new Client(server.url);
    await client.login();
    for (const origin of ["https://evil.example", "http://duskchess.test", `${ORIGIN}.evil.example`, `${ORIGIN}:444`, "null", ""]) {
      expect(await refused(client, { origin })).toBe(403);
    }
    expect(await refused(client, { cookie: "" })).toBe(401);
    expect(await refused(client, { cookie: "duskchess=forged" })).toBe(401);
    expect(await refused(client, {})).toBe(101);
    const bare = new WebSocket(`${server.url.replace("http", "ws")}/ws`, { headers: { cookie: client.cookie } });
    await expect(new Promise((_, reject) => bare.once("error", reject))).rejects.toThrow("403");
  });

  it("is limited to 5 per visitor and 20 per address", async () => {
    const client = new Client(server.url);
    await client.login();
    for (let i = 0; i < 5; i++) expect(await refused(client, {})).toBe(101);
    expect(await refused(client, {})).toBe(429);
    const others = await Promise.all(Array.from({ length: 3 }, () => server.client({ ip: client.ip })));
    for (const other of others) for (let i = 0; i < 4; i++) expect(await refused(other, {})).toBe(101);
    expect(await refused(await server.client().then((c) => Object.assign(new Client(server.url, client.ip), { cookie: c.cookie })), {})).toBe(429);
  });

  it("may be opened 30 times a minute per address, and past that the database isn't even asked", async () => {
    const ip = nextIp();
    const client = new Client(server.url, ip);
    await client.login();
    const db = server.db as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = db;
    let lookups = 0;
    db.query = (...args) => {
      if (String(args[0]).includes("token_hash = $1")) lookups++;
      return query.apply(server.db, args);
    };
    try {
      // A cookie of no session is enough to make the server look for one.
      const forged = await Promise.all(Array.from({ length: 40 }, () => refused(new Client(server.url, ip), { cookie: "duskchess=forged" })));
      expect([401, 429].map((code) => forged.filter((c) => c === code).length)).toEqual([30, 10]);
      expect(lookups).toBe(30);
      expect(await refused(client, {})).toBe(429);
      expect(lookups).toBe(30);
      // It is the address that waits, not everyone.
      expect(await refused(Object.assign(new Client(server.url), { cookie: client.cookie }), {})).toBe(101);
    } finally {
      db.query = query;
    }
    await server.clock.advance(2_100);
    expect(await refused(client, {})).toBe(101);
  });

  it("closes on a frame over 4 KB, and answers everything else that is malformed", async () => {
    const client = await server.client();
    const bad = async (data: string | Buffer) => {
      const from = client.mark;
      client.socket.send(data);
      return (await client.on("error", () => true, from)) as { id: string | null; d: { code: string } };
    };
    for (const data of ["{", "[]", '"hi"', JSON.stringify({ v: 1, t: "lobby.subscribe", d: {} }), Buffer.from([1, 2, 3])]) {
      expect(await bad(data)).toMatchObject({ id: null, d: { code: "BAD_MESSAGE" } });
    }
    const id = randomUUID();
    expect(await bad(JSON.stringify({ v: 1, id, t: "lobby.subscribe", d: { x: 1 } }))).toMatchObject({ id, d: { code: "BAD_MESSAGE" } });
    expect(await bad(JSON.stringify({ v: 1, id, t: "seek.create", d: { ...CASUAL, kind: "STAKED", stakeLux: "1e9" } }))).toMatchObject({ id });
    await client.send("lobby.subscribe");
    client.socket.send("x".repeat(4_097));
    await expect.poll(() => client.closed).toBe(1009);
  });

  it("is told to slow down, with how long to wait", async () => {
    const retry = async (client: Client, t: string, d: unknown): Promise<number> => {
      const id = randomUUID();
      const from = client.mark;
      await client.send(t, d, id).catch(() => {});
      const reply = client.log.slice(from).find((m) => m.t === "error" && m.id === id);
      return reply?.t === "error" && reply.d.code === "RATE_LIMITED" ? reply.d.retryAfterMs! : 0;
    };
    const chatty = await server.client();
    for (let i = 0; i < 30; i++) expect(await retry(chatty, "match.state", { matchId: randomUUID() })).toBe(0);
    expect(await retry(chatty, "match.state", { matchId: randomUUID() })).toBeGreaterThan(0);
    // Moves have their own allowance: 20 at once, then 10 a second.
    const move = () => ({ matchId: randomUUID(), ply: 1, uci: "e2e4", clientMoveId: randomUUID() });
    const waits = await Promise.all(Array.from({ length: 30 }, () => retry(chatty, "match.move", move())));
    expect(waits.filter((w) => w === 0).length).toBeGreaterThanOrEqual(20);
    expect(waits.filter((w) => w > 0).length).toBeGreaterThanOrEqual(5);

    const opener = await server.client();
    for (let i = 0; i < 6; i++) expect(await retry(opener, "seek.create", CASUAL)).toBe(0);
    expect(await retry(opener, "seek.create", CASUAL)).toBeGreaterThan(5_000);
    const joiner = await server.client();
    for (let i = 0; i < 10; i++) expect(await retry(joiner, "seek.join", { code: "0000000000" })).toBe(0);
    expect(await retry(joiner, "seek.join", { code: "0000000000" })).toBeGreaterThan(1_000);
    await server.clock.advance(11_000);
    expect(await retry(chatty, "match.state", { matchId: randomUUID() })).toBe(0);
  });
});
