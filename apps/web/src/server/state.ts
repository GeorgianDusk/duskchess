/** What the page knows about the server, and how each message changes it. Pure, so every case can be tested. */
import { FIRST_MOVE_MS } from "@duskchess/game-record";
import type {
  ErrorCode,
  GeorgeSeat,
  LiveCard,
  MatchView,
  SeekCard,
  ServerMessage,
  ServerMessageOf,
  SessionResponse,
} from "@duskchess/protocol";

export type PendingMove = Readonly<{ ply: number; uci: string; clientMoveId: string }>;

export type MatchState = Readonly<{
  view: MatchView;
  /** `performance.now()` when `view.clocks` arrived. */
  clocksAt: number;
  /**
   * `performance.now()` when the current position began, with the clocks as they are now. The server says so for a
   * first move, so a reload doesn't start its 60 s again. Otherwise it is when this page first saw it.
   */
  turnAt: number;
  /** Sent or waiting to be sent. It stays until the server shows that ply. */
  pending: PendingMove | null;
  moveError: ErrorCode | null;
  /** The last thing that happened to a draw offer, for the person who made it. */
  draw: "declined" | "lapsed" | null;
}>;

export type ReadyCheck = Readonly<{ stakeLux: string; time: string }>;
export type Spectated = Readonly<{ frame: ServerMessageOf<"spectate.state">["d"]; at: number }>;

export type LobbyState = Readonly<{
  /** Oldest first. */
  seeks: readonly SeekCard[];
  live: readonly LiveCard[];
  george: GeorgeSeat;
  publicStakedEnabled: boolean;
}>;

export type ServerState = Readonly<{
  link: "connecting" | "online" | "reconnecting";
  /** The server answers, but has refused this page a socket several times in a row. */
  crowded: boolean;
  /** The server sent something this build can't read, so the page is older than the server. */
  outdated: boolean;
  session: SessionResponse | null;
  lobby: LobbyState | null;
  /** Tables this visitor opened. */
  mine: ReadonlySet<string>;
  matches: Readonly<Record<string, MatchState>>;
  readyChecks: Readonly<Record<string, ReadyCheck>>;
  watched: Readonly<Record<string, Spectated>>;
  /** Games the server won't show this visitor, as `play:<id>` or `watch:<id>`. */
  refused: Readonly<Record<string, ErrorCode>>;
  /** A game that has just begun for this visitor, until a view has taken them there. */
  summons: string | null;
  /** An error that belongs to no request, such as a failed check before a staked match. */
  notice: Readonly<{ code: ErrorCode; retryAfterMs: number | null }> | null;
}>;

export const INITIAL: ServerState = {
  link: "connecting",
  crowded: false,
  outdated: false,
  session: null,
  lobby: null,
  mine: new Set(),
  matches: {},
  readyChecks: {},
  watched: {},
  refused: {},
  summons: null,
  notice: null,
};

/** What the connection has to ask for again, because a message was missed. */
export type Gap = Readonly<{ topic: "lobby" } | { topic: "match"; matchId: string }>;

const isActive = (view: MatchView): boolean => view.phase === "READY_CHECK" || view.phase === "FUNDING" || view.phase === "LIVE";

/** The oldest table closes first, because every table lives equally long. */
const byAge = (a: SeekCard, b: SeekCard): number => a.expiresAt - b.expiresAt || (a.seekId < b.seekId ? -1 : 1);

/** Keeps a move only while the server may still take it. Its result is on the board otherwise. */
const stillPending = (view: MatchView, pending: PendingMove | null): PendingMove | null =>
  pending && view.phase === "LIVE" && view.ply === pending.ply - 1 ? pending : null;

