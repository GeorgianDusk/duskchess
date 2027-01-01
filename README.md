# Dusk.Chess

Play 1v1 chess free without a wallet, or invite a friend to play for test `$DUSK` on Dusk L1. A smart contract holds both entries. The winner gets the full prize with no Dusk.Chess fee. A draw or void game refunds both players. Network fees are separate.

Dusk.Chess is an independent app built on Dusk. Not an official Dusk product. **Testnet only (`dusk:2`): test-DUSK has no value.**

## Play

- **Casual** — Open a table, join one from the lobby or share an invite link. Choose Bullet (`1+0`, `2+1`), Blitz (`3+0` default, `5+0`) or Rapid (`10+0`). Each player gets 60 seconds for their first move. Clocks and increments start after Black replies.
- **Private matches** — Choose an entry and see the prize before joining. Both players sign in with Dusk Wallet and go straight to funding checks. Public `$DUSK` tables are disabled by default and require a 60-second ready check when enabled.
- **Refunds** — Open `/recover` to find unclaimed payouts or get your entry back. Before claiming, cancel a match nobody joined or close one that ran out of time.
- **Practice** — Try openings and endgames, step through moves and copy the PGN on a local board at `/practice`.
- **Profile** — Choose a display name and avatar at `/profile`. Pick one of seven dark site themes, starting with Arcade ’96, and mix seven board themes with six SVG piece sets.

## Who decides the result?

```mermaid
flowchart LR
  P[Players] <-->|moves and clocks| G[Authoritative game server]
  G <--> DB[(PostgreSQL)]
  G -->|record| R[BLS referee]
  R -->|signed result| T[Relayer or player]
  T -->|settle| E["Escrow on dusk:2"]
  E -.->|funding via node| R
  P -->|wallet deposits| E
  H["Independent recover.html"] -->|expire and claim via wallet| E
  E -->|payouts| P
```

The game server controls the clocks and enforces chess rules. The referee checks the game record and final funding, then signs the result or a void. The contract verifies the signature and pays only the recorded players. It cannot replay chess or detect a fabricated game history.

**Recovery is trustless after the deadline.** If the services disappear before settlement, anyone can expire an unresolved match and trigger refunds to the players. The independent [recovery page](apps/web/recover.html) uses a Dusk node, a pinned contract driver and the wallet. A creator can also cancel before the opponent deposits.

Each deployment sets its [entry and total escrow caps](docs/phase1-architecture.md#13-entry-and-escrow-limits). Both default to zero (uncapped). An entry must be positive and no greater than 4,611,686,018,427,387,903 LUX so the prize fits in a signed 64-bit integer. Existing contracts keep their original limits.

## Run locally

Use Node.js 24 and pnpm 11.7.0. These Bash commands start a disposable PostgreSQL 17 database with Docker and a casual game server. Run them from the repository root. No wallet, signer or engine is required.

```bash
pnpm install --frozen-lockfile
docker run --name duskchess-db --rm -d -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=duskchess -e POSTGRES_PASSWORD=duskchess_local \
  -e POSTGRES_DB=duskchess postgres:17-bookworm
docker exec duskchess-db sh -c 'until pg_isready -h 127.0.0.1 -U duskchess -d duskchess; do sleep 1; done'

export DATABASE_URL=postgresql://duskchess:duskchess_local@127.0.0.1:5432/duskchess
export ALLOWED_ORIGINS=http://localhost:5173
export SERVER_SECRET="$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')"
pnpm dev:server
```

The server applies migrations at startup. Keep the same `SERVER_SECRET` when restarting against the same database. If you already run PostgreSQL, skip Docker and set `DATABASE_URL` to a database your role can migrate.

In a second terminal, run `pnpm dev:web` and open [localhost:5173](http://localhost:5173). Vite proxies `/api` and `/ws` to port 8080. Open a table and join its link in a private window to play both sides. If Vite picks another port, update `ALLOWED_ORIGINS` and restart the server.

For optional analysis, start `pnpm dev:engine` in another terminal. Put Stockfish on your path or set `STOCKFISH_BIN` to the executable. Set `ENGINE_URL=http://127.0.0.1:8082` before starting the game server. See the [worker](services/stockfish-worker/.env.example) and [server](services/game-server/.env.example) environment settings.

## Verify

The tests use a separate PostgreSQL database, a real Stockfish executable and Playwright's Chromium. With the container above running, create the test database once. The commands below assume Ubuntu or WSL with the `stockfish` package installed.

```bash
docker exec duskchess-db createdb -U duskchess duskchess_test
export TEST_DATABASE_URL=postgresql://duskchess:duskchess_local@127.0.0.1:5432/duskchess_test
export STOCKFISH_BIN=/usr/games/stockfish
pnpm --filter @duskchess/e2e exec playwright install --with-deps chromium
pnpm verify
pnpm build:web
```

`pnpm verify` runs backend and web typechecks, their tests and the offline release gates. Run `pnpm test:e2e` for the [two-browser suite](tests/e2e/README.md). [CI](.github/workflows/ci.yml) also checks the escrow client, wallet harness, the four active Phase 1 Rust crates and the experimental V2 [`crates/escrow-1v1/`](crates/escrow-1v1/) workspace. V2 is a reusable 1v1 escrow. It is unaudited, undeployed and not used by any Dusk.Chess match. To run the Rust checks locally, use Rust 1.94.0 with rustfmt and Clippy.

```bash
(
  set -e
  for crate in escrow-types game-record referee-signer chain-helper escrow-1v1; do
    manifest="crates/$crate/Cargo.toml"
    cargo fmt --manifest-path "$manifest" --check
    cargo clippy --manifest-path "$manifest" --locked --all-targets -- -D warnings
    cargo test --manifest-path "$manifest" --locked
  done
)
```

The V2 contract's WASM and VM tests also need the `wasm32-unknown-unknown` target and `wasm-opt`. The `escrow-1v1-contract` job in CI lists the commands.

Stop the disposable database with `docker stop duskchess-db` when finished. Its data is discarded.

## Deploy and review

- [Fly.io deployment](deploy/README.md) · [Low-cost single VPS](deploy/vps/README.md)
- [Architecture](docs/phase1-architecture.md) · [Decisions](docs/decisions.md) · [Threat model](docs/phase1-threat-model.md) · [Report a security issue](SECURITY.md)

## Licence and third-party attribution

The application code is licensed under [Apache-2.0](LICENSE). Stockfish (GPLv3) runs as a separate, unmodified subprocess. The worker communicates over UCI text only. No engine code is linked into the app or shipped in the browser.

The six SVG sets are Pixel ’96 and Cyber (both drawn for this project, Apache-2.0), Classic (Cburnett by Colin M.L. Burnett, BSD-3-Clause), Modern (Chessnut by Alexis Luengas, Apache-2.0), Spatial and Fantasy (both by Maurizio Monge, MIT). See the [piece sources](apps/web/public/pieces/) and [bundled notices](apps/web/public/licences.txt) for credits and licence text.
