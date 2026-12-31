/**
 * `pnpm review` lists flagged games waiting for a decision, and `pnpm review <match-id> clear|void "why"` makes one.
 * That works while the game's settlement step is `SIGN_VERIFY`, `SUBMIT_VERIFY` or `HOLD`, and only before its review
 * cutoff. `clear` pays the board result, and `void` gives both players their own stake back.
 *
 * NODE_URL is required when storing a verdict so the review cutoff is checked against the chain itself.
 */
import { readTip } from "./chain.ts";
import { createDb } from "./db.ts";
import { reviewReport } from "./store.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const nodeUrl = process.env.NODE_URL;
const db = createDb(url, { max: 1 });
const [matchId, verdict, note] = process.argv.slice(2);

/** The chain decides when a review is over. If it can't be read, nothing is stored: a late verdict would move money. */
async function decide(id: string, decision: "MANUAL_VOID" | "MANUAL_CLEAR", why: string): Promise<string | null> {
  if (!nodeUrl) return "nothing changed: NODE_URL is not set, so the review cutoff can't be checked";
  let height: bigint;
  try {
    ({ height } = await readTip({ nodeUrl }));
  } catch (error) {
    return `nothing changed: the node can't say how high the chain is, so the review cutoff can't be checked (${error instanceof Error ? error.message : error})`;
  }
  if (await reviewReport(db, id, decision, why, height)) return null;
  return "nothing changed: the engine didn't flag this game, it is decided already, its step isn't SIGN_VERIFY, SUBMIT_VERIFY or HOLD, or its review cutoff has passed";
}

try {
  if (!matchId) {
    const { rows } = await db.query(
      `SELECT r.match_id, r.white, r.black, r.user_reports, j.review_cutoff, j.step
         FROM anticheat_reports r JOIN settlement_jobs j ON j.match_id = r.match_id
        WHERE r.status = 'FLAGGED' AND r.decision IS NULL AND j.outcome IS NULL ORDER BY j.review_cutoff`
    );
    console.log(rows.length ? JSON.stringify(rows, null, 2) : "no flagged games are waiting");
  } else if ((verdict === "clear" || verdict === "void") && note?.trim()) {
    const problem = await decide(matchId, verdict === "void" ? "MANUAL_VOID" : "MANUAL_CLEAR", note.trim());
    console.log(problem ?? `stored: ${verdict}`);
    process.exitCode = problem ? 1 : 0;
  } else {
    console.error('usage: review [<match-id> clear|void "why"]');
    process.exitCode = 2;
  }
} finally {
  await db.end();
}
