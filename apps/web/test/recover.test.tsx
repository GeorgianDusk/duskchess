// @vitest-environment jsdom
/** §2.9: every escrow ever deployed, every match in it, and no server anywhere. */
import { buildRegistry, DEFAULT_NODE_URL, MAX_FUNDS_PAGES, PHASE0_CONTRACT_ID } from "@duskchess/escrow-client";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chainFetch, ORIGIN, type FakeChain } from "../../../packages/escrow-client/test/chain.ts";
import { BLACK, CONTRACT, CREATED, fakeWallet, GAME_HASH, MATCH_ID, OUTSIDER, record, SALT, STATUS, TX_HASH, WHITE } from "../../../packages/escrow-client/test/fixtures.ts";
import { ChainProvider } from "../src/chain/context";
import { DISCLAIMER } from "../src/components/Frame";
import { RecoverApp } from "../src/RecoverApp";
import { button, cleanUp, click, hasButton, REGISTRY, settle, show, submit, text, type, until } from "./render";

afterEach(cleanUp);

const id = (n: number): string => n.toString(16).padStart(64, "0");
const P0_STATUS = { ...STATUS, contractId: PHASE0_CONTRACT_ID, maxTotalLockedLux: 20_000_000_000n };
const expired = record({ state: "Expired", resolution: "Expired" });

/** Phase 1 has nine records and looks at two for each page. White's money is in the first, the sixth and the last. */
const world = (change: Partial<FakeChain> = {}): FakeChain => ({
  chainId: 2,
  height: 1_060,
  escrows: {
    [CONTRACT]: {
      driver: "phase1",
      status: STATUS,
      pageSize: 2,
      matches: Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [id(i + 1), [1, 6, 9].includes(i + 1) ? expired : record({ white: OUTSIDER })])
      ),
    },
    [PHASE0_CONTRACT_ID]: { driver: "phase0", status: P0_STATUS, matches: { [MATCH_ID]: record({ state: "Verification" }), [GAME_HASH]: expired } },
  },
  requests: [],
  ...change,
});

type Options = {
  wallet?: ReturnType<typeof fakeWallet>;
  registry?: typeof REGISTRY;
  /** Requests that go out and wait for this before they are answered. */
  hold?: (url: URL) => Promise<void> | undefined;
};

async function open(chain = world(), options: Options = {}) {
  const { wallet = fakeWallet(), registry = REGISTRY, hold } = options;
  const answer = await chainFetch(chain);
  const held: typeof fetch = async (input, init) => {
    await hold?.(new URL(input instanceof Request ? input.url : String(input), ORIGIN));
    return answer(input, init);
  };
  const socket = vi.fn(() => {
    throw new Error("the recovery page must not open a socket");
  });
  vi.stubGlobal("WebSocket", socket);
  await show(
    <ChainProvider overrides={{ wallet: wallet.wallet, registry, fetch: held }}>
      <RecoverApp />
    </ChainProvider>
  );
  return { chain, sent: wallet.sent, socket };
}
const section = (label: string): HTMLElement => document.querySelector<HTMLElement>(`section[aria-label="${label}"]`)!;
const cards = (label: string): HTMLElement[] => [...(section(label)?.querySelectorAll<HTMLElement>(".recover-card") ?? [])];
/** The page asks the node again as soon as someone comes back to it. */
const pollNow = (): Promise<void> => act(async () => void document.dispatchEvent(new Event("visibilitychange")));
const calls = (chain: FakeChain, contract: string, fn: string): number =>
  chain.requests.filter((url) => url.pathname === `/on/contracts:${contract}/${fn}`).length;

