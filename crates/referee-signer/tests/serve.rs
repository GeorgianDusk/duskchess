#[allow(dead_code)]
mod common;

// Exercise the real socket worker with a short deadline without exposing a
// timeout override on the signer CLI or its public library interface.
#[allow(dead_code)]
#[path = "../src/daemon/http.rs"]
mod http;

use base64::{Engine, engine::general_purpose::STANDARD};
use common::*;
use dusk_bytes::Serializable;
use dusk_core::signatures::bls::Signature;
use duskchess_referee_signer::Snapshot;
use escrow_types::{AttestationFields, Outcome};
use game_record::{GameRecord, encode_record, game_hash};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tempfile::{TempDir, tempdir};
use tiny_http::{Response, Server};

const TOKEN: &str = "DUSKCHESS_SIGNER_TOKEN";
const NEXT: &str = "DUSKCHESS_SIGNER_TOKEN_NEXT";
const STATUS: &str = "DUSKCHESS_SIGNER_STATUS_TOKEN";
const PRIMARY_TOKEN: &str = "0123456789abcdef0123456789abcdef";
const NEXT_TOKEN: &str = "abcdef0123456789abcdef0123456789";
const STATUS_TOKEN: &str = "status-only-0123456789abcdef0123456789";

fn setup() -> (TempDir, Snapshot) {
    let dir = tempdir().unwrap();
    let s = snapshot(dir.path());
    fs::write(
        dir.path().join("journal"),
        json!({"version":2,"referee_pk":s.status.referee_pk,"entries":[]}).to_string(),
    )
    .unwrap();
    (dir, s)
}

struct Node {
    url: String,
    requests: Arc<AtomicUsize>,
    server: Arc<Server>,
}
impl Drop for Node {
    fn drop(&mut self) {
        self.server.unblock();
    }
}

fn node(s: &Snapshot, chain: u8) -> Node {
    let server = Arc::new(Server::http("127.0.0.1:0").unwrap());
    let requests = Arc::new(AtomicUsize::new(0));
    let node = Node {
        url: format!("http://{}", server.server_addr()),
        requests: requests.clone(),
        server: server.clone(),
    };
    let status = rkyv::to_bytes::<_, 256>(&s.status).unwrap().to_vec();
    let record = rkyv::to_bytes::<_, 256>(&Some(s.record)).unwrap().to_vec();
    let tip = s.current_height;
    let finalized = s.finalized_height.unwrap();
    thread::spawn(move || {
        for req in server.incoming_requests() {
            requests.fetch_add(1, Ordering::SeqCst);
            let data = match req.url() {
                "/on/node/info" => json!({"chain_id":chain}).to_string().into_bytes(),
                "/on/graphql/query" => json!({"lastBlockPair":{"json":{
                    "last_block":[tip,"tip"],"last_finalized_block":[finalized,"final"]
                }}})
                .to_string()
                .into_bytes(),
                p if p.ends_with("/get_status") => status.clone(),
                p if p.ends_with("/get_match") => record.clone(),
                _ => panic!("unexpected route"),
            };
            let _ = req.respond(Response::from_data(data));
        }
    });
    node
}

fn serve(dir: &Path, url: &str) -> Command {
    let mut cmd = cli(dir);
    cmd.args([
        "serve",
        "--bind",
        "127.0.0.1:0",
        "--contract-id",
        &"ce".repeat(32),
        "--node-url",
        url,
        "--journal",
        "journal",
    ])
    .env(TOKEN, PRIMARY_TOKEN)
    .env(NEXT, NEXT_TOKEN)
    .env_remove(STATUS);
    cmd
}

