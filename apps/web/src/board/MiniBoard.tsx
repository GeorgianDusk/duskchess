import type { Color } from "@duskchess/protocol";
import { memo, useMemo } from "react";
import { PieceImage } from "./pieces";
import { colorName, isLight, squaresFor } from "./position";
import { useLooks } from "./theme";
import { Chess } from "chess.js";

const ROWS = squaresFor("white" satisfies Color).flat();

/** A small picture of a position. It can't be played on, so it is one image to a screen reader. */
export const MiniBoard = memo(function MiniBoard({ fen, label }: { fen: string; label: string }) {
  const chess = useMemo(() => new Chess(fen), [fen]);
  const { board, pieces } = useLooks();
  return (
    <div className="mini-board" data-board={board} role="img" aria-label={label}>
      {ROWS.map((square) => {
        const piece = chess.get(square);
        return (
          <span key={square} className={isLight(square) ? "light" : "dark"}>
            {piece ? <PieceImage color={colorName(piece.color)} type={piece.type} set={pieces} /> : null}
          </span>
        );
      })}
    </div>
  );
});
