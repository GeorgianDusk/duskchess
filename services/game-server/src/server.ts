/** Wires everything together: HTTP routes, the WebSocket, the background loops, starting and stopping. */
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { recordToPgn, verifyRecordReplay } from "@duskchess/game-record";
import {
  authVerifyRequest,
  MAX_FRAME_BYTES,
  normalizeInviteCode,
  parseClientMessage,
  profileUpdateRequest,
  type ClientMessage,
  type HealthResponse,
  type HttpError,
  type MatchRecordResponse,
  type ReportResponse,
  type SessionResponse,
  uuid,
  validateHandle,
} from "@duskchess/protocol";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { hashIp, hashToken, networkOf, newToken, WalletLogin, type SignatureVerifier } from "./auth.ts";
import type { Chain } from "./chain.ts";
import type { Engine, Relayer, Signer } from "./clients.ts";
import { elapsedMs, every, Mutex, systemClock, type Clock } from "./clock.ts";
import type { ServerConfig } from "./config.ts";
import { createDb, isOutage, migrate, QUERY_TIMEOUT_MS, type Db } from "./db.ts";
import { EscrowCoordinator } from "./escrow-coordinator.ts";
import { Hub, type Conn } from "./hub.ts";
import { Cooldowns, FRAMES, hasRoom, RateLimiter, TokenBucket } from "./limits.ts";
import { Lobby } from "./lobby.ts";
import { matchTopic, MatchManager, type ActionSlot } from "./match-manager.ts";
import { clientAddresses, pathOf, requestForLog, safeUrl, validHost } from "./request.ts";
import { MAX_OUTAGE_MS } from "./rules.ts";
import { marginProblem, SettlementWorker, type WorkerTiming } from "./settlement-worker.ts";
import { contentSecurityPolicy, isPrivatePage, openSite, pageRoute, staticHeaders } from "./site.ts";
import { DELAY_SECONDS, Spectators, type Frame } from "./spectators.ts";
import {
  addUserReport,
  bindAccount,
  createSession,
  findSession,
  forgetOldSessions,
  heartbeat,
  justEndedMatches,
  loadMatch,
  recordListening,
  Refused,
  repairJobs,
  runnableMatches,
  seekBy,
  seenFrom,
  takeOver,
  touchSessions,
  unfinishedMatches,
  updateProfile,
  type FullMatch,
  type SessionRow,
} from "./store.ts";
import { colorIn, inviteView } from "./views.ts";

const SESSION_SECONDS = 30 * 24 * 3_600;
/** How long a start waits for the chain before it goes on without an answer. */
const START_CHECK_MS = 10_000;
/** How long the health page waits for the node. The platform gives the whole page 5 s before it calls this process dead. */
const NODE_PATIENCE_MS = 1_000;
/** An answer from the node is good for this long, and one that takes longer isn't coming. */
const NODE_ANSWER_MS = 15_000;
/** Anyone may ask for the health page, and the database only has to answer for it this often. */
const DATABASE_ANSWER_MS = 2_000;
/** How long a client may take to send one request. It holds a connection for that long. */
const REQUEST_MS = 15_000;
/** How long an idle connection stays open for the next request. */
const KEEP_ALIVE_MS = 5_000;
/** How long a stop waits for clients to hang up by themselves. */
const GOODBYE_MS = 500;
/** One safety deadline for the listener, background work (including broadcasts) and the pool. */
const SHUTDOWN_MS = 25_000;

/** What production builds from the configuration, and tests replace. */
export type Services = Readonly<{
  clock?: Clock;
  verifySignature?: SignatureVerifier | null;
  engine?: Engine | null;
  staked?: Readonly<{ chain: Chain; signer: Signer; relayer: Relayer | null }> | null;
  timing?: Partial<WorkerTiming>;
  /** Shared abort controller cancelled as soon as `stop()` begins. */
  shutdown?: AbortController;
  /** Called once after the fenced process drains or reaches its shutdown deadline. */
  onFenced?: () => void;
  /** True writes to stdout. Tests take the lines themselves. */
  logger?: boolean | Readonly<{ write(line: string): void }>;
  /** Keeps test files apart inside one database. */
  schema?: string;
  /** Checks every outgoing message against the protocol. */
  validate?: boolean;
}>;

export type GameServer = Readonly<{
  app: FastifyInstance;
  db: Db;
  epoch: bigint;
  worker: SettlementWorker;
  coordinator: EscrowCoordinator | null;
  /** One look for matches that nobody runs. A loop does it every 10 s. */
  reconcile(): Promise<void>;
  /** Closes sockets and connections. Live games stay in the database for the next process. */
  stop(): Promise<void>;
}>;

/**
 * Review cutoffs are counted back from the deadline with the contract's own margin, so a server that is set to another
 * one must not start. A node that doesn't answer is no reason to keep casual games from being played: then the answer is
 * false. Every pre-flight asks again before a stake goes in, and nothing is settled until a health check knows.
 */
async function checkEscrow(chain: Chain, outageMarginBlocks: number, clock: Clock, log: FastifyInstance["log"]): Promise<boolean> {
  let cancel = (): void => {};
  const tooLong = new Promise<never>((_, reject) => {
    cancel = clock.after(START_CHECK_MS, () => reject(new Error("the node didn't answer in time")));
  });
  const status = await Promise.race([chain.status(), tooLong])
    .catch((error: unknown) => void log.warn({ err: error }, "couldn't compare the contract's settings at the start"))
    .finally(cancel);
  const problem = status && marginProblem(status, outageMarginBlocks);
  if (problem) throw new Error(`OUTAGE_MARGIN_BLOCKS is wrong: ${problem}`);
  return Boolean(status);
}

