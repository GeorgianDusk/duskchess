# syntax=docker/dockerfile:1
# Build from the repository root.
FROM rust:1.94-bookworm AS build
WORKDIR /src
COPY crates/escrow-types/ crates/escrow-types/
COPY crates/game-record/ crates/game-record/
COPY crates/referee-signer/ crates/referee-signer/
RUN cargo build --locked --release --manifest-path crates/referee-signer/Cargo.toml --bin duskchess-referee-signer

FROM debian:bookworm-slim
RUN install -d -m 0700 -o 10001 -g 10001 /data
COPY --from=build /src/crates/referee-signer/target/release/duskchess-referee-signer /usr/local/bin/
USER 10001:10001
VOLUME ["/data"]
ENV SIGNER_BIND=fly-local-6pn:8081 DUSKCHESS_REFEREE_KEY_FILE=/run/referee.key
# Only non-secret arguments go on the command line. The key and bearer
# tokens are read by Rust. The mounted journal must already exist.
ENTRYPOINT ["/bin/sh", "-ec", "set -- serve --bind \"$SIGNER_BIND\" --journal /data/referee.journal.json \
  --contract-id \"${ESCROW_CONTRACT_ID:?missing contract ID}\" --node-url \"${NODE_URL:?missing node URL}\"; \
  if [ -n \"${SECONDARY_NODE_URL:-}\" ]; then set -- \"$@\" --secondary-node-url \"$SECONDARY_NODE_URL\"; fi; \
  exec duskchess-referee-signer \"$@\""]
