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
