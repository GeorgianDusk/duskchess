// @vitest-environment jsdom
/** The profile page, the portraits and what the rest of the app shows of them. */
import { AVATAR_IDS, validateHandle } from "@duskchess/protocol";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pieceUrl } from "../src/board/pieces";
import { LOOKS_KEY, PIECE_SETS, restoreLooks, THEME_PAIRINGS } from "../src/board/theme";
import { Avatar, AVATARS, avatarUrl, initialsOf } from "../src/components/Avatar";
import { CHESS_NAMES, dealNames } from "../src/lib/names";
import { DEFAULT_SITE_THEME, restoreSiteTheme, SITE_THEME_KEY, SITE_THEMES } from "../src/lib/site-theme";
import { ApiError, createApi } from "../src/server/api";
import { Connection } from "../src/server/connection";
import { ServerProvider } from "../src/server/context";
import { Profile } from "../src/views/Profile";
import { CODE, FakeServer, invite, live, seek } from "./fake-server";
import { button, cell, cleanUp, click, show, showApp, submit, tab, text, type, until } from "./render";

const ACCOUNT = "2GeorgeOrSomeoneElse1234567890abcdef";

afterEach(cleanUp);

const nameInput = (): HTMLInputElement => document.querySelector<HTMLInputElement>(".profile .field input")!;
const nameNote = (): string => text(document.querySelector(".profile .field p"));
const portrait = (value: string): HTMLInputElement => document.querySelector<HTMLInputElement>(`.avatars input[value="${value}"]`)!;
const preview = (): HTMLElement => document.querySelector<HTMLElement>(".profile-preview")!;
const saved = (): string => text(document.querySelector('.profile [role="status"]'));
const saveButton = (): HTMLButtonElement => button("Save profile");
const profileLink = (): Element => document.querySelector('header .top-end > a[href="profile"]')!;

async function openProfile(session: Partial<FakeServer["session"]> = {}, server = new FakeServer()): Promise<FakeServer> {
  server.session = { ...server.session, ...session };
  await showApp({ path: "/profile", server });
  await until(() => preview().querySelector(".badge"), "the session arrives");
  return server;
}

describe("a portrait", () => {
  it("is a picture below the app's own folder, and there is a file for each", async () => {
    // What a build has. Vite says "/" while it serves the tests.
    vi.stubEnv("BASE_URL", "./");
    vi.resetModules();
    const built = await import("../src/components/Avatar");
    vi.unstubAllEnvs();
    await show(<built.Avatar avatar="elf" handle="Rook Lord" size="lg" />);
    const image = document.querySelector("img.avatar.lg")!;
    expect(image.getAttribute("src")).toBe("./avatars/elf.jpg");
    expect([image.getAttribute("alt"), image.getAttribute("aria-hidden")]).toEqual(["", "true"]);
    expect(AVATARS.map(({ id }) => id)).toEqual([...AVATAR_IDS]);
    for (const { id } of AVATARS) expect(existsSync(resolve(import.meta.dirname, `../public/avatars/${id}.jpg`)), id).toBe(true);
  });

  it.each([null, undefined])("is initials for %s, hidden from screen readers", async (avatar) => {
    await show(<Avatar avatar={avatar} handle="Guest 1000" />);
    expect(document.querySelector("img")).toBeNull();
    const initials = document.querySelector("span.avatar.sm")!;
    expect([initials.textContent, initials.getAttribute("aria-hidden")]).toEqual(["G1", "true"]);
  });

  it("takes the initials from the first two words", () => {
    expect(["rook", "sky_warden-7", " a b c", "Émile", "--", ""].map(initialsOf)).toEqual(["R", "SW", "AB", "É", "?", "?"]);
  });
});

