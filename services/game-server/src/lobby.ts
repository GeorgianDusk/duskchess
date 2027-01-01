/** The seek board. PostgreSQL decides who gets a seat, and this class keeps everyone's list the same as it. */
import { TIME_CONTROLS, type ClientMessageOf, type GeorgeSeat, type LiveCard } from "@duskchess/protocol";
import type { Clock } from "./clock.ts";
import type { Db } from "./db.ts";
import type { Conn, Hub, Visitor } from "./hub.ts";
import type { Cooldowns } from "./limits.ts";
import type { Spectators } from "./spectators.ts";
import {
  cancelPinnedSeeks,
  cancelSeek,
  claimSeat,
  createSeek,
  expireSeeks,
  openSeeks,
  openSeekForSession,
  Refused,
  seekBy,
  type Claimed,
  type SeekWithHandle,
} from "./store.ts";
import { seekCard } from "./views.ts";

const LIVE_THROTTLE_MS = 1_000;
const SIDES = { white: "WHITE", black: "BLACK", random: "RANDOM" } as const;

export type LobbyDeps = Readonly<{
  db: Db;
  clock: Clock;
  hub: Hub;
  spectators: Spectators;
  cooldowns: Cooldowns;
  epoch: bigint;
  /** The flag, and whether the engine and the signer are fit for more staked games. */
  publicStakedEnabled(): boolean;
  /** Whether staked games can be played at all on this server. */
  stakedAvailable: boolean;
}>;

/** Everything a cooldown or a missed ready-check is held against. */
export const cooldownKeys = (visitor: Pick<Visitor, "id" | "account">, ipHash: Buffer | null): string[] => [
  `session:${visitor.id}`,
  ...(visitor.account ? [`account:${visitor.account}`] : []),
  ...(ipHash ? [`ip:${ipHash.toString("hex")}`] : []),
];

export class Lobby {
  readonly #deps: LobbyDeps;
  readonly #open = new Map<string, SeekWithHandle>();
  /** Highest closed version seen per seek ID, so a stale `openSeeks` read cannot resurrect a cancelled or matched seek. */
  readonly #closed = new Map<string, number>();
  /** Reconnecting invalidates any in-flight lookup and retries for this particular disconnect. */
  readonly #pendingClose = new Map<string, symbol>();
  #liveTimer: (() => void) | null = null;
  /** What everyone in the lobby was last told. */
  #publicStaked: boolean;

  constructor(deps: LobbyDeps) {
    this.#deps = deps;
    this.#publicStaked = deps.publicStakedEnabled();
  }

