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
    let checks_before = journal::HISTORY_CHECKS.get();
    let start = Instant::now();
    for _ in 0..5 {
        assert_eq!(count().unwrap(), 200);
    }
    let elapsed = start.elapsed();
    eprintln!("five cached counts of 200 entries took {elapsed:?}");
    assert_eq!(journal::HISTORY_CHECKS.get(), checks_before);
    assert!(
        elapsed < Duration::from_millis(500),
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

fn verify_decision_and_message(
    s: &Snapshot,
    match_id: [u8; 32],
    game_hash: [u8; 32],
    outcome: Option<Outcome>,
) -> (journal::Decision, Vec<u8>) {
    let fields = AttestationFields {
        chain_id: s.status.chain_id,
        contract_id: &s.status.contract_id,
        match_id: &match_id,
        white: &s.record.white,
        black: &s.record.black,
        stake_per_player: s.record.stake_lux,
        game_hash: &game_hash,
    };
    let (domain, message) = match outcome {
        Some(result) => (SETTLE_DOMAIN, fields.settle_message(result)),
        None => (VERIFY_DOMAIN, fields.verification_message()),
    };
    (
        journal::Decision {
            contract_id: s.status.contract_id,
            match_id,
            domain: std::str::from_utf8(domain).unwrap().to_owned(),
            outcome,
            game_hash,
        },
        message,
    )
}

#[test]
fn journal_durably_reserves_before_signing_and_cleans_up_after_commit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let pending = journal::pending_path(&path);
    let (signer, s) = setup(&path);
    let pk = s.status.referee_pk;
    journal::Journal::empty(pk).save(&path, false).unwrap();

    let (decision, msg) = verify_decision_and_message(&s, s.match_id, [0x22; 32], None);
    let mut saw_pending_before_sign = false;
    let sig = journal::record_with_signer(
        &path,
        false,
        decision,
        &signer.key,
        &pk,
        &msg,
        || Ok(()),
        |m| {
            // Pending reservation must already exist on disk before the key signs.
            let doc: Value = serde_json::from_slice(&fs::read(&pending).unwrap()).unwrap();
            assert_eq!(doc["version"], 1);
            assert_eq!(doc["sequence"], 1);
            assert_eq!(doc["match_id"], hex::encode(s.match_id));
            assert_eq!(doc["domain"], "DUSKCHESS_VERIFY_V1");
            assert_eq!(doc["message"], hex::encode(m));
            // Main journal must still have 0 entries at this point.
            let main_doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(main_doc["entries"].as_array().unwrap().len(), 0);
            saw_pending_before_sign = true;
            Ok(signer.key.sign(m))
        },
    )
    .unwrap();
    assert!(saw_pending_before_sign);
    assert!(!pending.exists());
    assert_eq!(journal::Journal::count(&path, &pk).unwrap(), 1);
    assert!(!sig.is_empty());
}

#[test]
fn mid_sign_crash_leaves_reservation_blocks_conflicts_and_resumes_exact_retry() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let pending = journal::pending_path(&path);
    let (signer, s) = setup(&path);
    let pk = s.status.referee_pk;
    journal::Journal::empty(pk).save(&path, false).unwrap();

    let (decision, msg) =
        verify_decision_and_message(&s, s.match_id, [0x22; 32], Some(Outcome::WhiteWin));
    // Simulate a crash after durable reservation, before journal commit.
    let err = journal::record_with_signer(
        &path,
        false,
        decision.clone(),
        &signer.key,
        &pk,
        &msg,
        || Ok(()),
        |_| anyhow::bail!("simulated crash mid-sign"),
    )
    .unwrap_err();
    assert!(err.to_string().contains("simulated crash"));
    assert!(pending.exists());

    // Summary (startup/status) fails closed while an uncommitted reservation exists,
    // even when the main journal file was previously cached.
    let sum_err = journal::Journal::summary(&path, &pk).unwrap_err();
    assert!(
        sum_err
            .to_string()
            .contains("unresolved pending reservation")
    );

    // Conflicting outcome for the same match is refused.
    let (conflict_outcome, conflict_outcome_msg) =
        verify_decision_and_message(&s, s.match_id, [0x22; 32], Some(Outcome::Draw));
    assert!(
        journal::record(
            &path,
            false,
            conflict_outcome,
            &signer.key,
            &pk,
            &conflict_outcome_msg,
            || Ok(()),
        )
        .unwrap_err()
        .to_string()
        .contains("conflicting outcome")
    );

    // Conflicting game_hash for the same match is refused.
    let (conflict_hash, conflict_hash_msg) =
        verify_decision_and_message(&s, s.match_id, [0x33; 32], Some(Outcome::WhiteWin));
    assert!(
        journal::record(
            &path,
            false,
            conflict_hash,
            &signer.key,
            &pk,
            &conflict_hash_msg,
            || Ok(()),
        )
        .unwrap_err()
        .to_string()
        .contains("conflicting game_hash")
    );

    // Unrelated match cannot clobber the uncommitted reservation.
    let (other_match, other_msg) =
        verify_decision_and_message(&s, [0x99; 32], [0x22; 32], Some(Outcome::Draw));
    assert!(
        journal::record(
            &path,
            false,
            other_match,
            &signer.key,
            &pk,
            &other_msg,
            || Ok(()),
        )
        .unwrap_err()
        .to_string()
        .contains("unresolved pending reservation")
    );
    assert!(pending.exists());

    // Exact retry re-establishes the durability sync barrier before signing, commits journal,
    // and removes .pending.json.
    let syncs_before = journal::PENDING_SYNC_CALLS.get();
    let mut synced_before_sign = false;
    let sig = journal::record_with_signer(
        &path,
        false,
        decision,
        &signer.key,
        &pk,
        &msg,
        || Ok(()),
        |m| {
            synced_before_sign = journal::PENDING_SYNC_CALLS.get() == syncs_before + 1;
            Ok(signer.key.sign(m))
        },
    )
    .unwrap();
    assert!(synced_before_sign);
    assert!(!sig.is_empty());
    assert!(!pending.exists());
    assert_eq!(journal::Journal::count(&path, &pk).unwrap(), 1);
}