struct Daemon(Child, String);
impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(cmd: &mut Command) -> Daemon {
    let child = cmd.stderr(Stdio::piped()).spawn().unwrap();
    let mut d = Daemon(child, String::new());
    let mut line = String::new();
    BufReader::new(d.0.stderr.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let addr = line
        .trim()
        .strip_prefix("listening on ")
        .unwrap_or_else(|| panic!("{line}"));
    d.1 = format!("http://{addr}/v1");
    d
}

impl Daemon {
    fn request(&self, route: &str, token: &str, body: Value, code: u16) -> Value {
        let url = format!("{}/{route}", self.1);
        let mut req = if route == "status" {
            ureq::get(&url)
        } else {
            ureq::post(&url)
        };
        if !token.is_empty() {
            req = req.set("Authorization", &format!("Bearer {token}"));
        }
        let req = req.timeout(Duration::from_secs(5));
        let res = if route == "status" {
            req.call()
        } else {
            req.send_json(body)
        };
        let response = match res {
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(response.status(), code);
        response.into_json().unwrap()
    }
    fn status(&self) -> Value {
        self.request("status", PRIMARY_TOKEN, Value::Null, 200)
    }
}

fn game() -> Vec<u8> {
    encode_record(&GameRecord {
        chain_id: 2,
        contract_id: [0xce; 32],
        match_id: [0x11; 32],
        server_match_id: [3; 16],
        variant: 0,
        start_fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1".into(),
        base_ms: 180000,
        increment_ms: 0,
        started_at_ms: 1798761600000,
        result: 1,
        termination: 2,
        tail_ms: 123,
        plies: vec![],
    })
    .unwrap()
}
fn body(bytes: &[u8]) -> Value {
    json!({"matchId":"11".repeat(32),"record":STANDARD.encode(bytes)})
}

#[test]
fn startup_requires_bound_parseable_journal_and_env_token() {
    let (dir, s) = setup();
    let dir = dir.path();
    let cmd = || serve(dir, "http://127.0.0.1:1");
    failure(cmd().arg("--init-journal"), "--init-journal");
    failure(cmd().arg("--token"), "--token");
    failure(cmd().env_remove(TOKEN), TOKEN);
    failure(cmd().env(NEXT, ""), NEXT);
    for name in [TOKEN, NEXT, STATUS] {
        failure(cmd().env(name, "a".repeat(31)), name);
        failure(cmd().env(name, format!("{} space", "a".repeat(32))), name);
        failure(cmd().env(name, format!("{}\u{e9}", "a".repeat(32))), name);
    }
    for signing in [PRIMARY_TOKEN, NEXT_TOKEN] {
        failure(cmd().env(STATUS, signing), STATUS);
    }
    let path = dir.join("journal");
    fs::remove_file(&path).unwrap();
    failure(&mut cmd(), "cannot open decision journal");
    assert!(!path.exists());
    fs::write(&path, "{").unwrap();
    failure(&mut cmd(), "invalid decision journal");
    fs::write(
        path,
        json!({"version":1,"referee_pk":s.record.white,"entries":[]}).to_string(),
    )
    .unwrap();
    failure(&mut cmd(), "journal referee_pk");
}

#[test]
fn v2_requires_messages_on_startup_and_signing() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(&mut serve(dir.path(), &n.url));
    d.request("verify", PRIMARY_TOKEN, body(&game()), 200);
    let path = dir.path().join("journal");
    let mut journal: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    journal["entries"][0]
        .as_object_mut()
        .unwrap()
        .remove("message");
    for null in [false, true] {
        if null {
            journal["entries"][0]["message"] = Value::Null;
        }
        let bytes = serde_json::to_vec(&journal).unwrap();
        fs::write(&path, &bytes).unwrap();
        failure(
            &mut serve(dir.path(), "http://127.0.0.1:1"),
            "missing journal message",
        );
        d.request("verify", PRIMARY_TOKEN, body(&game()), 400);
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
}

#[test]
fn journal_tampering_blocks_status_and_restart_before_node_access() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(&mut serve(dir.path(), &n.url));
    let mut request = body(&game());
    request["outcome"] = json!("WhiteWin");
    d.request("settle", PRIMARY_TOKEN, request, 200);
    let path = dir.path().join("journal");
    let original: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let before = n.requests.load(Ordering::SeqCst);
    for (field, replacement, error) in [
        ("signature", VERIFY.to_owned(), "invalid journal signature"),
        ("outcome", "Draw".to_owned(), "journal decision"),
        ("game_hash", "33".repeat(32), "journal decision"),
    ] {
        let mut changed = original.clone();
        changed["entries"][0][field] = replacement.into();
        fs::write(&path, serde_json::to_vec(&changed).unwrap()).unwrap();
        d.request("status", PRIMARY_TOKEN, Value::Null, 400);
        failure(&mut serve(dir.path(), "http://127.0.0.1:1"), error);
    }
    assert_eq!(n.requests.load(Ordering::SeqCst), before);
}

#[test]
fn startup_checks_node_and_contract() {
    let (dir, mut s) = setup();
    let wrong = node(&s, 1);
    failure(&mut serve(dir.path(), &wrong.url), "node chain_id");
    s.status.referee_pk = s.record.white;
    let wrong = node(&s, 2);
    failure(&mut serve(dir.path(), &wrong.url), "escrow referee_pk");
}

#[test]
fn status_token_cannot_sign() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(serve(dir.path(), &n.url).env(STATUS, STATUS_TOKEN));
    for (token, role) in [
        (STATUS_TOKEN, "status"),
        (PRIMARY_TOKEN, "signer"),
        (NEXT_TOKEN, "signer"),
    ] {
        assert_eq!(d.request("status", token, Value::Null, 200)["role"], role);
    }
    let mut request = body(&game());
    d.request("verify", STATUS_TOKEN, request.clone(), 401);
    request["outcome"] = json!("WhiteWin");
    d.request("settle", STATUS_TOKEN, request, 401);
    assert_eq!(d.status()["journalEntries"], 0);
}

