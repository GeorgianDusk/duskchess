import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createSocketServer } from "node:net";

export type Reply = Readonly<{ status: number; type: string; body: string | Uint8Array }>;
export const json = (value: unknown, status = 200): Reply => ({ status, type: "application/json", body: JSON.stringify(value) });

const bodyOf = async (request: IncomingMessage): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts);
};

/** A server on this computer only. `answer` gets the whole request, and a throw becomes a 500 with its message. */
export async function listen(
  port: number,
  answer: (request: IncomingMessage, path: string, body: Buffer) => Reply | Promise<Reply>
): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    void bodyOf(request)
      .then((body) => answer(request, decodeURIComponent(new URL(request.url ?? "/", "http://local").pathname), body))
      .catch((error: unknown) => json({ error: error instanceof Error ? error.message : String(error) }, 500))
      .then(({ status, type, body }) => response.writeHead(status, { "content-type": type }).end(body));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const canListen = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = createSocketServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });

/** Somewhere in the block, so that two runs at once rarely look at the same port. */
let tried = Math.floor(Math.random() * 1_000);
/**
 * A free port below the range that outgoing connections use, so nothing takes it while a killed server is down.
 * Each Playwright worker has a block of its own.
 */
export async function freePort(): Promise<number> {
  const first = 21_000 + Number(process.env.TEST_PARALLEL_INDEX ?? 0) * 1_000;
  for (let i = 0; i < 1_000; i++) {
    const port = first + (tried++ % 1_000);
    if (await canListen(port)) return port;
  }
  throw new Error("no free port");
}