describe("the chess names", () => {
  it("are 25 different ones that anyone may take", () => {
    expect(new Set(CHESS_NAMES.map((name) => name.toLowerCase())).size).toBe(25);
    for (const name of CHESS_NAMES) expect(validateHandle(name), name).toEqual({ ok: true, handle: name });
  });

  it("all come once before any comes again, and never one that is there already", () => {
    const deal = dealNames();
    expect(Array.from({ length: 25 }, () => deal()).sort()).toEqual([...CHESS_NAMES].sort());
    let now = "";
    for (let i = 0; i < 500; i++) {
      const next = deal(` ${now.toUpperCase()} `, "Hans Pluggmann");
      expect([now, "Hans Pluggmann"]).not.toContain(next);
      now = next;
    }
  });
});

describe("the profile page", () => {
  it("starts with what the server knows, and has nothing to save", async () => {
    await openProfile({ handle: "Rook Lord", avatar: "dwarf" });
    expect(document.title).toBe("Profile · Dusk.Chess");
    expect(profileLink().getAttribute("aria-current")).toBe("page");
    expect(nameInput().value).toBe("Rook Lord");
    expect(nameNote()).toBe("3–20 characters (letters, numbers, spaces, _ or -).");
    expect(portrait("dwarf").checked).toBe(true);
    expect(text(preview())).toBe("Rook LordGuest");
    expect(preview().querySelector("img")?.getAttribute("src")).toBe(avatarUrl("dwarf"));
    expect(saveButton().disabled).toBe(true);
    expect(text()).toContain("Changes show immediately at your open tables and in live games.");
  });

  it("shows the short address of someone who signed in", async () => {
    await openProfile({ account: ACCOUNT });
    expect(text(preview().querySelector(".badge"))).toBe("Dusk Wallet 2Georg…abcdef");
    expect(preview().querySelector(`[title="${ACCOUNT}"]`)).not.toBeNull();
  });

  it("offers the five portraits and none, as one group with names", async () => {
    await openProfile();
    const group = document.querySelector('[role="radiogroup"]')!;
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((radio) => radio.getAttribute("aria-label"))).toEqual([
      "Elven Ranger",
      "Mountain Dwarf",
      "Grey Wizard",
      "Meadow Halfling",
      "Ancient Treant",
      "No avatar (initials)",
    ]);
    // One name for all, so the arrow keys walk them.
    expect(new Set(radios.map((radio) => radio.name)).size).toBe(1);
    expect(portrait("none").checked).toBe(true);
  });

  it.each([
    ["ab", /3 to 20 characters/],
    ["a".repeat(21), /3 to 20 characters/],
    ["", /3 to 20 characters/],
    ["Rook!", /A–Z, 0–9/],
    ["Rook  Lord", /single spaces/],
    ["George", /reserved/],
    ["g_e-o rge", /reserved/],
    ["DuskChess", /reserved/],
  ])("refuses a guest the name %j before anything is sent", async (name, why) => {
    const server = await openProfile();
    await type(nameInput(), name);
    expect(nameNote()).toMatch(why);
    expect(nameInput().getAttribute("aria-invalid")).toBe("true");
    expect(nameInput().getAttribute("aria-describedby")).toBe(document.querySelector(".profile .field p")!.id);
    expect(saveButton().disabled).toBe(true);
    await submit(document.querySelector("form.profile"));
    expect(server.profiles).toEqual([]);
  });

  it("saves a trimmed name and a portrait, and shows them everywhere at once", async () => {
    const server = await openProfile();
    expect(text(profileLink())).toBe("G1Profile: Guest 1000");
    expect(profileLink().querySelector("img")).toBeNull();
    await type(nameInput(), "  Sky Warden ");
    await click(portrait("wizard"));
    expect(text(preview())).toBe("Sky WardenGuest");
    expect(preview().querySelector("img")?.getAttribute("src")).toBe(avatarUrl("wizard"));
    expect(saved()).toBe("");
    await submit(document.querySelector("form.profile"));
    await until(() => saved() === "Profile saved");
    expect(server.profiles).toEqual([{ handle: "Sky Warden", avatar: "wizard" }]);
    expect(nameInput().value).toBe("Sky Warden");
    expect(saveButton().disabled).toBe(true);
    expect(profileLink().querySelector("img")?.getAttribute("src")).toBe(avatarUrl("wizard"));
    expect(text(profileLink())).toBe("Profile: Sky Warden");
    // The next change is a new one.
    await type(nameInput(), "Sky Warden 2");
    expect(saved()).toBe("");
    expect(saveButton().disabled).toBe(false);
  });

  it("rolls a chess name into the field and the preview, ready to be saved", async () => {
    const server = await openProfile();
    const dice = button("Random chess name");
    expect([dice.type, dice.title]).toEqual(["button", "Suggest a chess name"]);
    expect(dice.closest(".field")!.contains(nameInput())).toBe(true);
    await type(nameInput(), "x!");
    expect(nameInput().getAttribute("aria-invalid")).toBe("true");
    const seen: string[] = [];
    for (let i = 0; i < 24; i++) {
      await click(dice);
      const name = nameInput().value;
      expect(CHESS_NAMES).toContain(name);
      expect(seen).not.toContain(name);
      seen.push(name);
      expect(text(preview().querySelector(".profile-name"))).toBe(name);
      expect(text(document.querySelector(".name-row [aria-live]"))).toBe(name);
      expect(nameInput().getAttribute("aria-invalid")).toBe("false");
      expect(saveButton().disabled).toBe(false);
    }
    expect(server.profiles).toEqual([]);
    await click(saveButton());
    await until(() => saved() === "Profile saved");
    expect(server.profiles).toEqual([{ handle: seen.at(-1), avatar: null }]);
    // Never the name that is saved, or there would be nothing to save.
    for (let i = 0; i < 30; i++) {
      await click(dice);
      expect(saveButton().disabled).toBe(false);
    }
    expect(saved()).toBe("");
  });

  it("takes the portrait away again", async () => {
    const server = await openProfile({ handle: "Sky Warden", avatar: "ent" });
    await click(portrait("none"));
    expect(text(preview().querySelector("span.avatar"))).toBe("SW");
    await click(saveButton());
    await until(() => saved() === "Profile saved");
    expect(server.profiles).toEqual([{ handle: "Sky Warden", avatar: null }]);
    expect(portrait("none").checked).toBe(true);
  });

  it("lets George's wallet use the name", async () => {
    const server = new FakeServer();
    server.georges = [ACCOUNT];
    await openProfile({ account: ACCOUNT }, server);
    await type(nameInput(), "George");
    expect(nameInput().getAttribute("aria-invalid")).toBe("false");
    await click(saveButton());
    await until(() => saved() === "Profile saved");
    expect(server.session.handle).toBe("George");
  });

  it("explains it when another wallet asks for that name", async () => {
    await openProfile({ account: ACCOUNT });
    await type(nameInput(), "Geo rge");
    await click(saveButton());
    await until(() => nameNote() === "That name isn’t available for this account. Choose another display name.");
    expect(nameInput().getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(nameInput());
    expect(nameInput().value).toBe("Geo rge");
    expect(saved()).toBe("");
    await type(nameInput(), "Georgia");
    expect(nameNote()).toContain("3–20 characters");
  });

  it("shows any other refusal beside the button, and keeps the changes", async () => {
    const server = await openProfile();
    const refusal = new ApiError("RATE_LIMITED");
    vi.spyOn(server.api, "updateProfile").mockRejectedValueOnce(refusal).mockRejectedValueOnce(new ApiError("BAD_REQUEST"));
    await type(nameInput(), "Sky Warden");
    await click(saveButton());
    const problem = (): string => text(document.querySelector('.profile [role="alert"]'));
    await until(() => problem() === refusal.message);
    await click(saveButton());
    await until(() => problem() === new ApiError("BAD_REQUEST").message);
    expect(nameInput().value).toBe("Sky Warden");
    await click(saveButton());
    await until(() => saved() === "Profile saved");
    expect(document.querySelector('.profile [role="alert"]')).toBeNull();
  });

  it("sends one request at a time, and keeps what is typed meanwhile", async () => {
    const server = await openProfile();
    const real = server.api.updateProfile;
    let answer = (): void => {};
    const update = vi.spyOn(server.api, "updateProfile").mockImplementation(async (body) => {
      await new Promise<void>((done) => (answer = done));
      return real(body);
    });
    await type(nameInput(), "Sky Warden");
    await click(saveButton());
    expect(button("Saving…").disabled).toBe(true);
    await type(nameInput(), "Sky Warden 7");
    await submit(document.querySelector("form.profile"));
    expect(update).toHaveBeenCalledTimes(1);
    answer();
    await until(() => text(profileLink()).endsWith("Profile: Sky Warden"));
    expect(nameInput().value).toBe("Sky Warden 7");
    expect(saveButton().disabled).toBe(false);
  });

  it("fills in the session when it arrives late, but not over what was typed", async () => {
    const server = new FakeServer();
    server.session = { ...server.session, avatar: "elf" };
    let arrive = (): void => {};
    vi.spyOn(server.api, "session").mockImplementation(async () => {
      await new Promise<void>((done) => (arrive = done));
      return server.session;
    });
    const connection = new Connection({ root: new URL("/", location.href), api: server.api, WebSocket: server.WebSocket });
    await show(
      <ServerProvider connection={connection}>
        <Profile />
      </ServerProvider>
    );
    expect(nameInput().value).toBe("");
    expect(nameInput().getAttribute("aria-invalid")).toBe("false");
    expect(text()).toContain("Connecting to the game server…");
    await type(nameInput(), "Early Bird");
    expect(saveButton().disabled).toBe(true);
    arrive();
    await until(() => preview().querySelector(".badge"));
    expect(nameInput().value).toBe("Early Bird");
    expect(portrait("elf").checked).toBe(true);
    expect(saveButton().disabled).toBe(false);
  });
});

