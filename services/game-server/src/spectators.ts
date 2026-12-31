/**
 * What everyone but the two players may see. A frame goes in when it happens and comes out only after the
 * delay, so nothing built from this class can show a live position.
 */
import type { LiveCard, MatchEnd } from "@duskchess/protocol";
import { nsOf, type Clock } from "./clock.ts";

export const DELAY_SECONDS = { CASUAL: 30, STAKED: 60 } as const;
const KEEP_ENDED_MS = 300_000;

export type Frame = Readonly<{
  fen: string;
  lastUci: string | null;
  clocks: Readonly<{ white: number; black: number }>;
  end: MatchEnd | null;
}>;
type Profiles = Required<Pick<LiveCard, "white" | "black" | "whiteAvatar" | "blackAvatar">>;
export type Broadcast = Readonly<Profiles & Pick<LiveCard, "matchId" | "time" | "kind"> & { visibility: "PUBLIC" | "PRIVATE" }>;

type Entry = { meta: Broadcast; start: Frame; waiting: { atNs: bigint; frame: Frame }[]; shown: Frame | null; cancel: () => void };

export class Spectators {
  readonly #clock: Clock;
  readonly #onFrame: (matchId: string, frame: Frame) => void;
  readonly #entries = new Map<string, Entry>();

  constructor(clock: Clock, onFrame: (matchId: string, frame: Frame) => void) {
    this.#clock = clock;
    this.#onFrame = onFrame;
  }

  start(meta: Broadcast, start: Frame, atNs: bigint): void {
    this.#entries.set(meta.matchId, { meta, start, waiting: [{ atNs, frame: start }], shown: null, cancel: () => {} });
    this.#release(meta.matchId);
  }

  /** Display changes never release a position or restart the delay. */
  updateProfiles(matchId: string, profiles: Profiles): boolean {
    const entry = this.#entries.get(matchId);
    if (!entry) return false;
    entry.meta = { ...entry.meta, ...profiles };
    return entry.meta.visibility === "PUBLIC" && entry.shown?.end === null;
  }

  /** `atNs` is when the players saw it. */
  push(matchId: string, frame: Frame, atNs: bigint): void {
    const entry = this.#entries.get(matchId);
    if (!entry) return;
    entry.waiting.push({ atNs, frame });
    if (entry.waiting.length === 1) this.#release(matchId);
  }

  /** The delayed position. Before the first frame is due that is the start position, which says nothing. */
  frame(matchId: string): { meta: Broadcast; frame: Frame } | null {
    const entry = this.#entries.get(matchId);
    return entry ? { meta: entry.meta, frame: entry.shown ?? entry.start } : null;
  }

  /** Public games whose delayed stream is running, newest first. A private one is only for people who have its ID. */
  cards(max = 12): LiveCard[] {
    return [...this.#entries.values()]
      .filter(({ meta, shown }) => meta.visibility === "PUBLIC" && shown && !shown.end)
      .slice(-max)
      .reverse()
      .map(({ meta: { visibility: _, ...meta }, shown }) => ({ ...meta, fen: shown!.fen, delaySeconds: DELAY_SECONDS[meta.kind] }));
  }

  stop(): void {
    for (const { cancel } of this.#entries.values()) cancel();
    this.#entries.clear();
  }

  #release(matchId: string): void {
    const entry = this.#entries.get(matchId);
    if (!entry) return;
    entry.cancel();
    const cutoff = this.#clock.nowNs() - nsOf(DELAY_SECONDS[entry.meta.kind] * 1_000);
    let latest: Frame | null = null;
    while (entry.waiting[0] && entry.waiting[0].atNs <= cutoff) latest = entry.waiting.shift()!.frame;
    if (latest) {
      entry.shown = latest;
      this.#onFrame(matchId, latest);
    }
    const next = entry.waiting[0];
    if (next) entry.cancel = this.#clock.after(Number(next.atNs - cutoff) / 1e6, () => this.#release(matchId));
    else if (entry.shown?.end) entry.cancel = this.#clock.after(KEEP_ENDED_MS, () => this.#entries.delete(matchId));
  }
}
