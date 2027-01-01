# `escrow-1v1` (V2 Experimental 1v1 Escrow Workspace)

> **Status: Experimental · Unaudited · Not Deployed on Dusk Testnet or Mainnet.**
> Live `duskchess.com` currently runs exclusively on the Phase 1 contract in `contracts/chess-escrow` (`chain_id == 2`, Dusk Testnet). Nothing in `apps/web`, `services/game-server`, or `crates/referee-signer` consumes this crate yet.

## Purpose

`crates/escrow-1v1` is a reusable, game-neutral 1v1 escrow state machine and Dusk WASM contract wrapper designed so Dusk.Chess (and future 1v1 skill games on Dusk) can share one audited escrow foundation:

- **Per-player open-funds index (`funds_index`):** `O(log N + k)` paginated discovery of matches currently holding `> 0 LUX` for a player (`open_matches_for`), replacing full-history scans.
- **Game-neutral attestations:** 352-byte domain-separated attestations carrying `scheme`, `version`, `chain_id`, `app_id`, `contract_id`, `match_id`, canonical compressed `player_a`/`player_b` keys, `stake_lux`, `outcome`, and `transcript_hash`.
- **Configurable chain ID and caps (see `DC-17` in `docs/decisions.md`):** `expected_chain_id`, `max_stake_lux`, and `max_total_locked_lux` are configured at deploy time (with `0` disabling the corresponding cap) to prepare for future audited mainnet deployments and non-chess 1v1 games.
- **Seat-key canonicalization:** `join_match` authenticates the caller against the designated opponent's compressed public key and stores the VM-authenticated sender key for payout.

## Workspace layout

- `crates/escrow-1v1` (`src/`): `no_std` reusable state machine (`EscrowCore`), wire types, attestation encoder, golden vectors, and differential tests.
- `crates/escrow-1v1/contract`: Dusk WASM contract entrypoint (`--features contract`), data driver (`--features data-driver` / `--features data-driver-js`), and `dusk-vm` integration tests.

## Remaining work before any deployment

1. Complete independent security audit and JS/browser data-driver ABI round-trip fixtures (`FundsPage`, cursors, `u64`, enums).
2. Wire an explicit V2 adapter into `crates/referee-signer` and `@duskchess/escrow-client`.
3. Pin a reviewed deployment manifest and release-gate checks matching `contracts/chess-escrow`.
