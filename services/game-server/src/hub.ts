/** Open sockets and who is behind them. Knows nothing about chess. */
import { serverMessage, type AvatarId, type ErrorCode, type ServerMessage } from "@duskchess/protocol";
import type { WebSocket } from "ws";
import { nsOf, type Clock } from "./clock.ts";

export const PING_MS = 5_000;
export const SILENCE_MS = 20_000;
export const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_WATCHED = 10;

/** One per session, shared by its sockets. */
export type Visitor = { readonly id: string; handle: string; avatar: AvatarId | null; account: string | null };

export type Conn = {
  readonly socket: WebSocket;
  readonly visitor: Visitor;
  readonly ipHash: Buffer;
  readonly ip: string;
  heardNs: bigint;
  readonly seq: Map<string, number>;
  lobby: boolean;
  /** Games this socket watches, oldest first. */
  readonly watching: Set<string>;
};

/** The messages that carry `seq`. */
export type TopicMessage = Extract<ServerMessage, { seq: number }>;
type TopicType = TopicMessage["t"];
type DataOf<T extends TopicType> = Extract<TopicMessage, { t: T }>["d"];

export type Presence = Readonly<{
  /** The first socket of a session opened. */
  onOnline(visitor: Visitor): void;
  /** The last one went away, at `sinceNs`. */
  onOffline(visitor: Visitor, sinceNs: bigint): void;
  /** Still away after 20 s. */
  onGone(visitor: Visitor): void;
}>;

export class Hub {
  readonly #clock: Clock;
  readonly #presence: Presence;
  readonly #conns = new Set<Conn>();
  readonly #sessions = new Map<string, { visitor: Visitor; conns: Set<Conn> }>();
  readonly #leaving = new Map<string, () => void>();
  #stopPing = () => {};
  /** In tests every outgoing message is checked against the protocol schema. */
  readonly #validate: boolean;

  constructor(clock: Clock, presence: Presence, validate = false) {
    this.#clock = clock;
    this.#presence = presence;
    this.#validate = validate;
    this.#ping();
  }

