// @vitest-environment jsdom
/** DC-11 and §3.7: what a visitor finds, in every state of the lobby, and on the page behind a shared link. */
import { TIME_CONTROL_NAMES } from "@duskchess/protocol";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STATUS } from "../../../packages/escrow-client/test/fixtures.ts";
import { BLACK, CONTRACT, fakeWallet, WHITE } from "../../../packages/escrow-client/test/fixtures.ts";
import { CODE, FakeServer, invite, live, MATCH, matchView, seek, uuid } from "./fake-server";
import { button, cell, cleanUp, click, countBoards, fakeChain, hasButton, press, pressOn, radio, settle, showApp, submit, tab, text, type, until } from "./render";

afterEach(cleanUp);

const lobby = async (change: Partial<FakeServer["lobby"]> = {}, setup: Parameters<typeof showApp>[0] = {}) => {
  const server = setup.server ?? new FakeServer();
  server.lobby = { ...server.lobby, ...change };
  const shown = await showApp({ ...setup, server });
  await until(() => !text().includes("Connecting…"), "the lobby arrives");
  return shown;
};
const rows = (): string[] => [...document.querySelectorAll(".tables li")].map((li) => text(li));

describe("open tables", () => {
  it("lists them oldest first with what the joiner would get, and joins the one that was clicked", async () => {
    const { server } = await lobby({
      seeks: [seek(9, { side: "white", time: "10+0" }), seek(2, { side: "black", time: "1+0" }), seek(5, { time: "2+1" })],
    });
    expect(rows()).toEqual([
      expect.stringMatching(/^1\+0G2Guest 2Bullet · You play white · Free/),
      expect.stringMatching(/^2\+1G5Guest 5Bullet · Random colours · Free/),
      expect.stringMatching(/^10\+0G9Guest 9Rapid · You play black · Free/),
    ]);
    await click(button("Join Guest 5, 2 minutes each, plus 1 second a move"));
    expect(server.sent("seek.join")).toEqual([{ seekId: uuid(5) }]);
  });

  it("says what a $DUSK table costs in the row, on its button and to a screen reader, before anyone joins", async () => {
    const { server } = await lobby({
      seeks: [seek(5, { kind: "STAKED", stakeLux: "10000000000" }), seek(6, { kind: "STAKED", stakeLux: "1250000000000" }), seek(7)],
      publicStakedEnabled: true,
    });
    const [ten, many, free] = [...document.querySelectorAll(".tables li")];
    expect(text(ten!.querySelector(".badge.accent"))).toBe("10 $DUSK entry");
    expect(text(ten!.querySelector(".who"))).toContain("Blitz · Random colours · 20 $DUSK prize");
    expect(button("Join Guest 5, 3 minutes each, 10 $DUSK entry").textContent).toBe("Join · 10 $DUSK");
    expect(text(many!)).toMatch(/1,250 \$DUSK entry.*2,500 \$DUSK prize.*Join · 1,250 \$DUSK$/);
    expect(free!.querySelector(".badge")).toBeNull();
    expect(button("Join Guest 7, 3 minutes each").textContent).toBe("Join");
    // Without a wallet the click only asks for one, and the entry stays in sight.
    await click(button("Join Guest 5, 3 minutes each, 10 $DUSK entry"));
    expect(text(ten!)).toContain("10 $DUSK entry");
    expect(text(ten!.querySelector(".gate"))).toContain("Needs the Dusk Wallet extension");
    expect(server.sent("seek.join")).toEqual([]);
  });

  it("follows tables as they open, change and close", async () => {
    const { server } = await lobby({ seeks: [seek(1)] });
    await server.push("lobby.seek.upsert", seek(2));
    expect(rows()).toHaveLength(2);
    await server.push("lobby.seek.upsert", seek(2, { version: 2, time: "5+0" }));
    expect(rows()[1]).toMatch(/^5\+0/);
    await server.push("lobby.seek.remove", { seekId: uuid(1), version: 2 });
    expect(rows()).toHaveLength(1);
  });

  it("says plainly that a table is gone", async () => {
    const { server } = await lobby({ seeks: [seek(1)] });
    server.answers["seek.join"] = () => ({ error: "SEEK_GONE" });
    await click(button(/^Join Guest 1/));
    await until(() => text().includes("This table has closed, or someone else sat down first."));
  });

  it("takes both players to the board as soon as the game exists", async () => {
    const { server } = await lobby({ seeks: [seek(1)] });
    await server.push("match.state", matchView());
    await until(() => location.pathname === `/play/${MATCH}` && cell("e2"));
  });
});

