// @vitest-environment jsdom
/** §2.9: every escrow ever deployed, every match in it, and no server anywhere. */
import { createDuskWallet } from "@dusk-network/connect";
import { buildRegistry, DEFAULT_NODE_URL, MAX_FUNDS_PAGES, PHASE0_CONTRACT_ID } from "@duskchess/escrow-client";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ORIGIN, type FakeChain } from "../../../packages/escrow-client/test/chain.ts";
import { BLACK, CONTRACT, CREATED, fakeWallet, GAME_HASH, MATCH_ID, OUTSIDER, record, SALT, STATUS, TX_HASH, WHITE } from "../../../packages/escrow-client/test/fixtures.ts";
import { ChainProvider } from "../src/chain/context";
import { DISCLAIMER } from "../src/components/Frame";
import { RecoverApp } from "../src/RecoverApp";
import { button, cleanUp, click, hasButton, heldFetch, pollNow, REGISTRY, settle, show, submit, text, type, until, type Hold } from "./render";

afterEach(cleanUp);

/** What the two lists are called, new contract first. */
const [CURRENT, OLDER] = REGISTRY.contracts.map(({ label }) => label) as [string, string];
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
  hold?: Hold;
};

async function open(chain = world(), options: Options = {}) {
  const { wallet = fakeWallet(), registry = REGISTRY, hold } = options;
  const held = await heldFetch(chain, hold);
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
const calls = (chain: FakeChain, contract: string, fn: string): number =>
  chain.requests.filter((url) => url.pathname === `/on/contracts:${contract}/${fn}`).length;

describe("two contracts at once", () => {
  it("lists every match in both, following the pages of the new one", async () => {
    const { chain, socket } = await open();
    await until(() => cards(CURRENT).length === 3 && cards(OLDER).length === 2);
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
    await until(() => cards(OLDER).length === 2);
    const [verification, finished] = [MATCH_ID, GAME_HASH].map((matchId) => cards(OLDER).find((c) => c.innerHTML.includes(matchId))!);
    expect(text(verification)).toContain("Close match");
    expect(text(finished)).toContain("Claim 1 $DUSK");
    await click(button("Claim", finished));
    await until(() => sent.length === 1);
    expect(sent[0]).toMatchObject({
      expected: { chainId: "dusk:2", account: WHITE },
      params: { fnName: "claim", fnArgs: `0x${GAME_HASH}`, contractId: `0x${PHASE0_CONTRACT_ID}`, privacy: "public" },
    });
  });

  it("writes the command for the right contract, with the full gas limit", async () => {
    await open();
    await until(() => cards(CURRENT).length === 3);
    expect(text(cards(CURRENT)[0]!)).toContain(
      `rusk-wallet --network testnet contract-call --address ${WHITE} --contract-id ${CONTRACT} --fn-name claim --fn-args ${id(1)} --gas-limit 30000000`
    );
    expect(text(section(OLDER))).toContain(
      `--contract-id ${PHASE0_CONTRACT_ID} --fn-name expire --fn-args ${MATCH_ID} --gas-limit 30000000`
    );
  });

  it("shows one contract even when the other can't be read", async () => {
    const chain = world();
    delete chain.escrows[CONTRACT];
    await open(chain);
    await until(() => cards(OLDER).length === 2 && text(section(CURRENT)).includes("Couldn't load these matches."));
    expect(text(section(CURRENT))).toContain("You may still have $DUSK to claim. Try again.");
    // What went wrong in detail is for whoever opens the drawer.
    expect(text(section(CURRENT))).not.toMatch(/contract/i);
    await until(() => text(document.querySelector(".advanced .contracts .error-text")).startsWith("Couldn't read the contract"));
  });

  it.each(["from the start", "later"])("keeps Phase 0 usable when only the new contract's get_status fails, %s", async (when) => {
    const chain = world();
    const p1 = chain.escrows[CONTRACT]!;
    p1.statusDown = when === "from the start";
    const { sent } = await open(chain);
    await until(() => cards(OLDER).length === 2 && text().includes("block 1060"));
    if (when === "later") await until(() => cards(CURRENT).length === 3);
    p1.statusDown = true;
    chain.height = 1_061;
    await pollNow();
    // The node is still followed: the new block arrives, and so does the failure of the one contract.
    await until(() => text().includes("block 1061"));
    await until(() => text(section(CURRENT)).includes(when === "later" ? "This list may be out of date." : "Couldn't load these matches."));
    await settle();
    expect(text()).not.toContain("Can't check your matches right now.");
    const phase0 = section(OLDER);
    expect(text(phase0)).not.toContain("out of date");
    expect(button("Close match", phase0).disabled).toBe(false);
    expect(text(phase0)).toContain(`--contract-id ${PHASE0_CONTRACT_ID} --fn-name expire --fn-args ${MATCH_ID}`);
    expect(text(phase0)).toContain(`--contract-id ${PHASE0_CONTRACT_ID} --fn-name claim --fn-args ${GAME_HASH}`);
    await click(button("Claim", cards(OLDER).find((card) => card.innerHTML.includes(GAME_HASH))));
    await until(() => sent.length === 1);
    expect(sent[0]?.params).toMatchObject({ fnName: "claim", contractId: `0x${PHASE0_CONTRACT_ID}` });
  });

  it("still turns Phase 0 off when the node itself fails", async () => {
    const { chain } = await open();
    await until(() => cards(OLDER).length === 2);
    chain.chainId = 1;
    await pollNow();
    await until(() => text(section(OLDER)).includes("This list may be out of date.Refresh before you claim."));
    expect(text()).toContain("Can't check your matches right now.Try again in a minute, or switch connection under Advanced.");
    expect(text(document.querySelector(".advanced"))).toContain("Not connected. ");
    expect(button("Close match", section(OLDER)).disabled).toBe(true);
    expect(text(section(OLDER))).not.toContain("rusk-wallet --network");
  });

  it("doesn't call a list empty when it couldn't be read to the end", async () => {
    const chain = world();
    const p1 = chain.escrows[CONTRACT]!;
    p1.pageSize = 1;
    const others = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [id(i + 1), record({ white: OUTSIDER })]));
    p1.matches = others(MAX_FUNDS_PAGES + 1);
    await open(chain);
    await until(() => text(section(CURRENT)).includes("There may be more matches."));
    expect(cards(CURRENT)).toHaveLength(0);
    expect(text(section(CURRENT))).not.toContain("Nothing to claim");
    // The same contract, read to the end, may say so.
    p1.matches = others(2);
    await click(button("Find my matches"));
    await until(() => text(section(CURRENT)).includes("Nothing to claim for this wallet."));
    expect(text(section(CURRENT))).not.toContain("There may be more matches.");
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
    const phase1 = section(CURRENT);
    await until(() => hasButton("Load more matches"));
    expect(cards(CURRENT)).toHaveLength(1);
    expect(text(phase1)).toContain("There may be more matches.");
    await click(button("Load more matches"));
    await until(() => cards(CURRENT).length === 2);
    // Both can be acted on, and nothing is said to be missing any more.
    expect(cards(CURRENT).map((card) => button("Claim", card).disabled)).toEqual([false, false]);
    expect(text(phase1)).toContain(`--fn-name claim --fn-args ${id(MAX_FUNDS_PAGES + 1)}`);
    expect(text(phase1)).not.toContain("There may be more matches.");
    expect(hasButton("Load more matches")).toBe(false);
    expect(document.activeElement).toBe(phase1.querySelector('[role="group"]'));

    // The second search is as fresh as the first one: it follows the chain too.
    p1.matches = matches([1], MAX_FUNDS_PAGES + 2);
    chain.height = 1_061;
    await pollNow();
    await until(() => text(phase1).includes("That's all. Nothing more to claim for this wallet."));
    expect(cards(CURRENT)).toHaveLength(1);
  });

  it("offers no way on for the old contract's list, which has none", async () => {
    await open();
    await until(() => cards(OLDER).length === 2);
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
    await until(() => cards(OLDER).length === 2);
    expect(section(CURRENT)).toBeNull();
    expect(text(document.querySelector(".advanced"))).toContain("Current matches aren't available on this page");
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
  const NOWHERE = "No match with this ID. Check it and try again.";
  const CHECKING = "Checking your matches…";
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
    expect(text(area)).toContain(CHECKING);
    expect(text(area)).toContain(`--contract-id ${PHASE0_CONTRACT_ID} --fn-name expire --fn-args ${MATCH_ID} --gas-limit 30000000`);
    expect(text(area)).toContain(`--contract-id ${PHASE0_CONTRACT_ID} --fn-name claim --fn-args ${MATCH_ID} --gas-limit 30000000`);
    expect(button("Close match", area).disabled).toBe(false);
    await click(button("Close match", area));
    await until(() => sent.length === 1);
    expect(sent[0]?.params).toMatchObject({ fnName: "expire", fnArgs: `0x${MATCH_ID}`, contractId: `0x${PHASE0_CONTRACT_ID}` });
  });

  it("says that no contract has the match only after every one has answered", async () => {
    const { hold, release } = hanging();
    const { chain } = await open(world(), { hold });
    const area = await lookUpId(SALT);
    await until(() => calls(chain, PHASE0_CONTRACT_ID, "get_match") > 0);
    await settle();
    expect(text(area)).toContain(CHECKING);
    expect(text(area)).not.toContain(NOWHERE);
    release();
    await until(() => text(area).includes(NOWHERE));
    expect(text(area)).not.toContain(CHECKING);
  });

  it("doesn't say so when one contract couldn't be read, and gives its commands instead", async () => {
    const chain = world();
    delete chain.escrows[CONTRACT];
    await open(chain);
    const area = await lookUpId(SALT);
    await until(() => text(area).includes(`Couldn't check ${CURRENT.toLowerCase()}.`) && !text(area).includes(CHECKING));
    expect(text(area)).toContain(`--contract-id ${CONTRACT} --fn-name expire --fn-args ${SALT}`);
    expect(text(area)).not.toContain(NOWHERE);
  });
});

