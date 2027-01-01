/** One Stockfish process, spoken to in UCI over stdin and stdout and in no other way. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { EngineCommand } from "./config.ts";

/** One line of a MultiPV search. `cp` is from the side to move, with mates beyond ±90,000. */
export type Line = Readonly<{ uci: string; cp: number }>;

export type SearchOptions = Readonly<{ nodes: number; multiPv: number; only?: string }>;

const MATE = 100_000;

/** The move, depth and score of one `info` line, or null for anything that isn't a finished score. */
export function parseInfo(line: string): (Line & { depth: number; rank: number }) | null {
  if (!line.startsWith("info ") || /\b(?:lower|upper)bound\b/.test(line)) return null;
  const found = /\bdepth (\d+)\b.*?\bmultipv (\d+) .*?\bscore (cp|mate) (-?\d+)\b.*?\bpv ([a-h][1-8][a-h][1-8][qrbn]?)\b/.exec(line);
  if (!found) return null;
  const score = Number(found[4]);
  const cp = found[3] === "cp" ? score : score > 0 ? MATE - score : -MATE - score;
  return { depth: Number(found[1]), rank: Number(found[2]), cp, uci: found[5]! };
}

/** Extract `depth N` from any UCI `info` line, including bound lines that `parseInfo` ignores. */
const infoDepth = (line: string): number | null => {
  if (!line.startsWith("info ") || line.startsWith("info string ")) return null;
  const found = /\bdepth (\d+)\b/.exec(line);
  return found ? Number(found[1]) : null;
};

/**
 * Collects exact MultiPV lines from a UCI search stream, ignoring `depth - 1` carry-over lines emitted by
 * Stockfish's `output_pv` when a fixed-node search stops mid-iteration after starting a deeper depth.
 */
export function collectInfoLines(lines: Iterable<string>, wanted: number): Line[] {
  const byDepth = new Map<number, Map<number, Line>>();
  let maxDepth = 0;
  for (const raw of lines) {
    const line = raw.trim();
    const depth = infoDepth(line);
    if (depth !== null && depth > maxDepth) maxDepth = depth;
    const info = parseInfo(line);
    if (!info || info.depth < maxDepth) continue;
    let atDepth = byDepth.get(info.depth);
    if (!atDepth) {
      atDepth = new Map<number, Line>();
      byDepth.set(info.depth, atDepth);
    }
    atDepth.set(info.rank, { uci: info.uci, cp: info.cp });
  }
  return selectLines(byDepth, wanted);
}

/**
 * Picks the highest search depth that completed every ranked line up to the best distinct width seen (capped at `wanted`).
 * Stopping at a fixed node budget often cuts off mid-iteration after `multipv 1`; mixing that with lower-depth
 * `multipv 2..k` can duplicate moves or drop the real runner-up.
 */
export function selectLines(byDepth: ReadonlyMap<number, ReadonlyMap<number, Line>>, wanted: number): Line[] {
  if (byDepth.size === 0 || wanted <= 0) return [];
  const depths = [...byDepth.keys()].sort((a, b) => b - a);
  const ordered = (map: ReadonlyMap<number, Line>): Line[] => {
    const seen = new Set<string>();
    const out: Line[] = [];
    for (const [, line] of [...map].sort(([a], [b]) => a - b)) {
      if (seen.has(line.uci)) continue;
      seen.add(line.uci);
      out.push(line);
      if (out.length === wanted) break;
    }
    return out;
  };
  const target = Math.min(wanted, Math.max(...depths.map((d) => ordered(byDepth.get(d)!).length)));
  if (target === 0) return [];
  for (const depth of depths) {
    const map = byDepth.get(depth)!;
    let complete = true;
    for (let rank = 1; rank <= target; rank++) {
      if (!map.has(rank)) {
        complete = false;
        break;
      }
    }
    if (!complete) continue;
    const lines = ordered(map);
    if (lines.length >= target) return lines;
  }
  const fallback = depths.find((d) => byDepth.get(d)!.has(1)) ?? depths[0]!;
  return ordered(byDepth.get(fallback)!);
}

/** What Windows needs to start a program, and what `wsl` needs to find its Linux. */
const LAUNCHER_ENV = ["SystemRoot", "WINDIR", "WSLENV"];

