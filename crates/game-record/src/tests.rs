use super::*;

fn mate() -> GameRecord {
    GameRecord {
        chain_id: 2,
        contract_id: [0xce; 32],
        match_id: [0x11; 32],
        server_match_id: std::array::from_fn(|i| (17 * i) as u8),
        variant: 0,
        start_fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1".into(),
        base_ms: 180000,
        increment_ms: 0,
        started_at_ms: 1798761600000,
        result: 1,
        termination: 1,
        tail_ms: 0,
        plies: [
            ("e2e4", 1200),
            ("e7e5", 900),
            ("d1h5", 2100),
            ("b8c6", 1500),
            ("f1c4", 1800),
            ("g8f6", 2400),
            ("h5f7", 3000),
        ]
        .map(|(uci, elapsed_ms)| Ply {
            uci: uci.into(),
            elapsed_ms,
        })
        .into(),
    }
}

fn golden(r: GameRecord, len: usize, hash: &str) {
    let bytes = encode_record(&r).unwrap();
    assert_eq!(bytes.len(), len);
    assert_eq!(hex::encode(game_hash(&bytes)), hash);
    let parsed = decode_record(&bytes).unwrap();
    assert_eq!(parsed, r);
    assert_eq!(encode_record(&parsed).unwrap(), bytes);
}

#[test]
fn staked_mate() {
    golden(
        mate(),
        243,
        "4bb8bcbe7ac0f6f778aa3a65f0e8b1d3dc0ac66dc56b581c6685c132dbebd10a",
    );
}

#[test]
fn casual_mate() {
    golden(
        GameRecord {
            chain_id: 0,
            contract_id: [0; 32],
            match_id: [0; 32],
            ..mate()
        },
        243,
        "dce4e85ff54a61157b0cf735b4e210b7ba02661e9e06b365a0686b868d574cf9",
    );
}

#[test]
fn no_first_move() {
    golden(
        GameRecord {
            result: 4,
            termination: 12,
            tail_ms: 20000,
            plies: vec![],
            ..mate()
        },
        180,
        "dbd3e999030304f80ea83d55b5e034261028b6e2ab4e727708456db6043ea1e4",
    );
}

#[test]
fn started_at_ms_matches_javascript_safe_integer_range() {
    let mut record = mate();
    record.started_at_ms = MAX_STARTED_AT_MS;
    let mut bytes = encode_record(&record).unwrap();
    assert_eq!(decode_record(&bytes).unwrap(), record);

    record.started_at_ms += 1;
    bytes[164..172].copy_from_slice(&record.started_at_ms.to_le_bytes());
    assert!(encode_record(&record).is_err());
    assert!(decode_record(&bytes).is_err());
}

#[test]
fn result_table() {
    let mut r = mate();
    let mut bytes = encode_record(&r).unwrap();
    for term in 0..=14 {
        for result in 0..=5 {
            let valid = match result {
                1 | 2 => (1..=4).contains(&term),
                3 => (5..=11).contains(&term),
                4 => (12..=13).contains(&term),
                _ => false,
            };
            r.termination = term;
            r.result = result;
            bytes[172..174].copy_from_slice(&[result, term]);
            assert_eq!(encode_record(&r).is_ok(), valid);
            assert_eq!(decode_record(&bytes).is_ok(), valid);
        }
    }
}

#[test]
fn corrupt_header_fen_or_uci() {
    let bytes = encode_record(&mate()).unwrap();
    for (offset, byte) in [
        (0, 0),
        (16, 0),
        (17, 1),
        (17, 0),
        (98, 1),
        (98, 255),
        (99, 0),
        (99, 55),
        (99, 57),
        (99, 255),
        (100, 0x80),
        (100, b'x'),
        (143, b'x'),
        (144, b'x'),
        (178, 6),
        (180, b'i'),
        (181, b'0'),
        (182, b'A'),
        (183, b'9'),
        (184, 1),
        (184, b'Q'),
        (184, b'k'),
    ] {
        let mut bad = bytes.clone();
        bad[offset] = byte;
        assert!(decode_record(&bad).is_err(), "{offset} {byte}");
    }
    for n in 0..bytes.len() {
        assert!(decode_record(&bytes[..n]).is_err());
    }
    assert!(decode_record(&[bytes, vec![0]].concat()).is_err());
}

#[test]
fn invalid_fields_on_encode() {
    let mut r = mate();
    for fen in [
        "",
        "a b c d e f",
        "8/8/8/8/8/8/8/8 w - - 0",
        "8/8/8/8/8/8/8/8 w - - 0 1 ",
        "8/8/8/8/8/8/8/8  w - - 0 1",
        &"a".repeat(256),
    ] {
        r.start_fen = fen.into();
        assert!(encode_record(&r).is_err());
    }
    let mut r = mate();
    for uci in ["e2e", "e2e4\0", "e2e4qq", "e2e4K", "e2e9"] {
        r.plies[0].uci = uci.into();
        assert!(encode_record(&r).is_err());
    }
}

#[test]
fn promotions_and_maximum_plies() {
    let mut r = mate();
    r.plies = (0..600)
        .map(|i| Ply {
            uci: ["a7a8q", "b7b8r", "c7c8b", "d7d8n"][i % 4].into(),
            elapsed_ms: u32::MAX,
        })
        .collect();
    let mut bytes = encode_record(&r).unwrap();
    assert_eq!(decode_record(&bytes).unwrap(), r);
    r.plies.push(r.plies[0].clone());
    assert!(encode_record(&r).is_err());
    bytes.extend_from_within(180..189);
    bytes[178..180].copy_from_slice(&601u16.to_le_bytes());
    assert!(decode_record(&bytes).is_err());
}
