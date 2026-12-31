import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { decodeRecord, encodeRecord, RecordError, STANDARD_FEN, ZERO_32, type GameRecord } from "../src/index.ts";
import { GOLDEN, PAIRS } from "./games.ts";

const pick = <T>(from: readonly T[]): T => from[randomInt(from.length)]!;
const u32 = (): number => pick([0, 1, 0xffff_ffff, randomInt(0x1_0000_0000)]);

function randomRecord(): GameRecord {
  const staked = randomInt(2) === 1;
  const [termination, results] = pick(PAIRS);
  const square = () => pick([..."abcdefgh"]) + pick([..."12345678"]);
  return {
    chainId: staked ? 2 : 0,
    contractId: staked ? randomBytes(32).toString("hex") : ZERO_32,
    matchId: staked ? randomBytes(32).toString("hex") : ZERO_32,
    serverMatchId: randomUUID(),
    variant: 0,
    startFen: pick([STANDARD_FEN, "8/8/8/8/8/8/8/8 b - e3 0 1", "4k3/8/8/8/8/8/8/4K3 w Kq - 99 9999"]),
    baseMs: u32(),
    incrementMs: u32(),
    startedAtMs: pick([0, Number.MAX_SAFE_INTEGER, randomInt(2 ** 47)]),
    result: pick(results) as GameRecord["result"],
    termination: termination as GameRecord["termination"],
    tailMs: u32(),
    plies: Array.from({ length: pick([0, 1, 600, randomInt(601)]) }, () => ({
      uci: square() + square() + pick(["", "", "q", "r", "b", "n"]),
      elapsedMs: u32(),
    })),
  };
}

it("round-trips 2,000 random records", { timeout: 30_000 }, () => {
  for (let i = 0; i < 2_000; i++) {
    const record = randomRecord();
    const bytes = encodeRecord(record);
    expect(bytes).toHaveLength(124 + record.startFen.length + 9 * record.plies.length);
    expect(decodeRecord(bytes)).toEqual(record);
  }
});

/** Plain comparisons, because these loops are too long for one assertion per step. */
function read(bytes: Uint8Array): GameRecord | null {
  try {
    return decodeRecord(bytes);
  } catch (error) {
    if (!(error instanceof RecordError)) throw error;
    return null;
  }
}

it("never accepts two encodings of one record: every single-byte change is refused or means something else", { timeout: 30_000 }, () => {
  const original = encodeRecord(GOLDEN);
  const golden = JSON.stringify(GOLDEN);
  let accepted = 0;
  for (let at = 0; at < original.length; at++) {
    for (let value = 0; value < 256; value++) {
      if (original[at] === value) continue;
      const bytes = original.slice();
      bytes[at] = value;
      const record = read(bytes);
      if (!record) continue;
      accepted++;
      if (JSON.stringify(record) === golden || !Buffer.from(encodeRecord(record)).equals(bytes)) {
        expect.fail(`byte ${at} set to ${value} is a second encoding`);
      }
    }
  }
  expect(accepted).toBeGreaterThan(0);
});

it("throws only RecordError on 20,000 blobs of noise and truncations", { timeout: 30_000 }, () => {
  const golden = encodeRecord(GOLDEN);
  for (let i = 0; i < 20_000; i++) {
    const bytes = i % 2 ? randomBytes(randomInt(400)) : golden.slice(0, randomInt(golden.length));
    if (read(bytes)) expect.fail(`accepted ${Buffer.from(bytes).toString("hex")}`);
  }
});
