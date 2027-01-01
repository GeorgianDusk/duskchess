/**
 * The game server as this page sees it. Everything the page sends goes through the server's own parser, and
 * everything it receives is checked against the protocol first, so neither side can drift.
 */
import { encodeRecord, hashRecordHex, recordToPgn, STANDARD_FEN, TERMINATION, ZERO_32, type GameRecord } from "@duskchess/game-record";
import {
  parseClientMessage,
  profileUpdateRequest,
  serverMessage,
  validateHandle,
  type AuthChallenge,
  type ClientMessage,
  type ClientMessageOf,
  type ClientMessageType,
  type ErrorCode,
  type InviteView,
  type LiveCard,
  type MatchRecordResponse,
  type MatchView,
  type ProfileUpdateRequest,
  type SeekCard,
  type ServerMessageOf,
  type ServerMessageType,
  type SessionResponse,
} from "@duskchess/protocol";
import { act } from "react";
import { ApiError, type Api } from "../src/server/api";
import { topicOf } from "../src/server/state";

export const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
export const MATCH = uuid(0xaaa);
export const CODE = "7K3M9QXR2T";

type Reply = { ack?: ServerMessageOf<"ack">["d"]; error?: ErrorCode; retryAfterMs?: number; silent?: boolean };
type Topic = Exclude<ServerMessageType, "ack" | "error">;

export class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  readonly url: string;
  open = false;
  readonly #server: FakeServer;
  constructor(server: FakeServer, url: string) {
    this.url = url;
    this.#server = server;
    server.accept(this);
  }
  send(data: string): void {
    this.#server.receive(this, data);
  }
  close(): void {
    this.open = false;
  }
}

export class FakeServer {
  socket: FakeSocket | null = null;
  readonly sockets: FakeSocket[] = [];
  readonly received: ClientMessage[] = [];
  /** Answers by message type. Without one, the message is acknowledged. */
  readonly answers: { [T in ClientMessageType]?: (d: ClientMessageOf<T>["d"]) => Reply | void } = {};
  /** While true, no connection can be made. */
  down = false;
  /** While true, sessions work but no socket is let in, as for the sixth tab of one browser. */
  full = false;
  session: SessionResponse = { handle: "Guest 1000", account: null, activeMatchId: null, openSeek: null };
  invites: Record<string, InviteView> = {};
  records: Record<string, MatchRecordResponse> = {};
  reports: string[] = [];
  profiles: ProfileUpdateRequest[] = [];
  /** Accounts that may be called George. */
  georges: string[] = [];
  logins: Parameters<Api["verify"]>[0][] = [];
  lobby: ServerMessageOf<"lobby.snapshot">["d"] = { seeks: [], live: [], george: { state: "away" }, publicStakedEnabled: false };
  matches: Record<string, MatchView> = {};
  watched: Record<string, ServerMessageOf<"spectate.state">["d"]> = {};
  readonly #seq = new Map<string, number>();

  readonly WebSocket: new (url: string) => WebSocket;
  /**
   * React's `act` around what a test pushes, or nothing for tests that render nothing, since `act` never ends
   * while timers are faked. Replies need none: they come while the test waits inside one already.
   */
  readonly #act: (work: () => Promise<void>) => Promise<void>;

  constructor(options: { rendering: boolean } = { rendering: true }) {
    this.#act = options.rendering ? (work) => act(work) : (work) => work();
    const server = this;
    this.WebSocket = class extends FakeSocket {
      constructor(url: string) {
        super(server, url);
      }
    } as unknown as new (url: string) => WebSocket;
  }

