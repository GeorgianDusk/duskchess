/** Bodies of the HTTP routes in §3.5. */
import { z } from "zod";
import { avatarId, handle, hex32, inviteCode, kind, lux, ms, openSeek, side, timeControl, uuid } from "#common";

/** Successful session creation, wallet login and profile updates. */
export const sessionResponse = z.strictObject({
  handle,
  avatar: avatarId.nullish(),
  /** The account proved with `signAuth`, or null for a guest. */
  account: z.string().nullable(),
  activeMatchId: uuid.nullable(),
  /** The visitor's own open table, so a reload can show it again. */
  openSeek: openSeek.nullable(),
});
export type SessionResponse = z.infer<typeof sessionResponse>;

/** PATCH /api/profile. A null avatar clears the selection. */
export const profileUpdateRequest = z.strictObject({
  handle: z.string().min(1).max(32),
  avatar: avatarId.nullable(),
});
export type ProfileUpdateRequest = z.infer<typeof profileUpdateRequest>;

/** `GET /api/auth/challenge`. Pass every field to the wallet's `signAuth` unchanged. */
export const authChallenge = z.strictObject({
  domain: z.string(),
  uri: z.string(),
  chainId: z.literal("dusk:2"),
  nonce: z.string(),
  statement: z.string(),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type AuthChallenge = z.infer<typeof authChallenge>;

/** `POST /api/auth/verify`: what the wallet returned. `message` is the exact text it signed. */
export const authVerifyRequest = z.strictObject({
  account: z.string().min(100).max(140).regex(/^[1-9A-HJ-NP-Za-km-z]+$/),
  message: z.string().min(1).max(2_048),
  signature: z.string().min(1).max(200),
});
export type AuthVerifyRequest = z.infer<typeof authVerifyRequest>;

/** `GET /api/invite/:code`. */
export const inviteView = z.strictObject({
  seekId: uuid,
  code: inviteCode,
  status: z.enum(["OPEN", "MATCHED", "CANCELLED", "EXPIRED"]),
  handle,
  avatar: avatarId.nullish(),
  kind,
  time: timeControl,
  side,
  stakeLux: lux,
  expiresAt: ms,
});
export type InviteView = z.infer<typeof inviteView>;

/** `GET /api/matches/:id/record`. `record` is the base64 of the exact bytes that `gameHash` covers. */
export const matchRecordResponse = z.strictObject({
  matchId: uuid,
  record: z.base64(),
  gameHash: hex32,
  pgn: z.string(),
});
export type MatchRecordResponse = z.infer<typeof matchRecordResponse>;

/** `POST /api/matches/:id/report`. False means this player had already reported this game. */
export const reportResponse = z.strictObject({ counted: z.boolean() });
export type ReportResponse = z.infer<typeof reportResponse>;

/** `GET /healthz`. Each part says what is wrong in words, or "ok". */
export const healthResponse = z.strictObject({
  ok: z.boolean(),
  database: z.string(),
  engine: z.string(),
  signer: z.string(),
  node: z.string(),
  /** The gas account that sends settlements and payouts for the players. `callsToday` counts the last 24 hours. */
  relayer: z.strictObject({ enabled: z.boolean(), callsToday: z.int().nonnegative(), callsPerDay: z.int().nonnegative() }).optional(),
});
export type HealthResponse = z.infer<typeof healthResponse>;

export const HTTP_ERRORS = [
  "BAD_REQUEST",
  "BAD_ORIGIN",
  "NO_SESSION",
  "NOT_FOUND",
  "NOT_ENDED",
  "NOT_YOURS",
  "ALREADY_IN_MATCH",
  "LOGIN_REFUSED",
  "LOGIN_UNAVAILABLE",
  "RATE_LIMITED",
  "INTERNAL",
] as const;
export const httpError = z.strictObject({ error: z.enum(HTTP_ERRORS), retryAfterMs: ms.optional() });
export type HttpError = z.infer<typeof httpError>;