/** A choice on the Appearance card. The three groups share some of their names, such as "arcade". */
const pick = (group: "themes" | "boards" | "sets", value: string): HTMLInputElement =>
  document.querySelector<HTMLInputElement>(`.pick.${group} input[value="${value}"]`)!;
const picked = (): (string | undefined)[] => ["themes", "boards", "sets"].map((group) => document.querySelector<HTMLInputElement>(`.pick.${group} input:checked`)?.value);
const labels = (group: string): (string | null | undefined)[] => [...document.querySelectorAll(`.pick.${group} label`)].map((label) => label.lastElementChild?.textContent);
const mini = (): HTMLElement => document.querySelector<HTMLElement>(".looks .mini-board")!;
const files = (within: ParentNode): Set<string> => new Set([...within.querySelectorAll("img")].map((img) => img.getAttribute("src")!.split("/").at(-2)!));
const applied = (): string => text(document.querySelector('.looks [role="status"]'));
const pageTheme = (): string | undefined => document.documentElement.dataset.theme;
const elsewhere = (key: string | null): Promise<void> => act(async () => void window.dispatchEvent(new StorageEvent("storage", { key })));

describe("the theme of the site", () => {
  it("is one of seven, each shown in its own colours, with Arcade ’96 for whoever comes for the first time", async () => {
    await openProfile();
    expect(text(document.querySelector(".looks h2"))).toBe("Appearance");
    expect([...document.querySelectorAll(".looks legend")].map((legend) => legend.textContent)).toEqual(["Site theme", "Board theme", "Piece style"]);
    expect(labels("themes")).toEqual(["Arcade ’96", "Classic", "Obsidian", "Hearth & Timber", "Tactical", "Midnight Cyber", "Grandmaster"]);
    expect([...document.querySelectorAll<HTMLElement>(".theme-swatch")].map(({ dataset }) => dataset.theme)).toEqual(SITE_THEMES.map(({ id }) => id));
    expect(DEFAULT_SITE_THEME).toBe("arcade");
    expect([pageTheme(), ...picked()]).toEqual(["arcade", "arcade", "arcade", "pixel"]);
    expect(text(document.querySelector(".themes .hint"))).toBe("Retro game, modern polish");
  });

  it.each(SITE_THEMES)("changes to $label in one click, with the board and the pieces that go with it", async ({ id, tagline }) => {
    const server = await openProfile();
    // From another one, so the default has something to change as well.
    await click(pick("themes", id === "classic" ? "cyber" : "classic"));
    await click(pick("themes", id));
    const { board, pieces } = THEME_PAIRINGS[id];
    expect([pageTheme(), ...picked()]).toEqual([id, id, board, pieces]);
    expect([mini().dataset.board, [...files(mini())]]).toEqual([board, [pieces]]);
    expect(localStorage.getItem(SITE_THEME_KEY)).toBe(id);
    expect(JSON.parse(localStorage.getItem(LOOKS_KEY)!)).toEqual({ board, pieces });
    expect([applied(), text(document.querySelector(".themes .hint"))]).toEqual(["Applied", tagline]);
    expect(server.profiles).toEqual([]);
    expect(saveButton().disabled).toBe(true);
  });

  it("goes with the pairs that George approved", () => {
    expect(Object.entries(THEME_PAIRINGS).map(([id, { board, pieces }]) => `${id}: ${board}, ${pieces}`)).toEqual([
      "arcade: arcade, pixel",
      "classic: green, cburnett",
      "obsidian: green, chessnut",
      "hearth: walnut, fantasy",
      "tactical: tactical, neon",
      "cyber: cyber, neon",
      "grandmaster: green, cburnett",
    ]);
  });

  it("leaves the board and the pieces to be changed on their own afterwards, one without the other", async () => {
    await openProfile();
    await click(pick("themes", "hearth"));
    await click(pick("boards", "midnight"));
    expect([pageTheme(), ...picked()]).toEqual(["hearth", "hearth", "midnight", "fantasy"]);
    await click(pick("sets", "neon"));
    expect([pageTheme(), ...picked()]).toEqual(["hearth", "hearth", "midnight", "neon"]);
    // A reload keeps all three as they were left.
    restoreSiteTheme();
    restoreLooks();
    expect([pageTheme(), ...picked()]).toEqual(["hearth", "hearth", "midnight", "neon"]);
  });

  it("is on the page before the app is, from the page's own first script", async () => {
    localStorage.setItem(SITE_THEME_KEY, "tactical");
    delete document.documentElement.dataset.theme;
    // Nothing of the app's own code reads the storage here.
    await showApp({ path: "/practice" });
    expect(pageTheme()).toBe("tactical");
  });

  it.each(["", "pink", "light", '"arcade"', "arcade ", "__proto__", '{"id":"hearth"}'])("falls back on Arcade ’96 for %j, in the first script and in the app", async (stored) => {
    localStorage.setItem(SITE_THEME_KEY, stored);
    localStorage.setItem(LOOKS_KEY, "not json");
    await openProfile();
    expect(pageTheme()).toBe("arcade");
    document.documentElement.dataset.theme = "hearth";
    restoreSiteTheme();
    restoreLooks();
    expect([pageTheme(), ...picked()]).toEqual(["arcade", "arcade", "arcade", "pixel"]);
  });

  it("still changes where the storage is switched off", async () => {
    await openProfile();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("no", "QuotaExceededError");
    });
    await click(pick("themes", "cyber"));
    expect([pageTheme(), ...picked()]).toEqual(["cyber", "cyber", "cyber", "neon"]);
  });

  it("follows a choice made in another tab on any page, and storage that was cleared", async () => {
    await showApp();
    expect(document.querySelector(".pick")).toBeNull();
    localStorage.setItem(SITE_THEME_KEY, "grandmaster");
    await elsewhere(SITE_THEME_KEY);
    expect(pageTheme()).toBe("grandmaster");
    localStorage.setItem(SITE_THEME_KEY, "obsidian");
    await elsewhere("something else");
    expect(pageTheme()).toBe("grandmaster");
    localStorage.clear();
    await elsewhere(null);
    expect(pageTheme()).toBe("arcade");
  });

  it("follows another tab on the profile page too, where the choice moves along", async () => {
    await openProfile();
    localStorage.setItem(SITE_THEME_KEY, "hearth");
    localStorage.setItem(LOOKS_KEY, JSON.stringify(THEME_PAIRINGS.hearth));
    await elsewhere(SITE_THEME_KEY);
    await elsewhere(LOOKS_KEY);
    expect([pageTheme(), ...picked()]).toEqual(["hearth", "hearth", "walnut", "fantasy"]);
  });
});

