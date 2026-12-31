/** Logging in with a wallet, cookies, health and the static pages. */
import { authChallenge, healthResponse, type AuthChallenge } from "@duskchess/protocol";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashIp, networkOf, signAuthPayload } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { ALICE, BOB, CASUAL, Client, createSchema, fakeVerifier, loseNextCommit, newAccount, ORIGIN, seat, startTestServer, walletLogin, walletSigns, type TestServer } from "./helpers.ts";

/** The site may have more than one address. */
const SECOND = "https://www.duskchess.test";
let schema: Awaited<ReturnType<typeof createSchema>>;
let server: TestServer;
let pages: string;
const seen: { account: string; payloadHex: string; signatureHex: string }[] = [];
beforeAll(async () => {
  schema = await createSchema();
  pages = await mkdtemp(join(tmpdir(), "duskchess-web-"));
  await writeFile(join(pages, "index.html"), "<title>DuskChess</title>");
  await writeFile(join(pages, "app.js"), "export {};");
  const verifySignature = async (login: (typeof seen)[number]) => (seen.push(login), fakeVerifier(login));
  server = await startTestServer(schema.schema, { webDist: pages, allowedOrigins: [ORIGIN, SECOND] }, { verifySignature });
});
afterAll(async () => {
  await server.stop();
  await schema.drop();
  await rm(pages, { recursive: true });
});