#[test]
fn recover_pending_rolls_forward_offline_and_unblocks_summary_and_unrelated_matches() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let pending = journal::pending_path(&path);
    let (signer, s) = setup(&path);
    let pk = s.status.referee_pk;
    journal::Journal::empty(pk).save(&path, false).unwrap();

    // Clean journal is a no-op.
    assert!(!signer.recover_pending(Some(&path), false, None).unwrap());

    // Simulate a crash after writing .pending.json, before journal commit.
    let (decision, msg) =
        verify_decision_and_message(&s, s.match_id, [0x22; 32], Some(Outcome::WhiteWin));
    let _ = journal::record_with_signer(
        &path,
        false,
        decision.clone(),
        &signer.key,
        &pk,
        &msg,
        || Ok(()),
        |_| anyhow::bail!("crash before commit"),
    )
    .unwrap_err();
    assert!(pending.exists());
    assert!(journal::Journal::summary(&path, &pk).is_err());

    // Offline recovery (no node / no deadline margin needed) rolls the reservation forward,
    // syncs the durability barrier, commits to journal, and removes .pending.json.
    let syncs_before = journal::PENDING_SYNC_CALLS.get();
    assert!(signer.recover_pending(Some(&path), false, None).unwrap());
    assert_eq!(journal::PENDING_SYNC_CALLS.get(), syncs_before + 1);
    assert!(!pending.exists());
    assert_eq!(journal::Journal::count(&path, &pk).unwrap(), 1);

    // Exact replay returns the committed signature; unrelated matches are unblocked.
    let replayed =
        journal::record(&path, false, decision, &signer.key, &pk, &msg, || Ok(())).unwrap();
    assert_eq!(
        replayed,
        bs58::encode(signer.key.sign(&msg).to_bytes()).into_string()
    );
    let (other, other_msg) =
        verify_decision_and_message(&s, [0x77; 32], [0x22; 32], Some(Outcome::Draw));
    assert!(journal::record(&path, false, other, &signer.key, &pk, &other_msg, || Ok(())).is_ok());
    assert_eq!(journal::Journal::count(&path, &pk).unwrap(), 2);
}