  readonly api: Api = {
    session: async () => {
      if (this.down) throw new ApiError("OFFLINE");
      return this.session;
    },
    challenge: async (): Promise<AuthChallenge> => ({
      domain: "localhost:3000",
      uri: "http://localhost:3000",
      chainId: "dusk:2",
      nonce: "nonce-1",
      statement: "Sign in to Dusk.Chess (testnet). This moves no funds.",
      issuedAt: "2026-12-31T00:00:00.000Z",
      expiresAt: "2026-12-31T00:05:00.000Z",
    }),
    verify: async (login) => {
      this.logins.push(login);
      this.session = { ...this.session, account: login.account };
      // As the real one does: the old cookie's sockets go first, then the answer with the new cookie.
      this.#close(4001);
      return this.session;
    },
    updateProfile: async (body) => {
      if (this.down) throw new ApiError("OFFLINE");
      this.profiles.push(profileUpdateRequest.parse(body));
      const { account } = this.session;
      const name = validateHandle(body.handle, { allowGeorge: account !== null && this.georges.includes(account) });
      if (!name.ok) throw new ApiError("BAD_REQUEST");
      this.session = { ...this.session, handle: name.handle, avatar: body.avatar };
      return this.session;
    },
    invite: async (code) => {
      const invite = this.invites[code];
      if (!invite) throw new ApiError("NOT_FOUND");
      return invite;
    },
    record: async (matchId) => {
      const record = this.records[matchId];
      if (!record) throw new ApiError("NOT_ENDED");
      return record;
    },
    report: async (matchId) => ({ counted: this.reports.push(matchId) === 1 }),
  };

  accept(socket: FakeSocket): void {
    this.sockets.push(socket);
    queueMicrotask(() => {
      if (this.down || this.full) return socket.onclose?.({ code: 1006 });
      this.socket = socket;
      this.#seq.clear();
      socket.open = true;
      socket.onopen?.();
    });
  }

  receive(socket: FakeSocket, data: string): void {
    const parsed = parseClientMessage(data);
    if (!parsed.ok) throw new Error(`the server would refuse this: ${parsed.reason}`);
    const { message } = parsed;
    this.received.push(message);
    queueMicrotask(() => {
      if (!socket.open) return;
      const answer = (this.answers[message.t] as ((d: unknown) => Reply | void) | undefined)?.(message.d) ?? {};
      if (answer.silent) return;
      if (answer.error) {
        return this.#write({ v: 1, t: "error", id: message.id, d: { code: answer.error, ...(answer.retryAfterMs ? { retryAfterMs: answer.retryAfterMs } : {}) } });
      }
      if (message.t === "match.state" && !this.matches[message.d.matchId]) return this.#write({ v: 1, t: "error", id: message.id, d: { code: "NOT_YOURS" } });
      if (message.t === "spectate.subscribe" && !this.watched[message.d.matchId]) return this.#write({ v: 1, t: "error", id: message.id, d: { code: "NOT_FOUND" } });
      this.#write({ v: 1, t: "ack", id: message.id, d: answer.ack ?? {} });
      if (message.t === "lobby.subscribe") this.#topic("lobby.snapshot", this.lobby);
      if (message.t === "match.state") this.#topic("match.state", this.matches[message.d.matchId]!);
      if (message.t === "spectate.subscribe") this.#topic("spectate.state", this.watched[message.d.matchId]!);
    });
  }

  /** Something that happens on the server. */
  push<T extends Topic>(t: T, d: ServerMessageOf<T>["d"]): Promise<void> {
    if (t === "match.state") this.matches[(d as MatchView).matchId] = d as MatchView;
    return this.#act(async () => this.#topic(t, d));
  }
  /** A message the page never gets to see, so its counter jumps. */
  lose<T extends Topic>(t: T, d: ServerMessageOf<T>["d"]): void {
    const topic = topicOf({ v: 1, t, seq: 1, d } as ServerMessageOf<T>)!;
    this.#seq.set(topic, (this.#seq.get(topic) ?? 0) + 1);
  }
  announce(code: ErrorCode): Promise<void> {
    return this.#act(async () => this.#write({ v: 1, t: "error", id: null, d: { code } }));
  }
  raw(data: string): Promise<void> {
    return this.#act(async () => this.socket?.onmessage?.({ data }));
  }
  /** The connection drops, or the server closes it with a code of its own. */
  drop(code = 1006): Promise<void> {
    return this.#act(async () => this.#close(code));
  }

  sent<T extends ClientMessageType>(t: T): ClientMessageOf<T>["d"][] {
    return this.received.filter((m) => m.t === t).map((m) => m.d) as ClientMessageOf<T>["d"][];
  }