describe("a wallet login", () => {
  const challenge = async (client: Client): Promise<AuthChallenge> => authChallenge.parse((await client.http("GET", "/api/auth/challenge")).body);
  const verify = (client: Client, body: object) => client.http("POST", "/api/auth/verify", body);
  type Signed = ReturnType<typeof walletSigns>;

  it("binds the account that signed our challenge, and shows it nowhere else", async () => {
    const client = await server.client();
    const asked = await challenge(client);
    expect(asked).toMatchObject({ domain: "duskchess.test", uri: ORIGIN, chainId: "dusk:2" });
    expect(Date.parse(asked.expiresAt) - Date.parse(asked.issuedAt)).toBe(300_000);
    const account = newAccount();
    const signed = walletSigns(account, asked);
    // The wallet refuses to sign more than 512 bytes.
    expect(Buffer.byteLength(signed.message)).toBeLessThanOrEqual(512);
    const reply = await verify(client, signed);
    expect([reply.status, reply.body.account]).toEqual([200, account]);
    expect(seen.at(-1)).toEqual({ account, payloadHex: signAuthPayload(account, signed.message), signatureHex: "ab".repeat(48) });
    await expect.poll(() => client.closed).toBe(4001);
    await client.connect();
    const { seekId, code } = await client.send("seek.create", CASUAL);
    const lobby = await server.client();
    await lobby.send("lobby.subscribe");
    await lobby.on("lobby.snapshot", (d) => d.seeks.some((s) => s.seekId === seekId));
    expect(JSON.stringify([lobby.log, (await lobby.http("GET", `/api/invite/${code}`)).body])).not.toContain(account);
  });

  it("builds the exact bytes dusk-core signs for that message", () => {
    // Made with dusk-core 1.6.0: Transaction::moonlight(key 2, to itself, 0, 0, 1, 1, nonce 0, chain 0, memo).
    // `chain-helper verify-auth` accepts this payload with the signature
    // 81de0db87cb58dd57f21135943ec9c0cda11213900af6aa9ebc4774b5c2035294342f15b0254993762580a184fe8eee8.
    const message = [
      "Dusk Connect SignAuth v1",
      `Account: ${ALICE}`,
      "Statement: Log in to DuskChess (testnet). This moves no funds.",
      "URI: https://duskchess.test",
      "Chain ID: dusk:2",
      "Nonce: AAECAwQFBgcICQoLDA0ODxAREhMUFRYX",
      "Issued At: 2027-01-01T00:00:00.000Z",
      "Expiration Time: 2027-01-01T00:05:00.000Z",
    ].join("\n");
    const payload = signAuthPayload(ALICE, message);
    expect(payload).toHaveLength(1058);
    expect(createHash("sha256").update(Buffer.from(payload, "hex")).digest("hex")).toBe("71b9c888dc2b2d811c7b2a69c28719cb63c4467ca22b53054e03f643fe0081ae");
  });

  it("signs the bytes of a transaction that can never be valid", () => {
    const payload = Buffer.from(signAuthPayload(ALICE, "hi"), "hex");
    expect(payload).toHaveLength(1 + 96 + 5 * 8 + 2);
    expect(payload[0]).toBe(0);
    // value 0, deposit 0, gas limit 1, gas price 1, nonce 0
    expect([0, 1, 2, 3, 4].map((i) => payload.readBigUInt64LE(97 + i * 8))).toEqual([0n, 0n, 1n, 1n, 0n]);
    expect(payload.subarray(137).toString()).toBe("hi");
  });

  it.each<[string, (c: AuthChallenge) => Signed]>([
    ["another site", (c) => walletSigns(BOB, c, "https://evil.example")],
    ["another address of ours than the one that asked", (c) => walletSigns(BOB, c, SECOND)],
    ["our address over http", (c) => walletSigns(BOB, c, ORIGIN.replace("https", "http"))],
    ["mainnet", (c) => walletSigns(BOB, c, ORIGIN, "dusk:1")],
    ["another nonce", (c) => walletSigns(BOB, { ...c, nonce: "x".repeat(32) })],
    ["another expiry", (c) => walletSigns(BOB, { ...c, expiresAt: "2099-01-01T00:00:00.000Z" })],
    ["another statement", (c) => walletSigns(BOB, { ...c, statement: "Free tokens" })],
    ["another account than the one it claims", (c) => ({ ...walletSigns(BOB, c), account: ALICE })],
    ["a wrong signature", (c) => ({ ...walletSigns(BOB, c), signature: `0x${"cd".repeat(48)}` })],
    ["a signature of the wrong length", (c) => ({ ...walletSigns(BOB, c), signature: "0xab" })],
    ["an extra line", (c) => ({ ...walletSigns(BOB, c), message: `${walletSigns(BOB, c).message}\nAdmin: yes` })],
    // A hostile page can put any text into the statement, line breaks included, but not remove the wallet's own lines.
    [
      "our lines smuggled in through the statement",
      (c) => {
        const ours = walletSigns(BOB, c).message.split("\n").slice(3).join("\n");
        return walletSigns(BOB, { ...c, statement: `${c.statement}\n${ours}` }, "https://evil.example");
      },
    ],
  ])("is refused for %s, and the challenge is used up", async (_, sign) => {
    const client = await server.client();
    const asked = await challenge(client);
    expect(await verify(client, sign(asked))).toMatchObject({ status: 401, body: { error: "LOGIN_REFUSED" } });
    expect((await verify(client, walletSigns(BOB, asked))).status).toBe(401);
    expect((await client.http("POST", "/api/session")).body.account).toBeNull();
  });

  it("works once, for one session, for 5 minutes", async () => {
    const [mine, theirs] = [await server.client(), await server.client()];
    const signed = walletSigns(BOB, await challenge(mine));
    expect((await verify(theirs, signed)).status).toBe(401);
    expect((await verify(mine, signed)).status).toBe(200);
    expect((await verify(mine, signed)).status).toBe(401);
    const late = walletSigns(BOB, await challenge(theirs));
    await server.clock.advance(300_100);
    expect((await verify(theirs, late)).status).toBe(401);
  });

  it("replaces the cookie, so one that was planted before is worthless", async () => {
    const client = await server.client();
    const planted = client.cookie;
    await walletLogin(client, newAccount());
    expect(client.cookie).not.toBe(planted);
    const thief = Object.assign(new Client(server.url), { cookie: planted });
    expect((await thief.http("GET", "/api/auth/challenge")).status).toBe(401);
  });

  it("belongs to the address the visitor was on when they asked", async () => {
    const client = new Client(server.url);
    await client.login();
    const ask = async (headers: Record<string, string>) => client.http("GET", "/api/auth/challenge", undefined, headers);
    const second = await ask({ origin: SECOND });
    expect(second.body).toMatchObject({ uri: SECOND, domain: "www.duskchess.test" });
    const signed = walletSigns(newAccount(), second.body, SECOND);
    expect((await client.http("POST", "/api/auth/verify", signed, { origin: SECOND })).status).toBe(200);
    // Asked on one of our addresses, signed on the other: neither way round is a login.
    for (const [asked, signedOn] of [[ORIGIN, SECOND], [SECOND, ORIGIN]] as const) {
      const { body } = await ask({ origin: asked });
      expect((await verify(client, walletSigns(newAccount(), body, signedOn))).status).toBe(401);
    }
    expect(await ask({ origin: "https://evil.example" })).toMatchObject({ status: 403, body: { error: "BAD_ORIGIN" } });
  });

  it("works for a browser, which leaves Origin out of a GET to its own site", async () => {
    const other = await createSchema();
    const live = await startTestServer(other.schema, { production: true, allowedOrigins: [ORIGIN, SECOND] }, { verifySignature: fakeVerifier });
    try {
      const session = await fetch(`${live.url}/api/session`, { method: "POST", headers: { origin: ORIGIN } });
      const cookie = session.headers.getSetCookie()[0]!.split(";")[0]!;
      // `fetch` won't send another Host than the one it connects to.
      const get = (headers: Record<string, string>) =>
        live.app.inject({ method: "GET", url: "/api/auth/challenge", headers: { cookie, ...headers } }).then((r) => [r.statusCode, r.json().uri ?? r.json().error]);
      expect(await get({ host: "duskchess.test" })).toEqual([200, ORIGIN]);
      expect(await get({ host: "www.duskchess.test" })).toEqual([200, SECOND]);
      expect(await get({ host: "evil.example" })).toEqual([403, "BAD_ORIGIN"]);
      expect(await get({ host: "duskchess.test", origin: "https://evil.example" })).toEqual([403, "BAD_ORIGIN"]);
    } finally {
      await live.stop();
      await other.drop();
    }
    // In development the page may be served from anywhere, so the first address stands in.
    const client = await server.client();
    const dev = await server.app.inject({ method: "GET", url: "/api/auth/challenge", headers: { cookie: client.cookie, host: "127.0.0.1:9" } });
    expect(dev.json()).toMatchObject({ uri: ORIGIN });
  });

  it("closes the sockets of the old cookie at once, and nothing more they say counts", async () => {
    const { white, black, matchId } = await seat(server);
    const account = newAccount();
    await walletLogin(white, account).catch(() => {});
    // Logging in is refused in a game with another account, so nothing was closed.
    expect([white.closed, (await white.http("POST", "/api/session")).body.account]).toEqual([null, null]);
    await black.send("match.resign", { matchId });
    await white.on("match.state", (d) => d.end !== null);
    await walletLogin(white, account);

    // The same account may log in again during a game. A thief with the cookie from before has a socket of their own.
    const joiner = await server.client();
    const { seekId } = await white.send("seek.create", CASUAL);
    const game = (await joiner.send("seek.join", { seekId })).matchId!;
    const thief = Object.assign(new Client(server.url), { cookie: white.cookie });
    await thief.connect();
    await thief.on("match.state", (d) => d.matchId === game);
    const old = [white.socket, thief.socket];
    // One that ignores the close and goes on talking, as a hand-written client could.
    let hungUp = false;
    (thief.socket as unknown as { _receiver: { removeAllListeners(event: string): void } })._receiver.removeAllListeners("conclude");
    thief.socket.once("close", () => (hungUp = true));
    const from = thief.mark;
    await walletLogin(white, account);
    expect(white.socket).not.toBe(old[0]);
    expect(hungUp).toBe(false);
    thief.socket.send(JSON.stringify({ v: 1, id: "3f2b8c1e-0f5a-4a56-9d6e-1c2b3a4d5e6f", t: "match.resign", d: { matchId: game } }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(thief.log.slice(from)).toEqual([]);
    const { d } = await white.on("match.state", (s) => s.matchId === game && s.phase === "LIVE", white.mark - 1);
    expect(d.end).toBeNull();
    thief.socket.terminate();
    // The old cookie opens nothing any more.
    await expect(thief.connect()).rejects.toThrow("401");
    await joiner.send("match.resign", { matchId: game });
  });

  it("closes them too if the login was stored and only the answer got lost", async () => {
    const client = await server.client();
    const challengeFor = await challenge(client);
    loseNextCommit(server);
    expect((await verify(client, walletSigns(newAccount(), challengeFor))).status).toBe(503);
    await expect.poll(() => client.closed).toBe(4001);
  });

  it("doesn't let an upgrade slip through that began before the login", async () => {
    const client = new Client(server.url);
    await client.login();
    const late = Object.assign(new Client(server.url), { cookie: client.cookie });
    // The upgrade has passed its check, and the login finishes before the socket is open.
    const db = server.db as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = db;
    let first = true;
    db.query = async (...args) => {
      const reply = await query.apply(server.db, args);
      if (first && String(args[0]).includes("token_hash = $1")) {
        first = false;
        db.query = query;
        await walletLogin(client, newAccount());
      }
      return reply;
    };
    try {
      await late.connect();
      await expect.poll(() => late.closed).toBe(4001);
    } finally {
      db.query = query;
    }
  });

  it("can't swap accounts in the middle of a game", async () => {
    const { white, matchId } = await seat(server);
    const signed = walletSigns(newAccount(), await challenge(white));
    expect(await verify(white, signed)).toMatchObject({ status: 409, body: { error: "ALREADY_IN_MATCH" } });
    await white.send("match.resign", { matchId });
  });

  it("refuses malformed bodies and visitors without a session", async () => {
    const client = await server.client();
    for (const body of [{}, { account: BOB }, { ...walletSigns(BOB, await challenge(client)), admin: true }]) {
      expect(await verify(client, body)).toMatchObject({ status: 400, body: { error: "BAD_REQUEST" } });
    }
    expect((await new Client(server.url).http("GET", "/api/auth/challenge")).status).toBe(401);
  });
});

describe("HTTP", () => {
  it("sets a cookie that scripts can't read, and secure ones in production", async () => {
    const raw = await fetch(`${server.url}/api/session`, { method: "POST", headers: { origin: ORIGIN } });
    expect(raw.headers.get("set-cookie")).toMatch(/^duskchess=[\w-]{43}; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Lax$/);
    // A database of its own: a second server on this one would take the games over.
    const other = await createSchema();
    const live = await startTestServer(other.schema, { production: true });
    const post = (headers: Record<string, string>) => fetch(`${live.url}/api/session`, { method: "POST", headers });
    // Every browser says where a POST comes from, so one that doesn't isn't our page.
    for (const headers of [{}, { origin: "null" }, { origin: "https://evil.example" }] as Record<string, string>[]) {
      const refused = await post(headers);
      expect([refused.status, await refused.json(), refused.headers.get("set-cookie")]).toEqual([403, { error: "BAD_ORIGIN" }, null]);
    }
    const secure = await post({ origin: ORIGIN });
    expect(secure.headers.get("set-cookie")).toMatch(/^__Host-duskchess=[\w-]{43}; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    await live.stop();
    await other.drop();
  });

  it("keeps the visitor's session, and refuses writes from other sites", async () => {
    const client = await server.client();
    expect((await client.http("POST", "/api/session")).body.handle).toBe(client.session.handle);
    expect(await client.http("POST", "/api/session", undefined, { origin: "https://evil.example" })).toMatchObject({ status: 403, body: { error: "BAD_ORIGIN" } });
  });

  it("forgets a visitor after 30 days, even if the row is still there", async () => {
    const client = new Client(server.url);
    await client.login();
    const { handle } = client.session;
    const lastSeen = (ago: string) =>
      server.db.query("UPDATE sessions SET last_seen_at = now() - $1::interval WHERE token_hash = $2", [ago, createHash("sha256").update(client.cookie.split("=")[1]!).digest()]);
    await lastSeen("29 days 23 hours");
    expect((await client.http("POST", "/api/session")).body.handle).toBe(handle);
    await lastSeen("30 days 1 second");
    const old = client.cookie;
    expect((await client.http("GET", "/api/auth/challenge")).status).toBe(401);
    await expect(client.connect()).rejects.toThrow("401");
    expect((await client.http("POST", "/api/session")).status).toBe(200);
    expect(client.cookie).not.toBe(old);
  });

  it("limits requests per address", async () => {
    const client = new Client(server.url);
    const codes = await Promise.all(Array.from({ length: 35 }, () => client.http("GET", "/api/invite/0000000000").then((r) => r.status)));
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(4);
    expect((await new Client(server.url).http("GET", "/api/invite/0000000000")).status).toBe(404);
  });

  it("says in words how everything is", async () => {
    const reply = await new Client(server.url).http("GET", "/healthz");
    expect(reply.status).toBe(200);
    expect(healthResponse.parse(reply.body)).toEqual({ ok: true, database: "ok", engine: "not configured", signer: "not configured", node: "not configured", relayer: { enabled: false, callsToday: 0, callsPerDay: 200 } });
  });

  it("serves the built page, and its own router's paths, but never in place of the API", async () => {
    const get = async (path: string) => {
      const reply = await fetch(server.url + path);
      return [reply.status, reply.headers.get("content-type")?.split(";")[0], await reply.text()];
    };
    for (const path of ["/", "/join/7K3MQ9XV2C", "/licences?x=1"]) expect(await get(path)).toEqual([200, "text/html", "<title>DuskChess</title>"]);
    expect((await get("/app.js"))[2]).toBe("export {};");
    for (const path of ["/missing.js", "/api/nothing", "/../package.json", "/%2e%2e/package.json"]) expect((await get(path))[0]).toBe(404);
  });

  it("has no record of a game that is running or doesn't exist", async () => {
    const { white, matchId } = await seat(server);
    for (const [path, status] of [[matchId, 409], ["00112233-4455-6677-8899-aabbccddeeff", 404], ["nonsense", 404]] as const) {
      expect((await white.http("GET", `/api/matches/${path}/record`)).status).toBe(status);
    }
    await white.send("match.resign", { matchId });
  });
});

describe("addresses", () => {
  it("count as one per IPv4 or IPv6 /64, however they are written", () => {
    expect(networkOf("203.0.113.9")).toBe("203.0.113.9");
    expect(networkOf("::ffff:203.0.113.9")).toBe("203.0.113.9");
    const home = networkOf("2001:db8:1:2:3:4:5:6");
    for (const same of ["2001:db8:1:2::1", "2001:0DB8:0001:0002::", "2001:db8:1:2:ffff:ffff:ffff:ffff"]) expect(networkOf(same)).toBe(home);
    expect(networkOf("2001:db8:1:3::1")).not.toBe(home);
    expect(networkOf("::1")).toBe("0:0:0:0::/64");
  });

  it("are stored only as keyed hashes", async () => {
    expect(hashIp("a".repeat(32), "203.0.113.9")).toHaveLength(32);
    expect(hashIp("a".repeat(32), "203.0.113.9").equals(hashIp("b".repeat(32), "203.0.113.9"))).toBe(false);
    const client = await server.client();
    const { rows } = await server.db.query("SELECT s::text AS row FROM sessions s");
    expect(rows.length).toBeGreaterThan(0);
    for (const { row } of rows) {
      expect(row).not.toContain(client.ip);
      expect(row).not.toContain(client.cookie.split("=")[1]);
    }
  });
});

describe("configuration", () => {
  const env = { DATABASE_URL: "postgresql://x", ALLOWED_ORIGINS: "https://a.example", SERVER_SECRET: "s".repeat(32) };
  const escrow = {
    NODE_URL: "https://node.example",
    ESCROW_CONTRACT_ID: "ce".repeat(32),
    ESCROW_DRIVER_PATH: "driver.wasm",
    ESCROW_DRIVER_SHA256: "ab".repeat(32),
    SIGNER_URL: "http://signer.internal",
    SIGNER_TOKEN: "t",
  };

  it("keeps public staked tables off unless told otherwise", () => {
    expect(loadConfig(env)).toMatchObject({ publicStakedLobbyEnabled: false, escrow: null, proxyTrust: "direct", trustedProxies: [], georgeAccounts: [] });
    expect(loadConfig({ ...env, PUBLIC_STAKED_LOBBY_ENABLED: "true", GEORGE_ACCOUNTS: `${ALICE}, ${BOB}` })).toMatchObject({
      publicStakedLobbyEnabled: true,
      georgeAccounts: [ALICE, BOB],
    });
    expect(() => loadConfig({ ...env, PUBLIC_STAKED_LOBBY_ENABLED: "yes" })).toThrow();
  });

  it("refuses half an escrow, sloppy origins, short secrets and plain http in production", () => {
    expect(loadConfig({ ...env, ...escrow }).escrow).toMatchObject({ contractId: "ce".repeat(32) });
    expect(() => loadConfig({ ...env, ...escrow, SIGNER_TOKEN: undefined })).toThrow(/signerToken missing/);
    for (const origins of ["", "https://a.example/", "a.example", "*"]) expect(() => loadConfig({ ...env, ALLOWED_ORIGINS: origins })).toThrow();
    expect(() => loadConfig({ ...env, SERVER_SECRET: "short" })).toThrow();
    expect(() => loadConfig({ ...env, NODE_ENV: "production", ALLOWED_ORIGINS: "http://a.example" })).toThrow(/https/);
  });
});
