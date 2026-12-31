/**
 * Stands in for `crates/chain-helper`: the same arguments, output and exit codes. The game server starts it as a
 * child process. `submit` takes the four calls anybody may make and never sends a deposit.
 */
import { parseArgs } from "node:util";
import type { Sent } from "./node.ts";
import { sign } from "./signatures.ts";

const text = { type: "string" } as const;
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    account: text,
    "message-hex": text,
    "signature-hex": text,
    "node-url": text,
    "contract-id": text,
    fn: text,
    "args-hex": text,
    "min-nonce": text,
  },
});
const given = (name: keyof typeof values): string => {
  const value = values[name];
  if (value === undefined) throw new Error(`--${name} is missing`);
  return value;
};

if (positionals[0] === "verify-auth") {
  const expected = Buffer.from(sign(given("account"), Buffer.from(given("message-hex"), "hex"))).toString("hex");
  const ok = given("signature-hex") === expected;
  console.log(JSON.stringify({ ok }));
  process.exitCode = ok ? 0 : 1;
} else if (positionals[0] === "submit") {
  const fnName = given("fn");
  if (!["begin_verification", "settle", "expire", "claim_for"].includes(fnName)) throw new Error("function not permitted");
  const signer = process.env.E2E_GAS_ACCOUNT;
  if (!signer) throw new Error("no gas account");
  const post = async (path: string, body?: string): Promise<Record<string, unknown>> => {
    const reply = await fetch(`${given("node-url").replace(/\/$/, "")}/on/${path}`, { method: "POST", ...(body ? { body } : {}) });
    const answer = (await reply.json()) as Record<string, unknown>;
    if (!reply.ok) throw new Error(`the node refused: ${String(answer.error)}`);
    return answer;
  };
  const { next_nonce: next } = await post(`account:${signer}/status`);
  const nonce = Math.max(Number(next), Number(values["min-nonce"] ?? 0));
  const sent: Sent = {
    signer,
    nonce: String(nonce),
    gasLimit: "30000000",
    gasPrice: "1",
    deposit: "0",
    contractId: given("contract-id"),
    fnName,
    data: given("args-hex"),
  };
  const { hash } = await post("transactions/propagate", JSON.stringify(sent));
  console.log(JSON.stringify({ txHash: hash, nonce }));
} else throw new Error("unknown command");