fn partial_post(d: &Daemon, headers: &str) -> BufReader<TcpStream> {
    raw_post(d, headers, "{")
}

fn raw_post(d: &Daemon, headers: &str, data: &str) -> BufReader<TcpStream> {
    let addr =
        d.1.strip_prefix("http://")
            .unwrap()
            .strip_suffix("/v1")
            .unwrap();
    let mut stream = TcpStream::connect(addr).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let request = format!("POST /v1/settle HTTP/1.1\r\nHost: {addr}\r\n{headers}\r\n\r\n{data}");
    stream.write_all(request.as_bytes()).unwrap();
    BufReader::new(stream)
}

fn response_line(stream: &mut BufReader<TcpStream>, status: u16) {
    let mut line = String::new();
    stream.read_line(&mut line).unwrap();
    assert!(line.starts_with(&format!("HTTP/1.1 {status} ")), "{line}");
}

#[test]
fn stalled_unauthenticated_post_does_not_block_status() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(&mut serve(dir.path(), &n.url));
    let mut stalled = partial_post(&d, "Content-Length: 4096");
    response_line(&mut stalled, 401);
    let start = Instant::now();
    assert_eq!(d.status()["journalEntries"], 0);
    assert!(start.elapsed() < Duration::from_secs(2));
    drop(stalled);
}

#[test]
fn oversized_post_is_closed_without_waiting_for_body() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(&mut serve(dir.path(), &n.url));
    let mut stalled = partial_post(
        &d,
        &format!("Authorization: Bearer {PRIMARY_TOKEN}\r\nContent-Length: 16385"),
    );
    response_line(&mut stalled, 413);
    let mut response = String::new();
    stalled.read_to_string(&mut response).unwrap();
    assert!(response.contains("Connection: close\r\n"));
}

#[test]
fn post_requires_unambiguous_framing_and_accepts_chunked_json() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(&mut serve(dir.path(), &n.url));
    let auth = format!("Authorization: Bearer {PRIMARY_TOKEN}");
    for framing in [
        "Content-Length: 1\r\nContent-Length: 4096",
        "Content-Length: 4096\r\nTransfer-Encoding: chunked",
        "Transfer-Encoding: other",
    ] {
        response_line(&mut partial_post(&d, &format!("{auth}\r\n{framing}")), 400);
    }
    let headers = format!("{auth}\r\nTransfer-Encoding: chunked");
    let mut request = body(&game());
    request["outcome"] = json!("WhiteWin");
    let data = request.to_string();
    let chunks = format!("{:x}\r\n{data}\r\n0\r\n\r\n", data.len());
    response_line(&mut raw_post(&d, &headers, &chunks), 200);
    assert_eq!(d.status()["journalEntries"], 1);
}

