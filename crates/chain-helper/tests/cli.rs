use dusk_bytes::Serializable;
use dusk_core::{
    signatures::bls::{PublicKey, SecretKey},
    transfer::Transaction,
};
use serde_json::{Value, json};
use std::{fs, path::Path, process::Command, thread, time::Duration};
use tempfile::tempdir;
use tiny_http::{Response, Server};

const KEY: &str = "DUSKCHESS_GAS_KEY_FILE";
fn cli() -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_duskchess-chain-helper"));
    cmd.env_remove(KEY);
    cmd
}
fn account(key: &SecretKey) -> String {
    bs58::encode(PublicKey::from(key).to_bytes()).into_string()
}

#[test]
fn verify_exact_message_hex_and_base58() {
    let key = SecretKey::from_bytes(&[1; 32]).unwrap();
    let pk = account(&key);
    let bytes = b"DUSKCHESS_LOGIN\0dusk:2\x00\xff";
    let msg = hex::encode(bytes);
    let sig = key.sign(bytes).to_bytes();
    let hex_sig = hex::encode(sig);
    let check = |pk: &str, msg: &str, sig: &str, ok: bool| {
        let out = cli()
            .args([
                "verify-auth",
                "--account",
                pk,
                "--message-hex",
                msg,
                "--signature-hex",
                sig,
            ])
            .output()
            .unwrap();
        assert_eq!(out.status.success(), ok);
        assert_eq!(
            serde_json::from_slice::<Value>(&out.stdout).unwrap(),
            json!({"ok":ok})
        );
        assert!(out.stderr.is_empty());
    };
    check(&pk, &msg, &hex_sig, true);
    check(&pk, &msg, &bs58::encode(sig).into_string(), true);
    check(&pk, &format!("{msg}00"), &hex_sig, false);
    check(&pk, "xyz", &hex_sig, false);
    check(
        &account(&SecretKey::from_bytes(&[2; 32]).unwrap()),
        &msg,
        &hex_sig,
        false,
    );
    check("!invalid", &msg, &hex_sig, false);
    check(
        &pk,
        &msg,
        &hex::encode(key.sign(b"different").to_bytes()),
        false,
    );
    check(&pk, &msg, &"00".repeat(48), false);
    check(&pk, &msg, "!", false);
    check(&pk, &msg, "-bad", false);
}

#[test]
fn keygen_is_exclusive_and_prints_only_public_key() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("gas.key");
    let run = || cli().args(["keygen", "--out"]).arg(&path).output().unwrap();
    let out = run();
    assert!(out.status.success());
    let saved = fs::read_to_string(&path).unwrap();
    assert_eq!(saved.len(), 64);
    let key = SecretKey::from_bytes(&hex::decode(&saved).unwrap().try_into().unwrap()).unwrap();
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), account(&key));
    assert!(!run().status.success());
    assert_eq!(fs::read_to_string(&path).unwrap(), saved);
}

fn submit(url: &str, key: &Path) -> Command {
    let mut cmd = cli();
    cmd.env(KEY, key).args([
        "submit",
        "--node-url",
        url,
        "--contract-id",
        &"ce".repeat(32),
        "--fn",
        "expire",
        "--args-hex",
        &"11".repeat(32),
    ]);
    cmd
}

#[test]
fn key_must_be_valid_and_only_from_environment() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("gas.key");
    let cmd = || submit("http://127.0.0.1:1", &path);
    for text in ["00".repeat(32), "invalid-private-material".to_string()] {
        fs::write(&path, &text).unwrap();
        let out = cmd().output().unwrap();
        assert!(!out.status.success());
        let err = String::from_utf8(out.stderr).unwrap();
        assert!(err.contains("gas key") && !err.contains(&text));
    }
    let out = cmd().env_remove(KEY).output().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8(out.stderr).unwrap().contains(KEY));
    assert!(
        !cmd()
            .arg("--key")
            .arg(&path)
            .output()
            .unwrap()
            .status
            .success()
    );
}

