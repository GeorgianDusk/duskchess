/** Display names for people who can't think of one: grandmasters who took a wrong turn into a fantasy novel. */
export const CHESS_NAMES = [
  "Magnus Dwarfsen",
  "Hans Pluggmann",
  "Garry Castlerov",
  "Hikaru Nakamage",
  "Bobby Elfscher",
  "Anish Drawri",
  "Jose Capablunder",
  "Levy Rookman",
  "Ding LirEnt",
  "Vishy Anantree",
  "Fabiano Dwarfana",
  "Judit Polguard",
  "Ian Nepomage",
  "Alireza Fireouza",
  "Eric Rosentree",
  "Ben Finegoblin",
  "Alexander Aleknight",
  "Boris Spassking",
  "Pragg the Wizard",
  "Wesley SoFast",
  "Mikhail TallElf",
  "Anatoly KarpOrc",
  "Emanuel Laskelf",
  "Paul MorphElf",
  "Daniel Narowiz",
] as const;

function shuffled<T>(all: readonly T[]): T[] {
  const left = [...all];
  for (let i = left.length - 1; i > 0; i--) {
    const at = Math.floor(Math.random() * (i + 1));
    [left[i], left[at]] = [left[at]!, left[i]!];
  }
  return left;
}

/** Deals the names in a random order, all of them before any comes again, and never one of those in `avoid`. */
export function dealNames(): (...avoid: readonly string[]) => string {
  let left: string[] = [];
  return (...avoid) => {
    const taken = avoid.map((name) => name.trim().toLowerCase());
    for (;;) {
      if (!left.length) left = shuffled(CHESS_NAMES);
      const next = left.pop()!;
      if (!taken.includes(next.toLowerCase())) return next;
    }
  };
}