describe("the page for someone who only wants their money back", () => {
  const primary = (): string[] => [...document.querySelectorAll(".recover button.primary")].map(text);

  it("says what it is for and offers the wallet first, then shows that wallet's matches", async () => {
    await open(world(), { wallet: { wallet: createDuskWallet(), sent: [], switchAccount: () => {} } });
    expect(text(document.querySelector("h1"))).toBe("Get your $DUSK back");
    expect(text(document.querySelector("h1 + .lead"))).toBe("If a match stopped early or didn't pay out, claim your entry or prize here.");
    // Right below the words, and besides the one in the header.
    expect(document.querySelector(".lead + dusk-connect-button")?.getAttribute("theme")).toBe("dark");
    expect(document.querySelectorAll("dusk-connect-button")).toHaveLength(2);
    expect(text(document.querySelector(".recover form"))).toBe("Public wallet addressConnect the wallet you played with, or paste its public address.Find my matches");
    // Two main buttons would be one too many.
    expect(primary()).toEqual([]);
    await type(document.querySelector<HTMLInputElement>(".recover form input")!, WHITE);
    expect(primary()).toEqual(["Find my matches"]);
    await cleanUp();

    await open();
    await until(() => cards(CURRENT).length === 3);
    expect(document.querySelectorAll("dusk-connect-button")).toHaveLength(1);
    expect(text(document.querySelector(".recover form .hint"))).toBe("Showing your connected wallet. Paste another address to check that one.");
  });

  it("keeps everything technical in closed drawers", async () => {
    await open();
    await until(() => cards(CURRENT).length === 3 && cards(OLDER).length === 2 && document.querySelectorAll(".contracts dd.num").length === 2);
    const advanced = document.querySelector<HTMLDetailsElement>("details.advanced")!;
    expect([advanced.open, text(advanced.querySelector("summary"))]).toEqual([false, "Advanced"]);
    expect([...advanced.querySelectorAll("h2")].map(text)).toEqual(["Can't find your match?", "Connection", "Contracts"]);
    expect(text(advanced)).toContain("This page works even when Dusk.Chess is offline.");
    expect(text(advanced.querySelector("form .hint"))).toBe("Copy the match ID from the game page. Open Match details, or the Verified or Checked locally button after the game.");
    expect(text(advanced)).toMatch(/Connected · version \S+/);
    // It comes last, after every list.
    expect(advanced.nextElementSibling).toBeNull();
    for (const card of [...cards(CURRENT), ...cards(OLDER)]) {
      const commands = card.querySelector<HTMLDetailsElement>("details.command-line")!;
      expect([commands.open, text(commands.querySelector("summary"))]).toEqual([false, "Use the command line instead"]);
    }
    for (const drawer of document.querySelectorAll("details")) drawer.remove();
    expect(text(document.querySelector("main"))).not.toMatch(/stake|escrow|contract|\bnode\b|server|\bchain|\bgas\b|rusk-wallet|\bexpire|DuskChess|In use|\bOld\b/i);
  });

  it("names where a match is in words for players", async () => {
    await open();
    await until(() => cards(OLDER).length === 2);
    expect([...section(OLDER).querySelectorAll(".recover-card .badge")].map(text).sort()).toEqual(["Checking result", "Closed"]);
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
    expect(text(document.querySelector(".recover form .error-text"))).toMatch(/public Dusk address/);
    await type(input, BLACK);
    await submit(input.closest("form"));
    await until(() => cards(OLDER).length === 2);
    // Someone else is connected, so the payout goes to its owner with claim_for.
    expect(text(section(OLDER))).toContain("--fn-name claim_for");
  });

  it("finds one match by its ID in whichever contract has it", async () => {
    await open();
    const area = await lookUpId(id(6));
    await until(() => area.querySelectorAll(".recover-card").length === 1);
    expect(text(area)).toContain(`--contract-id ${CONTRACT}`);
    await lookUpId(`https://old.example/#/m/${MATCH_ID}`);
    await until(() => text(area).includes(`--contract-id ${PHASE0_CONTRACT_ID}`));
    await lookUpId(SALT);
    await until(() => text(area).includes("No match with this ID. Check it and try again."));
  });
});

