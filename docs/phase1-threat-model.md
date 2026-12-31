# Dusk.Chess threat model and verification

Dusk.Chess is George's personal project for standard chess on `dusk:2` with zero-value test funds. The [decision ledger](decisions.md) governs [architecture and acceptance](phase1-architecture.md#6-execution-plan). Limit testing to project code, isolated infrastructure and accounts you own. Never load-test the shared testnet. Follow the [private disclosure policy](../SECURITY.md) for suspected issues.

## What must remain true

| Boundary | Authority, limits and failure behavior |
|---|---|
| Browser and Dusk Wallet → game | Browser inputs and transaction hashes are claims. Only the extension handles player keys. `auth.ts` binds a five-minute, single-use challenge to session, origin and account. `server.ts` checks the socket origin and session. A live cookie remains a bearer credential. Keep HTTPS/WSS, secure cookies and the same origin. |
| Public game → private PostgreSQL 17 | One Node process owns the clocks and standard chess rules. `store.ts` persists the ply and clocks before broadcast, fences old owners by epoch and commits the terminal transcript, hash and job together. The game and database are trusted for the truth of play. A compromised one can fabricate a plausible result between the recorded players. |
| Game → private engine | Send only analysis inputs. No database or signing secrets. `services/stockfish-worker/src/engine.ts` runs unmodified Stockfish as a separate UCI process. Analysis can trigger review and refund, never award a win. User reports have no vote. Failure after one retry preserves the board result and closes public stakes. Casual analysis has no effect on play. |
| Game → private referee → volume | `crates/referee-signer/src/daemon.rs` authenticates the token, checks canonical record encoding, chain, contract, match, termination and outcome. `node.rs` and `lib.rs` independently check final funding, referee and six-block margin. A configured second node must agree. The signer trusts the game for play history. It can sign the recorded result or Void. `journal.rs` binds both domains to one hash and persists each decision before reply. |
| Signer continuity | Use one key, one signer instance and a single writable journal (`/data/referee.journal.json` on Fly.io). No automatic creation. A valid older copy can parse. `settlement-worker.ts` stops new signing requests when journal entries fall below stored signatures. Equal counts cannot detect all divergent histories. Reconcile individual decisions per the [restore runbook](../deploy/README.md) before resuming. |
| Game → helper → node | `clients.ts` serializes relays and supplies the pinned contract ID. `crates/chain-helper/src/submit.rs` accepts only `begin_verification`, `settle`, `expire` and `claim_for` on chain 2 with zero value and deposit. The ID comes from the caller. The dedicated gas key is operationally limited to ≤5 test-DUSK. Keep manual submission and claims available. |
| Node → escrow | `chain.ts` checks the driver pin, final transaction and matching contract state. `get_status()` exposes deployment-specific limits. The default join window is 360 blocks and settlement lasts 360 + 180 + 2,160 blocks after funding. Pause blocks new deposits. Verification cannot extend expiry. No rake, sweep or third-party payout. A node outage delays evidence and claims. |
| Independent static recovery → wallet and node | No game, database, signer or engine dependency. Pin each deployment and driver. Keep the archived unpaged Phase 0 path. Phase 1 `matches_with_funds_page(player, after)` uses an exclusive cursor and contract-defined page bound. `packages/escrow-client/src/pages.ts` follows the cursor through empty pages and returns a continuation cursor if the scan stops at 200 pages. `deployments.ts` keeps Phase 0 listed when Phase 1 has no valid ID. Check wallet destination, contract and call before signing. |

Only the game service has public ingress in the Fly.io templates. In the [VPS setup](../deploy/vps/README.md), Caddy fronts the game service and the signer and engine listen on loopback. Check actual public IPs, instance counts and mounts separately from `deploy/scripts/check-release-gates.mjs`. The offline checks do not establish the running configuration.

### Entry limits and funding

DC-15 supersedes P1-D1 for new deployments. [Deployment preparation](../scripts/prepare-phase1-deploy.mjs) defaults to `0 / 0` for `max_stake_lux` and `max_total_locked_lux`. A zero value disables that cap. Both can be set independently in `InitArgs`, subject to checked `u64` arithmetic. Existing contracts keep their original limits. An uncapped deployment has no configured ceiling on total exposure to an incorrect verdict.

The protocol and PostgreSQL limit each positive entry to **4,611,686,018,427,387,903 LUX** so a prize of twice the entry fits in a signed 64-bit integer. Check the exact amount shown on the invite against the deposit. Verify both nonzero caps and uncapped operation. Include pending commitments in the projected liability. The contract checks each deposit again because another transaction can use capacity between the two deposits.

Private `$DUSK` invites go directly to preflight and funding with no ready prompt. Public `$DUSK` tables default to `PUBLIC_STAKED_LOBBY_ENABLED=false`. When explicitly enabled, both players have 60 s to confirm. Both paths require distinct authenticated accounts, sufficient balances and gas, an unpaused contract, matching terms and final deposits before play.

### Opening moves and identity

