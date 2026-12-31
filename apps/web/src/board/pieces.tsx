import type { Color } from "@duskchess/protocol";
import { useEffect, type CSSProperties } from "react";
import { APP_BASE } from "../config/contracts";
import type { PieceSymbol } from "./position";
import { useLooks, type PieceSetId } from "./theme";

/** Every set is unchanged from its source. Cburnett's files are named the Wikimedia way: `l` is light and `d` is dark. */
export const pieceUrl = (color: Color, type: PieceSymbol, set: PieceSetId): string =>
  `${APP_BASE}pieces/${set}/${
    set === "cburnett" ? `Chess_${type}${color === "white" ? "l" : "d"}t45` : `${color === "white" ? "w" : "b"}${type.toUpperCase()}`
  }.svg`;

/** Kept for as long as the page is open, so the browser doesn't let go of a piece that no board shows just now. */
const loaded = new Map<string, HTMLImageElement>();

/** Fetches all twelve pieces of a set, so one that wasn't on the board yet, such as a new queen, appears at once. */
export function preloadPieces(set: PieceSetId): void {
  for (const color of ["white", "black"] as const) {
    for (const type of ["k", "q", "r", "b", "n", "p"] as const) {
      const url = pieceUrl(color, type, set);
      if (loaded.has(url)) continue;
      const image = new Image();
      image.decoding = "sync";
      image.src = url;
      loaded.set(url, image);
    }
  }
}

export function usePreloadedPieces(...sets: readonly PieceSetId[]): void {
  const names = sets.join();
  useEffect(() => sets.forEach(preloadPieces), [names]);
}

type PieceImageProps = {
  color: Color;
  type: PieceSymbol;
  set: PieceSetId;
  /** Makes it slide in from that many squares away. */
  from?: { x: number; y: number } | undefined;
};

/** Decorative: the square's own label names the piece. `sync` draws it in the same frame as the square it stands on. */
export const PieceImage = ({ color, type, set, from }: PieceImageProps) => (
  <img
    className={from ? "piece arrives" : "piece"}
    style={from && ({ "--dx": `${from.x * 100}%`, "--dy": `${from.y * 100}%` } as CSSProperties)}
    src={pieceUrl(color, type, set)}
    alt=""
    decoding="sync"
    draggable={false}
  />
);

/** One piece on its own, in the chosen set. A board reads the choice once and hands it to all of its pieces. */
export function Piece({ set, ...rest }: Omit<PieceImageProps, "set"> & { set?: PieceSetId }) {
  const { pieces } = useLooks();
  return <PieceImage {...rest} set={set ?? pieces} />;
}
