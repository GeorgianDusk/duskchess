/** P1-D3: every match with funds is found, however many records the contract holds. */
import { describe, expect, it } from "vitest";
import { openEscrow } from "#escrow";
import { decodeFundsPage, FIRST_CURSOR, MAX_FUNDS_PAGES, readAllPages, type FundsPage } from "#pages";
import type { MatchRecord } from "#records";
import { loadRecoverable } from "#recovery";
import { chainFetch, DRIVERS, sha256Hex, type FakeChain } from "./chain.ts";
import { BLACK, CONTRACT, ENTRY, fakeWallet, OLD_ENTRY, OUTSIDER, record, STATUS, WHITE } from "./fixtures.ts";

const id = (n: number): string => n.toString(16).padStart(64, "0");

const script = (pages: Record<string, FundsPage>) => {
  const asked: string[] = [];
  return {
    asked,
    read: async (after: string): Promise<FundsPage> => {
      asked.push(after);
      const page = pages[after];
      if (!page) throw new Error(`nobody should ask for the page after ${after}`);
      return page;
    },
  };
};

describe("walking the pages", () => {
  it("goes on through empty pages in the middle until next is null", async () => {
    const { asked, read } = script({
      [FIRST_CURSOR]: { ids: [], next: id(500) },
      [id(500)]: { ids: [id(700)], next: id(1_000) },
      [id(1_000)]: { ids: [], next: id(1_500) },
      [id(1_500)]: { ids: [], next: id(2_000) },
      [id(2_000)]: { ids: [id(2_001), id(2_400)], next: null },
    });
    expect(await readAllPages(read)).toEqual({ ids: [id(700), id(2_001), id(2_400)], truncated: false, nextCursor: null });
    expect(asked).toEqual([FIRST_CURSOR, id(500), id(1_000), id(1_500), id(2_000)]);
  });

  it("starts from 32 zero bytes and asks once when there is one page", async () => {
    const { asked, read } = script({ [FIRST_CURSOR]: { ids: [id(3)], next: null } });
    expect(await readAllPages(read)).toEqual({ ids: [id(3)], truncated: false, nextCursor: null });
    expect(asked).toEqual(["0".repeat(64)]);
  });

  it("lists a match once, even if two pages name it", async () => {
    const { read } = script({
      [FIRST_CURSOR]: { ids: [id(1), id(2)], next: id(2) },
      [id(2)]: { ids: [id(2), id(3)], next: null },
    });
    expect((await readAllPages(read)).ids).toEqual([id(1), id(2), id(3)]);
  });

  it("stops at the page cap, and says that matches may be missing and where to go on", async () => {
    let calls = 0;
    const endless = async (after: string): Promise<FundsPage> => {
      calls++;
      return { ids: [], next: id(Number(BigInt(`0x${after}`)) + 500) };
    };
    expect(await readAllPages(endless)).toEqual({ ids: [], truncated: true, nextCursor: id(100_000) });
    expect(calls).toBe(MAX_FUNDS_PAGES);
    expect(MAX_FUNDS_PAGES * 500).toBe(100_000);
  });

  it("goes on right behind the cursor of a walk that was cut short, without a gap or a second look", async () => {
    const pages = {
      [FIRST_CURSOR]: { ids: [id(3)], next: id(500) },
      [id(500)]: { ids: [], next: id(1_000) },
      [id(1_000)]: { ids: [id(1_200)], next: id(1_500) },
      [id(1_500)]: { ids: [id(1_501)], next: null },
    };
    const { asked, read } = script(pages);
    const first = await readAllPages(read, undefined, 2);
    expect(first).toEqual({ ids: [id(3)], truncated: true, nextCursor: id(1_000) });
    const second = await readAllPages(read, `0x${first.nextCursor!.toUpperCase()}`, 2);
    expect(second).toEqual({ ids: [id(1_200), id(1_501)], truncated: false, nextCursor: null });
    expect(asked).toEqual(Object.keys(pages));
  });

  it.each(["", "00", "zz".repeat(32)])("refuses to go on from %j", async (start) => {
    const { asked, read } = script({});
    await expect(readAllPages(read, start)).rejects.toThrow(/page cursor must be 64 hex/);
    expect(asked).toEqual([]);
  });

  it.each([
    ["stands still", id(500)],
    ["goes back", id(499)],
  ])("refuses a cursor that %s instead of looping", async (_, next) => {
    const { read } = script({ [FIRST_CURSOR]: { ids: [], next: id(500) }, [id(500)]: { ids: [], next } });
    await expect(readAllPages(read)).rejects.toThrow(/move forward/);
  });

  it("fails as a whole when one page can't be read, so a short list never looks complete", async () => {
    const { read } = script({ [FIRST_CURSOR]: { ids: [id(1)], next: id(500) } });
    await expect(readAllPages(read)).rejects.toThrow(/nobody should ask/);
  });

  it.each([[null], [[]], [{}], [{ ids: [] }], [{ ids: null, next: null }], [{ ids: [[1, 2]], next: null }], [{ ids: [], next: "00" }]])(
    "refuses %j as a page",
    (raw) => {
      expect(() => decodeFundsPage(raw)).toThrow();
    }
  );
});

