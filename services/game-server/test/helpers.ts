/** A real server on a real port and a real database, with a clock that tests can push forward. */
import { parseClientMessage, serverMessage, type ServerMessage, type ServerMessageOf, type ServerMessageType, type AuthChallenge, type SessionResponse } from "@duskchess/protocol";
import { hexToAccount } from "@dusk-network/connect";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { expect } from "vitest";
import WebSocket from "ws";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type ServerConfig } from "../src/config.ts";
import { DATABASE_URL } from "./database-url.ts";
import { startServer, type GameServer, type Services } from "../src/server.ts";

export const ORIGIN = "https://duskchess.test";

/** Real time that can also jump. `advance` fires everything that falls due on the way, in order. */
export class TestClock implements Clock {
  #skippedNs = 0n;
  readonly #due = new Set<{ atNs: bigint; run: () => void; timer: NodeJS.Timeout }>();

  nowNs = (): bigint => process.hrtime.bigint() + this.#skippedNs;
  wallMs = (): number => Date.now() + Number(this.#skippedNs / 1_000_000n);

  after = (ms: number, run: () => void): (() => void) => {
    const entry = { atNs: this.nowNs() + BigInt(Math.max(0, Math.ceil(ms))) * 1_000_000n, run, timer: undefined as unknown as NodeJS.Timeout };
    this.#due.add(entry);
    this.#arm(entry);
    return () => {
      clearTimeout(entry.timer);
      this.#due.delete(entry);
    };
  };

  /**
   * Jumps ahead and fires every timer on the way at its own time, in order. Between steps of at most 2.5 s, the
   * work they started gets a moment of real time, so pings are answered and rows are written.
   */
  async advance(ms: number): Promise<void> {
    const target = this.nowNs() + BigInt(ms) * 1_000_000n;
    const jump = (to: bigint): void => {
      const now = this.nowNs();
      if (to > now) this.#skippedNs += to - now;
    };
    for (let done = false; !done; ) {
      const step = this.nowNs() + 2_500_000_000n;
      const until = step < target ? step : target;
      done = until === target;
      for (;;) {
        const next = [...this.#due].filter((e) => e.atNs <= until).sort((a, b) => (a.atNs < b.atNs ? -1 : 1))[0];
        if (!next) break;
        jump(next.atNs);
        clearTimeout(next.timer);
        this.#due.delete(next);
        next.run();
      }
      jump(until);
      await new Promise((resolve) => setTimeout(resolve, process.env.CI ? 25 : 10));
    }
    for (const entry of this.#due) this.#arm(entry);
  }

  #arm(entry: { atNs: bigint; run: () => void; timer: NodeJS.Timeout }): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      this.#due.delete(entry);
      entry.run();
    }, Math.max(0, Math.ceil(Number(entry.atNs - this.nowNs()) / 1e6)));
  }
}

