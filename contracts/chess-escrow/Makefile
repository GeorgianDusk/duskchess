# Single build authority: delegate builds to scripts/build.ps1 (Windows) and tests to scripts/run-wsl-tests.sh (WSL).
.PHONY: all all-wasm test gas clippy

all: all-wasm

all-wasm:
	powershell -ExecutionPolicy Bypass -File scripts/build.ps1

test:
	bash scripts/run-wsl-tests.sh

gas:
	bash scripts/run-wsl-tests.sh --gas

clippy:
	cargo clippy --locked --release --features contract --target wasm32-unknown-unknown -- -D warnings
	cargo clippy --locked --release --features data-driver-js --target wasm32-unknown-unknown -- -D warnings
