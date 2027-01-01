/** Phase 0's funding rules, the compiled driver, and the three programs beside the server. */
import { encodeDriverJson, hexToBytes, loadWasmDataDriver, type DuskDataDriver } from "@dusk-network/connect";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ARGUMENT_BYTES, callArguments, checkFunding, findCall, findCalls, findCreate, openChain, readTip, ValueError, type Chain, type MatchRecord } from "../src/chain.ts";
import { chainFetch, engineClient, helperRelayer, helperVerifier, signerClient, SignerError } from "../src/clients.ts";
import { ALICE, BOB, newAccount } from "./helpers.ts";

const CONTRACT = "ce".repeat(32);
const MATCH = "11".repeat(32);
const OTHER = "33".repeat(32);
const TX = "ab".repeat(32);
const STAKE = 1_000_000_000n;
const funded: MatchRecord = {
  white: ALICE,
  black: BOB,
  creatorSide: "White",
  state: "Funded",
  resolution: "Pending",
  stakeLux: STAKE,
  whiteLux: STAKE,
  blackLux: STAKE,
  createdAt: 990n,
  joinDeadline: 1_350n,
  fundedAt: 1_000n,
  settlementDeadline: 3_700n,
  verificationAt: 0n,
  gameHash: "0".repeat(64),
};
type Tx = NonNullable<Awaited<ReturnType<Chain["transaction"]>>>;
const join1: Tx = { blockHeight: 1_000, isFinal: true, error: null, callData: { contractId: CONTRACT, fnName: "join_match", data: MATCH } };

it("aborts an in-flight chain read on shutdown even when the SDK supplied a timeout", async () => {
  const shutdown = new AbortController();
  const node = createServer(() => shutdown.abort());
  await new Promise<void>((resolve) => node.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
    await expect(chainFetch(shutdown.signal)(url, { signal: AbortSignal.timeout(10_000) })).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    node.closeAllConnections();
    node.close();
  }
});

it("refuses to spawn a broadcast if shutdown begins during encoding", async () => {
  const shutdown = new AbortController();
  const chain = { contractId: CONTRACT, encode: async () => { shutdown.abort(); return MATCH; } };
  const relayer = helperRelayer({ bin: "must-not-run", args: [] }, "http://localhost", chain, shutdown.signal);
  await expect(relayer.submit({ fn: "expire", matchId: MATCH })).rejects.toThrow("relayer shutting down");
});

