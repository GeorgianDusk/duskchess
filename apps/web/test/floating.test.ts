/** Where something floats: never over the header or the footer, and never past an edge. `layout.test.ts` tries it out in a browser. */
import { describe, expect, it } from "vitest";
import { GAP, placeBeside, type Align, type Edges } from "../src/lib/floating";

/** Between a header of 52 px and a footer of 36 px, on a laptop. */
const ROOM: Edges = { top: 60, right: 1_272, bottom: 676, left: 8 };
const button = (left: number, top: number): Edges => ({ left, top, right: left + 100, bottom: top + 36 });

describe("placeBeside", () => {
  it("goes below the button when it fits there, also when there is more room above", () => {
    expect(placeBeside(button(700, 400), { width: 200, height: 150 }, ROOM)).toEqual({ left: 700, top: 436 + GAP, maxHeight: 676 - 436 - GAP });
  });

  it("goes above it when it only fits there", () => {
    expect(placeBeside(button(700, 636), { width: 200, height: 300 }, ROOM).top).toBe(636 - GAP - 300);
  });

  it("covers the button when it fits on neither side, and shows all of itself", () => {
    // More room below: it starts where the button does. More room above: it ends where the button does.
    expect(placeBeside(button(700, 190), { width: 200, height: 480 }, ROOM).top).toBe(190 - GAP);
    expect(placeBeside(button(700, 500), { width: 200, height: 460 }, ROOM).top).toBe(500 + 36 + GAP - 460);
  });

  it("scrolls inside when it is taller than all the room there is", () => {
    expect(placeBeside(button(700, 300), { width: 200, height: 2_000 }, ROOM)).toMatchObject({ top: 60, maxHeight: 616 });
  });

  it("lines up with the side it is told, or with the other one when it would run off the page", () => {
    const left = (at: number, align: Align): number => placeBeside(button(at, 100), { width: 300, height: 50 }, ROOM, align).left;
    expect([left(700, "start"), left(700, "end")]).toEqual([700, 500]);
    expect([left(1_150, "start"), left(20, "end")]).toEqual([950, 20]);
    // Neither side works for something nearly as wide as a phone.
    expect(placeBeside(button(200, 100), { width: 328, height: 50 }, { ...ROOM, right: 352 }).left).toBe(24);
  });

  it("stays between the edges wherever its button is, scrolled away or not", () => {
    for (const top of [-500, 0, 50, 61, 300, 640, 700, 2_000]) {
      for (const left of [-200, 0, 600, 1_250, 1_400]) {
        for (const height of [40, 300, 610, 616, 900]) {
          for (const align of ["start", "end"] as const) {
            const place = placeBeside(button(left, top), { width: 400, height }, ROOM, align);
            const shown = Math.min(height, place.maxHeight);
            expect(place.top, `${top} ${height}`).toBeGreaterThanOrEqual(ROOM.top);
            expect(place.top + shown, `${top} ${height}`).toBeLessThanOrEqual(ROOM.bottom);
            expect(place.left, `${left} ${align}`).toBeGreaterThanOrEqual(ROOM.left);
            expect(place.left + 400, `${left} ${align}`).toBeLessThanOrEqual(ROOM.right);
            // Nothing is held back that would have fitted.
            expect(shown).toBe(Math.min(height, ROOM.bottom - ROOM.top));
          }
        }
      }
    }
  });
});