#[test]
fn slow_drip_cannot_renew_the_request_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    for prefix in [
        "POST /",
        "POST / HTTP/1.1\r\nX-Test: ",
        "POST / HTTP/1.1\r\nContent-Length: 4096\r\n\r\n",
        "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n1;ext=",
    ] {
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (server, _) = listener.accept().unwrap();
        client.write_all(prefix.as_bytes()).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let mut writer = client.try_clone().unwrap();
        let drip = thread::spawn(move || {
            for _ in 0..40 {
                if writer.write_all(b"x").is_err() {
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }
        });
        let start = Instant::now();
        http::handle(server, start + Duration::from_millis(250), |req| {
            req.read_body()?;
            panic!("incomplete request accepted");
        });
        let elapsed = start.elapsed();
        assert!(
            elapsed >= Duration::from_millis(200) && elapsed < Duration::from_millis(750),
            "{prefix:?} held the worker for {elapsed:?}"
        );
        let result = client.read(&mut [0]);
        assert!(
            matches!(result, Ok(0))
                || result.is_err_and(|e| e.kind() == std::io::ErrorKind::ConnectionReset)
        );
        drip.join().unwrap();
    }
}

#[test]
fn slow_handler_still_delivers_response_after_read_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (server, _) = listener.accept().unwrap();
    let payload = r#"{"ok":true}"#;
    let req = format!(
        "POST /v1/settle HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{payload}",
        payload.len()
    );
    client.write_all(req.as_bytes()).unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let handle_thread = thread::spawn(move || {
        let read_deadline = Instant::now() + Duration::from_millis(120);
        http::handle(server, read_deadline, |req| {
            let body = req.read_body()?.unwrap();
            assert_eq!(body, payload.as_bytes());
            thread::sleep(Duration::from_millis(250));
            Ok((200, json!({"delivered": true})))
        });
    });
    let mut response = String::new();
    client.read_to_string(&mut response).unwrap();
    handle_thread.join().unwrap();
    assert!(response.starts_with("HTTP/1.1 200 "));
    assert!(response.ends_with(r#"{"delivered":true}"#));
}

#[test]
fn chunked_framing_has_a_separate_wire_limit() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(&mut serve(dir.path(), &n.url));
    let headers = format!("Authorization: Bearer {PRIMARY_TOKEN}\r\nTransfer-Encoding: chunked");
    let mut request = body(&game());
    request["outcome"] = json!("WhiteWin");
    let data = request.to_string();
    // Whitespace before JSON is legal. The decoded body fits comfortably,
    // but the framing of thousands of one-byte chunks exceeds 32 KiB.
    let padding = "1\r\n \r\n".repeat(5461);
    let chunks = format!("{padding}{:x}\r\n{data}\r\n0\r\n\r\n", data.len());
    response_line(&mut raw_post(&d, &headers, &chunks), 400);
    assert_eq!(d.status()["journalEntries"], 0);
}