describe("the look of the boards", () => {
  it("offers seven boards and six sets, with the default theme's as the default", async () => {
    await openProfile();
    expect(labels("boards")).toEqual(["Retro Phosphor", "Tournament Green", "Classic Walnut", "Neon Grid", "Stealth Olive", "Dusk Blue", "Midnight Slate"]);
    expect(labels("sets")).toEqual(["Pixel ’96", "Classic", "Modern", "Cyber", "Spatial", "Fantasy"]);
    expect([mini().dataset.board, [...files(mini())]]).toEqual(["arcade", ["pixel"]]);
    // Each tile shows its own set, whatever is chosen.
    expect([...document.querySelectorAll(".sets label")].map((label) => [...files(label)])).toEqual([["pixel"], ["cburnett"], ["chessnut"], ["neon"], ["spatial"], ["fantasy"]]);
  });

  it("changes the preview at once, says so, and asks the server nothing", async () => {
    const server = await openProfile();
    await click(pick("boards", "walnut"));
    await click(pick("sets", "spatial"));
    expect([mini().dataset.board, [...files(mini())]]).toEqual(["walnut", ["spatial"]]);
    expect(applied()).toBe("Applied");
    expect(JSON.parse(localStorage.getItem(LOOKS_KEY)!)).toEqual({ board: "walnut", pieces: "spatial" });
    // The theme stays what it was.
    expect([pageTheme(), localStorage.getItem(SITE_THEME_KEY)]).toEqual(["arcade", null]);
    expect(server.profiles).toEqual([]);
    expect(saveButton().disabled).toBe(true);
  });

  it("reaches every board and every captured piece in the app, and is still there after a reload", async () => {
    localStorage.setItem(LOOKS_KEY, JSON.stringify({ board: "walnut", pieces: "fantasy" }));
    restoreLooks();
    const server = new FakeServer();
    server.lobby = { ...server.lobby, live: [live()] };
    await showApp({ server });
    await until(() => cell("e2"));
    await click(tab("Live games"));
    for (const square of ["e2", "e4", "d7", "d5", "e4", "d5"]) await click(cell(square));
    const boards = () => [...document.querySelectorAll<HTMLElement>("[data-board]")];
    expect(boards().map((each) => each.className)).toEqual(["mini-board", "board-frame"]);
    expect(boards().map((each) => each.dataset.board)).toEqual(["walnut", "walnut"]);
    expect([...files(document.querySelector("main")!)]).toEqual(["fantasy"]);
    await click(button("Open full Practice board"));
    const taken = document.querySelector<HTMLElement>('[data-side="white"] .captured-pieces')!;
    expect([taken.dataset.board, taken.querySelector("img")?.getAttribute("src")]).toEqual(["walnut", "/pieces/fantasy/bP.svg"]);
  });

  it("keeps what someone chose before there were themes", async () => {
    localStorage.setItem(LOOKS_KEY, JSON.stringify({ board: "dusk", pieces: "cburnett" }));
    restoreLooks();
    await openProfile();
    expect([pageTheme(), ...picked()]).toEqual(["arcade", "arcade", "dusk", "cburnett"]);
  });

  it.each(["not json", '{"board":"pink","pieces":7}', "null", "[]"])("falls back on the defaults for %s", async (stored) => {
    localStorage.setItem(LOOKS_KEY, stored);
    restoreLooks();
    await openProfile();
    expect(picked()).toEqual(["arcade", "arcade", "pixel"]);
  });

  it("follows a choice made in another tab", async () => {
    await openProfile();
    localStorage.setItem(LOOKS_KEY, JSON.stringify({ board: "midnight", pieces: "chessnut" }));
    await elsewhere(LOOKS_KEY);
    expect([mini().dataset.board, [...files(mini())]]).toEqual(["midnight", ["chessnut"]]);
  });

  it("has a file for every piece of every set", () => {
    for (const { id } of PIECE_SETS) {
      for (const color of ["white", "black"] as const) {
        for (const type of ["k", "q", "r", "b", "n", "p"] as const) {
          expect(existsSync(resolve(import.meta.dirname, `../public${pieceUrl(color, type, id)}`)), `${id} ${color} ${type}`).toBe(true);
        }
      }
    }
  });
});