  get size(): number {
    return this.#conns.size;
  }
  countSession = (sessionId: string): number => this.#sessions.get(sessionId)?.conns.size ?? 0;
  countIp = (ip: string): number => [...this.#conns].filter((conn) => conn.ip === ip).length;
  isOnline = (sessionId: string): boolean => this.#sessions.has(sessionId);
  /** True while connected or still inside the 20 s disconnect grace window before `onGone` fires. */
  isPresent = (sessionId: string): boolean => this.#sessions.has(sessionId) || this.#leaving.has(sessionId);
  lobbyConns = (): Conn[] => [...this.#conns].filter((conn) => conn.lobby);
  connsOf = (sessionId: string): Conn[] => [...(this.#sessions.get(sessionId)?.conns ?? [])];
  visitors = (): Visitor[] => [...this.#sessions.values()].map((s) => s.visitor);

  updateProfile({ id, handle, avatar }: Pick<Visitor, "id" | "handle" | "avatar">): void {
    const visitor = this.#sessions.get(id)?.visitor;
    if (visitor) Object.assign(visitor, { handle, avatar });
  }

  /** Sockets of one session share one visitor, so pass a freshly loaded row and use what comes back. */
  add(socket: WebSocket, loaded: Visitor, ip: string, ipHash: Buffer): Conn {
    const session = this.#sessions.get(loaded.id);
    const visitor = session?.visitor ?? loaded;
    visitor.account = loaded.account;
    const conn: Conn = { socket, visitor, ip, ipHash, heardNs: this.#clock.nowNs(), seq: new Map(), lobby: false, watching: new Set() };
    this.#conns.add(conn);
    if (session) session.conns.add(conn);
    else this.#sessions.set(visitor.id, { visitor, conns: new Set([conn]) });
    this.#leaving.get(visitor.id)?.();
    this.#leaving.delete(visitor.id);
    if (!session) this.#presence.onOnline(visitor);
    return conn;
  }

  /** False once a socket was closed from here. Whatever its client still sends no longer counts. */
  has = (conn: Conn): boolean => this.#conns.has(conn);

  /** Closes one socket at once, without waiting for the client to agree. */
  drop(conn: Conn, code: number): void {
    this.remove(conn);
    conn.socket.close(code);
  }

  /** Closes every socket of a session whose cookie was replaced. Its page reconnects with the new one. */
  closeSession(sessionId: string, code = 4001): void {
    for (const conn of [...(this.#sessions.get(sessionId)?.conns ?? [])]) this.drop(conn, code);
  }

  heard(conn: Conn): void {
    conn.heardNs = this.#clock.nowNs();
  }

  /** `sinceNs` is when the visitor left. Their open table closes `graceMs` from now, so a page reload keeps it. */
  remove(conn: Conn, sinceNs = this.#clock.nowNs(), graceMs = SILENCE_MS): void {
    if (!this.#conns.delete(conn)) return;
    const { visitor } = conn;
    const session = this.#sessions.get(visitor.id);
    session?.conns.delete(conn);
    if (!session || session.conns.size > 0) return;
    this.#sessions.delete(visitor.id);
    this.#leaving.set(
      visitor.id,
      this.#clock.after(graceMs, () => {
        this.#leaving.delete(visitor.id);
        this.#presence.onGone(visitor);
      })
    );
    this.#presence.onOffline(visitor, sinceNs);
  }

  watch(conn: Conn, matchId: string): void {
    conn.watching.delete(matchId);
    conn.watching.add(matchId);
    const oldest = conn.watching.values().next().value;
    if (conn.watching.size > MAX_WATCHED && oldest) conn.watching.delete(oldest);
  }

  ack(conn: Conn, id: string, d: Extract<ServerMessage, { t: "ack" }>["d"] = {}): void {
    this.#write(conn, { v: 1, t: "ack", id, d });
  }

  error(conn: Conn, id: string | null, code: ErrorCode, retryAfterMs?: number): void {
    this.#write(conn, { v: 1, t: "error", id, d: retryAfterMs ? { code, retryAfterMs } : { code } });
  }

  /** `seq` counts per topic and socket, so a gap always means that this socket missed something. */
  send<T extends TopicType>(conn: Conn, topic: string, t: T, d: DataOf<T>): void {
    const seq = (conn.seq.get(topic) ?? 0) + 1;
    conn.seq.set(topic, seq);
    this.#write(conn, { v: 1, t, seq, d } as TopicMessage);
  }

  toSession<T extends TopicType>(sessionId: string, topic: string, t: T, d: DataOf<T>): void {
    for (const conn of this.#sessions.get(sessionId)?.conns ?? []) this.send(conn, topic, t, d);
  }

  errorToSession(sessionId: string, code: ErrorCode, retryAfterMs?: number): void {
    for (const conn of this.#sessions.get(sessionId)?.conns ?? []) this.error(conn, null, code, retryAfterMs);
  }

  /** Everyone looking at the lobby, or only the one session a private table belongs to. */
  toLobby<T extends TopicType>(t: T, d: DataOf<T>, onlySession?: string): void {
    for (const conn of this.#conns) {
      if (conn.lobby && (!onlySession || conn.visitor.id === onlySession)) this.send(conn, "lobby", t, d);
    }
  }

  toWatchers(matchId: string, d: DataOf<"spectate.state">): void {
    for (const conn of this.#conns) if (conn.watching.has(matchId)) this.send(conn, `spectate:${matchId}`, "spectate.state", d);
  }

  /** Closes everything. `code` 1012 tells clients to reconnect. */
  close(code: number): void {
    this.#stopPing();
    for (const cancel of this.#leaving.values()) cancel();
    this.#leaving.clear();
    for (const conn of this.#conns) {
      this.error(conn, null, "SERVER_RESTARTING");
      conn.socket.close(code);
    }
    this.#conns.clear();
    this.#sessions.clear();
  }

  #write(conn: Conn, message: ServerMessage): void {
    const { socket } = conn;
    if (socket.readyState !== socket.OPEN) return;
    if (this.#validate) serverMessage.parse(message);
    socket.send(JSON.stringify(message));
    // A client that reads too slowly would otherwise use up this process's memory.
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) socket.terminate();
  }

  #ping(): void {
    this.#stopPing = this.#clock.after(PING_MS, () => {
      const now = this.#clock.nowNs();
      for (const conn of [...this.#conns]) {
        if (now - conn.heardNs >= nsOf(SILENCE_MS)) {
          conn.socket.terminate();
          // They have been silent for the whole 20 s already. The first unanswered ping is when they left.
          this.remove(conn, conn.heardNs + nsOf(PING_MS), 0);
        } else if (conn.socket.readyState === conn.socket.OPEN) conn.socket.ping();
      }
      this.#ping();
    });
  }
}
