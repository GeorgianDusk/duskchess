/** Once per run: the database is up, and the web app is built from its current source for the escrow of these tests. */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import openDatabase from "../../services/game-server/test/global-setup.ts";
import { CONTRACT_ID } from "./harness/accounts.ts";

const WEB = resolve(import.meta.dirname, "../../apps/web");

/** The app's own build, into a folder of ours, so `apps/web/dist` and its settings stay as they are. */
function build(outDir: string): Promise<void> {
  const vite = join(WEB, "node_modules/vite/bin/vite.js");
  const child = spawn(process.execPath, [vite, "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "warn"], {
    cwd: WEB,
    env: { ...process.env, NODE_ENV: "production", VITE_ESCROW_CONTRACT_ID: CONTRACT_ID },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (part: Buffer) => (output += part.toString("utf8")));
  return new Promise((done, failed) => {
    child.once("error", failed);
    child.once("exit", (code) => (code === 0 ? done() : failed(new Error(`the web build ended with ${code}:\n${output}`))));
  });
}

export default async function setup(): Promise<() => Promise<void>> {
  const dist = await mkdtemp(join(tmpdir(), "duskchess-e2e-"));
  const clean = (): Promise<void> => rm(dist, { recursive: true, force: true });
  try {
    const [closeDatabase] = await Promise.all([openDatabase(), build(dist)]);
    process.env.E2E_WEB_DIST = dist;
    return async () => {
      closeDatabase();
      await clean();
    };
  } catch (error) {
    await clean();
    throw error;
  }
}