/** A schema of its own inside the test database. */
export async function createSchema(): Promise<{ schema: string; admin: pg.Client; drop(): Promise<void> }> {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  return {
    schema,
    admin,
    async drop() {
      await admin.query(`SET client_min_messages = warning; DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

export const testConfig = (change: Partial<ServerConfig> = {}): ServerConfig => ({
  ...loadConfig({ NODE_ENV: "test", DATABASE_URL, ALLOWED_ORIGINS: ORIGIN, SERVER_SECRET: "test-secret-".repeat(4) }),
  // Tests give every client its own address through the header Fly.io's proxy sets.
  proxyTrust: "fly",
  ...change,
});

export type TestServer = GameServer & { url: string; clock: TestClock; client(options?: { ip?: string }): Promise<Client> };

export async function startTestServer(schema: string, config: Partial<ServerConfig> = {}, services: Services = {}): Promise<TestServer> {
  const clock = (services.clock as TestClock | undefined) ?? new TestClock();
  const server = await startServer(testConfig(config), { validate: true, schema, clock, ...services });
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`;
  return { ...server, url, clock, client: (options) => Client.open(url, options) };
}

let addresses = 0;
export const nextIp = (): string => {
  const n = ++addresses;
  return `10.${(process.pid % 200) + 1}.${n >> 8}.${n & 255}`;
};

/** One visitor: a cookie jar, an address and, once connected, a socket. */
export class Client {
  readonly url: string;
  readonly ip: string;
  cookie = "";
  session!: SessionResponse;
  socket!: WebSocket;
  readonly log: ServerMessage[] = [];
  closed: number | null = null;
  readonly #waiting = new Set<() => void>();

  constructor(url: string, ip = nextIp()) {
    this.url = url;
    this.ip = ip;
  }

  static async open(url: string, options: { ip?: string } = {}): Promise<Client> {
    const client = new Client(url, options.ip);
    await client.login();
    await client.connect();
    return client;
  }

  async http(method: "GET" | "POST" | "PATCH", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any; headers: Headers }> {
    const reply = await fetch(this.url + path, {
      method,
      headers: {
        "fly-client-ip": this.ip,
        origin: ORIGIN,
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = reply.headers.getSetCookie()[0];
    if (set) this.cookie = set.split(";")[0]!;
    const text = await reply.text();
    return { status: reply.status, body: text.startsWith("{") ? JSON.parse(text) : text, headers: reply.headers };
  }

  async login(): Promise<void> {
    this.session = (await this.http("POST", "/api/session")).body;
  }

  async connect(headers: Record<string, string> = {}): Promise<void> {
    this.closed = null;
    const socket = new WebSocket(`${this.url.replace("http", "ws")}/ws`, {
      headers: { "fly-client-ip": this.ip, origin: ORIGIN, cookie: this.cookie, ...headers },
    });
    this.socket = socket;
    socket.on("message", (data) => {
      this.log.push(serverMessage.parse(JSON.parse(String(data))));
      this.#waiting.forEach((check) => check());
    });
    socket.on("close", (code) => {
      this.closed = code;
      this.#waiting.forEach((check) => check());
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
  }

  /** Sends one message and returns its `ack` data. Throws the error code otherwise. */
  async send(t: string, d: unknown = {}, id: string = randomUUID()): Promise<Extract<ServerMessage, { t: "ack" }>["d"]> {
    const text = JSON.stringify({ v: 1, id, t, d });
    const from = this.log.length;
    this.socket.send(text);
    const reply = await this.find((m) => (m.t === "ack" || m.t === "error") && m.id === id, from);
    if (reply.t === "error") throw new Error(reply.d.code);
    // Whatever the server accepts has to be valid by the shared schema too.
    expect(parseClientMessage(text).ok).toBe(true);
    return (reply as Extract<ServerMessage, { t: "ack" }>).d;
  }

  /** The first message from `from` on that matches, now or later. */
  find(match: (message: ServerMessage) => boolean, from = 0, timeoutMs = 5_000): Promise<ServerMessage> {
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#waiting.delete(check);
      };
      const check = (): void => {
        const found = this.log.slice(from).find(match);
        if (!found) return;
        done();
        resolve(found);
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`no such message. Last ones: ${this.log.slice(-4).map((m) => JSON.stringify(m).slice(0, 220)).join("\n")}`));
      }, timeoutMs);
      this.#waiting.add(check);
      check();
    });
  }

  on<T extends ServerMessageType>(t: T, match: (d: ServerMessageOf<T>["d"]) => boolean = () => true, from = 0): Promise<ServerMessageOf<T>> {
    return this.find((m) => m.t === t && match(m.d as ServerMessageOf<T>["d"]), from) as Promise<ServerMessageOf<T>>;
  }

  last<T extends ServerMessageType>(t: T): ServerMessageOf<T> | undefined {
    return this.log.findLast((m) => m.t === t) as ServerMessageOf<T> | undefined;
  }

  /** The mark to pass as `from`, so only messages after this point count. */
  get mark(): number {
    return this.log.length;
  }

  move(matchId: string, ply: number, uci: string, clientMoveId: string = randomUUID()) {
    return this.send("match.move", { matchId, ply, uci, clientMoveId });
  }

  async leave(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    const gone = new Promise((resolve) => this.socket.once("close", resolve));
    this.socket.close();
    await gone;
    // The server hears about it a moment later, and a clock jump must not come first.
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

/** Makes every query fail as a dropped connection does, until `back` is called. */
export function outage(server: Pick<GameServer, "db">): () => void {
  const db = server.db as unknown as { query: unknown; connect: unknown };
  const { query, connect } = db;
  db.query = db.connect = () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
  return () => Object.assign(db, { query, connect });
}

/**
 * The database as it is after a failover left the server at a standby: it answers every question and stores nothing. The
 * refusals are PostgreSQL's own (25006). Lasts until `back` is called.
 */
export function standby(server: Pick<GameServer, "db">): () => void {
  type Done = (error: Error | undefined, client?: pg.PoolClient, release?: unknown) => void;
  const db = server.db as unknown as { connect(done?: Done): Promise<pg.PoolClient> | void };
  const { connect } = db;
  let mode = "on";
  const set = (client: pg.PoolClient) => client.query(`SET default_transaction_read_only = ${mode}`);
  // Set again each time a connection is handed out, so none is left read-only afterwards.
  db.connect = (done) => {
    if (!done) return (connect.call(db) as Promise<pg.PoolClient>).then(async (client) => (await set(client), client));
    return connect.call(db, (error, client, release) => {
      if (!client) return done(error, client, release);
      void set(client).then(() => done(undefined, client, release), (failure: Error) => done(failure, client, release));
    });
  };
  return () => void (mode = "off");
}

/** The next transaction is stored, but its answer never arrives. */
export function loseNextCommit(server: Pick<GameServer, "db">): void {
  type Connect = (callback?: unknown) => Promise<pg.PoolClient>;
  const db = server.db as unknown as { connect: Connect };
  const { connect } = db;
  db.connect = async (callback) => {
    // The pool's own `query` asks with a callback. Those are single statements, not transactions.
    if (callback) return connect.call(server.db, callback);
    db.connect = connect;
    const client = await connect.call(server.db);
    return new Proxy(client, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        if (key !== "query") return value.bind(target) as unknown;
        return async (...args: unknown[]) => {
          const reply = (await value.apply(target, args)) as unknown;
          if (args[0] === "COMMIT") throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
          return reply;
        };
      },
    });
  };
}

export const CASUAL = { kind: "CASUAL", visibility: "PUBLIC", time: "3+0", side: "white", stakeLux: "0" } as const;

/** Seats two clients at one casual table. `white` opened it. */
export async function seat(server: TestServer, change: Partial<Record<keyof typeof CASUAL, string>> = {}): Promise<{ white: Client; black: Client; matchId: string }> {
  const [white, black] = await Promise.all([server.client(), server.client()]);
  const { seekId } = await white.send("seek.create", { ...CASUAL, ...change });
  const { matchId } = await black.send("seek.join", { seekId });
  await Promise.all([white, black].map((c) => c.on("match.state", (d) => d.phase === "LIVE")));
  return { white, black, matchId: matchId! };
}

/** Plays moves in turn, each side waiting until it has seen the other's. */
export async function play(white: Client, black: Client, matchId: string, moves: string, from = 1): Promise<void> {
  let ply = from;
  for (const uci of moves.split(/\s+/)) {
    const [mover, other] = ply % 2 === 1 ? [white, black] : [black, white];
    await mover.move(matchId, ply, uci);
    const now = ply;
    await Promise.all([mover, other].map((c) => c.on("match.move", (d) => d.matchId === matchId && d.ply === now)));
    ply++;
  }
}

export const MATE = "e2e4 e7e5 d1h5 b8c6 f1c4 g8f6 h5f7";

/** Accounts from the escrow spec's golden vector (§8), and as many made-up ones as a test needs. */
export const ALICE = "21fgJjUnU3xLvL2GHfMZbiqeGudgBNKt9pEfuroZ78hfoyFEYBA5hGKhEjUeqT7N3ggNQ5gn7yM1ZGqtbm27hMxFc2o4on8wnhmu93tXNJf1Sk2zxh8uF2FQgMLZsKAHn9Y6";
export const BOB = "pGZyfpkeZmUfVRDQocDpP9UaGavrFyVrCNWZugtEhd7sVCy3YamN6Z6U7WqATrzzAG9S68wpRnFAoXR7uA9oorP7JAjvTZiojQiVpBX9vJx3B9cRmQPY6NNWRQebSiQFPh7";
export const newAccount = (): string => hexToAccount(`0x${randomBytes(96).toString("hex")}`);

const GOOD_SIGNATURE = "ab".repeat(48);
/** Stands in for `chain-helper verify-auth`: one signature is right and every other one is wrong. */
export const fakeVerifier = async ({ signatureHex }: { signatureHex: string }): Promise<boolean> => signatureHex === GOOD_SIGNATURE;

/** What Dusk Wallet returns from `signAuth` on `origin`, line for line. */
export function walletSigns(account: string, challenge: AuthChallenge, origin = ORIGIN, chainId = "dusk:2") {
  const lines = [
    "Dusk Connect SignAuth v1",
    `Account: ${account}`,
    `Statement: ${challenge.statement}`,
    `URI: ${origin}`,
    `Chain ID: ${chainId}`,
    `Nonce: ${challenge.nonce}`,
    `Issued At: ${new Date().toISOString()}`,
    `Expiration Time: ${challenge.expiresAt}`,
  ];
  return { account, message: lines.join("\n"), signature: `0x${GOOD_SIGNATURE}` };
}

/** Logs a client in with a wallet. The server closes the socket of the old cookie, and like the page this one reconnects. */
export async function walletLogin(client: Client, account: string): Promise<void> {
  const { socket } = client;
  const challenge = (await client.http("GET", "/api/auth/challenge")).body as AuthChallenge;
  const reply = await client.http("POST", "/api/auth/verify", walletSigns(account, challenge));
  expect(reply.status).toBe(200);
  client.session = reply.body;
  if (!socket || socket !== client.socket) return;
  await expect.poll(() => client.closed).toBe(4001);
  await client.connect();
}