fn run_node(
    chain: u8,
    nonce: Value,
    code: u16,
    min_nonce: Option<u64>,
) -> (bool, Option<Transaction>) {
    let dir = tempdir().unwrap();
    let path = dir.path().join("gas.key");
    let key = SecretKey::from_bytes(&[1; 32]).unwrap();
    fs::write(&path, hex::encode(key.to_bytes())).unwrap();
    let server = Server::http("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.server_addr());
    let worker = thread::spawn(move || {
        let recv = || {
            server
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .unwrap()
        };
        let req = recv();
        assert_eq!(req.url(), "/on/node/info");
        req.respond(Response::from_string(json!({"chain_id":chain}).to_string()))
            .unwrap();
        if chain != 2 {
            assert!(
                server
                    .recv_timeout(Duration::from_millis(100))
                    .unwrap()
                    .is_none()
            );
            return None;
        }
        let req = recv();
        assert_eq!(req.url(), format!("/on/account:{}/status", account(&key)));
        req.respond(Response::from_string(
            json!({"nonce":7,"next_nonce":nonce}).to_string(),
        ))
        .unwrap();
        if nonce.is_null() || nonce == 0 {
            assert!(
                server
                    .recv_timeout(Duration::from_millis(100))
                    .unwrap()
                    .is_none()
            );
            return None;
        }
        let mut req = recv();
        assert_eq!(req.url(), "/on/transactions/propagate");
        assert_eq!(req.method(), &tiny_http::Method::Post);
        assert!(req.headers().iter().any(
            |h| h.field.equiv("Content-Type") && h.value.as_str() == "application/octet-stream"
        ));
        let mut bytes = vec![];
        req.as_reader().read_to_end(&mut bytes).unwrap();
        let tx = Transaction::from_slice(&bytes).unwrap();
        assert_eq!(tx.to_var_bytes(), bytes);
        req.respond(Response::empty(code)).unwrap();
        Some(tx)
    });
    let mut cmd = submit(&url, &path);
    if let Some(min) = min_nonce {
        cmd.arg("--min-nonce").arg(min.to_string());
    }
    let out = cmd.output().unwrap();
    let tx = worker.join().unwrap();
    if out.status.success() {
        let tx = tx.as_ref().unwrap();
        let hash = hex::encode(tx.hash().to_bytes());
        let Transaction::Moonlight(moon) = tx else {
            panic!()
        };
        assert_eq!(
            serde_json::from_slice::<Value>(&out.stdout).unwrap(),
            json!({"txHash":hash, "nonce":moon.nonce().to_string()})
        );
    } else {
        assert!(out.stdout.is_empty());
    }
    (out.status.success(), tx)
}

#[test]
fn signed_moonlight_transaction_uses_next_nonce_and_zero_value_and_deposit() {
    let (ok, tx) = run_node(2, json!(11), 202, None);
    assert!(ok);
    let Transaction::Moonlight(tx) = tx.unwrap() else {
        panic!()
    };
    assert_eq!(
        (tx.value(), tx.deposit(), tx.chain_id(), tx.nonce()),
        (0, 0, 2, 11)
    );
    assert_eq!((tx.gas_limit(), tx.gas_price()), (30_000_000, 1));
    let pk = PublicKey::from(&SecretKey::from_bytes(&[1; 32]).unwrap());
    assert_eq!(tx.sender(), &pk);
    pk.verify(tx.signature(), &tx.signature_message()).unwrap();
    let call = tx.call().unwrap();
    assert_eq!(call.contract.as_bytes(), [0xce; 32]);
    assert_eq!(call.fn_name, "expire");
    assert_eq!(call.fn_args, [0x11; 32]);
}

#[test]
fn nonce_round_trips_above_javascript_safe_integer_range() {
    for nonce in [(1_u64 << 53) + 1, u64::MAX] {
        let (ok, tx) = run_node(2, json!(nonce), 202, None);
        assert!(ok);
        let Transaction::Moonlight(tx) = tx.unwrap() else {
            panic!()
        };
        assert_eq!(tx.nonce(), nonce);
    }
}

#[test]
fn minimum_nonce_only_raises_a_valid_node_nonce() {
    for (min, expected) in [(12, 12), (9, 11)] {
        let (ok, tx) = run_node(2, json!(11), 202, Some(min));
        assert!(ok);
        let Transaction::Moonlight(tx) = tx.unwrap() else {
            panic!()
        };
        assert_eq!(tx.nonce(), expected);
    }
    assert!(!run_node(2, json!(0), 202, Some(12)).0);
}

#[test]
fn refused_chain_nonce_or_propagation_never_prints_a_hash() {
    for (chain, nonce, code) in [
        (1, json!(10), 202),
        (2, Value::Null, 202),
        (2, json!(10), 500),
        (2, json!(10), 302),
    ] {
        assert!(!run_node(chain, nonce, code, None).0);
    }
}
