// @vitest-environment jsdom
/** A casual game from the first move to the checked record, and the view for everyone else. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { avatarUrl } from "../src/components/Avatar";
import { FakeServer, finished, live, MATCH, matchView, SCHOLARS_MATE, uuid } from "./fake-server";
import { button, cell, cleanUp, click, countBoards, hasButton, press, pressOn, settle, showApp, submit, text, type, until } from "./render";

afterEach(cleanUp);

const play = async (change: Parameters<typeof matchView>[0] = {}, server = new FakeServer()) => {
  server.matches[MATCH] ??= matchView(change);
  const shown = await showApp({ path: `/play/${MATCH}`, server });
  await until(() => cell("e2"));
  return shown;
};
const status = (): string => text(document.querySelector(".status"));
const aloud = (): string => text(document.querySelector('[data-testid="moves-aloud"]'));
const clock = (side: "White" | "Black"): string => text(document.querySelector(`[aria-label="${side} clock"]`));

describe("the board and the clocks", () => {
  it("counts 60 s for a first move without charging the clock", async () => {
    await play();
    expect(status()).toBe("Your move");
    expect(text(document.querySelector(".first-move"))).toMatch(/^First move in (?:60|59) s$/);
    expect([clock("White"), clock("Black")]).toEqual(["3:00", "3:00"]);
  });

  it("goes on with the first move's 60 s after a reload, and starts them again only for the other player", async () => {
    const left = (): number => Number(/^First move in (\d+) s$/.exec(text(document.querySelector(".first-move")))?.[1]);
    const { server } = await play({ firstMoveLeftMs: 7_400 });
    expect(left()).toBeLessThanOrEqual(8);
    expect(left()).toBeGreaterThanOrEqual(6);
    await until(() => left() <= 7);
    // A snapshot that only says something else about the same turn doesn't add time either.
    await server.push("match.state", matchView({ firstMoveLeftMs: 5_200, opponentOnline: false }));
    expect(left()).toBeLessThanOrEqual(6);
    expect([clock("White"), clock("Black")]).toEqual(["3:00", "3:00"]);
    await server.push("match.move", { matchId: MATCH, ply: 1, uci: "e2e4", san: "e4", elapsedMs: 15_000, clocks: { white: 180_000, black: 180_000, running: null } });
    expect(left()).toBeGreaterThanOrEqual(59);
    expect(left()).toBeLessThanOrEqual(60);
  });

  it("says so when a game ended because nobody made the first move", async () => {
    await play({ phase: "ENDED", end: { result: 4, termination: 12, gameHash: "ab".repeat(32) } });
    expect(status()).toBe("Match void because the first move wasn’t made in 60 seconds");
  });

  it("does the same for Black's first move, and stops at zero", async () => {
    await play({ you: "black", ply: 1, moves: SCHOLARS_MATE.slice(0, 1), firstMoveLeftMs: 150 });
    expect(text(document.querySelector(".first-move"))).toMatch(/^First move in [01] s$/);
    await until(() => text(document.querySelector(".first-move")) === "First move in 0 s");
    await settle();
    expect(text(document.querySelector(".first-move"))).toBe("First move in 0 s");
  });

  it("sends a move, shows it at once, and reads out the answer", async () => {
    const { server } = await play();
    await click(cell("e2"));
    await click(cell("e4"));
    expect(cell("e4").getAttribute("aria-label")).toBe("e4, white pawn");
    expect(server.sent("match.move")).toEqual([{ matchId: MATCH, ply: 1, uci: "e2e4", clientMoveId: expect.any(String) }]);
    await server.push("match.move", { matchId: MATCH, ply: 1, uci: "e2e4", san: "e4", elapsedMs: 1_200, clocks: { white: 180_000, black: 180_000, running: null } });
    expect(status()).toBe("Black to move");
    await server.push("match.move", { matchId: MATCH, ply: 2, uci: "e7e5", san: "e5", elapsedMs: 900, clocks: { white: 180_000, black: 180_000, running: "white" } });
    expect(aloud()).toBe("Black pawn from e7 to e5.");
    expect(status()).toBe("Your move");
    expect(text(document.querySelector(".moves"))).toBe("1.e4 1.2se5 0.9s");
  });

  it("steps back when the server refuses the move, and says why", async () => {
    const { server } = await play();
    server.answers["match.move"] = () => ({ error: "ILLEGAL_MOVE" });
    await click(cell("e2"));
    await click(cell("e4"));
    await until(() => text().includes("The server refused that move."));
    expect(cell("e4").getAttribute("aria-label")).toBe("e4, empty");
  });

  it("takes a typed move", async () => {
    const { server } = await play();
    await type(document.querySelector<HTMLInputElement>(".move-input input")!, "Nf3");
    await submit(document.querySelector(".move-input"));
    expect(server.sent("match.move").map((m) => m.uci)).toEqual(["g1f3"]);
  });

  it("counts the running clock down, and says 30 and 10 seconds once each", async () => {
    const running = (white: number) => matchView({ ply: 2, moves: SCHOLARS_MATE.slice(0, 2), clocks: { white, black: 90_000, running: "white" } });
    const { server } = await play(running(30_800));
    const said = () => text(document.querySelector('[data-testid="clocks-aloud"]'));
    expect(said()).toBe("");
    await until(() => said() === "You have 30 seconds left.");
    expect(clock("Black")).toBe("1:30");
    await server.push("match.state", running(10_200));
    await until(() => said() === "You have 10 seconds left.");
    await until(() => document.querySelector(".clock.low"));
    expect(clock("White")).toMatch(/^0:09\.\d$/);
  });

  it("never draws the board again for a clock, only for a move", async () => {
    const drawn = countBoards();
    const running = { ply: 2, moves: SCHOLARS_MATE.slice(0, 2), clocks: { white: 9_000, black: 90_000, running: "white" as const } };
    const { server } = await play(running);
    expect(drawn()).toBeGreaterThan(0);
    const seen = new Set<string>();
    await until(() => seen.add(clock("White")).size >= 5, "the clock shows five different times");
    expect(drawn()).toBe(0);
    // News about the same position doesn't either.
    await server.push("match.state", matchView({ ...running, opponentOnline: false }));
    expect(text()).toContain("Guest 2000 lost the connection");
    expect(drawn()).toBe(0);
    await server.push("match.move", { matchId: MATCH, ply: 3, uci: "d1h5", san: "Qh5", elapsedMs: 900, clocks: { white: 8_000, black: 90_000, running: "black" } });
    expect(drawn()).toBeGreaterThan(0);
  });

  it("doesn't draw it again for the 60 s of a first move either", async () => {
    const drawn = countBoards();
    await play({ firstMoveLeftMs: 5_050 });
    drawn();
    const first = text(document.querySelector(".first-move"));
    await until(() => text(document.querySelector(".first-move")) !== first);
    expect(drawn()).toBe(0);
  });

  it("stands still while the server restarts, and says whose fault it isn't", async () => {
    const { server } = await play({ ply: 2, moves: SCHOLARS_MATE.slice(0, 2), clocks: { white: 100_000, black: 90_000, running: null }, pausedByServer: true });
    expect(status()).toBe("Server restarting — clocks paused");
    expect(text()).toContain("Neither of you loses time.");
    await click(cell("g1"));
    expect(cell("g1").getAttribute("aria-pressed")).toBe("false");
    expect(clock("White")).toBe("1:40");
    await settle();
    expect(clock("White")).toBe("1:40");
    await server.push("match.state", matchView({ ply: 2, moves: SCHOLARS_MATE.slice(0, 2), clocks: { white: 100_000, black: 90_000, running: "white" } }));
    expect(status()).toBe("Your move");
  });

  it("tells you when your own connection or your opponent is gone", async () => {
    const { server } = await play({ opponentOnline: false });
    expect(text()).toContain("Guest 2000 lost the connection");
    server.down = true;
    await server.drop();
    expect(text()).toContain("Connection lost. Reconnecting.");
    expect(button("Resign").disabled).toBe(true);
  });
});

it("shows both portraits beside the names", async () => {
  await play({ whiteAvatar: "elf", blackAvatar: null });
  const [top, bottom] = [...document.querySelectorAll(".player")];
  expect(bottom!.querySelector(".avatar")?.getAttribute("src")).toBe(avatarUrl("elf"));
  expect(text(top!.querySelector("span.avatar"))).toBe("G2");
});

describe("draws and resigning", () => {
  it("offers, and hears when it is declined or lapses", async () => {
    const { server } = await play();
    await click(button("Offer draw"));
    await server.push("match.draw_offer", { matchId: MATCH, by: "white", action: "offer" });
    expect(button("Draw offered").disabled).toBe(true);
    await server.push("match.draw_offer", { matchId: MATCH, by: "black", action: "decline" });
    expect(text()).toContain("The draw offer was declined.");
    await server.push("match.draw_offer", { matchId: MATCH, by: "white", action: "offer" });
    await server.push("match.draw_offer", { matchId: MATCH, by: "white", action: "lapsed" });
    expect(text()).toContain("The draw offer lapsed with the next move.");
    expect(server.sent("match.draw_offer")).toEqual([{ matchId: MATCH, action: "offer" }]);
  });

  it("answers the opponent's offer", async () => {
    const { server } = await play({ drawOffer: "black" });
    expect(text(document.querySelector(".offer"))).toContain("Guest 2000 offers a draw.");
    await click(button("Decline"));
    await until(() => !button("Accept draw").disabled);
    await click(button("Accept draw"));
    expect(server.sent("match.draw_offer").map((d) => d.action)).toEqual(["decline", "accept"]);
  });

  it("doesn't resign for a second press on the same place, and Escape takes the question back", async () => {
    const { server } = await play();
    const resign = button("Resign");
    resign.focus();
    await click(resign);
    // The harmless answer is where the first press was, with the focus still on it.
    expect(document.activeElement).toBe(button("Keep playing"));
    await press("Escape");
    expect(hasButton("Yes, resign")).toBe(false);
    expect(document.activeElement).toBe(button("Resign"));
    expect(server.sent("match.resign")).toEqual([]);
  });

  it("resigns only after a second click", async () => {
    const { server } = await play();
    await click(button("Resign"));
    await click(button("Keep playing"));
    expect(server.sent("match.resign")).toEqual([]);
    await click(button("Resign"));
    await click(button("Yes, resign"));
    expect(server.sent("match.resign")).toEqual([{ matchId: MATCH }]);
  });
});

describe("after the game", () => {
  const ended = async (game = finished()) => {
    const server = new FakeServer();
    server.matches[MATCH] = game.view;
    server.records[MATCH] = game.reply;
    await play({}, server);
  };

  it("replays the record in the browser and offers the PGN made from it", async () => {
    const files: Blob[] = [];
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (file: Blob) => (files.push(file), "blob:x"), revokeObjectURL: () => {} }));
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    await ended();
    expect(status()).toBe("You won by checkmate");
    await until(() => text(document.querySelector(".verified summary")) === "Verified");
    await click(button("Download PGN"));
    await click(button("Download raw record (.bin)"));
    expect(names).toEqual(["dusk-chess-2027-01-01-00000000.pgn", "dusk-chess-2027-01-01-00000000.bin"]);
    const pgn = await files[0]!.text();
    expect(pgn).toContain('[White "Guest 1000"]');
    expect(pgn).toContain('[Site "http://localhost:3000"]');
    expect(pgn).toMatch(/4\. Qxf7#\s+\{ \[%clk 0:02:5\d(?:\.\d+)?\] \[%emt 0:00:03\] \}\s+1-0/);
    // The downloaded bytes are the hashed ones (P1-G3).
    const digest = await crypto.subtle.digest("SHA-256", await files[1]!.arrayBuffer());
    expect(Buffer.from(digest).toString("hex")).toBe(finished().view.end?.gameHash);
  });

  it("closes the proof with Escape and with a click elsewhere, but not with one inside it", async () => {
    await ended();
    await until(() => text(document.querySelector(".verified summary")) === "Verified");
    const drawer = document.querySelector<HTMLDetailsElement>("details.verified")!;
    const summary = drawer.querySelector("summary")!;
    await click(summary);
    expect(drawer.open).toBe(true);
    await pressOn(drawer.querySelector(".verified-body p")!);
    expect(drawer.open).toBe(true);
    await press("Escape");
    expect(drawer.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    await click(summary);
    await pressOn(document.querySelector(".status")!);
    expect(drawer.open).toBe(false);
    await click(summary);
    await click(summary);
    expect(drawer.open).toBe(false);
  });

  it.each([
    ["another hash", () => ({ ...finished(), view: { ...finished().view, end: { result: 1 as const, termination: 1, gameHash: "ab".repeat(32) } } }), /another hash/],
    ["another game's ID", () => finished({ serverMatchId: uuid(1) }), /another game/],
    ["other move times", () => finished({}, { moves: SCHOLARS_MATE.map((m) => ({ ...m, elapsedMs: m.elapsedMs + 1 })) }), /other moves/],
    ["an ending the board doesn't show", () => finished({ result: 3, termination: 9 }, { end: null }), null],
    ["bytes that were changed", () => ({ ...finished(), reply: { ...finished().reply, record: Buffer.from("nonsense").toString("base64") } }), /isn’t a valid game/],
  ])("doesn't vouch for a record with %s", async (_, make, why) => {
    const game = make();
    if (!why) game.view = { ...finished().view };
    await ended(game);
    await until(() => text().includes("Record doesn’t check out"));
    if (why) expect(text()).toMatch(why);
    expect(hasButton("Download PGN")).toBe(false);
  });
});

describe("the result", () => {
  const card = (): HTMLElement => document.querySelector<HTMLElement>(".outcome")!;
  const show = async (view: Parameters<typeof matchView>[0]) => {
    await play({ phase: "ENDED", ply: 7, moves: SCHOLARS_MATE, ...view });
    return [card().className, text(card())];
  };
  const end = (result: 1 | 2 | 3 | 4, termination: number) => ({ end: { result, termination, gameHash: "ab".repeat(32) } });

  it.each([
    ["a win", { ...end(1, 1) }, "outcome won", "You won by checkmate1–0", "Guest 1000 (you)Winner"],
    ["a loss", { ...end(1, 2), you: "black" as const }, "outcome lost", "You lost by resignation1–0", "Guest 1000 Winner"],
    ["a draw", { ...end(3, 9) }, "outcome even", "Draw by agreement½–½", null],
  ])("shows %s in a card of its own, and crowns the winner's bar", async (_, view, tone, said, winner) => {
    expect(await show(view)).toEqual([tone, said]);
    const crowned = [...document.querySelectorAll(".player.winner .player-text")].map((bar) => text(bar));
    expect(crowned).toEqual(winner ? [winner] : []);
  });

  it("isn't there while the game goes on", async () => {
    await play();
    expect(card()).toBeNull();
    expect(document.querySelector(".crown")).toBeNull();
  });
});

it("keeps the place of the list before the first move and after a game without one", async () => {
  await play();
  expect(text(document.querySelector("p.moves"))).toBe("No moves yet.");
  await cleanUp();
  await play({ phase: "ENDED", end: { result: 1, termination: 2, gameHash: "ab".repeat(32) } });
  expect(text(document.querySelector("p.moves"))).toBe("No moves were made.");
});

it("turns the board and both bars around", async () => {
  await play();
  const names = () => [...document.querySelectorAll(".player .name")].map((name) => text(name).trim());
  const first = () => document.querySelector("[data-square]")?.getAttribute("data-square");
  expect([names(), first()]).toEqual([["Guest 2000", "Guest 1000 (you)"], "a8"]);
  await click(button("Flip board"));
  expect([names(), first()]).toEqual([["Guest 1000 (you)", "Guest 2000"], "h1"]);
  await click(cell("e2"));
  expect(cell("e2").getAttribute("aria-pressed")).toBe("true");
});

it("sends someone who isn't a player to the delayed view", async () => {
  await showApp({ path: `/play/${uuid(5)}` });
  await until(() => text().includes("You aren’t playing in this game"));
  expect(document.querySelector<HTMLAnchorElement>("main a.primary")?.getAttribute("href")).toBe(`watch/${uuid(5)}`);
});

describe("watching", () => {
  const FRAME = {
    matchId: uuid(50),
    delaySeconds: 60 as const,
    fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
    lastUci: "e7e5",
    clocks: { white: 170_000, black: 165_000 },
    end: null,
  };

  it("shows a read-only board with its delay, and follows the game", async () => {
    const server = new FakeServer();
    server.watched[uuid(50)] = FRAME;
    await showApp({ path: `/watch/${uuid(50)}`, server });
    await until(() => cell("e5"));
    expect(server.sent("spectate.subscribe")).toEqual([{ matchId: uuid(50) }]);
    expect(text()).toContain("60s spectator delay");
    expect(aloud()).toBe("Black pawn from e7 to e5.");
    expect([...document.querySelectorAll(".cell.last")].map((c) => c.getAttribute("data-square"))).toEqual(["e7", "e5"]);
    expect([clock("White"), clock("Black")]).toEqual(["2:50", "2:45"]);
    await click(cell("e4"));
    expect(document.querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
    expect(document.querySelector(".move-input")).toBeNull();
    await server.push("spectate.state", { ...FRAME, end: { result: 2, termination: 3, gameHash: "ab".repeat(32) } });
    expect(status()).toBe("Black won on time");
  });

  it("names the players from the list of live games, and keeps the names when the game leaves it", async () => {
    const server = new FakeServer();
    server.watched[uuid(50)] = FRAME;
    server.lobby.live = [live({ matchId: uuid(50), white: "Rook Lord", whiteAvatar: "ent" })];
    await showApp({ path: `/watch/${uuid(50)}`, server });
    const names = () => [...document.querySelectorAll(".player .name")].map((name) => name.textContent);
    await until(() => names()[1] === "Rook Lord");
    expect(names()).toEqual(["Guest 52", "Rook Lord"]);
    expect(document.querySelector("img.avatar")?.getAttribute("src")).toBe(avatarUrl("ent"));
    await server.push("lobby.live", { live: [], george: { state: "away" } });
    expect(names()).toEqual(["Guest 52", "Rook Lord"]);
  });

  it("calls the players White and Black when the game isn't on that list", async () => {
    const server = new FakeServer();
    server.watched[uuid(50)] = FRAME;
    await showApp({ path: `/watch/${uuid(50)}`, server });
    await until(() => cell("e5"));
    await settle();
    expect([...document.querySelectorAll(".player .name")].map((name) => name.textContent)).toEqual(["Black", "White"]);
    expect(document.querySelector(".player .avatar")).toBeNull();
  });

  it("says so when there is nothing to show", async () => {
    await showApp({ path: `/watch/${uuid(51)}` });
    await until(() => text().includes("This game isn’t being shown"));
  });
});
