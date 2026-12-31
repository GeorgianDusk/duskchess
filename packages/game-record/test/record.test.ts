import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decodeRecord,
  encodeRecord,
  hashRecord,
  hashRecordHex,
  RecordError,
  sha256,
  STANDARD_FEN,
  type GameRecord,
} from "../src/index.ts";
import { GOLDEN, GOLDEN_CASUAL, GOLDEN_NO_MOVE, PAIRS } from "./games.ts";

const nodeHash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

describe("golden vectors from §4.3", () => {
  it.each<[string, GameRecord, number, string]>([
    ["staked", GOLDEN, 243, "4bb8bcbe7ac0f6f778aa3a65f0e8b1d3dc0ac66dc56b581c6685c132dbebd10a"],
    ["casual", GOLDEN_CASUAL, 243, "dce4e85ff54a61157b0cf735b4e210b7ba02661e9e06b365a0686b868d574cf9"],
    ["no first move", GOLDEN_NO_MOVE, 180, "dbd3e999030304f80ea83d55b5e034261028b6e2ab4e727708456db6043ea1e4"],
  ])("%s", async (_, record, length, hash) => {
    const bytes = encodeRecord(record);
    expect(bytes).toHaveLength(length);
    expect(hashRecordHex(bytes)).toBe(hash);
    expect(await hashRecord(bytes)).toBe(hash);
    expect(nodeHash(bytes)).toBe(hash);
    expect(decodeRecord(bytes)).toEqual(record);
  });
});

it("hashes every length around the block boundaries as Node does", () => {
  for (let length = 0; length <= 200; length++) {
    const bytes = randomBytes(length);
    expect(Buffer.from(sha256(bytes)).toString("hex")).toBe(nodeHash(bytes));
  }
  const longest = randomBytes(5_580);
  expect(Buffer.from(sha256(longest)).toString("hex")).toBe(nodeHash(longest));
});

describe("the reader refuses", () => {
  const F = 56;
  const patched = (change: (bytes: Uint8Array, view: DataView) => void, from = GOLDEN): Uint8Array => {
    const bytes = encodeRecord(from);
    change(bytes, new DataView(bytes.buffer));
    return bytes;
  };
  const join = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(Buffer.concat(parts));

  it.each<[string, Uint8Array, RegExp]>([
    ["nothing at all", new Uint8Array(), /too short/],
    ["another domain", patched((b) => (b[16] = 0x32)), /domain/],
    ["a lowercase domain", patched((b) => (b[0] = 0x64)), /domain/],
    ["chain 1", patched((b) => (b[17] = 1)), /chain_id/],
    ["chain 3", patched((b) => (b[17] = 3)), /chain_id/],
    ["a casual game with a contract", patched((b) => (b[18] = 1), GOLDEN_CASUAL), /casual/],
    ["a casual game with an escrow match", patched((b) => (b[81] = 1), GOLDEN_CASUAL), /casual/],
    ["Chess960", patched((b) => (b[98] = 1)), /variant/],
    ["a FEN that isn't ASCII", patched((b) => (b[100] = 0xf0)), /start_fen/],
    ["a FEN with a line break", patched((b) => (b[100 + F - 2] = 0x0a)), /start_fen/],
    ["a FEN length that eats into the clock", patched((b) => (b[99] = F + 1)), /over 600/],
    ["a FEN length past the end", patched((b) => (b[99] = 255)), /too short/],
    ["result 0", patched((b) => (b[116 + F] = 0)), /result/],
    ["result 5", patched((b) => (b[116 + F] = 5)), /result/],
    ["termination 0", patched((b) => (b[117 + F] = 0)), /result/],
    ["termination 14", patched((b) => (b[117 + F] = 14)), /result/],
    ["601 plies", patched((_, v) => v.setUint16(122 + F, 601, true)), /over 600/],
    ["one ply more than there is", patched((_, v) => v.setUint16(122 + F, 8, true)), /length/],
    ["one ply fewer than there is", patched((_, v) => v.setUint16(122 + F, 6, true)), /length/],
    ["a trailing byte", join(encodeRecord(GOLDEN), Uint8Array.of(0)), /length/],
    ["trailing padding", join(encodeRecord(GOLDEN), new Uint8Array(9)), /length/],
    ["a missing last byte", encodeRecord(GOLDEN).slice(0, -1), /length/],
    ["a square off the board", patched((b) => (b[124 + F] = 0x69)), /UCI/],
    ["an uppercase move", patched((b) => (b[124 + F] = 0x45)), /UCI/],
    ["a space after a four-letter move", patched((b) => (b[128 + F] = 0x20)), /UCI/],
    ["a digit after a four-letter move", patched((b) => (b[128 + F] = 0x30)), /UCI/],
    ["promotion to a king", patched((b) => (b[128 + F] = 0x6b)), /UCI/],
    ["a zero inside a move", patched((b) => (b[127 + F] = 0)), /UCI/],
    ["a start time past 2^53", patched((_, v) => v.setBigUint64(108 + F, 2n ** 53n, true)), /started_at_ms/],
  ])("%s", (_, bytes, why) => {
    expect(() => decodeRecord(bytes)).toThrow(RecordError);
    expect(() => decodeRecord(bytes)).toThrow(why);
  });

  it("every result that doesn't fit its termination", () => {
    for (let termination = 0; termination < 256; termination++) {
      const allowed = PAIRS.find(([code]) => code === termination)?.[1] ?? [];
      for (let result = 0; result < 6; result++) {
        const bytes = patched((b) => {
          b[116 + F] = result;
          b[117 + F] = termination;
        });
        if (allowed.includes(result)) expect(decodeRecord(bytes)).toMatchObject({ result, termination });
        else expect(() => decodeRecord(bytes)).toThrow(/result/);
      }
    }
  });

  it("reads a record that sits inside a larger buffer", () => {
    const bytes = encodeRecord(GOLDEN);
    const larger = join(randomBytes(7), bytes, randomBytes(5));
    expect(decodeRecord(larger.subarray(7, 7 + bytes.length))).toEqual(GOLDEN);
  });
});

