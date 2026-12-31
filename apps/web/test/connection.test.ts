// @vitest-environment jsdom
/** Reconnecting, gaps and resent moves (§3.3): nothing is lost and nothing counts twice. */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection, CROWDED, errorText, RequestError } from "../src/server/connection";
import { ApiError, type Api } from "../src/server/api";
import { ServerProvider } from "../src/server/context";
import { ERROR_CODES } from "@duskchess/protocol";
import { myTable } from "../src/server/state";
import { FakeServer, MATCH, matchView, seek, uuid } from "./fake-server";

let server: FakeServer;
let connection: Connection;

const tick = async (ms = 0): Promise<void> => void (await vi.advanceTimersByTimeAsync(ms));
const state = () => connection.snapshot();

beforeEach(async () => {
  vi.useFakeTimers();
  server = new FakeServer({ rendering: false });
  connection = new Connection({ root: new URL("https://duskchess.test/app/"), api: server.api, WebSocket: server.WebSocket });
  connection.start();
  await tick();
});
afterEach(() => {
  connection.stop();
  vi.useRealTimers();
});

const inGame = async (): Promise<void> => {
  server.matches[MATCH] = matchView();
  connection.follow(MATCH);
  await tick();
};
const moves = () => server.sent("match.move");
const afterE4 = () =>
  matchView({ ply: 1, moves: [{ uci: "e2e4", san: "e4", elapsedMs: 900 }] });

describe("the socket", () => {
  it("opens below the app's folder, after there is a session", () => {
    expect(server.sockets.map((s) => s.url)).toEqual(["wss://duskchess.test/app/ws"]);
    expect(state()).toMatchObject({ link: "online", session: { handle: "Guest 1000" } });
  });

  it("comes back after a drop, waits longer each time, and asks for everything on screen again", async () => {
    connection.openLobby();
    server.watched[uuid(50)] = {
      matchId: uuid(50),
      delaySeconds: 30,
      fen: matchView().startFen,
      lastUci: null,
      clocks: { white: 1, black: 1 },
      end: null,
    };
    connection.watch(uuid(50));
    await inGame();
    const before = server.received.length;
    server.down = true;
    await server.drop();
    expect(state().link).toBe("reconnecting");
    await tick(30_000);
    expect(state().link).toBe("reconnecting");
    server.down = false;
    // The longest wait there is.
    await tick(15_000);
    expect(state().link).toBe("online");
    expect(server.received.slice(before).map((m) => m.t).sort()).toEqual(["lobby.subscribe", "match.state", "spectate.subscribe"]);
  });

  it("tries at once when the browser says the network is back", async () => {
    server.down = true;
    await server.drop();
    await tick(60_000);
    server.down = false;
    connection.hurry();
    await tick();
    expect(state().link).toBe("online");
  });

  it("notices a dead connection by a request that nobody answers", async () => {
    server.answers["seek.join"] = () => ({ silent: true });
    const refused = expect(connection.request("seek.join", { seekId: uuid(1) })).rejects.toMatchObject({ code: "TIMEOUT" });
    await tick(10_000);
    await refused;
    await tick(1_000);
    expect(server.sockets).toHaveLength(2);
    expect(state().link).toBe("online");
  });

  it("fails open requests when the connection drops, and new ones while it is away", async () => {
    server.answers["seek.join"] = () => ({ silent: true });
    const refused = expect(connection.request("seek.join", { seekId: uuid(1) })).rejects.toMatchObject({ code: "OFFLINE" });
    await server.drop();
    await refused;
    await expect(connection.request("seek.join", { seekId: uuid(1) })).rejects.toBeInstanceOf(RequestError);
  });

  it("says that the page is old when it can't read a message", async () => {
    await server.raw(JSON.stringify({ v: 2, t: "lobby.party", seq: 1, d: {} }));
    expect(state().outdated).toBe(true);
  });
});