  /** Tables that were open when the server started. Their owners have 20 s to come back. */
  async load(): Promise<string[]> {
    await this.syncGeorge();
    for (const seek of await openSeeks(this.#deps.db)) this.#open.set(seek.id, seek);
    return this.openCreators();
  }

  /** Every session that currently owns an open table. */
  openCreators(): string[] {
    return [...new Set([...this.#open.values()].map((seek) => seek.creator_session_id))];
  }

  subscribe(conn: Conn): void {
    conn.lobby = true;
    if (!this.#publicStakedChanged()) this.#snapshot(conn);
  }

  /** The engine or the signer may have changed what is allowed. Then everybody gets a new list, and the answer is true. */
  #publicStakedChanged(): boolean {
    const allowed = this.#deps.publicStakedEnabled();
    if (allowed === this.#publicStaked) return false;
    this.#publicStaked = allowed;
    this.#deps.hub.lobbyConns().forEach((conn) => this.#snapshot(conn));
    return true;
  }

  #snapshot(conn: Conn): void {
    const seeks = [...this.#open.values()].filter((s) => this.#mayList(s) && (s.visibility === "PUBLIC" || s.creator_session_id === conn.visitor.id));
    this.#deps.hub.send(conn, "lobby", "lobby.snapshot", {
      seeks: seeks.map(seekCard),
      live: this.#live(),
      george: this.george(),
      publicStakedEnabled: this.#deps.publicStakedEnabled(),
      openSeek: this.openSeekOf(conn.visitor.id),
    });
  }

  /**
   * A visitor may have the site open more than once. Only the page that opened the table knows from its answer whose it
   * is, so all of them get the whole list again, with that in it.
   */
  #tellOwner(seek: SeekWithHandle): void {
    if (!seek.pinned) this.#deps.hub.connsOf(seek.creator_session_id).forEach((conn) => this.#snapshot(conn));
  }

  /** The visitor's own table, for a page that was reloaded. */
  openSeekOf(sessionId: string): { seekId: string; code: string } | null {
    const seek = [...this.#open.values()].find((s) => s.creator_session_id === sessionId && !s.pinned);
    return seek ? { seekId: seek.id, code: seek.code } : null;
  }

  async create(conn: Conn, d: ClientMessageOf<"seek.create">["d"]): Promise<{ seekId: string; code: string }> {
    const { db, cooldowns } = this.#deps;
    if (d.kind === "STAKED") {
      if (d.visibility === "PUBLIC" && !this.#deps.publicStakedEnabled()) throw new Refused("PUBLIC_STAKED_DISABLED");
      if (!conn.visitor.account) throw new Refused("WALLET_REQUIRED");
      if (!this.#deps.stakedAvailable) throw new Refused("ESCROW_PAUSED");
      if (cooldowns.left(cooldownKeys(conn.visitor, conn.ipHash)) > 0) throw new Refused("COOLDOWN");
    }
    const { baseMs, incrementMs } = TIME_CONTROLS[d.time];
    const seek = await createSeek(db, {
      sessionId: conn.visitor.id,
      ipHash: conn.ipHash,
      kind: d.kind,
      visibility: d.visibility,
      side: SIDES[d.side],
      baseMs,
      incrementMs,
      stakeLux: BigInt(d.stakeLux),
    });
    this.show(seek);
    return { seekId: seek.id, code: seek.code };
  }

  async cancel(sessionId: string, seekId: string): Promise<void> {
    const closed = await cancelSeek(this.#deps.db, seekId, sessionId);
    if (!closed) throw new Refused("SEEK_GONE");
    this.remove(closed);
  }

  async join(conn: Conn, d: ClientMessageOf<"seek.join">["d"]): Promise<Claimed> {
    const { db, cooldowns, epoch } = this.#deps;
    const seek = await seekBy(db, d);
    if (!seek) throw new Refused("SEEK_GONE");
    if (seek.kind === "STAKED") {
      if (!this.#deps.stakedAvailable) throw new Refused("ESCROW_PAUSED");
      if (cooldowns.left(cooldownKeys(conn.visitor, conn.ipHash)) > 0) throw new Refused("COOLDOWN");
    }
    const claimed = await claimSeat(db, {
      seekId: seek.id,
      joinerId: conn.visitor.id,
      epoch,
      publicStakedEnabled: this.#deps.publicStakedEnabled(),
    });
    this.remove(claimed.seek);
    claimed.cancelled.forEach((gone) => this.remove(gone));
    return claimed;
  }

  /** Cancels any pending disconnect eviction when the session reconnects. */
  online(sessionId: string): void {
    this.#pendingClose.delete(sessionId);
  }

  /** The visitor has been away for 20 s. Cancel directly in PostgreSQL so even lost-ack seeks close cleanly. */
  async closeFor(sessionId: string): Promise<void> {
    if (this.#deps.hub.isPresent(sessionId)) return;
    const generation = Symbol();
    this.#pendingClose.set(sessionId, generation);
    await this.#evict(sessionId, generation);
  }

  async #evict(sessionId: string, generation: symbol): Promise<void> {
    const { db } = this.#deps;
    const seek = await openSeekForSession(db, sessionId);
    if (this.#pendingClose.get(sessionId) !== generation) return;
    const closed = seek && await cancelSeek(db, seek.id, sessionId);
    if (closed) this.remove(closed);
    if (this.#pendingClose.get(sessionId) === generation) this.#pendingClose.delete(sessionId);
  }

  async sweep(): Promise<void> {
    for (const gone of await expireSeeks(this.#deps.db)) this.remove(gone);
    this.#publicStakedChanged();
  }

  /** Reconcile missing open seeks, closures and profile changes when a database reply was lost. */
  async dropClosed(): Promise<void> {
    const { db } = this.#deps;
    for (const [sessionId, generation] of [...this.#pendingClose]) await this.#evict(sessionId, generation);
    const open = new Set<string>();
    for (const seek of await openSeeks(db)) {
      open.add(seek.id);
      if (this.#open.has(seek.id)) {
        this.#refreshIfOpen(seek);
      } else if (seek.version > (this.#closed.get(seek.id) ?? 0)) {
        this.show(seek);
      }
    }
    for (const id of [...this.#open.keys()].filter((each) => !open.has(each))) {
      const now = await seekBy(db, { seekId: id });
      // It may have been opened, or opened again, since the first look.
      if (now && now.status !== "OPEN" && now.version > (this.#open.get(id)?.version ?? now.version)) this.remove(now);
    }
  }

  /** Reuse the usual audience rules. A claim or cancellation may beat the read. */
  async refreshProfile(sessionId: string): Promise<void> {
    for (const seek of this.#open.values()) {
      if (seek.creator_session_id !== sessionId) continue;
      const updated = await seekBy(this.#deps.db, { seekId: seek.id });
      if (updated?.status === "OPEN") this.#refreshIfOpen(updated);
    }
  }

  #refreshIfOpen(updated: SeekWithHandle): void {
    const current = this.#open.get(updated.id);
    if (current && updated.version > current.version) this.show(updated);
  }

  /** Adds a table to everyone's list, or updates it. A private one appears only to its owner. */
  show(seek: SeekWithHandle): void {
    if (seek.version <= (this.#closed.get(seek.id) ?? 0) || seek.version <= (this.#open.get(seek.id)?.version ?? 0)) return;
    const isNew = !this.#open.has(seek.id);
    this.#closed.delete(seek.id);
    this.#open.set(seek.id, seek);
    if (this.#mayList(seek)) this.#deps.hub.toLobby("lobby.seek.upsert", seekCard(seek), this.#audience(seek));
    if (isNew) this.#tellOwner(seek);
  }

  remove({ id, version }: { id: string; version: number }): void {
    const seek = this.#open.get(id);
    if (version <= (this.#closed.get(id) ?? 0) || version <= (seek?.version ?? 0)) return;
    if (this.#closed.size >= 2_000 && !this.#closed.has(id)) this.#closed.delete(this.#closed.keys().next().value!);
    this.#closed.set(id, version);
    if (!seek) return;
    this.#open.delete(id);
    if (this.#mayList(seek)) this.#deps.hub.toLobby("lobby.seek.remove", { seekId: id, version }, this.#audience(seek));
    this.#tellOwner(seek);
  }

  /** Tells the lobby about running games, at most once a second. */
  liveChanged(): void {
    const { hub, clock } = this.#deps;
    this.#liveTimer ??= clock.after(LIVE_THROTTLE_MS, () => {
      this.#liveTimer = null;
      hub.toLobby("lobby.live", { live: this.#live(), george: this.george() });
    });
  }

  /** DC-14 retains the wire field without advertising a seat or a player's presence. */
  george(): GeorgeSeat {
    return { state: "away" };
  }

  /** Close legacy invitations before accepting connections, even if the account list has changed. */
  syncGeorge(): Promise<void> {
    return cancelPinnedSeeks(this.#deps.db);
  }

  stop(): void {
    this.#liveTimer?.();
    this.#pendingClose.clear();
  }

  // -------------------------------------------------------------- private

  #live = (): LiveCard[] => this.#deps.spectators.cards();
  #audience = (seek: SeekWithHandle): string | undefined => (seek.visibility === "PRIVATE" ? seek.creator_session_id : undefined);

  /** The third place that enforces the flag, after `create` and the claim itself. */
  #mayList(seek: SeekWithHandle): boolean {
    if (seek.pinned) return false;
    return seek.kind === "CASUAL" || seek.visibility === "PRIVATE" || this.#deps.publicStakedEnabled();
  }
}
