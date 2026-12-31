/** The game server as an operating system process of its own, so it can be killed the hard way. */
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BLOCKED } from "./loopback-only.ts";

const here = (name: string): string => resolve(import.meta.dirname, name);
const ENTRY = {
  /** The production entry point, unchanged. */
  casual: here("../../../services/game-server/src/main.ts"),
  staked: here("staked-server.ts"),
} as const;

/** Should a test worker itself go down, its servers go with it. */
const running = new Set<ChildProcess>();
process.once("exit", () => running.forEach((child) => child.kill("SIGKILL")));

export class GameServer {
  readonly url: string;
  readonly #entry: keyof typeof ENTRY;
  readonly #env: Readonly<Record<string, string>>;
  #child: ChildProcess | null = null;
  #output = "";
  /** Every process this server has had. */
  readonly pids: number[] = [];

  constructor(entry: keyof typeof ENTRY, port: number, env: Readonly<Record<string, string>>) {
    this.url = `http://127.0.0.1:${port}`;
    this.#entry = entry;
    this.#env = {
      // Nothing else of this shell gets in, so a developer's own settings can't change a test.
      ...Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME"].flatMap((key) => (process.env[key] ? [[key, process.env[key]!]] : []))),
      HOST: "127.0.0.1",
      PORT: String(port),
      ALLOWED_ORIGINS: this.url,
      SERVER_SECRET: "e2e-secret-".repeat(4),
      NODE_OPTIONS: `--import=${pathToFileURL(here("loopback-only.ts")).href}`,
      ...env,
    };
  }

  /** Resolves once the server says it is healthy. The same call starts the next process after a kill. */
  async start(): Promise<void> {
    if (this.#child) throw new Error("it is already running");
    const child = spawn(process.execPath, [ENTRY[this.#entry]], { env: this.#env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    this.#child = child;
    running.add(child);
    child.once("exit", () => running.delete(child));
    this.pids.push(child.pid!);
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (part: Buffer) => (this.#output += part.toString("utf8")));
    const until = Date.now() + 20_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`the game server ended with ${child.exitCode}:\n${this.#output.slice(-3_000)}`);
      const healthy = await fetch(`${this.url}/healthz`).then(
        async (reply) => ((await reply.json()) as { ok: boolean }).ok,
        () => false
      );
      if (healthy) return;
      if (Date.now() > until) throw new Error(`the game server didn't become healthy:\n${this.#output.slice(-3_000)}`);
      await new Promise((again) => setTimeout(again, 50));
    }
  }

  /** `SIGKILL`: no handler runs, no socket is closed politely and nothing in memory is saved. */
  async kill(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    this.#child = null;
    // It may have ended by itself, and then no second "exit" will come.
    if (child.exitCode !== null || child.signalCode !== null) return;
    const ended = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await ended;
  }

  get output(): string {
    return this.#output;
  }
  /** What the server itself calls an error, and anything it tried to reach outside this computer. */
  get errors(): string[] {
    return this.#output.split("\n").filter((line) => line.includes(BLOCKED) || /^\{"level":(?:50|60),/.test(line));
  }
}
