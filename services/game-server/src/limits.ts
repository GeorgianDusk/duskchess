/** Token buckets for §3.6. All in memory: one process serves everyone, and a restart may forgive. */
import type { Clock } from "./clock.ts";

export type Limit = Readonly<{ burst: number; perMs: number }>;

const per = (count: number, ms: number, burst = count): Limit => ({ burst, perMs: count / ms });

export const LIMITS = {
  seekCreateSession: per(6, 60_000),
  seekCreateIp: per(20, 60_000),
  seekJoin: per(10, 60_000),
  move: per(10, 1_000, 20),
  other: per(30, 10_000),
  http: per(30, 10_000),
  /** Health checks may wait on the node. Leave a separate allowance for normal API calls. */
  health: per(60, 60_000, 20),
  wsUpgrade: per(30, 60_000),
  /** New sessions only. Coming back with a cookie costs nothing here. */
  sessionCreateIp: per(30, 600_000),
} as const satisfies Record<string, Limit>;

/**
 * Frames of one socket, whatever is in them, counted before anything is parsed. More than all the message limits above
 * allow together, so only a client that ignores every answer ever gets here.
 */
export const FRAMES = per(20, 1_000, 80);

export const MAX_SOCKETS_PER_SESSION = 5;
export const MAX_SOCKETS_PER_IP = 20;
export const MAX_SOCKETS = 500;
/** The last of `MAX_SOCKETS`, kept for people who are in a match. */
export const RESERVED_SOCKETS = 50;

/** Whether one more socket fits. A crowd, also one at the same address, never keeps a player out of their own game. */
export const hasRoom = (open: Readonly<{ total: number; ofSession: number; ofIp: number }>, playing: boolean): boolean =>
  open.ofSession < MAX_SOCKETS_PER_SESSION &&
  (playing ? open.total < MAX_SOCKETS : open.total < MAX_SOCKETS - RESERVED_SOCKETS && open.ofIp < MAX_SOCKETS_PER_IP);

export class TokenBucket {
  readonly #clock: Clock;
  readonly #limit: Limit;
  #tokens: number;
  #atNs: bigint;

  constructor(clock: Clock, limit: Limit) {
    this.#clock = clock;
    this.#limit = limit;
    this.#tokens = limit.burst;
    this.#atNs = clock.nowNs();
  }

  #refill(): void {
    const now = this.#clock.nowNs();
    this.#tokens = Math.min(this.#limit.burst, this.#tokens + (Number(now - this.#atNs) / 1e6) * this.#limit.perMs);
    this.#atNs = now;
  }

  /** 0 when allowed. Otherwise how many milliseconds until the next one is. */
  take(): number {
    this.#refill();
    if (this.#tokens < 1) return Math.ceil((1 - this.#tokens) / this.#limit.perMs);
    this.#tokens--;
    return 0;
  }

  get full(): boolean {
    this.#refill();
    return this.#tokens >= this.#limit.burst;
  }
}

export class RateLimiter {
  readonly #clock: Clock;
  readonly #buckets = new Map<string, TokenBucket>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  /** 0 when allowed. Otherwise how many milliseconds until the next one is. */
  take(name: keyof typeof LIMITS, key: string): number {
    const id = `${name}:${key}`;
    let bucket = this.#buckets.get(id);
    if (!bucket) this.#buckets.set(id, (bucket = new TokenBucket(this.#clock, LIMITS[name])));
    return bucket.take();
  }

  /** Forgets everyone who has been quiet long enough to have a full bucket again. */
  prune(): void {
    for (const [id, bucket] of this.#buckets) if (bucket.full) this.#buckets.delete(id);
  }
}

const MISS_WINDOW_NS = 600_000_000_000n;
const COOLDOWN_NS = 300_000_000_000n;

/** Two missed ready-checks in 10 minutes cost 5 minutes, for the session, the account and the address alike. */
export class Cooldowns {
  readonly #clock: Clock;
  readonly #misses = new Map<string, bigint[]>();
  readonly #until = new Map<string, bigint>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  miss(keys: readonly string[]): void {
    const now = this.#clock.nowNs();
    for (const key of keys) {
      const recent = [...(this.#misses.get(key) ?? []), now].filter((at) => now - at < MISS_WINDOW_NS);
      if (recent.length >= 2) {
        this.start([key]);
        this.#misses.delete(key);
      } else this.#misses.set(key, recent);
    }
  }

  start(keys: readonly string[]): void {
    for (const key of keys) this.#until.set(key, this.#clock.nowNs() + COOLDOWN_NS);
  }

  /** How much longer these keys have to wait, in milliseconds. */
  left(keys: readonly string[]): number {
    const now = this.#clock.nowNs();
    return Math.max(0, ...keys.map((key) => Math.ceil(Number((this.#until.get(key) ?? now) - now) / 1e6)));
  }

  prune(): void {
    const now = this.#clock.nowNs();
    for (const [key, until] of this.#until) if (until <= now) this.#until.delete(key);
    for (const [key, at] of this.#misses) if (at.every((t) => now - t >= MISS_WINDOW_NS)) this.#misses.delete(key);
  }
}