/** The engine needs no secret of ours, so it never sees one. */
export function engineEnv({ bin, env }: EngineCommand, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keep = ["PATH", ...(bin === "wsl" || process.platform === "win32" ? LAUNCHER_ENV : [])];
  // Windows calls it `Path`. Node finds it there under any spelling, but only while `source` is its own `process.env`.
  return { ...Object.fromEntries(keep.flatMap((name) => (source[name] === undefined ? [] : [[name, source[name]!]]))), ...env };
}

export class UciEngine {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #exited: Promise<void>;
  #name = "unknown engine";
  #onLine: (line: string) => void = () => {};
  #fail: (error: Error) => void = () => {};
  #dead: Error | null = null;
  #multiPv = 0;

  private constructor(command: EngineCommand, signal: AbortSignal) {
    this.#child = spawn(command.bin, command.args, { stdio: "pipe", windowsHide: true, env: engineEnv(command) });
    const die = (error: Error): void => {
      this.#dead ??= error;
      this.#fail(this.#dead);
    };
    this.#exited = new Promise((resolve) => {
      this.#child.once("error", (error) => {
        die(error);
        resolve();
      });
      this.#child.once("exit", (code, by) => {
        die(new Error(`the engine stopped (${by ?? code})`));
        resolve();
      });
    });
    // Writing to a process that just died must not take this one down.
    this.#child.stdin.on("error", () => {});
    this.#child.stderr.resume();
    createInterface({ input: this.#child.stdout }).on("line", (line) => this.#onLine(line));
    const abort = (): void => {
      die(new Error("the engine ran out of time"));
      this.#child.kill("SIGKILL");
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }

  /** Starts the process and waits for `uciok` and `readyok`. */
  static async start(command: EngineCommand, signal: AbortSignal): Promise<UciEngine> {
    const engine = new UciEngine(command, signal);
    try {
      await engine.#ask("uci", (line) => {
        if (line.startsWith("id name ")) engine.#name = line.slice(8).trim();
        return line === "uciok";
      });
      engine.#send("setoption name Threads value 1");
      engine.#send("setoption name Hash value 64");
      await engine.newGame();
      return engine;
    } catch (error) {
      await engine.close();
      throw error;
    }
  }

  get name(): string {
    return this.#name;
  }

  async newGame(): Promise<void> {
    this.#send("ucinewgame");
    await this.#ask("isready", (line) => line === "readyok");
  }

  /** `moves` come from chess.js, so nothing a user typed reaches the engine unchecked. */
  async search(startFen: string, moves: readonly string[], options: SearchOptions): Promise<Line[]> {
    if (this.#multiPv !== options.multiPv) {
      this.#multiPv = options.multiPv;
      this.#send(`setoption name MultiPV value ${options.multiPv}`);
    }
    this.#send(`position fen ${startFen}${moves.length ? ` moves ${moves.join(" ")}` : ""}`);
    const byDepth = new Map<number, Map<number, Line>>();
    let maxDepth = 0;
    await this.#ask(`go nodes ${options.nodes}${options.only ? ` searchmoves ${options.only}` : ""}`, (line) => {
      const depth = infoDepth(line);
      if (depth !== null && depth > maxDepth) maxDepth = depth;
      const info = parseInfo(line);
      if (info && info.depth >= maxDepth) {
        let atDepth = byDepth.get(info.depth);
        if (!atDepth) {
          atDepth = new Map<number, Line>();
          byDepth.set(info.depth, atDepth);
        }
        atDepth.set(info.rank, { uci: info.uci, cp: info.cp });
      }
      return line.startsWith("bestmove ");
    });
    return selectLines(byDepth, options.only ? 1 : options.multiPv);
  }

  /** Asks it to quit, then kills it if it hasn't gone within a second. */
  async close(): Promise<void> {
    this.#send("quit");
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), 1_000);
    await this.#exited;
    clearTimeout(timer);
  }

  /** One line is one command, so a line break inside would be a command that somebody else wrote. */
  #send(command: string): void {
    if (/[\r\n\0]/.test(command)) throw new Error("a UCI command can't hold a line break");
    if (!this.#dead && this.#child.stdin.writable) this.#child.stdin.write(`${command}\n`);
  }

  #ask(command: string, done: (line: string) => boolean): Promise<void> {
    if (this.#dead) return Promise.reject(this.#dead);
    return new Promise<void>((resolve, reject) => {
      this.#fail = reject;
      this.#onLine = (line) => {
        if (!done(line.trim())) return;
        this.#onLine = () => {};
        this.#fail = () => {};
        resolve();
      };
      this.#send(command);
    });
  }
}
