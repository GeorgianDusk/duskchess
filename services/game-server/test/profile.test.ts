import { AVATAR_IDS, httpError, inviteView, matchRecordResponse, sessionResponse } from "@duskchess/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALICE, BOB, CASUAL, Client, createSchema, fakeVerifier, play, startTestServer, walletLogin, type TestServer } from "./helpers.ts";

let schema: Awaited<ReturnType<typeof createSchema>>;
let server: TestServer;
beforeAll(async () => {
  schema = await createSchema();
  server = await startTestServer(schema.schema, { production: true, georgeAccounts: [ALICE] }, { verifySignature: fakeVerifier });
});
afterAll(async () => {
  await server.stop();
  await schema.drop();
});

const patch = (client: Client, body: unknown) => client.http("PATCH", "/api/profile", body);
const profile = { handle: "Silver Rook", avatar: "elf" };
const watch = async (client: Client) => {
  const from = client.mark;
  await client.send("lobby.subscribe");
  return (await client.on("lobby.snapshot", () => true, from)).d;
};

describe("PATCH /api/profile", () => {
  it("requires a current session and an allowed production Origin", async () => {
    const visitor = new Client(server.url);
    expect(await patch(visitor, profile)).toMatchObject({ status: 401, body: { error: "NO_SESSION" } });
    await visitor.login();
    for (const origin of [undefined, "null", "https://other.example"]) {
      const result = await server.app.inject({
        method: "PATCH", url: "/api/profile", payload: profile,
        headers: { cookie: visitor.cookie, ...(origin ? { origin } : {}) },
      });
      expect([result.statusCode, result.json()]).toEqual([403, { error: "BAD_ORIGIN" }]);
    }
    expect((await visitor.http("POST", "/api/session")).body).toEqual(visitor.session);
  });

  it("shares the HTTP rate limit with the other API routes", async () => {
    const client = new Client(server.url);
    await client.login();
    const replies = await Promise.all(Array.from({ length: 36 }, () => patch(client, {})));
    const blocked = replies.find((r) => r.status === 429);
    expect(httpError.parse(blocked?.body)).toMatchObject({ error: "RATE_LIMITED", retryAfterMs: expect.any(Number) });
  });

  it("rejects malformed or disallowed changes without modifying the session", async () => {
    const client = await server.client();
    for (const body of [
      {}, { handle: "Knight" }, { avatar: null }, { ...profile, avatar: "dragon" }, { ...profile, account: ALICE },
      ...["", "ab", "x".repeat(21), "x".repeat(33), "A  B", "x<y", "A_d-min", "george", "Shit King"].map((handle) => ({ ...profile, handle })),
    ]) {
      const reply = await patch(client, body);
      expect([reply.status, httpError.parse(reply.body)]).toEqual([400, { error: "BAD_REQUEST" }]);
    }
    expect((await client.http("POST", "/api/session")).body).toEqual(client.session);
  });

  it("persists trimmed names, all five avatars and a reset through a reload", async () => {
    const client = await server.client();
    expect(client.session.avatar).toBeNull();
    for (const avatar of [...AVATAR_IDS, null]) {
      const reply = await patch(client, { handle: "  Blue_Knight-2 ", avatar });
      expect(reply.status).toBe(200);
      expect(reply.headers.get("cache-control")).toBe("no-store");
      expect(sessionResponse.parse(reply.body)).toEqual({ handle: "Blue_Knight-2", avatar, openSeek: null, activeMatchId: null, account: null });
      expect((await client.http("POST", "/api/session")).body).toEqual(reply.body);
    }
  });

  it("also enforces length and preset membership in PostgreSQL", async () => {
    const client = await server.client();
    await patch(client, { handle: "TestPlayer", avatar: "dwarf" });
    for (const [handle, avatar] of [["ab", null], ["x".repeat(21), "ent"], ["Good", "dragon"]]) {
      await expect(server.db.query("UPDATE sessions SET handle = $1, avatar = $2 WHERE handle = 'TestPlayer'", [handle, avatar]))
        .rejects.toMatchObject({ code: "23514" });
    }
  });

  it("reserves George for configured wallets and releases the name on account change", async () => {
    const [owner, watcher] = await Promise.all([server.client(), server.client()]);
    await watch(watcher);
    const name = { handle: "George", avatar: "wizard" };
    await walletLogin(owner, BOB);
    expect((await patch(owner, name)).status).toBe(400);
    expect((await patch(owner, { ...name, handle: "G-e o_rge" })).status).toBe(400);
    await walletLogin(owner, ALICE);
    const table = await owner.send("seek.create", CASUAL);
    expect((await patch(owner, name)).body).toMatchObject({ ...name, account: ALICE, openSeek: table });
    const updated = await watcher.on("lobby.seek.upsert", (d) => d.seekId === table.seekId && d.handle === name.handle);
    expect(updated.d).toMatchObject({ ...name, pinned: false, version: 2 });
    expect((await watch(watcher)).george).toEqual({ state: "away" });
    await walletLogin(owner, BOB);
    expect(owner.session).toMatchObject({ handle: /^Guest \d{4}$/, avatar: name.avatar });
    await watcher.on("lobby.seek.upsert", (d) => d.seekId === table.seekId && d.handle === owner.session.handle && d.version === 3);
    await owner.send("seek.cancel", { seekId: table.seekId });
  });

  it.each(["PUBLIC", "PRIVATE"])("refreshes a %s seek in every owner tab, snapshot and invitation", async (visibility) => {
    const [owner, watcher] = await Promise.all([server.client(), server.client()]);
    const tab = new Client(server.url);
    tab.cookie = owner.cookie;
    await tab.connect();
    await Promise.all([owner, tab, watcher].map(watch));
    const table = await owner.send("seek.create", { ...CASUAL, visibility });
    const original = await owner.on("lobby.seek.upsert", (d) => d.seekId === table.seekId);
    expect(original.d).toMatchObject({ version: 1, avatar: null });
    expect((await patch(tab, profile)).body).toEqual({ ...owner.session, ...profile, openSeek: table });
    for (const client of [owner, tab, ...(visibility === "PUBLIC" ? [watcher] : [])]) {
      const update = await client.on("lobby.seek.upsert", (d) => d.seekId === table.seekId && d.version > 1);
      expect(update.d).toEqual({ ...original.d, ...profile, version: 2 });
      expect((await watch(client)).seeks).toContainEqual(update.d);
    }
    if (visibility === "PRIVATE") {
      await watch(watcher);
      expect(JSON.stringify(watcher.log)).not.toContain(table.seekId);
    }
    const invite = await watcher.http("GET", `/api/invite/${table.code}`);
    expect(inviteView.parse(invite.body)).toMatchObject({ ...profile, ...table, status: "OPEN" });
    await owner.send("seek.cancel", { seekId: table.seekId });
    expect((await tab.on("lobby.seek.remove", (d) => d.seekId === table.seekId)).d.version).toBe(3);
  });

  it("updates player and delayed spectator views while keeping the finished record and hash unchanged", async () => {
    const [white, black, watcher] = await Promise.all([server.client(), server.client(), server.client()]);
    await watch(watcher);
    await patch(white, profile);
    const { seekId } = await white.send("seek.create", CASUAL);
    expect((await watcher.on("lobby.seek.upsert", (d) => d.seekId === seekId)).d).toMatchObject(profile);
    const id = (await black.send("seek.join", { seekId })).matchId!;
    const initial = { white: profile.handle, whiteAvatar: "elf", black: black.session.handle, blackAvatar: null };
    expect((await black.on("match.state")).d).toMatchObject(initial);
    await play(white, black, id, "e2e4 e7e5");
    expect((await patch(black, { handle: "Oak", avatar: "ent" })).body).toMatchObject({ activeMatchId: id, openSeek: null });
    const current = { ...initial, black: "Oak", blackAvatar: "ent" };
    for (const player of [white, black]) {
      expect((await player.on("match.state", (d) => d.black === "Oak")).d).toMatchObject({ ...current, ply: 2 });
    }
    expect((await watch(watcher)).live).toEqual([]);
    await server.clock.advance(32_000);
    expect((await watch(watcher)).live).toContainEqual(expect.objectContaining({ ...current, matchId: id }));
    await patch(white, { ...profile, avatar: "dwarf" });
    await server.clock.advance(1_200);
    await watcher.on("lobby.live", (d) => d.live.some((card) => card.matchId === id && card.whiteAvatar === "dwarf"));
    await black.send("match.resign", { matchId: id });
    const ended = (await white.on("match.state", (d) => d.phase === "ENDED")).d;
    const record = async () => matchRecordResponse.parse((await white.http("GET", `/api/matches/${id}/record`)).body);
    const before = await record();
    expect(before.gameHash).toBe(ended.end!.gameHash);
    await patch(white, { handle: "Birch", avatar: null });
    await white.send("match.state", { matchId: id });
    expect((await white.on("match.state", (d) => d.white === "Birch")).d).toMatchObject({ whiteAvatar: null, blackAvatar: "ent", end: ended.end });
    const after = await record();
    expect(after).toMatchObject({ gameHash: before.gameHash, record: before.record });
    expect(after.pgn).toContain('[White "Birch"]');
    expect(after.pgn).toContain('[Black "Oak"]');
  });
});
