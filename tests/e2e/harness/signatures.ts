/**
 * Test signatures. Each is a real point of BLS12-381 G1, because the compiled driver refuses anything else, and it
 * depends on every byte of the message. Whoever checks one computes it again, so a signature for another match,
 * outcome, hash or account fails here just as it does on chain. This is no BLS: the key is not secret.
 */
import { accountToHex } from "@dusk-network/connect";
import { createHash } from "node:crypto";

const P = 0x1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaabn;
const R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;
type Point = Readonly<{ x: bigint; y: bigint }>;
const G: Point = {
  x: 0x17f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bbn,
  y: 0x08b3f481e3aaa0f1a09e30ed741d8ae4fcf5e095d5d00af600db18cb2c04b3edd03cc744a2888ae40caa232946c5e7e1n,
};

const mod = (n: bigint): bigint => ((n % P) + P) % P;
function inverse(n: bigint): bigint {
  let [a, b, x, y] = [mod(n), P, 1n, 0n];
  while (a !== 0n) {
    const q = b / a;
    [a, b, x, y] = [b % a, a, y - q * x, x];
  }
  return mod(y);
}
function add(a: Point | null, b: Point): Point {
  if (!a) return b;
  const slope = a.x === b.x ? mod(3n * a.x * a.x * inverse(2n * a.y)) : mod((b.y - a.y) * inverse(b.x - a.x));
  const x = mod(slope * slope - a.x - b.x);
  return { x, y: mod(slope * (a.x - x) - a.y) };
}

export function sign(signer: string, message: Uint8Array): Uint8Array {
  const digest = createHash("sha256").update(`duskchess e2e key of ${signer}`).update(message).digest("hex");
  let scalar = (BigInt(`0x${digest}`) % (R - 1n)) + 1n;
  let sum: Point | null = null;
  for (let power = G; scalar > 0n; scalar >>= 1n, power = add(power, power)) if (scalar & 1n) sum = add(sum, power);
  const { x, y } = sum!;
  const out = Buffer.from(x.toString(16).padStart(96, "0"), "hex");
  // The usual compressed form: one flag for "compressed" and one for the larger y.
  out[0]! |= 0x80 | (y > (P - 1n) / 2n ? 0x20 : 0);
  return out;
}

const u64 = (value: bigint): Buffer => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
};
export const keyBytes = (account: string): Buffer => Buffer.from(accountToHex(account).slice(2), "hex");

/** What Dusk Wallet signs for `signAuth`: a public transaction that can never be valid, with the text as its memo. */
export const authPayload = (account: string, message: string): Buffer =>
  Buffer.concat([Buffer.of(0), keyBytes(account), ...[0n, 0n, 1n, 1n, 0n].map(u64), Buffer.from(message, "utf8")]);

export const OUTCOME_CODES = { WhiteWin: 1, BlackWin: 2, Draw: 3, Void: 4 } as const;
export type Outcome = keyof typeof OUTCOME_CODES;

export type Attested = Readonly<{ contractId: string; matchId: string; white: string; black: string; stakeLux: bigint; gameHash: string }>;
/** The 317-byte attestation defined in crates/escrow-types. Without an outcome it is the message that commits a game hash. */
export const attestation = (a: Attested, outcome: Outcome | null): Buffer =>
  Buffer.concat([
    Buffer.from(outcome ? "DUSKCHESS_ESCROW_V1" : "DUSKCHESS_VERIFY_V1", "ascii"),
    Buffer.of(2),
    Buffer.from(a.contractId, "hex"),
    Buffer.from(a.matchId, "hex"),
    keyBytes(a.white),
    keyBytes(a.black),
    u64(a.stakeLux),
    Buffer.of(outcome ? OUTCOME_CODES[outcome] : 0),
    Buffer.from(a.gameHash, "hex"),
  ]);
