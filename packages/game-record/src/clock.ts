/** Clock arithmetic, shared by the server, the PGN writer and the replay check so they can't disagree. */

/** Plies 1 and 2 have this long each. Their time is recorded, not charged, and earns no increment. */
export const FIRST_MOVE_MS = 60_000;

export type Clocks = Readonly<{ white: number; black: number }>;

/** `ply` counts from 1. */
export const isCharged = (ply: number): boolean => ply > 2;

/**
 * The mover's clock after `ply`, or null if the flag had fallen. Using exactly the time that was left is already
 * too late, as it is for the server's timer.
 */
export function chargeMove(ply: number, clockMs: number, elapsedMs: number, incrementMs: number): number | null {
  if (!isCharged(ply)) return elapsedMs < FIRST_MOVE_MS ? clockMs : null;
  return elapsedMs < clockMs ? clockMs - elapsedMs + incrementMs : null;
}

/** Both clocks after every ply, starting with the clocks before ply 1. Throws if a flag had fallen before its move. */
export function clocksAfter(record: {
  baseMs: number;
  incrementMs: number;
  startFen: string;
  plies: readonly { elapsedMs: number }[];
}): Clocks[] {
  const blackStarts = record.startFen.split(" ")[1] === "b";
  const clocks = { white: record.baseMs, black: record.baseMs };
  const out: Clocks[] = [{ ...clocks }];
  record.plies.forEach(({ elapsedMs }, i) => {
    const mover = (i % 2 === 1) !== blackStarts ? "black" : "white";
    const left = chargeMove(i + 1, clocks[mover], elapsedMs, record.incrementMs);
    if (left === null) throw new RangeError(`ply ${i + 1} used all the time there was`);
    clocks[mover] = left;
    out.push({ ...clocks });
  });
  return out;
}