describe("through the real Phase 1 driver", () => {
  /** 1,730 records. White holds four of them, far apart, so most pages come back empty. */
  const mine = [id(3), id(900), id(1_001), id(1_730)];
  const other: MatchRecord = record({ white: OUTSIDER });
  const matches = Object.fromEntries(
    Array.from({ length: 1_730 }, (_, i) => [id(i + 1), mine.includes(id(i + 1)) ? record() : other])
  );
  const chain = (): FakeChain => ({
    chainId: 2,
    height: 1_000,
    escrows: { [CONTRACT]: { driver: "phase1", status: STATUS, matches, pageSize: 100 } },
    requests: [],
  });
  const calls = (c: FakeChain, fnName: string): number => c.requests.filter((url) => url.pathname.endsWith(`/${fnName}`)).length;

  it("finds every match across 18 pages, most of them empty", async () => {
    const world = chain();
    const client = openEscrow({
      entry: { ...ENTRY, driverSha256: sha256Hex(DRIVERS.phase1) },
      nodeUrl: "https://node.example",
      wallet: fakeWallet().wallet,
      fetch: await chainFetch(world),
    });
    expect(await client.matchesWithFunds(WHITE)).toEqual({ ids: mine, truncated: false, nextCursor: null });
    expect(calls(world, "matches_with_funds_page")).toBe(18);
    expect(calls(world, "matches_with_funds")).toBe(0);
    expect((await client.matchesWithFunds(BLACK)).ids).toHaveLength(1_730);
  });

  it("goes on past the page cap from the cursor it was given", async () => {
    const world = chain();
    world.escrows[CONTRACT]!.pageSize = 5;
    const client = openEscrow({
      entry: { ...ENTRY, driverSha256: sha256Hex(DRIVERS.phase1) },
      nodeUrl: "https://node.example",
      wallet: fakeWallet().wallet,
      fetch: await chainFetch(world),
    });
    // 200 pages of five look at the first 1,000 records.
    const first = await loadRecoverable(client, WHITE);
    expect(first).toMatchObject({ truncated: true, nextCursor: id(1_000) });
    expect(first.matches.map((m) => m.matchId)).toEqual([id(3), id(900)]);
    const rest = await loadRecoverable(client, WHITE, first.nextCursor!);
    expect(rest).toMatchObject({ truncated: false, nextCursor: null });
    expect([...first.matches, ...rest.matches].map((m) => m.matchId)).toEqual(mine);
  });

  it("uses the unpaged read on the Phase 0 contract, and warns when it returns a full list", async () => {
    const world = chain();
    world.escrows[CONTRACT]!.driver = "phase0";
    const client = openEscrow({
      entry: { ...OLD_ENTRY, driverSha256: sha256Hex(DRIVERS.phase0) },
      nodeUrl: "https://node.example",
      wallet: fakeWallet().wallet,
      fetch: await chainFetch(world),
    });
    expect(await client.matchesWithFunds(WHITE)).toEqual({ ids: mine, truncated: false, nextCursor: null });
    // This contract has no cursor, so nothing may pretend that the rest is one click away.
    expect(await client.matchesWithFunds(BLACK)).toMatchObject({ truncated: true, nextCursor: null });
    await expect(client.matchesWithFunds(BLACK, id(500))).rejects.toThrow(/can't load more matches/);
    expect(calls(world, "matches_with_funds_page")).toBe(0);
  });
});