describe("the request", () => {
  it("is a PATCH below the app's folder, with an answer that is checked", async () => {
    const session = { handle: "Sky Warden", avatar: "elf", account: null, activeMatchId: null, openSeek: null };
    const send = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => Response.json(session));
    const api = createApi(new URL("https://duskchess.test/app/"), send);
    const connection = new Connection({ root: new URL("https://duskchess.test/app/"), api });
    expect(await connection.updateProfile({ handle: "Sky Warden", avatar: "elf" })).toEqual(session);
    expect(connection.snapshot().session).toEqual(session);
    const [url, init] = send.mock.calls[0]!;
    expect(String(url)).toBe("https://duskchess.test/app/api/profile");
    expect(init).toMatchObject({ method: "PATCH", credentials: "same-origin", headers: { "content-type": "application/json" } });
    expect(JSON.parse(String(init?.body))).toEqual({ handle: "Sky Warden", avatar: "elf" });
    send.mockResolvedValueOnce(Response.json({ ...session, avatar: "dragon" }));
    await expect(api.updateProfile({ handle: "Sky Warden", avatar: "elf" })).rejects.toMatchObject({ code: "UNREADABLE" });
    send.mockResolvedValueOnce(Response.json({ error: "BAD_REQUEST" }, { status: 400 }));
    await expect(api.updateProfile({ handle: "George", avatar: null })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("doesn't undo a login that finished while it was on its way", async () => {
    const server = new FakeServer({ rendering: false });
    const connection = new Connection({ root: new URL("https://duskchess.test/"), api: server.api, WebSocket: server.WebSocket });
    const guest = { ...server.session };
    vi.spyOn(server.api, "updateProfile").mockImplementation(async () => {
      await connection.verify({ account: ACCOUNT } as Parameters<typeof connection.verify>[0]);
      return guest;
    });
    await connection.updateProfile({ handle: "Sky Warden", avatar: null });
    expect(connection.snapshot().session?.account).toBe(ACCOUNT);
  });
});

describe("portraits elsewhere", () => {
  it("stand in the lobby beside tables and live games", async () => {
    const server = new FakeServer();
    server.lobby = {
      seeks: [seek(1, { handle: "Sky Warden", avatar: "elf" }), seek(2)],
      live: [live({ whiteAvatar: "dwarf" })],
      george: { state: "away" },
      publicStakedEnabled: false,
    };
    await showApp({ server });
    await until(() => document.querySelector(".tables li"));
    const shown = (within: string): (string | null)[] =>
      [...document.querySelectorAll(`${within} .avatar`)].map((avatar) => avatar.getAttribute("src") ?? avatar.textContent);
    expect(shown(".tables")).toEqual([avatarUrl("elf"), "G2"]);
    await click(tab("Live games"));
    expect(shown(".live-games")).toEqual([avatarUrl("dwarf"), "G5"]);
  });

  it("stand beside whoever sent an invite", async () => {
    const server = new FakeServer();
    server.invites[CODE] = invite({ handle: "Sky Warden", avatar: "halfling" });
    await showApp({ path: `/join/${CODE}`, server });
    await until(() => document.querySelector(".terms"));
    expect(document.querySelector("h1")?.textContent).toBe("Sky Warden is waiting for you");
    expect(document.querySelector("main .avatar")?.getAttribute("src")).toBe(avatarUrl("halfling"));
  });
});
