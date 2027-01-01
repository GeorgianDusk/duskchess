/** Server to client. `seq` rises by 1 per topic on each socket. On a gap, subscribe again. */
import { z } from "zod";
import {
  avatarId,
  color,
  delaySeconds,
  errorCode,
  handle,
  hex32,
  inviteCode,
  kind,
  lux,
  ms,
  openSeek,
  phase,
  side,
  timeControl,
  uuid,
} from "#common";

export const seekCard = z.strictObject({
  seekId: uuid,
  code: inviteCode,
  version: z.int().positive(),
  handle,
  avatar: avatarId.nullish(),
  pinned: z.boolean(),
  kind,
  time: timeControl,
  side,
  stakeLux: lux,
  /** Ignore it when `pinned` is true: that seat has no time limit. */
  expiresAt: ms,
});
export type SeekCard = z.infer<typeof seekCard>;

/** Built from the delayed stream, never from the live game. */
export const liveCard = z.strictObject({
  matchId: uuid,
  white: handle,
  black: handle,
  whiteAvatar: avatarId.nullish(),
  blackAvatar: avatarId.nullish(),
  time: timeControl,
  kind,
  fen: z.string(),
  delaySeconds,
});
export type LiveCard = z.infer<typeof liveCard>;

export const georgeSeat = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("open"), seek: seekCard }),
  z.strictObject({ state: z.literal("playing"), matchId: uuid }),
  z.strictObject({ state: z.literal("away") }),
]);
export type GeorgeSeat = z.infer<typeof georgeSeat>;

export const outcome = z.enum(["WhiteWin", "BlackWin", "Draw", "Void"]);
export type Outcome = z.infer<typeof outcome>;

export const settlementStep = z.enum([
  "SIGN_VERIFY",
  "SUBMIT_VERIFY",
  "HOLD",
  "SIGN_SETTLE",
  "SUBMIT_SETTLE",
  "PAYOUT",
  "DONE",
  "EXPIRED",
]);
export type SettlementStep = z.infer<typeof settlementStep>;

export const escrowView = z.strictObject({
  contractId: hex32,
  escrowMatchId: hex32,
  salt: hex32,
  opponentAccount: z.string(),
  creator: color,
  stakeLux: lux,
  state: z.enum(["AWAITING_CREATE", "AWAITING_JOIN", "FUNDED", "ABANDONED"]),
  /** Block height. */
  settlementDeadline: z.int().nullable(),
  settlement: z
    .strictObject({
      step: settlementStep,
      outcome: outcome.nullable(),
      gameHash: hex32,
      verifySignature: z.string().nullable(),
      settleSignature: z.string().nullable(),
    })
    .nullable(),
});
export type EscrowView = z.infer<typeof escrowView>;

const clocks = z.strictObject({ white: ms, black: ms, running: color.nullable() });
const matchEnd = z.strictObject({
  result: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  termination: z.int().min(1).max(13),
  gameHash: hex32,
});
export type MatchEnd = z.infer<typeof matchEnd>;

export const matchView = z.strictObject({
  matchId: uuid,
  phase,
  you: color,
  white: handle,
  black: handle,
  whiteAvatar: avatarId.nullish(),
  blackAvatar: avatarId.nullish(),
  kind,
  time: timeControl,
  startFen: z.string(),
  ply: ms,
  moves: z.array(z.strictObject({ uci: z.string(), san: z.string(), elapsedMs: ms })),
  /** What was left when the message was sent. `running` is null while no clock is charged: plies 1 and 2, and pauses. */
  clocks,
  /** What was left of the 60 s (`FIRST_MOVE_MS`) for a first move when the message was sent. Only while ply 1 or 2 is due. */
  firstMoveLeftMs: ms.nullish(),
  drawOffer: color.nullable(),
  opponentOnline: z.boolean(),
  pausedByServer: z.boolean(),
  readyDeadline: ms.nullable(),
  /** What each player is about to agree to stake. Only while a staked match waits for both to be ready. */
  readyStakeLux: lux.nullish(),
  ready: z.strictObject({ white: z.boolean(), black: z.boolean() }),
  end: matchEnd.nullable(),
  escrow: escrowView.nullable(),
});
export type MatchView = z.infer<typeof matchView>;

const topic = <T extends string, D extends z.ZodType>(t: T, d: D) =>
  z.strictObject({ v: z.literal(1), t: z.literal(t), seq: z.int().positive(), d });

export const serverMessage = z.discriminatedUnion("t", [
  z.strictObject({
    v: z.literal(1),
    t: z.literal("ack"),
    id: uuid,
    d: z.strictObject({ seekId: uuid.optional(), code: inviteCode.optional(), matchId: uuid.optional() }),
  }),
  z.strictObject({
    v: z.literal(1),
    t: z.literal("error"),
    id: uuid.nullable(),
    d: z.strictObject({ code: errorCode, retryAfterMs: ms.optional() }),
  }),
  topic(
    "lobby.snapshot",
    z.strictObject({
      seeks: z.array(seekCard),
      live: z.array(liveCard),
      george: georgeSeat,
      publicStakedEnabled: z.boolean(),
      /** Which of these tables is the visitor's own. Every page they have open hears of it when that changes. */
      openSeek: openSeek.nullish(),
    })
  ),
  topic("lobby.seek.upsert", seekCard),
  topic("lobby.seek.remove", z.strictObject({ seekId: uuid, version: z.int().positive() })),
  topic("lobby.live", z.strictObject({ live: z.array(liveCard), george: georgeSeat })),
  topic("match.ready_check", z.strictObject({ matchId: uuid, deadline: ms, stakeLux: lux, time: timeControl })),
  topic("match.state", matchView),
  topic(
    "match.move",
    z.strictObject({ matchId: uuid, ply: z.int().min(1).max(600), uci: z.string(), san: z.string(), elapsedMs: ms, clocks })
  ),
  topic("match.draw_offer", z.strictObject({ matchId: uuid, by: color, action: z.enum(["offer", "decline", "lapsed"]) })),
  topic(
    "spectate.state",
    z.strictObject({
      matchId: uuid,
      delaySeconds,
      fen: z.string(),
      lastUci: z.string().nullable(),
      clocks: z.strictObject({ white: ms, black: ms }),
      end: matchEnd.nullable(),
    })
  ),
]);
export type ServerMessage = z.infer<typeof serverMessage>;
export type ServerMessageType = ServerMessage["t"];
export type ServerMessageOf<T extends ServerMessageType> = Extract<ServerMessage, { t: T }>;
