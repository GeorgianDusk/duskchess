import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { every } from "../src/clock.ts";
import { Hub, MAX_BUFFERED_BYTES } from "../src/hub.ts";
import { Cooldowns, RateLimiter } from "../src/limits.ts";
import { Spectators, type Frame } from "../src/spectators.ts";
import { TestClock } from "./helpers.ts";

const nobody = { onOnline: vi.fn(), onOffline: vi.fn(), onGone: vi.fn() };
afterEach(() => vi.clearAllMocks());

describe("Hub", () => {
  const socket = (bufferedAmount = 0) =>
    ({ OPEN: 1, readyState: 1, bufferedAmount, send: vi.fn(), terminate: vi.fn(), close: vi.fn(), ping: vi.fn() }) as unknown as WebSocket & Record<"send" | "terminate" | "close", ReturnType<typeof vi.fn>>;
  const visitor = { id: "a", handle: "Guest 1", avatar: null, account: null };

  it("updates every socket sharing a profile and leaves other sessions alone", () => {
    const hub = new Hub(new TestClock(), nobody);
    const tabs = ["a", "a", "b"].map((id) => hub.add(socket(), { ...visitor, id }, "ip", Buffer.alloc(32)));
    hub.updateProfile({ id: "a", handle: "Moss", avatar: "ent" });
    expect(tabs.map((c) => [c.visitor.handle, c.visitor.avatar])).toEqual([["Moss", "ent"], ["Moss", "ent"], ["Guest 1", null]]);
    hub.close(1000);
  });

  it("drops a client once 256 KB is waiting for it", () => {
    const hub = new Hub(new TestClock(), nobody);
    const [fine, slow] = [socket(MAX_BUFFERED_BYTES), socket(MAX_BUFFERED_BYTES + 1)];
    for (const s of [fine, slow]) hub.ack(hub.add(s, visitor, "ip", Buffer.alloc(32)), "00112233-4455-6677-8899-aabbccddeeff");
    expect(fine.terminate).not.toHaveBeenCalled();
    expect(slow.terminate).toHaveBeenCalledOnce();
    hub.close(1012);
    expect(fine.close).toHaveBeenCalledWith(1012);
  });

  it("reports a visitor as online or away once, however many sockets they have", () => {
    const hub = new Hub(new TestClock(), nobody);
    const [first, second] = [hub.add(socket(), visitor, "ip", Buffer.alloc(32)), hub.add(socket(), { ...visitor, account: "x" }, "ip", Buffer.alloc(32))];
    expect(first.visitor).toBe(second.visitor);
    expect(first.visitor.account).toBe("x");
    hub.remove(first);
    expect(nobody.onOffline).not.toHaveBeenCalled();
    hub.remove(second);
    hub.remove(second);
    expect([nobody.onOnline.mock.calls.length, nobody.onOffline.mock.calls.length]).toEqual([1, 1]);
    hub.close(1000);
  });

  it("closes every socket of one session and forgets them at once, and nobody else's", () => {
    const hub = new Hub(new TestClock(), nobody);
    const sockets = [socket(), socket(), socket()];
    const [first, second, other] = sockets.map((s, i) => hub.add(s, i < 2 ? visitor : { ...visitor, id: "b" }, "ip", Buffer.alloc(32)));
    hub.closeSession("a");
    expect(sockets.map((s) => s.close.mock.calls)).toEqual([[[4001]], [[4001]], []]);
    expect([first, second, other].map((conn) => hub.has(conn!))).toEqual([false, false, true]);
    expect([hub.isOnline("a"), hub.isOnline("b"), hub.size]).toEqual([false, true, 1]);
    expect(nobody.onOffline).toHaveBeenCalledOnce();
    hub.closeSession("nobody");
    hub.close(1000);
  });
});

it("rate limits refill over time and count each visitor apart", async () => {
  const clock = new TestClock();
  const limiter = new RateLimiter(clock);
  const taken = (key: string) => Array.from({ length: 8 }, () => limiter.take("seekCreateSession", key)).filter((w) => w === 0).length;
  expect([taken("a"), taken("a"), taken("b")]).toEqual([6, 0, 6]);
  expect(limiter.take("seekCreateSession", "a")).toBeGreaterThan(9_000);
  await clock.advance(20_000);
  expect(taken("a")).toBe(2);
  await clock.advance(121_000);
  limiter.prune();
  expect(taken("a")).toBe(6);
});

it("cooldowns need two misses within 10 minutes, on any one of the keys", async () => {
  const clock = new TestClock();
  const cooldowns = new Cooldowns(clock);
  cooldowns.miss(["session:a", "ip:1"]);
  await clock.advance(601_000);
  cooldowns.miss(["session:a", "ip:1"]);
  expect(cooldowns.left(["session:a", "ip:1"])).toBe(0);
  cooldowns.miss(["session:b", "ip:1"]);
  expect(cooldowns.left(["session:b"])).toBe(0);
  expect(cooldowns.left(["session:b", "ip:1"])).toBeGreaterThan(299_000);
  await clock.advance(300_000);
  cooldowns.prune();
  expect(cooldowns.left(["ip:1"])).toBe(0);
}, 30_000);

it("the delayed stream releases each frame at its own time, 60 s late for staked games", async () => {
  const clock = new TestClock();
  const shown: string[] = [];
  const stream = new Spectators(clock, (_, frame) => shown.push(frame.fen));
  const frame = (fen: string, end: Frame["end"] = null): Frame => ({ fen, lastUci: null, clocks: { white: 1, black: 1 }, end });
  stream.start({ matchId: "m", white: "a", black: "b", whiteAvatar: null, blackAvatar: null, time: "3+0", kind: "STAKED", visibility: "PUBLIC" }, frame("start"), clock.nowNs());
  await clock.advance(10_000);
  stream.push("m", frame("one"), clock.nowNs());
  await clock.advance(10_000);
  stream.push("m", frame("two", { result: 1, termination: 1, gameHash: "x" }), clock.nowNs());
  await clock.advance(39_000);
  expect([shown, stream.cards()]).toEqual([[], []]);
  await clock.advance(1_100);
  expect(shown).toEqual(["start"]);
  expect(stream.cards()).toMatchObject([{ fen: "start", delaySeconds: 60 }]);
  await clock.advance(10_000);
  expect(shown).toEqual(["start", "one"]);
  await clock.advance(10_000);
  expect(shown).toEqual(["start", "one", "two"]);
  expect([stream.cards(), stream.frame("m")?.frame.fen]).toEqual([[], "two"]);
  await clock.advance(300_100);
  expect(stream.frame("m")).toBeNull();
}, 30_000);

it("a loop never overlaps itself, survives an error and waits when it is stopped", async () => {
  const clock = new TestClock();
  const errors: unknown[] = [];
  let running = 0;
  let runs = 0;
  const loop = every(
    clock,
    5,
    async () => {
      expect(++running).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 15));
      running--;
      if (++runs === 1) throw new Error("once");
    },
    (error) => errors.push(error)
  );
  await expect.poll(() => runs).toBeGreaterThanOrEqual(3);
  await loop.stop();
  expect(running).toBe(0);
  const after = runs;
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect([runs, errors.length]).toEqual([after, 1]);
});
