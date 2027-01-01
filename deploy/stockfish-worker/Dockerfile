# syntax=docker/dockerfile:1
# Build from the repository root for linux/amd64. Verify the archive before extraction.
FROM debian:bookworm-slim AS engine
ARG TARGETARCH
WORKDIR /tmp
RUN test "$TARGETARCH" = amd64 \
 && apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL --retry 3 --proto '=https' --proto-redir '=https' -o engine.tar.gz \
    https://github.com/official-stockfish/Stockfish/releases/download/sf_19/stockfish-linux-x86-64-universal.tar.gz \
 && echo '9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f  engine.tar.gz' | sha256sum -c - \
 && tar -xzf engine.tar.gz stockfish/stockfish-linux-x86-64-universal stockfish/Copying.txt \
 && install -Dm755 stockfish/stockfish-linux-x86-64-universal /out/usr/local/bin/stockfish \
 && install -Dm644 stockfish/Copying.txt /out/usr/share/doc/stockfish/COPYING \
 && echo 'https://github.com/official-stockfish/Stockfish/tree/sf_19' > /out/usr/share/doc/stockfish/SOURCE

FROM node:24-bookworm-slim AS workspace
WORKDIR /app
ENV CI=true
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g pnpm@11.7.0
COPY packages/game-record/ packages/game-record/
COPY packages/protocol/ packages/protocol/
COPY services/stockfish-worker/package.json services/stockfish-worker/

# Keep workspace symlinks pointing at real source outside node_modules.
# Node 24 runs these erasable TypeScript modules directly.
FROM workspace AS production
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM node:24-bookworm-slim
ENV NODE_ENV=production HOST=fly-local-6pn PORT=8082 STOCKFISH_BIN=/usr/local/bin/stockfish
COPY --from=engine /out/ /
COPY --from=production /app/ /app/
WORKDIR /app/services/stockfish-worker
COPY services/stockfish-worker/src/ src/
USER node
RUN printf 'uci\nquit\n' | stockfish | grep -Fx uciok
CMD ["node", "src/main.ts"]
