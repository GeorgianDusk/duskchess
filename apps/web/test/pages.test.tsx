// @vitest-environment jsdom
/** What every page has to have, and an axe run over each one (§3.7, WP 3.2: no serious findings). */
import axe from "axe-core";
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { DISCLAIMER } from "../src/components/Frame";
import { RING, ROOK } from "../src/components/RookMoon";
import { PAGE_META } from "../src/lib/page-meta";
import { CROWDED } from "../src/server/connection";
import { CODE, FakeServer, finished, invite, live, MATCH, matchView, seek, uuid } from "./fake-server";
import { button, cell, cleanUp, click, settle, showApp, text, until } from "./render";

afterEach(cleanUp);

const FOOTER = "Dusk.Chess is an independent app built on Dusk. Not an official Dusk product. Testnet only (dusk:2): test-DUSK has no value.";

function server(): FakeServer {
  const fake = new FakeServer();
  fake.lobby = { seeks: [seek(1), seek(2, { time: "10+0" })], live: [live()], george: { state: "away" }, publicStakedEnabled: true };
  fake.invites[CODE] = invite();
  fake.matches[MATCH] = matchView();
  const over = finished({ serverMatchId: uuid(9) }, { matchId: uuid(9) });
  fake.matches[uuid(9)] = over.view;
  fake.records[uuid(9)] = { ...over.reply, matchId: uuid(9) };
  fake.watched[uuid(50)] = { matchId: uuid(50), delaySeconds: 30, fen: live().fen, lastUci: "e7e5", clocks: { white: 1_000, black: 2_000 }, end: null };
  return fake;
}

const PAGES: [name: string, path: string, ready: () => unknown][] = [
  ["the lobby", "/", () => document.querySelector(".tables li")],
  ["an invite", `/join/${CODE}`, () => document.querySelector(".terms")],
  ["a game", `/play/${MATCH}`, () => cell("e2")],
  ["a finished game", `/play/${uuid(9)}`, () => document.body.textContent?.includes("Record matches its hash")],
  ["a watched game", `/watch/${uuid(50)}`, () => cell("e2")],
  ["practice", "/practice", () => cell("e2")],
  ["the profile", "/profile", () => document.querySelector(".profile .badge")],
  ["recovery", "/recover", () => document.querySelector(".contracts dd")],
  ["the licences", "/licences", () => document.querySelector("table")],
  ["a wrong address", "/nowhere", () => document.querySelector("h1")],
];