describe("two contracts at once", () => {
  it("lists every match in both, following the pages of the new one", async () => {
    const { chain, socket } = await open();
    await until(() => cards("Phase 1 escrow").length === 3 && cards("Phase 0 escrow").length === 2);
    expect(calls(chain, CONTRACT, "matches_with_funds_page")).toBeGreaterThanOrEqual(5);
    expect(calls(chain, CONTRACT, "matches_with_funds")).toBe(0);
    expect(calls(chain, PHASE0_CONTRACT_ID, "matches_with_funds_page")).toBe(0);
    expect(calls(chain, PHASE0_CONTRACT_ID, "matches_with_funds")).toBeGreaterThan(0);
    // Its own files and the node. Nothing else, ever.
    expect(new Set(chain.requests.map((url) => url.origin))).toEqual(new Set([ORIGIN, DEFAULT_NODE_URL]));
    expect(new Set(chain.requests.filter((url) => url.origin === ORIGIN).map((url) => url.pathname))).toEqual(
      new Set(["/drivers/chess_escrow_p1_driver.wasm", "/drivers/chess_escrow_p0_driver.wasm"])
    );
    expect(socket).not.toHaveBeenCalled();
  });

  it("sends each call to the contract that holds the match", async () => {
    const { sent } = await open();
    await until(() => cards("Phase 0 escrow").length === 2);
    const [verification, finished] = [MATCH_ID, GAME_HASH].map((matchId) => cards("Phase 0 escrow").find((c) => c.innerHTML.includes(matchId))!);
    expect(text(verification)).toContain("Expire, then claim");
    expect(text(finished)).toContain("Claim 1 DUSK");
    await click(button("Claim", finished));
    await until(() => sent.length === 1);
    expect(sent[0]).toMatchObject({
      expected: { chainId: "dusk:2", account: WHITE },
      params: { fnName: "claim", fnArgs: `0x${GAME_HASH}`, contractId: `0x${PHASE0_CONTRACT_ID}`, privacy: "public" },
    });
  });

  it("writes the command for the right contract, with the full gas limit", async () => {
    await open();
    await until(() => cards("Phase 1 escrow").length === 3);
    expect(text(cards("Phase 1 escrow")[0]!)).toContain(
      `rusk-wallet --network testnet contract-call --address ${WHITE} --contract-id ${CONTRACT} --fn-name claim --fn-args ${id(1)} --gas-limit 30000000`
    );
    expect(text(section("Phase 0 escrow"))).toContain(
      `--contract-id ${PHASE0_CONTRACT_ID} --fn-name expire --fn-args ${MATCH_ID} --gas-limit 30000000`
    );
  });

  it("shows one contract even when the other can't be read", async () => {
    const chain = world();
    delete chain.escrows[CONTRACT];
    await open(chain);
    await until(() => cards("Phase 0 escrow").length === 2 && text(section("Phase 1 escrow")).includes("Couldn't read this contract"));
    expect(text(section("Phase 1 escrow"))).toContain("This doesn't mean that nothing is there.");
  });

  it.each(["from the start", "later"])("keeps Phase 0 usable when only the new contract's get_status fails, %s", async (when) => {
    const chain = world();
    const p1 = chain.escrows[CONTRACT]!;
    p1.statusDown = when === "from the start";
    const { sent } = await open(chain);
    await until(() => cards("Phase 0 escrow").length === 2 && text().includes("block 1060"));
    if (when === "later") await until(() => cards("Phase 1 escrow").length === 3);
    p1.statusDown = true;
    chain.height = 1_061;
    await pollNow();
    // The node is still followed: the new block arrives, and so does the failure of the one contract.
    await until(() => text().includes("block 1061"));
    await until(() => text(section("Phase 1 escrow")).includes(when === "later" ? "These records couldn't be refreshed" : "Couldn't read this contract"));
    await settle();
    expect(text()).not.toContain("The chain can't be read right now");
    const phase0 = section("Phase 0 escrow");
    expect(text(phase0)).not.toContain("couldn't be refreshed");
    expect(button("Expire match", phase0).disabled).toBe(false);
    expect(text(phase0)).toContain(`--contract-id ${PHASE0_CONTRACT_ID} --fn-name expire --fn-args ${MATCH_ID}`);
    expect(text(phase0)).toContain(`--contract-id ${PHASE0_CONTRACT_ID} --fn-name claim --fn-args ${GAME_HASH}`);
    await click(button("Claim", cards("Phase 0 escrow").find((card) => card.innerHTML.includes(GAME_HASH))));
    await until(() => sent.length === 1);
    expect(sent[0]?.params).toMatchObject({ fnName: "claim", contractId: `0x${PHASE0_CONTRACT_ID}` });
  });

  it("still turns Phase 0 off when the node itself fails", async () => {
    const { chain } = await open();
    await until(() => cards("Phase 0 escrow").length === 2);
    chain.chainId = 1;
    await pollNow();
    await until(() => text(section("Phase 0 escrow")).includes("These records couldn't be refreshed"));
    expect(text()).toContain("The chain can't be read right now");
    expect(button("Expire match", section("Phase 0 escrow")).disabled).toBe(true);
    expect(text(section("Phase 0 escrow"))).not.toContain("rusk-wallet --network");
  });

  it("doesn't call a list empty when it couldn't be read to the end", async () => {
    const chain = world();
    const p1 = chain.escrows[CONTRACT]!;
    p1.pageSize = 1;
    const others = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [id(i + 1), record({ white: OUTSIDER })]));
    p1.matches = others(MAX_FUNDS_PAGES + 1);
    await open(chain);
    await until(() => text(section("Phase 1 escrow")).includes("This list may be incomplete"));
    expect(cards("Phase 1 escrow")).toHaveLength(0);
    expect(text(section("Phase 1 escrow"))).not.toContain("No match here holds DUSK");
    // The same contract, read to the end, may say so.
    p1.matches = others(2);
    await click(button("Find my matches"));
    await until(() => text(section("Phase 1 escrow")).includes("No match here holds DUSK for this account."));
    expect(text(section("Phase 1 escrow"))).not.toContain("This list may be incomplete");
  });

  it("goes on where the first search stopped, as often as someone asks", async () => {
    const chain = world();
    const p1 = chain.escrows[CONTRACT]!;
    p1.pageSize = 1;
    // One search looks at 200 records here. White's money is in the first and right behind that border.
    const matches = (mine: readonly number[], count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [id(i + 1), mine.includes(i + 1) ? expired : record({ white: OUTSIDER })]));
    p1.matches = matches([1, MAX_FUNDS_PAGES + 1], MAX_FUNDS_PAGES + 2);
    await open(chain);
    const phase1 = section("Phase 1 escrow");
    await until(() => hasButton("Load more matches"));
    expect(cards("Phase 1 escrow")).toHaveLength(1);
    expect(text(phase1)).toContain("This list may be incomplete");
    await click(button("Load more matches"));
    await until(() => cards("Phase 1 escrow").length === 2);
    // Both can be acted on, and nothing is said to be missing any more.
    expect(cards("Phase 1 escrow").map((card) => button("Claim", card).disabled)).toEqual([false, false]);
    expect(text(phase1)).toContain(`--fn-name claim --fn-args ${id(MAX_FUNDS_PAGES + 1)}`);
    expect(text(phase1)).not.toContain("This list may be incomplete");
    expect(hasButton("Load more matches")).toBe(false);
    expect(document.activeElement).toBe(phase1.querySelector('[role="group"]'));

    // The second search is as fresh as the first one: it follows the chain too.
    p1.matches = matches([1], MAX_FUNDS_PAGES + 2);
    chain.height = 1_061;
    await pollNow();
    await until(() => text(phase1).includes("That was all. No more matches here hold DUSK for this account."));
    expect(cards("Phase 1 escrow")).toHaveLength(1);
  });

  it("offers no way on for the old contract's list, which has none", async () => {
    await open();
    await until(() => cards("Phase 0 escrow").length === 2);
    expect(hasButton("Load more matches")).toBe(false);
  });

  it("shows each contract's own live cap", async () => {
    await open();
    await until(() => text(document.querySelector(".contracts")).includes("of 100 DUSK"));
    await until(() => text(document.querySelector(".contracts")).includes("of 20 DUSK"));
    expect(document.querySelector(".contracts")?.innerHTML).toContain(PHASE0_CONTRACT_ID);
    expect(document.querySelector(".contracts")?.innerHTML).toContain(CONTRACT);
  });

  it("says that a contract has no cap instead of a cap of nothing", async () => {
    const chain = world();
    chain.escrows[CONTRACT]!.status = { ...STATUS, maxStakeLux: 0n, maxTotalLockedLux: 0n };
    await open(chain);
    const held = (): string[] => [...document.querySelectorAll(".contracts dd.num")].map((dd) => text(dd));
    await until(() => held().length === 2);
    expect(held()).toEqual(["2 DUSK (no cap)", "2 DUSK of 20 DUSK"]);
  });

  it("still lists Phase 0 when the build has no Phase 1 contract", async () => {
    await open(world(), { registry: buildRegistry({ driverBase: "/drivers/", phase1ContractId: undefined }) });
    await until(() => cards("Phase 0 escrow").length === 2);
    expect(section("Phase 1 escrow")).toBeNull();
    expect(text()).toContain("No Phase 1 escrow in this build");
  });
});

