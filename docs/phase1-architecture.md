# Dusk.Chess architecture

Dusk.Chess runs standard chess on an authoritative server. A wallet is optional for casual play. For a private `$DUSK` match, the players deposit directly into escrow on Dusk L1 Testnet (`dusk:2`). The contract trusts the BLS referee for the outcome. It independently enforces the payout recipients and recovery deadlines.

The [decision ledger](decisions.md) records the original design and amendments. DC-12 through DC-16 govern the opening clocks, user interface, invitations and entry limits. For current deployment parameters see [Â§1.3](#13-entry-and-escrow-limits) and [Â§5](#5-escrow-contract-changes).

## 1. Deployment parameters

### 1.1 Testnet evidence

The original escrow passed G1â€“G5 with two wallet profiles and closed with zero outstanding liability. The [build log](build-log.md) records the deployment and results. The [27 recorded browser transactions](evidence/phase0-g1-g4-telemetry.jsonl) reached finality in a median of 27.2 s and a maximum of 33.3 s. The maximum wait for the first block was 21.5 s.

For a new deployment record the node version, contract and driver hashes, gas used per call, finality times and any unresolved submissions. Confirm the final balance and outstanding claims for both accounts. The [live acceptance cases](#65-live-acceptance-on-dusk2) apply separately to the full game.

### 1.2 Turning telemetry into deadlines

Use the slowest observed finality time `F` and the fastest observed block interval `b` over at least 30 blocks. Faster blocks shorten the wall-clock time available. Recheck the floors before deployment. If a configured value falls below its floor, round the floor up to the next 30 blocks and check the contract ceiling again.

| Parameter | Floor in blocks | Example at `F = 33.3 s`, `b = 10 s` | Deployment default (P1-D2) |
|---|---|---|---|
| `join_window_blocks` | `âŒˆ1.25 Ã— (600 + F) / bâŒ‰` | 80 | **360** (1 h) |
| `max_game_blocks` | `âŒˆ1.25 Ã— (F + 60 + 1,320 + 120) / bâŒ‰` | 192 | **360** (1 h) |
| `verification_hold_blocks` | `âŒˆ1.25 Ã— (2F + 120) / bâŒ‰ + 120` | 144 | **180** (30 min) |
| `outage_margin_blocks` | `6 + 3 + âŒˆ2F / bâŒ‰ + 1,440` | 1,456 | **2,160** (6 h) |
| **Settlement window** | Sum of the last three, `â‰¤ 8,640` | 1,792 | **2,700** (7.5 h) |

The example uses the measured maximum finality time and assumes a 10 s block interval. The contract counts blocks. Wall-clock durations are approximate.

- Each player has **60 s** for their first move. At the 600-ply cap, `2+1` allows at most **958 s** (2 Ã— 60 s for first moves, 2 Ã— 120 s on the clocks and 598 one-second increments). The upper bound for `3+0` is **480 s**. The longest supported control, `10+0`, sets the **1,320 s** upper bound (2 Ã— 60 + 2 Ã— 600), well inside 360 blocks (3,600 s at 10 s per block).
- **60 s** lets both players reach the board. **120 s** is the most a server restart may pause a game.
- **120 blocks** (20 min) is the least time left for manual review.
- **6** is the signer's `MIN_BLOCKS`, **3** is the UI's safety buffer, and **1,440** (4 h) is the target for bringing a dead server back.

The game server holds a result for at least 60 seconds during automated checks. The contract includes `verification_hold_blocks` in the settlement deadline without enforcing a separate wait.

The review cutoff is `settlement_deadline âˆ’ outage_margin_blocks`. With the defaults, the review window ends 540 blocks after funding. A game flagged by the engine and still awaiting a verdict at that point receives a void outcome. If settlement does not happen, the players can recover through expiry at the contract deadline.

**Gas limit.** Keep `30,000,000` while three times the highest measured gas cost fits within that limit. Otherwise use five times that cost, rounded up to the next 5,000,000. Recheck the budget against the exact release artifacts.

### 1.3 Entry and escrow limits

DC-15 supersedes P1-D1 for new deployments. [Deployment preparation](../scripts/prepare-phase1-deploy.mjs) converts DUSK to integer LUX (1 DUSK = 1,000,000,000 LUX) and supplies two independent, immutable `InitArgs` fields.

| Setting | Contract field | Default | Meaning when positive |
|---|---|---|---|
| `--max-stake-dusk` | `max_stake_lux` | `0` | Maximum entry per player |
| `--max-total-locked-dusk` | `max_total_locked_lux` | `0` | Maximum outstanding deposits and unclaimed payouts across all matches |

The default `0 / 0` leaves both uncapped. Zero disables only the corresponding cap. Entries must be positive. When both caps are set, the total must cover twice the maximum entry. The contract checks `u64` arithmetic even when uncapped.

The [protocol](../packages/protocol/src/common.ts) and [database](../services/game-server/migrations/006_flexible_entries.sql) limit each entry to **4,611,686,018,427,387,903 LUX**. Twice that fits in a signed 64-bit integer. A lower contract limit takes precedence. Query `get_status()` on the selected deployment because existing contracts retain their original terms.

An uncapped deployment has no configured ceiling on funds exposed to an incorrect verdict. A finite total cap bounds liability, but a full contract can delay new deposits until existing claims are paid. Casual play is independent of escrow capacity.

## 2. System topology

### 2.1 Diagram

The diagram shows the [Fly.io services](../deploy/README.md). The [single VPS deployment](../deploy/vps/README.md) runs the same processes under separate users, with Caddy as the public entry point and the application services on loopback. Keep recovery on an independent host in either arrangement.

```mermaid
flowchart LR
  subgraph browser["Player's browser"]
    WEB["apps/web<br/>React, dark only"]
    WALLET["Dusk Wallet<br/>extension"]
  end

  subgraph fly["Fly.io, own organisation, region fra"]
    GAME["duskchess-game<br/>Fastify, WebSocket, rules, clocks<br/>+ chain-helper binary<br/>ONLY PUBLIC APP"]
    PG[("Managed PostgreSQL 17")]
    ENGINE["duskchess-engine<br/>worker, UCI over stdin/stdout<br/>Stockfish 19 process, GPLv3"]
    SIGNER["duskchess-signer<br/>.internal only, no public IP"]
    VOL[("Volume<br/>referee journal")]
  end

  subgraph static["Static host, not Fly.io"]
    REC["recover.html<br/>+ pinned driver"]
  end

  NODE["Dusk node<br/>dusk:2"]
  ESC["chess-escrow<br/>contract"]

  WEB -- "HTTPS + WSS" --> GAME
  WEB <--> WALLET
  WALLET -- "create, join, claim" --> NODE
  GAME -- "SQL, private" --> PG
  GAME -- "analysis request" --> ENGINE
  GAME -- "game record + token" --> SIGNER
  SIGNER --- VOL
  SIGNER -- "own check that funding is final" --> NODE
  GAME -- "checkFunding, signed results" --> NODE
  NODE --- ESC
  REC -- "read match state" --> NODE
  REC -- "cancel, expire, claim" --> WALLET
```

### 2.2 Apps and what each one can do

| App | Machines | Reachable from | Holds | If fully compromised |
|---|---|---|---|---|
| `duskchess-game` | 1, always on | Internet, port 443 | Database login, signer token, gas key | Can fabricate an outcome between the two recorded players for any unsettled game |
| `duskchess-engine` | 1, own CPU limit | `.internal` only | No database or signing keys | A cheat goes unnoticed, or a fair win is refunded. It can't move a stake to the other player |
| `duskchess-signer` | **exactly 1**, always on | `.internal` only | Referee key, journal | Can sign an incorrect result between the two recorded players |
| Managed PostgreSQL | Provider-run primary and replica | Private network | Game data | Same as the game server |
| `recover.html` | None | Internet, another provider | Nothing | A bad page could mislead a player. The driver is pinned and the wallet shows the call |

- **One public app.** The game server also serves the built files of `apps/web`, so the WebSocket, cookie and page share one origin.
- **A separate Fly.io organisation** holds only these apps. Every app in an organisation can reach every other one over the private network, so nothing unrelated should live there.
- **Internal services** bind to `fly-local-6pn`, have no `[[services]]` or `[http_service]` block, and have no public IP. Check `fly ips list` for the signer and engine during each release. Offline gates inspect only the templates.
- **Pool mode.** Leave Managed Postgres on its default, Session. Nothing here depends on it, because ownership uses an epoch and not a session lock ([Â§2.3](#23-game-server)).

### 2.3 Game server

Node 24, `fastify` 5, `@fastify/websocket` 11, `pg` 8, `chess.js` pinned at exactly `1.4.0`. TypeScript strict. No ORM.

**One process owns every live game in memory. Postgres is the truth.** Each move is committed before anyone sees it. On start the server raises a number and takes over all live games with it:

```sql
UPDATE server_epoch SET epoch = epoch + 1 RETURNING epoch;                       -- :epoch
UPDATE matches SET owner_epoch = :epoch WHERE phase IN ('READY_CHECK','FUNDING','LIVE');
```

Every later write checks `owner_epoch`, so an old process that is still running during a deploy can't write anything.

#### Rules

| Topic | Rule |
|---|---|
| Time controls | `1+0`, `2+1`, `3+0` (default), `5+0`, `10+0` (`P1-D2`). Nothing else is accepted |
| Clock source | `process.hrtime.bigint()`, never the wall clock or the client |
| Time charged | From sending the opponent's move to receiving this one, rounded down to 1 ms. No lag compensation in Phase 1 |
| Plies 1 and 2 | `FIRST_MOVE_MS = 60_000` gives each player 60 s for their first move. Both clocks stay paused through ply 2. The server records elapsed time and awards no increment. Reaching either deadline voids the game as `NO_FIRST_MOVE` |
| Flag fall | A server timer ends the game. A move that arrives later is refused |
| Order of checks after a move | **Checkmate first**, then stalemate, insufficient material, threefold, 50 moves, move cap |
| Threefold and 50 moves | Automatic at the third repetition and at 100 half-moves. FIDE makes these a claim, and this server claims for the players |
| Insufficient material | K v K, K+B v K, K+N v K, and bishops all on one colour |
| Timeout without mating material | A draw if the opponent has a bare king, or can't mate with a lone knight or same-coloured bishops against what is left. See [rules](../services/game-server/src/rules.ts) and [cases](../services/game-server/test/rules.test.ts) |
| Move cap | Draw at 600 plies. This keeps `2+1` inside `max_game_blocks` |
| Draw offers | One open at a time. It lapses when the opponent moves. Three per player per game |
| Disconnect | Abandonment applies only once both players have moved. Anyone already away when ply 2 completes gets a full 45 s from then. Game clocks keep running. After 45 s continuously away, the player loses by `ABANDONMENT` unless a flag falls first or at the same time |
| Server restart | **Never the player's fault.** Clocks resume from the last committed move, once both players are back or after 60 s. An outage over 120 s voids the game as `SERVER_ABORT` |

Checkmate must come first because `chess.js` reports both `isCheckmate()` and `isDraw()` as true when mate lands on the 100th half-move. The rules tests cover this case.

#### Committing a move

```sql
WITH m AS (
  UPDATE matches
     SET ply = :ply, white_ms = :white_ms, black_ms = :black_ms
   WHERE id = :match AND phase = 'LIVE' AND ply = :ply - 1 AND owner_epoch = :epoch
  RETURNING id)
INSERT INTO match_moves (match_id, ply, uci, san, elapsed_ms, clock_ms, client_move_id)
SELECT id, :ply, :uci, :san, :elapsed_ms, :clock_ms, :client_move_id FROM m
RETURNING ply;
```

No row back means the ply is taken, the game is over, or this process no longer owns it. Reload and send `match.state`.

#### Spectators

Delay is 30 s for casual games and 60 s for staked ones. It applies to moves, clocks, results and the small boards in the lobby. No endpoint returns the position of a running game to anyone but its two players.

### 2.4 Engine worker

The private analysis service starts Stockfish as a separate program and communicates over UCI text on stdin and stdout. The game server sends a list of moves and stores the answer. The engine needs no database, referee or wallet credentials. If the worker requires an `ENGINE_TOKEN`, configure the same token on the game server.

| Setting | Start value |
|---|---|
| Engine | Official `sf_19` Linux build, SHA-256 `9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f` for `stockfish-linux-x86-64-universal.tar.gz` |
| Options | `Threads 1`, `Hash 64`, `MultiPV 3`, `ucinewgame` before each game |
| Budget | `go nodes 200000` per position, at most 40 positions per player. A fixed node count makes repeat runs with the same engine build comparable |
| Time limit | Target 60 s per game. Killed at 90 s, retried once |

Benchmark the node budget on the deployment hardware before using these defaults for calibration.

**Positions that count.** Skip plies 1â€“16, positions with one or two legal moves, simple recaptures, positions already beyond Â±600 centipawns, and moves made with under 5 s left. With fewer than 15 left for a player, the result is `INSUFFICIENT_DATA`.

**Signals, per player:**

1. **Engine match:** average centipawn loss (each move capped at 500) and the share of moves equal to the engine's first and top-three choices.
2. **Timing:** spread of move times, as Shannon entropy over eight log-spaced buckets. Real players speed up and slow down. Relayed engine moves tend not to.

**A flag needs both.** Engine agreement alone cannot trigger a review. Assistance that does not change move timing may go undetected.

**Calibration.** Measure the thresholds on the deployed engine version. Run 1,500 human games from the Lichess open database (CC0) at matching time controls, which is 3,000 player-games. Require zero flags in that sample. Then run engine-assisted games and report the observed detection rate. Lichess clocks have 1 s resolution, so round times to 1 s in both sets. Casual games are scored in the background for more data and never acted on.

**What happens next:**

| Report | Settlement |
|---|---|
| `CLEAR` or `INSUFFICIENT_DATA` | The board result, automatically |
| `FAILED` (worker down, timed out twice) | The board result. No evidence means no void. New public staked tables stop until the worker is healthy |
| `FLAGGED`, reviewed and cleared | The board result |
| `FLAGGED`, reviewed and upheld | `Void`: both players get their own stake back |
| `FLAGGED`, no review by the cutoff | `Void`, automatically |

Two rules can't be configured away:

- **Engine evidence never moves a stake to the other player.** The signer will only sign the board result or `Void`.
- **User reports decide nothing.** They are counted and shown to the reviewer. The database requires a flag for a review-based void. A board void such as `NO_FIRST_MOVE` is independent of analysis.

### 2.5 Referee signer

The private [referee daemon](../crates/referee-signer/src/daemon.rs) checks the canonical game record, trusts the server for the history of play and persists each decision in a journal before replying.

| Route | Body | Returns |
|---|---|---|
| `POST /v1/verify` | `{ matchId, record }` | `{ gameHash, signature }` |
| `POST /v1/settle` | `{ matchId, record, outcome }` | `{ gameHash, signature }` |
| `GET /v1/status` | â€“ | `{ refereePk, contractId, journalEntries, journalHead, nodeTip, role }` |

`matchId` is 64 hex characters, `record` is the base64 of the exact [Â§4](#4-canonical-game_hash) bytes, `signature` is base58. **The caller never supplies a hash or raw bytes to sign.**

**Checks, in order. Any failure refuses:**

1. The bearer token matches, compared in constant time. Two tokens may be valid at once, for rotation.
2. The record parses strictly and re-encodes to the same bytes.
3. Its `chain_id` is 2, and its `contract_id` and `match_id` equal the pinned contract and the requested match.
4. Its result and termination are an allowed pair.
5. `outcome` equals the record's result, or is `Void`.
6. `Snapshot::from_node` reads the contract itself: chain 2, own referee key, match `Funded` or `Verification`, and the funding block final. If a second node URL is set, both must agree.
7. `Referee::sign` applies the journal, the 6-block margin and the local signature check, as in Phase 0.

Restrict the daemon to the private network. The optional status token authorizes only `GET /v1/status`. Repeating an accepted signing request returns the same signature.

`journalHead` is the SHA-256 of the journal file's exact bytes, as 64 hex characters. It changes with every new decision, so it also tells apart two journals with the same `journalEntries`. It is exposed for monitoring and for checking a backup or a restored volume against the running signer. Nothing signs or settles by it. `role` is the kind of token that asked, `signer` or `status`.

**Each new decision is reserved before it is signed.** The signer first writes the exact message to `<journal>.pending.json`, next to the journal, with its sequence number and an HMAC made from the referee key, and syncs it to disk. Only then does it sign, replace the journal and remove the file. After a crash the reservation still says what may have been signed, so no conflicting decision can take its place. `journalHead` covers the journal only, not a pending reservation.

**The signer reconciles a pending reservation by itself.** At start-up it validates the file, waits for the node to confirm that the contract uses its key, then signs and records the reserved decision. If the decision is already in the journal, it only removes the file. While running it does the same before each signing request and whenever a signing token reads `GET /v1/status`. A status token never changes anything, so its request fails while a reservation is unresolved. To reconcile offline, for example before a backup or a move to another host, stop the signer and run `duskchess-referee-signer recover --journal <path> --contract-id <64-hex>` with `DUSKCHESS_REFEREE_KEY_FILE` set. It prints `recovered`, or `clean` if there was nothing to do.

**Start-up refuses to serve if** the journal is missing, belongs to another key, or can't be parsed, if a pending reservation fails its checks, if the contract's `referee_pk` isn't this key, or if the node isn't on chain 2.

**Traps in moving from a laptop to Fly.io:**

| Trap | Why it matters | Rule |
|---|---|---|
| Default journal path | It sits beside the key file. Here the key arrives through `[[files]]` on a disk that is wiped on every deploy | Always pass `/data/referee.journal.json` on the volume |
| `--init-journal` | A daemon that creates a missing journal forgets every past decision | The daemon has no such option. George places the empty journal once, by hand |
| Two machines | Two volumes mean two journals, and two conflicting signatures become possible | Exactly one machine. A second gets an empty volume and refuses to start, because of the rule above |
| Restored volume | Snapshots are daily. An old journal looks valid but misses recent decisions | The settlement worker compares `journalEntries` with the signatures in Postgres and stops if the signer has fewer |
| Lost volume | A volume lives on one physical server | Reconcile the backup against each stored signature, transcript and final chain state. If evidence is incomplete, retire the key and let open matches expire |

Phase 1 uses a **new referee key**. The Phase 0 key has lived on a workstation.

### 2.6 Chain helper and the gas account

`crates/chain-helper` is one small Rust binary inside the game server's image, run as a child process. The JavaScript SDK can read the chain but can't sign or send without a wallet, so two jobs need Rust:

- `verify-auth`: checks a wallet's `signAuth` signature at login.
- `submit`: builds a public transaction with `Transaction::moonlight`, posts it to the node's `/on/transactions/propagate`, and prints the hash.

The game server supplies the configured contract ID. `submit` permits four functions with zero deposit and value â€” `begin_verification`, `settle`, `expire`, `claim_for`. The dedicated gas account holds at most 5 test-DUSK by operational policy. The game server serializes submissions and stores their nonces. The helper's restrictions do not protect a stolen key used outside the helper.

### 2.7 Settlement worker

One row per staked game in `settlement_jobs`. The worker reads the chain before every step and treats "someone already did this" as success. While waiting for verification, settlement or payout, it schedules the next check after 2 s. The review hold is unchanged.

| Step | Does | Moves on when |
|---|---|---|
| `SIGN_VERIFY` | Asks the signer to commit the game | The signature is stored |
| `SUBMIT_VERIFY` | Sends `begin_verification` | Final, state is `Verification`, hash matches |
| `HOLD` | Waits at least 60 s for analysis and, if flagged, for a review or the cutoff | The outcome is decided and **stored** |
| `SIGN_SETTLE` | Asks the signer for that stored outcome | The signature is stored |
| `SUBMIT_SETTLE` | Sends `settle` | Final, `resolution` matches |
| `PAYOUT` | Sends `claim_for` for each player still owed | Both slots are zero |
| `DONE` / `EXPIRED` | Nothing | â€“ |

- Both players receive the signature. Manual submission remains available if the gas account is offline or the relay budget is exhausted.
- `begin_verification` is optional on chain (ED-04). If it isn't final by the review cutoff, settle straight from `Funded`.
- If the settlement deadline passes, the worker calls `expire` and `claim_for`, like anyone else could.

### 2.8 Licences

| Part | Licence | Duty |
|---|---|---|
| Stockfish 19 | GPLv3 | Runs only as its own unmodified program. Keep its licence file and a link to the `sf_19` source in the image and on `/licences`. Never bundle `stockfish.js` or its WASM in the web app |
| Cburnett pieces | 3-clause BSD, chosen from the options on Wikimedia Commons | 12 SVG files in `apps/web/public/pieces/cburnett/`, with `LICENSE` (copyright Colin M.L. Burnett) and `SOURCE.md` listing each file's Commons URL and SHA-256. Credit on `/licences` |
| Chessnut pieces (Modern) | Apache-2.0 | Credit Alexis Luengas and ship the [licence](../apps/web/public/pieces/chessnut/LICENSE) |
| Spatial and Fantasy pieces | MIT | Credit Maurizio Monge and ship the [Spatial](../apps/web/public/pieces/spatial/LICENSE) and [Fantasy](../apps/web/public/pieces/fantasy/LICENSE) notices |
| `chess.js` 1.4.0 | BSD-2-Clause | Notice on `/licences` |
| Lichess open database | CC0 | None. Used for calibration only |

**Don't install these.** They are common in chess projects and would put GPL code in the browser bundle: `chessground` and `chessops` (both GPL-3.0-or-later), and Lichess's own piece files. CI fails if a GPL or AGPL package appears in the dependency tree of `apps/web`.

The board is our own SVG component, so no board library is needed.

### 2.9 Recovery page

Build `recover.html` with the web app. Host the static bundle, assets and pinned drivers independently of the game service (P1-D6). The page talks to a Dusk node and Dusk Wallet. It has no dependency on the game server, PostgreSQL, referee, relayer or engine.

- Keep the archived deployment and driver available. A missing or invalid new contract ID must leave older recovery paths usable.
- For paged deployments, follow the cursor through empty pages. The [client](../packages/escrow-client/src/pages.ts) reports truncation and returns a continuation cursor after 200 pages. The original deployment uses the unpaged read.
- The creator may cancel an unjoined match. From the applicable deadline onward, anyone can expire an unresolved match and trigger payment to the recorded beneficiaries. Pausing never blocks these actions.

Test the static bundle under a subpath with the application hosts blocked. Verify the pinned driver, contract ID and call in the wallet before signing.

## 3. Open lobby

### 3.1 Schema

The [PostgreSQL migrations](../services/game-server/migrations/) define the schema. The server applies them on startup. A new database needs the full sequence, including the profile and flexible entry constraints.

| State | Invariant |
|---|---|
| `sessions`, `lobby_seeks` | Each session has at most one active match. Partial unique indexes limit open tables by session, account and network hash. The server stores a keyed hash for the IPv4 address or IPv6 /64. |
| `server_epoch`, `server_heartbeat` | The current epoch fences earlier writers. The heartbeat records downtime independently of seat claims. |
| `matches`, `match_moves` | The committed ply, clocks, draw-offer counts, terminal record and hash survive a restart. Move IDs make retries idempotent. |
| `escrow_bindings` | The server stores the contract, salt, match ID, accounts and positive entry before players submit deposits. Both the binding and the seek enforce the [server entry limit](#13-entry-and-escrow-limits). |
| `anticheat_reports`, `user_reports` | A player can report a game once. Only a flagged analysis can support a review-based void. |
| `settlement_jobs`, `relayer_submissions`, `relayer_calls` | Jobs persist signatures and state. Pending submissions retain nonces and failure counts. The call log supports gas budgets across restarts. |

### 3.2 Claiming a seat

A conditional update prevents two players taking the same seat. It cannot alone prevent someone joining another table while their own table is being joined. [`claimSeat`](../services/game-server/src/store.ts) handles both races in one transaction.

1. Read the creator's session ID, check the server epoch and lock both sessions in ID order. Reject self-joins, missing sessions and players already in a game.
2. Check wallet identity for `STAKED` games and the public-table flag for public entries. Claim only an open, unexpired, unpinned seek with distinct player accounts for a funded game. If the update returns no row, roll back.
3. Cancel the joiner's own open table. Use the creator's chosen colour or draw random colours on the server.
4. Insert the match with both clocks at the base time. Casual play starts in `LIVE`. Both kinds of `STAKED` match enter `READY_CHECK` internally. Only public matches prompt for confirmation.
5. Set both sessions' active match IDs. Notify the clients only after commit.

Creating a table also locks the creator's session. The expiry sweep uses `FOR UPDATE SKIP LOCKED` so it can skip an active claim.

### 3.3 WebSocket protocol

The [client messages](../packages/protocol/src/client.ts), [server messages](../packages/protocol/src/server.ts) and [shared value types](../packages/protocol/src/common.ts) are executable Zod schemas. The server checks the session and origin on upgrade to `/ws`. Client frames are JSON text with a 4,096-byte limit. Unknown fields fail validation. Amounts are decimal strings in LUX and durations are integer milliseconds.

| Message | Behavior |
|---|---|
| `ping` | Returns an acknowledgment so the browser can measure connectivity independently of move processing. |
| `lobby.subscribe` | Returns a snapshot, followed by seek updates and delayed live cards. A sequence gap requires resubscription. |
| `seek.create`, `seek.cancel`, `seek.join` | Create or cancel a table, or join by ID or invite code. The request ID correlates each command with its acknowledgment or error. |
| `match.ready_check`, `match.escrow_tx` | Confirm a public entry or report a wallet submission. The server checks the chain before advancing funding. |
| `match.state`, `match.move` | Restore the full state on reconnect. A retried move with the same `clientMoveId` returns the original acknowledgment. |
| `match.resign`, `match.draw_offer` | Only a player in that match can resign, offer a draw or respond. |
| `spectate.subscribe` | Delivers the delayed stream, including its own clocks and result. |

The legacy `george` field remains on the wire for compatibility. The [lobby](../services/game-server/src/lobby.ts) always returns `{ state: "away" }`, cancels old pinned seeks at startup and excludes them from the lobby. It does not publish the account holder's presence.

### 3.4 The three ways to play

#### Casual, no wallet

1. Click a table, or open `/join/:code`.
2. The seat is claimed and the match is created as `LIVE` in one transaction.
3. Both boards appear. White has 60 s to move, then Black has 60 s to reply. White's game clock starts after Black replies.

**Target:** from click to a playable board in under 2 s for 95% of joins, measured in the browser. The server's share is under 150 ms.

#### Private `$DUSK` invite

`create_match` must name the opponent's account, so the friend has to arrive and log in **before** the creator pays. Joining a private invite starts the same pre-flight checks as a public table immediately (DC-13). The server uses `READY_CHECK` internally while it checks the accounts and escrow. Neither player receives a ready prompt or has to confirm during that check. Once the checks pass, both players see `FUNDING` and the creator can deposit first.

If the server restarts before it stores funding, it aborts the pending match, releases both players and reopens the table if still eligible. Neither player gets a miss. After funding is stored, the server resumes from the saved escrow binding.

#### Public `$DUSK` table (disabled by default)

`PUBLIC_STAKED_LOBBY_ENABLED=false` is checked in three places: `seek.create`, the claim SQL, and the lobby snapshot. While it is off, a switch in the UI isn't even shown.

```mermaid
sequenceDiagram
  participant A as Creator
  participant S as Game server
  participant B as Opponent
  participant C as dusk:2
  B->>S: seek.join
  S->>S: claim seat, phase READY_CHECK
  S->>A: match.ready_check, 60 s
  S->>B: match.ready_check, 60 s
  A->>S: ready
  B->>S: ready
  S->>C: check balances, pause, limits and outage margin
  S->>S: store salt and escrow match ID, phase FUNDING
  S->>A: match.state, AWAITING_CREATE
  A->>C: create_match names B, deposits stake
  S->>C: wait for final, read get_match
  S->>B: match.state, AWAITING_JOIN
  B->>C: join_match, deposits stake
  S->>C: checkFunding says funded
  S->>A: match.state, LIVE
  S->>B: match.state, LIVE
```

**Checks for both kinds of staked table before anyone signs**

- Each public balance is at least the stake plus 0.06 DUSK, enough for two calls at the full gas limit.
- The contract is reachable, unpaused and configured with the expected outage margin. The entry must fit any nonzero `max_stake_lux`.
- Compute `total_locked_lux + pending commitments + 2 Ã— entry`. This must fit in `u64` and stay within `max_total_locked_lux` when that cap is positive. The server serializes preflight checks. The contract still checks capacity on each deposit because outside calls can change it (ED-08).

The browser works out the match ID from the salt itself and refuses to sign if it differs from the server's.

**When something goes wrong:**

| Event | Result |
|---|---|
| At a public table, the opponent declines or only the creator confirms within 60 s | Seat reopens with its remaining time. Nothing was signed |
| At a public table, the creator declines or misses the 60 s deadline | Table closes. The opponent goes back to the lobby |
| Two missed ready-checks in 10 min | 5 min cooldown for that session, account and IP hash |
| Creator hasn't sent within 90 s, and nothing is on chain after 30 blocks | `ABORTED`, both released |
| Opponent hasn't sent within 90 s of the create being final | Opponent is released with a cooldown. The creator sees one button: cancel and take back the stake |
| Creator vanishes after paying | The gas account calls `expire` at `join_deadline`, then `claim_for` |
| Wallet reports an unknown outcome | Never resend. Read `get_match` for the stored ID |
| Someone funds a match after we gave up on it | No game is played. Both stakes come back at the deadline |

The first wallet report of a sent or uncertain transaction for each deposit triggers an immediate chain check. Regular polling continues every 2 s. **No game starts on a hash, an event, or "executed".** Only the Phase 0 `checkFunding` verdict `funded` moves a match to `LIVE`.

### 3.5 HTTP endpoints and login

| Route | Purpose |
|---|---|
| `POST /api/session` | Creates or resumes a guest session. The cookie is `HttpOnly`, `SameSite=Lax` and `Secure` in production |
| `PATCH /api/profile` | Validates the session's display name and optional avatar, then refreshes the lobby and match views |
| `GET /api/auth/challenge` | One-time nonce, valid for 5 min |
| `POST /api/auth/verify` | Checks the `signAuth` result and binds the account to the session |
| `GET /api/invite/:code` | What a table offers, for the join page and link preview |
| `GET /api/matches/:id/record` | Finished games only: record bytes, hash and PGN |
| `POST /api/matches/:id/report` | One user report per player per game |
| `GET /healthz` | Database, engine, signer and node status, in words |

**`signAuth` login is separate from settlement.** DC-07 still stands: a wallet signature never decides a result. The login proves which account is sitting at the board. It must be bound to our domain, nonce, chain `dusk:2` and expiry.

The [login handler](../services/game-server/src/auth.ts) reconstructs the signed payload. The chain helper verifies it. A successful login rotates the session token and closes sockets authenticated with the old cookie. The browser test uses a simulated wallet. A real extension round trip is part of [live acceptance](#65-live-acceptance-on-dusk2).

### 3.6 Presence, limits and abuse

| Control | Value |
|---|---|
| Heartbeat | Server ping every 5 s. After 20 s of silence the open table closes |
| Table lifetime | 10 min, then `EXPIRED`. One click opens a new one |
| Open tables | 1 per session, per IP hash and per account, enforced by the database |
| Live games | 1 per session |
| `seek.create` | 6 per min per session, 20 per min per IP |
| `seek.join` | 10 per min per session |
| `match.move` | 10 per s, bursts of 20 |
| Everything else | 30 messages per 10 s |
| HTTP API | 8 KiB per body, 30 requests per 10 s per network. Up to 30 new sessions per 10 min. Resuming a session consumes only the HTTP allowance |
| Health | Separate allowance of 20 requests per network, refilling at one per second. Concurrent checks share database and node reads |
| Sockets | 5 per session, 20 per IP (max 30 upgrades per min per IP). 500 in total at launch |
| Slow clients | Closed when 256 KB is waiting to be sent |
| Text from users | The server validates 3â€“20 character ASCII display names, including reserved-name checks. There is no chat. |

Players sharing the same network hash can join each other's tables. Only one can have an open table at a time.

### 3.7 Lobby screen, practice and profile

**Dusk.Chess** is the display name. Package names, the session cookie and the `DUSKCHESS_GAME_V1` domain keep their existing identifiers. Every screen carries the [DC-16 independence and testnet notice](decisions.md#dc-16-amendment).

- **Lobby.** Visiting the site never opens a table. **Play now** opens the creation form. The lobby separates open tables from delayed live games. A private invite is shared by link. While reconnecting, the last list is marked stale and joining is disabled.
- **Entries.** Choose a preset or enter a custom amount. The prize shows twice the entry. Lobby and invite buttons show `Join Â· X $DUSK` before the player commits. The wallet link points to the browser's extension store.
- **Practice.** The lobby has a local board. The full-size `/practice` page adds opening and endgame presets, move navigation and PGN export. Practice moves never enter a server game.
- **Profile.** Choose a name, request a suggested username and pick an elf, dwarf, wizard, halfling or ent avatar. DC-14 removed the automatic â€œChallenge Georgeâ€ seat. `GEORGE_ACCOUNTS` only reserves the â€œGeorgeâ€ handle on `/profile` for verified accounts.
- **Themes and board.** The browser preferences offer seven [site themes](../apps/web/src/lib/site-theme.ts), all dark â€” Arcade â€™96 (default), Classic, Obsidian, Hearth & Timber, Tactical, Midnight Cyber and Grandmaster. Each one comes with a [board and pieces](../apps/web/src/board/theme.ts) that can then be changed on their own. The seven boards are Retro Phosphor (default), Tournament Green, Classic Walnut, Neon Grid, Stealth Olive, Dusk Blue and Midnight Slate. The six permissively licensed SVG sets are Pixel â€™96 (default), Classic (Cburnett), Modern (Chessnut), Cyber, Spatial and Fantasy. Appearance and profile settings never enter the game hash or escrow.

The board has 64 labelled buttons. Arrow keys move focus and Enter selects a square. Dragging, clicking and typed moves are supported. A live region announces moves and clock warnings. Reduced-motion mode disables piece animation.

## 4. Canonical `game_hash`

`game_hash = SHA-256(record)`. These are the 32 bytes that go into `begin_verification` and that `settle` must match. The contract, the attestation layout and the signer's journal rules don't change.

### 4.1 Exact bytes

`DUSKCHESS_GAME_V1`. No padding and no separators. Integers are little-endian, the same as the attestation. `f` is the FEN length and `n` the number of plies.

| Offset | Size | Field | Encoding |
|---|---|---|---|
| 0 | 17 | domain | ASCII `DUSKCHESS_GAME_V1` |
| 17 | 1 | `chain_id` | `u8`: 2 for staked, 0 for casual |
| 18 | 32 | `contract_id` | Raw bytes. Zeros for casual |
| 50 | 32 | `match_id` | The escrow match ID. Zeros for casual |
| 82 | 16 | `server_match_id` | UUID bytes in text order |
| 98 | 1 | `variant` | 0 standard. 1 is reserved for Chess960 and refused in Phase 1 |
| 99 | 1 | `fen_len` | `u8` |
| 100 | `f` | `start_fen` | ASCII, all six fields |
| 100 + f | 4 | `base_ms` | `u32` |
| 104 + f | 4 | `increment_ms` | `u32` |
| 108 + f | 8 | `started_at_ms` | `u64`, Unix time |
| 116 + f | 1 | `result` | WhiteWin 1, BlackWin 2, Draw 3, Void 4, as in the escrow's `Outcome` |
| 117 + f | 1 | `termination` | See below |
| 118 + f | 4 | `tail_ms` | `u32`. Time used by the player to move after the last ply |
| 122 + f | 2 | `ply_count` | `u16`, at most 600 |
| 124 + f | 9 Ã— n | plies | `uci[5]` ASCII, zero-filled on the right, then `elapsed_ms` as `u32` |

A standard game is `180 + 9n` bytes, so 5,580 at most.

| Code | Termination | Allowed result |
|---|---|---|
| 1, 2, 3, 4 | Checkmate, resignation, timeout, abandonment | 1 or 2 |
| 5, 6, 7, 8 | Stalemate, insufficient material, threefold, 50 moves | 3 |
| 9, 10, 11 | Agreement, timeout without mating material, move cap | 3 |
| 12, 13 | No first move, server abort | 4 |

**Reader rules.** Refuse a wrong domain, an unknown code, a result that doesn't fit its termination, a move that isn't UCI, a non-zero byte after a 4-letter move, or any byte left over.

### 4.2 Why it is built this way

- **`result` is what happened on the board.** The hash is committed before the anti-cheat hold and can't change afterwards. If a game is voided later, the hash stays and only the signed `outcome` becomes `Void`.
- **Remaining clock time isn't stored.** It follows from the settings and `elapsed_ms`, so the record can't contradict itself.
- **Player keys aren't stored.** `match_id` already fixes both players and their colours on chain, and the attestation signs their keys.
- **PGN is generated from the record**, with `[%clk]` and `[%emt]` comments, for people to read.

**Checking a record** means replaying it: every move is legal, every move and player-initiated termination leaves strictly positive time on the active clock (before any increment), a timeout or no-first-move void has `tail_ms` equal to the time left, and the termination matches the final position. The result page does this in the player's browser and shows "Record matches the hash on chain".

### 4.3 Golden vector

Scholar's mate at `3+0`. Computed separately in Node and Python with the same result.

| Field | Value |
|---|---|
| `chain_id`, `contract_id`, `match_id` | 2, `0xCE` Ã— 32, `0x11` Ã— 32 |
| `server_match_id` | `00112233-4455-6677-8899-aabbccddeeff` |
| `start_fen` | `rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1` (56 bytes) |
| `base_ms`, `increment_ms`, `started_at_ms` | 180000, 0, 1798761600000 |
| `result`, `termination`, `tail_ms` | 1, 1, 0 |
| Plies | `e2e4` 1200, `e7e5` 900, `d1h5` 2100, `b8c6` 1500, `f1c4` 1800, `g8f6` 2400, `h5f7` 3000 |
| Length | 243 bytes |
| **`game_hash`** | `4bb8bcbe7ac0f6f778aa3a65f0e8b1d3dc0ac66dc56b581c6685c132dbebd10a` |

| Variation | Length | `game_hash` |
|---|---|---|
| The same game as casual: `chain_id` 0, both IDs zero | 243 | `dce4e85ff54a61157b0cf735b4e210b7ba02661e9e06b365a0686b868d574cf9` |
| Staked, no plies, `result` 4, `termination` 12, `tail_ms` 20000 | 180 | `dbd3e999030304f80ea83d55b5e034261028b6e2ab4e727708456db6043ea1e4` |

Both `packages/game-record` (TypeScript, for the server and browser) and `crates/game-record` (Rust, for the signer) must reproduce all three encodings. The third vector retains its original `tail_ms` of 20000 for byte parity. Current `NO_FIRST_MOVE` replays require 60000.

## 5. Escrow contract changes

Seats, public confirmation and the feature flag live on the server. The creator names the opponent in `create_match` and deposits in that call (ED-02). Neither a waiting table nor a ready check locks funds.

The [contract](../contracts/chess-escrow/src/lib.rs) reads the [deployment limits](#13-entry-and-escrow-limits) and timing from `InitArgs`. It exposes both caps and the current liability through `get_status()`. Changing deployment parameters requires a new deployment. There is no administrative sweep, upgrade or fee.

The paged read (P1-D3) bounds each scan to 500 inspected records and keeps `matches_with_funds` for compatibility. The original scan limit is documented in findings `M-3` and `I-05`.

```rust
/// Looks at up to 500 records after `after`, in ID order. Start with 32 zero bytes.
/// `next` is the last ID looked at, or None at the end. A page may be empty and still have a next.
pub fn matches_with_funds_page(&self, player: PublicKey, after: [u8; 32]) -> FundsPage

pub struct FundsPage { pub ids: Vec<[u8; 32]>, pub next: Option<[u8; 32]> }
```

Start with a zero cursor. Continue from the last ID inspected even if the page had no matching records. Stop when `next` is absent.

For a new contract, record the WASM and driver hashes, run the VM and property suites, both gas checks and M1â€“M3. Verify that concatenated pages equal the unpaged result without duplicates. Before enabling deposits, check the deployed values, repeat G1, G2 and G5 with the release timing and add the contract and its driver to recovery without removing earlier deployments.

## 6. Execution plan

### 6.1 Release checks

| Component | Evidence required |
|---|---|
| Contract and signer | Deployment parameters, final funding, canonical bytes, all three [golden vectors](#43-golden-vector), a single journal and a tested restore |
| Chain helper | Wallet login round trip and four permitted relay methods with zero value and deposit |
| Game server | Concurrent seat claims, clock and replay agreement, stale-writer rejection, restart and settlement recovery |
| Engine | Bounded analysis, retry and fallback. Public entries additionally require human-game calibration and a measured assisted-game detection rate. |
| Web | Keyboard and screen reader play, phone and desktop layouts, profile validation, entry amounts, funding errors and independent multi-contract recovery |
| Deployment | One active game server and signer, no public signer or engine ingress, verified backups and recovery with the application offline |

The [threat model](phase1-threat-model.md) distinguishes local results from outstanding live checks. [CI](../.github/workflows/ci.yml) runs the TypeScript checks, Rust crate checks, web build and offline release gates. The VM runs, two-browser tests, operator drills and live acceptance are separate.

### 6.2 End-to-end tests

The [Playwright suite](../tests/e2e/README.md) runs two browser contexts against the real web app, game server, PostgreSQL and contract drivers. It simulates the wallet, node, escrow, referee, helper and engine locally. The VM suite exercises compiled escrow WASM separately. CI never contacts `dusk:2`.

| Test | Proves |
|---|---|
| Casual game to checkmate, one player on a phone viewport | Lobby, claim, board and matching hash on both sides |
| Private staked win, draw and void | Direct funding without a ready prompt, commit, settlement and exact payouts |
| Reload both browsers mid-game | Same position and clocks, no lost move |
| Two contexts join one table together | One plays, the other gets `SEEK_GONE` and is back in the lobby |
| Flagged game, no reviewer | Automatic void, each player gets exactly their stake |
| `PUBLIC_STAKED_LOBBY_ENABLED=false` | A hand-written `seek.create` and `seek.join` are both refused |
| Every server stopped after funding | `recover.html` returns both stakes after the deadline |

### 6.3 Fault injection

For each local restart case, verify a single result, at most one signature per domain for the match and exact balances. The two-browser suite covers K1, K2, K6 and K12. See the [recovery checklist](phase1-threat-model.md#crash-and-recovery-checklist) for the other cases.

| # | Kill | At | Expected |
|---|---|---|---|
| K1 | Game server | Move received, not committed | Client resends. The move counts once |
| K2 | Game server | Move committed, not sent | Both clients see it after reconnecting |
| K3 | Game server | A new process starts while the old one runs | The old one writes nothing |
| K4 | Game server | Seat claimed, nothing sent | Both find their match when they reconnect |
| K5 | Game server | Create signed, hash not yet reported | Found through the stored match ID. No second deposit |
| K6 | Game server | Game ended, job not started | Job is created on restart, same hash |
| K7 | Signer | Journal saved, reply lost | Retry returns the same signature |
| K8 | Signer | Between verify and settle | Settles with the same hash. Another hash is refused |
| K9 | Settlement worker | `settle` sent, result unknown | Reads the chain. No second payout |
| K10 | Engine | During analysis | One retry, then `FAILED`, then the board result |
| K11 | Database | Failover during a game | Clocks pause. Over 120 s, the game is void |
| K12 | Everything | After funding, until the deadline | Full refund through `recover.html` |

### 6.4 Independent review and regression tests

Record the source revision, contract ID, artifact hashes, redacted settings and referee **public** key. Repeat A01â€“A15 and check the following cases against local code and owned test accounts only.

| ID | Attack | Must hold |
|---|---|---|
| B01 | Join one table 100 times at once. Join while being joined | One match per seat, one live game per player |
| B02 | Move out of turn, for the opponent, twice, late, or illegally | Refused. The clock isn't changed |
| B03 | Clock and ply validation | Only server time counts. Both clocks stay paused through ply 2. A missed first move voids the game. |
| B04 | Login and session rotation | Each challenge works once. Old sockets close on login. A current cookie remains a bearer credential. |
| B05 | Claim an account without its key | Can't take a staked seat |
| B06 | Connect from another website | Upgrade refused |
| B07 | Get the live position through spectating, the lobby or any endpoint | Never fresher than the delay |
| B08 | Start a game with a pending, failed or unrelated transaction | Stays in `FUNDING` |
| B09 | Reach the signer from outside, or without a token | No route, or refused |
| B10 | Ask the signer for another match's record, a changed record, or a result the record doesn't show | Refused. `Void` is the only alternative |
| B11 | Signer and journal continuity | Verify single-instance operation, startup refusals and restored decisions. Entry counts alone cannot establish equivalence. |
| B12 | Send hundreds of user reports | Nothing changes |
| B13 | Crash, stall or overload the engine | The board result stands. Public staked tables stop |
| B14 | Bypass the public flag by hand-written messages | Refused in both places |
| B15 | Drain the gas account's scope | Only the four functions, no deposit |
| B16 | Confirmation and funding timeouts | Private invites skip confirmation. Public tables allow 60 s. Repeated misses trigger cooldown. Unresolved deposits become refundable at expiry. |

**Four planted faults** check that the tests can fail. They follow the M1â€“M3 rules: local copies only, one at a time, thrown away afterwards.

| Fault | Must be caught by |
|---|---|
| M4: claim a seat without locking the sessions | B01 |
| M5: signer skips comparing the record's `match_id` | B10 |
| M6: moves ignore `owner_epoch` | K3 |
| M7: a void is allowed without an engine flag | B12 |

Independent review requires positive controls, detection of all four faults and no unresolved critical or high findings. During retesting, reproduce each finding on the previous build and verify the fix on the candidate. Rerun the suite and record outstanding risks. Any unexplained balance discrepancy blocks release.

### 6.5 Live acceptance on `dusk:2`

Low-volume live smoke verification with two wallet profiles.

| Gate | Pass when |
|---|---|
| **P1-G1** Casual | Two people on different networks finish a game from a shared link, without a wallet |
| **P1-G2** Private staked | Win, draw and void each settle without anyone touching a server. Payouts are exact |
| **P1-G3** Check the record | The hash computed from the downloaded record equals the one on chain |
| **P1-G4** Kill the server | Killed mid-game and restarted. The game finishes and settles |
| **P1-G5** Kill everything | Fly.io apps stopped after funding. Both stakes come back through the hosted `recover.html` |
| **P1-G6** End state | `total_locked_lux == 0`, and no job left unfinished |

Enabling public `$DUSK` tables requires P1-G1 through P1-G6, independent retesting, review of the engine calibration results and George's written approval.

### 6.6 Where Phase 1 stops

The current scope includes standard chess, practice, profiles, casual and private `$DUSK` games, delayed spectating, settlement and recovery. Public entries remain gated. Chess960, chat, multiple game servers and lag compensation are outside this scope.

Rematches, player history, ratings, the community cup and the separate `DRC721` collectible are deferred. The release checker rejects `DRC721` references in the escrow contract, Rust crates, services, shared packages and web source.

## 7. What was checked

| Claim | How |
|---|---|
| The schema loads and the claim is safe | Run on PostgreSQL 17.12: 100 people joining one table, 300 mutual joins, 240 rounds of joining while being joined, 20 parallel moves for one ply, a stale epoch, and 10 workers sharing 30 jobs. No double seats and no deadlocks |
| The session lock is needed | With it removed, all 240 rounds put a player in two games |
| Golden hashes | Node and Python agree on all three. The game was replayed to mate in `chess.js` |
| `chess.js` 1.4.0 limits | Run: no Chess960 castling, and mate on the 100th half-move also reports a draw |
| Licences | npm metadata, Lichess `COPYING.md`, Wikimedia Commons file page, Stockfish `sf_19` README |
| Fly.io limits | Its docs, 2026-12-30: private network scope, one volume per machine, daily snapshots, regions and Postgres pool mode |
| Signer and node behaviour | Read in `crates/referee-signer` and the pinned Rusk source |

The [build log](build-log.md) records results for the tested revisions. The real wallet login, live relay, deployment recovery and engine calibration require separate evidence. Local tests alone cannot establish live acceptance.

**Risks accepted for Phase 1:**

| Risk | Effect |
|---|---|
| The game server decides chess results | An incorrect result can direct any unsettled prize to the wrong recorded player. A deployment with no total cap has no configured ceiling on aggregate exposure |
| One game server and one signer | A crash can pause play. Recovery after expiry still requires a reachable node and a transaction with gas |
| Reliance on a public Dusk node | If it lies or stops, staked play stops or can be misled. Casual play continues |
| Bullet games across continents | The player further from Frankfurt loses a little time on every move |