#[test]
fn stalled_authenticated_posts_are_bounded_and_excess_requests_are_refused() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(&mut serve(dir.path(), &n.url));
    let headers = format!(
        "Authorization: Bearer {PRIMARY_TOKEN}\r\nContent-Length: 4096\r\nExpect: 100-continue"
    );
    let mut stalled = Vec::new();
    for _ in 0..16 {
        let mut stream = partial_post(&d, &headers);
        response_line(&mut stream, 100);
        stalled.push(stream);
        if stalled.len() == 1 {
            assert_eq!(d.status()["journalEntries"], 0);
        }
    }
    let mut extra = partial_post(&d, &headers);
    response_line(&mut extra, 503);
    let mut response = String::new();
    extra.read_to_string(&mut response).unwrap();
    assert!(response.ends_with(r#"{"error":"busy"}"#));
}

#[test]
fn auth_and_record_checks_precede_node_reads() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(&mut serve(dir.path(), &n.url));
    for route in ["status", "verify", "settle"] {
        for token in ["", "bad"] {
            d.request(route, token, json!({}), 401);
        }
    }
    let bytes = game();
    for offset in [0, 17, 18, 50, 98, 173] {
        let mut bad = bytes.clone();
        bad[offset] ^= 1;
        if offset == 173 {
            bad[offset] = 12;
        }
        d.request("verify", PRIMARY_TOKEN, body(&bad), 400);
    }
    let mut casual = bytes.clone();
    casual[17..82].fill(0);
    d.request("verify", PRIMARY_TOKEN, body(&casual), 400);
    let mut bad = body(&bytes);
    bad["matchId"] = json!("22".repeat(32));
    d.request("verify", PRIMARY_TOKEN, bad, 400);
    for (field, val) in [("record", "!"), ("gameHash", "abc"), ("outcome", "Draw")] {
        let mut bad = body(&bytes);
        bad[field] = json!(val);
        d.request("verify", PRIMARY_TOKEN, bad, 400);
    }
    for outcome in ["BlackWin", "Draw", "unknown"] {
        let mut bad = body(&bytes);
        bad["outcome"] = json!(outcome);
        d.request("settle", NEXT_TOKEN, bad, 400);
    }
    assert_eq!(n.requests.load(Ordering::SeqCst), 2);
    assert_eq!(d.status()["journalEntries"], 0);
}

#[test]
fn signed_responses_replay_and_void_override() {
    for outcome in [Outcome::WhiteWin, Outcome::Void] {
        let (dir, s) = setup();
        let n = node(&s, 2);
        let other = node(&s, 2);
        let d = start(serve(dir.path(), &n.url).args(["--secondary-node-url", &other.url]));
        let initial_head = hex::encode(Sha256::digest(
            fs::read(dir.path().join("journal")).unwrap(),
        ));
        assert_eq!(
            d.status(),
            json!({"role":"signer","journalEntries":0,"journalHead":initial_head,"nodeTip":100,"contractId":"ce".repeat(32),"refereePk":s.status.referee_pk})
        );
        let mut bytes = game();
        let hash = game_hash(&bytes);
        let fields = AttestationFields {
            chain_id: 2,
            contract_id: &s.status.contract_id,
            match_id: &s.match_id,
            white: &s.record.white,
            black: &s.record.black,
            stake_per_player: s.record.stake_lux,
            game_hash: &hash,
        };
        let check = |resp: &Value, msg: Vec<u8>| {
            assert_eq!(resp["gameHash"], hex::encode(hash));
            let sig = bs58::decode(resp["signature"].as_str().unwrap())
                .into_vec()
                .unwrap();
            let sig = Signature::from_bytes(&sig.try_into().unwrap()).unwrap();
            s.status.referee_pk.verify(&sig, &msg).unwrap();
        };
        let signed = d.request("verify", PRIMARY_TOKEN, body(&bytes), 200);
        check(&signed, fields.verification_message());
        assert_eq!(signed, d.request("verify", NEXT_TOKEN, body(&bytes), 200));
        let verify_head = hex::encode(Sha256::digest(
            fs::read(dir.path().join("journal")).unwrap(),
        ));
        assert_ne!(verify_head, initial_head);
        let status_after_verify = d.status();
        assert_eq!(status_after_verify["journalEntries"], 1);
        assert_eq!(status_after_verify["journalHead"], verify_head);
        bytes[82] ^= 1;
        let mut different = body(&bytes);
        different["outcome"] = json!(outcome);
        d.request("settle", PRIMARY_TOKEN, different, 400);
        bytes[82] ^= 1;
        let mut settle = body(&bytes);
        settle["outcome"] = json!(outcome);
        let signed = d.request("settle", NEXT_TOKEN, settle, 200);
        check(&signed, fields.settle_message(outcome));
        let settle_head = hex::encode(Sha256::digest(
            fs::read(dir.path().join("journal")).unwrap(),
        ));
        assert_ne!(settle_head, verify_head);
        let status_after_settle = d.status();
        assert_eq!(status_after_settle["journalEntries"], 2);
        assert_eq!(status_after_settle["journalHead"], settle_head);
    }
}