describe("checkFunding", () => {
  const verdict = async (tx: Tx | null | Error, match: MatchRecord | null | Error = funded) => {
    const read = vi.fn(async () => {
      if (match instanceof Error) throw match;
      return match;
    });
    const transaction = async () => {
      if (tx instanceof Error) throw tx;
      return tx;
    };
    const want = { joinTxHash: TX, matchId: MATCH, white: ALICE, black: BOB, stakeLux: STAKE };
    return { ...(await checkFunding({ contractId: CONTRACT, transaction, match: read }, want)), reads: read.mock.calls.length };
  };
  const call = (change: object): Tx => ({ ...join1, callData: { ...join1.callData!, ...change } });

  it("accepts a final join that the contract's state confirms, with or without 0x", async () => {
    expect(await verdict(join1)).toEqual({ status: "funded", blockHeight: 1_000, settlementDeadline: 3_700n, reads: 1 });
    expect(await verdict(call({ contractId: `0x${CONTRACT.toUpperCase()}`, data: `0x${MATCH}` }))).toMatchObject({ status: "funded" });
  });

  it("accepts bytes in front of the match ID, because the contract does", async () => {
    // rkyv reads a fixed-size value from the end of the buffer, so this join is as real as any other.
    for (const front of ["00", OTHER, "ff".repeat(100)]) {
      expect(await verdict(call({ data: front + MATCH }))).toMatchObject({ status: "funded" });
      // Everything else about it is checked as strictly as ever.
      expect(await verdict({ ...call({ data: front + MATCH }), error: "Panic" })).toMatchObject({ status: "rejected" });
      expect(await verdict(call({ data: front + MATCH, contractId: OTHER }))).toMatchObject({ status: "rejected" });
      expect(await verdict(call({ data: front + MATCH, fnName: "create_match" }))).toMatchObject({ status: "rejected" });
      expect(await verdict(call({ data: front + MATCH }), { ...funded, fundedAt: 999n })).toMatchObject({ status: "rejected" });
    }
  });

  it.each<[string, Tx | null | Error, string, RegExp]>([
    ["is in no block", null, "pending", /not in a block/],
    ["isn't final", { ...join1, isFinal: false }, "pending", /not final/],
    ["failed but isn't final", { ...join1, isFinal: false, error: "Panic: JoinClosed" }, "pending", /not final/],
    ["can't be read", new Error("offline"), "pending", /didn't answer/],
    ["failed", { ...join1, error: "Panic: JoinClosed" }, "rejected", /JoinClosed/],
    ["failed without saying why", { ...join1, error: "" }, "rejected", /^$/],
    ["calls nothing", { ...join1, callData: null }, "rejected", /other contract/],
    ["calls another contract", call({ contractId: OTHER }), "rejected", /other contract/],
    ["names no real contract", call({ contractId: "nonsense" }), "rejected", /other contract/],
    ["calls another function", call({ fnName: "create_match" }), "rejected", /create_match/],
    ["joins another match", call({ data: OTHER }), "rejected", /other match/],
    ["has longer arguments", call({ data: `${MATCH}00` }), "rejected", /other match/],
    ["has shorter arguments", call({ data: MATCH.slice(2) }), "rejected", /other match/],
    ["has the match ID half a byte off", call({ data: `0${MATCH}0` }), "rejected", /other match/],
    ["has half a byte in front", call({ data: `0${MATCH}` }), "rejected", /other match/],
    ["has another match behind this one", call({ data: `${MATCH}${OTHER}` }), "rejected", /other match/],
    ["has no arguments", call({ data: "" }), "rejected", /other match/],
    ["has unreadable arguments", call({ data: "zz" }), "rejected", /other match/],
  ])("never accepts a transaction that %s, and doesn't read the match for it", async (_, tx, status, why) => {
    expect(await verdict(tx)).toEqual({ status, why: expect.stringMatching(why), reads: 0 });
  });

  it.each<[string, MatchRecord | null | Error, string, RegExp]>([
    ["can't be read", new Error("500"), "pending", /couldn't be read/],
    ["can't be decoded", new ValueError("the match state is not a known value"), "rejected", /known value/],
    ["doesn't exist", null, "rejected", /no such match/],
    ["is still Created", { ...funded, state: "Created" }, "rejected", /Created/],
    ["has expired", { ...funded, state: "Expired" }, "rejected", /Expired/],
    ["has the seats swapped", { ...funded, white: BOB, black: ALICE }, "rejected", /players/],
    ["has another opponent", { ...funded, black: newAccount() }, "rejected", /players/],
    ["has another stake", { ...funded, stakeLux: 2n * STAKE }, "rejected", /stake/],
    ["is 1 LUX short", { ...funded, whiteLux: STAKE - 1n }, "rejected", /stake/],
    ["is missing a stake", { ...funded, blackLux: 0n }, "rejected", /stake/],
    ["was funded in another block", { ...funded, fundedAt: 1_001n }, "rejected", /another block/],
  ])("never accepts a match that %s", async (_, match, status, why) => {
    expect(await verdict(join1, match)).toMatchObject({ status, why: expect.stringMatching(why) });
  });
});

it("finds the one successful call in a block that did exactly this", async () => {
  const good = { hash: TX, error: null, contractId: `0x${CONTRACT}`, fnName: "join_match", data: `0x${MATCH}` };
  const others = [
    { ...good, hash: "1", error: "Panic" },
    { ...good, hash: "2", contractId: OTHER },
    { ...good, hash: "3", fnName: "expire" },
    { ...good, hash: "4", data: OTHER },
  ];
  const find = (calls: (typeof good | (typeof others)[number])[]) => findCall({ contractId: CONTRACT, callsAt: async () => calls }, 5n, "join_match", MATCH);
  expect(await find([...others, good])).toBe(TX);
  expect(await find(others)).toBeNull();
  // With bytes in front it is the same call to the contract. Behind, or half a byte off, it isn't.
  expect(await find([...others, { ...good, data: `0xdeadbeef${MATCH}` }])).toBe(TX);
  for (const data of [`${MATCH}00`, `0${MATCH}0`, `0${MATCH}`, MATCH.slice(2), "", "zz"]) expect(await find([{ ...good, data }])).toBeNull();
  const nothing = findCall({ contractId: CONTRACT, callsAt: async () => [good] }, 5n, "join_match", "");
  expect(await nothing).toBeNull();
});

describe("the real driver", () => {
  const DRIVER = fileURLToPath(new URL("../../../contracts/chess-escrow/artifacts/chess_escrow_data_driver.wasm", import.meta.url));
  let driver: DuskDataDriver;
  let sha256: string;
  let node: { chainId: number; match: Uint8Array | null; status: Uint8Array; paths: string[]; pair: unknown };
  let chain: Chain;

  /** `Option<MatchRecord>` as Phase 0 read it off the compiled driver: tag, hash, two keys, eight u64s, three enums. */
  const matchBytes = (m: MatchRecord): Uint8Array => {
    const out = new Uint8Array(512);
    const key = (account: string) => driver.encodeInputFn("matches_with_funds", encodeDriverJson(account));
    out[0] = 1;
    out.set(hexToBytes(m.gameHash), 8);
    out.set(key(m.white), 40);
    out.set(key(m.black), 240);
    const view = new DataView(out.buffer);
    [m.stakeLux, m.whiteLux, m.blackLux, m.createdAt, m.joinDeadline, m.fundedAt, m.settlementDeadline, m.verificationAt].forEach((v, i) =>
      view.setBigUint64(440 + i * 8, v, true)
    );
    out.set([1, 0, 0], 504);
    return out;
  };
  const statusBytes = (): Uint8Array => {
    const out = new Uint8Array(304);
    const view = new DataView(out.buffer);
    out.set(hexToBytes(CONTRACT), 0);
    [360n, 360n, 180n, 2_160n].forEach((v, i) => view.setBigUint64(32 + i * 8, v, true));
    out.set(driver.encodeInputFn("matches_with_funds", encodeDriverJson(ALICE)), 64);
    [3n * STAKE, 7n, 2n * STAKE, 100n * STAKE].forEach((v, i) => view.setBigUint64(264 + i * 8, v, true));
    out[296] = 2;
    return out;
  };

  beforeAll(async () => {
    const bytes = new Uint8Array(await readFile(DRIVER));
    sha256 = createHash("sha256").update(bytes).digest("hex");
    driver = await loadWasmDataDriver(bytes, { sha256 });
    driver.init?.();
    node = { chainId: 2, match: null, status: statusBytes(), paths: [], pair: { last_block: [5_252_600, "aa"], last_finalized_block: [5_252_599, "bb"] } };
    const json = (value: unknown) => new Response(JSON.stringify(value));
    const answer = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));
      node.paths.push(pathname);
      if (pathname === "/on/node/info") return json({ chain_id: node.chainId, version: "1.7.5", vm_config: {} });
      if (pathname === "/on/graphql/query") {
        if (String(init?.body).includes("lastBlockPair")) return json({ lastBlockPair: { json: node.pair } });
        const tx = (id: string, callData: unknown, err: string | null = null) => ({ id, err, tx: { callData } });
        return json({ block: { transactions: [tx("aa", null), tx(TX.toUpperCase(), join1.callData), tx("cc", join1.callData, "Panic")] } });
      }
      if (pathname.startsWith("/on/account:")) return json({ balance: 5_000_000_000, nonce: 1 });
      if (pathname.endsWith("/get_status")) return new Response(node.status as Uint8Array<ArrayBuffer>);
      if (pathname.endsWith("/get_match")) return new Response((node.match ?? new Uint8Array(512)) as Uint8Array<ArrayBuffer>);
      return new Response("not here", { status: 404 });
    };
    chain = await openChain({ nodeUrl: "https://node.example", contractId: CONTRACT, driverPath: DRIVER, driverSha256: sha256, fetch: answer as typeof fetch });
  });

  it("reads the match, the status, the tip and a block", async () => {
    expect(await chain.match(MATCH)).toBeNull();
    node.match = matchBytes(funded);
    expect(await chain.match(MATCH)).toEqual(funded);
    expect(await chain.status()).toEqual({
      chainId: 2,
      contractId: CONTRACT,
      refereePk: ALICE,
      outageMarginBlocks: 2_160n,
      paused: false,
      totalLockedLux: 3n * STAKE,
      maxStakeLux: 2n * STAKE,
      maxTotalLockedLux: 100n * STAKE,
    });
    expect(await chain.tip()).toEqual({ height: 5_252_600n, finalized: 5_252_599n });
    expect(await chain.balance(ALICE)).toBe(5n * STAKE);
    expect(await findCall(chain, 1_000n, "join_match", MATCH)).toBe(TX);
    expect(node.paths.filter((p) => p === "/on/node/info")).toHaveLength(1);
  });

  it("refuses a tip it can't trust", async () => {
    const good = node.pair;
    for (const pair of [null, {}, { last_block: [5, "a"], last_finalized_block: [6, "b"] }, { last_block: ["x"], last_finalized_block: [1] }]) {
      node.pair = pair;
      await expect(chain.tip()).rejects.toBeInstanceOf(ValueError);
    }
    node.pair = good;
  });

  it("encodes every call the way the driver reads it back", async () => {
    const signature = "5nLtYqdhZGnRUPotWV2qrqPiGdHVHmVdQXnADPrA2kLSqsqUYuDVJTBcg2vRNij7Qt";
    const bytes32 = Array.from(hexToBytes(MATCH));
    const calls = [
      [{ fn: "create_match", salt: MATCH, opponent: BOB, creatorSide: "Black", stakeLux: STAKE }, { salt: bytes32, opponent: BOB, creator_side: "Black" }],
      [{ fn: "begin_verification", matchId: MATCH, gameHash: MATCH, signature }, { match_id: bytes32, game_hash: bytes32, signature }],
      [{ fn: "settle", matchId: MATCH, outcome: "Void", gameHash: MATCH, signature }, { match_id: bytes32, outcome: "Void", signature }],
      [{ fn: "expire", matchId: MATCH }, bytes32],
      [{ fn: "claim_for", matchId: MATCH, player: ALICE }, [bytes32, ALICE]],
    ] as const;
    for (const [sent, expected] of calls) {
      const hex = await chain.encode(sent);
      const back = driver.decodeInputFn(sent.fn, hexToBytes(hex));
      if (Array.isArray(expected)) expect(back).toEqual(expected);
      else expect(back).toMatchObject(expected as object);
    }
    expect(await chain.encode({ fn: "expire", matchId: MATCH })).toBe(MATCH);
    expect(() => callArguments({ fn: "expire", matchId: "zz" })).toThrow(ValueError);
  });

  describe("create_match", () => {
    const want = { salt: OTHER, opponent: BOB, creatorSide: "Black", stakeLux: STAKE } as const;
    const flip = (hex: string, ...at: number[]): string => {
      const bytes = Buffer.from(hex, "hex");
      for (const i of at) bytes[i]! ^= 0xff;
      return bytes.toString("hex");
    };
    /** The bytes between the opponent's key and the stake, and those after the creator's side. */
    const gaps = [225, 226, 227, 228, 229, 230, 231, 241, 242, 243, 244, 245, 246, 247];
    const find = (data: string, change = {}) => {
      const call = { hash: TX, error: null, contractId: CONTRACT, fnName: "create_match", data, ...change };
      return findCreate({ ...chain, callsAt: async () => [{ ...call, hash: "1", data: "00" }, call] }, 5n, want);
    };

    it("is found with anything at all in the gaps of its archive", async () => {
      const exact = await chain.encode({ fn: "create_match", ...want });
      expect(exact).toHaveLength(248 * 2);
      expect(await find(exact)).toBe(TX);
      for (const odd of [flip(exact, ...gaps), flip(exact, 225), flip(exact, 247), `${"ee".repeat(8)}${flip(exact, ...gaps)}`, `ee${flip(exact, 241)}`]) {
        expect(odd.endsWith(exact)).toBe(false);
        expect(await chain.decodeCreateMatch!(odd)).toEqual(want);
        expect(await find(odd)).toBe(TX);
        expect(await find(odd, { error: "Panic: TvlCap" })).toBeNull();
        expect(await find(odd, { contractId: OTHER })).toBeNull();
        expect(await find(odd, { fnName: "join_match" })).toBeNull();
      }
    });

    it("isn't found with another argument, or as something the contract would read differently", async () => {
      for (const change of [{ salt: MATCH }, { opponent: ALICE }, { creatorSide: "White" as const }, { stakeLux: STAKE - 1n }]) {
        const other = flip(await chain.encode({ fn: "create_match", ...want, ...change }), ...gaps);
        expect(await chain.decodeCreateMatch!(other)).toEqual({ ...want, ...change });
        expect(await find(other)).toBeNull();
      }
      const exact = await chain.encode({ fn: "create_match", ...want });
      // Every byte but the gaps counts. Most of the key's second half is invisible in the account the driver shows, and
      // with one of those bytes wrong the contract would refuse the opponent's deposit.
      const seen = driver.decodeInputFn("create_match", hexToBytes(flip(exact, 150))) as { opponent: string };
      expect(seen.opponent).toBe(BOB);
      const counted = Array.from({ length: 248 }, (_, i) => i).filter((i) => !gaps.includes(i));
      const accepted: number[] = [];
      for (const i of counted) if ((await find(flip(exact, i))) !== null) accepted.push(i);
      expect(accepted).toEqual([]);
      for (const data of ["", "zz", exact.slice(2), `${exact}00`, `0${exact}`]) expect(await find(data)).toBeNull();
    });
  });

  it("finds the calls that settled or paid a match by the match alone", async () => {
    const signature = "5nLtYqdhZGnRUPotWV2qrqPiGdHVHmVdQXnADPrA2kLSqsqUYuDVJTBcg2vRNij7Qt";
    const settle = await chain.encode({ fn: "settle", matchId: MATCH, outcome: "WhiteWin", gameHash: OTHER, signature });
    const payout = await chain.encode({ fn: "claim_for", matchId: MATCH, player: ALICE });
    // The sizes are the compiled driver's.
    expect([settle.length / 2, MATCH.length / 2, payout.length / 2]).toEqual([ARGUMENT_BYTES.settle, ARGUMENT_BYTES.claim, ARGUMENT_BYTES.claim_for]);
    const calls = [
      ["1", "settle", settle],
      ["2", "settle", `beef${settle.slice(0, -2)}ff`],
      ["3", "claim_for", `0x${payout}`],
      ["4", "claim", MATCH],
      ["5", "claim", `${"00".repeat(200)}${MATCH}`],
      ["6", "claim", OTHER],
      ["7", "claim", MATCH.slice(2)],
      // Names our match, but in the wrong place.
      ["8", "claim", `${MATCH}${OTHER}`],
      ["9", "settle", settle.replaceAll(MATCH, OTHER)],
      ["10", "expire", MATCH],
    ].map(([hash, fnName, data]) => ({ hash: hash!, error: null as string | null, contractId: `0x${CONTRACT}`, fnName: fnName!, data: data! }));
    const failed = calls.map((call) => ({ ...call, hash: `failed ${call.hash}`, error: "Panic: NothingToClaim" }));
    const elsewhere = calls.map((call) => ({ ...call, hash: `elsewhere ${call.hash}`, contractId: OTHER }));
    const at = { contractId: CONTRACT, callsAt: async () => [...failed, ...elsewhere, ...calls] };
    expect(await findCalls(at, 5n, ["settle"], MATCH)).toEqual(["1", "2"]);
    expect(await findCalls(at, 5n, ["claim", "claim_for"], MATCH)).toEqual(["3", "4", "5"]);
  });

  it("runs only the pinned driver, and only against dusk:2", async () => {
    const options = { nodeUrl: "https://node.example", contractId: CONTRACT, driverPath: DRIVER };
    await expect(openChain({ ...options, driverSha256: "0".repeat(64) })).rejects.toThrow();
    const mainnet = await openChain({ ...options, driverSha256: sha256, fetch: (async () => new Response(JSON.stringify({ chain_id: 1, version: "1", vm_config: {} }))) as typeof fetch });
    await expect(mainnet.tip()).rejects.toThrow(/chain 1/);
    await expect(mainnet.match(MATCH)).rejects.toThrow(/chain 1/);
    const fetch = (async () => new Response(JSON.stringify({ chain_id: 1, version: "1", vm_config: {} }))) as typeof globalThis.fetch;
    await expect(readTip({ nodeUrl: options.nodeUrl, fetch })).rejects.toThrow(/chain 1/);
  });
});

