# syntax=docker/dockerfile:1
# Build from the repository root with the adjacent Dockerfile.dockerignore.
FROM rust:1.94-bookworm AS helper
WORKDIR /src
COPY crates/escrow-types/ crates/escrow-types/
COPY crates/chain-helper/ crates/chain-helper/
RUN cargo build --locked --release --manifest-path crates/chain-helper/Cargo.toml --bin duskchess-chain-helper

FROM node:24-bookworm-slim AS workspace
WORKDIR /app
ENV CI=true
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g pnpm@11.7.0
COPY packages/game-record/ packages/game-record/
COPY packages/protocol/ packages/protocol/
COPY services/game-server/package.json services/game-server/

# Keep workspace symlinks pointing at real source outside node_modules.
# Node 24 runs these erasable TypeScript modules directly.
FROM workspace AS production
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM workspace AS build
COPY packages/escrow-client/ packages/escrow-client/
COPY apps/web/ apps/web/
COPY contracts/chess-escrow/artifacts/ contracts/chess-escrow/artifacts/
COPY services/game-server/ services/game-server/
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @duskchess/game-server run typecheck

# GNU grep -z checks the whole argument, including any embedded newlines.
ARG WEB_CONTRACT_ENV=""
RUN if [ -n "$WEB_CONTRACT_ENV" ]; then \
      printf '%s' "$WEB_CONTRACT_ENV" | LC_ALL=C grep -zExq 'VITE_ESCROW_CONTRACT_ID=[a-f0-9]{64}' && \
      printf '%s\n' "$WEB_CONTRACT_ENV" > apps/web/.env.production || exit 1; \
    fi \
 && pnpm --filter @duskchess/web run build \
 && test -s apps/web/dist/index.html \
 && test -s apps/web/dist/recover.html \
 && node --input-type=module -e 'import { readFileSync as read } from "node:fs"; \
    import { deepStrictEqual } from "node:assert"; \
    deepStrictEqual(read("apps/web/dist/drivers/chess_escrow_p0_driver.wasm"), read("contracts/chess-escrow/artifacts/deployed/phase0/chess_escrow_p0_driver.wasm")); \
    deepStrictEqual(read("apps/web/dist/drivers/chess_escrow_p1_driver.wasm"), read("contracts/chess-escrow/artifacts/chess_escrow_data_driver.wasm"));'

FROM node:24-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 WEB_DIST=/app/apps/web/dist \
    CHAIN_HELPER_BIN=/usr/local/bin/duskchess-chain-helper
COPY --from=helper /src/crates/chain-helper/target/release/duskchess-chain-helper /usr/local/bin/
COPY --from=production /app/ /app/
COPY --from=build /app/apps/web/dist/ /app/apps/web/dist/
COPY --from=build /app/contracts/chess-escrow/artifacts/chess_escrow_data_driver.wasm /app/drivers/
WORKDIR /app/services/game-server
COPY --from=build /app/services/game-server/src/ src/
COPY --from=build /app/services/game-server/migrations/ migrations/
USER node
EXPOSE 8080
CMD ["node", "src/main.ts"]