  #close(code: number): void {
    const { socket } = this;
    this.socket = null;
    if (socket) socket.open = false;
    socket?.onclose?.({ code });
  }
  #topic<T extends Topic>(t: T, d: ServerMessageOf<T>["d"]): void {
    const topic = topicOf({ v: 1, t, seq: 1, d } as ServerMessageOf<T>)!;
    const seq = (this.#seq.get(topic) ?? 0) + 1;
    this.#seq.set(topic, seq);
    this.#write({ v: 1, t, seq, d });
  }
  #write(message: unknown): void {
    this.socket?.onmessage?.({ data: JSON.stringify(serverMessage.parse(message)) });
  }
}

// ---------------------------------------------------------------- things the server might say

export const seek = (n: number, change: Partial<SeekCard> = {}): SeekCard => ({
  seekId: uuid(n),
  code: `ABCDEFGH${String(n % 100).padStart(2, "0")}`,
  version: 1,
  handle: `Guest ${n}`,
  pinned: false,
  kind: "CASUAL",
  time: "3+0",
  side: "random",
  stakeLux: "0",
  expiresAt: Date.now() + n * 60_000,
  ...change,
});

export const invite = (change: Partial<InviteView> = {}): InviteView => ({
  seekId: uuid(7),
  code: CODE,
  status: "OPEN",
  handle: "Guest 7",
  kind: "CASUAL",
  time: "5+0",
  side: "white",
  stakeLux: "0",
  expiresAt: Date.now() + 300_000,
  ...change,
});

export const live = (change: Partial<LiveCard> = {}): LiveCard => ({
  matchId: uuid(50),
  white: "Guest 51",
  black: "Guest 52",
  time: "2+1",
  kind: "CASUAL",
  fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
  delaySeconds: 30,
  ...change,
});

export const matchView = (change: Partial<MatchView> = {}): MatchView => ({
  matchId: MATCH,
  phase: "LIVE",
  you: "white",
  white: "Guest 1000",
  black: "Guest 2000",
  kind: "CASUAL",
  time: "3+0",
  startFen: STANDARD_FEN,
  ply: 0,
  moves: [],
  clocks: { white: 180_000, black: 180_000, running: null },
  drawOffer: null,
  opponentOnline: true,
  pausedByServer: false,
  readyDeadline: null,
  ready: { white: false, black: false },
  end: null,
  escrow: null,
  ...change,
});

export const SCHOLARS_MATE = [
  { uci: "e2e4", san: "e4", elapsedMs: 1_200 },
  { uci: "e7e5", san: "e5", elapsedMs: 900 },
  { uci: "d1h5", san: "Qh5", elapsedMs: 2_100 },
  { uci: "b8c6", san: "Nc6", elapsedMs: 1_500 },
  { uci: "f1c4", san: "Bc4", elapsedMs: 1_800 },
  { uci: "g8f6", san: "Nf6", elapsedMs: 2_400 },
  { uci: "h5f7", san: "Qxf7#", elapsedMs: 3_000 },
];

/** A finished scholar's mate, and the record that belongs to it. */
export function finished(change: Partial<GameRecord> = {}, view: Partial<MatchView> = {}): { view: MatchView; reply: MatchRecordResponse } {
  const record: GameRecord = {
    chainId: 0,
    contractId: ZERO_32,
    matchId: ZERO_32,
    serverMatchId: MATCH,
    variant: 0,
    startFen: STANDARD_FEN,
    baseMs: 180_000,
    incrementMs: 0,
    startedAtMs: 1_798_761_600_000,
    result: 1,
    termination: TERMINATION.CHECKMATE,
    tailMs: 0,
    plies: SCHOLARS_MATE.map(({ uci, elapsedMs }) => ({ uci, elapsedMs })),
    ...change,
  };
  const bytes = encodeRecord(record);
  const gameHash = hashRecordHex(bytes);
  return {
    view: matchView({
      phase: "ENDED",
      ply: 7,
      moves: SCHOLARS_MATE,
      clocks: { white: 173_100, black: 176_100, running: null },
      end: { result: 1, termination: 1, gameHash },
      ...view,
    }),
    reply: { matchId: MATCH, record: Buffer.from(bytes).toString("base64"), gameHash, pgn: recordToPgn(record) },
  };
}
