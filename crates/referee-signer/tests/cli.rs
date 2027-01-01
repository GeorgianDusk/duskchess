#[cfg_attr(
    not(any(debug_assertions, feature = "offline-fixture")),
    allow(dead_code)
)]
mod common;

use std::fs;
#[cfg(any(debug_assertions, feature = "offline-fixture"))]
use std::{path::Path, process::Command};

use common::*;
#[cfg(any(debug_assertions, feature = "offline-fixture"))]
use duskchess_referee_signer::Snapshot;
#[cfg(any(debug_assertions, feature = "offline-fixture"))]
use escrow_types::MatchState;
use serde_json::Value;
use tempfile::tempdir;

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
const WHITE_WIN: &str = "5nLtYqdhZGnRUPotWV2qrqPiGdHVHmVdQXnADPrA2kLSqsqUYuDVJTBcg2vRNij7Qt";

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
fn fixture(dir: &Path, snapshot: &Snapshot, outcome: Option<&str>, hash: u8) -> Command {
    fs::write(
        dir.join("fixture.json"),
        serde_json::to_vec(snapshot).unwrap(),
    )
    .unwrap();
    let mut cmd = sign(dir, outcome, hash);
    cmd.args([
        "--unsafe-offline-fixture",
        "fixture.json",
        "--journal",
        "journal.json",
        "--init-journal",
    ]);
    cmd
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn golden_vectors_at_six_blocks_and_idempotent_retries() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let mut s = snapshot(dir);
    assert_eq!(
        success(cli(dir).arg("pubkey")),
        "mS1dNRvQS81AJyLWxavvKPkaBMNb38iVqYnAPASANGR1sSWAty97q28pzEhLcqTRQppC8JyFDL71bg3gbAboT35SaH5bgHjMyGziwBYarYpDFVWCcijN9pUrvwcYpYLfNHu"
    );
    let journal = dir.join("journal.json");
    for (outcome, base58, expected_hex) in [
        (
            None,
            VERIFY,
            "816beb864fb613d8a28898b02814afb293c3d6a9bc6856627392ce427a8cac52ef6af8b798e8e2d1cc30915717bf2548",
        ),
        (
            Some("WhiteWin"),
            WHITE_WIN,
            "825b1445e657565d08531ef89187ab22cc34c264139f5b5ed237f5c2124908391b49f2be1c32371a7ac1528e5d1dd201",
        ),
    ] {
        let mut cmd = fixture(dir, &s, outcome, 0x22);
        let sig = success(&mut cmd);
        assert_eq!(sig, base58);
        assert_eq!(
            hex::encode(bs58::decode(sig).into_vec().unwrap()),
            expected_hex
        );
        let before = fs::read(&journal).unwrap();
        assert_eq!(success(&mut cmd), base58);
        assert_eq!(fs::read(&journal).unwrap(), before);
        s.record.state = MatchState::Verification;
        s.record.game_hash = [0x22; 32];
        s.record.verification_at = 99;
    }
    let document: Value = serde_json::from_slice(&fs::read(journal).unwrap()).unwrap();
    assert_eq!(document["version"], 2);
    let entries = document["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["domain"], "DUSKCHESS_VERIFY_V1");
    assert_eq!(entries[1]["domain"], "DUSKCHESS_ESCROW_V1");
    assert_eq!(entries[1]["outcome"], "WhiteWin");
    assert_eq!(entries[1]["contract_id"], "ce".repeat(32));
    assert_eq!(entries[1]["match_id"], "11".repeat(32));
    assert_eq!(entries[1]["game_hash"], "22".repeat(32));
    assert_eq!(entries[1]["signature"], WHITE_WIN);
    failure(
        &mut fixture(dir, &s, Some("WhiteWin"), 0x23),
        "verification game_hash",
    );
    failure(&mut fixture(dir, &s, None, 0x22), "state Verification");
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn every_sign_checks_the_entire_saved_journal_and_accepts_legacy_v1() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let s = snapshot(dir);
    success(&mut fixture(dir, &s, Some("WhiteWin"), 0x22));
    let path = dir.join("journal.json");
    let mut original: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let hash = [0x22; 32];
    let fields = escrow_types::AttestationFields {
        chain_id: s.status.chain_id,
        contract_id: &s.status.contract_id,
        match_id: &s.match_id,
        white: &s.record.white,
        black: &s.record.black,
        stake_per_player: s.record.stake_lux,
        game_hash: &hash,
    };
    assert_eq!(
        original["entries"][0]["message"],
        hex::encode(fields.settle_message(escrow_types::Outcome::WhiteWin))
    );
    for (field, replacement, error) in [
        ("signature", VERIFY.to_owned(), "invalid journal signature"),
        ("outcome", "Draw".to_owned(), "journal decision"),
        ("game_hash", "33".repeat(32), "journal decision"),
        ("match_id", "33".repeat(32), "journal decision"),
        ("contract_id", "33".repeat(32), "journal decision"),
        ("message", "ff".repeat(3), "invalid journal message"),
        (
            "message",
            hex::encode(fields.verification_message()),
            "journal decision",
        ),
    ] {
        let mut changed = original.clone();
        changed["entries"][0][field] = replacement.into();
        let bytes = serde_json::to_vec(&changed).unwrap();
        fs::write(&path, &bytes).unwrap();
        failure(&mut fixture(dir, &s, None, 0x22), error);
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
    original["version"] = 1.into();
    original["entries"][0]
        .as_object_mut()
        .unwrap()
        .remove("message");
    let mut invalid = original.clone();
    invalid["entries"][0]["signature"] =
        serde_json::to_value(dusk_core::signatures::bls::Signature::default()).unwrap();
    fs::write(&path, serde_json::to_vec(&invalid).unwrap()).unwrap();
    failure(
        &mut fixture(dir, &s, None, 0x22),
        "invalid journal signature",
    );
    fs::write(&path, serde_json::to_vec(&original).unwrap()).unwrap();
    assert_eq!(
        success(&mut fixture(dir, &s, Some("WhiteWin"), 0x22)),
        WHITE_WIN
    );
    assert_eq!(success(&mut fixture(dir, &s, None, 0x22)), VERIFY);
    let mixed: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(mixed["version"], 1);
    assert!(mixed["entries"][0].get("message").is_none());
    assert_eq!(
        mixed["entries"][1]["message"],
        hex::encode(fields.verification_message())
    );
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn conflicting_decisions_are_refused_without_mutation() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let s = snapshot(dir);
    assert_eq!(success(&mut fixture(dir, &s, None, 0x22)), VERIFY);
    assert_eq!(
        success(&mut fixture(dir, &s, Some("WhiteWin"), 0x22)),
        WHITE_WIN
    );
    let journal = dir.join("journal.json");
    let before = fs::read(&journal).unwrap();
    for (outcome, hash) in [
        (None, 0x23),
        (Some("WhiteWin"), 0x23),
        (Some("Draw"), 0x22),
        (Some("BlackWin"), 0x22),
        (Some("Void"), 0x22),
    ] {
        failure(&mut fixture(dir, &s, outcome, hash), "conflicting");
    }
    assert_eq!(fs::read(journal).unwrap(), before);
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn racing_processes_commit_only_one_outcome() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let s = snapshot(dir);
    race(
        dir,
        fixture(dir, &s, Some("Draw"), 0x22),
        fixture(dir, &s, Some("Void"), 0x22),
    );
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn racing_domains_commit_only_one_game_hash() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let s = snapshot(dir);
    race(
        dir,
        fixture(dir, &s, None, 0x22),
        fixture(dir, &s, Some("Draw"), 0x23),
    );
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
fn race(dir: &Path, mut a: Command, mut b: Command) {
    let first = std::thread::spawn(move || a.output().unwrap());
    let second = b.output().unwrap();
    let first = first.join().unwrap();
    assert_ne!(first.status.success(), second.status.success());
    let (winner, loser) = if first.status.success() {
        (first, second)
    } else {
        (second, first)
    };
    assert!(loser.stdout.is_empty());
    assert!(String::from_utf8_lossy(&loser.stderr).contains("conflicting"));
    let journal: Value =
        serde_json::from_slice(&fs::read(dir.join("journal.json")).unwrap()).unwrap();
    assert_eq!(journal["entries"].as_array().unwrap().len(), 1);
    assert_eq!(
        journal["entries"][0]["signature"],
        String::from_utf8(winner.stdout).unwrap().trim()
    );
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn refuse_invalid_snapshot_even_on_retry() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let mut s = snapshot(dir);
    assert_eq!(success(&mut fixture(dir, &s, None, 0x22)), VERIFY);
    for state in [
        MatchState::Created,
        MatchState::Settled,
        MatchState::Drawn,
        MatchState::Void,
        MatchState::Expired,
        MatchState::Claimed,
    ] {
        s.record.state = state;
        for outcome in [None, Some("WhiteWin")] {
            failure(&mut fixture(dir, &s, outcome, 0x22), "match state");
        }
    }
    s.record.state = MatchState::Funded;
    s.status.chain_id = 1;
    failure(&mut fixture(dir, &s, None, 0x22), "chain_id");
    s.status.chain_id = 2;
    s.match_id = [1; 32];
    failure(&mut fixture(dir, &s, None, 0x22), "match_id");
    s.match_id = [0x11; 32];
    s.status.referee_pk = s.record.white;
    failure(&mut fixture(dir, &s, None, 0x22), "referee_pk");
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn five_blocks_and_height_overflow_fail_closed() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let mut s = snapshot(dir);
    s.current_height = 101;
    failure(&mut fixture(dir, &s, Some("Draw"), 0x22), "6 blocks");
    s.current_height = u64::MAX - 2;
    s.record.settlement_deadline = u64::MAX;
    failure(&mut fixture(dir, &s, None, 0x22), "6 blocks");
    assert!(!dir.join("journal.json").exists());
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn corrupt_journal_or_changed_signed_fields_never_return_a_signature() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let mut s = snapshot(dir);
    assert_eq!(success(&mut fixture(dir, &s, None, 0x22)), VERIFY);
    s.record.stake_lux += 1;
    failure(&mut fixture(dir, &s, None, 0x22), "local verification");
    fs::write(dir.join("journal.json"), "[").unwrap();
    failure(
        &mut fixture(dir, &s, None, 0x22),
        "invalid decision journal",
    );
    assert_eq!(fs::read(dir.join("journal.json")).unwrap(), b"[");
}

#[test]
fn keygen_is_exclusive_pubkey_round_trips_and_force_rotates() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let mut generate = cli(dir);
    generate.args(["keygen", "--out", "test.key"]);
    let public = success(&mut generate);
    let check_journal = |pk: &str| {
        let doc: Value =
            serde_json::from_slice(&fs::read(dir.join("test.key.journal.json")).unwrap()).unwrap();
        assert_eq!(
            doc,
            serde_json::json!({"version": 2, "referee_pk": pk, "entries": []})
        );
    };
    check_journal(&public);
    let key = fs::read_to_string(dir.join("test.key")).unwrap();
    assert_eq!(hex::decode(&key).unwrap().len(), 32);
    assert_eq!(bs58::decode(&public).into_vec().unwrap().len(), 96);
    assert_eq!(public, success(cli(dir).arg("pubkey")));
    failure(&mut generate, "--force");
    assert_eq!(fs::read_to_string(dir.join("test.key")).unwrap(), key);
    let replacement = success(generate.arg("--force"));
    check_journal(&replacement);
    assert_ne!(public, replacement);
    assert_eq!(replacement, success(cli(dir).arg("pubkey")));
}

#[test]
fn missing_unreadable_or_bad_keys_fail_without_echoing_input() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    failure(cli(dir).env_remove(KEY_ENV).arg("pubkey"), KEY_ENV);
    failure(cli(dir).arg("pubkey"), "cannot read");
    for bad in ["not-a-secret".to_string(), "00".repeat(32), "ff".repeat(32)] {
        fs::write(dir.join("test.key"), &bad).unwrap();
        let output = cli(dir).arg("pubkey").output().unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(!String::from_utf8(output.stderr).unwrap().contains(&bad));
    }
}

#[test]
fn cli_enforces_exclusive_sources_and_exact_input_types() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    #[cfg(any(debug_assertions, feature = "offline-fixture"))]
    failure(&mut sign(dir, None, 0x22), "--unsafe-offline-fixture");
    failure(
        sign(dir, None, 0x22).args(["--fixture", "x"]),
        "unexpected argument",
    );
    failure(
        sign(dir, None, 0x22).args(["--node-url", "http://localhost"]),
        "--contract-id",
    );
    #[cfg(any(debug_assertions, feature = "offline-fixture"))]
    failure(
        sign(dir, None, 0x22).args([
            "--unsafe-offline-fixture",
            "x",
            "--node-url",
            "http://localhost",
            "--contract-id",
            &"ab".repeat(32),
        ]),
        "cannot be used",
    );
    failure(
        sign(dir, Some("draw"), 0x22).args([
            "--node-url",
            "http://localhost",
            "--contract-id",
            &"ab".repeat(32),
        ]),
        "WhiteWin",
    );
    failure(
        cli(dir).args(["sign-verify", "--match-id", "0x11"]),
        "64 hex digits",
    );
    failure(
        cli(dir).args(["pubkey", "--key", "x"]),
        "unexpected argument",
    );
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn funded_match_rejects_different_hashes_in_either_domain_order() {
    let verify = (None, 0x22);
    let settle = (Some("WhiteWin"), 0x23);
    for ((first, hash), (second, other)) in [(verify, settle), (settle, verify)] {
        let dir = tempdir().unwrap();
        let dir = dir.path();
        let s = snapshot(dir);
        success(&mut fixture(dir, &s, first, hash));
        let path = dir.join("journal.json");
        let before = fs::read(&path).unwrap();
        failure(
            &mut fixture(dir, &s, second, other),
            "conflicting game_hash",
        );
        assert_eq!(fs::read(&path).unwrap(), before);
        success(&mut fixture(dir, &s, second, hash));
    }
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn default_journal_follows_the_key_across_working_directories() {
    let keys = tempdir().unwrap();
    let cwd = tempdir().unwrap();
    let dir = keys.path();
    let s = snapshot(dir);
    let input = dir.join("snapshot.json");
    fs::write(&input, serde_json::to_vec(&s).unwrap()).unwrap();
    let request = |outcome, hash| {
        let mut cmd = sign(dir, outcome, hash);
        cmd.arg("--unsafe-offline-fixture").arg(&input);
        cmd
    };
    let path = dir.join("test.key.journal.json");
    for outcome in [None, Some("Draw")] {
        failure(&mut request(outcome, 0x22), "--init-journal");
        assert!(!path.exists());
    }
    assert_eq!(success(request(None, 0x22).arg("--init-journal")), VERIFY);
    let before = fs::read(&path).unwrap();
    assert_eq!(success(request(None, 0x22).current_dir(cwd.path())), VERIFY);
    failure(
        request(Some("Draw"), 0x23)
            .current_dir(cwd.path())
            .arg("--init-journal"),
        "conflicting game_hash",
    );
    failure(
        request(None, 0x22).args(["--journal", "typo.json"]),
        "--init-journal",
    );
    assert!(!dir.join("typo.json").exists());
    assert_eq!(fs::read(path).unwrap(), before);
}

#[cfg(any(debug_assertions, feature = "offline-fixture"))]
#[test]
fn init_never_replaces_another_keys_journal_or_an_unknown_version() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let s = snapshot(dir);
    success(cli(dir).args(["keygen", "--out", "other.key"]));
    let path = dir.join("journal.json");
    let foreign = fs::read(dir.join("other.key.journal.json")).unwrap();
    fs::write(&path, &foreign).unwrap();
    failure(&mut fixture(dir, &s, None, 0x22), "journal referee_pk");
    assert_eq!(fs::read(&path).unwrap(), foreign);
    let mut document: Value = serde_json::from_slice(&foreign).unwrap();
    document["referee_pk"] = success(cli(dir).arg("pubkey")).into();
    document["version"] = 3.into();
    fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
    failure(
        &mut fixture(dir, &s, None, 0x22),
        "unsupported journal version",
    );
    fs::write(&path, "[]").unwrap();
    failure(
        &mut fixture(dir, &s, None, 0x22),
        "invalid decision journal",
    );
    assert_eq!(fs::read(path).unwrap(), b"[]");
}

#[test]
fn keygen_does_not_clobber_an_existing_journal_when_key_is_absent() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let journal = dir.join("test.key.journal.json");
    fs::write(&journal, "preserve").unwrap();
    failure(cli(dir).args(["keygen", "--out", "test.key"]), "--force");
    assert!(!dir.join("test.key").exists());
    assert_eq!(fs::read(journal).unwrap(), b"preserve");
}