describe("nobody is there", () => {
  it("pretends nothing, and offers a board to play with that sends nothing", async () => {
    const { server } = await lobby();
    expect(text()).toContain("No open tables yet. Click Play now to start one and invite a friend.");
    await click(tab("Live games"));
    expect(text()).toContain("No game is being played right now.");
    expect(text()).not.toMatch(/\d+ (?:players|online|games)/i);
    expect(rows()).toEqual([]);
    const before = server.received.length;
    for (const square of ["e2", "e4", "e7", "e5", "g1", "f3"]) await click(cell(square));
    expect(cell("f3").getAttribute("aria-label")).toBe("f3, white knight");
    await settle();
    expect(server.received).toHaveLength(before);
  });

  it("opens a 3+0 casual table of your own through Play now, and shows its link", async () => {
    const { server } = await lobby();
    server.answers["seek.create"] = () => {
      server.lobby.seeks = [seek(1, { code: CODE })];
      return { ack: { seekId: uuid(1), code: CODE } };
    };
    await click(button("Play now"));
    expect(server.sent("seek.create")).toEqual([]);
    await click(button("Open table"));
    await until(() => server.sent("seek.create").length === 1);
    expect(server.sent("seek.create")).toEqual([{ kind: "CASUAL", visibility: "PUBLIC", time: "3+0", side: "random", stakeLux: "0" }]);
    await server.push("lobby.seek.upsert", seek(1, { code: CODE }));
    await until(() => document.querySelector(".my-table"));
    const link = document.querySelector<HTMLInputElement>(".share input")?.value;
    expect(link).toBe(`http://localhost:3000/join/${CODE}`);
    expect(hasButton("Copy link")).toBe(true);
    const post = new URL([...document.querySelectorAll("a")].find((a) => a.textContent === "Post on X")!.href);
    expect([post.origin, post.searchParams.get("url")]).toEqual(["https://x.com", link]);
    expect(post.searchParams.get("text")).toBe("Play me in a 3+0 game on Dusk.Chess!");
    // Your own table has no Join button, and closing it is one click.
    expect(document.querySelectorAll(".tables button")).toHaveLength(0);
    await click(button("Close table"));
    expect(server.sent("seek.cancel")).toEqual([{ seekId: uuid(1) }]);
  });
});

describe("Play now", () => {
  it("opens the table form without auto-joining or opening a table by surprise", async () => {
    const { server } = await lobby({
      seeks: [seek(1, { kind: "STAKED", stakeLux: "1000000000" }), seek(3), seek(2)],
      publicStakedEnabled: true,
    });
    expect(hasButton("Create table")).toBe(false);
    await click(button("Play now"));
    expect(button("Play now").getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector("form.create")).not.toBeNull();
    expect(server.sent("seek.join")).toEqual([]);
    expect(server.sent("seek.create")).toEqual([]);
    await click(button("Play now"));
    expect(button("Play now").getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("form.create")).toBeNull();
  });

  it("offers the five time controls with 3+0 chosen, and sends the one picked", async () => {
    const { server } = await lobby();
    await click(button("Play now"));
    const times = [...document.querySelectorAll<HTMLInputElement>('input[name="time"]')];
    expect(times.map((t) => t.value)).toEqual(["1+0", "2+1", "3+0", "5+0", "10+0"]);
    expect(times.map((t) => t.value)).toEqual(TIME_CONTROL_NAMES);
    expect(times.filter((t) => t.checked).map((t) => t.value)).toEqual(["3+0"]);
    server.answers["seek.create"] = () => ({ error: "SEEK_LIMIT" });
    for (const time of TIME_CONTROL_NAMES) {
      await click(radio(time));
      await click(button("Open table"));
      await until(() => server.sent("seek.create").at(-1)?.time === time && !button("Open table").disabled);
    }
    expect(server.sent("seek.create")).toHaveLength(5);
    expect(text()).toContain("Someone on your network already has a table open.");
  });

  it("hides public staked tables completely while the server has them off", async () => {
    const { server } = await lobby({ publicStakedEnabled: false });
    await click(button("Play now"));
    expect(text(document.querySelector(".create"))).toContain("Casual · Free");
    expect(text(document.querySelector(".create"))).toContain("Play for $DUSK");
    expect(document.body.innerHTML).not.toContain("Open · $DUSK");
    // The server may change its mind while the form is open, both ways.
    await server.push("lobby.snapshot", { ...server.lobby, publicStakedEnabled: true });
    await click(radio("Open · $DUSK"));
    await server.push("lobby.snapshot", { ...server.lobby, publicStakedEnabled: false });
    expect(document.body.innerHTML).not.toContain("Open · $DUSK");
    expect(radio("Play for $DUSK").checked).toBe(true);
  });

  it("asks for a wallet sign-in before a staked table, and then makes it private", async () => {
    const wallet = fakeWallet();
    const { server } = await lobby({}, { wallet });
    server.session = { ...server.session, account: WHITE };
    await server.drop();
    await until(() => server.socket && !button("Play now").disabled);
    await click(button("Play now"));
    await click(radio("Play for $DUSK"));
    expect([...document.querySelectorAll(".create legend")].map((legend) => legend.textContent)).toEqual(["Mode", "Time control", "Your side", "Entry"]);
    await until(() => picks().length === 2, "the contract's limit arrives");
    await click(pick("2"));
    expect(prize()).toBe("Invite a friend · Winner takes 4 $DUSK · Draw refunds both.");
    await click(radio("Black"));
    await click(button("Open table"));
    await until(() => server.sent("seek.create").length === 1);
    expect(server.sent("seek.create")).toEqual([{ kind: "STAKED", visibility: "PRIVATE", time: "3+0", side: "black", stakeLux: "2000000000" }]);
  });
});