#[test]
fn secondary_node_url_can_be_configured_via_env_and_empty_value_is_ignored() {
    let (dir, mut s) = setup();
    let n = node(&s, 2);
    // An empty SECONDARY_NODE_URL starts cleanly in single-node mode.
    let d = start(serve(dir.path(), &n.url).env("SECONDARY_NODE_URL", "   "));
    assert_eq!(d.status()["journalEntries"], 0);
    drop(d);

    // A configured SECONDARY_NODE_URL is checked on startup and signing even without the CLI flag.
    s.status.max_stake_lux += 1;
    let disagreeing = node(&s, 2);
    failure(
        serve(dir.path(), &n.url).env("SECONDARY_NODE_URL", &disagreeing.url),
        "nodes disagree",
    );
}

#[test]
fn stalled_headers_time_out_before_the_full_request_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (server, _) = listener.accept().unwrap();
    client
        .write_all(b"POST /v1/verify HTTP/1.1\r\nHost: localhost\r\n")
        .unwrap();
    let start = Instant::now();
    http::handle(server, start + Duration::from_secs(10), |_| {
        panic!("incomplete headers must not reach handler");
    });
    let elapsed = start.elapsed();
    assert!(
        elapsed >= Duration::from_millis(1_800) && elapsed < Duration::from_secs(5),
        "stalled headers held the worker for {elapsed:?}"
    );
}

#[test]
fn body_read_retains_full_deadline_after_headers_complete() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (server, _) = listener.accept().unwrap();
    let payload = br#"{"ok":true}"#;
    let headers = format!(
        "POST /v1/verify HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n",
        payload.len()
    );
    client.write_all(headers.as_bytes()).unwrap();
    let sender = thread::spawn(move || {
        // Wait longer than HEADER_TIMEOUT (2 s) before sending the body within the 5 s request deadline.
        thread::sleep(Duration::from_millis(2_200));
        client.write_all(payload).unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).unwrap();
        resp
    });
    http::handle(server, Instant::now() + Duration::from_secs(5), |req| {
        let body = req.read_body()?.unwrap();
        assert_eq!(body, payload);
        Ok((200, json!({"accepted": true})))
    });
    let response = sender.join().unwrap();
    assert!(response.starts_with("HTTP/1.1 200 "));
}

#[test]
fn idempotent_replay_skips_in_lock_freshness_rpc() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(&mut serve(dir.path(), &n.url));
    let before_first = n.requests.load(Ordering::SeqCst);
    let first = d.request("verify", PRIMARY_TOKEN, body(&game()), 200);
    let first_calls = n.requests.load(Ordering::SeqCst) - before_first;
    // Initial sign: 4 snapshot calls + 1 locked freshness tip query = 5 node RPCs.
    assert_eq!(first_calls, 5);
    let before_replay = n.requests.load(Ordering::SeqCst);
    let replay = d.request("verify", NEXT_TOKEN, body(&game()), 200);
    assert_eq!(replay, first);
    let replay_calls = n.requests.load(Ordering::SeqCst) - before_replay;
    // Replay: 4 snapshot calls only (in-lock freshness tip query skipped).
    assert_eq!(replay_calls, 4);
}

#[test]
fn secondary_may_differ_by_one_match_and_pause_state() {
    let (dir, mut s) = setup();
    let n = node(&s, 2);
    s.current_height -= 1;
    s.status.match_count += 1;
    s.status.total_locked_lux += 2 * s.record.stake_lux;
    s.status.paused = true;
    let other = node(&s, 2);
    let d = start(serve(dir.path(), &n.url).args(["--secondary-node-url", &other.url]));
    d.request("verify", PRIMARY_TOKEN, body(&game()), 200);
    assert_eq!(d.status()["journalEntries"], 1);
}

