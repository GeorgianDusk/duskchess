/** Amounts, from what a person types to what every page shows, exact to the last LUX. And the links to the wallet. */
import { MAX_PLIES, TERMINATION } from "@duskchess/game-record";
import { MAX_STAKE_LUX } from "@duskchess/protocol";
import { describe, expect, it } from "vitest";
import { duskWalletExtension } from "../src/config/links";
import { duskText, endText, parseDuskInput, plainDusk, potText, stakeText } from "../src/lib/format";
import { quickPicks } from "../src/views/lobby/CreateTable";

const DUSK = 1_000_000_000n;
const why = (raw: string, max?: bigint | null): string | null => {
  const read = parseDuskInput(raw, max);
  return read.ok ? null : read.reason;
};

describe("parseDuskInput", () => {
  it.each([
    ["1", DUSK],
    ["500", 500n * DUSK],
    ["1000", 1_000n * DUSK],
    ["5000", 5_000n * DUSK],
    ["0.5", 500_000_000n],
    [".5", 500_000_000n],
    ["12.5", 12_500_000_000n],
    ["12.", 12n * DUSK],
    ["  2 ", 2n * DUSK],
    ["007", 7n * DUSK],
    ["1.0", DUSK],
    ["0.000000001", 1n],
    ["1.123456789", 1_123_456_789n],
    // As a float, the last digits of these two would be others.
    ["9007199.254740993", 9_007_199_254_740_993n],
    ["4611686018.427387903", MAX_STAKE_LUX],
  ])("reads %j exactly", (raw, lux) => {
    for (const uncapped of [undefined, null, 0n]) expect(parseDuskInput(raw, uncapped)).toEqual({ ok: true, lux });
  });

  it.each(["", "   ", "0", "0.0", "0.000000000", "-1", "-0.5"])("wants more than nothing instead of %j", (raw) => {
    expect(why(raw)).toBe("Enter an amount above 0.");
  });

  // "1,000" is a thousand to some people and one to others, so nobody's money depends on a guess.
  it.each([".", "abc", "1e3", "0x10", "1,000", "0,5", "1.2.3", "1 000", "+1", "Infinity", "NaN", "٣"])("doesn't guess what %j means", (raw) => {
    expect(why(raw)).toBe("Use digits and a dot, like 12.5.");
  });

  it("refuses what is smaller than a LUX instead of rounding it", () => {
    expect(why("0.1234567891")).toBe("Use at most 9 decimal places.");
    expect(why("1.0000000000")).toBe("Use at most 9 decimal places.");
  });

  it("keeps to the contract's limit, up to the last LUX", () => {
    expect(why("2", 2n * DUSK)).toBeNull();
    expect(why("2.000000001", 2n * DUSK)).toBe("Max entry is 2 $DUSK.");
    expect(why("500", 2n * DUSK)).toBe("Max entry is 2 $DUSK.");
    expect(why("2501", 2_500n * DUSK)).toBe("Max entry is 2,500 $DUSK.");
  });

  it("stops where the prize would no longer fit, whatever the contract says", () => {
    const most = "Max entry is 4,611,686,018.427387903 $DUSK.";
    expect(why("4611686018.427387904")).toBe(most);
    expect(why("99999999999999999999999999", 0n)).toBe(most);
    expect(why("4611686018.427387904", 2n ** 64n - 1n)).toBe(most);
  });

  it("reads back what it wrote", () => {
    for (const lux of [1n, 500_000_000n, DUSK, 1_000n * DUSK, MAX_STAKE_LUX]) expect(parseDuskInput(plainDusk(lux))).toEqual({ ok: true, lux });
  });
});

describe("amounts", () => {
  it.each([
    ["500000000", "0.5 $DUSK", "1 $DUSK"],
    ["1000000000", "1 $DUSK", "2 $DUSK"],
    ["12500000000", "12.5 $DUSK", "25 $DUSK"],
    ["500000000000", "500 $DUSK", "1,000 $DUSK"],
    ["1000000000000", "1,000 $DUSK", "2,000 $DUSK"],
    ["1250000000000", "1,250 $DUSK", "2,500 $DUSK"],
    ["1234567123456789", "1,234,567.123456789 $DUSK", "2,469,134.246913578 $DUSK"],
    [String(MAX_STAKE_LUX), "4,611,686,018.427387903 $DUSK", "9,223,372,036.854775806 $DUSK"],
  ])("%s LUX is %s, for a prize of %s", (lux, stake, pot) => {
    expect([stakeText(lux), potText(lux)]).toEqual([stake, pot]);
  });

  it("puts no commas behind the dot", () => {
    expect(duskText(123_456n)).toBe("0.000123456 $DUSK");
  });
});

it.each([
  [0n, ["10", "20", "50", "100"]],
  [1_000n * DUSK, ["10", "20", "50", "100"]],
  [25n * DUSK, ["10", "20"]],
  [3n * DUSK, ["1", "2"]],
  [2n * DUSK, ["1", "2"]],
  [DUSK + 1n, ["1"]],
  [DUSK, ["1"]],
  [DUSK / 2n, ["0.5"]],
])("offers only amounts that a contract with a limit of %s takes", (max, picks) => {
  expect(quickPicks(max).map(plainDusk)).toEqual(picks);
  for (const pick of quickPicks(max)) expect(parseDuskInput(plainDusk(pick), max)).toEqual({ ok: true, lux: pick });
});

it("counts the longest game the way players do, in moves of both sides", () => {
  expect(endText({ result: 3, termination: TERMINATION.MOVE_CAP }, null).how).toBe(`at the ${MAX_PLIES / 2}-move limit`);
});

describe("the wallet's extension", () => {
  const CHROME = { url: "https://chromewebstore.google.com/detail/gcbboponngpmioapekmkajmffefaacld", label: "Get it here" };
  const on = (rest: string): string => `Mozilla/5.0 (Windows NT 10.0; Win64; x64${rest}`;

  it("comes from Mozilla for Firefox", () => {
    expect(duskWalletExtension(on("; rv:146.0) Gecko/20100101 Firefox/146.0"))).toEqual({
      url: "https://addons.mozilla.org/en-US/firefox/addon/dusk-wallet/",
      label: "Get it for Firefox",
    });
  });

  it.each([
    ["Chrome", on(") AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36")],
    ["Edge", on(") AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0")],
    ["Seamonkey", on("; rv:91.0) Gecko/20100101 Firefox/91.0 SeaMonkey/2.53.21")],
    ["a browser that doesn't say", ""],
  ])("comes from the Chrome Web Store for %s", (_, userAgent) => {
    expect(duskWalletExtension(userAgent)).toEqual(CHROME);
  });
});
