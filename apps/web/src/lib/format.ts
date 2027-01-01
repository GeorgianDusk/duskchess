import { formatDusk } from "@duskchess/escrow-client";
import { FIRST_MOVE_MS } from "@duskchess/game-record";
import { MAX_STAKE_LUX, type Color, type MatchEnd, type SeekCard, type Side, type TimeControl } from "@duskchess/protocol";

export const TIME_NAMES: Readonly<Record<TimeControl, string>> = {
  "1+0": "Bullet",
  "2+1": "Bullet",
  "3+0": "Blitz",
  "5+0": "Blitz",
  "10+0": "Rapid",
};

/** "3 minutes each", for screen readers and tooltips. */
export function timeInWords(time: TimeControl): string {
  const [minutes = "0", increment = "0"] = time.split("+");
  return `${minutes} minute${minutes === "1" ? "" : "s"} each${increment === "0" ? "" : `, plus ${increment} second a move`}`;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** `3:00`, and tenths once every tenth matters. */
export function clockText(ms: number): string {
  const left = Math.max(0, ms);
  const seconds = Math.floor(left / 1_000);
  const text = `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;
  return left < 10_000 && left > 0 ? `${text}.${Math.floor((left % 1_000) / 100)}` : text;
}

/** Time spent on one move. */
export const spentText = (ms: number): string => (ms < 60_000 ? `${(ms / 1_000).toFixed(1)}s` : clockText(ms));

/** "1,000 $DUSK" or "0.5 $DUSK", the way players see an amount. Exact to the last LUX. */
export const duskText = (lux: bigint): string =>
  formatDusk(lux)
    .replace(/^\d+/, (whole) => whole.replace(/\B(?=(?:\d{3})+$)/g, ","))
    .replace(/ DUSK$/, () => " $DUSK");
export const stakeText = (lux: string): string => duskText(BigInt(lux));
/** The prize: both entries together. */
export const potText = (stakeLux: string): string => duskText(2n * BigInt(stakeLux));

/** "1000.5", the way a person types an amount, and `parseDuskInput` reads it. */
export const plainDusk = (lux: bigint): string => formatDusk(lux).replace(/ DUSK$/, "");

/**
 * What a person typed as an entry, in LUX. It goes from text to a whole number of LUX without ever being a float.
 * A `maxLux` of 0 means that the contract has no limit of its own. A comma is refused, because it could mean either
 * thousands or decimals.
 */
export function parseDuskInput(raw: string, maxLux?: bigint | null): { ok: true; lux: bigint } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false, reason }) as const;
  const text = raw.trim();
  if (text === "" || text.startsWith("-")) return no("Enter an amount above 0.");
  const [, whole = "", fraction = ""] = /^(\d*)(?:\.(\d*))?$/.exec(text) ?? [];
  if (whole + fraction === "") return no("Use digits and a dot, like 12.5.");
  if (fraction.length > 9) return no("Use at most 9 decimal places.");
  const lux = BigInt(whole + fraction.padEnd(9, "0"));
  if (lux === 0n) return no("Enter an amount above 0.");
  if (maxLux && lux > maxLux) return no(`Max entry is ${duskText(maxLux)}.`);
  if (lux > MAX_STAKE_LUX) return no(`Max entry is ${duskText(MAX_STAKE_LUX)}.`);
  return { ok: true, lux };
}

/** What the person who joins would play. A card names its creator's side. */
export const joinerSide = (side: Side): Side => (side === "random" ? "random" : side === "white" ? "black" : "white");

export const sideText = (side: Side): string => (side === "random" ? "Random colours" : `You play ${side}`);

/** Tables live for 10 minutes. This computer's clock may be a little off, but it never shows more. */
export const minutesLeft = (seek: Pick<SeekCard, "expiresAt">, nowMs: number): number =>
  Math.min(10, Math.max(0, Math.ceil((seek.expiresAt - nowMs) / 60_000)));

/** By termination code (§4.1). */
const HOW: readonly string[] = [
  "",
  "by checkmate",
  "by resignation",
  "on time",
  "because the opponent left",
  "by stalemate",
  "because neither side can checkmate",
  "by threefold repetition",
  "by the 50-move rule",
  "by agreement",
  "on time, because the other side can’t checkmate",
  // 600 single turns, which is 300 moves the way players count them.
  "at the 300-move limit",
  `because the first move wasn’t made in ${FIRST_MOVE_MS / 1_000} seconds`,
  "because the server was down for too long",
];

/** "You won" and "by checkmate". `you` is null for a spectator. */
export function endText({ result, termination }: Pick<MatchEnd, "result" | "termination">, you: Color | null): { headline: string; how: string } {
  const how = HOW[termination] ?? "";
  if (result === 3) return { headline: "Draw", how };
  if (result === 4) return { headline: "Match void", how };
  const winner: Color = result === 1 ? "white" : "black";
  if (!you) return { headline: winner === "white" ? "White won" : "Black won", how };
  return { headline: winner === you ? "You won" : "You lost", how: termination === 4 && winner !== you ? "because you left" : how };
}
