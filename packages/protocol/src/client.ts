/** Client to server. Unknown fields, unknown types and oversized frames are refused. */
import { z } from "zod";
import { inviteCode, kind, lux, MAX_FRAME_BYTES, MAX_STAKE_LUX, side, timeControl, uuid, visibility } from "#common";

const message = <T extends string, D extends z.ZodType>(t: T, d: D) =>
  z.strictObject({ v: z.literal(1), id: uuid, t: z.literal(t), d });

const matchOnly = z.strictObject({ matchId: uuid });

export const seekCreate = z
  .strictObject({ kind, visibility, time: timeControl, side, stakeLux: lux })
  .refine((d) => (d.kind === "CASUAL" ? d.stakeLux === "0" : d.stakeLux !== "0" && BigInt(d.stakeLux) <= MAX_STAKE_LUX), {
    path: ["stakeLux"],
    error: `a casual table has no entry, and a $DUSK table needs an entry from 1 to ${MAX_STAKE_LUX} LUX`,
  });

const txHash = z
  .string()
  .regex(/^(?:0x)?[0-9a-fA-F]{64}$/)
  .transform((hash) => hash.slice(-64).toLowerCase());

export const clientMessage = z.discriminatedUnion("t", [
  /** Asks for an `ack` and nothing else, so a page can tell a quiet connection from a dead one. */
  message("ping", z.strictObject({})),
  message("lobby.subscribe", z.strictObject({})),
  message("seek.create", seekCreate),
  message("seek.cancel", z.strictObject({ seekId: uuid })),
  message("seek.join", z.union([z.strictObject({ seekId: uuid }), z.strictObject({ code: inviteCode })])),
  message("match.ready_check", z.strictObject({ matchId: uuid, ready: z.boolean() })),
  message(
    "match.escrow_tx",
    z.strictObject({
      matchId: uuid,
      fn: z.enum(["create_match", "join_match"]),
      submission: z.enum(["sent", "not_sent", "unknown"]),
      txHash: txHash.nullable(),
    })
  ),
  message("match.state", matchOnly),
  message(
    "match.move",
    z.strictObject({
      matchId: uuid,
      ply: z.int().min(1).max(600),
      uci: z.string().regex(/^[a-h][1-8][a-h][1-8][qrbn]?$/),
      clientMoveId: uuid,
    })
  ),
  message("match.resign", matchOnly),
  message("match.draw_offer", z.strictObject({ matchId: uuid, action: z.enum(["offer", "accept", "decline"]) })),
  message("spectate.subscribe", matchOnly),
]);

export type ClientMessage = z.infer<typeof clientMessage>;
export type ClientMessageType = ClientMessage["t"];
export type ClientMessageOf<T extends ClientMessageType> = Extract<ClientMessage, { t: T }>;

export type ParsedClientMessage =
  | Readonly<{ ok: true; message: ClientMessage }>
  /** `id` is the message's own ID when it had a valid one, so the error can name it. */
  | Readonly<{ ok: false; id: string | null; reason: string }>;

const withId = z.looseObject({ id: uuid });

/** One text frame, already decoded. The size limit counts UTF-8 bytes. */
export function parseClientMessage(text: string): ParsedClientMessage {
  // A UTF-16 unit is at least one byte, so this rejects long text without encoding it first.
  if (text.length > MAX_FRAME_BYTES || new TextEncoder().encode(text).length > MAX_FRAME_BYTES) {
    return { ok: false, id: null, reason: "the message is over 4 KB" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, id: null, reason: "not JSON" };
  }
  const parsed = clientMessage.safeParse(raw);
  if (parsed.success) return { ok: true, message: parsed.data };
  const id = withId.safeParse(raw);
  return { ok: false, id: id.success ? id.data.id : null, reason: z.prettifyError(parsed.error) };
}
