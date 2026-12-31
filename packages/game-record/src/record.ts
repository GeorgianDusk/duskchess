/**
 * `DUSKCHESS_GAME_V1`, byte for byte as in docs/phase1-architecture.md §4.1. The writer and the reader apply
 * the same rules, so nothing this module writes is something it would refuse to read.
 */
import { sha256 } from "#sha256";

export const RECORD_DOMAIN = "DUSKCHESS_GAME_V1";
export const MAX_PLIES = 600;
export const STANDARD_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
export const ZERO_32 = "0".repeat(64);

export const RESULT = { WhiteWin: 1, BlackWin: 2, Draw: 3, Void: 4 } as const;
export type GameResult = (typeof RESULT)[keyof typeof RESULT];

export const TERMINATION = {
  CHECKMATE: 1,
  RESIGNATION: 2,
  TIMEOUT: 3,
  ABANDONMENT: 4,
  STALEMATE: 5,
  INSUFFICIENT_MATERIAL: 6,
  THREEFOLD: 7,
  FIFTY_MOVES: 8,
  AGREEMENT: 9,
  TIMEOUT_NO_MATERIAL: 10,
  MOVE_CAP: 11,
  NO_FIRST_MOVE: 12,
  SERVER_ABORT: 13,
} as const;
export type Termination = (typeof TERMINATION)[keyof typeof TERMINATION];

export type RecordPly = Readonly<{ uci: string; elapsedMs: number }>;

export type GameRecord = Readonly<{
  /** 2 for staked, 0 for casual. */
  chainId: 0 | 2;
  /** 64 lowercase hex characters. All zero for casual. */
  contractId: string;
  /** The escrow match ID, 64 lowercase hex characters. All zero for casual. */
  matchId: string;
  /** Lowercase UUID. */
  serverMatchId: string;
  /** 0 is standard chess. 1 is reserved for Chess960 and refused. */
  variant: 0;
  startFen: string;
  baseMs: number;
  incrementMs: number;
  /** Unix time in milliseconds. */
  startedAtMs: number;
  result: GameResult;
  termination: Termination;
  /** Time used by the player to move after the last ply. */
  tailMs: number;
  plies: readonly RecordPly[];
}>;

/** The bytes or the fields aren't a valid `DUSKCHESS_GAME_V1` record. */
export class RecordError extends Error {
  override readonly name = "RecordError";
}

const fail = (why: string): never => {
  throw new RecordError(why);
};

const HEX_32 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
/** Side, castling, en passant, half-moves, move number. The placement is checked rank by rank. */
const FEN_TAIL = /^[wb] (?:-|(?=[KQkq])K?Q?k?q?) (?:-|[a-h][36]) (?:0|[1-9]\d*) [1-9]\d*$/;

/** Six ASCII fields, one space apart, with eight full ranks. The same rule as the signer's Rust reader. */
function isFen(fen: string): boolean {
  const space = fen.indexOf(" ");
  const ranks = fen.slice(0, space).split("/");
  return (
    space > 0 &&
    fen.length <= 255 &&
    FEN_TAIL.test(fen.slice(space + 1)) &&
    ranks.length === 8 &&
    ranks.every(
      (rank) =>
        /^(?:[1-8](?!\d)|[pnbrqkPNBRQK])+$/.test(rank) &&
        [...rank].reduce((sum, c) => sum + (Number(c) || 1), 0) === 8
    )
  );
}

const HEADER = 100;
const AFTER_FEN = 24;
const PLY = 9;

function integer(value: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > max) fail(`${label} is out of range`);
}

/** Whole numbers only: 2.5 lies between two codes, and writing it as a byte would quietly turn it into 2. */
function allowedResult(termination: number, result: number): boolean {
  if (!Number.isInteger(termination) || !Number.isInteger(result)) return false;
  if (termination >= 1 && termination <= 4) return result === RESULT.WhiteWin || result === RESULT.BlackWin;
  if (termination >= 5 && termination <= 11) return result === RESULT.Draw;
  return (termination === 12 || termination === 13) && result === RESULT.Void;
}

function check(r: GameRecord): void {
  if (r.chainId !== 0 && r.chainId !== 2) fail("chain_id must be 0 or 2");
  if (!HEX_32.test(r.contractId)) fail("contract_id must be 32 bytes");
  if (!HEX_32.test(r.matchId)) fail("match_id must be 32 bytes");
  if (r.chainId === 0 && (r.contractId !== ZERO_32 || r.matchId !== ZERO_32)) {
    fail("a casual record has no contract_id or match_id");
  }
  if (!UUID.test(r.serverMatchId)) fail("server_match_id must be a lowercase UUID");
  if (r.variant !== 0) fail("variant isn't supported");
  if (!isFen(r.startFen)) fail("start_fen must have six fields");
  integer(r.baseMs, 0xffff_ffff, "base_ms");
  integer(r.incrementMs, 0xffff_ffff, "increment_ms");
  integer(r.startedAtMs, Number.MAX_SAFE_INTEGER, "started_at_ms");
  if (!allowedResult(r.termination, r.result)) fail("the result doesn't fit the termination");
  integer(r.tailMs, 0xffff_ffff, "tail_ms");
  if (r.plies.length > MAX_PLIES) fail("ply_count is over 600");
  r.plies.forEach(({ uci, elapsedMs }, i) => {
    if (!UCI.test(uci)) fail(`ply ${i + 1} isn't a UCI move`);
    integer(elapsedMs, 0xffff_ffff, `elapsed_ms of ply ${i + 1}`);
  });
}