#[test]
fn secondary_must_agree_and_independently_confirm_funding_and_margin() {
    let (dir, mut s) = setup();
    let n = node(&s, 2);
    s.status.max_stake_lux += 1;
    let other = node(&s, 2);
    failure(
        serve(dir.path(), &n.url).args(["--secondary-node-url", &other.url]),
        "nodes disagree",
    );

    for case in 0..3 {
        let mut s = snapshot(dir.path());
        match case {
            0 => s.record.stake_lux += 1,
            1 => s.finalized_height = Some(s.record.funded_at - 1),
            _ => s.current_height += 1,
        }
        let other = node(&s, 2);
        let d = start(serve(dir.path(), &n.url).args(["--secondary-node-url", &other.url]));
        d.request("verify", PRIMARY_TOKEN, body(&game()), 400);
        assert_eq!(d.status()["journalEntries"], 0);
    }
}

#[test]
fn verification_requires_committed_hash_and_a_live_journal() {
    let (dir, mut s) = setup();
    let mut bytes = game();
    s.record.state = escrow_types::MatchState::Verification;
    s.record.verification_at = 99;
    s.record.game_hash = game_hash(&bytes);
    let n = node(&s, 2);
    let d = start(serve(dir.path(), &n.url).env_remove(NEXT));
    d.request("status", NEXT_TOKEN, Value::Null, 401);
    d.request("verify", PRIMARY_TOKEN, body(&bytes), 400);
    let settle = |bytes: &[u8], code| {
        let mut request = body(bytes);
        request["outcome"] = json!("WhiteWin");
        d.request("settle", PRIMARY_TOKEN, request, code)
    };
    bytes[82] ^= 1;
    settle(&bytes, 400);
    assert_eq!(d.status()["journalEntries"], 0);
    bytes[82] ^= 1;
    settle(&bytes, 200);
    assert_eq!(d.status()["journalEntries"], 1);
    let path = dir.path().join("journal");
    fs::remove_file(&path).unwrap();
    settle(&bytes, 400);
    assert!(!path.exists());
}

#[test]
fn daemon_startup_recovers_valid_pending_reservation_and_rejects_tampered_one() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let bytes = game();
    let hash = game_hash(&bytes);
    let msg = AttestationFields {
        chain_id: 2,
        contract_id: &s.status.contract_id,
        match_id: &s.match_id,
        white: &s.record.white,
        black: &s.record.black,
        stake_per_player: s.record.stake_lux,
        game_hash: &hash,
    }
    .settle_message(Outcome::WhiteWin);

    let pending_path = dir.path().join("journal.pending.json");
    let mut key_bytes = [0u8; 32];
    key_bytes[0] = 5;
    let valid_pending = authenticated_pending_json(
        key_bytes,
        s.status.referee_pk,
        1,
        s.status.contract_id,
        s.match_id,
        "DUSKCHESS_ESCROW_V1",
        Some(Outcome::WhiteWin),
        hash,
        &msg,
    );
    fs::write(&pending_path, serde_json::to_vec(&valid_pending).unwrap()).unwrap();

    // Daemon startup validates pending, verifies node/key/contract, then rolls pending forward before serving /v1/status.
    let d = start(&mut serve(dir.path(), &n.url));
    assert!(!pending_path.exists());
    let status = d.status();
    assert_eq!(status["journalEntries"], 1);
    assert_eq!(status["journalHead"].as_str().unwrap().len(), 64);

    // Exact retry via /v1/settle succeeds idempotently; conflicting outcome is rejected.
    let mut ok_req = body(&bytes);
    ok_req["outcome"] = json!("WhiteWin");
    let settled = d.request("settle", PRIMARY_TOKEN, ok_req, 200);
    assert_eq!(settled["gameHash"], hex::encode(hash));

    let mut bad_req = body(&bytes);
    bad_req["outcome"] = json!("Void");
    d.request("settle", PRIMARY_TOKEN, bad_req, 400);
    drop(d);

    // A tampered sequence or forged MAC pending reservation fails daemon startup closed before touching any node.
    let mut tampered = valid_pending.clone();
    tampered["sequence"] = json!(99);
    fs::write(&pending_path, serde_json::to_vec(&tampered).unwrap()).unwrap();
    let before = n.requests.load(Ordering::SeqCst);
    failure(&mut serve(dir.path(), &n.url), "mac mismatch");
    assert_eq!(n.requests.load(Ordering::SeqCst), before);

    // A pending reservation signed for another contract_id also fails daemon startup before touching any node.
    let other_contract = dusk_core::abi::ContractId::from([0xaa; 32]);
    let other_msg = AttestationFields {
        chain_id: 2,
        contract_id: &other_contract,
        match_id: &s.match_id,
        white: &s.record.white,
        black: &s.record.black,
        stake_per_player: s.record.stake_lux,
        game_hash: &hash,
    }
    .settle_message(Outcome::WhiteWin);
    let wrong_contract = authenticated_pending_json(
        key_bytes,
        s.status.referee_pk,
        2,
        other_contract,
        s.match_id,
        "DUSKCHESS_ESCROW_V1",
        Some(Outcome::WhiteWin),
        hash,
        &other_msg,
    );
    fs::write(&pending_path, serde_json::to_vec(&wrong_contract).unwrap()).unwrap();
    let before_wrong = n.requests.load(Ordering::SeqCst);
    failure(
        &mut serve(dir.path(), &n.url),
        "contract_id differs from configured contract",
    );
    assert_eq!(n.requests.load(Ordering::SeqCst), before_wrong);
}