describe("a socket that died without a word", () => {
  const pings = (): number => server.sent("ping").length;
  const dies = (): void => void (server.answers.ping = () => ({ silent: true }));

  it("is asked after 15 quiet seconds, and left alone while it answers", async () => {
    await tick(14_999);
    expect(pings()).toBe(0);
    await tick(1);
    expect(pings()).toBe(1);
    await tick(60_000);
    expect(pings()).toBe(5);
    expect([server.sockets.length, state().link]).toEqual([1, "online"]);
  });

  it("isn't asked while it has something to say anyway", async () => {
    connection.openLobby();
    for (let i = 1; i <= 6; i++) {
      await tick(10_000);
      await server.push("lobby.seek.upsert", seek(i));
    }
    expect(pings()).toBe(0);
    await tick(14_999);
    expect(pings()).toBe(0);
    await tick(1);
    expect(pings()).toBe(1);
  });

  it("is given up 5 s after the question, says so at once, and is replaced with everything on screen", async () => {
    connection.openLobby();
    await inGame();
    const [old] = server.sockets;
    dies();
    await tick(15_000);
    expect(pings()).toBe(1);
    await tick(4_999);
    expect([state().link, old?.open]).toEqual(["online", true]);
    await tick(1);
    expect([state().link, old?.open]).toEqual(["reconnecting", false]);
    const before = server.received.length;
    delete server.answers.ping;
    await tick(650);
    expect([server.sockets.length, state().link]).toEqual([2, "online"]);
    expect(server.received.slice(before).map((m) => m.t).sort()).toEqual(["lobby.subscribe", "match.state"]);
    // Whatever the browser still says about the old one comes too late.
    old?.onclose?.({ code: 1006 });
    expect(state().link).toBe("online");
  });

  it("counts any message as a sign of life, not only the answer to the question", async () => {
    connection.openLobby();
    await tick();
    dies();
    await tick(17_000);
    await server.push("lobby.seek.upsert", seek(1));
    await tick(5_000);
    expect([server.sockets.length, state().link]).toEqual([1, "online"]);
    // Quiet again from then on: asked after 15 s, and given up after 5 more.
    await tick(10_000);
    expect(pings()).toBe(2);
    await tick(5_000);
    expect(state().link).toBe("reconnecting");
  });

  it("is asked nothing more once the page was left", async () => {
    connection.hurry();
    expect(pings()).toBe(1);
    connection.stop();
    await tick(60_000);
    expect([pings(), server.sockets.length, vi.getTimerCount()]).toEqual([1, 1, 0]);
  });

  it("loses no move that was on its way", async () => {
    await inGame();
    dies();
    server.answers["match.move"] = () => ({ silent: true });
    await tick(14_000);
    connection.move(MATCH, "e2e4");
    await tick(6_000);
    expect(state()).toMatchObject({ link: "reconnecting", matches: { [MATCH]: { pending: { uci: "e2e4" } } } });
    delete server.answers["match.move"];
    delete server.answers.ping;
    await tick(650);
    expect(moves()).toHaveLength(2);
    expect(moves()[1]).toEqual(moves()[0]);
  });

  it.each([
    ["the network is back", () => window.dispatchEvent(new Event("online"))],
    ["the tab is visible again", () => document.dispatchEvent(new Event("visibilitychange"))],
  ])("is asked at once when the browser says that %s", async (_, happens) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(ServerProvider, { connection, children: null })));
    try {
      await tick(3_000);
      happens();
      expect(pings()).toBe(1);
      // It is alive, so nothing changes.
      await tick(5_000);
      expect([server.sockets.length, state().link]).toEqual([1, "online"]);

      dies();
      happens();
      happens();
      expect(pings()).toBe(2);
      await tick(4_999);
      expect(state().link).toBe("online");
      await tick(1);
      expect(state().link).toBe("reconnecting");
      await tick(650);
      expect([server.sockets.length, state().link]).toEqual([2, "online"]);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe("a server that answers but lets no more sockets in", () => {
  /** When each socket was tried and each session asked for, in ms from the drop on. */
  let sockets: number[];
  let sessions: number[];
  beforeEach(async () => {
    // The longest waits, so the limits show.
    vi.spyOn(Math, "random").mockReturnValue(1);
    server.full = true;
    const started = performance.now();
    [sockets, sessions] = [[], []];
    const { session } = server.api;
    vi.spyOn(server.api, "session").mockImplementation(() => (sessions.push(Math.round(performance.now() - started)), session()));
    const { accept } = server;
    vi.spyOn(server, "accept").mockImplementation((socket) => (sockets.push(Math.round(performance.now() - started)), accept.call(server, socket)));
    await server.drop();
  });

  it("waits longer each time, up to 15 s, and asks for the session it already has only every third time", async () => {
    await tick(80_000);
    const waits = sockets.map((at, i) => at - (sockets[i - 1] ?? 0));
    expect(waits).toEqual([650, 1_300, 2_600, 5_200, 10_400, 15_000, 15_000, 15_000]);
    expect(sessions).toEqual([0, 2, 5].map((i) => sockets[i]));
  });

  it("says why after the third time, and takes it back once there is room", async () => {
    await tick(650 + 1_300);
    expect([sockets.length, state().crowded]).toEqual([2, false]);
    await tick(2_600);
    expect([sockets.length, state().crowded, state().link]).toEqual([3, true, "reconnecting"]);
    expect(CROWDED).toBe("Too many Dusk.Chess tabs open, or the server is busy. Close an extra tab or wait a moment.");
    server.full = false;
    await tick(5_200);
    expect(state()).toMatchObject({ crowded: false, link: "online" });
    // An ordinary drop after that starts from the beginning.
    const tried = sockets.length;
    await server.drop();
    await tick(650);
    expect([sockets.length, state().link]).toEqual([tried + 1, "online"]);
  });

  it("tries at once when someone comes back to the tab, but no faster after that", async () => {
    await tick(20_150);
    expect(sockets).toHaveLength(5);
    connection.hurry();
    await tick();
    expect(sockets).toHaveLength(6);
    await tick(14_999);
    expect(sockets).toHaveLength(6);
    await tick(1);
    expect(sockets).toHaveLength(7);
  });

  it("counts a socket that was let in and then turned away with 1013", async () => {
    server.full = false;
    for (const wait of [650, 1_300, 2_600]) {
      await tick(wait);
      expect(state().link).toBe("online");
      await server.drop(1013);
    }
    expect([sockets.length, state().crowded]).toEqual([3, true]);
  });

  it("doesn't blame the tabs when the server is away", async () => {
    server.down = true;
    await tick(120_000);
    expect(state()).toMatchObject({ link: "reconnecting", crowded: false });
    expect(sockets).toEqual([]);
  });

  it("stops blaming them when the server goes away later", async () => {
    await tick(5_000);
    expect(state().crowded).toBe(true);
    server.down = true;
    await tick(60_000);
    expect(state().crowded).toBe(false);
  });

  it("keeps to the wait that a busy server names", async () => {
    const busy = vi.spyOn(server.api, "session").mockRejectedValue(new ApiError("RATE_LIMITED", 9_000));
    await tick(650);
    expect(busy).toHaveBeenCalledTimes(1);
    await tick(8_999);
    expect(busy).toHaveBeenCalledTimes(1);
    await tick(1 + 9_000);
    expect(busy).toHaveBeenCalledTimes(3);
    expect(state().crowded).toBe(true);
  });
});

describe("signing in", () => {
  const LOGIN = { account: "account", message: "signed", signature: "ab".repeat(48) };
  /** The browser's one cookie and the one the server takes. An unknown cookie gets a new guest session, as on the real server. */
  let cookie: string;
  let known: string;
  let sessions: number;
  /** Lets the answer to `verify` arrive, or fail. */
  let answer: (error?: Error) => void;
  /** While set, session requests wait for it. */
  let sessionGate: Promise<void> | null;
  let verified: number;
  let api: Api;

  beforeEach(async () => {
    connection.stop();
    [cookie, known, sessions, verified, sessionGate] = ["guest", "guest", 0, 0, null];
    const guest = server.session;
    api = {
      ...server.api,
      session: async () => {
        sessions++;
        await sessionGate;
        if (cookie !== known) cookie = known = "another guest";
        return { ...guest, handle: cookie, account: cookie === "login" ? LOGIN.account : null };
      },
      verify: async () => {
        verified++;
        await new Promise<void>((resolve, reject) => (answer = (error) => (error ? reject(error) : resolve())));
        cookie = "login";
        return { ...guest, handle: "login", account: LOGIN.account };
      },
    };
    server = new FakeServer({ rendering: false });
    connection = new Connection({ root: new URL("https://duskchess.test/"), api, WebSocket: server.WebSocket });
    connection.start();
    await tick();
    expect([sessions, server.sockets.length, state().link]).toEqual([1, 1, "online"]);
  });

  it("asks for no session when 4001 comes before the login's answer, and comes back as the account", async () => {
    connection.openLobby();
    const login = connection.verify(LOGIN);
    await tick();
    known = "login";
    await server.drop(4001);
    expect(state().link).toBe("reconnecting");
    connection.hurry();
    await tick(30_000);
    connection.hurry();
    await tick();
    expect([sessions, server.sockets.length]).toEqual([1, 1]);

    answer();
    await expect(login).resolves.toMatchObject({ account: LOGIN.account });
    expect(state().session?.account).toBe(LOGIN.account);
    await tick();
    expect([sessions, server.sockets.length, cookie]).toEqual([2, 2, "login"]);
    expect(state()).toMatchObject({ link: "online", session: { handle: "login", account: LOGIN.account } });
    expect(server.sent("lobby.subscribe")).toHaveLength(2);
    await tick(60_000);
    expect([sessions, server.sockets.length]).toEqual([2, 2]);
  });

  it("replaces a socket that is still open when the answer comes, and ignores its late 4001", async () => {
    const [old] = server.sockets;
    const login = connection.verify(LOGIN);
    await tick();
    known = "login";
    answer();
    await login;
    expect(old?.open).toBe(false);
    await tick();
    old?.onclose?.({ code: 4001 });
    await tick(60_000);
    expect([sessions, server.sockets.length, state().link, cookie]).toEqual([2, 2, "online", "login"]);
  });

  it("lets a session request that is already on its way finish before the login is sent", async () => {
    let release = (): void => {};
    sessionGate = new Promise((resolve) => (release = resolve));
    await server.drop();
    await tick(1_000);
    expect(sessions).toBe(2);
    const login = connection.verify(LOGIN);
    await tick(1_000);
    expect(verified).toBe(0);
    release();
    await tick();
    expect(verified).toBe(1);
    known = "login";
    answer();
    await login;
    await tick();
    expect([state().link, state().session?.account, cookie]).toEqual(["online", LOGIN.account, "login"]);
  });

  it("keeps the connection when the login is refused", async () => {
    const login = connection.verify(LOGIN);
    await tick();
    answer(new Error("refused"));
    await expect(login).rejects.toThrow("refused");
    await tick(60_000);
    expect([sessions, server.sockets.length, state().link, state().session?.account]).toEqual([1, 1, "online", null]);
  });

  it("reconnects after a refused login when the connection was lost meanwhile", async () => {
    const login = connection.verify(LOGIN);
    await tick();
    await server.drop();
    answer(new Error("refused"));
    await expect(login).rejects.toThrow("refused");
    await tick();
    expect([sessions, server.sockets.length, state().link]).toEqual([2, 2, "online"]);
  });

  it("stays closed when the page was left before the answer", async () => {
    const login = connection.verify(LOGIN);
    await tick();
    connection.stop();
    answer();
    await login;
    await tick(60_000);
    expect([sessions, server.sockets.length]).toEqual([1, 1]);
  });

  it("gives another tab's login time to store its cookie, whatever the browser says meanwhile", async () => {
    known = "login";
    await server.drop(4001);
    connection.hurry();
    await tick(300);
    connection.hurry();
    await tick();
    expect(sessions).toBe(1);
    cookie = "login";
    await tick(500);
    expect([sessions, state().link, state().session?.account, cookie]).toEqual([2, "online", LOGIN.account, "login"]);
    // Only that one wait is protected.
    await server.drop();
    connection.hurry();
    await tick();
    expect(sessions).toBe(3);
  });

  describe("in another tab of this browser", () => {
    /** Reaches every other open channel of the same name a moment later, as the browser's does. */
    class FakeChannel {
      static open = new Set<FakeChannel>();
      onmessage: ((event: { data: unknown }) => void) | null = null;
      readonly name: string;
      constructor(name: string) {
        this.name = name;
        FakeChannel.open.add(this);
      }
      postMessage(message: unknown): void {
        if (!FakeChannel.open.has(this)) throw new Error("the channel is closed");
        const data: unknown = structuredClone(message);
        for (const other of FakeChannel.open) {
          if (other !== this && other.name === this.name) queueMicrotask(() => FakeChannel.open.has(other) && other.onmessage?.({ data }));
        }
      }
      close(): void {
        FakeChannel.open.delete(this);
      }
    }
    /** The second tab: a page and sockets of its own, but the same cookie. */
    let peer: Connection;
    let peerServer: FakeServer;
    const peerState = () => [peer.snapshot().link, peer.snapshot().session?.account ?? null];

    beforeEach(async () => {
      connection.stop();
      vi.stubGlobal("BroadcastChannel", FakeChannel);
      connection.start();
      peerServer = new FakeServer({ rendering: false });
      peer = new Connection({ root: new URL("https://duskchess.test/"), api, WebSocket: peerServer.WebSocket });
      peer.start();
      await tick();
      expect([state().link, ...peerState()]).toEqual(["online", "online", null]);
      sessions = 0;
    });
    afterEach(() => {
      peer.stop();
      connection.stop();
      vi.unstubAllGlobals();
      expect(FakeChannel.open.size).toBe(0);
    });

    /** The server has taken the login, and closes the sockets of both tabs before it answers. */
    const accepted = async (): Promise<void> => {
      known = "login";
      await server.drop(4001);
      await peerServer.drop(4001);
    };

    it("waits for a slow login however long its answer takes, and then comes back as the account", async () => {
      const login = connection.verify(LOGIN);
      await tick();
      await accepted();
      await tick(700);
      peer.hurry();
      await tick(800);
      expect([sessions, peerServer.sockets.length, cookie]).toEqual([0, 1, "guest"]);
      expect(peerState()).toEqual(["reconnecting", null]);

      answer();
      await login;
      await tick();
      expect(peerState()).toEqual(["online", LOGIN.account]);
      expect(state()).toMatchObject({ link: "online", session: { account: LOGIN.account } });
      // Once for each tab, and neither replaced the cookie of the login.
      expect([sessions, peerServer.sockets.length, cookie]).toEqual([2, 2, "login"]);
      await tick(60_000);
      expect([sessions, peerServer.sockets.length]).toEqual([2, 2]);
    });

    it("replaces a socket whose 4001 hasn't come yet, and ignores it when it does", async () => {
      const [old] = peerServer.sockets;
      const login = connection.verify(LOGIN);
      await tick();
      known = "login";
      answer();
      await login;
      await tick();
      expect(old?.open).toBe(false);
      old?.onclose?.({ code: 4001 });
      await tick(60_000);
      expect([...peerState(), peerServer.sockets.length, cookie]).toEqual(["online", LOGIN.account, 2, "login"]);
    });

    it("stays connected when the login is refused, and reconnects then if it was cut off meanwhile", async () => {
      let login = connection.verify(LOGIN);
      await tick();
      answer(new Error("refused"));
      await expect(login).rejects.toThrow("refused");
      await tick(60_000);
      expect([sessions, peerServer.sockets.length, ...peerState()]).toEqual([0, 1, "online", null]);

      login = connection.verify(LOGIN);
      await tick();
      await peerServer.drop();
      await tick(5_000);
      expect(sessions).toBe(0);
      answer(new Error("refused"));
      await expect(login).rejects.toThrow("refused");
      await tick();
      expect([sessions, peerServer.sockets.length, ...peerState()]).toEqual([1, 2, "online", null]);
    });

    it("waits at most 15 s for a tab that was closed in the middle of its login", async () => {
      void connection.verify(LOGIN);
      await tick();
      await accepted();
      connection.stop();
      cookie = "login";
      await tick(14_900);
      expect([sessions, peerState()[0]]).toEqual([0, "reconnecting"]);
      await tick(100);
      expect([sessions, ...peerState()]).toEqual([1, "online", LOGIN.account]);
    });

    it("knows a table that another tab opened as its own, before or after the server lists it", async () => {
      for (const each of [connection, peer]) each.openLobby();
      await tick();
      for (const [n, first] of [[1, "news"], [2, "list"]] as const) {
        const list = (): Promise<void> => peerServer.push("lobby.seek.upsert", seek(n));
        server.answers["seek.create"] = () => ({ ack: { seekId: uuid(n), code: "ABCDEFGH01" } });
        if (first === "list") await list();
        expect(myTable(peer.snapshot())).toBeNull();
        await connection.createTable({ kind: "CASUAL", visibility: "PUBLIC", time: "3+0", side: "random", stakeLux: "0" });
        await tick();
        if (first === "news") await list();
        expect(myTable(peer.snapshot())?.seekId).toBe(uuid(n));
        await peerServer.push("lobby.seek.remove", { seekId: uuid(n), version: 2 });
        expect(myTable(peer.snapshot())).toBeNull();
      }
      // Somebody else's stays somebody else's.
      await peerServer.push("lobby.seek.upsert", seek(3));
      expect(myTable(peer.snapshot())).toBeNull();
    });

    it("passes on a table that only its session tells it about", async () => {
      peer.openLobby();
      await tick();
      await peerServer.push("lobby.seek.upsert", seek(4));
      expect(peer.snapshot().lobby?.seeks).toHaveLength(1);
      expect(myTable(peer.snapshot())).toBeNull();
      api = Object.assign(api, { session: async () => ({ ...server.session, openSeek: { seekId: uuid(4), code: "ABCDEFGH04" } }) });
      await server.drop();
      await tick(650);
      expect(myTable(peer.snapshot())?.seekId).toBe(uuid(4));
    });

    it("does nothing more once the page was left", async () => {
      const login = connection.verify(LOGIN);
      await tick();
      await accepted();
      peer.stop();
      answer();
      await login;
      await tick(60_000);
      expect(peerServer.sockets).toHaveLength(1);
      expect(peer.snapshot().session?.account).toBeNull();
    });
  });
});

describe("a move", () => {
  it("shows at once and is settled by the server's answer", async () => {
    await inGame();
    connection.move(MATCH, "e2e4");
    expect(state().matches[MATCH]?.pending).toMatchObject({ ply: 1, uci: "e2e4" });
    await tick();
    expect(moves()).toHaveLength(1);
    await server.push("match.move", { matchId: MATCH, ply: 1, uci: "e2e4", san: "e4", elapsedMs: 900, clocks: { white: 180_000, black: 180_000, running: null } });
    expect(state().matches[MATCH]).toMatchObject({ pending: null, view: { ply: 1 } });
  });

  it("is sent again under the same ID when the connection dropped before it counted", async () => {
    await inGame();
    server.answers["match.move"] = () => ({ silent: true });
    connection.move(MATCH, "e2e4");
    await tick();
    await server.drop();
    expect(state().matches[MATCH]?.pending?.uci).toBe("e2e4");
    delete server.answers["match.move"];
    await tick(1_000);
    expect(moves()).toHaveLength(2);
    expect(moves()[1]).toEqual(moves()[0]);
  });

  it("isn't sent again when the server had already counted it", async () => {
    await inGame();
    server.answers["match.move"] = () => ({ silent: true });
    connection.move(MATCH, "e2e4");
    await tick();
    server.matches[MATCH] = afterE4();
    await server.drop();
    await tick(1_000);
    expect(moves()).toHaveLength(1);
    expect(state().matches[MATCH]).toMatchObject({ pending: null, view: { ply: 1 } });
  });

  it("made while offline goes out with the next connection", async () => {
    await inGame();
    server.down = true;
    await server.drop();
    connection.move(MATCH, "e2e4");
    expect(moves()).toHaveLength(0);
    server.down = false;
    await tick(2_000);
    expect(moves()).toHaveLength(1);
  });

  it.each([
    ["RATE_LIMITED", { error: "RATE_LIMITED", retryAfterMs: 300 }],
    ["SERVER_RESTARTING", { error: "SERVER_RESTARTING", retryAfterMs: 1_000 }],
  ] as const)("is tried again after %s", async (_, reply) => {
    await inGame();
    server.answers["match.move"] = () => reply;
    connection.move(MATCH, "e2e4");
    await tick(100);
    expect(state().matches[MATCH]?.pending).not.toBeNull();
    delete server.answers["match.move"];
    await tick(1_500);
    expect(moves().length).toBeGreaterThan(1);
    expect(new Set(moves().map((m) => m.clientMoveId)).size).toBe(1);
  });

  it("waits while the clocks are paused and goes out when they run again", async () => {
    await inGame();
    server.answers["match.move"] = () => ({ silent: true });
    connection.move(MATCH, "e2e4");
    await tick();
    await server.drop();
    server.matches[MATCH] = matchView({ pausedByServer: true });
    delete server.answers["match.move"];
    await tick(1_000);
    expect(moves()).toHaveLength(1);
    await server.push("match.state", matchView());
    await tick();
    expect(moves()).toHaveLength(2);
  });

  it("is taken back when the server refuses it, with the reason", async () => {
    await inGame();
    server.answers["match.move"] = () => ({ error: "ILLEGAL_MOVE" });
    connection.move(MATCH, "e2e4");
    await tick();
    expect(state().matches[MATCH]).toMatchObject({ pending: null, moveError: "ILLEGAL_MOVE", view: { ply: 0 } });
  });

  it("can't be made twice for one turn", async () => {
    await inGame();
    server.answers["match.move"] = () => ({ silent: true });
    connection.move(MATCH, "e2e4");
    connection.move(MATCH, "d2d4");
    await tick();
    expect(moves().map((m) => m.uci)).toEqual(["e2e4"]);
  });
});

describe("a missed message", () => {
  const reply = { matchId: MATCH, ply: 2, uci: "e7e5", san: "e5", elapsedMs: 800, clocks: { white: 180_000, black: 180_000, running: "white" as const } };

  it("in a game makes the page ask for the whole game", async () => {
    await inGame();
    const asked = server.sent("match.state").length;
    server.lose("match.move", { ...reply, ply: 1 });
    server.matches[MATCH] = matchView({ ply: 2, moves: [...afterE4().moves, { uci: "e7e5", san: "e5", elapsedMs: 800 }] });
    await server.push("match.move", reply);
    await tick();
    expect(server.sent("match.state")).toHaveLength(asked + 1);
    expect(state().matches[MATCH]?.view.moves).toHaveLength(2);
  });

  it("in the lobby makes the page subscribe again", async () => {
    connection.openLobby();
    await tick();
    server.lobby = { ...server.lobby, seeks: [seek(1), seek(2)] };
    server.lose("lobby.seek.upsert", seek(1));
    await server.push("lobby.seek.upsert", seek(2));
    await tick();
    expect(server.sent("lobby.subscribe")).toHaveLength(2);
    expect(state().lobby?.seeks.map((s) => s.handle)).toEqual(["Guest 1", "Guest 2"]);
  });

  it("isn't suspected when every number follows the last", async () => {
    connection.openLobby();
    await tick();
    for (let i = 1; i <= 5; i++) await server.push("lobby.seek.upsert", seek(i));
    await server.push("lobby.seek.remove", { seekId: uuid(3), version: 2 });
    await tick();
    expect(server.sent("lobby.subscribe")).toHaveLength(1);
    expect(state().lobby?.seeks.map((s) => s.handle)).toEqual(["Guest 1", "Guest 2", "Guest 4", "Guest 5"]);
  });
});

it("has words for every refusal, without codes in them", () => {
  for (const code of [...ERROR_CODES, "OFFLINE", "TIMEOUT"] as const) {
    const said = errorText(code, 2_400);
    expect(said, code).toMatch(/^[A-Z].*\.$/);
    expect(said, code).not.toMatch(/[A-Z]{2,}_|undefined|null/);
  }
  expect(errorText("RATE_LIMITED", 2_400)).toContain("in 3 s");
  expect(errorText("SEEK_LIMIT")).toBe("Someone on your network already has a table open. Join that one or wait for it to close.");
});
