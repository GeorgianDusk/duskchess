#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH" RUSTUP_TOOLCHAIN=stable
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/duskchess/escrow-vm}"
mkdir -p "$work/contracts/chess-escrow" "$work/crates/escrow-types"
cp -r Cargo.{lock,toml} src tests artifacts "$work/contracts/chess-escrow/"
cp -r ../../crates/escrow-types/{Cargo.toml,src} "$work/crates/escrow-types/"
cd "$work/contracts/chess-escrow"
sha256sum --check tests/fixtures/SHA256SUMS
jq -r 'to_entries[] | select(.value.sha256 != null) | "\(.value.sha256)  artifacts/\(.key)"' artifacts/manifest.json | sha256sum --check
if [[ ${1:-} == --gas ]]; then
    # Change only the disposable host harness. Both VMs consume identical WASM.
    sed -i 's/dusk-core-1.6.0/dusk-rusk-1.7.5/g' Cargo.toml ../../crates/escrow-types/Cargo.toml
    sed -i 's/host_queries::set_hard_fork(HardFork::Aegis)/host_queries::set_host_query_policy(host_queries::HostQueryPolicy::from_versions(dusk_core::plonk::PlonkVersion::V3, HardFork::Boreas))/;s/with_public_sender: true,/with_public_sender: true, with_reference_types: true, deploy_remaining_gas_check: true, charge_init_gas: true,/' tests/common/mod.rs
    sed -i 's/s.deploy(/s.deploy::<_, (), _>(/g; s/Result<ContractId, dusk_vm::Error>/Result<(ContractId, Option<dusk_vm::CallReceipt<()>>), dusk_vm::Error>/' tests/common/mod.rs
    # Only the newer VM returns a receipt for the init call.
    sed -i '/deploy_with_caps(.*mut session/s/.*$/        let (_, receipt) = & println!("init {}", receipt.unwrap().gas_spent);/' tests/common/mod.rs
    REPORT_GAS=1 cargo test --release --test escrow_vm gas_and_recovery -- --nocapture
else
    cargo test --release --locked "$@"
fi