describe("another node", () => {
  const nodeForm = () => [...document.querySelectorAll("form")].find((f) => text(f).startsWith("Dusk node"))!;
  const use = async (url: string) => {
    const form = nodeForm();
    await type(form.querySelector("input")!, url);
    await submit(form);
  };

  it("is used once it answers on dusk:2", async () => {
    const { chain } = await open();
    await until(() => cards(CURRENT).length === 3);
    await use("https://other-node.example");
    await until(() => chain.requests.some((url) => url.origin === "https://other-node.example" && url.pathname.includes("/on/contracts:")));
  });

  it("is refused on another chain", async () => {
    const { chain } = await open();
    await until(() => cards(CURRENT).length === 3);
    chain.chainId = 1;
    await use("https://mainnet-node.example");
    await until(() => text().includes("Chess only works on dusk:2"));
    expect(nodeForm().querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
  });
});

it("hides buttons and commands as soon as the records may be old", async () => {
  const { chain } = await open(world({ escrows: { [CONTRACT]: { driver: "phase1", status: STATUS, matches: { [MATCH_ID]: record(CREATED) } } } }), {
    registry: { ...REGISTRY, contracts: REGISTRY.contracts.slice(0, 1) },
  });
  await until(() => text(section(CURRENT)).includes("--fn-name cancel_match"));
  chain.contractDown = true;
  await click(button("Find my matches"));
  await until(() => text().includes("This list may be out of date."));
  expect(text(section(CURRENT))).not.toContain("rusk-wallet --network");
  expect(button("Cancel match").disabled).toBe(true);
});

it("acts on no record from a later block than the chain's, and turns itself back on once it was read again", async () => {
  let release = (): void => {};
  let gate: Promise<void> | undefined;
  const { chain } = await open(world(), { hold: (url) => (url.pathname.endsWith("/get_match") ? gate : undefined) });
  await until(() => cards(OLDER).length === 2 && text().includes("block 1060"));
  gate = new Promise((resolve) => (release = resolve));
  // Another node behind the same address, or a block that was taken back.
  chain.height = 1_055;
  await pollNow();
  await until(() => text().includes("block 1055"));
  const phase0 = section(OLDER);
  await until(() => text(phase0).includes("Updating…"));
  expect(button("Claim", phase0).disabled).toBe(true);
  expect(text(phase0)).not.toContain("rusk-wallet --network");
  // It isn't a failure, so it doesn't look like one.
  expect(text(phase0)).not.toContain("out of date");
  release();
  await until(() => !button("Claim", phase0).disabled);
  expect(text(phase0)).not.toContain("Updating…");
});

describe("a search that takes longer than many blocks", () => {
  /** `world()` has nine matches and looks at two for each page, so one whole search of the new contract takes five pages. */
  const SEARCH = 5;
  /** Only the new contract. Each page of a search waits here while the gate is shut, and is counted either way. */
  const slow = async (chain = world()) => {
    const pages = { asked: 0, gate: undefined as Promise<void> | undefined, open: (): void => {} };
    const shut = (): void => void (pages.gate = new Promise((resolve) => (pages.open = () => ((pages.gate = undefined), resolve()))));
    shut();
    await open(chain, {
      registry: { ...REGISTRY, contracts: REGISTRY.contracts.slice(0, 1) },
      hold: (url) => (url.pathname.endsWith("/matches_with_funds_page") ? (pages.asked++, pages.gate) : undefined),
    });
    await until(() => pages.asked === 1 && text().includes(`block ${chain.height}`));
    return { chain, pages, shut, release: () => act(async () => pages.open()) };
  };
  /** The next blocks, one look at the chain for each. */
  const advance = async (chain: FakeChain, blocks: number): Promise<void> => {
    for (let i = 0; i < blocks; i++) {
      chain.height++;
      await pollNow();
      await until(() => text().includes(`block ${chain.height}`));
    }
    await settle();
  };
  const claimable = (): boolean[] => cards(CURRENT).map((card) => !button("Claim", card).disabled);
  const expectFresh = (count: number): void => {
    expect(claimable()).toEqual(Array.from({ length: count }, () => true));
    expect(text(section(CURRENT))).not.toMatch(/out of date|Updating…|Couldn't/);
    expect(text(cards(CURRENT)[0])).toContain("rusk-wallet --network");
  };

  it("gives a fresh list although ten blocks pass before its end, and no block starts another search", async () => {
    const { chain, pages, release } = await slow();
    await advance(chain, 10);
    expect(text(section(CURRENT))).toContain("Checking your matches…");
    await release();
    await until(() => cards(CURRENT).length === 3);
    expectFresh(3);
    const reads = calls(chain, CONTRACT, "get_match");
    await advance(chain, 10);
    expectFresh(3);
    // Only the three matches were read again, each time together. The other six and the pages were left alone.
    const again = calls(chain, CONTRACT, "get_match") - reads;
    expect([again > 0, again % 3]).toEqual([true, 0]);
    expect(pages.asked).toBe(SEARCH);
  });

  it("keeps the list fresh while it is searched again, and asking once more loses nothing", async () => {
    const { chain, pages, shut, release } = await slow();
    await release();
    await until(() => cards(CURRENT).length === 3);
    await settle();
    expect(pages.asked).toBe(SEARCH);

    shut();
    await click(button("Find my matches"));
    await until(() => pages.asked === SEARCH + 1);
    await advance(chain, 10);
    expectFresh(3);
    for (let i = 0; i < 3; i++) await click(button("Find my matches"));
    await advance(chain, 2);
    expectFresh(3);
    // The one search is still under way. Nobody threw it away or started another beside it.
    expect(pages.asked).toBe(SEARCH + 1);

    chain.escrows[CONTRACT]!.matches[id(10)] = expired;
    await release();
    await until(() => cards(CURRENT).length === 4);
    // It goes on to its end, and one more follows for everyone who asked meanwhile.
    await until(() => pages.asked === 3 * SEARCH);
    await advance(chain, 3);
    expect(pages.asked).toBe(3 * SEARCH);
    expectFresh(4);
  });

  it("drops a match that was paid out at the next block, without a search", async () => {
    const { chain, pages, release } = await slow();
    await release();
    await until(() => cards(CURRENT).length === 3);
    chain.escrows[CONTRACT]!.matches[id(6)] = record({ state: "Claimed", resolution: "Expired", white_lux: 0, black_lux: 0 });
    await advance(chain, 1);
    await until(() => cards(CURRENT).length === 2);
    expect(section(CURRENT).innerHTML).not.toContain(id(6));
    expectFresh(2);
    expect(pages.asked).toBe(SEARCH);
  });

  it("searches once for another address, and not at all for one match ID", async () => {
    const { pages, release } = await slow();
    await release();
    await until(() => cards(CURRENT).length === 3);
    const input = document.querySelector<HTMLInputElement>("main form input")!;
    await type(input, OUTSIDER);
    await submit(input.closest("form"));
    await until(() => cards(CURRENT).length === 6);
    await settle();
    expect(pages.asked).toBe(2 * SEARCH);
    const area = await lookUpId(id(1));
    await until(() => area.querySelectorAll(".recover-card").length === 1);
    await settle();
    expect(pages.asked).toBe(2 * SEARCH);
  });

  it("searches once more when a transaction has ended", async () => {
    const { chain, pages, release } = await slow();
    await release();
    await until(() => cards(CURRENT).length === 3);
    chain.receipts = { [TX_HASH]: { blockHeight: 1_060, err: null, callData: { contractId: CONTRACT, fnName: "claim", data: id(1) } } };
    chain.finalized = 1_060;
    await click(button("Claim", cards(CURRENT)[0]));
    chain.escrows[CONTRACT]!.matches[id(1)] = record({ state: "Claimed", resolution: "Expired", white_lux: 0, black_lux: 0 });
    await until(() => text(document.querySelector(".tx .badge")) === "Done");
    await until(() => pages.asked === 2 * SEARCH && cards(CURRENT).length === 2);
    await settle();
    expect(pages.asked).toBe(2 * SEARCH);
  });

  it("leaves what it found before usable when a new search fails, and Refresh gets it going again", async () => {
    const { chain, pages, release } = await slow();
    await release();
    await until(() => cards(CURRENT).length === 3);
    pages.gate = Promise.reject(new Error("the connection was reset"));
    pages.gate.catch(() => {});
    await click(button("Find my matches"));
    const phase1 = section(CURRENT);
    await until(() => text(phase1).includes("Couldn't look for other matches.You can still claim the ones below. Refresh to look again."));
    await advance(chain, 10);
    expect(claimable()).toEqual([true, true, true]);
    expect(text(phase1)).not.toContain("out of date");
    pages.gate = undefined;
    await click(button("Refresh"));
    await until(() => !text(phase1).includes("Couldn't look for other matches."));
    expectFresh(3);
  });

  it("never calls a list empty after a search that failed", async () => {
    const chain = world();
    chain.escrows[CONTRACT]!.matches = {};
    const { pages, release } = await slow(chain);
    await release();
    await until(() => text(section(CURRENT)).includes("Nothing to claim for this wallet."));
    pages.gate = Promise.reject(new Error("the connection was reset"));
    pages.gate.catch(() => {});
    await click(button("Find my matches"));
    await until(() => text(section(CURRENT)).includes("Couldn't load these matches.You may still have $DUSK to claim. Try again."));
    expect(text(section(CURRENT))).not.toContain("Nothing to claim");
    pages.gate = undefined;
    await click(button("Try again"));
    await until(() => text(section(CURRENT)).includes("Nothing to claim for this wallet."));
  });

  it("hides a stale Nothing to claim message while newly discovered matches load", async () => {
    const chain = world();
    chain.escrows[CONTRACT]!.matches = {};
    let holdRecords: Promise<void> | undefined;
    let releaseRecords = (): void => {};
    await open(chain, { hold: (url) => (url.pathname.endsWith("/get_match") ? holdRecords : undefined) });
    await until(() => text(section(CURRENT)).includes("Nothing to claim for this wallet."));
    chain.escrows[CONTRACT]!.matches[id(1)] = record({ state: "Expired", resolution: "Expired", white_lux: 1_000_000_000 });
    holdRecords = new Promise((resolve) => (releaseRecords = resolve));
    await click(button("Find my matches"));
    await until(() => text(section(CURRENT)).includes("Checking your matches…"));
    expect(text(section(CURRENT))).not.toContain("Nothing to claim for this wallet.");
    await act(async () => releaseRecords());
    await until(() => cards(CURRENT).length === 1);
  });

  it("keeps later pages mounted when rescanning an empty truncated first page fails", async () => {
    const chain = world();
    const other = record({ state: "Expired", resolution: "Expired", white_lux: 0, black_lux: 1_000_000_000 });
    const p1 = chain.escrows[CONTRACT]!;
    p1.matches = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [id(i + 1), other]));
    p1.matches[id(501)] = record({ state: "Expired", resolution: "Expired", white_lux: 1_000_000_000 });
    const { pages, release } = await slow(chain);
    await release();
    await until(() => hasButton("Load more matches"));
    await click(button("Load more matches", section(CURRENT)));
    await until(() => cards(CURRENT).length === 1);
    pages.gate = Promise.reject(new Error("the connection was reset"));
    pages.gate.catch(() => {});
    await click(button("Find my matches"));
    await until(() => text(section(CURRENT)).includes("Couldn't look for other matches."));
    expect(cards(CURRENT)).toHaveLength(1);
    expect(button("Claim", cards(CURRENT)[0]).disabled).toBe(false);
  });
});

