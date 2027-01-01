/** Threat model A14 and spec §10: when a match counts as funded, and when it doesn't. */
import type { NodeTransaction } from "@dusk-network/dusk-node";
import { describe, expect, it } from "vitest";
import { callMismatch, checkFunding, findJoinTx, pollFinality, type ExpectedFunding, type TxProgress } from "#funding";
import { BLACK, CONTRACT, GAME_HASH, joinTx, MATCH_ID, OUTSIDER, rawMatch, SALT, STAKE, TX_HASH, WHITE } from "./fixtures.ts";

const WANT: ExpectedFunding = {
  joinTxHash: TX_HASH,
  contractId: `0x${CONTRACT}`,
  matchId: MATCH_ID,
  white: WHITE,
  black: BLACK,
  stakeLux: STAKE,
};

async function verdict(tx: NodeTransaction | null | Error, match: unknown = rawMatch(), want = WANT) {
  const reads: unknown[] = [];
  const result = await checkFunding(
    {
      transaction: async () => {
        if (tx instanceof Error) throw tx;
        return tx;
      },
    },
    {
      read: (async (fnName: string, args: unknown) => {
        reads.push([fnName, args]);
        if (match instanceof Error) throw match;
        return match;
      }) as never,
    },
    want
  );
  return { result, reads };
}

const call = (change: Partial<NonNullable<NodeTransaction["callData"]>>) =>
  joinTx({ callData: { contractId: CONTRACT, fnName: "join_match", data: MATCH_ID, ...change } });

/** Extra bytes in front. The contract reads the match ID from the end, so each of these joins this match. */
const PADDED: [string, string][] = [
  ["one byte", `00${MATCH_ID}`],
  ["eight bytes", `${"ab".repeat(8)}${MATCH_ID}`],
  ["another match's ID", `0x${GAME_HASH}${MATCH_ID}`],
];
const PADDED_CALL = { contractId: CONTRACT, fnName: "join_match", data: PADDED[0]![1] };
const NOT_THIS_MATCH: [string, string][] = [
  ["another match's ID behind this one", `${MATCH_ID}${GAME_HASH}`],
  ["padded, with one wrong bit at the end", `00${MATCH_ID.slice(0, -1)}0`],
  ["an odd number of digits", `0${MATCH_ID}`],
  ["a match ID without its first byte", MATCH_ID.slice(2)],
];

it("holds our own calls to every byte", () => {
  const want = { contractId: CONTRACT, fnName: "join_match", argsHex: MATCH_ID };
  expect(callMismatch(joinTx(), want)).toBeNull();
  for (const [, data] of PADDED) expect(callMismatch(call({ data }), want)).toMatch(/other arguments/);
});

