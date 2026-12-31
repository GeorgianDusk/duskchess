/** Everything one test needs, and nothing it shares with another: a database schema, a chain, servers and people. */
import { hashRecordHex, verifyRecordReplay } from "@duskchess/game-record";
import { expect, test as base, type Browser, type TestInfo } from "@playwright/test";
import { resolve } from "node:path";
import { PHASE1_DRIVER_SHA256 } from "@duskchess/escrow-client";
import { ARTIFACTS, realDriver } from "../../../packages/escrow-client/test/chain.ts";
import { ALICE, anyAccount, BOB, CONTRACT_ID, DUSK, START_LUX } from "./accounts.ts";
import { Chain, TIMING } from "./chain.ts";
import { Database, type MatchRow } from "./database.ts";
import { freePort } from "./http.ts";
import { NodeServer } from "./node.ts";
import { Player, type Device } from "./player.ts";
import { EngineServer, SIGNER_TOKEN, SignerServer } from "./referee.ts";
import { GameServer } from "./server.ts";
import { TestWallet } from "./wallet.ts";

/** Fast enough for a test, and slow enough that a page reading every few seconds keeps up with the tip. */
const BLOCK_MS = 400;

export class Stage {
  readonly db = new Database();
  readonly chain: Chain;
  readonly node: NodeServer;
  readonly signer: SignerServer;
  readonly engine = new EngineServer();
  /** Pays for the calls that the game server sends. */
  readonly gasAccount = anyAccount();
  readonly webDist: string;
  readonly players: Player[] = [];
  readonly servers: GameServer[] = [];
  readonly #browser: Browser;

  private constructor(browser: Browser, chain: Chain) {
    this.#browser = browser;
    this.chain = chain;
    this.node = new NodeServer(chain);
    this.signer = new SignerServer(chain);
    const dist = process.env.E2E_WEB_DIST;
    if (!dist) throw new Error("the web app wasn't built");
    this.webDist = dist;
  }

  static async open(browser: Browser): Promise<Stage> {
    const stage = new Stage(browser, new Chain(await realDriver("phase1")));
    for (const account of [ALICE, BOB]) stage.chain.endow(account, START_LUX);
    stage.chain.endow(stage.gasAccount, 5n * DUSK);
    await stage.db.open();
    try {
      await stage.node.start(await freePort());
    } catch (error) {
      await stage.db.close();
      throw error;
    }
    stage.chain.start(BLOCK_MS);
    return stage;
  }

  async #serve(entry: "casual" | "staked", env: Record<string, string>): Promise<GameServer> {
    const server = new GameServer(entry, await freePort(), { DATABASE_URL: this.db.url, WEB_DIST: this.webDist, ...env });
    this.servers.push(server);
    await server.start();
    return server;
  }

  /** The production entry point, set up for casual games only. */
  casualServer = (): Promise<GameServer> => this.#serve("casual", {});

  async stakedServer(env: Record<string, string> = {}): Promise<GameServer> {
    if (!this.signer.url) await this.signer.start(await freePort());
    if (!this.engine.url) await this.engine.start(await freePort());
    return this.#serve("staked", {
      ENGINE_URL: this.engine.url,
      SIGNER_URL: this.signer.url,
      SIGNER_TOKEN,
      NODE_URL: this.node.url,
      ESCROW_CONTRACT_ID: CONTRACT_ID,
      ESCROW_DRIVER_PATH: resolve(ARTIFACTS, "chess_escrow_data_driver.wasm"),
      ESCROW_DRIVER_SHA256: PHASE1_DRIVER_SHA256,
      OUTAGE_MARGIN_BLOCKS: String(TIMING.outageMargin),
      GAS_RELAYER_ENABLED: "true",
      CHAIN_HELPER_BIN: process.execPath,
      CHAIN_HELPER_ARGS: JSON.stringify([resolve(import.meta.dirname, "chain-helper.ts")]),
      E2E_GAS_ACCOUNT: this.gasAccount,
      PUBLIC_STAKED_LOBBY_ENABLED: "false",
      ...env,
    });
  }

  async player(device: Device, account?: string): Promise<Player> {
    const wallet = account ? new TestWallet(account, this.node.url) : null;
    const player = await Player.open(this.#browser, { device, wallet, nodeUrl: this.node.url });
    this.players.push(player);
    return player;
  }

  /** Checks a finished game against its own bytes, and not against anything the server says about them. */
  async storedGame(matchId: string): Promise<MatchRow & { hash: string }> {
    const row = await this.db.match(matchId);
    expect(row.phase).toBe("ENDED");
    const hash = hashRecordHex(row.transcript!);
    expect(row.game_hash!.toString("hex")).toBe(hash);
    expect(verifyRecordReplay(row.transcript!)).toMatchObject({ ok: true, gameHash: hash });
    return { ...row, hash };
  }

  /** What has to be true at the end of every test, whatever it was about. */
  #problems(): string[] {
    const problems = this.players.flatMap((player) => player.problems);
    problems.push(...this.servers.flatMap((server) => server.errors.map((line) => `server: ${line.slice(0, 500)}`)));
    problems.push(...this.node.unknown.map((asked) => `the node was asked: ${asked}`));
    try {
      this.chain.check();
    } catch (error) {
      problems.push(String(error));
    }
    return problems;
  }

  async close(info: TestInfo): Promise<void> {
    this.chain.stop();
    const problems = this.#problems();
    try {
      if (info.status !== info.expectedStatus || problems.length) {
        for (const [i, server] of this.servers.entries()) await info.attach(`game-server-${i}.log`, { body: server.output, contentType: "text/plain" });
      }
      await Promise.all(this.players.map((player) => player.context.close()));
    } finally {
      // Whatever went wrong before, no process, port or lock of this test may be left for the next one.
      await Promise.allSettled(this.servers.map((server) => server.kill()));
      await Promise.allSettled([this.node.close(), this.signer.close(), this.engine.close()]);
      await this.db.close();
    }
    expect(problems).toEqual([]);
  }
}

export const test = base.extend<{ stage: Stage }>({
  stage: async ({ browser }, use, info) => {
    const stage = await Stage.open(browser);
    await use(stage);
    await stage.close(info);
  },
});
export { expect };