const picks = (): string[] => [...document.querySelectorAll(".entry label")].map((label) => text(label));
const pick = (amount: string): HTMLInputElement => document.querySelector<HTMLInputElement>(`.entry input[aria-label="${amount} $DUSK"]`)!;
const picked = (): string[] => [...document.querySelectorAll<HTMLInputElement>(".entry input:checked")].map((input) => input.getAttribute("aria-label")!);
const amount = (): HTMLInputElement => document.querySelector<HTMLInputElement>('.entry input[aria-label="Entry in $DUSK"]')!;
const prize = (): string => text(document.getElementById(amount().getAttribute("aria-describedby")!));

describe("the entry of a $DUSK table", () => {
  const limit = (maxStakeLux: bigint) =>
    fakeChain({ escrows: { [CONTRACT]: { driver: "phase1", status: { ...STATUS, maxStakeLux, maxTotalLockedLux: 0n }, matches: {} } } });
  const open = async (maxStakeLux: bigint, signedIn = true) => {
    const server = new FakeServer();
    if (signedIn) server.session = { ...server.session, account: WHITE };
    const shown = await lobby({ publicStakedEnabled: true }, { server, chain: limit(maxStakeLux), wallet: fakeWallet() });
    await until(() => shown.chain.requests.some((url) => url.pathname.endsWith("/get_status")));
    await settle();
    await click(button("Play now"));
    await click(radio("Play for $DUSK"));
    return shown;
  };

  it("offers four amounts without a limit, and takes any other one", async () => {
    const { server } = await open(0n);
    expect(picks()).toEqual(["10", "20", "50", "100"]);
    expect([amount().value, amount().placeholder, picked()]).toEqual(["", "Custom", ["10 $DUSK"]]);
    await click(pick("50"));
    expect([amount().value, picked(), prize()]).toEqual(["", ["50 $DUSK"], "Invite a friend · Winner takes 100 $DUSK · Draw refunds both."]);
    await type(amount(), "500");
    expect(picked()).toEqual([]);
    expect(amount().parentElement!.classList.contains("chosen")).toBe(true);
    expect(prize()).toBe("Invite a friend · Winner takes 1,000 $DUSK · Draw refunds both.");
    await click(radio("Open · $DUSK"));
    expect(prize()).toBe("Open lobby · Winner takes 1,000 $DUSK · Draw refunds both.");
    await type(amount(), "0.000000001");
    await click(button("Open table"));
    await until(() => server.sent("seek.create").length === 1);
    expect(server.sent("seek.create")).toEqual([{ kind: "STAKED", visibility: "PUBLIC", time: "3+0", side: "random", stakeLux: "1" }]);
  });

  it("clears the custom box when a pick is chosen, and falls back to the pick when cleared", async () => {
    await open(0n);
    await click(pick("20"));
    await type(amount(), "250");
    expect([picked(), amount().value]).toEqual([[], "250"]);
    expect(amount().parentElement!.classList.contains("chosen")).toBe(true);
    await type(amount(), "");
    expect([picked(), amount().value, prize()]).toEqual([["20 $DUSK"], "", "Invite a friend · Winner takes 40 $DUSK · Draw refunds both."]);
    expect(amount().parentElement!.classList.contains("chosen")).toBe(false);
    await type(amount(), "250");
    await click(pick("50"));
    expect([picked(), amount().value]).toEqual([["50 $DUSK"], ""]);
  });

  it("offers one and two with a limit of 2, and says so when someone wants more", async () => {
    const { server } = await open(2_000_000_000n);
    expect(picks()).toEqual(["1", "2"]);
    await type(amount(), "5");
    expect(prize()).toBe("Max entry is 2 $DUSK.");
    expect(amount().getAttribute("aria-invalid")).toBe("true");
    expect(button("Open table").disabled).toBe(true);
    await submit(document.querySelector("form.create"));
    expect(server.sent("seek.create")).toEqual([]);
    await type(amount(), "0");
    expect(prize()).toBe("Enter an amount above 0.");
    await type(amount(), "1.5");
    expect(prize()).toBe("Invite a friend · Winner takes 3 $DUSK · Draw refunds both.");
    expect(button("Open table").disabled).toBe(false);
    // A free game doesn't care what the entry says.
    await type(amount(), "x");
    await click(radio("Casual · Free"));
    expect(button("Open table").disabled).toBe(false);
  });

  it("sends nothing for Enter in the amount while the sign-in is missing", async () => {
    const { server } = await open(0n, false);
    expect(hasButton("Open table")).toBe(false);
    await submit(document.querySelector("form.create"));
    await settle();
    expect(server.sent("seek.create")).toEqual([]);
  });
});