- `FIRST_MOVE_MS = 60_000` allows 60 s for White and then 60 s for Black. Both clocks stay paused through ply 2 with no increments. Missing either deadline voids the game as `NO_FIRST_MOVE`. The 45 s abandonment timer cannot start before both have moved.
- The server validates profile names and avatar IDs. A handle never proves account ownership. The automatic “Challenge George” seat was removed. `GEORGE_ACCOUNTS` only reserves the “George” handle for verified wallets on `/profile`.
- Practice moves stay local. The seven dark site themes (Arcade ’96 by default), seven board themes and six permissively licensed SVG sets (Pixel ’96, Classic, Modern, Cyber, Spatial and Fantasy) are browser preferences. They cannot change the game hash, escrow terms or payout.

## Evidence and outstanding checks

The matrix links each requirement to implementation and test evidence. The server tests use `test/fakes.ts` and `test/staked.ts` for simulated dependencies. Treat the browser suite, Rust VM and signer tests, deployment checks and live acceptance as distinct evidence.

Paths below default to `services/game-server/src/`. A bare test name such as `casual` means `services/game-server/test/casual.test.ts`. Worker names refer to `services/stockfish-worker/`, signer and helper to `crates/referee-signer/` and `crates/chain-helper/`. VM means `contracts/chess-escrow/tests/escrow_vm.rs`.

### Independent verification on the frozen local build

For each case record a permitted operation that succeeds, the expected refusal or recovery, and observed state. Repeat the [escrow VM cases A01–A12](../contracts/chess-escrow/tests/escrow_vm.rs) and the [client](../packages/escrow-client/test/client.test.ts), [funding](../packages/escrow-client/test/funding.test.ts) and [recovery](../packages/escrow-client/test/recovery.test.ts) cases A13–A15. Record the revision, image and file hashes, redacted configuration, contract ID and referee public key.

| ID | Existing implementation and tests | Required evidence for independent review |
|---|---|---|
| B01 | `store.ts` `claimSeat`, `lobby-race` covers 100 contenders and simultaneous mutual joins | Exactly one occupant per seat and one active game per player, including the browser race. |
| B02 | `match-manager.ts`, `rules.ts`, `casual`, `rules`, `lobby-race` | Wrong player, turn, duplicate, illegal and late moves never advance the game or reset a clock. A retry counts once. |
| B03 | `clock.ts`, `store.ts` `commitMove`, `casual`, `packages/protocol/test/protocol.test.ts` | Check the 60 s opening deadlines, zero clock charge and increment through ply 2, and monotonic elapsed time from ply 3. Replay must match the committed clocks. |
| B04 | `auth.ts`, `server.ts`, `auth-http`, `profile`, `lobby` | Verify login rotation, expiry, one use, stale-session rejection and handle reservation. No profile update opens a table. |
| B05 | `auth.ts`, `clients.ts`, helper `tests/cli.rs`, `auth-http`, `lobby-race` | A staked seat needs the correct wallet proof. Confirm a real local provider round trip and distinct accounts. |
| B06 | `server.ts` socket prevalidation, `lobby` | Only an allowed exact origin and valid session upgrade. Check the browser and proxy boundary. |
| B07 | `spectators.ts`, `views.ts`, `lobby`, `restart`, `auth-http` | Check moves, clocks, results, previews and record availability across reloads. Enforce 30 s casual and 60 s staked. Existing spectator timing tests focus on casual games. |
| B08 | `chain.ts` `checkFunding`, `escrow-coordinator.ts`, `chain`, `ws-and-staked` | Check exact LUX amounts, server bounds, deployed caps and overflow checks. Require two final matching deposits. Pending, failed or mismatched calls never start play. |
| B09 | Signer `src/daemon.rs`, `tests/serve.rs` and deployment gates | Verify authenticated status and refused unauthenticated requests. Require separate owner-approved evidence of zero private-app public IPs. |
| B10 | Signer `tests/serve.rs`, `tests/cli.rs`, `crates/game-record/src/tests.rs` | Confirm chain, contract and match binding, canonical bytes, committed hash and result or Void. Repeat requests return the same signature. |
| B11 | Signer `src/journal.rs`, `tests/serve.rs`, `settlement` | Missing, corrupt or wrong-key journals fail startup. A short restore halts signing. Verify single-instance and full restore reconciliation separately. |
| B12 | `store.ts` `addUserReport`, `migrations/001_init.sql` and `002_heartbeat_and_reports.sql` under game-server, `settlement`, `lobby-race` | Repeated reports count once per player. Only flagged evidence permits review-based void. Board void remains independent. |
| B13 | Worker `src/server.ts`, `test/server.test.ts`, `test/stockfish.test.ts` and game `settlement` | Verify bounded queue, timeout, retry, fallback and public-stake suspension until healthy. |
| B14 | `lobby.ts`, `store.ts`, `lobby`, `lobby-race`, `settlement` | With the flag false, refuse both public staked create and join at the protocol boundary. Private and casual controls still work. |
| B15 | Helper `src/submit.rs` unit tests, `tests/cli.rs`, game `chain` | Inspect local transactions for the configured contract, four allowed methods, zero value/deposit and sequential nonces. Confirm balance limit independently. |
| B16 | `limits.ts`, `escrow-coordinator.ts`, `funding`, `ws-and-staked`, VM A04/A09 | Verify direct funding for private invites and the 60 s ready check for public tables. Two missed confirmations in ten minutes trigger a five-minute cooldown. Check seat release and refunds at the applicable deadline. |