it("gets out of an old list with Refresh, even during a long search, and leaves Advanced closed and last", async () => {
  let gate: Promise<void> | undefined;
  const chain = world();
  await open(chain, { hold: (url) => (url.pathname.includes("matches_with_funds") ? gate : undefined) });
  await until(() => cards(CURRENT).length === 3 && cards(OLDER).length === 2);
  const phase1 = section(CURRENT);
  chain.escrows[CONTRACT]!.statusDown = true;
  chain.height = 1_061;
  await pollNow();
  await until(() => text(phase1).includes("This list may be out of date."));
  expect(cards(CURRENT).map((card) => button("Claim", card).disabled)).toEqual([true, true, true]);
  // The contract is back, but a search of it never ends. No new block comes to the rescue either.
  chain.escrows[CONTRACT]!.statusDown = false;
  gate = new Promise(() => {});
  await click(button("Refresh", phase1));
  await until(() => !text(phase1).includes("This list may be out of date."));
  expect(cards(CURRENT).map((card) => button("Claim", card).disabled)).toEqual([false, false, false]);
  expect(text(phase1)).toContain("rusk-wallet --network");
  const advanced = document.querySelector<HTMLDetailsElement>("details.advanced")!;
  expect([advanced.open, advanced.nextElementSibling, text(document.querySelector("h1"))]).toEqual([false, null, "Get your $DUSK back"]);
});

