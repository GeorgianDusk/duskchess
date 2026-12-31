/** The pieces every message is built from. Times are whole milliseconds and amounts are decimal strings in LUX. */
import { z } from "zod";

export const TIME_CONTROLS = {
  "1+0": { baseMs: 60_000, incrementMs: 0 },
  "2+1": { baseMs: 120_000, incrementMs: 1_000 },
  "3+0": { baseMs: 180_000, incrementMs: 0 },
  "5+0": { baseMs: 300_000, incrementMs: 0 },
  "10+0": { baseMs: 600_000, incrementMs: 0 },
} as const;
export type TimeControl = keyof typeof TIME_CONTROLS;
export const DEFAULT_TIME_CONTROL: TimeControl = "3+0";
export const TIME_CONTROL_NAMES = Object.keys(TIME_CONTROLS) as TimeControl[];

export function timeControlOf(baseMs: number, incrementMs: number): TimeControl {
  const found = TIME_CONTROL_NAMES.find((name) => {
    const control = TIME_CONTROLS[name];
    return control.baseMs === baseMs && control.incrementMs === incrementMs;
  });
  if (!found) throw new RangeError(`no time control has ${baseMs} ms + ${incrementMs} ms`);
  return found;
}

/** Upper bound for one player's entry in LUX (half of signed 64-bit max, preventing 2x pot overflow). Deploy-time contract caps may be lower. */
export const MAX_STAKE_LUX = 4_611_686_018_427_387_903n;
/** The largest frame the server reads from a client. */
export const MAX_FRAME_BYTES = 4_096;

/** Lowercased on the way in, so IDs compare as plain text. */
export const uuid = z.uuid().toLowerCase();
export const timeControl = z.enum(TIME_CONTROL_NAMES as [TimeControl, ...TimeControl[]]);
export const color = z.enum(["white", "black"]);
export const side = z.enum(["white", "black", "random"]);
export const kind = z.enum(["CASUAL", "STAKED"]);
export const visibility = z.enum(["PUBLIC", "PRIVATE"]);
export const phase = z.enum(["READY_CHECK", "FUNDING", "LIVE", "ENDED", "ABORTED"]);
// `abort` keeps later checks from running BigInt on text that already failed.
export const lux = z.string().regex(/^(?:0|[1-9]\d{0,19})$/, { abort: true });
/** Ten Crockford Base32 characters: no I, L, O or U. */
export const inviteCode = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{10}$/);
/** The visitor's own open table. */
export const openSeek = z.strictObject({ seekId: uuid, code: inviteCode });
export const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
export const ms = z.int().nonnegative();
export const delaySeconds = z.union([z.literal(30), z.literal(60)]);
export const handle = z.string().min(1).max(40);
export const AVATAR_IDS = ["elf", "dwarf", "wizard", "halfling", "ent"] as const;
export type AvatarId = (typeof AVATAR_IDS)[number];
export const avatarId = z.enum(AVATAR_IDS);

const reservedNames = new Set([
  "dusk", "duskchess", "chessdusk", "admin", "moderator", "referee", "official", "foundation", "support", "system",
]);
const blockedWords = new Set([
  "asshole", "bitch", "cunt", "dick", "fuck", "motherfucker", "shit", "faggot", "nigger", "nigga", "retard",
]);

/** Both the profile form and the server use the trimmed spelling for display. */
export function validateHandle(
  raw: string,
  options?: { allowGeorge?: boolean }
): { ok: true; handle: string } | { ok: false; reason: string } {
  const handle = raw.trim();
  if (handle.length < 3 || handle.length > 20) return { ok: false, reason: "Use 3 to 20 characters." };
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9_-]| (?! )){1,18}[A-Za-z0-9]$/.test(handle)) {
    return { ok: false, reason: "Use A–Z, 0–9, single spaces, _ or -. Start and end with a letter or number." };
  }
  const words = handle.toLowerCase().split(/[ _-]+/);
  const compact = words.join("");
  if (reservedNames.has(compact) || (compact === "george" && options?.allowGeorge !== true)) {
    return { ok: false, reason: "That name is reserved." };
  }
  if (blockedWords.has(compact) || words.some((word) => blockedWords.has(word))) {
    return { ok: false, reason: "Please choose a different name." };
  }
  return { ok: true, handle };
}

export type Uuid = string;
export type Color = z.infer<typeof color>;
export type Side = z.infer<typeof side>;
export type Kind = z.infer<typeof kind>;
export type Visibility = z.infer<typeof visibility>;
export type Phase = z.infer<typeof phase>;

/** What a person typed or pasted, as a code. Reads I and L as 1 and O as 0. Null if it can't be one. */
export function normalizeInviteCode(text: string): string | null {
  const code = text.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replaceAll("O", "0");
  return inviteCode.safeParse(code).success ? code : null;
}

export const ERROR_CODES = [
  "BAD_MESSAGE",
  "RATE_LIMITED",
  "NOT_FOUND",
  "NOT_YOURS",
  "SEEK_GONE",
  "SEEK_LIMIT",
  "ALREADY_IN_MATCH",
  "COOLDOWN",
  "WALLET_REQUIRED",
  "PUBLIC_STAKED_DISABLED",
  "BALANCE_LOW",
  "ESCROW_FULL",
  "ESCROW_PAUSED",
  "NOT_YOUR_TURN",
  "ILLEGAL_MOVE",
  "STALE_PLY",
  "MATCH_OVER",
  "SERVER_RESTARTING",
] as const;
export const errorCode = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof errorCode>;