describe.each(PAGES)("%s", (_, path, ready) => {
  it("carries the notice, the dark wallet button, one main heading and links to /licences and /recover", async () => {
    await showApp({ path, server: server() });
    await until(ready);
    const footer = document.querySelector("footer")!;
    expect(DISCLAIMER).toBe(FOOTER);
    expect(footer.querySelector("p")?.textContent).toBe(FOOTER);
    // Always in view of anyone who scrolls: never folded away, never hidden.
    expect(footer.closest("details, [hidden], [aria-hidden]")).toBeNull();
    expect([...footer.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["licences", "recover"]);
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    for (const each of document.querySelectorAll("dusk-connect-button")) expect(each.getAttribute("theme")).toBe("dark");
  });

  it("has no serious accessibility problem", async () => {
    await showApp({ path, server: server() });
    await until(ready);
    if (path === "/") await click(button("Play now"));
    await settle();
    // jsdom does no layout, so contrast is checked from the colours themselves in guards.test.ts.
    const { violations } = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    expect(violations.map((v) => `${v.impact}: ${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(" | ")}`)).toEqual([]);
  });
});

describe("what a tab and a search engine are told", () => {
  const head = () => ({
    title: document.title,
    description: document.head.querySelector('meta[name="description"]')?.getAttribute("content"),
    robots: document.head.querySelector('meta[name="robots"]')?.getAttribute("content"),
    canonical: document.head.querySelector('link[rel="canonical"]')?.getAttribute("href"),
  });
  const OPEN = "index, follow, max-image-preview:large";
  const CLOSED = "noindex, nofollow";

  it.each([
    ["/", "home", OPEN, ""],
    ["/practice", "practice", OPEN, "practice"],
    ["/profile", "profile", OPEN, "profile"],
    ["/licences/", "licences", OPEN, "licences"],
    ["/recover", "recover", CLOSED, "recover"],
    [`/join/${CODE}`, "join", CLOSED, `join/${CODE}`],
    [`/watch/${uuid(50)}`, "watch", CLOSED, `watch/${uuid(50)}`],
    ["/nowhere", "not_found", CLOSED, null],
  ] as const)("on %s", async (path, name, robots, address) => {
    await showApp({ path, server: server() });
    expect(head()).toEqual({ ...PAGE_META[name], robots, canonical: address === null ? undefined : `https://duskchess.com/${address}` });
  });

  it("in a game, whose own title says whose turn it is", async () => {
    await showApp({ path: `/play/${MATCH}`, server: server() });
    await until(() => cell("e2"));
    expect(head()).toMatchObject({ description: PAGE_META.play.description, robots: CLOSED, canonical: `https://duskchess.com/play/${MATCH}` });
    expect(document.title).toMatch(/^(?:● )?\S.* · Dusk\.Chess$/);
    expect(document.title).not.toBe(PAGE_META.play.title);
  });

  it("anew on every page someone goes to, once each", async () => {
    await showApp({ path: "/nowhere", server: server() });
    for (const [to, robots] of [["licences", OPEN], ["recover", CLOSED]] as const) {
      await click(document.querySelector(`footer a[href="${to}"]`)!);
      expect(head()).toEqual({ ...PAGE_META[to], robots, canonical: `https://duskchess.com/${to}` });
    }
    expect(document.head.querySelectorAll('meta[name="robots"], meta[name="description"], link[rel="canonical"]')).toHaveLength(3);
  });
});

describe.each(["/", `/play/${MATCH}`, "/profile"])("on %s, while the server lets no more sockets in", (path) => {
  it("says why nothing happens and what helps, until there is room again", async () => {
    const { server: fake } = await showApp({ path, server: server() });
    await until(() => document.querySelector("h1"));
    fake.full = true;
    await fake.drop();
    // Each return to the tab is a try of its own, which saves this test the waits in between.
    const comeBack = (): Promise<void> => act(async () => void window.dispatchEvent(new Event("online")));
    for (let tries = 1; tries <= 3; tries++) {
      expect(text()).not.toContain(CROWDED);
      await comeBack();
    }
    await until(() => text(document.querySelector(".banners")).includes(CROWDED));
    expect(document.querySelector('.banners [role="alert"]')).not.toBeNull();
    const { violations } = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    expect(violations.map((v) => v.id)).toEqual([]);

    fake.full = false;
    await click(button("Try again now"));
    await until(() => !text().includes(CROWDED));
    expect(fake.socket?.open).toBe(true);
  });
});

describe("the frame", () => {
  it("has the name, three pages and then who you are at the top, and the network at the bottom", async () => {
    const { chain } = await showApp({ server: server() });
    await until(() => document.querySelector(".network")?.textContent === `dusk:2 · block ${chain.height}`);
    const header = document.querySelector("header")!;
    expect(header.querySelector(".brand")?.textContent).toBe("Dusk.Chess");
    // The mark, which says nothing to a screen reader that the name beside it doesn't.
    expect([...header.querySelectorAll('.brand svg[aria-hidden="true"] path')].map((path) => path.getAttribute("d"))).toEqual([RING, ROOK]);
    expect(document.title).toBe("Dusk.Chess — Play Chess Free or 1v1 for $DUSK");
    expect([...header.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Play", "Practice", "Refunds"]);
    // The person comes right before the wallet, and nothing up there talks about blocks.
    expect([...header.querySelector(".top-end")!.children].map((each) => each.getAttribute("href") ?? each.localName)).toEqual(["profile", "dusk-connect-button"]);
    expect(header.querySelector(".profile-pill .handle")?.textContent).toBe("Guest 1000");
    expect(header.textContent).not.toMatch(/block|dusk:2/);
    expect(header.querySelector("dusk-connect-button")?.getAttribute("app-name")).toBe("Dusk.Chess");
    expect(document.querySelector("footer .network")).not.toBeNull();
    await click(header.querySelector(".profile-pill")!);
    expect(location.pathname).toBe("/profile");
    expect(header.querySelector(".profile-pill")?.getAttribute("aria-current")).toBe("page");
    await click([...header.querySelectorAll("nav a")].find((a) => a.textContent === "Refunds")!);
    expect(document.title).toBe("Get your $DUSK back · Dusk.Chess");
  });

  it.each(["/", `/play/${uuid(9)}`, `/join/${CODE}`, "/profile", "/practice"])("keeps chain talk away from players on %s", async (path) => {
    await showApp({ path, server: server() });
    await until(() => document.querySelector("h1"));
    await settle();
    for (const drawer of document.querySelectorAll("details")) drawer.remove();
    expect(document.querySelector("main")!.textContent).not.toMatch(/escrow|on.chain|referee|\bhash\b|\bblock\b|test-DUSK/i);
  });
});

it("would notice: axe finds a button without a name", async () => {
  await showApp({ server: server() });
  await until(() => cell("e2"));
  cell("e2").removeAttribute("aria-label");
  const { violations } = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
  expect(violations.map((v) => v.id)).toContain("button-name");
});