describe("what a $DUSK table asks for first", () => {
  const gate = (): Element => document.querySelector(".create .gate")!;
  const open = async (setup: Parameters<typeof showApp>[0] = {}) => {
    await lobby({}, setup);
    await click(button("Play now"));
    await click(radio("Play for $DUSK"));
  };

  it.each([
    ["Chrome", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36", "Get it here", "https://chromewebstore.google.com/detail/gcbboponngpmioapekmkajmffefaacld"],
    ["Firefox", "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0", "Get it for Firefox", "https://addons.mozilla.org/en-US/firefox/addon/dusk-wallet/"],
  ])("is the extension for %s", async (_, userAgent, label, url) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    await open();
    expect(text(gate())).toContain(`Needs the Dusk Wallet extension (${label}).`);
    const link = gate().querySelector("a")!;
    expect([link.href, link.target, link.rel]).toEqual([url, "_blank", "noreferrer"]);
    expect(gate().querySelector("dusk-connect-button")).not.toBeNull();
  });

  it("is a signature once a wallet is there, or another one after a change of accounts", async () => {
    await open({ wallet: fakeWallet() });
    expect(text(gate())).toMatch(/^Sign in with \S+…\S+Sign in with your walletFree\. No \$DUSK leaves your wallet\.$/);
    await cleanUp();
    const server = new FakeServer();
    server.session = { ...server.session, account: BLACK };
    await open({ wallet: fakeWallet(), server });
    expect(text(gate())).toMatch(/^Switch to \S+…\S+Sign in with your wallet/);
  });
});

