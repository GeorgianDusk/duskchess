use super::*;
use dusk_core::abi::ContractId;
use serde_json::Value;
use std::time::{Duration, Instant};
use tempfile::tempdir;

fn setup(path: &Path) -> (Referee, Snapshot) {
    let mut bytes = [0; 32];
    bytes[0] = 5;
    let key = SecretKey::from_bytes(&bytes).unwrap();
    let snapshot = serde_json::from_str(include_str!("../tests/fixtures/funded.json")).unwrap();
    (
        Referee {
            key: Zeroizing::new(key),
            default_journal: path.to_owned(),
        },
        snapshot,
    )
}

#[test]
fn cached_count_is_fast_and_rechecks_even_one_changed_message_byte() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let (signer, s) = setup(&path);
    let pk = s.status.referee_pk;
    let hash = [0x22; 32];
    let mut entries = Vec::new();
    for i in 0..200u8 {
        let id = [i; 32];
        let message = AttestationFields {
            chain_id: s.status.chain_id,
            contract_id: &s.status.contract_id,
            match_id: &id,
            white: &s.record.white,
            black: &s.record.black,
            stake_per_player: s.record.stake_lux,
            game_hash: &hash,
        }
        .verification_message();
        entries.push(serde_json::json!({
            "contract_id": s.status.contract_id, "match_id": hex::encode(id),
            "domain": "DUSKCHESS_VERIFY_V1", "outcome": null, "game_hash": hex::encode(hash),
            "signature": signer.key.sign(&message), "message": hex::encode(message),
        }));
    }
    let mut bytes = serde_json::to_vec(&serde_json::json!({
        "version": 2, "referee_pk": pk, "entries": entries
    }))
    .unwrap();
    fs::write(&path, &bytes).unwrap();
    let count = || journal::Journal::count(&path, &pk);
    assert_eq!(count().unwrap(), 200);
    let start = Instant::now();
    for _ in 0..5 {
        assert_eq!(count().unwrap(), 200);
    }
    let elapsed = start.elapsed();
    eprintln!("five cached counts of 200 entries took {elapsed:?}");
    assert!(
        elapsed < Duration::from_millis(100),
        "five counts took {elapsed:?}"
    );
    assert!(journal::Journal::count(&path, &s.record.white).is_err());

    // Alter a single stake digit, leaving the decision fields and JSON intact.
    // Only signature verification can detect this change.
    let marker = br#""message":""#;
    let offset = bytes
        .windows(marker.len())
        .position(|w| w == marker)
        .unwrap()
        + marker.len();
    let digit = &mut bytes[offset + (escrow_types::ATTESTATION_LEN - 33) * 2 - 1];
    *digit = if *digit == b'0' { b'1' } else { b'0' };
    fs::write(&path, &bytes).unwrap();
    assert_eq!(
        count().unwrap_err().to_string(),
        "invalid journal signature"
    );
    assert!(
        signer
            .sign(&s, s.match_id, hash, None, None, false)
            .is_err()
    );
}

#[test]
fn cached_signing_checks_the_replay_and_refreshes_after_append() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let (signer, mut s) = setup(&path);
    let sign = |s: &Snapshot| signer.sign(s, s.match_id, [0x22; 32], None, None, true);
    let before = journal::HISTORY_CHECKS.get();
    sign(&s).unwrap();
    s.match_id = [0x33; 32];
    let signature = sign(&s).unwrap();
    assert_eq!(sign(&s).unwrap(), signature);
    s.record.stake_lux += 1;
    assert_eq!(
        sign(&s).unwrap_err().to_string(),
        "signature failed local verification"
    );
    assert_eq!(journal::HISTORY_CHECKS.get(), before);

    // Even a harmless external rewrite forces one full validation.
    s.record.stake_lux -= 1;
    let mut bytes = fs::read(&path).unwrap();
    bytes.push(b'\n');
    fs::write(&path, bytes).unwrap();
    assert_eq!(sign(&s).unwrap(), signature);
    assert_eq!(sign(&s).unwrap(), signature);
    assert_eq!(journal::HISTORY_CHECKS.get(), before + 2);
}

#[test]
fn journal_scopes_outcomes_to_contract_and_match() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let (signer, mut s) = setup(&path);
    let settle = |s: &Snapshot, outcome| {
        signer
            .sign(s, s.match_id, [0x22; 32], Some(outcome), None, true)
            .unwrap()
    };
    let original = settle(&s, Outcome::WhiteWin);
    s.match_id = [0x33; 32];
    assert_ne!(settle(&s, Outcome::BlackWin), original);
    s.match_id = [0x11; 32];
    s.status.contract_id = ContractId::from_bytes([0x44; 32]);
    assert_ne!(settle(&s, Outcome::Draw), original);
    s.status.contract_id = ContractId::from_bytes([0xce; 32]);
    assert_eq!(settle(&s, Outcome::WhiteWin), original);
}

#[test]
fn ambiguous_or_unknown_journal_domains_fail_closed() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let (signer, s) = setup(&path);
    let sign = || signer.sign(&s, s.match_id, [0x22; 32], None, None, true);
    sign().unwrap();
    let mut journal: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let entries = journal["entries"].as_array_mut().unwrap();
    entries.push(entries[0].clone());
    fs::write(&path, serde_json::to_vec(&journal).unwrap()).unwrap();
    assert!(sign().unwrap_err().to_string().contains("duplicate"));
    journal["entries"][1]["domain"] = "DUSKCHESS_VERIFY_V2".into();
    fs::write(&path, serde_json::to_vec(&journal).unwrap()).unwrap();
    assert!(
        sign()
            .unwrap_err()
            .to_string()
            .contains("invalid journal domain")
    );
}

#[test]
fn freshness_cannot_renew_an_expired_snapshot_deadline() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let (signer, mut s) = setup(&path);
    s.rpc_deadline = Some(Instant::now());
    s.nodes.push(node::Node::new("http://localhost").unwrap());
    let err = signer
        .sign(&s, s.match_id, [0x22; 32], None, None, true)
        .unwrap_err();
    assert!(err.to_string().contains("deadline"));
    assert!(!path.exists());
}

#[test]
fn finalized_height_cannot_exceed_tip() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let (signer, mut s) = setup(&path);
    s.finalized_height = Some(s.current_height + 1);
    let err = signer
        .sign(&s, s.match_id, [0x22; 32], None, None, true)
        .unwrap_err();
    assert!(err.to_string().contains("exceeds tip"));
    assert!(!path.exists());
}

#[test]
fn hex_input_is_exact_and_case_insensitive() {
    assert_eq!(parse_hex32(&"aB".repeat(32)), Ok([0xab; 32]));
    for bad in [
        "aa".repeat(31),
        "aa".repeat(33),
        "gg".repeat(32),
        format!("0x{}", "ab".repeat(32)),
    ] {
        assert!(parse_hex32(&bad).is_err());
    }
}