it("is calm about records that got old in the background, because they are being read again", async () => {
  let gate: Promise<void> | undefined;
  let release = (): void => {};
  const { chain } = await open(world(), { hold: (url) => (url.pathname.endsWith("/get_match") ? gate : undefined) });
  await until(() => cards(CURRENT).length === 3 && text().includes("block 1060"));
  gate = new Promise((resolve) => (release = resolve));
  chain.height = 1_200;
  await pollNow();
  await until(() => text(section(CURRENT)).includes("Updating…"));
  expect(text()).not.toContain("out of date");
  expect(button("Claim", cards(CURRENT)[0]).disabled).toBe(true);
  expect(text(section(CURRENT))).not.toContain("rusk-wallet --network");
  await act(async () => release());
  await until(() => !button("Claim", cards(CURRENT)[0]).disabled);
  expect(text(section(CURRENT))).not.toContain("Updating…");
});

it("sends nothing else after a timeout until the transaction was checked again or dismissed", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { chain, sent } = await open();
    await until(() => cards(CURRENT).length === 3 && cards(OLDER).length === 2);
    const claims = (): boolean[] => cards(CURRENT).map((card) => button("Claim", card).disabled);
    const claim = async (): Promise<void> => {
      const before = sent.length;
      await click(button("Claim", cards(CURRENT)[0]));
      await until(() => sent.length === before + 1);
      await until(() => text(document.querySelector(".tx")).includes("This usually takes about 30 seconds."));
      // Longer than the five minutes that a transaction is followed for.
      vi.setSystemTime(Date.now() + 301_000);
      await until(() => text(document.querySelector(".tx")).includes("Still waiting"), "it times out");
    };
    await claim();
    expect(claims()).toEqual([true, true, true]);
    await click(button("Check again"));
    await settle();
    expect(text(document.querySelector(".tx"))).toContain("Still waiting");
    expect(claims()).toEqual([true, true, true]);

    // It lands after all.
    const p1 = chain.escrows[CONTRACT]!;
    p1.matches[id(1)] = record({ state: "Expired", resolution: "Expired", white_lux: 0 });
    chain.receipts = { [TX_HASH]: { blockHeight: 1_060, err: null, callData: { contractId: CONTRACT, fnName: "claim", data: id(1) } } };
    chain.finalized = 1_060;
    await click(button("Check again"));
    await until(() => text(document.querySelector(".tx .badge")) === "Done");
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