describe("the programs beside the server", () => {
  let http: Server;
  let url: string;
  let dir: string;
  let answer: (request: IncomingMessage, body: string) => [number, unknown];
  beforeAll(async () => {
    http = createServer((request, reply) => {
      let body = "";
      request.on("data", (part) => (body += part));
      request.on("end", () => {
        const [status, value] = answer(request, body);
        reply.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      });
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => http.once("listening", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    dir = await mkdtemp(join(tmpdir(), "duskchess-helper-"));
  });
  afterAll(async () => {
    http.close();
    await rm(dir, { recursive: true });
  });

  it("gives the signer the whole record and its token, and checks the answer", async () => {
    const signer = signerClient(url, "secret-token");
    const signature = "5nLtYqdhZGnRUPotWV2qrqPiGdHVHmVdQXnADPrA2kLSqsqUYuDVJTBcg2vRNij7Qt";
    const seen: unknown[] = [];
    answer = (request, body) => (seen.push([request.method, request.url, request.headers.authorization, body && JSON.parse(body)]), [200, { gameHash: TX, signature }]);
    expect(await signer.verify(MATCH, Uint8Array.of(1, 2))).toEqual({ gameHash: TX, signature });
    await signer.settle(MATCH, Uint8Array.of(1, 2), "Void");
    expect(seen).toEqual([
      ["POST", "/v1/verify", "Bearer secret-token", { matchId: MATCH, record: "AQI=" }],
      ["POST", "/v1/settle", "Bearer secret-token", { matchId: MATCH, record: "AQI=", outcome: "Void" }],
    ]);
    answer = () => [200, { refereePk: "x", contractId: CONTRACT, journalEntries: 4, nodeTip: 9 }];
    expect(await signer.status()).toEqual({ refereePk: "x", contractId: CONTRACT, journalEntries: 4, nodeTip: 9 });
    for (const role of ["signer", "status"]) {
      answer = () => [200, { refereePk: "x", contractId: CONTRACT, journalEntries: 4, nodeTip: 9, role }];
      expect((await signer.status()).role).toBe(role);
    }
    answer = () => [200, { refereePk: "x", contractId: CONTRACT, journalEntries: 4, nodeTip: 9, role: "admin" }];
    await expect(signer.status()).rejects.toThrow();
    answer = () => [400, { error: "request refused" }];
    await expect(signer.verify(MATCH, new Uint8Array())).rejects.toThrow(/400/);
    answer = () => [401, { error: "unauthorized" }];
    await expect(signer.settle(MATCH, new Uint8Array(), "Void")).rejects.toEqual(new SignerError(401));
    answer = () => [200, { gameHash: "nope", signature }];
    await expect(signer.verify(MATCH, new Uint8Array())).rejects.toThrow();
  });

  it("doesn't take an unexpected answer from the engine worker for a verdict", async () => {
    const engine = engineClient(url);
    const request = { matchId: "00112233-4455-6677-8899-aabbccddeeff", moves: [], baseMs: 1, incrementMs: 0 };
    answer = () => [200, { status: "FLAGGED" }];
    await expect(engine.analyze(request)).rejects.toThrow();
    answer = () => [503, { error: "BUSY" }];
    await expect(engine.analyze(request)).rejects.toThrow(/503/);
    await expect(engine.health()).rejects.toThrow(/503/);
    answer = () => [200, {}];
    await engine.health();

    const controller = new AbortController();
    const cancellable = engineClient(url, null, controller.signal);
    controller.abort();
    await expect(cancellable.health()).rejects.toThrow();
  });

  it("shows the engine worker its token with every question, and none if there isn't one", async () => {
    const request = { matchId: "00112233-4455-6677-8899-aabbccddeeff", moves: [], baseMs: 1, incrementMs: 0 };
    const seen: unknown[] = [];
    answer = (asked) => (seen.push([asked.url, asked.headers.authorization]), [asked.url === "/healthz" ? 200 : 503, {}]);
    for (const engine of [engineClient(url, "engine-token"), engineClient(url, null), engineClient(url)]) {
      await engine.health();
      await expect(engine.analyze(request)).rejects.toThrow(/503/);
    }
    const all = (token?: string) => [["/healthz", token], ["/v1/analyze", token]];
    expect(seen).toEqual([...all("Bearer engine-token"), ...all(), ...all()]);
  });

  /** A stand-in for the Rust binary, started through a launcher the way a Linux build is on Windows. */
  let scripts = 0;
  const helper = async (script: string) => {
    const file = join(dir, `helper-${++scripts}.cjs`);
    await writeFile(file, script);
    return { bin: process.execPath, args: [file] };
  };

  it("passes a login to chain-helper, and tells a refusal from a broken helper", async () => {
    const login = { account: ALICE, payloadHex: "00ff", signatureHex: "ab" };
    const verify = async (script: string) => helperVerifier(await helper(script))(login);
    const wanted = `verify-auth --account ${ALICE} --message-hex 00ff --signature-hex ab`;
    expect(await verify(`console.log(JSON.stringify({ ok: process.argv.slice(2).join(" ") === "${wanted}" }))`)).toBe(true);
    expect(await verify("console.log(JSON.stringify({ ok: false })); process.exitCode = 1;")).toBe(false);
    await expect(verify('console.error("boom"); process.exitCode = 1;')).rejects.toThrow(/boom/);
    await expect(verify("process.exitCode = 101;")).rejects.toThrow(/101/);
    await expect(helperVerifier({ bin: join(dir, "missing"), args: [] })(login)).rejects.toThrow(/ENOENT/);
  });

  it("checks at most four logins at a time, and all of them in the end", async () => {
    const busy = await mkdtemp(join(dir, "busy-"));
    // Every one says how many are running with it, itself included.
    const slow = await helper(`
      const fs = require("node:fs"), dir = ${JSON.stringify(busy)}, me = dir + "/" + process.pid;
      fs.writeFileSync(me, "");
      setTimeout(() => {
        fs.appendFileSync(${JSON.stringify(join(dir, "counts"))}, fs.readdirSync(dir).length + "\\n");
        fs.unlinkSync(me);
        const ok = !process.argv.includes("bad");
        console.log(JSON.stringify({ ok }));
        process.exitCode = ok ? 0 : 1;
      }, 250);`);
    const verify = helperVerifier(slow);
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => verify({ account: ALICE, payloadHex: "00", signatureHex: i === 3 ? "bad" : "ab" })));
    expect(answers).toEqual(Array.from({ length: 10 }, (_, i) => i !== 3));
    const counts = (await readFile(join(dir, "counts"), "utf8")).trim().split("\n").map(Number);
    expect(counts).toHaveLength(10);
    expect(Math.max(...counts)).toBeLessThanOrEqual(4);
    expect(Math.max(...counts)).toBeGreaterThan(1);
  });

  it("gives a place back when a check breaks", async () => {
    const verify = helperVerifier({ bin: join(dir, "missing"), args: [] });
    const login = { account: ALICE, payloadHex: "00", signatureHex: "ab" };
    for (let i = 0; i < 3; i++) {
      const all = await Promise.allSettled(Array.from({ length: 5 }, () => verify(login)));
      expect(all.map((each) => each.status)).toEqual(Array(5).fill("rejected"));
    }
  });

  it("reads a nonce written as text or as a number, to the last digit", async () => {
    const chain = { contractId: CONTRACT, encode: async () => MATCH };
    const nonceOf = async (nonce: string) =>
      (await helperRelayer(await helper(`console.log('{"txHash":"${TX}"${nonce}}')`), "https://node.example", chain).submit({ fn: "expire", matchId: MATCH })).nonce;
    expect(await nonceOf(',"nonce":"7"')).toBe(7n);
    expect(await nonceOf(',"nonce":7')).toBe(7n);
    expect(await nonceOf(',"nonce":"0"')).toBe(0n);
    expect(await nonceOf(',"nonce":"9007199254740993"')).toBe(9_007_199_254_740_993n);
    expect(await nonceOf(',"nonce":"18446744073709551615"')).toBe((1n << 64n) - 1n);
    expect(await nonceOf("")).toBeNull();
    // A number this large has lost its last digit already.
    for (const bad of ["9007199254740993", '"-1"', '"1.5"', '"0x7"', '""', "null", "-1"]) await expect(nonceOf(`,"nonce":${bad}`)).rejects.toThrow();
  });

  it("sends one transaction at a time through chain-helper", async () => {
    const slow = await helper(`
      const fs = require("node:fs"), lock = ${JSON.stringify(join(dir, "lock"))};
      if (fs.existsSync(lock)) { console.error("two at once"); process.exit(9); }
      fs.writeFileSync(lock, "");
      const ok = process.argv.slice(2).join(" ") === "submit --node-url https://node.example --contract-id ${CONTRACT} --fn expire --args-hex ${MATCH}";
      setTimeout(() => { fs.unlinkSync(lock); console.log(JSON.stringify({ txHash: ok ? "${TX}" : "" })); }, 60);`);
    const chain = { contractId: CONTRACT, encode: async () => MATCH };
    const relayer = helperRelayer(slow, "https://node.example", chain);
    const sent = { txHash: TX, nonce: null };
    expect(await Promise.all(Array.from({ length: 3 }, () => relayer.submit({ fn: "expire", matchId: MATCH })))).toEqual([sent, sent, sent]);
    const odd = helperRelayer(await helper('console.log(JSON.stringify({ txHash: "0x1" }))'), "https://node.example", chain);
    await expect(odd.submit({ fn: "expire", matchId: MATCH })).rejects.toThrow();
    const none = helperRelayer(await helper('console.log(JSON.stringify({ txHash: "ab".repeat(32), nonce: -1 }))'), "https://node.example", chain);
    await expect(none.submit({ fn: "expire", matchId: MATCH })).rejects.toThrow();
    const broke = helperRelayer(await helper('console.error("no gas"); process.exitCode = 1;'), "https://node.example", chain);
    await expect(broke.submit({ fn: "expire", matchId: MATCH })).rejects.toThrow(/expire failed \(1\): no gas/);
  });

  it("never uses a nonce twice while earlier transactions wait, and fills the gap a lost one leaves", async () => {
    // Like the real helper: the node only counts what is in a block, and --min-nonce lifts that.
    const state = join(dir, "account.json");
    const account = async (change: { next: number; sent: number[] }) => writeFile(state, JSON.stringify(change));
    const sent = async () => (JSON.parse(await readFile(state, "utf8")) as { sent: number[] }).sent;
    const script = await helper(`
      const fs = require("node:fs"), file = ${JSON.stringify(state)};
      const account = JSON.parse(fs.readFileSync(file, "utf8"));
      const at = process.argv.indexOf("--min-nonce");
      const nonce = Math.max(account.next, at < 0 ? 0 : Number(process.argv[at + 1]));
      if (account.sent.includes(nonce)) { console.error("nonce already used"); process.exit(1); }
      account.sent.push(nonce);
      fs.writeFileSync(file, JSON.stringify(account));
      console.log(JSON.stringify({ txHash: "${TX}", nonce }));`);
    const relayer = helperRelayer(script, "https://node.example", { contractId: CONTRACT, encode: async () => MATCH });
    const claim = (player: string, options?: { lost?: boolean }) => relayer.submit({ fn: "claim_for", matchId: MATCH, player }, options);
    // Both stakes of a draw, asked for in the same moment, with nothing in a block yet.
    await account({ next: 7, sent: [] });
    await Promise.all([claim(ALICE), claim(BOB)]);
    expect(await sent()).toEqual([7, 8]);
    // Others used the account meanwhile. The node's number counts when it is the higher one.
    await account({ next: 20, sent: [7, 8] });
    await claim(ALICE);
    expect(await sent()).toEqual([7, 8, 20]);
    // 20 never reached a block. Going on from 21 would wait for it forever.
    await account({ next: 20, sent: [] });
    await claim(ALICE, { lost: true });
    await claim(BOB);
    expect(await sent()).toEqual([20, 21]);
    // The next process hears of two that are still waiting, in no particular order. The node knows of neither.
    const next = helperRelayer(script, "https://node.example", { contractId: CONTRACT, encode: async () => MATCH });
    next.taken(21n);
    next.taken(20n);
    expect(await next.submit({ fn: "claim_for", matchId: MATCH, player: ALICE })).toEqual({ txHash: TX, nonce: 22n });
    expect(await sent()).toEqual([20, 21, 22]);
  });
});