describe("the front page", () => {
  it("says what it is in one line and has one thing to press", async () => {
    await lobby();
    expect(document.querySelector("h1")?.textContent).toBe("Play Chess for $DUSK");
    expect(text(document.querySelector(".hero .lead"))).toBe("Play casual games free, or challenge friends 1v1 for $DUSK prizes.");
    expect([...document.querySelectorAll(".hero button")].map((b) => b.textContent)).toEqual(["Play now"]);
    expect(document.querySelectorAll(".lobby-main button.primary")).toHaveLength(1);
  });

  it("keeps tables and live games in one card, with a count on each tab", async () => {
    await lobby({ seeks: [seek(1), seek(2)], live: [live()] });
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    expect(tabs.map((t) => t.textContent)).toEqual(["Open tables2", "Live games1"]);
    expect(rows()).toHaveLength(2);
    expect(document.querySelector(".live-games")).toBeNull();
    act(() => tab("Open tables").focus());
    await press("ArrowRight");
    expect(document.activeElement).toBe(tab("Live games"));
    expect(document.querySelectorAll(".live-games li")).toHaveLength(1);
    expect(rows()).toHaveLength(0);
    expect(document.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);
  });

  it("opens the form as a dialog over the lobby, and gives the focus back when it closes", async () => {
    await lobby({ seeks: [seek(1)] });
    await click(button("Play now"));
    const dialog = document.querySelector<HTMLElement>('.create-pop[role="dialog"]')!;
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe("New table");
    expect(dialog.contains(document.activeElement)).toBe(true);
    // It isn't modal: the header with the wallet stays in reach, and so do the tables.
    expect(dialog.hasAttribute("aria-modal")).toBe(false);
    expect(rows()).toHaveLength(1);
    await press("Escape");
    expect(document.querySelector(".create-pop")).toBeNull();
    expect(document.activeElement).toBe(button("Play now"));
    await click(button("Play now"));
    await click(button("Close"));
    expect(document.querySelector(".create-pop")).toBeNull();
  });

  it("closes the form for a click beside it, but not for one on it or on a wallet button", async () => {
    await lobby({ seeks: [seek(1)] });
    const form = () => document.querySelector(".create-pop");
    await click(button("Play now"));
    await pressOn(form()!.querySelector("h2")!);
    // A press on plain words gives the focus to the page around the form.
    await act(async () => document.querySelector("main")!.focus());
    await pressOn(document.querySelector("header dusk-connect-button")!);
    expect(form()).not.toBeNull();
    await pressOn(document.querySelector(".lobby-tabs")!);
    expect(form()).toBeNull();
    // Whoever clicked something else keeps the focus there.
    expect(document.activeElement).not.toBe(button("Play now"));
  });

  it("leaves Escape to the wallet's own dialog while that is open", async () => {
    await lobby();
    await click(button("Play now"));
    const wallet = document.body.appendChild(document.createElement("div"));
    wallet.dataset.duskConnectModal = "true";
    const dialog = wallet.attachShadow({ mode: "open" }).appendChild(document.createElement("div"));
    await press("Escape");
    expect(document.querySelector(".create-pop")).not.toBeNull();
    // Closed, the wallet leaves its empty host behind.
    dialog.remove();
    await press("Escape");
    expect(document.querySelector(".create-pop")).toBeNull();
  });
});

it("doesn't draw the practice board again when something happens in the lobby", async () => {
  const drawn = countBoards();
  const { server } = await lobby({ seeks: [seek(1)] });
  expect(drawn()).toBeGreaterThan(0);
  await server.push("lobby.seek.upsert", seek(2));
  await server.push("lobby.live", { live: [live()], george: { state: "away" } });
  expect(rows()).toHaveLength(2);
  expect(drawn()).toBe(0);
  await click(button("Flip board"));
  expect(drawn()).toBeGreaterThan(0);
});

describe("private tables", () => {
  const listed = (): (string | null)[] => [tab("Open tables").textContent, ...rows()];
  const mine = seek(4, { code: CODE, handle: "Guest 1000", kind: "STAKED", stakeLux: "1000000000" });
  const withMine = (): FakeServer => {
    const server = new FakeServer();
    server.session = { ...server.session, account: WHITE, openSeek: { seekId: mine.seekId, code: CODE } };
    return server;
  };

  it.each([true, false])("stay out of the open tables and their count, with public $DUSK tables %s", async (publicStakedEnabled) => {
    const { server } = await lobby({ seeks: [seek(1), mine], publicStakedEnabled }, { server: withMine() });
    expect(listed()).toEqual(["Open tables1", expect.stringContaining("Guest 1")]);
    expect(text(document.querySelector(".my-table"))).toContain("3+0, random colours, 1 $DUSK entry each. Only people with this link can join.");
    expect(document.querySelector<HTMLInputElement>(".share input")?.value).toBe(`http://localhost:3000/join/${CODE}`);
    await server.push("lobby.seek.remove", { seekId: uuid(1), version: 2 });
    expect(rows()).toEqual([]);
    expect(text()).toContain("Nobody else is waiting.");
  });

  it("isn't offered as someone else's while this page doesn't know yet that it is its own", async () => {
    await lobby({ seeks: [mine] });
    expect(rows()).toEqual([]);
  });

  it("leaves other people's public $DUSK tables and one's own casual one in the list", async () => {
    const server = new FakeServer();
    server.session = { ...server.session, openSeek: { seekId: uuid(2), code: CODE } };
    await lobby({ seeks: [seek(1, { kind: "STAKED", stakeLux: "1000000000" }), seek(2, { code: CODE })], publicStakedEnabled: true }, { server });
    expect(listed()).toEqual(["Open tables2", expect.stringMatching(/1 \$DUSK entry.*Random colours · 2 \$DUSK prize/), expect.stringContaining("Your table")]);
  });
});