#[test]
fn recover_subcommand_commits_valid_pending_offline_and_is_idempotent() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let s = snapshot(dir);
    let journal = dir.join("journal.json");
    let pending = dir.join("journal.json.pending.json");
    // --init-journal without an existing journal and without a pending reservation fails instead of printing clean.
    failure(
        cli(dir).args(["recover", "--journal", "journal.json", "--init-journal"]),
        "no pending reservation to recover",
    );
    fs::write(
        &journal,
        serde_json::json!({"version": 2, "referee_pk": s.status.referee_pk, "entries": []})
            .to_string(),
    )
    .unwrap();
    assert_eq!(
        success(cli(dir).args(["recover", "--journal", "journal.json"])),
        "clean"
    );

    let msg = escrow_types::AttestationFields {
        chain_id: s.status.chain_id,
        contract_id: &s.status.contract_id,
        match_id: &s.match_id,
        white: &s.record.white,
        black: &s.record.black,
        stake_per_player: s.record.stake_lux,
        game_hash: &[0x22; 32],
    }
    .verification_message();
    let mut key_bytes = [0u8; 32];
    key_bytes[0] = 5;
    let valid_pending = authenticated_pending_json(
        key_bytes,
        s.status.referee_pk,
        1,
        s.status.contract_id,
        s.match_id,
        "DUSKCHESS_VERIFY_V1",
        None,
        [0x22u8; 32],
        &msg,
    );

    // Forged MAC is refused before signing.
    let mut forged = valid_pending.clone();
    forged["mac"] = serde_json::json!("00".repeat(32));
    fs::write(&pending, serde_json::to_vec(&forged).unwrap()).unwrap();
    failure(
        cli(dir).args(["recover", "--journal", "journal.json"]),
        "mac mismatch",
    );

    // Valid authenticated pending reservation rejects a mismatched --contract-id, then commits with the matching one.
    fs::write(&pending, serde_json::to_vec(&valid_pending).unwrap()).unwrap();
    failure(
        cli(dir).args([
            "recover",
            "--journal",
            "journal.json",
            "--contract-id",
            &"aa".repeat(32),
        ]),
        "contract_id",
    );
    assert_eq!(
        success(cli(dir).args([
            "recover",
            "--journal",
            "journal.json",
            "--contract-id",
            &hex::encode(s.status.contract_id.as_bytes()),
        ])),
        "recovered"
    );
    assert!(!pending.exists());
    assert_eq!(
        success(cli(dir).args(["recover", "--journal", "journal.json"])),
        "clean"
    );
    #[cfg(any(debug_assertions, feature = "offline-fixture"))]
    assert_eq!(success(&mut fixture(dir, &s, None, 0x22)), VERIFY);
}

#[cfg(not(any(debug_assertions, feature = "offline-fixture")))]
#[test]
fn default_release_rejects_offline_fixture() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let s = snapshot(dir);
    fs::write(dir.join("fixture.json"), serde_json::to_vec(&s).unwrap()).unwrap();
    for outcome in [None, Some("Draw")] {
        failure(
            sign(dir, outcome, 0x22).args(["--unsafe-offline-fixture", "fixture.json"]),
            "unexpected argument '--unsafe-offline-fixture'",
        );
    }
    assert!(!dir.join("test.key.journal.json").exists());
}
