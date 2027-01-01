use std::{fs, path::Path, process::Command};

use duskchess_referee_signer::Snapshot;

pub const KEY_ENV: &str = "DUSKCHESS_REFEREE_KEY_FILE";
pub const VERIFY: &str = "5kMcBsrfuyUzG5JfeMfPAFHeo9nGCkdrh73PusmwuG3wdSAhyUbtRiStSCeEzjUiKy";

pub fn snapshot(dir: &Path) -> Snapshot {
    let mut bytes = [0; 32];
    bytes[0] = 5;
    fs::write(dir.join("test.key"), hex::encode(bytes)).unwrap();
    serde_json::from_str(include_str!("../fixtures/funded.json")).unwrap()
}

pub fn cli(dir: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_duskchess-referee-signer"));
    cmd.current_dir(dir).env(KEY_ENV, dir.join("test.key"));
    cmd
}

pub fn sign(dir: &Path, outcome: Option<&str>, hash: u8) -> Command {
    let mut cmd = cli(dir);
    if let Some(result) = outcome {
        cmd.args(["sign-settle", "--outcome", result]);
    } else {
        cmd.arg("sign-verify");
    }
    cmd.args([
        "--match-id",
        &"11".repeat(32),
        "--game-hash",
        &hex::encode([hash; 32]),
    ]);
    cmd
}

pub fn success(cmd: &mut Command) -> String {
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(stdout.lines().count(), 1);
    stdout.trim_end().to_owned()
}

pub fn failure(cmd: &mut Command, reason: &str) {
    let output = cmd.output().unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains(reason), "{stderr}");
}

#[allow(dead_code, clippy::too_many_arguments)]
pub fn authenticated_pending_json(
    key_bytes: [u8; 32],
    referee_pk: dusk_core::signatures::bls::PublicKey,
    sequence: u64,
    contract_id: dusk_core::abi::ContractId,
    match_id: [u8; 32],
    domain: &str,
    outcome: Option<escrow_types::Outcome>,
    game_hash: [u8; 32],
    message: &[u8],
) -> serde_json::Value {
    use dusk_bytes::Serializable;
    use sha2::{Digest, Sha256};

    let message_hex = hex::encode(message);
    let mac_key: [u8; 32] = Sha256::new()
        .chain_update(b"duskchess.pending-reservation.mac.v1")
        .chain_update(key_bytes)
        .finalize()
        .into();
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for (i, b) in mac_key.iter().enumerate() {
        ipad[i] ^= b;
        opad[i] ^= b;
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(1u32.to_le_bytes());
    inner.update(referee_pk.to_bytes());
    inner.update(sequence.to_le_bytes());
    inner.update(contract_id.as_bytes());
    inner.update(match_id);
    inner.update((domain.len() as u32).to_le_bytes());
    inner.update(domain.as_bytes());
    inner.update([outcome.map_or(0, |o| o as u8)]);
    inner.update(game_hash);
    inner.update((message_hex.len() as u32).to_le_bytes());
    inner.update(message_hex.as_bytes());
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let mac = hex::encode(outer.finalize());

    serde_json::json!({
        "version": 1,
        "referee_pk": referee_pk,
        "sequence": sequence,
        "contract_id": contract_id,
        "match_id": hex::encode(match_id),
        "domain": domain,
        "outcome": outcome,
        "game_hash": hex::encode(game_hash),
        "message": message_hex,
        "mac": mac,
    })
}
