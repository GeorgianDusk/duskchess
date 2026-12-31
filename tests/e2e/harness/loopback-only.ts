/**
 * Loaded before the game server and everything it starts. A connection to any other computer fails and leaves a mark
 * in the log that fails the test.
 */
import net from "node:net";

export const BLOCKED = "E2E BLOCKED A CONNECTION TO";
const LOCAL = new Set(["127.0.0.1", "::1", "localhost"]);

type Connect = (this: net.Socket, ...args: unknown[]) => net.Socket;
const prototype = net.Socket.prototype as unknown as { connect: Connect };
const { connect } = prototype;
prototype.connect = function (...args) {
  // `net.connect` passes one array of [options, callback], and other callers pass the arguments themselves.
  const given: unknown[] = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const options = (typeof given[0] === "object" && given[0] !== null ? given[0] : { host: given[1] }) as { host?: unknown; path?: unknown };
  const host = typeof options.host === "string" ? options.host : "localhost";
  if (options.path || LOCAL.has(host)) return connect.apply(this, args);
  process.stderr.write(`${BLOCKED} ${host}\n`);
  return this.destroy(new Error(`${BLOCKED} ${host}`));
};
