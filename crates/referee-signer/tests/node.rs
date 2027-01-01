mod common;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::Command;
use std::thread;
use std::time::Duration;

use common::*;
use dusk_core::abi::ContractId;
use duskchess_referee_signer::Snapshot;
use escrow_types::MatchRecord;
use tempfile::tempdir;

struct Reply {
    endpoint: String,
    body: Vec<u8>,
    response: Vec<u8>,
}

fn heights(tip: u64, finalized: u64) -> Reply {
    Reply {
        endpoint: "graphql/query".into(),
        body: b"{ lastBlockPair { json } }".to_vec(),
        response: serde_json::json!({"lastBlockPair":{"json":{
            "last_block":[tip,"tip"],"last_finalized_block":[finalized,"final"]
        }}})
        .to_string()
        .into_bytes(),
    }
}

fn replies(s: &Snapshot) -> Vec<Reply> {
    let contract = format!("contracts:{}", "ce".repeat(32));
    vec![
        heights(100, 99),
        Reply {
            endpoint: "node/info".into(),
            body: vec![],
            response: br#"{"chain_id":2}"#.to_vec(),
        },
        Reply {
            endpoint: format!("{contract}/get_status"),
            body: vec![],
            response: rkyv::to_bytes::<_, 256>(&s.status).unwrap().to_vec(),
        },
        Reply {
            endpoint: format!("{contract}/get_match"),
            body: s.match_id.to_vec(),
            response: rkyv::to_bytes::<_, 256>(&Some(s.record)).unwrap().to_vec(),
        },
    ]
}

// Each exchange uses a fresh connection so an unexpected request fails fast.
fn mock_node(dir: &Path, replies: Vec<Reply>) -> Command {
    mock_node_with_hook(dir, replies, |_| {})
}

fn mock_node_with_hook(
    dir: &Path,
    replies: Vec<Reply>,
    after_response: impl Fn(&str) + Send + 'static,
) -> Command {
    let url = start_node(dir, replies, after_response);
    let mut cmd = sign(dir, None, 0x22);
    cmd.args([
        "--journal",
        "journal.json",
        "--init-journal",
        "--node-url",
        &url,
        "--contract-id",
        &"CE".repeat(32),
    ]);
    cmd
}

fn start_node(
    dir: &Path,
    replies: Vec<Reply>,
    after_response: impl Fn(&str) + Send + 'static,
) -> String {
    let lock_path = dir.join("journal.json.lock");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    thread::spawn(move || {
        for (index, reply) in replies.into_iter().enumerate() {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            assert_eq!(request, format!("POST /on/{} HTTP/1.1\r\n", reply.endpoint));
            let mut headers = String::new();
            while reader.read_line(&mut headers).unwrap() > 0 && !headers.ends_with("\r\n\r\n") {}
            let headers = headers.to_ascii_lowercase();
            if reply.endpoint.starts_with("contracts:") {
                assert!(headers.contains("content-type: application/octet-stream"));
            }
            let len = headers
                .lines()
                .find_map(|s| s.strip_prefix("content-length: "))
                .unwrap_or("0")
                .parse::<usize>()
                .unwrap();
            assert_eq!(len, reply.body.len());
            let mut body = vec![0; len];
            reader.read_exact(&mut body).unwrap();
            assert_eq!(body, reply.body);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                reply.response.len()
            )
            .unwrap();
            if index > 0 && reply.endpoint == "graphql/query" {
                // A refresh before locking would allow a stale tip through.
                let probe = std::fs::File::options()
                    .read(true)
                    .write(true)
                    .open(&lock_path)
                    .unwrap();
                assert!(matches!(
                    probe.try_lock(),
                    Err(std::fs::TryLockError::WouldBlock)
                ));
            }
            stream.write_all(&reply.response).unwrap();
            drop(stream);
            after_response(&reply.endpoint);
        }
    });
    url
}

#[test]
fn rusk_binary_queries_and_graphql_match_the_fixture_signature() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let mut s = snapshot(dir);
    s.record.funded_at = 99;
    let mut live = replies(&s);
    live.push(heights(100, 99));
    assert_eq!(success(&mut mock_node(dir, live)), VERIFY);
}

#[test]
fn node_chain_and_pinned_contract_are_checked_independently() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let mut s = snapshot(dir);
    let mut wrong_chain = replies(&s);
    wrong_chain.truncate(2);
    wrong_chain[1].response = br#"{"chain_id":1}"#.to_vec();
    failure(&mut mock_node(dir, wrong_chain), "node chain_id");
    s.status.contract_id = ContractId::from_bytes([0xac; 32]);
    let mut wrong_contract = replies(&s);
    wrong_contract.truncate(3);
    failure(&mut mock_node(dir, wrong_contract), "contract_id mismatch");
    assert!(!dir.join("journal.json").exists());
}

#[test]
fn missing_and_malformed_archives_are_rejected() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let s = snapshot(dir);
    let mut missing = replies(&s);
    missing[3].response = rkyv::to_bytes::<_, 256>(&None::<MatchRecord>)
        .unwrap()
        .to_vec();
    failure(&mut mock_node(dir, missing), "match not found");
    let mut corrupt = replies(&s);
    corrupt[3].response.fill(0xff);
    failure(&mut mock_node(dir, corrupt), "invalid get_match archive");
    assert!(!dir.join("journal.json").exists());
}

#[test]
fn funding_uses_finalized_height_and_deadline_uses_tip() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let mut s = snapshot(dir);
    s.record.funded_at = 100;
    failure(
        &mut mock_node(dir, replies(&s)),
        "funding block is not final",
    );
    s.record.funded_at = 99;
    s.record.settlement_deadline = 105;
    failure(&mut mock_node(dir, replies(&s)), "6 blocks");
    assert!(!dir.join("journal.json").exists());
}

#[test]
fn snapshot_itself_rejects_funding_above_pre_read_finality() {
    let dir = tempdir().unwrap();
    let s = snapshot(dir.path());
    let mut live = replies(&s);
    live[0] = heights(100, s.record.funded_at - 1);
    let url = start_node(dir.path(), live, |_| {});
    let result = Snapshot::from_node(&url, [0xce; 32], s.match_id);
    assert!(matches!(result, Err(e) if e.to_string().contains("funding block is not final")));
}

#[test]
fn tip_advancing_while_journal_is_locked_prevents_signing() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    let s = snapshot(dir);
    let lock = std::fs::File::create(dir.join("journal.json.lock")).unwrap();
    lock.lock().unwrap();
    let mut live = replies(&s);
    live.push(heights(101, 100));
    let (sent, received) = std::sync::mpsc::channel();
    let mut cmd = mock_node_with_hook(dir, live, move |endpoint| {
        if endpoint.ends_with("/get_match") {
            sent.send(()).unwrap();
        }
    });
    let signing = thread::spawn(move || failure(&mut cmd, "6 blocks"));
    received.recv_timeout(Duration::from_secs(5)).unwrap();
    drop(lock);
    signing.join().unwrap();
    assert!(!dir.join("journal.json").exists());
}
