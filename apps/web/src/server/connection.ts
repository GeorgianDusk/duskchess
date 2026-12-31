/**
 * One socket, kept alive. After a drop it asks for a session again, reconnects, subscribes to everything the
 * page still shows, and sends an unanswered move again under the same ID, so it can only count once.
 *
 * A socket can also die without a word, after sleep or a change of network. A browser shows a page nothing of the
 * server's own pings, so this side asks too whenever it has heard nothing for a while.
 */
import {
  serverMessage,
  sessionResponse,
  type AuthVerifyRequest,
  type ClientMessageOf,
  type ClientMessageType,
  type ErrorCode,
  type ProfileUpdateRequest,
  type ServerMessageOf,
  type SessionResponse,
} from "@duskchess/protocol";
import { ApiError, type Api } from "./api";
import { apply, INITIAL, topicOf, type Gap, type PendingMove, type ServerState } from "./state";

export type RequestErrorCode = ErrorCode | "OFFLINE" | "TIMEOUT";

export class RequestError extends Error {
  override readonly name = "RequestError";
  readonly code: RequestErrorCode;
  readonly retryAfterMs: number | null;
  constructor(code: RequestErrorCode, retryAfterMs: number | null = null) {
    super(errorText(code, retryAfterMs));
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Every refusal in words that say what to do next. */
export function errorText(code: RequestErrorCode, retryAfterMs: number | null = null): string {
  const wait = retryAfterMs ? ` Try again in ${Math.max(1, Math.ceil(retryAfterMs / 1_000))} s.` : " Try again in a moment.";
  switch (code) {
    case "BAD_MESSAGE":
      return "The server couldn’t read that. Reload the page and try again.";
    case "RATE_LIMITED":
      return `That was too many tries.${wait}`;
    case "NOT_FOUND":
      return "That game or table doesn’t exist.";
    case "NOT_YOURS":
      return "That isn’t your game or table.";
    case "SEEK_GONE":
      return "This table has closed, or someone else sat down first.";
    case "SEEK_LIMIT":
      return "Someone on your network already has a table open. Join that one or wait for it to close.";
    case "ALREADY_IN_MATCH":
      return "You or your opponent is already in a game.";
    case "COOLDOWN":
      return `You missed two ready-checks, so $DUSK tables are closed to you for a while.${wait}`;
    case "WALLET_REQUIRED":
      return "Sign in with your Dusk Wallet to play for $DUSK.";
    case "PUBLIC_STAKED_DISABLED":
      return "Public $DUSK tables are turned off. Make a private one and send the link.";
    case "BALANCE_LOW":
      return "Your public balance doesn’t cover the entry and the gas. Add test-DUSK from the faucet and try again.";
    case "ESCROW_FULL":
      return "The escrow has no room for both entries right now. Try again after some games have been paid out.";
    case "ESCROW_PAUSED":
      return "New $DUSK games are paused right now. Casual games still work.";
    case "NOT_YOUR_TURN":
      return "It isn’t your turn.";
    case "ILLEGAL_MOVE":
      return "The server refused that move.";
    case "STALE_PLY":
      return "The game had already moved on.";
    case "MATCH_OVER":
      return "That is already over.";
    case "SERVER_RESTARTING":
      return `The server is restarting.${wait}`;
    case "OFFLINE":
      return "You aren’t connected to the server. Reconnecting.";
    case "TIMEOUT":
      return "The server didn’t answer in time.";
  }
}

/** While the server answers but lets no more sockets in: the sixth tab of one browser, or a full server. */
export const CROWDED = "Too many Dusk.Chess tabs open, or the server is busy. Close an extra tab or wait a moment.";

export type Ack = ServerMessageOf<"ack">["d"];

type Waiting = { resolve(ack: Ack): void; reject(error: RequestError): void; timer: ReturnType<typeof setTimeout> };

const REQUEST_TIMEOUT_MS = 10_000;
/** An open socket that has been quiet for this long is asked whether anyone is still there. */
const QUIET_MS = 15_000;
/** Anything at all from the server counts as an answer. Without one the socket is dead, whatever the browser says. */
const PING_TIMEOUT_MS = 5_000;
const FIRST_RETRY_MS = 500;
/** With the randomness on top. */
const MAX_RETRY_MS = 15_000;
const JITTER = 0.3;
/** Refused this often in a row, the visitor hears why nothing happens. */
const CROWDED_AFTER = 3;

/** The server closes every socket of a visitor whose cookie a login replaced, before the answer with the new one. */
const COOKIE_REPLACED = 4001;

/** The server has no room for one more socket, and found out only after it had let this one in. */
const TRY_AGAIN_LATER = 1013;

/** The tabs of one browser share the cookie, so each tells the others here when its login replaces it. */
const LOGIN_CHANNEL = "duskchess-auth";
/** `session` is null when the login failed. */
type LoginNews = { t: "login-start" } | { t: "login-done"; session: SessionResponse | null };
/** A tab has opened a table. The server shows it to every tab of the session, but doesn't say there whose it is. */
type TableNews = { t: "table"; seekId: string };
/** How long to wait for another tab's login, in case that tab was closed in the middle of it. */
const PEER_LOGIN_MS = 15_000;

/** These say nothing about the move itself, so it is sent again. */
const TRY_AGAIN: readonly RequestErrorCode[] = ["OFFLINE", "TIMEOUT", "SERVER_RESTARTING", "RATE_LIMITED"];

export type ConnectionOptions = Readonly<{
  /** The app's own folder. The server's routes are below it. */
  root: URL;
  api: Api;
  WebSocket?: new (url: string) => WebSocket;
}>;

export class Connection {
  readonly api: Api;
  readonly #url: string;
  readonly #WebSocket: new (url: string) => WebSocket;
  readonly #listeners = new Set<() => void>();
  readonly #waiting = new Map<string, Waiting>();
  readonly #seq = new Map<string, number>();
  /** Matches and spectated games some view is showing, with how many views do. */
  readonly #following = new Map<string, number>();
  readonly #watching = new Map<string, number>();
  readonly #inFlight = new Set<string>();
  #state: ServerState = INITIAL;
  #socket: WebSocket | null = null;
  #wantsLobby = false;
  #running = false;
  #opening: Promise<void> | null = null;
  /** While true, the cookie is being replaced. Asking for a session with the old one would undo the login. */
  #verifying = false;
  /** Another tab's login closed the socket, and its new cookie may still be on the way. */
  #cookieComing = false;
  #channel: BroadcastChannel | null = null;
  /** Set while another tab is signing in, for the same reason as `#verifying`. It ends that wait if the tab never does. */
  #peerLogin: ReturnType<typeof setTimeout> | undefined;
  #retryMs = FIRST_RETRY_MS;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Sockets in a row that the server turned away. */
  #refused = 0;
  /** The last session request was answered, and nothing since then says that the cookie is no longer good. */
  #hasSession = false;
  /** When the server last said anything on this socket. */
  #heardAt = 0;
  /** The next look at a quiet socket, or the end of the wait for its answer. */
  #watchdog: ReturnType<typeof setTimeout> | undefined;
  /** Set while a ping waits for its answer: whether anything has come since it was sent. */
  #probe: { heard: boolean } | null = null;

  constructor(options: ConnectionOptions) {
    this.api = options.api;
    const url = new URL("ws", options.root);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.#url = url.href;
    this.#WebSocket = options.WebSocket ?? WebSocket;
  }

  snapshot = (): ServerState => this.#state;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  start(): void {
    if (this.#running) return;
    this.#running = true;
    if (typeof BroadcastChannel !== "undefined") {
      this.#channel = new BroadcastChannel(LOGIN_CHANNEL);
      this.#channel.onmessage = ({ data }: MessageEvent) => void this.#peerNews(data);
    }
    void this.#open();
  }

  stop(): void {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#endPeerLogin();
    this.#channel?.close();
    this.#channel = null;
    const socket = this.#socket;
    this.#socket = null;
    this.#unwatch();
    this.#dropRequests();
    socket?.close();
  }

  /** The browser says the network is back, or the tab is visible again. An open socket may not have survived that. */
  hurry(): void {
    if (!this.#running) return;
    if (this.#socket) return this.#ping(this.#socket);
    if (this.#opening || this.#cookieComing) return;
    clearTimeout(this.#timer);
    // A server that turns this page away isn't asked faster because someone looks at the tab.
    if (this.#refused === 0) this.#retryMs = FIRST_RETRY_MS;
    void this.#open();
  }

  request<T extends ClientMessageType>(t: T, d: ClientMessageOf<T>["d"]): Promise<Ack> {
    const socket = this.#socket;
    if (!socket || this.#state.link !== "online") return Promise.reject(new RequestError("OFFLINE"));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new RequestError("TIMEOUT"));
        // The server may still answer pings, but a request without an answer is a sign of its own.
        if (this.#socket === socket) this.#lost(socket);
      }, REQUEST_TIMEOUT_MS);
      this.#waiting.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ v: 1, id, t, d }));
    });
  }

  // -------------------------------------------------------------- lobby

  openLobby(): void {
    if (this.#wantsLobby) return;
    this.#wantsLobby = true;
    this.#ask("lobby.subscribe", {});
  }

  async createTable(d: ClientMessageOf<"seek.create">["d"]): Promise<string> {
    const { seekId, code } = await this.request("seek.create", d);
    if (seekId) {
      this.#own(seekId);
      this.#tell({ t: "table", seekId });
    }
    return code ?? "";
  }

  // -------------------------------------------------------------- matches

  /** Keeps one match up to date for as long as a view shows it. */
  follow(matchId: string): () => void {
    return this.#hold(this.#following, matchId, () => this.#askFor("play", matchId));
  }

  watch(matchId: string): () => void {
    return this.#hold(this.#watching, matchId, () => this.#askFor("watch", matchId));
  }

  /** Shows the move at once and sends it. A lost connection doesn't lose it. */
  move(matchId: string, uci: string): void {
    const match = this.#state.matches[matchId];
    if (!match || match.pending || match.view.phase !== "LIVE") return;
    const pending: PendingMove = { ply: match.view.ply + 1, uci, clientMoveId: crypto.randomUUID() };
    this.#set({ matches: { ...this.#state.matches, [matchId]: { ...match, pending, moveError: null } } });
    void this.#sendMove(matchId, pending);
  }

  async #sendMove(matchId: string, pending: PendingMove): Promise<void> {
    const { clientMoveId } = pending;
    if (this.#inFlight.has(clientMoveId)) return;
    this.#inFlight.add(clientMoveId);
    try {
      await this.request("match.move", { matchId, ...pending });
    } catch (raw) {
      const error = raw instanceof RequestError ? raw : new RequestError("OFFLINE");
      const match = this.#state.matches[matchId];
      if (match?.pending?.clientMoveId !== clientMoveId) return;
      if (TRY_AGAIN.includes(error.code)) {
        // A new connection, or the end of a pause, comes with a `match.state` that sends it again.
        if (error.code === "RATE_LIMITED") setTimeout(() => this.#resend(matchId), error.retryAfterMs ?? 250);
        if (error.code === "SERVER_RESTARTING") setTimeout(() => this.#ask("match.state", { matchId }), error.retryAfterMs ?? 1_000);
        return;
      }
      this.#set({ matches: { ...this.#state.matches, [matchId]: { ...match, pending: null, moveError: error.code as ErrorCode } } });
      this.#ask("match.state", { matchId });
    } finally {
      this.#inFlight.delete(clientMoveId);
    }
  }

  #resend(matchId: string): void {
    const match = this.#state.matches[matchId];
    if (match?.pending && !match.view.pausedByServer) void this.#sendMove(matchId, match.pending);
  }

  // -------------------------------------------------------------- small changes

  /**
   * Finishes a login. Nothing reconnects until the server has answered, because a session request with the old cookie
   * would start a new guest session and overwrite the cookie of the login.
   */
  verify = async (login: AuthVerifyRequest): Promise<SessionResponse> => {
    this.#verifying = true;
    let session: SessionResponse | null = null;
    try {
      // One that is already on its way has to be over first, for the same reason.
      await this.#opening;
      this.#tell({ t: "login-start" });
      session = await this.api.verify(login);
      this.#signedIn(session);
      return session;
    } finally {
      this.#tell({ t: "login-done", session });
      this.#verifying = false;
      this.#reopen();
    }
  };

  updateProfile = async (body: ProfileUpdateRequest): Promise<SessionResponse> => {
    const session = await this.api.updateProfile(body);
    // A login that finished in the meantime is newer than this answer.
    const now = this.#state.session;
    if (!now || now.account === session.account) this.#know(session);
    return session;
  };

  /** The browser has the cookie of a login now, so a socket opened with the old one is of no more use. */
  #signedIn(session: SessionResponse): void {
    const old = this.#socket;
    this.#socket = null;
    this.#unwatch();
    this.#retryMs = FIRST_RETRY_MS;
    this.#refused = 0;
    this.#hasSession = false;
    this.#know(session, { link: "reconnecting", crowded: false });
    this.#dropRequests();
    old?.close();
  }

  #tell(news: LoginNews | TableNews): void {
    this.#channel?.postMessage(news);
  }

  /**
   * Another tab has opened a table, is signing in, or has finished that. Until it has, nothing here may ask for a session
   * with the old cookie.
   */
  async #peerNews(raw: unknown): Promise<void> {
    const news = raw as Partial<LoginNews | TableNews> | null;
    if (news?.t === "table") {
      if (typeof news.seekId === "string") this.#own(news.seekId);
    } else if (news?.t === "login-start") {
      this.#endPeerLogin();
      this.#peerLogin = setTimeout(() => {
        this.#endPeerLogin();
        this.#reopen();
      }, PEER_LOGIN_MS);
    } else if (news?.t === "login-done") {
      this.#endPeerLogin();
      // The other tab may run another version of this page.
      const session = sessionResponse.safeParse(news.session);
      if (session.success) {
        // A connection that was already being made may have started with the old cookie.
        await this.#opening;
        if (!this.#running) return;
        this.#signedIn(session.data);
      }
      this.#reopen();
    }
  }

  #endPeerLogin(): void {
    clearTimeout(this.#peerLogin);
    this.#peerLogin = undefined;
  }

  /** A view has taken the visitor to their game. */
  arrived(): void {
    if (this.#state.summons) this.#set({ summons: null });
  }

  dismissNotice(): void {
    this.#set({ notice: null });
  }

  // -------------------------------------------------------------- the socket

  #set(change: Partial<ServerState>): void {
    this.#state = { ...this.#state, ...change };
    for (const listener of [...this.#listeners]) listener();
  }

  #own(seekId: string): void {
    if (!this.#state.mine.has(seekId)) this.#set({ mine: new Set([...this.#state.mine, seekId]) });
  }

  /** Who the server says this visitor is, and which open table is theirs. The other tabs may not know that one yet. */
  #know(session: SessionResponse, change: Partial<ServerState> = {}): void {
    this.#set({ ...change, session });
    const seekId = session.openSeek?.seekId;
    if (!seekId || this.#state.mine.has(seekId)) return;
    this.#own(seekId);
    this.#tell({ t: "table", seekId });
  }

  /** For requests whose answer comes as its own message. */
  #ask<T extends ClientMessageType>(t: T, d: ClientMessageOf<T>["d"], onRefused?: (code: ErrorCode) => void): void {
    if (this.#state.link !== "online") return;
    this.request(t, d).catch((error: unknown) => {
      if (!(error instanceof RequestError)) return;
      if (error.code === "RATE_LIMITED") setTimeout(() => this.#ask(t, d, onRefused), error.retryAfterMs ?? 1_000);
      else if (error.code !== "OFFLINE" && error.code !== "TIMEOUT") onRefused?.(error.code);
    });
  }

  #askFor(how: "play" | "watch", matchId: string): void {
    this.#ask(how === "play" ? "match.state" : "spectate.subscribe", { matchId }, (code) =>
      this.#set({ refused: { ...this.#state.refused, [`${how}:${matchId}`]: code } })
    );
  }

  #hold(held: Map<string, number>, matchId: string, ask: () => void): () => void {
    const views = held.get(matchId) ?? 0;
    held.set(matchId, views + 1);
    if (views === 0) ask();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (held.get(matchId) ?? 1) - 1;
      if (left > 0) held.set(matchId, left);
      else held.delete(matchId);
    };
  }

  async #open(): Promise<void> {
    // The end of the login opens the next one itself.
    if (this.#verifying || this.#peerLogin !== undefined) return;
    this.#opening ??= this.#connect().finally(() => (this.#opening = null));
    return this.#opening;
  }

  /** Connects now instead of at the next retry, unless there is a socket. */
  #reopen(): void {
    if (!this.#running || this.#socket) return;
    clearTimeout(this.#timer);
    void this.#open();
  }

  async #connect(): Promise<void> {
    this.#cookieComing = false;
    // The cookie has to exist before the socket opens, and a refused upgrade says nothing useful. A server that has just
    // named the session and only turns the socket away isn't asked for it again each time. Every third time it is, because
    // then either the cookie has gone bad, or the server is away, or it is up and really has no room.
    if (!this.#hasSession || this.#refused % CROWDED_AFTER === CROWDED_AFTER - 1) {
      try {
        const session = await this.api.session();
        if (!this.#running) return;
        this.#hasSession = true;
        this.#know(session);
      } catch (error) {
        if (error instanceof ApiError && error.code === "RATE_LIMITED") {
          this.#turnedAway();
          return this.#retry(error.retryAfterMs ?? 0);
        }
        // It is away, which is something else than being full.
        this.#hasSession = false;
        this.#refused = 0;
        this.#set({ crowded: false });
        return this.#retry();
      }
    }
    const socket = new this.#WebSocket(this.#url);
    this.#socket = socket;
    let opened = false;
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      opened = true;
      this.#seq.clear();
      this.#heardAt = performance.now();
      this.#watch(socket);
      this.#set({ link: "online", crowded: false });
      if (this.#wantsLobby) this.#ask("lobby.subscribe", {});
      for (const matchId of this.#following.keys()) this.#askFor("play", matchId);
      for (const matchId of this.#watching.keys()) this.#askFor("watch", matchId);
    };
    socket.onmessage = (event: MessageEvent) => {
      if (this.#socket === socket) this.#receive(String(event.data));
    };
    socket.onclose = ({ code }: CloseEvent) => {
      if (this.#socket !== socket) return;
      // Without word from the other tab, the usual wait before a retry has to do for its cookie. Nothing may shorten it.
      this.#cookieComing = code === COOKIE_REPLACED;
      this.#lost(socket, !opened || code === TRY_AGAIN_LATER);
    };
  }

  /** `refused` when the server never really let this socket in. Then the waits go on growing. */
  #lost(socket: WebSocket, refused = false): void {
    this.#socket = null;
    this.#unwatch();
    socket.close();
    if (refused) this.#turnedAway();
    else {
      this.#refused = 0;
      this.#retryMs = FIRST_RETRY_MS;
      // The cookie may be another one by now, and a game or a table may have come or gone.
      this.#hasSession = false;
    }
    this.#set({ link: "reconnecting" });
    this.#dropRequests();
    this.#retry();
  }

  #turnedAway(): void {
    this.#refused++;
    this.#set({ crowded: this.#refused >= CROWDED_AFTER });
  }

  #retry(atLeastMs = 0): void {
    if (!this.#running) return;
    if (this.#state.link === "online") this.#set({ link: "reconnecting" });
    clearTimeout(this.#timer);
    // A little randomness, so a restarted server doesn't meet everyone in the same instant.
    this.#timer = setTimeout(() => void this.#open(), Math.max(atLeastMs, Math.round(this.#retryMs * (1 + Math.random() * JITTER))));
    this.#retryMs = Math.min(MAX_RETRY_MS / (1 + JITTER), this.#retryMs * 2);
  }

  // -------------------------------------------------------------- is anyone there?

  /** Looks again once this socket would have been quiet for `QUIET_MS`. */
  #watch(socket: WebSocket): void {
    clearTimeout(this.#watchdog);
    this.#watchdog = setTimeout(() => {
      if (performance.now() - this.#heardAt < QUIET_MS) this.#watch(socket);
      else this.#ping(socket);
    }, this.#heardAt + QUIET_MS - performance.now());
  }

  #unwatch(): void {
    clearTimeout(this.#watchdog);
    this.#probe = null;
  }

  #ping(socket: WebSocket): void {
    // One question at a time. A socket that is still opening has the browser's own time limit.
    if (this.#probe || this.#state.link !== "online") return;
    const probe = (this.#probe = { heard: false });
    clearTimeout(this.#watchdog);
    this.#watchdog = setTimeout(() => {
      this.#probe = null;
      if (probe.heard) this.#watch(socket);
      else this.#lost(socket);
    }, PING_TIMEOUT_MS);
    socket.send(JSON.stringify({ v: 1, id: crypto.randomUUID(), t: "ping", d: {} }));
  }

  #dropRequests(): void {
    for (const { reject, timer } of this.#waiting.values()) {
      clearTimeout(timer);
      reject(new RequestError("OFFLINE"));
    }
    this.#waiting.clear();
  }

  #receive(text: string): void {
    this.#heardAt = performance.now();
    if (this.#probe) this.#probe.heard = true;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = null;
    }
    const parsed = serverMessage.safeParse(raw);
    if (!parsed.success) return this.#set({ outdated: true });
    const message = parsed.data;
    // The answer to a ping. It has done its work already, and nothing on the page has to be drawn again for it.
    if (message.t === "ack" && !this.#waiting.has(message.id)) return;
    const topic = topicOf(message);
    let inOrder = true;
    if (topic !== null && "seq" in message) {
      inOrder = message.seq === (this.#seq.get(topic) ?? 0) + 1;
      this.#seq.set(topic, message.seq);
    }
    const { state, gap } = apply(this.#state, message, performance.now(), inOrder);
    // The state first, so whoever waits for an `ack` finds it already there.
    this.#set(state);
    if (message.t === "ack" || (message.t === "error" && message.id !== null)) this.#answer(message);
    if (gap) this.#catchUp(gap);
    if (message.t === "match.state") this.#resend(message.d.matchId);
  }

  #answer(message: ServerMessageOf<"ack"> | ServerMessageOf<"error">): void {
    const waiting = this.#waiting.get(message.id ?? "");
    if (!waiting) return;
    this.#waiting.delete(message.id ?? "");
    clearTimeout(waiting.timer);
    if (message.t === "ack") waiting.resolve(message.d);
    else waiting.reject(new RequestError(message.d.code, message.d.retryAfterMs ?? null));
  }

  #catchUp(gap: Gap): void {
    if (gap.topic === "match") this.#ask("match.state", { matchId: gap.matchId });
    else if (this.#wantsLobby) this.#ask("lobby.subscribe", {});
  }
}