/** Asks for one match by its ID, and returns the part of the page with the answer. */
async function lookUpId(value: string): Promise<HTMLElement> {
  const form = [...document.querySelectorAll("form")].find((f) => text(f).startsWith("Match ID"))!;
  await type(form.querySelector("input")!, value);
  await submit(form);
  return form.parentElement!;
}

describe("one match ID while the new contract hangs", () => {
  const NOWHERE = "No Dusk.Chess escrow has a match with this ID.";
  /** Phase 1 takes the request for a match and answers only once released, if ever. */
  const hanging = () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const asked: string[] = [];
    const hold = (url: URL): Promise<void> | undefined => {
      if (url.pathname !== `/on/contracts:${CONTRACT}/get_match`) return undefined;
      asked.push(url.pathname);
      return gate;
    };
    return { hold, asked, release: () => release() };
  };

  it("shows the Phase 0 match at once, with its button and commands", async () => {
    const { hold, asked } = hanging();
    const { sent } = await open(world(), { hold });
    const area = await lookUpId(MATCH_ID);
    await until(() => area.querySelectorAll(".recover-card").length === 1);
    expect(asked.length).toBeGreaterThan(0);
    expect(text(area)).toContain("Reading the Phase 1 escrow…");
    expect(text(area)).toContain(`--contract-id ${PHASE0_CONTRACT_ID} --fn-name expire --fn-args ${MATCH_ID} --gas-limit 30000000`);
    expect(text(area)).toContain(`--contract-id ${PHASE0_CONTRACT_ID} --fn-name claim --fn-args ${MATCH_ID} --gas-limit 30000000`);
    expect(button("Expire match", area).disabled).toBe(false);
    await click(button("Expire match", area));
    await until(() => sent.length === 1);
    expect(sent[0]?.params).toMatchObject({ fnName: "expire", fnArgs: `0x${MATCH_ID}`, contractId: `0x${PHASE0_CONTRACT_ID}` });
  });

  it("says that no contract has the match only after every one has answered", async () => {
    const { hold, release } = hanging();
    await open(world(), { hold });
    const area = await lookUpId(SALT);
    await until(() => text(area).includes("Reading the Phase 1 escrow…") && !text(area).includes("Reading the Phase 0 escrow…"));
    await settle();
    expect(text(area)).not.toContain(NOWHERE);
    release();
    await until(() => text(area).includes(NOWHERE));
  });

  it("doesn't say so when one contract couldn't be read, and gives its commands instead", async () => {
    const chain = world();
    delete chain.escrows[CONTRACT];
    await open(chain);
    const area = await lookUpId(SALT);
    await until(() => text(area).includes("Couldn't read the Phase 1 escrow") && !text(area).includes("Reading the"));
    expect(text(area)).toContain(`--contract-id ${CONTRACT} --fn-name expire --fn-args ${SALT}`);
    expect(text(area)).not.toContain(NOWHERE);
  });
});

