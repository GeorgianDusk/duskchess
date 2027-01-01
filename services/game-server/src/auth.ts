/** Sessions, address hashes and the wallet login. */
import type { AuthChallenge } from "@duskchess/protocol";
import { accountToHex } from "@dusk-network/connect";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { isIPv6 } from "node:net";
import type { Clock } from "./clock.ts";

export const newToken = (): string => randomBytes(32).toString("base64url");
export const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest();

/** One home usually has one IPv4 address or one IPv6 /64, so that is what counts as an address. */
export function networkOf(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!isIPv6(ip)) return ip;
  const [head = "", tail] = ip.split("%")[0]!.toLowerCase().split("::");
  const left = head.split(":").filter(Boolean);
  const right = tail?.split(":").filter(Boolean) ?? [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(":") + "::/64";
}

export const hashIp = (secret: string, ip: string): Buffer => createHmac("sha256", secret).update(`ip:${networkOf(ip)}`).digest();

/** Checks one signature over exact bytes. `chain-helper verify-auth` does it in production. */
export type SignatureVerifier = (login: Readonly<{ account: string; payloadHex: string; signatureHex: string }>) => Promise<boolean>;

export const AUTH_TTL_MS = 300_000;
const CHAIN = "dusk:2";
/** Short, because the wallet refuses to sign more than 512 bytes in all. */
const STATEMENT = "Sign in to Dusk.Chess (testnet). This moves no funds.";

/**
 * The bytes Dusk Wallet signs for `signAuth`: a public transaction that can never be valid (chain 0, nonce 0,
 * no value) with the login text as its memo. From `signMemoAsMoonlight` in dusk-network/wallet and
 * `Payload::signature_message` in dusk-core.
 */
export function signAuthPayload(account: string, message: string): string {
  const u64 = (value: bigint): Buffer => {
    const out = Buffer.alloc(8);
    out.writeBigUInt64LE(value);
    return out;
  };
  const [value, deposit, gasLimit, gasPrice, nonce] = [0n, 0n, 1n, 1n, 0n];
  return Buffer.concat([
    Buffer.of(0),
    Buffer.from(accountToHex(account).slice(2), "hex"),
    ...[value, deposit, gasLimit, gasPrice, nonce].map(u64),
    Buffer.from(message, "utf8"),
  ]).toString("hex");
}

type Pending = Readonly<{ uri: string; nonce: string; expiresAt: string; expiresNs: bigint }>;

export class WalletLogin {
  readonly #clock: Clock;
  readonly #origins: readonly string[];
  readonly #verify: SignatureVerifier;
  /** One open challenge per session. Lost on a restart, and then the visitor simply asks again. */
  readonly #pending = new Map<string, Pending>();

  constructor(clock: Clock, origins: readonly string[], verify: SignatureVerifier) {
    this.#clock = clock;
    this.#origins = origins;
    this.#verify = verify;
  }

  /** Whether a login of this session is under way, which will replace its cookie. */
  isPending = (sessionId: string): boolean => (this.#pending.get(sessionId)?.expiresNs ?? 0n) > this.#clock.nowNs();

  /** `origin` is the one of our addresses that the visitor is on. The login is good for that one only. */
  challenge(sessionId: string, origin = this.#origins[0]!): AuthChallenge {
    if (!this.#origins.includes(origin)) throw new RangeError(`${origin} isn't one of our origins`);
    const now = this.#clock.wallMs();
    const nonce = randomBytes(24).toString("base64url");
    const expiresAt = new Date(now + AUTH_TTL_MS).toISOString();
    this.#pending.set(sessionId, { uri: origin, nonce, expiresAt, expiresNs: this.#clock.nowNs() + BigInt(AUTH_TTL_MS) * 1_000_000n });
    return { domain: new URL(origin).host, uri: origin, chainId: CHAIN, nonce, statement: STATEMENT, issuedAt: new Date(now).toISOString(), expiresAt };
  }

  /**
   * True when `account` signed our challenge for this session on our site. The challenge is used up either way.
   *
   * Every line has to be exactly what our challenge produces. The wallet itself writes the URI line from the
   * page it is on, so a login signed anywhere but on the address that asked fails here, even with our nonce.
   */
  async verify(sessionId: string, login: Readonly<{ account: string; message: string; signature: string }>): Promise<boolean> {
    const pending = this.#pending.get(sessionId);
    this.#pending.delete(sessionId);
    if (!pending || this.#clock.nowNs() >= pending.expiresNs) return false;
    const signature = /^(?:0x)?([0-9a-fA-F]{96})$/.exec(login.signature)?.[1];
    if (!signature) return false;
    const lines = login.message.split("\n");
    if (
      lines.length !== 8 ||
      lines[0] !== "Dusk Connect SignAuth v1" ||
      lines[1] !== `Account: ${login.account}` ||
      lines[2] !== `Statement: ${STATEMENT}` ||
      lines[3] !== `URI: ${pending.uri}` ||
      lines[4] !== `Chain ID: ${CHAIN}` ||
      lines[5] !== `Nonce: ${pending.nonce}` ||
      !/^Issued At: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(lines[6]!) ||
      lines[7] !== `Expiration Time: ${pending.expiresAt}`
    ) {
      return false;
    }
    let payloadHex: string;
    try {
      payloadHex = signAuthPayload(login.account, login.message);
    } catch {
      return false;
    }
    return this.#verify({ account: login.account, payloadHex, signatureHex: signature.toLowerCase() });
  }

  prune(): void {
    const now = this.#clock.nowNs();
    for (const [id, { expiresNs }] of this.#pending) if (expiresNs <= now) this.#pending.delete(id);
  }
}
