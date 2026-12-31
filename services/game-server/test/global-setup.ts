/**
 * Waits for the test database. On Windows it lives in WSL, which shuts down when nothing uses it, so one
 * process holds it open for the length of the run.
 */
import { spawn } from "node:child_process";
import pg from "pg";
import { DATABASE_URL } from "./database-url.ts";

export default async function setup(): Promise<() => void> {
  // `cat` ends by itself when this process does, because its input closes.
  const keepAwake = process.platform === "win32" ? spawn("wsl", ["-d", "Ubuntu-24.04", "--", "cat"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true }) : null;
  keepAwake?.on("error", () => {});

  const until = Date.now() + 30_000;
  for (;;) {
    const client = new pg.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2_000 });
    try {
      await client.connect();
      await client.query("SELECT 1");
      await client.end();
      return () => void keepAwake?.stdin?.end();
    } catch (error) {
      await client.end().catch(() => {});
      if (Date.now() > until) {
        keepAwake?.stdin?.end();
        throw new Error(`the test database didn't answer within 30 s: ${error instanceof Error ? error.message : error}`, { cause: error });
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}