it("shows a table that another tab of this browser opened as one's own, at once, and until it closes", async () => {
  const { server } = await lobby({ seeks: [seek(1)], publicStakedEnabled: true });
  const mine = seek(4, { code: CODE, kind: "STAKED", stakeLux: "1000000000" });
  await server.push("lobby.seek.upsert", mine);
  expect(document.querySelector(".my-table")).toBeNull();
  const otherTab = new BroadcastChannel("duskchess-auth");
  try {
    // Nothing that isn't an ID may count as one.
    for (const news of [{ t: "table" }, { t: "table", seekId: 7 }, { t: "table", seekId: mine.seekId }]) otherTab.postMessage(news);
    await until(() => document.querySelector(".my-table"));
  } finally {
    otherTab.close();
  }
  expect(text(document.querySelector(".my-table h2"))).toBe("Your table is open");
  expect(document.querySelector<HTMLInputElement>(".share input")?.value).toBe(`http://localhost:3000/join/${CODE}`);
  // It has left the list of tables that other people opened.
  expect(rows()).toEqual([expect.stringContaining("Guest 1")]);
  await server.push("lobby.seek.remove", { seekId: mine.seekId, version: 2 });
  expect(document.querySelector(".my-table")).toBeNull();
});

it("tells the other tabs when it opens a table", async () => {
  const { server } = await lobby();
  server.answers["seek.create"] = () => ({ ack: { seekId: uuid(9), code: CODE } });
  const heard: unknown[] = [];
  const otherTab = new BroadcastChannel("duskchess-auth");
  try {
    otherTab.onmessage = ({ data }: MessageEvent) => void heard.push(data);
    await click(button("Play now"));
    await click(button("Open table"));
    await until(() => heard.length);
    expect(heard).toEqual([{ t: "table", seekId: uuid(9) }]);
  } finally {
    otherTab.close();
  }
});

it("has no Challenge George card, whatever the server says about a seat", async () => {
  const { server } = await lobby({ seeks: [seek(1)], george: { state: "open", seek: seek(77, { pinned: true, handle: "George" }) } });
  expect(text(document.querySelector("main"))).not.toContain("George");
  await server.push("lobby.live", { live: [], george: { state: "playing", matchId: MATCH } });
  expect(text(document.querySelector("main"))).not.toContain("George");
});

