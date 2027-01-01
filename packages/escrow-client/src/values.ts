/** Exact values: hex, base58, u64 and LUX. Nothing here rounds, and nothing accepts an unsafe number. */
import { accountToHex, bytesToHex, formatLuxToDusk, hexToBytes } from "@dusk-network/connect";

export const U64_MAX = (1n << 64n) - 1n;

/** Bad input from a person or a bad answer from the driver. The message is safe to show. */
export class ValueError extends Error {
  override readonly name = "ValueError";
}

/** A u64 from driver output: a bigint, a safe integer, or canonical decimal text. */
export function toU64(value: unknown, label = "value"): bigint {
  let n: bigint;
  if (typeof value === "bigint") n = value;
  else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new ValueError(`${label} is not an exact integer.`);
    n = BigInt(value);
  } else if (typeof value === "string" && /^(?:0|[1-9]\d{0,19})$/.test(value)) n = BigInt(value);
  else throw new ValueError(`${label} is not a whole number.`);
  if (n < 0n || n > U64_MAX) throw new ValueError(`${label} is outside the u64 range.`);
  return n;
}

/** A stake in LUX. The upper limit belongs to the contract, so `evaluateAction` checks it against `get_status()`. */
export function validateStakeLux(value: unknown): bigint {
  const lux = toU64(value, "The entry");
  if (lux === 0n) throw new ValueError("The entry must be more than zero.");
  return lux;
}

export const formatDusk = (lux: bigint): string => `${formatLuxToDusk(lux)} DUSK`;

/** 64 lowercase hex characters without 0x, or an error naming what was wrong. */
export function parseBytes32Hex(value: string, label: string): string {
  const hex = value.trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new ValueError(`${label} must be 64 hex characters.`);
  return hex;
}

/** `[u8; 32]` as the driver needs it. A raw Uint8Array would serialise as an object and fail. */
export function bytes32(hex: string): number[] {
  const bytes = Array.from(hexToBytes(hex));
  if (bytes.length !== 32) throw new ValueError("Expected 32 bytes.");
  return bytes;
}

/** Hex of a `[u8; 32]` that the driver returned as an array of numbers. */
export function hexOfBytes32(value: unknown, label: string): string {
  if (!Array.isArray(value) || value.length !== 32) throw new ValueError(`${label} is not 32 bytes.`);
  try {
    return bytesToHex(value as number[]);
  } catch {
    throw new ValueError(`${label} is not 32 bytes.`);
  }
}

/** A public Dusk account: base58 of 96 bytes. */
export function parseAccount(value: string, label?: string): string {
  const account = value.trim();
  try {
    accountToHex(account);
  } catch {
    throw new ValueError(
      label ? `${label}'s address isn't a public Dusk address.` : "That isn't a public Dusk address. Copy it from your wallet and try again."
    );
  }
  return account;
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Bytes(text: string): Uint8Array | null {
  let n = 0n;
  for (const char of text) {
    const digit = BASE58.indexOf(char);
    if (digit < 0) return null;
    n = n * 58n + BigInt(digit);
  }
  const zeros = /^1*/.exec(text)?.[0].length ?? 0;
  const hex = n === 0n ? "" : n.toString(16);
  return Uint8Array.from([...new Uint8Array(zeros), ...hexToBytes(hex.length % 2 ? `0${hex}` : hex)]);
}

/** A BLS signature as `referee-signer` prints it: base58 of 48 bytes. This checks the shape, not the signature. */
export function parseSignature(value: string): string {
  const text = value.trim();
  if (text.length > 70 || base58Bytes(text)?.length !== 48) {
    throw new ValueError("The referee signature must be the base58 text printed by referee-signer (48 bytes).");
  }
  return text;
}
