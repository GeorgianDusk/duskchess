/** One Stockfish process, spoken to in UCI over stdin and stdout and in no other way. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { EngineCommand } from "./config.ts";

/** One line of a MultiPV search. `cp` is from the side to move, with mates beyond ±90,000. */
export type Line = Readonly<{ uci: string; cp: number }>;

export type SearchOptions = Readonly<{ nodes: number; multiPv: number; only?: string }>;

const MATE = 100_000;

/** The move and score of one `info` line, or null for anything that isn't a finished score. */
export function parseInfo(line: string): (Line & { rank: number }) | null {
  if (!line.startsWith("info ") || /\b(?:lower|upper)bound\b/.test(line)) return null;
  const found = /\bmultipv (\d+) .*?\bscore (cp|mate) (-?\d+)\b.*?\bpv ([a-h][1-8][a-h][1-8][qrbn]?)\b/.exec(line);
  if (!found) return null;
  const score = Number(found[3]);
  const cp = found[2] === "cp" ? score : score > 0 ? MATE - score : -MATE - score;
  return { rank: Number(found[1]), cp, uci: found[4]! };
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
    const ranked = new Map<number, Line>();
    await this.#ask(`go nodes ${options.nodes}${options.only ? ` searchmoves ${options.only}` : ""}`, (line) => {
      const info = parseInfo(line);
      if (info) ranked.set(info.rank, { uci: info.uci, cp: info.cp });
      return line.startsWith("bestmove ");
    });
    return [...ranked].sort(([a], [b]) => a - b).map(([, line]) => line);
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
