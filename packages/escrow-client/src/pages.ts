/** Following `matches_with_funds_page` to the end, so that no match is hidden behind the first 500. */
import { hexOfBytes32, parseBytes32Hex, ValueError } from "#values";

/** Records the contract looks at for one page. The limit is on records, not results. */
export const RECORDS_PER_PAGE = 500;
/** 100,000 matches. A reader that is still not done after that says so, and where to go on, instead of going on forever. */
export const MAX_FUNDS_PAGES = 200;

export const FIRST_CURSOR = "0".repeat(64);

export type FundsPage = Readonly<{
  ids: readonly string[];
  /** The last ID looked at, or null at the end. An empty page can still have one. */
  next: string | null;
}>;

export type FundsList = Readonly<{
  ids: readonly string[];
  /** Some matches may be missing: the reader stopped before the contract said it was done. */
  truncated: boolean;
  /** Where to go on, for the next call's `after`. Null at the end, and for a list that can't be continued. */
  nextCursor: string | null;
}>;

export function decodeFundsPage(raw: unknown): FundsPage {
  const page = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  if (!Array.isArray(page.ids) || !("next" in page)) throw new ValueError("The page of matches can't be read.");
  return {
    ids: page.ids.map((id) => hexOfBytes32(id, "A match ID")),
    next: page.next === null ? null : hexOfBytes32(page.next, "The page cursor"),
  };
}

/**
 * Only `next === null` ends the walk. An empty page says nothing about the ones after it. `start` is the `nextCursor` of
 * a walk that was cut short, and this one goes on right behind it.
 */
export async function readAllPages(
  readPage: (after: string) => Promise<FundsPage>,
  start: string = FIRST_CURSOR,
  maxPages: number = MAX_FUNDS_PAGES
): Promise<FundsList> {
  const ids = new Set<string>();
  let after = parseBytes32Hex(start, "The page cursor");
  for (let page = 0; page < maxPages; page++) {
    const { ids: found, next } = await readPage(after);
    for (const id of found) ids.add(id);
    if (next === null) return { ids: [...ids], truncated: false, nextCursor: null };
    // Hex of equal length sorts like the bytes. A cursor that stands still would loop until the cap.
    if (next <= after) throw new ValueError("The contract's page cursor didn't move forward.");
    after = next;
  }
  return { ids: [...ids], truncated: true, nextCursor: after };
}
