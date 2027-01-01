//! Proves that the generic referee daemon operates cleanly with a non-chess `RecordValidator`
//! (and compiles/runs even with `--no-default-features`, without `game-record`).

use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use dusk_bytes::Serializable;
use dusk_core::signatures::bls::Signature;
use duskchess_referee_signer::{RecordContext, RecordValidator, ServeArgs, Snapshot};
use escrow_types::{AttestationFields, Outcome};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use tiny_http::{Response, Server};

const PRIMARY_TOKEN: &str = "custom-validator-token-0123456789abcdef";

/// A minimal non-chess game record validator ("MOCKGO:v1:<match_id_hex>:<winner_tag>").
struct MockGoValidator;

impl RecordValidator for MockGoValidator {
    fn validate(&self, record_bytes: &[u8], ctx: &RecordContext) -> Result<[u8; 32]> {
        let text = std::str::from_utf8(record_bytes)?;
        let parts: Vec<&str> = text.split(':').collect();
        ensure!(
            parts.len() == 4 && parts[0] == "MOCKGO" && parts[1] == "v1",
            "invalid go record"
        );
        ensure!(
            parts[2] == hex::encode(ctx.match_id),
            "record match mismatch"
        );
        if let Some(outcome) = ctx.outcome {
            let expected = match parts[3] {
                "A" => Outcome::WhiteWin,
                "B" => Outcome::BlackWin,
                "DRAW" => Outcome::Draw,
                _ => anyhow::bail!("unknown go winner"),
            };
            ensure!(
                outcome == Outcome::Void || outcome == expected,
                "outcome mismatch"
            );
        }
        Ok(Sha256::digest(record_bytes).into())
    }
}

#[test]
fn custom_non_chess_validator_drives_generic_daemon_end_to_end() {
    let dir = tempdir().unwrap();
    let key_path = dir.path().join("referee.key");
    let journal_path = dir.path().join("referee.journal.json");

    let mut key_bytes = [0u8; 32];
    key_bytes[0] = 5;
    fs::write(&key_path, hex::encode(key_bytes)).unwrap();

    let s: Snapshot = serde_json::from_str(include_str!("fixtures/funded.json")).unwrap();
    fs::write(
        &journal_path,
        json!({"version": 2, "referee_pk": s.status.referee_pk, "entries": []}).to_string(),
    )
    .unwrap();

    let server = Arc::new(Server::http("127.0.0.1:0").unwrap());
    let node_url = format!("http://{}", server.server_addr());
    let requests = Arc::new(AtomicUsize::new(0));
    let req_counter = requests.clone();
    let status_bytes = rkyv::to_bytes::<_, 256>(&s.status).unwrap().to_vec();
    let record_bytes = rkyv::to_bytes::<_, 256>(&Some(s.record)).unwrap().to_vec();
    let tip = s.current_height;
    let finalized = s.finalized_height.unwrap();
    let server_clone = server.clone();
    thread::spawn(move || {
        for req in server_clone.incoming_requests() {
            req_counter.fetch_add(1, Ordering::SeqCst);
            let data = match req.url() {
                "/on/node/info" => json!({"chain_id": 2}).to_string().into_bytes(),
                "/on/graphql/query" => json!({"lastBlockPair": {"json": {
                    "last_block": [tip, "tip"],
                    "last_finalized_block": [finalized, "final"]
                }}})
                .to_string()
                .into_bytes(),
                p if p.ends_with("/get_status") => status_bytes.clone(),
                p if p.ends_with("/get_match") => record_bytes.clone(),
                _ => panic!("unexpected route {}", req.url()),
            };
            let _ = req.respond(Response::from_data(data));
        }
    });

    // Safe in this single-test integration binary.
    unsafe {
        std::env::set_var("DUSKCHESS_REFEREE_KEY_FILE", &key_path);
        std::env::set_var("DUSKCHESS_SIGNER_TOKEN", PRIMARY_TOKEN);
        std::env::remove_var("DUSKCHESS_SIGNER_TOKEN_NEXT");
        std::env::remove_var("DUSKCHESS_SIGNER_STATUS_TOKEN");
        std::env::remove_var("SECONDARY_NODE_URL");
    }

    let args = ServeArgs {
        bind: "127.0.0.1:0".into(),
        contract_id: s.status.contract_id.to_bytes(),
        node_url,
        secondary_node_url: None,
        journal: journal_path,
    };
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = args.run_with_validator_on_ready(MockGoValidator, move |addr| {
            let _ = tx.send(addr);
        });
    });
    let addr = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let base = format!("http://{addr}/v1");
    let post = |route: &str, body: Value, expected: u16| -> Value {
        let res = ureq::post(&format!("{base}/{route}"))
            .set("Authorization", &format!("Bearer {PRIMARY_TOKEN}"))
            .timeout(Duration::from_secs(5))
            .send_json(body);
        let resp = match res {
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(resp.status(), expected);
        resp.into_json().unwrap()
    };

    // Validation failure happens before any Dusk node query.
    let before = requests.load(Ordering::SeqCst);
    post(
        "verify",
        json!({"matchId": hex::encode(s.match_id), "record": STANDARD.encode(b"NOT_A_GO_RECORD")}),
        400,
    );
    assert_eq!(requests.load(Ordering::SeqCst), before);

    // Valid Go record verifies and settles cleanly, with cryptographic signature verification.
    let valid_record = format!("MOCKGO:v1:{}:A", hex::encode(s.match_id));
    let expected_hash: [u8; 32] = Sha256::digest(valid_record.as_bytes()).into();

    // Wrong outcome rejected before touching the node.
    let before_bad_outcome = requests.load(Ordering::SeqCst);
    post(
        "settle",
        json!({
            "matchId": hex::encode(s.match_id),
            "record": STANDARD.encode(valid_record.as_bytes()),
            "outcome": "BlackWin"
        }),
        400,
    );
    assert_eq!(requests.load(Ordering::SeqCst), before_bad_outcome);

    let verified = post(
        "verify",
        json!({
            "matchId": hex::encode(s.match_id),
            "record": STANDARD.encode(valid_record.as_bytes()),
        }),
        200,
    );
    assert_eq!(verified["gameHash"], hex::encode(expected_hash));

    let settled = post(
        "settle",
        json!({
            "matchId": hex::encode(s.match_id),
            "record": STANDARD.encode(valid_record.as_bytes()),
            "outcome": "WhiteWin"
        }),
        200,
    );
    assert_eq!(settled["gameHash"], hex::encode(expected_hash));
    let sig_bytes = bs58::decode(settled["signature"].as_str().unwrap())
        .into_vec()
        .unwrap();
    let sig = Signature::from_bytes(&sig_bytes.try_into().unwrap()).unwrap();
    let msg = AttestationFields {
        chain_id: 2,
        contract_id: &s.status.contract_id,
        match_id: &s.match_id,
        white: &s.record.white,
        black: &s.record.black,
        stake_per_player: s.record.stake_lux,
        game_hash: &expected_hash,
    }
    .settle_message(Outcome::WhiteWin);
    s.status.referee_pk.verify(&sig, &msg).unwrap();

    server.unblock();
}
