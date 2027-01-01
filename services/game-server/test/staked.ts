/** What the staked suites share: a server with fakes around it, and two players with wallets. */
import { expect } from "vitest";
import type { ServerConfig } from "../src/config.ts";
import type { JobStep } from "../src/store.ts";
import { DUSK, FakeChain, FakeEngine, FakeRelayer, FakeSigner } from "./fakes.ts";
import { startServer, type GameServer, type Services } from "../src/server.ts";
import { Client, createSchema, fakeVerifier, MATE, newAccount, play, startTestServer, testConfig, walletLogin, type TestServer } from "./helpers.ts";

export const FAST = { holdMs: 0, pollMs: 15, retryMs: 15 };

export type World = TestServer & {
  chain: FakeChain;
  signer: FakeSigner;
  relayer: FakeRelayer;
  engine: FakeEngine;
  schema: Awaited<ReturnType<typeof createSchema>>;
  end(): Promise<void>;
};

export async function createWorld(options: { config?: Partial<ServerConfig>; timing?: object; relayer?: false; onFenced?: () => void; shutdown?: AbortController } = {}): Promise<World> {
  const schema = await createSchema();
  const chain = new FakeChain();
  const signer = new FakeSigner(chain);
  const relayer = new FakeRelayer(chain);
  const engine = new FakeEngine();
  const server = await startTestServer(schema.schema, options.config, {
    onFenced: options.onFenced,
    shutdown: options.shutdown,
    verifySignature: fakeVerifier,
    engine,
    staked: { chain, signer, relayer: options.relayer === false ? null : relayer },
    timing: { ...FAST, ...options.timing },
  });
  await server.worker.checkHealth();
  return {
    ...server,
    chain,
    signer,
    relayer,
    engine,
    schema,
    async end() {
      await server.stop();
      await schema.drop();
    },
  };
}

export const STAKED = { kind: "STAKED", visibility: "PRIVATE", time: "3+0", side: "white", stakeLux: String(DUSK) } as const;

export type Table = { creator: Client; opponent: Client; matchId: string; seekId: string };

export async function wallet(world: World, account = newAccount()): Promise<Client> {
  const client = await world.client();
  await walletLogin(client, account);
  return client;
}

/** Wait for the public ready-check or the outcome of private pre-flight. The creator defaults to White. */
export async function sit(world: World, change: Partial<Record<keyof typeof STAKED, string>> = {}, seats?: [Client, Client]): Promise<Table> {
  const [creator, opponent] = seats ?? (await Promise.all([wallet(world), wallet(world)]));
  const { seekId } = await creator.send("seek.create", { ...STAKED, ...change });
  const { matchId } = await opponent.send("seek.join", { seekId });
  if (change.visibility === "PUBLIC") {
    await Promise.all([creator, opponent].map((c) => c.on("match.ready_check", (d) => d.matchId === matchId)));
  } else {
    await Promise.all([creator, opponent].map((c) => c.on("match.state", (d) => d.matchId === matchId && (d.phase === "FUNDING" || d.phase === "ABORTED"))));
  }
  return { creator, opponent, matchId: matchId!, seekId: seekId! };
}

export async function bothReady({ creator, opponent, matchId }: Table): Promise<void> {
  await Promise.all([creator, opponent].map((c) => c.send("match.ready_check", { matchId, ready: true })));
}

export const view = async (client: Client, matchId: string) => {
  const from = client.mark;
  await client.send("match.state", { matchId });
  return (await client.on("match.state", (d) => d.matchId === matchId, from)).d;
};

/** Sends the creator's deposit exactly as the browser would, from what the server told them. */
export async function deposit(world: World, { creator, matchId }: Table, shown?: (args: string) => string): Promise<string> {
  const { escrow, you } = await view(creator, matchId);
  const terms = {
    salt: escrow!.salt,
    opponent: escrow!.opponentAccount,
    creatorSide: you === "white" ? ("White" as const) : ("Black" as const),
    stakeLux: BigInt(escrow!.stakeLux),
  };
  return world.chain.create(creator.session.account!, terms, shown);
}

/** From the first deposit to a live game. */
export async function fund(world: World, table: Table): Promise<string> {
  const { creator, opponent, matchId } = table;
  await creator.on("match.state", (d) => d.escrow?.state === "AWAITING_CREATE");
  await deposit(world, table);
  world.chain.mine();
  await world.coordinator!.poll();
  const escrowId = (await opponent.on("match.state", (d) => d.escrow?.state === "AWAITING_JOIN")).d.escrow!.escrowMatchId;
  world.chain.join(opponent.session.account!, escrowId);
  world.chain.mine();
  await world.coordinator!.poll();
  await Promise.all([creator, opponent].map((c) => c.on("match.state", (d) => d.matchId === matchId && d.phase === "LIVE")));
  return escrowId;
}

export const jobOf = async (world: World, matchId: string) =>
  (await world.db.query("SELECT * FROM settlement_jobs WHERE match_id = $1", [matchId])).rows[0] as Record<string, any> & { step: JobStep };
export const reportOf = async (world: World, matchId: string) =>
  (await world.db.query("SELECT * FROM anticheat_reports WHERE match_id = $1", [matchId])).rows[0] as Record<string, any>;

export type Finished = Table & { escrowId: string };
/** A funded game that White, the creator, won. */
export async function wonBy(world: World): Promise<Finished> {
  const table = await sit(world);
  const escrowId = await fund(world, table);
  await play(table.creator, table.opponent, table.matchId, MATE);
  await table.creator.on("match.state", (d) => d.end !== null);
  return { ...table, escrowId };
}
/** In whole DUSK, the creator's first. Everyone starts with 10. */
export const balancesIn = (world: World, { creator, opponent }: Table): bigint[] =>
  [creator, opponent].map((c) => world.chain.lux(c.session.account!) / DUSK);

/** Lets the workers look at everything, with a new block after each time. */
export async function runIn(world: Pick<World, "worker" | "chain">, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    await world.worker.analyzeNext();
    await world.worker.settleDue();
    world.chain.mine();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A private invite waiting for the creator's deposit. */
export async function awaitDeposit(world: World): Promise<Table & { escrowId: string }> {
  const seated = await sit(world);
  const { d } = await seated.creator.on("match.state", (s) => s.matchId === seated.matchId && s.phase === "FUNDING");
  return { ...seated, escrowId: d.escrow!.escrowMatchId };
}

/** Another process on the same database and the same chain, as after a restart. */
export const restart = (world: World, services: Partial<Services> = {}, config: Partial<ServerConfig> = {}): Promise<GameServer> => {
  const { chain, signer, relayer, engine, clock, schema } = world;
  return startServer(testConfig(config), {
    schema: schema.schema,
    clock,
    verifySignature: fakeVerifier,
    engine,
    staked: { chain, signer, relayer },
    timing: FAST,
    ...services,
  });
};

/** Runs the workers and mines blocks until the job is at `step`. */
export async function settleUntil(world: World, matchId: string, step: JobStep): Promise<void> {
  await expect
    .poll(
      async () => {
        await world.worker.analyzeNext();
        await world.worker.settleDue();
        world.chain.mine();
        const job = await jobOf(world, matchId);
        return `${job.step} ${job.step === step ? "" : (job.last_error ?? "")}`.trim();
      },
      { timeout: 6_000, interval: 5 }
    )
    .toBe(step);
}