describe("checkFunding", () => {
  it("accepts a final join that the contract's state confirms", async () => {
    const { result, reads } = await verdict(joinTx());
    expect(result).toEqual({ status: "funded", blockHeight: 1_000, settlementDeadline: 1_060n });
    expect(reads).toEqual([["get_match", Array(32).fill(17)]]);
  });

  it("accepts the same evidence when IDs carry 0x or other case", async () => {
    const { result } = await verdict(call({ contractId: `0x${CONTRACT.toUpperCase()}`, data: `0x${MATCH_ID}` }));
    expect(result.status).toBe("funded");
  });

  it.each(PADDED)("accepts a join with %s in front, which the contract runs too", async (_, data) => {
    const { result, reads } = await verdict(call({ data }));
    expect(result).toEqual({ status: "funded", blockHeight: 1_000, settlementDeadline: 1_060n });
    expect(reads).toEqual([["get_match", Array(32).fill(17)]]);
  });

  it.each<[string, NodeTransaction, unknown, string]>([
    ["isn't final", joinTx({ isFinal: false, callData: PADDED_CALL }), rawMatch(), "pending"],
    ["failed", joinTx({ error: "Panic: JoinClosed", callData: PADDED_CALL }), rawMatch(), "rejected"],
    ["called another contract", call({ ...PADDED_CALL, contractId: SALT }), rawMatch(), "rejected"],
    ["called another function", call({ ...PADDED_CALL, fnName: "expire" }), rawMatch(), "rejected"],
    ["was funded in another block", call(PADDED_CALL), rawMatch({ funded_at: 999 }), "rejected"],
    ["has another stake on chain", call(PADDED_CALL), rawMatch({ stake_lux: 2_000_000_000 }), "rejected"],
  ])("still doesn't count a padded join that %s", async (_, tx, match, status) => {
    expect((await verdict(tx, match)).result.status).toBe(status);
  });

  it("never matches an expected ID that isn't a whole one", async () => {
    for (const matchId of ["", MATCH_ID.slice(2)]) {
      expect((await verdict(joinTx(), rawMatch(), { ...WANT, matchId })).result).toMatchObject({ status: "rejected", why: "other match" });
    }
  });

  it.each<[string, NodeTransaction | null | Error, RegExp]>([
    ["the transaction is in no block", null, /not in a block/],
    ["its block isn't final", joinTx({ isFinal: false }), /not final/],
    ["it failed in a block that isn't final", joinTx({ isFinal: false, error: "Panic: JoinClosed" }), /not final/],
    ["the node doesn't answer", new Error("offline"), /didn't answer/],
  ])("stays pending while %s, without reading state", async (_, tx, why) => {
    const { result, reads } = await verdict(tx);
    expect(result).toMatchObject({ status: "pending", why: expect.stringMatching(why) });
    expect(reads).toHaveLength(0);
  });

  it("stays pending, never 'no such match', when the contract can't be read", async () => {
    const { result } = await verdict(joinTx(), new Error("Internal server error"));
    expect(result).toMatchObject({ status: "pending", why: expect.stringMatching(/couldn't be read/) });
  });

  it.each<[string, NodeTransaction, RegExp]>([
    ["the transaction failed", joinTx({ error: "Panic: JoinClosed" }), /JoinClosed/],
    ["the error is an empty string", joinTx({ error: "" }), /^$/],
    ["it carries no contract call", joinTx({ callData: null }), /other contract/],
    ["it called another contract", call({ contractId: SALT }), /other contract/],
    ["the contract ID is unreadable", call({ contractId: "nonsense" }), /other contract/],
    ["it called another function", call({ fnName: "create_match" }), /create_match/],
    ["it joined another match", call({ data: GAME_HASH }), /other match/],
    ["its arguments are longer than a match ID", call({ data: `${MATCH_ID}00` }), /other match/],
    ...NOT_THIS_MATCH.map(([what, data]): [string, NodeTransaction, RegExp] => [`its arguments are ${what}`, call({ data }), /other match/]),
    ["its arguments aren't hex", call({ data: "zz" }), /other match/],
    ["its arguments are empty", call({ data: "" }), /other match/],
  ])("rejects when %s, without reading state", async (_, tx, why) => {
    const { result, reads } = await verdict(tx);
    expect(result).toMatchObject({ status: "rejected", why: expect.stringMatching(why) });
    expect(reads).toHaveLength(0);
  });

  it.each<[string, unknown, RegExp]>([
    ["the contract has no such match", null, /no such match/],
    ["the match is still Created", rawMatch({ state: "Created" }), /Created/],
    ["the match has Expired", rawMatch({ state: "Expired" }), /Expired/],
    ["White differs", rawMatch({ white: OUTSIDER }), /players/],
    ["Black differs", rawMatch({ black: OUTSIDER }), /players/],
    ["the seats are swapped", rawMatch({ white: BLACK, black: WHITE }), /players/],
    ["the entry differs", rawMatch({ stake_lux: 2_000_000_000 }), /entry/],
    ["White's slot is short by 1 LUX", rawMatch({ white_lux: 999_999_999 }), /entry/],
    ["Black's slot is empty", rawMatch({ black_lux: 0 }), /entry/],
    ["it was funded one block later", rawMatch({ funded_at: 1_001 }), /another block/],
    ["it was funded one block earlier", rawMatch({ funded_at: 999 }), /another block/],
    ["the state isn't one we know", rawMatch({ state: "Paid" }), /match state/],
    ["an amount lost precision", rawMatch({ stake_lux: 2 ** 53 }), /exact integer/],
  ])("rejects when %s", async (_, match, why) => {
    expect((await verdict(joinTx(), match)).result).toMatchObject({ status: "rejected", why: expect.stringMatching(why) });
  });
});

describe("pollFinality", () => {
  const script = (answers: (NodeTransaction | null | Error)[]) => {
    let clock = 0;
    let calls = 0;
    const progress: TxProgress["stage"][] = [];
    const run = pollFinality(
      {
        transaction: async () => {
          const answer = answers[Math.min(calls++, answers.length - 1)] ?? null;
          if (answer instanceof Error) throw answer;
          return answer;
        },
      },
      TX_HASH,
      {
        intervalMs: 1_000,
        timeoutMs: 10_000,
        sleep: async (ms) => void (clock += ms),
        now: () => clock,
        onProgress: (p) => progress.push(p.stage),
      }
    );
    return run.then((result) => ({ result, progress }));
  };

  it("waits through no block, a revert and a node outage until the block is final", async () => {
    const soft = joinTx({ isFinal: false });
    const { result, progress } = await script([null, soft, null, new Error("offline"), soft, joinTx()]);
    expect(result.status).toBe("final");
    expect(progress).toEqual(["waiting", "in_block", "waiting", "node_unreachable", "in_block"]);
  });

  it("treats an error as provisional until its block is final", async () => {
    const error = "Panic: WrongState";
    expect((await script([joinTx({ isFinal: false, error }), joinTx()])).result.status).toBe("final");
    expect((await script([joinTx({ isFinal: false, error }), joinTx({ error })])).result).toMatchObject({ status: "failed", error });
  });

  it("times out without claiming either result", async () => {
    expect((await script([null])).result).toEqual({ status: "timeout" });
  });

  it("stops when it is told to", async () => {
    const signal = AbortSignal.abort();
    expect(await pollFinality({ transaction: async () => joinTx() }, TX_HASH, { signal })).toEqual({ status: "stopped" });
  });
});

describe("findJoinTx", () => {
  const tx = (id: string, change: object = {}, err: string | null = null) => ({
    id,
    err,
    tx: { callData: { contractId: CONTRACT, fnName: "join_match", data: MATCH_ID, ...change } },
  });
  const find = (transactions: unknown) =>
    findJoinTx({ query: async () => ({ block: { transactions } }) }, CONTRACT, MATCH_ID, 1_000n);

  it("picks the successful join of this match and nothing else", async () => {
    const others = [tx("a", { fnName: "expire" }), tx("b", { data: SALT }), tx("c", { contractId: SALT }), tx("d", {}, "Panic")];
    expect(await find([...others, { id: "e", err: null, tx: { callData: null } }, tx(TX_HASH)])).toBe(TX_HASH);
    expect(await find(others)).toBeNull();
    expect(await find(null)).toBeNull();
  });

  it.each(PADDED)("finds a join with %s in front", async (_, data) => {
    expect(await find([tx("a", { data: SALT }), tx(TX_HASH, { data })])).toBe(TX_HASH);
  });

  it("passes over padded calls that failed, went elsewhere or did something else", async () => {
    const [, data] = PADDED[0]!;
    expect(await find([tx("a", { data }, "Panic"), tx("b", { data, contractId: SALT }), tx("c", { data, fnName: "expire" })])).toBeNull();
  });

  it.each(NOT_THIS_MATCH)("passes over %s", async (_, data) => {
    expect(await find([tx("a", { data })])).toBeNull();
  });
});