#[test]
fn post_commit_stale_pending_is_accepted_by_summary_and_cleaned_on_next_write() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let pending = journal::pending_path(&path);
    let (signer, s) = setup(&path);
    let pk = s.status.referee_pk;
    journal::Journal::empty(pk).save(&path, false).unwrap();

    let (d1, m1) = verify_decision_and_message(&s, s.match_id, [0x22; 32], None);
    let sig1 = journal::record(&path, false, d1.clone(), &signer.key, &pk, &m1, || Ok(())).unwrap();

    // Recreate the exact authenticated pending file as if the process crashed after commit, before unlink.
    let stale = journal::test_pending_json(&signer.key, pk, 1, d1.clone(), &m1);
    fs::write(&pending, serde_json::to_vec(&stale).unwrap()).unwrap();

    // Read-only summary succeeds because the entry is already committed in the journal.
    assert_eq!(journal::Journal::count(&path, &pk).unwrap(), 1);
    assert!(pending.exists());

    // Idempotent replay cleans up stale .pending.json and returns the exact signature.
    assert_eq!(
        journal::record(&path, false, d1, &signer.key, &pk, &m1, || Ok(())).unwrap(),
        sig1
    );
    assert!(!pending.exists());

    // Subsequent sign succeeds with sequence 2.
    let (d2, m2) = verify_decision_and_message(&s, s.match_id, [0x22; 32], Some(Outcome::WhiteWin));
    let mut seq = 0u64;
    journal::record_with_signer(
        &path,
        false,
        d2,
        &signer.key,
        &pk,
        &m2,
        || Ok(()),
        |m| {
            let doc: Value = serde_json::from_slice(&fs::read(&pending).unwrap()).unwrap();
            seq = doc["sequence"].as_u64().unwrap();
            Ok(signer.key.sign(m))
        },
    )
    .unwrap();
    assert_eq!(seq, 2);
    assert!(!pending.exists());
    assert_eq!(journal::Journal::count(&path, &pk).unwrap(), 2);

    // An old stale pending reservation from an earlier sequence (1 when journal has 2 entries)
    // must fail closed rather than silently matching historical entry 1.
    fs::write(&pending, serde_json::to_vec(&stale).unwrap()).unwrap();
    assert!(
        journal::Journal::summary(&path, &pk)
            .unwrap_err()
            .to_string()
            .contains("unresolved pending reservation")
    );
    let (d3, m3) = verify_decision_and_message(&s, [0x44; 32], [0x22; 32], None);
    assert!(
        journal::record(&path, false, d3, &signer.key, &pk, &m3, || Ok(()))
            .unwrap_err()
            .to_string()
            .contains("sequence mismatch")
    );
}

#[test]
fn tampered_or_foreign_pending_reservation_fails_closed() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let pending = journal::pending_path(&path);
    let (signer, s) = setup(&path);
    let pk = s.status.referee_pk;
    journal::Journal::empty(pk).save(&path, false).unwrap();
    // Prime the verified cache.
    assert_eq!(journal::Journal::count(&path, &pk).unwrap(), 0);

    // Corrupt JSON fails closed (cache must not mask it).
    fs::write(&pending, "{").unwrap();
    assert!(journal::Journal::summary(&path, &pk).is_err());

    // Foreign referee_pk fails closed.
    let (d, m) = verify_decision_and_message(&s, s.match_id, [0x22; 32], None);
    let mut foreign = journal::test_pending_json(&signer.key, pk, 1, d.clone(), &m);
    foreign["referee_pk"] = serde_json::to_value(s.record.white).unwrap();
    fs::write(&pending, serde_json::to_vec(&foreign).unwrap()).unwrap();
    assert!(
        journal::Journal::summary(&path, &pk)
            .unwrap_err()
            .to_string()
            .contains("referee_pk")
    );
    assert!(
        journal::record(&path, false, d.clone(), &signer.key, &pk, &m, || Ok(()))
            .unwrap_err()
            .to_string()
            .contains("referee_pk")
    );

    // Forged MAC fails closed during recovery and signing.
    let mut bad_mac = journal::test_pending_json(&signer.key, pk, 1, d.clone(), &m);
    bad_mac["mac"] = serde_json::json!("00".repeat(32));
    fs::write(&pending, serde_json::to_vec(&bad_mac).unwrap()).unwrap();
    assert!(
        signer
            .recover_pending(Some(&path), false, None)
            .unwrap_err()
            .to_string()
            .contains("mac mismatch")
    );
    assert!(
        journal::record(&path, false, d, &signer.key, &pk, &m, || Ok(()))
            .unwrap_err()
            .to_string()
            .contains("mac mismatch")
    );
}

#[cfg(unix)]
#[test]
fn symlinked_pending_reservation_fails_closed() {
    use std::os::unix::fs::symlink;

    let dir = tempdir().unwrap();
    let path = dir.path().join("decisions.json");
    let pending = journal::pending_path(&path);
    let (signer, s) = setup(&path);
    let pk = s.status.referee_pk;
    journal::Journal::empty(pk).save(&path, false).unwrap();
    // Even a dangling symlink must fail closed.
    symlink(dir.path().join("nonexistent"), &pending).unwrap();
    assert!(
        journal::Journal::summary(&path, &pk)
            .unwrap_err()
            .to_string()
            .contains("symbolic link")
    );
    let (d, m) = verify_decision_and_message(&s, s.match_id, [0x22; 32], None);
    assert!(
        journal::record(&path, false, d, &signer.key, &pk, &m, || Ok(()))
            .unwrap_err()
            .to_string()
            .contains("symbolic link")
    );
}