describe("live games", () => {
  it("shows each with its delay and a way to watch", async () => {
    await lobby({ live: [live(), live({ matchId: uuid(60), kind: "STAKED", delaySeconds: 60 })] });
    await click(tab("Live games"));
    const games = [...document.querySelectorAll(".live-games li")];
    expect(games.map((g) => /\d+s delay/.exec(text(g))?.[0])).toEqual(["30s delay", "60s delay"]);
    expect(games[0]?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Position in Guest 51 against Guest 52");
    await click(games[0]!.querySelector("a")!);
    expect(location.pathname).toBe(`/watch/${uuid(50)}`);
  });
});

it("keeps the last list and switches Join off while it reconnects", async () => {
  const { server } = await lobby({ seeks: [seek(1)] });
  server.down = true;
  await server.drop();
  expect(text()).toContain("Reconnecting. This list may be out of date.");
  expect(rows()).toHaveLength(1);
  expect(button(/^Join Guest 1/).disabled).toBe(true);
  await click(button("Play now"));
  expect(button("Open table").disabled).toBe(true);
  server.down = false;
  server.lobby = { ...server.lobby, seeks: [seek(2)] };
  await until(() => !text().includes("Reconnecting"));
  expect(rows()).toEqual([expect.stringContaining("Guest 2")]);
  expect(button(/^Join Guest 2/).disabled).toBe(false);
});

describe("a shared link", () => {
  const open = (server: FakeServer) => showApp({ path: `/join/${CODE}`, server });

  it("says what the table offers and joins with one click", async () => {
    const server = new FakeServer();
    server.invites[CODE] = invite();
    await open(server);
    await until(() => text().includes("Guest 7 is waiting for you"));
    expect(text(document.querySelector(".terms"))).toBe("Time5+0 Blitz, 5 minutes eachColourYou play blackModeCasual · Free");
    await until(() => !button("Join the game").disabled);
    await click(button("Join the game"));
    expect(server.sent("seek.join")).toEqual([{ code: CODE }]);
  });

  it("names the entry, the prize and the network fee before one joins for $DUSK", async () => {
    const server = new FakeServer();
    server.session = { ...server.session, account: WHITE };
    server.invites[CODE] = invite({ kind: "STAKED", stakeLux: "500000000000" });
    await showApp({ path: `/join/${CODE}`, server, wallet: fakeWallet() });
    await until(() => hasButton("Join · 500 $DUSK") && !button("Join · 500 $DUSK").disabled);
    expect(text(document.querySelector(".terms"))).toContain("500 $DUSK entry each · 1,000 $DUSK prize");
    expect(text(document.querySelector(".narrow > .hint"))).toBe("You’ll need 500 $DUSK + ~0.06 $DUSK network fee. You approve it in the next step.");
    expect(hasButton("Join the game")).toBe(false);
    await click(button("Join · 500 $DUSK"));
    expect(server.sent("seek.join")).toEqual([{ code: CODE }]);
  });

  it.each([
    ["EXPIRED", "Tables stay open for ten minutes"],
    ["CANCELLED", "Tables stay open for ten minutes"],
    ["MATCHED", "Someone already sat down here."],
  ] as const)("offers the same settings again when the table is %s", async (status, why) => {
    const server = new FakeServer();
    server.invites[CODE] = invite({ status, time: "10+0", side: "black" });
    server.answers["seek.create"] = () => ({ ack: { seekId: uuid(9), code: CODE } });
    await open(server);
    await until(() => text().includes("This table has closed"));
    expect(text()).toContain(why);
    await until(() => !button("Open a new table with these settings").disabled);
    await click(button("Open a new table with these settings"));
    await until(() => location.pathname === "/");
    expect(server.sent("seek.create")).toEqual([{ kind: "CASUAL", visibility: "PUBLIC", time: "10+0", side: "black", stakeLux: "0" }]);
  });

  it("turns into the closed page when someone else was quicker", async () => {
    const server = new FakeServer();
    server.invites[CODE] = invite();
    server.answers["seek.join"] = () => ({ error: "SEEK_GONE" });
    await open(server);
    await until(() => hasButton("Join the game") && !button("Join the game").disabled);
    await click(button("Join the game"));
    await until(() => text().includes("This table has closed"));
  });

  it("knows a link that never existed, and your own", async () => {
    await open(new FakeServer());
    await until(() => text().includes("There’s no table with this link"));
    await cleanUp();
    const server = new FakeServer();
    server.invites[CODE] = invite();
    server.session = { ...server.session, openSeek: { seekId: uuid(7), code: CODE } };
    await open(server);
    await until(() => text().includes("This is your own table"));
    expect(hasButton("Join the game")).toBe(false);
  });
});

describe("the paused badge", () => {
  const paused = (value: boolean) =>
    fakeChain({ escrows: { [CONTRACT]: { driver: "phase1", status: { ...STATUS, paused: value }, matches: {} } } });
  const PAGES = ["/", `/join/${CODE}`, `/play/${MATCH}`, `/watch/${uuid(50)}`, "/recover", "/licences", "/nowhere"];

  it.each(PAGES)("is in the header of %s while the active escrow is paused", async (path) => {
    const server = new FakeServer();
    server.invites[CODE] = invite();
    server.matches[MATCH] = matchView();
    await showApp({ path, server, chain: paused(true) });
    await until(() => document.querySelector("header .paused"));
    expect(text(document.querySelector("header .paused"))).toMatch(/^Paused/);
    expect(document.querySelector("header .paused")?.getAttribute("role")).toBe("status");
  });

  it("isn't there while the escrow is open", async () => {
    const { chain } = await showApp({ chain: paused(false) });
    await until(() => chain.requests.some((url) => url.pathname.endsWith("/get_status")));
    await settle();
    expect(document.querySelector(".paused")).toBeNull();
  });
});
