/** PGN for people to read. It is generated from the record and is never what gets hashed. */
import { Chess } from "chess.js";
import { clocksAfter } from "#clock";
import { RESULT, STANDARD_FEN, TERMINATION, type GameRecord } from "#record";

export type PgnHeaders = Readonly<Record<string, string>>;

const RESULT_TEXT = {
  [RESULT.WhiteWin]: "1-0",
  [RESULT.BlackWin]: "0-1",
  [RESULT.Draw]: "1/2-1/2",
  [RESULT.Void]: "*",
} as const;

const TERMINATION_TEXT: Readonly<Record<number, string>> = {
  [TERMINATION.TIMEOUT]: "time forfeit",
  [TERMINATION.TIMEOUT_NO_MATERIAL]: "time forfeit",
  [TERMINATION.ABANDONMENT]: "abandoned",
  [TERMINATION.NO_FIRST_MOVE]: "abandoned",
  [TERMINATION.SERVER_ABORT]: "unterminated",
};

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/** `h:mm:ss`, with milliseconds only when there are any. */
function clockText(ms: number): string {
  const s = Math.floor(ms / 1000);
  const rest = ms % 1000;
  return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}${rest ? `.${pad(rest, 3)}` : ""}`;
}

/** One line of printable text. Quotes and backslashes are escaped as PGN requires. */
const tagText = (value: string): string => value.replace(/[\p{Cc}\u2028\u2029]/gu, " ").replace(/["\\]/g, "\\$&");

/** The last moment with a four-digit year. A record may hold any 53-bit number, and `Date` gives up long before that. */
const LAST_DATED_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/** The start of the game as PGN writes it, with the question marks it has for a date nobody knows. */
function startTags(startedAtMs: number): { date: string; time: string } {
  if (startedAtMs > LAST_DATED_MS) return { date: "????.??.??", time: "??:??:??" };
  const iso = new Date(startedAtMs).toISOString();
  return { date: iso.slice(0, 10).replaceAll("-", "."), time: iso.slice(11, 19) };
}

/** `headers` override or add tags. Throws if the moves or clocks aren't valid. */
export function recordToPgn(record: GameRecord, headers: PgnHeaders = {}): string {
  const { date, time } = startTags(record.startedAtMs);
  const result = RESULT_TEXT[record.result];
  const tags: Record<string, string> = {
    Event: record.chainId === 2 ? "DuskChess staked game (testnet)" : "DuskChess casual game",
    Site: "DuskChess",
    Date: date,
    Round: "-",
    White: "White",
    Black: "Black",
    Result: result,
    UTCDate: date,
    UTCTime: time,
    TimeControl: `${record.baseMs / 1000}+${record.incrementMs / 1000}`,
    Termination: TERMINATION_TEXT[record.termination] ?? "normal",
    ...(record.startFen === STANDARD_FEN ? {} : { SetUp: "1", FEN: record.startFen }),
    ...headers,
  };
  // The result comes from the record, whatever the caller passes.
  tags.Result = result;
  for (const name of Object.keys(tags)) {
    if (!/^[A-Za-z0-9_]{1,255}$/.test(name)) throw new TypeError(`${JSON.stringify(name)} isn't a PGN tag name`);
  }

  const chess = new Chess(record.startFen);
  const clocks = clocksAfter(record);
  const tokens: string[] = [];
  record.plies.forEach(({ uci, elapsedMs }, i) => {
    const white = chess.turn() === "w";
    const number = chess.moveNumber();
    const { san } = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    const left = clocks[i + 1]![white ? "white" : "black"];
    // Every move follows a comment, so Black's moves need their number too.
    tokens.push(`${number}${white ? "." : "..."} ${san}`, `{ [%clk ${clockText(left)}] [%emt ${clockText(elapsedMs)}] }`);
  });
  tokens.push(result);

  const lines = [""];
  for (const token of tokens) {
    const line = lines.at(-1)!;
    if (line && line.length + token.length + 1 > 80) lines.push(token);
    else lines[lines.length - 1] = line ? `${line} ${token}` : token;
  }
  const head = Object.entries(tags).map(([name, value]) => `[${name} "${tagText(value)}"]`);
  return `${head.join("\n")}\n\n${lines.join("\n")}\n`;
}
