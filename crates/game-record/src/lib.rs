//! Canonical DUSKCHESS_GAME_V1 wire format. Chess legality is checked on replay.
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::io::Read;

pub const DOMAIN: &[u8; 17] = b"DUSKCHESS_GAME_V1";
pub const MAX_STARTED_AT_MS: u64 = (1u64 << 53) - 1;
pub const MAX_PLIES: usize = 600;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GameRecord {
    pub chain_id: u8,
    pub contract_id: [u8; 32],
    pub match_id: [u8; 32],
    pub server_match_id: [u8; 16],
    pub variant: u8,
    pub start_fen: String,
    pub base_ms: u32,
    pub increment_ms: u32,
    pub started_at_ms: u64,
    pub result: u8,
    pub termination: u8,
    pub tail_ms: u32,
    pub plies: Vec<Ply>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ply {
    pub uci: String,
    pub elapsed_ms: u32,
}

fn valid_rank(rank: &str) -> bool {
    let mut squares = 0;
    let mut gap = false;
    for byte in rank.bytes() {
        match byte {
            b'1'..=b'8' if !gap => squares += usize::from(byte - b'0'),
            piece if b"prnbqkPRNBQK".contains(&piece) => squares += 1,
            _ => return false,
        }
        gap = byte.is_ascii_digit();
    }
    squares == 8
}

fn valid_fen(fen: &str) -> bool {
    let fields = fen.split(' ').collect::<Vec<_>>();
    let [board, turn, castling, ep, half, full] = fields.as_slice() else {
        return false;
    };
    let decimal = |s: &str| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && (s == "0" || !s.starts_with('0'))
    };
    let mut rights = "KQkq".chars();
    board.split('/').count() == 8
        && board.split('/').all(valid_rank)
        && matches!(*turn, "w" | "b")
        && (*castling == "-"
            || (!castling.is_empty() && castling.chars().all(|c| rights.any(|k| k == c))))
        && matches!(ep.as_bytes(), b"-" | [b'a'..=b'h', b'3' | b'6'])
        && decimal(half)
        && decimal(full)
        && *full != "0"
}

fn validate(record: &GameRecord) -> Result<()> {
    ensure!(matches!(record.chain_id, 0 | 2), "unknown chain");
    ensure!(
        record.chain_id != 0 || (record.contract_id == [0; 32] && record.match_id == [0; 32]),
        "casual IDs must be zero"
    );
    ensure!(
        record.started_at_ms <= MAX_STARTED_AT_MS,
        "started_at_ms out of range"
    );
    ensure!(record.variant == 0, "unsupported variant");
    ensure!(
        record.start_fen.len() <= 255
            && record.start_fen.is_ascii()
            && valid_fen(&record.start_fen),
        "invalid start FEN"
    );
    ensure!(
        matches!(
            (record.termination, record.result),
            (1..=4, 1 | 2) | (5..=11, 3) | (12..=13, 4)
        ),
        "invalid termination/result"
    );
    ensure!(record.plies.len() <= MAX_PLIES, "too many plies");
    for ply in &record.plies {
        ensure!(
            matches!(ply.uci.as_bytes(), [b'a'..=b'h', b'1'..=b'8', b'a'..=b'h', b'1'..=b'8', suffix @ ..]
            if matches!(suffix, [] | [b'q'|b'r'|b'b'|b'n'])),
            "invalid UCI move"
        );
    }
    Ok(())
}

pub fn encode_record(r: &GameRecord) -> Result<Vec<u8>> {
    validate(r)?;
    let mut bytes = Vec::with_capacity(124 + r.start_fen.len() + 9 * r.plies.len());
    bytes.extend(DOMAIN);
    bytes.push(r.chain_id);
    bytes.extend(r.contract_id);
    bytes.extend(r.match_id);
    bytes.extend(r.server_match_id);
    bytes.extend([r.variant, r.start_fen.len() as u8]);
    bytes.extend(r.start_fen.as_bytes());
    bytes.extend(r.base_ms.to_le_bytes());
    bytes.extend(r.increment_ms.to_le_bytes());
    bytes.extend(r.started_at_ms.to_le_bytes());
    bytes.extend([r.result, r.termination]);
    bytes.extend(r.tail_ms.to_le_bytes());
    bytes.extend((r.plies.len() as u16).to_le_bytes());
    for ply in &r.plies {
        bytes.extend(ply.uci.as_bytes());
        if ply.uci.len() == 4 {
            bytes.push(0);
        }
        bytes.extend(ply.elapsed_ms.to_le_bytes());
    }
    Ok(bytes)
}

fn take<const N: usize>(input: &mut &[u8]) -> Result<[u8; N]> {
    let mut buf = [0; N];
    input.read_exact(&mut buf).context("truncated record")?;
    Ok(buf)
}

pub fn decode_record(mut bytes: &[u8]) -> Result<GameRecord> {
    ensure!(&take(&mut bytes)? == DOMAIN, "invalid domain");
    let [chain_id] = take(&mut bytes)?;
    let contract_id = take(&mut bytes)?;
    let match_id = take(&mut bytes)?;
    let server_match_id = take(&mut bytes)?;
    let [variant, fen_len] = take(&mut bytes)?;
    let fen = bytes
        .split_off(..usize::from(fen_len))
        .context("truncated FEN")?;
    let mut record = GameRecord {
        chain_id,
        contract_id,
        match_id,
        server_match_id,
        variant,
        start_fen: std::str::from_utf8(fen)?.to_owned(),
        base_ms: u32::from_le_bytes(take(&mut bytes)?),
        increment_ms: u32::from_le_bytes(take(&mut bytes)?),
        started_at_ms: u64::from_le_bytes(take(&mut bytes)?),
        result: take::<1>(&mut bytes)?[0],
        termination: take::<1>(&mut bytes)?[0],
        tail_ms: u32::from_le_bytes(take(&mut bytes)?),
        plies: Vec::new(),
    };
    let count = usize::from(u16::from_le_bytes(take(&mut bytes)?));
    ensure!(
        count <= MAX_PLIES && bytes.len() == 9 * count,
        "invalid ply count or record length"
    );
    for _ in 0..count {
        let uci = take::<5>(&mut bytes)?;
        let uci = uci.strip_suffix(&[0]).unwrap_or(&uci);
        record.plies.push(Ply {
            uci: std::str::from_utf8(uci)?.to_owned(),
            elapsed_ms: u32::from_le_bytes(take(&mut bytes)?),
        });
    }
    validate(&record)?;
    Ok(record)
}

pub fn game_hash(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

#[cfg(test)]
mod tests;