function putHex(out: Uint8Array, at: number, hex: string): void {
  for (let i = 0; i < hex.length / 2; i++) out[at + i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
}

function putAscii(out: Uint8Array, at: number, text: string): void {
  for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
}

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const toAscii = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b)).join("");

/** The exact bytes. Throws `RecordError` for anything the reader would refuse. */
export function encodeRecord(record: GameRecord): Uint8Array {
  check(record);
  const f = record.startFen.length;
  const out = new Uint8Array(HEADER + f + AFTER_FEN + PLY * record.plies.length);
  const view = new DataView(out.buffer);
  putAscii(out, 0, RECORD_DOMAIN);
  out[17] = record.chainId;
  putHex(out, 18, record.contractId);
  putHex(out, 50, record.matchId);
  putHex(out, 82, record.serverMatchId.replaceAll("-", ""));
  out[98] = record.variant;
  out[99] = f;
  putAscii(out, HEADER, record.startFen);
  view.setUint32(100 + f, record.baseMs, true);
  view.setUint32(104 + f, record.incrementMs, true);
  view.setBigUint64(108 + f, BigInt(record.startedAtMs), true);
  out[116 + f] = record.result;
  out[117 + f] = record.termination;
  view.setUint32(118 + f, record.tailMs, true);
  view.setUint16(122 + f, record.plies.length, true);
  record.plies.forEach(({ uci, elapsedMs }, i) => {
    const at = 124 + f + PLY * i;
    putAscii(out, at, uci);
    view.setUint32(at + 5, elapsedMs, true);
  });
  return out;
}

/** Strict reader. Anything but the exact bytes `encodeRecord` would write is refused with a `RecordError`. */
export function decodeRecord(bytes: Uint8Array): GameRecord {
  if (bytes.length < HEADER + AFTER_FEN) fail("the record is too short");
  if (toAscii(bytes.subarray(0, 17)) !== RECORD_DOMAIN) fail("wrong domain");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const f = bytes[99]!;
  if (bytes.length < HEADER + f + AFTER_FEN) fail("the record is too short");
  const count = view.getUint16(122 + f, true);
  if (count > MAX_PLIES) fail("ply_count is over 600");
  if (bytes.length !== HEADER + f + AFTER_FEN + PLY * count) fail("the length doesn't match ply_count");
  const startedAt = view.getBigUint64(108 + f, true);
  if (startedAt > BigInt(Number.MAX_SAFE_INTEGER)) fail("started_at_ms is out of range");

  const id = toHex(bytes.subarray(82, 98));
  const plies: RecordPly[] = [];
  for (let i = 0; i < count; i++) {
    const at = 124 + f + PLY * i;
    // Only the fifth byte may be zero. Any other zero stays in the text and fails the UCI check.
    const uci = toAscii(bytes.subarray(at, bytes[at + 4] === 0 ? at + 4 : at + 5));
    plies.push({ uci, elapsedMs: view.getUint32(at + 5, true) });
  }
  const record = {
    chainId: bytes[17],
    contractId: toHex(bytes.subarray(18, 50)),
    matchId: toHex(bytes.subarray(50, 82)),
    serverMatchId: [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join("-"),
    variant: bytes[98],
    startFen: toAscii(bytes.subarray(HEADER, HEADER + f)),
    baseMs: view.getUint32(100 + f, true),
    incrementMs: view.getUint32(104 + f, true),
    startedAtMs: Number(startedAt),
    result: bytes[116 + f],
    termination: bytes[117 + f],
    tailMs: view.getUint32(118 + f, true),
    plies,
  } as GameRecord;

  // `encodeRecord` runs every field check, and comparing its output proves there is one encoding only.
  const again = encodeRecord(record);
  if (!again.every((byte, i) => byte === bytes[i])) fail("the record isn't in canonical form");
  return record;
}

/** `game_hash` as 64 lowercase hex characters. */
export const hashRecordHex = (bytes: Uint8Array): string => toHex(sha256(bytes));

/** The same value as `hashRecordHex`, for callers that expect a promise. */
export const hashRecord = async (bytes: Uint8Array): Promise<string> => hashRecordHex(bytes);