describe("without a wallet", () => {
  const noWallet = () => {
    const wallet = fakeWallet({ account: OUTSIDER });
    return wallet;
  };

  it("looks up any pasted account", async () => {
    await open(world(), { wallet: noWallet() });
    const input = document.querySelector<HTMLInputElement>("main form input")!;
    await type(input, "not an account");
    await submit(input.closest("form"));
    expect(text()).toContain("The account must be a public Dusk account.");
    await type(input, BLACK);
    await submit(input.closest("form"));
    await until(() => cards("Phase 0 escrow").length === 2);
    // Someone else is connected, so the payout goes to its owner with claim_for.
    expect(text(section("Phase 0 escrow"))).toContain("--fn-name claim_for");
  });

  it("finds one match by its ID in whichever contract has it", async () => {
    await open();
    const area = await lookUpId(id(6));
    await until(() => area.querySelectorAll(".recover-card").length === 1);
    expect(text(area)).toContain(`--contract-id ${CONTRACT}`);
    await lookUpId(`https://old.example/#/m/${MATCH_ID}`);
    await until(() => text(area).includes(`--contract-id ${PHASE0_CONTRACT_ID}`));
    await lookUpId(SALT);
    await until(() => text(area).includes("No Dusk.Chess escrow has a match with this ID."));
  });
});

describe("another node", () => {
  const use = async (url: string) => {
    const form = [...document.querySelectorAll("form")].find((f) => text(f).startsWith("Dusk node"))!;
    await type(form.querySelector("input")!, url);
    await submit(form);
  };

  it("is used once it answers on dusk:2", async () => {
    const { chain } = await open();
    await until(() => cards("Phase 1 escrow").length === 3);
    await use("https://other-node.example");
    await until(() => chain.requests.some((url) => url.origin === "https://other-node.example" && url.pathname.includes("/on/contracts:")));
  });

  it("is refused on another chain", async () => {
    const { chain } = await open();
    await until(() => cards("Phase 1 escrow").length === 3);
    chain.chainId = 1;
    await use("https://mainnet-node.example");
    await until(() => text().includes("DuskChess only works on dusk:2"));
    expect(document.querySelector<HTMLInputElement>("aside input")?.getAttribute("aria-invalid")).toBe("true");
  });
});