#[test]
fn runtime_pending_reservation_recovers_on_signer_status_and_unblocks_signing_without_restart() {
    let (dir, s) = setup();
    let n = node(&s, 2);
    let d = start(serve(dir.path(), &n.url).env(STATUS, STATUS_TOKEN));
    let initial = d.status();
    assert_eq!(initial["journalEntries"], 0);

    // Simulate a post-reservation main-journal commit failure leaving an authenticated .pending.json
    // on disk while the daemon stays running.
    let bytes = game();
    let hash = game_hash(&bytes);
    let verify_msg = AttestationFields {
        chain_id: 2,
        contract_id: &s.status.contract_id,
        match_id: &s.match_id,
        white: &s.record.white,
        black: &s.record.black,
        stake_per_player: s.record.stake_lux,
        game_hash: &hash,
    }
    .verification_message();
    let mut key_bytes = [0u8; 32];
    key_bytes[0] = 5;
    let pending_path = dir.path().join("journal.pending.json");
    let pending = authenticated_pending_json(
        key_bytes,
        s.status.referee_pk,
        1,
        s.status.contract_id,
        s.match_id,
        "DUSKCHESS_VERIFY_V1",
        None,
        hash,
        &verify_msg,
    );
    fs::write(&pending_path, serde_json::to_vec(&pending).unwrap()).unwrap();

    // Status-only token stays strictly read-only and never signs or modifies the journal.
    d.request("status", STATUS_TOKEN, Value::Null, 400);
    assert!(pending_path.exists());

    // Signer-role /v1/status (as called by game-server before signing) reconciles the pending
    // reservation automatically without restarting the daemon and returns 200 with updated head.
    let recovered = d.request("status", PRIMARY_TOKEN, Value::Null, 200);
    assert!(!pending_path.exists());
    assert_eq!(recovered["journalEntries"], 1);
    assert_ne!(recovered["journalHead"], initial["journalHead"]);

    // Subsequent settlement on the running daemon succeeds without restart.
    let mut settle_req = body(&bytes);
    settle_req["outcome"] = json!("WhiteWin");
    let settled = d.request("settle", PRIMARY_TOKEN, settle_req, 200);
    assert_eq!(settled["gameHash"], hex::encode(hash));
    assert_eq!(d.status()["journalEntries"], 2);
}