describe("the writer refuses what the reader would", () => {
  it.each<[string, Partial<GameRecord>]>([
    ["an uppercase contract ID", { contractId: "CE".repeat(32) }],
    ["a short match ID", { matchId: "11" }],
    ["an uppercase UUID", { serverMatchId: GOLDEN.serverMatchId.toUpperCase() }],
    ["a FEN with five fields", { startFen: STANDARD_FEN.slice(0, -2) }],
    ["a FEN with a double space", { startFen: STANDARD_FEN.replace(" KQkq", " ") }],
    ["a FEN with seven ranks", { startFen: STANDARD_FEN.replace("8/", "") }],
    ["a FEN with a rank of nine", { startFen: STANDARD_FEN.replace("/8/", "/9/") }],
    ["a FEN with a rank of seven squares", { startFen: STANDARD_FEN.replace("/8/", "/7/") }],
    ["a FEN that splits an empty run", { startFen: STANDARD_FEN.replace("/8/", "/44/") }],
    ["a FEN without a castling field", { startFen: STANDARD_FEN.replace("KQkq", "") }],
    ["a FEN with castling out of order", { startFen: STANDARD_FEN.replace("KQkq", "kqKQ") }],
    ["a FEN with a leading zero", { startFen: STANDARD_FEN.replace("0 1", "00 1") }],
    ["a FEN at move zero", { startFen: STANDARD_FEN.replace("0 1", "0 0") }],
    ["a fraction of a millisecond", { tailMs: 0.5 }],
    ["a negative time", { tailMs: -1 }],
    ["a time past u32", { baseMs: 2 ** 32 }],
    ["601 plies", { plies: Array.from({ length: 601 }, () => ({ uci: "a1a2", elapsedMs: 0 })) }],
    ["a draw by checkmate", { result: 3 }],
    ["a termination between two codes", { result: 1, termination: 2.5 as GameRecord["termination"] }],
    ["a termination just above a code", { result: 3, termination: 10.000001 as GameRecord["termination"] }],
    ["a result between two codes", { result: 1.5 as GameRecord["result"], termination: 2 }],
    ["a result that isn't a number", { result: Number.NaN as GameRecord["result"] }],
  ])("%s", (_, change) => {
    expect(() => encodeRecord({ ...GOLDEN, ...change })).toThrow(RecordError);
  });
});
