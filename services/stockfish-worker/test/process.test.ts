/** What the engine's process gets to see, who may ask the worker, and how it stops. */
import { analyzeResponse } from "@duskchess/protocol/engine";
import type { FastifyInstance } from "fastify";
import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UciEngine } from "../src/engine.ts";
import { GAME } from "./games.ts";
import { FAKE, worker } from "./worker.ts";

afterEach(() => vi.unstubAllEnvs());

describe("the engine's process", () => {
  it("sees none of our secrets", async () => {
    vi.stubEnv("ENGINE_TOKEN", "a-secret-of-the-worker");
    vi.stubEnv("DATABASE_URL", "postgresql://x");
    const reply = await worker("env").app.inject("/healthz");
    const names = (reply.json().engine as string).split(" ").map((name) => name.toUpperCase());
    expect(names).toContain("PATH");
    // Windows itself adds a few that say who and where the user is.
    const windows = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR", "WSLENV"];
    expect(names.filter((name) => !["PATH", "FAKE_ENGINE", "FAKE_GAME", ...windows].includes(name))).toEqual([]);
  });

  it("is told one command per line and never two", async () => {
    const engine = await UciEngine.start({ bin: process.execPath, args: [FAKE], env: { FAKE_GAME: "e2e4" } }, AbortSignal.timeout(10_000));
    for (const bad of ["8/8\nquit", "8/8\rquit", "8/8\0"]) {
      await expect(engine.search(bad, [], { nodes: 1, multiPv: 1 })).rejects.toThrow(/line break/);
      await expect(engine.search("8/8", [bad], { nodes: 1, multiPv: 1 })).rejects.toThrow(/line break/);
      await expect(engine.search("8/8", [], { nodes: 1, multiPv: 1, only: bad })).rejects.toThrow(/line break/);
    }
    expect(await engine.search("8/8", [], { nodes: 1, multiPv: 1 })).toHaveLength(1);
    await engine.close();
  });
});

it("lets nobody in without its token, not even to the health check", async () => {
  const token = "engine-token-of-32-characters-xx";
  const { app } = worker("ok", { ENGINE_TOKEN: token });
  const ask = async (authorization?: string) => {
    const headers = authorization === undefined ? {} : { authorization };
    const [health, analysis] = [await app.inject({ url: "/healthz", headers }), await app.inject({ method: "POST", url: "/v1/analyze", payload: GAME, headers })];
    return [health.statusCode, analysis.statusCode];
  };
  for (const wrong of [undefined, "", "Bearer", `Bearer ${token}x`, `Basic ${token}`, token]) expect(await ask(wrong)).toEqual([401, 401]);
  expect(await ask(`Bearer ${token}`)).toEqual([200, 200]);
});

describe("stopping", () => {
  const listen = async (mode: string) => {
    const { app } = worker(mode);
    await app.listen({ host: "127.0.0.1", port: 0 });
    return { app, url: app.listeningOrigin, port: (app.server.address() as AddressInfo).port };
  };
  const timed = async (app: FastifyInstance): Promise<number> => {
    const began = performance.now();
    await app.close();
    return performance.now() - began;
  };

  it("stops a running search on client disconnect and lets the next game through", async () => {
    const { app, analyze, become } = worker("hang", { JOB_TIMEOUT_MS: "90000" });
    const searching = vi.spyOn(UciEngine.prototype, "search");
    const client = new AbortController();
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const response = fetch(`${app.listeningOrigin}/v1/analyze`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(GAME), signal: client.signal,
      }).catch((error: Error) => error.name);
      await expect.poll(() => searching.mock.calls.length).toBe(1);
      become("ok");
      client.abort();
      expect(await response).toBe("AbortError");
      expect((await analyze()).body.status).toBe("CLEAR");
    } finally {
      searching.mockRestore();
      client.abort();
      await app.close();
    }
  }, 8_000);

  it("doesn't wait for a game that is being analysed, and hangs up after the answer", async () => {
    const { app, url } = await listen("hang");
    // `fetch` keeps its connection for the next request, as the game server's does.
    const reply = fetch(`${url}/v1/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(GAME) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await timed(app)).toBeLessThan(4_000);
    const answer = await reply;
    expect(answer.headers.get("connection")).toBe("close");
    expect(analyzeResponse.parse(await answer.json())).toMatchObject({ status: "FAILED", error: "STOPPING" });
  });

  it("doesn't wait for clients that keep a connection, or that never asked anything", async () => {
    const { app, url, port } = await listen("ok");
    await (await fetch(`${url}/healthz`)).text();
    const silent = connect(port, "127.0.0.1");
    silent.on("error", () => {});
    await once(silent, "connect");
    expect(await timed(app)).toBeLessThan(4_000);
    silent.destroy();
  });
});
