/** What a finished game means for the person looking at it: who won, how, and what it did to their money. */
import type { Color, MatchEnd, MatchView } from "@duskchess/protocol";
import { endText, potText, stakeText } from "../lib/format";

export type OutcomeView = Readonly<{
  tone: "won" | "lost" | "even";
  headline: string;
  how: string;
  /** "+2 $DUSK", "−1 $DUSK" or "1 $DUSK refunded". The score for a casual game, and null when it has none. */
  pill: string | null;
  note: string | null;
  /** Who gets the crown. Nobody after a draw or a game that doesn't count. */
  winner: Color | null;
}>;

const SCORES = { 1: "1–0", 2: "0–1", 3: "½–½", 4: null } as const;

export function outcomeOf(view: MatchView & { end: MatchEnd }): OutcomeView {
  const { end, you, escrow } = view;
  const { headline, how } = endText(end, you);
  const winner: Color | null = end.result === 1 ? "white" : end.result === 2 ? "black" : null;
  if (!escrow) {
    return { tone: winner === null ? "even" : winner === you ? "won" : "lost", headline, how, pill: SCORES[end.result], note: null, winner };
  }
  const refunded = `${stakeText(escrow.stakeLux)} refunded`;
  if (winner === null) return { tone: "even", headline, how, pill: refunded, note: null, winner };
  // The board had a winner, but the entries went back all the same.
  const expired = escrow.settlement?.step === "EXPIRED";
  if (expired || escrow.settlement?.outcome === "Void") {
    return {
      tone: "even",
      headline: "Match void",
      how: expired ? "because the payout ran out of time" : "after a fair-play review",
      pill: refunded,
      note: `On the board, ${view[winner]} won ${endText(end, null).how}.`,
      winner: null,
    };
  }
  if (winner === you) return { tone: "won", headline, how, pill: `+${potText(escrow.stakeLux)}`, note: null, winner };
  return { tone: "lost", headline, how, pill: `−${stakeText(escrow.stakeLux)}`, note: `${view[winner]} won the ${potText(escrow.stakeLux)} prize`, winner };
}