### Crash and recovery checklist

Use disposable local state and controlled process stops at each boundary. For each restart retain the transcript hash, job state, decisions by domain, final heights and before/after balances with gas itemized. Require one result, at most one distinct signature per domain per match and exact payouts. The two-browser suite controls process stops around commit boundaries. Keep observations for the two sides of the move commit separate.

| ID | Existing evidence | Restart assertion |
|---|---|---|
| K1 | `restart` in-flight move, `casual` retry, `store.ts` `findMove` | Before commit, reconnect and resend the same client move ID. Exactly one ply commits. |
| K2 | `restart`, `store.ts` `commitMove` | After commit and before broadcast, both browsers recover the move and clocks. |
| K3 | `store.ts` `takeOver`, `lobby-race`, `restart` overlapping servers | The old process writes zero moves after takeover. The new one continues. |
| K4 | `store.ts` `claimSeat`, `lobby-race` and `lobby` | After seat commit and before notification, both sessions recover the same match without a second seat. |
| K5 | `ws-and-staked` explicitly restarts with a missing create hash on the fake chain | Repeat with the local contract. Rediscover via stored match ID without a second deposit. |
| K6 | `store.ts` `endMatch` and `repairJobs`, `restart` mate recovery, `lobby-race` | After game end and before processing, resume exactly one settlement job with the original hash. Check missing-job repair as well. |
| K7 | Signer `src/journal.rs`, `tests/serve.rs` replay and `tests/cli.rs` | Stop after durable save and before reply. Retry against the same volume and compare identical signatures and entry counts. |
| K8 | Signer `tests/cli.rs` cross-domain tests and `tests/serve.rs` committed hash | Restart between verification and settlement. Only the original hash settles. |
| K9 | `settlement-worker.ts`, `settlement` transaction retries, VM A08/A10 | After submission with unknown result, reread final state and outstanding credits. No duplicate payout. |
| K10 | Worker `test/server.test.ts`, `test/stockfish.test.ts`, game `settlement` | Lose analysis mid-game verification. Retry once, then `FAILED` and the board result if still unavailable. |
| K11 | `restart` simulates database failure, `db.ts`, `match-manager.ts` | Exercise a local database failover. Pause clocks, resume without downtime charges or persist `SERVER_ABORT` after an outage over 120 s. |
| K12 | `packages/escrow-client/src/recovery.ts`, VM A09/A10/A11 and paging tests, [standalone recovery tests](../apps/web/test/recover.test.tsx) | Stop all application services after funding. Keep the node available. At deadline recover both stakes through standalone Phase 1 `recover.html` with Fly blocked. |

### Required planted-fault evidence

Repeat these checks locally on one disposable copy per case. Retain the failing assertion and the clean-build pass. Never publish or deploy modified builds.

| ID | Invariant under test | Required detector |
|---|---|---|
| M4 | `store.ts` `claimSeat` serializes both session owners | B01, `lobby-race` guarantees one active match per session. |
| M5 | Signer `src/daemon.rs` binds the requested match to the record | B10, `tests/serve.rs` `auth_and_record_checks_precede_node_reads` must reject a mismatch before chain reads. |
| M6 | `store.ts` `commitMove` enforces the current owner epoch | K3, `lobby-race` and `restart` reject stale writes. |
| M7 | `services/game-server/migrations/001_init.sql` conditions review voids on `FLAGGED` | B12, `lobby-race` schema assertion and `settlement` report independence. |

### Browser and release sign-off

The results below apply to the initial local build. Recheck changes to entry limits, profiles and opening clocks against the release candidate.

- [x] **E2E and fault injection.** The [two-browser suite](../tests/e2e/README.md) passed 14 cases over at least four consecutive runs, including B01, B14, K1, K2, K6 and K12. All ten runtime fault checks triggered. The suite used real PostgreSQL, the game server, web app and drivers. It simulated the wallet, chain, signer, helper and engine. The VM suite checked the compiled escrow separately.
- [x] **Independent review.** Retesting detected M4–M7 on isolated copies. The initial local build passed 1,479 automated tests and 13 offline release gates.
- [ ] **Live acceptance.** With approval, George uses two real Dusk Wallet profiles on `dusk:2` at low volume. Verify `signAuth`, casual games across networks, automatic private win/draw/void settlement, downloaded hash equality, mid-game restart and independent recovery. Finish with `total_locked_lux == 0` and no unfinished job (P1-G1–P1-G6).
- [ ] **Public entries.** Keep the flag off until all live checks pass and George reviews the Stockfish calibration results and approves activation in writing. Require zero flags in 3,000 human player-games and a measured assisted-game detection rate.
