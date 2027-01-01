/** The mark of Dusk.Chess: a rook that stands in an eclipsed moon. `public/icon.svg` has the same two shapes. */
export const RING = "M7.28 49A30 30 0 1 1 56.72 49H49.89V48A24 24 0 1 0 14.11 48V49Z";
export const ROOK =
  "M6.62 48A30 30 0 0 0 57.38 48H49.89A54.83 54.83 0 0 0 44 46.33V35L48 31V20H40V26H36V20H28V26H24V20H16V31L20 35V46.33A54.83 54.83 0 0 0 14.11 48Z";

/** Decorative, because the name always stands beside it. Each theme gives the ring and the rook their colours in the styles. */
export const RookMoon = () => (
  <svg className="mark" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
    <path className="ring" d={RING} />
    <path className="rook" d={ROOK} />
  </svg>
);