it("hides buttons and commands as soon as the records may be old", async () => {
  const { chain } = await open(world({ escrows: { [CONTRACT]: { driver: "phase1", status: STATUS, matches: { [MATCH_ID]: record(CREATED) } } } }), {
    registry: { ...REGISTRY, contracts: REGISTRY.contracts.slice(0, 1) },
  });
  await until(() => text(section("Phase 1 escrow")).includes("--fn-name cancel_match"));
  chain.contractDown = true;
  await click(button("Find my matches"));
  await until(() => text().includes("These records couldn't be refreshed"));
  expect(text(section("Phase 1 escrow"))).not.toContain("rusk-wallet --network");
  expect(button("Cancel match").disabled).toBe(true);
});

it("acts on no record from a later block than the chain's, and turns itself back on once it was read again", async () => {
  let release = (): void => {};
  let gate: Promise<void> | undefined;
  const { chain } = await open(world(), { hold: (url) => (url.pathname.includes("/on/contracts:") && url.pathname.includes("matches_with_funds") ? gate : undefined) });
  await until(() => cards("Phase 0 escrow").length === 2 && text().includes("block 1060"));
  gate = new Promise((resolve) => (release = resolve));
  // Another node behind the same address, or a block that was taken back.
  chain.height = 1_055;
  await pollNow();
  await until(() => text().includes("block 1055"));
  const phase0 = section("Phase 0 escrow");
  await until(() => text(phase0).includes("Waiting for the latest block…"));
  expect(button("Claim", phase0).disabled).toBe(true);
  expect(text(phase0)).not.toContain("rusk-wallet --network");
  // It isn't a failure, so it doesn't look like one.
  expect(text(phase0)).not.toContain("couldn't be refreshed");
  release();
  await until(() => !button("Claim", phase0).disabled);
  expect(text(phase0)).not.toContain("Waiting for the latest block…");
});

it("sends nothing else after a timeout until the transaction was checked again or dismissed", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { chain, sent } = await open();
    await until(() => cards("Phase 1 escrow").length === 3 && cards("Phase 0 escrow").length === 2);
    const claims = (): boolean[] => cards("Phase 1 escrow").map((card) => button("Claim", card).disabled);
    const claim = async (): Promise<void> => {
      const before = sent.length;
      await click(button("Claim", cards("Phase 1 escrow")[0]));
      await until(() => sent.length === before + 1);
      await until(() => text(document.querySelector(".tx")).includes("Waiting for a block."));
      // Longer than the five minutes that a transaction is followed for.
      vi.setSystemTime(Date.now() + 301_000);
      await until(() => text(document.querySelector(".tx")).includes("Still waiting"), "it times out");
    };
    await claim();
    expect(claims()).toEqual([true, true, true]);
    await click(button("Check the chain again"));
    await settle();
    expect(text(document.querySelector(".tx"))).toContain("Still waiting");
    expect(claims()).toEqual([true, true, true]);

    // It lands after all.
    const p1 = chain.escrows[CONTRACT]!;
    p1.matches[id(1)] = record({ state: "Expired", resolution: "Expired", white_lux: 0 });
    chain.receipts = { [TX_HASH]: { blockHeight: 1_060, err: null, callData: { contractId: CONTRACT, fnName: "claim", data: id(1) } } };
    chain.finalized = 1_060;
    await click(button("Check the chain again"));
    await until(() => text(document.querySelector(".tx .badge")) === "Final");
    await until(() => claims().join() === "false,false");
    expect(sent).toHaveLength(1);

    // Someone who knows better can still clear it by hand.
    chain.receipts = {};
    await click(button("Dismiss"));
    await claim();
    expect(claims()).toEqual([true, true]);
    await click(button("Dismiss"));
    expect(claims()).toEqual([false, false]);
    expect(document.querySelector(".tx")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("has the notice, the paused badge and links that work on any host", async () => {
  const chain = world();
  chain.escrows[CONTRACT]!.status = { ...STATUS, paused: true };
  await open(chain);
  await until(() => document.querySelector("header .paused"));
  expect(document.querySelector("footer p")?.textContent).toBe(DISCLAIMER);
  expect(document.querySelector("dusk-connect-button")?.getAttribute("theme")).toBe("dark");
  expect([...document.querySelectorAll("header a, footer a")].map((a) => a.getAttribute("href"))).toEqual(["#/recover", "licences.txt", "#/recover"]);
});