export async function startServer(config: ServerConfig, services: Services = {}): Promise<GameServer> {
  const clock = services.clock ?? systemClock;
  const shutdown = services.shutdown ?? new AbortController();
  const staked = services.staked ?? null;
  const addresses = clientAddresses(config.proxyTrust, config.trustedProxies);
  const app = Fastify({
    logger: services.logger ? { serializers: { req: requestForLog }, ...(services.logger === true ? {} : { stream: services.logger }) } : false,
    bodyLimit: 8 * 1024,
    trustProxy: addresses.trustProxy,
    requestTimeout: REQUEST_MS,
    keepAliveTimeout: KEEP_ALIVE_MS,
    // A path that can't be decoded reaches no route and no hook, so it gets its headers here.
    frameworkErrors: (error, request, reply) => {
      harden(reply);
      return fail(error, request, reply);
    },
  });
  const log = app.log;
  let stopping: Promise<void> | null = null;
  let lost = false;
  // Before anything is taken over, so a wrong setting can't push out a process that works.
  const marginVerified = staked !== null && (await checkEscrow(staked.chain, config.outageMarginBlocks, clock, log));
  const db = createDb(config.databaseUrl, {
    queryTimeoutMs: QUERY_TIMEOUT_MS,
    ...(services.schema ? { schema: services.schema } : {}),
    onError: (error) => log.warn({ err: error }, "a database connection dropped"),
  });

  await migrate(db);
  const { epoch, downMs } = await takeOver(db);
  const bootNs = clock.nowNs();
  let listening = false;
  let listenNs = bootNs;
  let listenDownMs = downMs;
  log.info({ epoch: String(epoch), downMs }, "this process owns the live games");

  // ------------------------------------------------------------ parts

  const logFailure = (what: string) => (error: unknown) => log.error({ err: error }, what);
  const pending = new Set<Promise<unknown>>();
  const background = (what: string, work: Promise<unknown>): void => {
    const task = work.catch(logFailure(what)).finally(() => pending.delete(task));
    pending.add(task);
  };
  const limiter = new RateLimiter(clock);
  const cooldowns = new Cooldowns(clock);
  const spectators = new Spectators(clock, (matchId, frame) => {
    hub.toWatchers(matchId, watched(matchId, frame));
    if (spectators.frame(matchId)!.meta.visibility === "PUBLIC") lobby.liveChanged();
  });
  const hub = new Hub(
    clock,
    {
      onOnline: (visitor) => {
        lobby.online(visitor.id);
        matches.presence(visitor.id, null);
      },
      onOffline: (visitor, sinceNs) => {
        matches.presence(visitor.id, sinceNs);
      },
      onGone: (visitor) => {
        background("closing a table", lobby.closeFor(visitor.id));
      },
    },
    services.validate
  );
  const matches: MatchManager = new MatchManager({
    db,
    clock,
    hub,
    spectators,
    epoch,
    marginBlocks: () => worker.marginBlocks,
    log,
    onFenced: () => fenced(),
  });
  const worker: SettlementWorker = new SettlementWorker({
    db,
    clock,
    log,
    engine: services.engine ?? null,
    staked,
    outageMarginBlocks: config.outageMarginBlocks,
    relayLimits: config.relayLimits,
    marginVerified,
    signal: shutdown.signal,
    ...(services.timing ? { timing: services.timing } : {}),
    onProgress: (matchId) => matches.announce(matchId),
  });
  const lobby: Lobby = new Lobby({
    db,
    clock,
    hub,
    spectators,
    cooldowns,
    epoch,
    publicStakedEnabled: () => config.publicStakedLobbyEnabled && staked !== null && worker.fitForPublicStakes,
    stakedAvailable: staked !== null,
  });
  const coordinator = staked
    ? new EscrowCoordinator({
        db,
        clock,
        hub,
        lobby,
        matches,
        cooldowns,
        chain: staked.chain,
        epoch,
        serverSecret: config.serverSecret,
        outageMarginBlocks: config.outageMarginBlocks,
        log,
      })
    : null;
  const login = services.verifySignature ? new WalletLogin(clock, config.allowedOrigins, services.verifySignature) : null;

  const watched = (matchId: string, frame: Frame) => ({ matchId, delaySeconds: DELAY_SECONDS[spectators.frame(matchId)!.meta.kind], ...frame });

  // ------------------------------------------------------------ sockets

  async function handle(conn: Conn, message: Exclude<ClientMessage, { t: "ping" }>, receivedNs: bigint, slot?: ActionSlot): Promise<void> {
    const me = conn.visitor.id;
    const ack = (d?: Parameters<Hub["ack"]>[2]): void => hub.ack(conn, message.id, d);
    switch (message.t) {
      case "lobby.subscribe":
        ack();
        return lobby.subscribe(conn);
      case "seek.create":
        return ack(await lobby.create(conn, message.d));
      case "seek.cancel":
        await lobby.cancel(me, message.d.seekId);
        return ack({ seekId: message.d.seekId });
      case "seek.join": {
        const { matchId, seek } = await lobby.join(conn, message.d);
        ack({ matchId });
        if (seek.kind === "STAKED") await coordinator!.begin(matchId);
        else await matches.start(matchId);
        return;
      }
      case "match.ready_check":
        if (!coordinator) throw new Refused("NOT_FOUND");
        return coordinator.ready(me, message.d, () => ack({ matchId: message.d.matchId }));
      case "match.escrow_tx":
        if (!coordinator) throw new Refused("NOT_FOUND");
        await coordinator.reported(me, message.d);
        return ack({ matchId: message.d.matchId });
      case "match.state": {
        const view = await matches.view(me, message.d.matchId);
        ack({ matchId: message.d.matchId });
        if (view) hub.send(conn, matchTopic(view.matchId), "match.state", view);
        return;
      }
      case "match.move":
        return matches.move(me, message.d, receivedNs, () => ack({ matchId: message.d.matchId }), slot);
      case "match.resign":
        return matches.resign(me, message.d.matchId, receivedNs, () => ack({ matchId: message.d.matchId }), slot);
      case "match.draw_offer":
        return matches.draw(me, message.d, receivedNs, () => ack({ matchId: message.d.matchId }), slot);
      case "spectate.subscribe": {
        const { matchId } = message.d;
        const now = spectators.frame(matchId);
        const d = now ? watched(matchId, now.frame) : await finishedFrame(matchId);
        ack({ matchId });
        hub.watch(conn, matchId);
        return hub.send(conn, `spectate:${matchId}`, "spectate.state", d);
      }
    }
  }

  /** The last position of a game that ended longer ago than the delay. Anything else is simply not found. */
  async function finishedFrame(matchId: string): Promise<Parameters<Hub["toWatchers"]>[1]> {
    const row = await loadMatch(db, matchId);
    if (row?.phase !== "ENDED" || !isPublic(row)) throw new Refused("NOT_FOUND");
    return { matchId, delaySeconds: DELAY_SECONDS[row.kind], ...finished(row).frame };
  }

  /**
   * A finished game never changes, so it is replayed once. A long one takes a tenth of a second, and every live
   * clock waits for that, so nobody may ask for it over and over.
   */
  const replayed = new Map<string, { frame: Frame; pgn: string }>();
  function finished(row: FullMatch): { frame: Frame; pgn: string } {
    const known = replayed.get(row.id);
    if (known) return known;
    const replay = verifyRecordReplay(row.transcript!);
    if (!replay.ok) throw new Error(`stored record of ${row.id} doesn't replay: ${replay.reason}`);
    const { record, finalFen, clocks, gameHash } = replay;
    const game = {
      frame: {
        fen: finalFen,
        lastUci: record.plies.at(-1)?.uci ?? null,
        clocks,
        end: { result: record.result, termination: record.termination, gameHash },
      },
      // Cache the expensive replay with default player tags. Display names can still change.
      pgn: recordToPgn(record, { Site: config.allowedOrigins[0]! }),
    };
    if (replayed.size >= 500) replayed.delete(replayed.keys().next().value!);
    replayed.set(row.id, game);
    return game;
  }

  /** Results are as delayed as moves are, for everyone who wasn't playing. */
  const isPublic = (row: { id: string; kind: "CASUAL" | "STAKED"; ended_at: Date | null }): boolean => {
    // While the delayed stream still has this game, it alone decides. The clocks only matter after a restart.
    const watchable = spectators.frame(row.id);
    if (watchable) return watchable.frame.end !== null;
    return row.ended_at !== null && clock.wallMs() - row.ended_at.getTime() >= DELAY_SECONDS[row.kind] * 1_000;
  };

  function allowance(conn: Conn, type: ClientMessage["t"] | null): number {
    const session = conn.visitor.id;
    switch (type) {
      case "match.move":
        return limiter.take("move", session);
      case "seek.join":
        return limiter.take("seekJoin", session);
      case "seek.create":
        return limiter.take("seekCreateSession", session) || limiter.take("seekCreateIp", conn.ip);
      default:
        return limiter.take("other", session);
    }
  }

  function receive(
    conn: Conn,
    frames: TokenBucket,
    queue: Mutex,
    isAuthDone: () => boolean,
    authReady: Promise<SessionRow | null>,
    data: Buffer,
    binary: boolean
  ): void {
    // A client may go on sending after we closed its socket, for example because its cookie was replaced.
    if (stopping || lost || !hub.has(conn)) return;
    // Before anything else, so no work of ours is ever charged to a player's clock.
    const receivedNs = clock.nowNs();
    // Reading a frame and answering it cost more than sending one, so somebody who doesn't stop isn't answered for ever.
    if (frames.take() > 0) return hub.drop(conn, 1008);
    hub.heard(conn);
    const parsed = binary ? ({ ok: false, id: null } as const) : parseClientMessage(data.toString("utf8"));
    // Not one of the queue's, because a slow move before it says nothing about the connection.
    if (parsed.ok && parsed.message.t === "ping") return hub.ack(conn, parsed.message.id);
    const wait = allowance(conn, parsed.ok ? parsed.message.t : null);
    const id = parsed.ok ? parsed.message.id : parsed.id;
    if (wait > 0) return hub.error(conn, id, "RATE_LIMITED", wait);
    if (!parsed.ok) return hub.error(conn, id, "BAD_MESSAGE");
    const { message } = parsed as { message: Exclude<ClientMessage, { t: "ping" }> };
    const dispatch = async (slot?: ActionSlot): Promise<void> => {
      // It may have been closed while this message was waiting for the ones before it.
      if (stopping || lost || !hub.has(conn)) return;
      try {
        await handle(conn, message, receivedNs, slot);
      } catch (error) {
        if (error instanceof Refused) {
          const cooling = error.code === "COOLDOWN" ? cooldowns.left([`session:${conn.visitor.id}`, `ip:${conn.ipHash.toString("hex")}`]) : 0;
          return hub.error(conn, id, error.code, cooling || undefined);
        }
        log.error({ err: error, type: message.t }, "a message failed");
        hub.error(conn, id, "SERVER_RESTARTING", 1_000);
      }
    };
    // Time-sensitive game actions bypass the per-socket queue so an unrelated DB lookup cannot delay them past a flag.
    if (message.t === "match.move" || message.t === "match.resign" || message.t === "match.draw_offer") {
      const slot = matches.reserveAction(conn.visitor.id, message.d.matchId, receivedNs);
      const run = async (): Promise<void> => {
        try {
          if (!isAuthDone()) {
            const now = await authReady;
            if (stopping || lost || !now || !hub.has(conn)) return;
          }
          await dispatch(slot);
        } finally {
          slot.release();
        }
      };
      background("a message", run());
      return;
    }
    background(
      "a message",
      queue.run(async () => {
        if (!(await authReady)) return;
        await dispatch();
      })
    );
  }

  // ------------------------------------------------------------ HTTP

  const cookieName = config.production ? "__Host-duskchess" : "duskchess";
  const setToken = (reply: FastifyReply, token: string): void => {
    reply.setCookie(cookieName, token, { httpOnly: true, secure: config.production, sameSite: "lax", path: "/", maxAge: SESSION_SECONDS });
  };
  const sessionOf = async (request: FastifyRequest): Promise<SessionRow | null> => {
    const token = request.cookies[cookieName];
    return token ? findSession(db, hashToken(token)) : null;
  };
  const sessionBody = (session: SessionRow): SessionResponse => ({
    handle: session.handle,
    avatar: session.avatar,
    account: session.account,
    activeMatchId: session.active_match_id,
    openSeek: lobby.openSeekOf(session.id),
  });
  const noIndex = { "x-robots-tag": "noindex, nofollow" };
  const noStore = { ...noIndex, "cache-control": "no-store" };
  const refuse = (reply: FastifyReply, code: number, error: HttpError["error"], retryAfterMs?: number) => {
    if (retryAfterMs) reply.header("retry-after", Math.ceil(retryAfterMs / 1_000));
    return reply.headers(noStore).code(code).send({ error, ...(retryAfterMs ? { retryAfterMs } : {}) } satisfies HttpError);
  };
  const allowedHosts = new Set(config.allowedOrigins.map((origin) => new URL(origin).host));
  const originAllowed = (origin: string | undefined): boolean => origin !== undefined && config.allowedOrigins.includes(origin);
  /** Which of our addresses the visitor is on. Browsers leave `Origin` out of a same-origin GET, but always send `Host`. */
  const originOf = ({ headers }: FastifyRequest): string | null => {
    if (headers.origin !== undefined) return originAllowed(headers.origin) ? headers.origin : null;
    const here = config.allowedOrigins.find((origin) => new URL(origin).host === headers.host);
    return here ?? (config.production ? null : config.allowedOrigins[0]!);
  };
  const tooManySockets = (session: SessionRow, ip: string): boolean =>
    !hasRoom({ total: hub.size, ofSession: hub.countSession(session.id), ofIp: hub.countIp(ip) }, session.active_match_id !== null);

  const site = openSite(config.webDist);
  const policyWithoutPage = contentSecurityPolicy(null);
  /** For every answer there is, whatever its status. */
  function harden(reply: FastifyReply): void {
    reply.headers({
      "content-security-policy": policyWithoutPage,
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
      "cross-origin-opener-policy": "same-origin-allow-popups",
      ...(config.production ? { "strict-transport-security": "max-age=31536000; includeSubDomains" } : {}),
    });
  }
  function fail(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
    const status = error instanceof Error && "statusCode" in error ? Number(error.statusCode) : 500;
    if (status >= 400 && status < 500) return refuse(reply, status, "BAD_REQUEST");
    log.error({ err: error, url: safeUrl(request.url) }, "a request failed");
    return refuse(reply, isOutage(error) ? 503 : 500, "INTERNAL", 1_000);
  }

  await app.register(fastifyCookie);
  await app.register(fastifyWebsocket, {
    options: { maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false },
    errorHandler: (error, socket) => {
      // An oversized or broken frame, or a line that dropped: the other side's doing, and `ws` closes the socket itself.
      if ("code" in error && typeof error.code === "string") return log.warn({ code: error.code, reason: error.message }, "a socket was closed");
      log.error({ err: error }, "a socket failed");
      socket.terminate();
    },
  });

  app.addHook("onRequest", async (request, reply) => {
    harden(reply);
    if (stopping || lost) return refuse(reply, 503, "INTERNAL", 1_000);
    const path = pathOf(request.url);
    const host = request.raw.headers.host;
    if (!validHost(host)) return refuse(reply, 400, "BAD_REQUEST");
    // Caddy preserves the public Host. Local service checks go straight to the loopback listener.
    if (config.production && config.proxyTrust === "caddy" && path !== "/healthz" && !allowedHosts.has(host.toLowerCase().replace(/:443$/, ""))) {
      return refuse(reply, 403, "BAD_ORIGIN");
    }
    const route = request.routeOptions.url;
    if (request.ws && route !== "/ws") return refuse(reply, 404, "NOT_FOUND");
    if (route === "/ws" || route === "/healthz") {
      reply.headers(noStore);
      if (route === "/healthz") {
        const wait = limiter.take("health", networkOf(addresses.of(request)));
        if (wait > 0) return refuse(reply, 429, "RATE_LIMITED", wait);
      }
      return;
    }
    if (!route?.startsWith("/api/") && !path.startsWith("/api/")) {
      if (path === "/recover.html") reply.headers(noIndex);
      if (site && (request.method === "GET" || request.method === "HEAD")) {
        const page = pageRoute(path);
        if (page) {
          if (isPrivatePage(page)) reply.headers(noIndex);
          const { html, policy } = site.page(page);
          return reply.headers({ "content-security-policy": policy, "cache-control": "no-cache" }).type("text/html; charset=utf-8").send(html);
        }
      }
      return;
    }
    reply.headers(noStore);
    const { origin } = request.headers;
    // Browsers send Origin with both POST and PATCH.
    const mustSay = config.production && (request.method === "POST" || request.method === "PATCH");
    if (request.method !== "GET" && (origin !== undefined || mustSay) && !originAllowed(origin)) return refuse(reply, 403, "BAD_ORIGIN");
    const wait = limiter.take("http", networkOf(addresses.of(request)));
    if (wait > 0) return refuse(reply, 429, "RATE_LIMITED", wait);
  });
  app.setErrorHandler(fail);

  const upgrades = new WeakMap<FastifyRequest, SessionRow>();
  app.get(
    "/ws",
    {
      websocket: true,
      preValidation: async (request, reply) => {
        // Browsers always send Origin here, so a page on another site can't use this visitor's cookie.
        if (!originAllowed(request.headers.origin)) return refuse(reply, 403, "BAD_ORIGIN");
        if (!request.ws) return refuse(reply, 404, "NOT_FOUND");
        // Before the database is asked anything, because reconnecting costs the client next to nothing.
        const ip = networkOf(addresses.of(request));
        const wait = limiter.take("wsUpgrade", ip);
        if (wait > 0) return refuse(reply, 429, "RATE_LIMITED", wait);
        const session = await sessionOf(request);
        if (!session) return refuse(reply, 401, "NO_SESSION");
        if (tooManySockets(session, ip)) return refuse(reply, 429, "RATE_LIMITED");
        upgrades.set(request, session);
      },
    },
    (socket, request) => {
      if (stopping || lost) return socket.close(1012);
      const session = upgrades.get(request)!;
      const ip = networkOf(addresses.of(request));
      // Checked again, because several upgrades can pass the first check together.
      if (tooManySockets(session, ip)) return socket.close(1013);
      const { id, handle, avatar, account } = session;
      const conn = hub.add(socket, { id, handle, avatar, account }, ip, hashIp(config.serverSecret, ip));
      const queue = new Mutex();
      const frames = new TokenBucket(clock, FRAMES);
      let authDone = false;
      // Asked again, and before any message is handled: a login may have replaced this cookie during the upgrade.
      const authReady = sessionOf(request).then(
        (now) => {
          authDone = true;
          if (stopping || lost) {
            hub.drop(conn, 1012);
            return null;
          }
          if (!now) {
            hub.drop(conn, 4001);
            return null;
          }
          return now;
        },
        (error: unknown) => {
          authDone = true;
          hub.drop(conn, 1013);
          logFailure("checking a session")(error);
          return null;
        }
      );
      socket.on("message", (data, binary) => receive(conn, frames, queue, () => authDone, authReady, data as Buffer, binary));
      socket.on("pong", () => hub.heard(conn));
      socket.on("close", () => hub.remove(conn));
      // It can't be used any more, and a client that doesn't answer the goodbye would count as online until it did.
      socket.on("error", () => hub.remove(conn));
      background("noting an address", seenFrom(db, session.id, conn.ipHash));
      background(
        "showing a match",
        authReady.then(async (now) => {
          // Someone who comes back finds their game without having to know its ID.
          const active = now?.active_match_id;
          if (!active || !hub.has(conn)) return;
          const view = await matches.view(session.id, active);
          if (view && hub.has(conn)) hub.send(conn, matchTopic(active), "match.state", view);
        })
      );
    }
  );

  app.post("/api/session", async (request, reply) => {
    const known = await sessionOf(request);
    if (known) {
      // Another 30 days from now, so somebody who comes back every day is never signed out. Not during a login: this
      // answer could overtake that one, and put the old cookie back.
      if (!login?.isPending(known.id)) setToken(reply, request.cookies[cookieName]!);
      return sessionBody(known);
    }
    const ip = addresses.of(request);
    const wait = limiter.take("sessionCreateIp", networkOf(ip));
    if (wait > 0) return refuse(reply, 429, "RATE_LIMITED", wait);
    const token = newToken();
    const session = await createSession(db, hashToken(token), hashIp(config.serverSecret, ip));
    setToken(reply, token);
    return sessionBody(session);
  });

  app.patch("/api/profile", async (request, reply) => {
    const session = await sessionOf(request);
    if (!session) return refuse(reply, 401, "NO_SESSION");
    const body = profileUpdateRequest.safeParse(request.body);
    if (!body.success) return refuse(reply, 400, "BAD_REQUEST");
    const allowGeorge = session.account !== null && config.georgeAccounts.includes(session.account);
    const name = validateHandle(body.data.handle, { allowGeorge });
    if (!name.ok) return refuse(reply, 400, "BAD_REQUEST");
    let updated: SessionRow;
    try {
      updated = await updateProfile(db, session.id, name.handle, body.data.avatar, hashToken(request.cookies[cookieName]!));
    } catch (error) {
      if (error instanceof Refused) return refuse(reply, 401, "NO_SESSION");
      throw error;
    }
    hub.updateProfile(updated);
    if (matches.updateProfile(updated)) lobby.liveChanged();
    await lobby.refreshProfile(updated.id);
    return sessionBody(updated);
  });

  app.get("/api/auth/challenge", async (request, reply) => {
    if (!login) return refuse(reply, 503, "LOGIN_UNAVAILABLE");
    const origin = originOf(request);
    if (!origin) return refuse(reply, 403, "BAD_ORIGIN");
    const session = await sessionOf(request);
    return session ? login.challenge(session.id, origin) : refuse(reply, 401, "NO_SESSION");
  });

  app.post("/api/auth/verify", async (request, reply) => {
    if (!login) return refuse(reply, 503, "LOGIN_UNAVAILABLE");
    const session = await sessionOf(request);
    if (!session) return refuse(reply, 401, "NO_SESSION");
    const body = authVerifyRequest.safeParse(request.body);
    if (!body.success) return refuse(reply, 400, "BAD_REQUEST");
    let proven: boolean;
    try {
      proven = await login.verify(session.id, body.data);
    } catch (error) {
      log.error({ err: error }, "the signature check isn't working");
      return refuse(reply, 503, "LOGIN_UNAVAILABLE");
    }
    if (!proven) return refuse(reply, 401, "LOGIN_REFUSED");
    const token = newToken();
    try {
      const { account } = body.data;
      for (const gone of await bindAccount(db, session.id, account, hashToken(token), config.georgeAccounts.includes(account))) lobby.remove(gone);
    } catch (error) {
      if (error instanceof Refused) return refuse(reply, 409, "ALREADY_IN_MATCH");
      // The login may have been stored all the same. Whoever still has a good cookie just reconnects.
      hub.closeSession(session.id);
      throw error;
    }
    // Whoever opened a socket with the old cookie may not be the person who just logged in.
    hub.closeSession(session.id);
    setToken(reply, token);
    const updated = (await findSession(db, hashToken(token)))!;
    if (updated.handle !== session.handle) await lobby.refreshProfile(updated.id);
    return sessionBody(updated);
  });

  app.get<{ Params: { code: string } }>("/api/invite/:code", async (request, reply) => {
    const code = normalizeInviteCode(request.params.code);
    const seek = code && (await seekBy(db, { code }));
    return seek ? inviteView(seek) : refuse(reply, 404, "NOT_FOUND");
  });

  app.get<{ Params: { id: string } }>("/api/matches/:id/record", async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const match = id.success ? await loadMatch(db, id.data) : null;
    if (!match) return refuse(reply, 404, "NOT_FOUND");
    const session = await sessionOf(request);
    const player = session !== null && colorIn(match, session.id) !== null;
    if (match.phase !== "ENDED" || (!player && !isPublic(match))) return refuse(reply, 409, "NOT_ENDED");
    return {
      matchId: match.id,
      record: match.transcript!.toString("base64"),
      gameHash: match.game_hash!.toString("hex"),
      // Validated handles contain no quotes, backslashes or line breaks.
      pgn: finished(match).pgn
        .replace('[White "White"]', `[White "${match.white_handle}"]`)
        .replace('[Black "Black"]', `[Black "${match.black_handle}"]`),
    } satisfies MatchRecordResponse;
  });

  app.post<{ Params: { id: string } }>("/api/matches/:id/report", async (request, reply) => {
    const session = await sessionOf(request);
    if (!session) return refuse(reply, 401, "NO_SESSION");
    const id = uuid.safeParse(request.params.id);
    const match = id.success ? await loadMatch(db, id.data) : null;
    if (!match) return refuse(reply, 404, "NOT_FOUND");
    if (!colorIn(match, session.id)) return refuse(reply, 403, "NOT_YOURS");
    if (match.phase !== "ENDED") return refuse(reply, 409, "NOT_ENDED");
    return { counted: await addUserReport(db, match.id, session.id) } satisfies ReportResponse;
  });

  /** What the node last said, or how it is doing without having said anything. */
  let nodeState = staked ? "starting" : "not configured";
  let asked: { atNs: bigint; answered: boolean; answer: Promise<void> } | null = null;
  /** Only the database makes this process useless, so a node that hangs mustn't make the whole page late. */
  const nodeHealth = async (): Promise<string> => {
    if (!staked) return nodeState;
    if (!asked || elapsedMs(asked.atNs, clock.nowNs()) > NODE_ANSWER_MS) {
      if (asked && !asked.answered) nodeState = "not answering";
      const mine = { atNs: clock.nowNs(), answered: false, answer: Promise.resolve() };
      const heard = (state: string) => (): void => {
        mine.answered = true;
        if (asked === mine) nodeState = state;
      };
      asked = mine;
      mine.answer = staked.chain.tip().then(heard("ok"), heard("not answering"));
    }
    let cancel = (): void => {};
    const enough = new Promise<void>((done) => (cancel = clock.after(NODE_PATIENCE_MS, done)));
    await Promise.race([asked.answer, enough]).finally(cancel);
    return nodeState;
  };
  type DatabaseHealth = Readonly<{ database: string; relayer: NonNullable<HealthResponse["relayer"]> }>;
  let looked: { readonly atNs: bigint; known: DatabaseHealth | null; answer: Promise<DatabaseHealth> } | null = null;
  /** One question at a time, however many people ask, and its answer is good for 2 s. */
  const databaseHealth = (): Promise<DatabaseHealth> => {
    const before = looked?.known?.relayer ?? { enabled: Boolean(staked?.relayer), callsToday: 0, callsPerDay: config.relayLimits.callsPerDay };
    // A read-only standby still answers `relayerStatus()`, but the write heartbeat has paused every game.
    if (matches.inDbOutage) return Promise.resolve({ database: "not answering", relayer: before });
    if (looked && (!looked.known || elapsedMs(looked.atNs, clock.nowNs()) < DATABASE_ANSWER_MS)) return looked.answer;
    const mine: NonNullable<typeof looked> = {
      atNs: clock.nowNs(),
      known: null,
      answer: worker.relayerStatus().then(
        (relayer) => (mine.known = { database: "ok", relayer }),
        () => (mine.known = { database: "not answering", relayer: before })
      ),
    };
    looked = mine;
    return mine.answer;
  };
  app.get("/healthz", async (_, reply) => {
    const { database, relayer } = await databaseHealth();
    const node = await nodeHealth();
    // Recheck after awaiting I/O so an in-flight request never reports 200 once the write heartbeat flags an outage.
    const dbState = matches.inDbOutage ? "not answering" : database;
    const parts = { database: dbState, ...worker.health, node };
    const ok = Object.values(parts).every((state) => state === "ok" || state === "not configured");
    // Only the database makes this process useless. A restart wouldn't bring back the engine or the node.
    return reply.code(dbState === "ok" ? 200 : 503).send({ ok, ...parts, relayer } satisfies HealthResponse);
  });

  if (site) {
    await app.register(fastifyStatic, {
      root: site.root,
      wildcard: true,
      index: false,
      dotfiles: "ignore",
      setHeaders: (reply, path) => {
        reply.headers(staticHeaders(site.root, path));
      },
    });
  }
  app.setNotFoundHandler((_request, reply) => refuse(reply, 404, "NOT_FOUND"));

  // ------------------------------------------------------------ running

  const loops: { stop(): Promise<void> }[] = [];
  const loop = (what: string, ms: number, task: () => Promise<unknown>): void => {
    loops.push(every(clock, ms, async () => void (await task()), logFailure(what)));
  };

  /** Stops serving at once. A second call waits for the first. */
  const quiet = (): void => {
    matches.stop();
    coordinator?.stop();
    lobby.stop();
    spectators.stop();
    hub.close(1012);
  };
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      shutdown.abort();
      quiet();
      app.server.closeIdleConnections();
      // Node waits for every connection, and some never end by themselves: one that hasn't asked anything yet, or a
      // socket whose client is gone.
      const hangUp = clock.after(GOODBYE_MS, () => {
        for (const socket of app.websocketServer.clients) socket.terminate();
        app.server.closeAllConnections();
      });
      const drain = async (): Promise<void> => {
        // A broadcast already in flight must be able to save its hash and nonce before the pool closes.
        await Promise.all([
          app.close().finally(hangUp).catch(logFailure("closing listener")),
          ...loops.map((each) => each.stop()),
          ...pending,
        ]);
        await db.end();
      };
      let cancelDeadline = (): void => {};
      const deadline = new Promise<void>((done) => {
        cancelDeadline = clock.after(SHUTDOWN_MS, () => {
          log.error("shutdown deadline reached");
          done();
        });
      });
      await Promise.race([drain().catch(logFailure("draining server")), deadline]).finally(cancelDeadline);
      if (lost) services.onFenced?.();
    })());
  const fenced = (): void => {
    if (lost || stopping) return;
    lost = true;
    log.error("another process owns the live games now, so this one stops");
    void stop().catch(logFailure("stopping after fencing"));
  };

  /**
   * Finds matches that fell between two steps, because the answer to a statement that was stored got lost on its way
   * here. Both players are bound to such a match, and without this only a restart would let them go.
   */
  const unreadable = new Map<string, bigint>();
  const bootDownMs = new Map<string, number>();
  const reconcile = async (): Promise<void> => {
    if (worker.marginBlocks !== null) await repairJobs(db, worker.marginBlocks);
    await lobby.dropClosed();
    for (const { id, kind, phase, ply, outage_abort } of await runnableMatches(db, epoch)) {
      if (lost || stopping) return;
      if (matches.has(id) || (phase !== "LIVE" && !coordinator) || coordinator?.tracks(id)) continue;
      if (!unreadable.has(id)) log.warn({ matchId: id, phase }, "nobody was running this match");
      try {
        const pendingDown = bootDownMs.get(id);
        const now = clock.nowNs();
        const effectiveDown = pendingDown === undefined
          ? elapsedMs(unreadable.get(id) ?? now, now)
          : Math.max(pendingDown + elapsedMs(bootNs, now), listening ? listenDownMs + elapsedMs(listenNs, now) : 0);
        const deferTimer = !listening;
        if (phase !== "LIVE") await coordinator!.adopt(id);
        // No move yet, so it may have waited for longer than its stakes allow.
        else if (kind === "STAKED" && ply === 0 && coordinator) {
          if (outage_abort || effectiveDown > MAX_OUTAGE_MS) await matches.abort(id);
          else await coordinator.startLive(id, pendingDown !== undefined ? { downMs: effectiveDown, deferTimer } : undefined);
        } else await matches.adopt(id, effectiveDown, { deferTimer });
        bootDownMs.delete(id);
        unreadable.delete(id);
      } catch (error) {
        // The next look tries again. One that can never be read is an error once, and not every 10 s.
        log[unreadable.has(id) ? "debug" : "error"]({ err: error, matchId: id }, "couldn't take on a match");
        if (!unreadable.has(id)) unreadable.set(id, clock.nowNs());
      }
    }
  };

  let listenerOpen = false;
  let recordingListen = false;
  const finishStartup = async (): Promise<void> => {
    if (lost || stopping || recordingListen || listening) return;
    recordingListen = true;
    const total = await recordListening(db, epoch, downMs + elapsedMs(bootNs, clock.nowNs())).catch((error: unknown) => {
      if (isOutage(error)) matches.onDbOutage();
      logFailure("recording startup heartbeat")(error);
      return undefined;
    });
    recordingListen = false;
    if (total === undefined || stopping || lost) return; // Retry on the next heartbeat without opening the gate.
    if (total === null) return fenced();
    listening = true;
    listenNs = clock.nowNs();
    listenDownMs = total;
    matches.onDbRecovered();
    matches.onListen(listenDownMs);
    // People whose tables were open (including tables reopened from READY_CHECK during startup recovery)
    // get 20 s to reconnect once the listener is open.
    const absent = lobby.openCreators();
    if (absent.length) {
      clock.after(20_000, () => {
        for (const id of absent) if (!stopping && !lost && !hub.isOnline(id)) background("closing a table", lobby.closeFor(id));
      });
    }
  };
  app.addHook("onListen", async () => {
    listenerOpen = true;
    await finishStartup();
  });

  if (worker.marginBlocks !== null) await repairJobs(db, worker.marginBlocks);
  // Before anyone can ask about them: spectators and the lobby may not learn of a result sooner than without a restart.
  for (const match of await justEndedMatches(db)) await matches.showEnded(match).catch(logFailure(`match ${match.id} couldn't be shown`));
  await lobby.load();
  for (const match of await unfinishedMatches(db)) {
    // One game that can't be read must not keep everybody else's from going on.
    if (match.phase === "LIVE") {
      bootDownMs.set(match.id, downMs);
      const resumeLive = async (): Promise<void> => {
        if (match.kind === "STAKED" && match.ply === 0 && coordinator && !match.outage_abort && downMs <= MAX_OUTAGE_MS) {
          return coordinator.startLive(match.id, { downMs, deferTimer: true });
        }
        return matches.recover(match, downMs, { deferTimer: true });
      };
      await resumeLive().then(() => bootDownMs.delete(match.id), logFailure(`match ${match.id} couldn't be taken over`));
    } else if (coordinator) await coordinator.resume(match, true);
    else log.error({ matchId: match.id }, "a staked match is waiting, but staked play isn't configured");
  }

  loop("the heartbeat", 5_000, async () => {
    if (!listenerOpen || lost || stopping) return;
    if (!listening) return finishStartup();
    const ours = await heartbeat(db, epoch).catch((error: unknown) => {
      if (isOutage(error)) matches.onDbOutage();
      throw error;
    });
    if (!ours) return fenced();
    // This was a write. A read would be answered by a standby as well, and no move could be stored there.
    const wasOut = matches.inDbOutage;
    matches.onDbRecovered();
    if (wasOut) looked = null;
  });
  loop("the table sweep", 5_000, () => lobby.sweep());
  loop("looking for lost matches", 10_000, reconcile);
  loop("presence", 30_000, () => touchSessions(db, hub.visitors().map((v) => v.id)));
  loop("forgetting old sessions", 3_600_000, () => forgetOldSessions(db));
  loop("pruning limits", 60_000, async () => {
    limiter.prune();
    cooldowns.prune();
    login?.prune();
  });
  if (coordinator) loop("deposits", 2_000, () => coordinator.poll());
  if (services.engine) loop("the engine check", 1_000, () => worker.analyzeNext());
  if (staked) {
    loop("settlement", 1_000, () => worker.settleDue());
    loop("returning stakes", 60_000, () => worker.reclaim());
  }
  if (services.engine || staked) {
    background("a health check", worker.checkHealth());
    loop("a health check", 30_000, () => worker.checkHealth());
  }

  return { app, db, epoch, worker, coordinator, reconcile, stop };
}