/** `inOrder` is false when a message before this one was missed. Complete messages don't care. */
export function apply(state: ServerState, message: ServerMessage, now: number, inOrder: boolean): { state: ServerState; gap: Gap | null } {
  const ok = (change: Partial<ServerState>): { state: ServerState; gap: null } => ({ state: { ...state, ...change }, gap: null });
  const missed = (gap: Gap): { state: ServerState; gap: Gap } => ({ state, gap });
  const withMatch = (matchId: string, change: Partial<MatchState>): { state: ServerState; gap: null } =>
    ok({ matches: { ...state.matches, [matchId]: { ...state.matches[matchId]!, ...change } } });

  switch (message.t) {
    case "ack":
      return ok({});
    case "error":
      // A restart shows up as a lost connection anyway.
      return ok(message.id === null && message.d.code !== "SERVER_RESTARTING" ? { notice: { code: message.d.code, retryAfterMs: message.d.retryAfterMs ?? null } } : {});

    case "lobby.snapshot": {
      const { openSeek, seeks, live, george, publicStakedEnabled } = message.d;
      return ok({
        lobby: { seeks: [...seeks].sort(byAge), live, george, publicStakedEnabled },
        ...(openSeek !== undefined
          ? {
              mine: openSeek ? new Set([openSeek.seekId]) : new Set<string>(),
              ...(state.session ? { session: { ...state.session, openSeek } } : {}),
            }
          : {}),
      });
    }
    case "lobby.seek.upsert": {
      const card = message.d;
      if (!state.lobby || !inOrder) return missed({ topic: "lobby" });
      const old = state.lobby.seeks.find((s) => s.seekId === card.seekId);
      if (old && old.version >= card.version) return ok({});
      const others = state.lobby.seeks.filter((s) => s.seekId !== card.seekId);
      return ok({ lobby: { ...state.lobby, seeks: [...others, card].sort(byAge) } });
    }
    case "lobby.seek.remove": {
      if (!state.lobby || !inOrder) return missed({ topic: "lobby" });
      const { seekId } = message.d;
      return ok({ lobby: { ...state.lobby, seeks: state.lobby.seeks.filter((s) => s.seekId !== seekId) } });
    }
    case "lobby.live":
      if (!state.lobby || !inOrder) return missed({ topic: "lobby" });
      return ok({ lobby: { ...state.lobby, ...message.d } });

    case "match.ready_check": {
      const { matchId, stakeLux, time } = message.d;
      return ok({ readyChecks: { ...state.readyChecks, [matchId]: { stakeLux, time } } });
    }
    case "match.state": {
      const view = message.d;
      const old = state.matches[view.matchId];
      const sameTurn =
        old?.view.phase === view.phase && old.view.ply === view.ply && old.view.pausedByServer === view.pausedByServer;
      const next: MatchState = {
        view,
        clocksAt: now,
        turnAt: view.firstMoveLeftMs != null ? now - (FIRST_MOVE_MS - view.firstMoveLeftMs) : sameTurn ? old.turnAt : now,
        pending: stillPending(view, old?.pending ?? null),
        moveError: old?.moveError ?? null,
        draw: view.drawOffer ? null : (old?.draw ?? null),
      };
      return ok({
        matches: { ...state.matches, [view.matchId]: next },
        ...(isActive(view) && !(old && isActive(old.view)) ? { summons: view.matchId, notice: null } : {}),
      });
    }
    case "match.move": {
      const { matchId, ply, uci, san, elapsedMs, clocks } = message.d;
      const match = state.matches[matchId];
      if (!match || !inOrder || ply > match.view.ply + 1) return missed({ topic: "match", matchId });
      if (ply <= match.view.ply) return ok({});
      const view: MatchView = {
        ...match.view,
        ply,
        moves: [...match.view.moves, { uci, san, elapsedMs }],
        clocks,
        // It was about the move that has now been made.
        firstMoveLeftMs: null,
        pausedByServer: false,
      };
      return withMatch(matchId, { view, clocksAt: now, turnAt: now, pending: stillPending(view, match.pending), moveError: null });
    }
    case "match.draw_offer": {
      const { matchId, by, action } = message.d;
      const match = state.matches[matchId];
      if (!match || !inOrder) return missed({ topic: "match", matchId });
      const view = { ...match.view, drawOffer: action === "offer" ? by : null };
      return withMatch(matchId, { view, draw: action === "offer" ? null : action === "decline" ? "declined" : "lapsed" });
    }
    case "spectate.state":
      return ok({ watched: { ...state.watched, [message.d.matchId]: { frame: message.d, at: now } } });
  }
}

/** Messages of one topic share one counter on each socket. */
export function topicOf(message: ServerMessage): string | null {
  switch (message.t) {
    case "ack":
    case "error":
      return null;
    case "lobby.snapshot":
    case "lobby.seek.upsert":
    case "lobby.seek.remove":
    case "lobby.live":
      return "lobby";
    case "spectate.state":
      return `spectate:${message.d.matchId}`;
    default:
      return `match:${message.d.matchId}`;
  }
}

/**
 * Whether the visitor opened this table. The server opens the pinned seat for George's session by itself, so
 * there the name has to do, and only for someone who signed in.
 */
export const isOwn = ({ mine, session }: Pick<ServerState, "mine" | "session">, seek: SeekCard): boolean =>
  mine.has(seek.seekId) || (seek.pinned && session !== null && session.account !== null && session.handle === seek.handle);

/**
 * Whether this table is reached only through its link. A card doesn't say so, but the server sends a private one to
 * nobody except its owner, and without public $DUSK tables every $DUSK table is private. An owner's public $DUSK table
 * can't be told apart from a private one, so it counts as private too: they see it above the list either way.
 */
export const isPrivate = (state: Pick<ServerState, "mine" | "session" | "lobby">, seek: SeekCard): boolean =>
  seek.kind === "STAKED" && (isOwn(state, seek) || state.lobby?.publicStakedEnabled !== true);

/** The visitor's own table, if it is still open. */
export const myTable = (state: ServerState): SeekCard | null => state.lobby?.seeks.find((seek) => isOwn(state, seek)) ?? null;
