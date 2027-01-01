//! Scenario and adversarial tests against the optimised escrow WASM and the real
//! Transfer contract. Names follow `docs/threat-model.md`, cases A01 to A12.
mod common;
use common::*;
use dusk_core::signatures::bls::Signature;
use rkyv::{Archive, CheckBytes, validation::validators::DefaultValidator};
use sha2::{Digest, Sha256};

/// Drill timing: a match made at height 1 stops accepting a join at 31.
const F: u64 = 31;
/// Joined at height 1, it stops accepting a settlement at 61.
const D: u64 = 61;
const MAX: u64 = MAX_STAKE_LUX;
const OUTCOMES: [Outcome; 4] = [
    Outcome::WhiteWin,
    Outcome::BlackWin,
    Outcome::Draw,
    Outcome::Void,
];
/// Never a player here.
const OUTSIDER: u8 = 4;

fn terms(salt: u8, stake_lux: u64) -> CreateMatch {
    CreateMatch {
        stake_lux,
        ..create(salt)
    }
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
fn signed(mid: Id, outcome: Outcome, game_hash: Id, signature: Signature) -> SettleArgs {
    SettleArgs {
        match_id: mid,
        outcome,
        game_hash,
        signature,
    }
}
impl Chain {
    /// A funded match with its own stake.
    fn fund_at(&mut self, salt: u8, stake: u64) -> Id {
        self.ok(2, "create_match", terms(salt, stake), stake);
        self.ok(3, "join_match", id(2, salt), stake);
        id(2, salt)
    }
    fn verified(&mut self, salt: u8) -> Id {
        let mid = self.fund(salt);
        let args = verify(&self.record(mid), mid);
        self.ok(OUTSIDER, "begin_verification", args, 0);
        mid
    }
    fn settle_args(&mut self, mid: Id, o: Outcome) -> SettleArgs {
        settle(&self.record(mid), mid, o)
    }
    fn verify_args(&mut self, mid: Id) -> VerificationArgs {
        verify(&self.record(mid), mid)
    }
    /// Every write, with arguments that decode. The first five act for the sender.
    fn writes(&mut self, mid: Id) -> Vec<ContractCall> {
        vec![
            call("create_match", create(200)),
            call("join_match", mid),
            call("cancel_match", mid),
            call("claim", mid),
            call("set_paused", true),
            call("begin_verification", self.verify_args(mid)),
            call("settle", self.settle_args(mid, Outcome::Draw)),
            call("expire", mid),
            call("claim_for", (mid, pk(2))),
        ]
    }
}

/// Reports gas in the 1.7.5 lane, so it makes every write succeed at least once.
#[test]
fn gas_and_recovery() {
    let mut c = Chain::new();
    let mid = c.verified(1);
    c.ok(OUTSIDER, "get_status", (), 0);
    c.ok(OUTSIDER, "get_match", mid, 0);
    c.ok(OUTSIDER, "total_locked_lux", (), 0);
    c.ok(OUTSIDER, "derive_match_id", (pk(2), [1u8; 32]), 0);
    c.ok(OUTSIDER, "matches_with_funds", pk(2), 0);
    c.ok(OUTSIDER, "matches_with_funds_page", (pk(2), [0u8; 32]), 0);
    c.resolve(mid, Outcome::Draw);
    c.ok(2, "claim", mid, 0);
    c.ok(OUTSIDER, "claim_for", (mid, pk(3)), 0);
    let second = c.open(2);
    let third = c.open(3);
    c.ok(OWNER, "set_paused", true, 0);
    c.ok(2, "cancel_match", second, 0);
    c.at(F);
    c.ok(OUTSIDER, "expire", third, 0);
    for m in [second, third] {
        c.ok(OUTSIDER, "claim_for", (m, pk(2)), 0);
    }
    assert_eq!(c.locked(), 0);
}

/// The --gas lane filters on gas_and_recovery. Measure both a direct read
/// (recovery client) and the signed transaction path used by the gas table.
#[test]
fn gas_and_recovery_large_state_pages() {
    let mut c = Chain::with_caps(0, 0, INITIAL);
    for n in 0..512u32 {
        let mut args = terms(0, 1);
        args.salt[..4].copy_from_slice(&n.to_le_bytes());
        c.ok(2, "create_match", args, 1);
    }
    let mut ids = c.ids.clone();
    ids.sort_unstable();
    // Black has one hit on each page. An uninvolved player still needs
    // the same cursor on the first page, despite receiving no IDs.
    for index in [249, 511] {
        c.ok(3, "join_match", ids[index], 1);
    }
    assert_eq!(c.status().match_count, 512);
    let cursor = ids[499];
    for (label, player, after, expected, next) in [
        ("dense", 2, [0; 32], &ids[..500], Some(cursor)),
        ("sparse", 3, [0; 32], &ids[249..250], Some(cursor)),
        ("empty", 6, [0; 32], &ids[..0], Some(cursor)),
        ("dense_tail", 2, cursor, &ids[500..], None),
        ("sparse_tail", 3, cursor, &ids[511..], None),
    ] {
        let args = (pk(player), after);
        let name = "matches_with_funds_page";
        let receipt = c
            .session
            .call::<_, FundsPage>(ESC, name, &args, GAS)
            .unwrap();
        assert_eq!(receipt.data.ids, expected);
        assert_eq!(receipt.data.next, next);
        let payer = usize::from(OUTSIDER - 1);
        let before = c.gas[payer];
        c.ok(OUTSIDER, name, args, 0);
        println!(
            "{name} records=512 {label} hits={} read_gas={} tx_gas={}",
            expected.len(),
            receipt.gas_spent,
            c.gas[payer] - before,
        );
    }
    assert_eq!(c.locked(), 514);
}

/// Every field of the record, the event and the reads, at each step of §5.
#[test]
fn lifecycle_records_events_and_reads() {
    for outcome in OUTCOMES {
        let mut c = Chain::new();
        let args = CreateMatch {
            creator_side: Side::Black,
            ..create(1)
        };
        c.at(5);
        c.ok(2, "create_match", args, S);
        assert!(c.events.iter().any(|e| e == "match_created"));
        let mid = id(2, 1);
        let mut want = MatchRecord {
            white: pk(3),
            black: pk(2),
            creator_side: Side::Black,
            state: MatchState::Created,
            resolution: Resolution::Pending,
            stake_lux: S,
            white_lux: 0,
            black_lux: S,
            created_at: 5,
            join_deadline: 35,
            funded_at: 0,
            settlement_deadline: 0,
            verification_at: 0,
            game_hash: [0; 32],
        };
        assert_eq!(c.record(mid), want);
        assert_eq!((c.funds(2), c.funds(3)), (vec![mid], vec![]));

        c.at(9);
        c.ok(3, "join_match", mid, S);
        assert!(c.events.iter().any(|e| e == "match_funded"));
        want.state = MatchState::Funded;
        (want.white_lux, want.funded_at, want.settlement_deadline) = (S, 9, 69);
        assert_eq!(c.record(mid), want);
        assert_eq!(c.funds(3), vec![mid]);

        c.at(12);
        let args = c.verify_args(mid);
        c.ok(OUTSIDER, "begin_verification", args, 0);
        assert!(c.events.iter().any(|e| e == "verification_started"));
        want.state = MatchState::Verification;
        (want.verification_at, want.game_hash) = (12, HASH);
        assert_eq!(c.record(mid), want);

        let held = c.balance(ESC);
        c.resolve(mid, outcome);
        let topic;
        (
            want.state,
            want.resolution,
            want.white_lux,
            want.black_lux,
            topic,
        ) = match outcome {
            Outcome::WhiteWin => (
                MatchState::Settled,
                Resolution::WhiteWin,
                2 * S,
                0,
                "match_settled",
            ),
            Outcome::BlackWin => (
                MatchState::Settled,
                Resolution::BlackWin,
                0,
                2 * S,
                "match_settled",
            ),
            Outcome::Draw => (MatchState::Drawn, Resolution::Draw, S, S, "match_drawn"),
            Outcome::Void => (MatchState::Void, Resolution::Void, S, S, "match_voided"),
        };
        assert!(c.events.iter().any(|e| e == topic));
        assert_eq!(c.record(mid), want);
        assert_eq!((c.balance(ESC), c.locked()), (held, held));

        for i in [2, 3] {
            if c.funds(i) == [mid] {
                c.ok(i, "claim", mid, 0);
                assert!(c.events.iter().any(|e| e == "payout_claimed"));
            }
        }
        (want.state, want.white_lux, want.black_lux) = (MatchState::Claimed, 0, 0);
        assert_eq!(c.record(mid), want);
        assert_eq!((c.funds(2), c.funds(3)), (vec![], vec![]));
        assert_eq!(
            c.status(),
            EscrowStatus {
                chain_id: 2,
                contract_id: ESC,
                referee_pk: pk(REF),
                timing: TIMING,
                paused: false,
                total_locked_lux: 0,
                match_count: 1,
                max_stake_lux: 2_000_000_000,
                max_total_locked_lux: 100_000_000_000,
            }
        );
        assert_eq!(c.get([9; 32]), None);
    }
}

/// No rake, sweep, upgrade or admin payout: the export list is the whole surface.
#[test]
fn exports_are_exactly_the_specified_interface() {
    fn leb(b: &[u8], at: &mut usize) -> usize {
        let (mut n, mut shift) = (0, 0);
        loop {
            let x = b[*at];
            *at += 1;
            n |= usize::from(x & 0x7f) << shift;
            shift += 7;
            if x & 0x80 == 0 {
                return n;
            }
        }
    }
    let (mut at, mut found) = (8, vec![]);
    while at < WASM.len() {
        let section = WASM[at];
        at += 1;
        let size = leb(WASM, &mut at);
        let end = at + size;
        if section == 7 {
            for _ in 0..leb(WASM, &mut at) {
                let n = leb(WASM, &mut at);
                let name = std::str::from_utf8(&WASM[at..at + n]).unwrap();
                at += n;
                let is_function = WASM[at] == 0;
                at += 1;
                leb(WASM, &mut at);
                if is_function {
                    found.push(name);
                }
            }
        }
        at = end;
    }
    found.sort_unstable();
    assert_eq!(
        found,
        [
            "begin_verification",
            "cancel_match",
            "claim",
            "claim_for",
            "create_match",
            "derive_match_id",
            "expire",
            "get_match",
            "get_status",
            "init",
            "join_match",
            "matches_with_funds",
            "matches_with_funds_page",
            "set_paused",
            "settle",
            "total_locked_lux",
        ]
    );
}

// --- A01: terms and init ---

#[test]
fn a01_init_guards() {
    let vm = VM::ephemeral().unwrap();
    let timing = |join, game, hold, margin| Timing {
        join_window_blocks: join,
        max_game_blocks: game,
        verification_hold_blocks: hold,
        outage_margin_blocks: margin,
    };
    for (chain, t, expected) in [
        (1, TIMING, "WrongChain"),
        (3, TIMING, "WrongChain"),
        (2, timing(0, 24, 12, 24), "InvalidTiming"),
        (2, timing(30, 0, 12, 24), "InvalidTiming"),
        (2, timing(30, 24, 0, 24), "InvalidTiming"),
        (2, timing(30, 24, 12, 0), "InvalidTiming"),
        (2, timing(8641, 24, 12, 24), "InvalidTiming"),
        (2, timing(30, 8639, 1, 1), "InvalidTiming"),
        (2, timing(30, u64::MAX, 1, 1), "InvalidTiming"),
        (2, timing(30, 1, 1, u64::MAX), "InvalidTiming"),
    ] {
        let err = deploy(&mut vm.genesis_session(chain), t).err().unwrap();
        assert!(format!("{err:?}").contains(expected), "{t:?}: {err:?}");
    }
    // Exactly 24 hours is allowed for both windows.
    assert!(deploy(&mut vm.genesis_session(2), timing(8640, 8638, 1, 1)).is_ok());
    assert!(deploy_without_args(&mut vm.genesis_session(2)).is_err());
}

#[test]
fn a01_invalid_caps() {
    let vm = VM::ephemeral().unwrap();
    for (stake, total) in [(500 * S, 1_000 * S - 1), (u64::MAX / 2 + 1, 0)] {
        let err = deploy_with_caps(&mut vm.genesis_session(2), TIMING, stake, total)
            .err()
            .unwrap();
        assert!(format!("{err:?}").contains("InvalidCaps"), "{err:?}");
    }
    assert!(
        deploy_with_caps(
            &mut vm.genesis_session(2),
            TIMING,
            u64::MAX / 2,
            u64::MAX - 1
        )
        .is_ok()
    );
}

#[test]
fn uncapped_large_payout_and_arithmetic_guards() {
    let stake = 1_000 * S;
    let initial = 3 * stake;
    let mut c = Chain::with_caps(0, 0, initial);
    let status = c.status();
    assert_eq!((status.max_stake_lux, status.max_total_locked_lux), (0, 0));
    for invalid in [0, u64::MAX / 2 + 1] {
        c.reject(2, "create_match", terms(1, invalid), 0, "StakeOutOfRange");
    }
    let mid = c.fund_at(1, stake);
    assert_eq!(c.locked(), 2 * stake);
    // This pot fits u64 by itself but overflows when added to existing funds.
    c.reject(
        2,
        "create_match",
        terms(2, u64::MAX / 2),
        0,
        "ContractCapExceeded",
    );
    c.resolve(mid, Outcome::WhiteWin);
    assert_eq!(c.record(mid).white_lux, 2 * stake);
    c.ok(2, "claim", mid, 0);
    assert_eq!((c.locked(), c.balance(ESC)), (0, 0));
    assert_eq!(
        (c.principal(2), c.principal(3)),
        (initial + stake, initial - stake)
    );
}

#[test]
fn custom_caps_check_both_seats_and_recheck_at_join() {
    let stake = 500 * S;
    let total = 2_000 * S;
    let mut c = Chain::with_caps(stake, total, total);
    let status = c.status();
    assert_eq!(
        (status.max_stake_lux, status.max_total_locked_lux),
        (stake, total)
    );
    c.reject(
        2,
        "create_match",
        terms(1, stake + 1),
        stake + 1,
        "StakeOutOfRange",
    );
    c.fund_at(1, stake);
    c.ok(2, "create_match", terms(2, stake), stake);
    assert_eq!(c.locked(), 3 * stake);
    c.reject(
        2,
        "create_match",
        terms(3, stake),
        stake,
        "ContractCapExceeded",
    );
    c.fund_at(3, stake / 2);
    assert_eq!(c.locked(), total);
    c.reject(3, "join_match", id(2, 2), stake, "ContractCapExceeded");
    c.resolve(id(2, 3), Outcome::BlackWin);
    c.ok(3, "claim", id(2, 3), 0);
    c.ok(3, "join_match", id(2, 2), stake);
    assert_eq!(c.locked(), total);
}

#[test]
fn either_cap_can_be_disabled_independently() {
    let mut c = Chain::with_caps(0, 6 * S, INITIAL);
    c.fund_at(1, 3 * S);
    c.reject(2, "create_match", terms(2, 1), 1, "ContractCapExceeded");

    let mut c = Chain::with_caps(60 * S, 0, INITIAL);
    c.reject(
        2,
        "create_match",
        terms(1, 60 * S + 1),
        0,
        "StakeOutOfRange",
    );
    c.fund_at(1, 60 * S);
    assert_eq!(c.locked(), 120 * S);
}

#[test]
fn a01_init_cannot_run_again() {
    let mut c = Chain::new();
    let again = call(
        "init",
        InitArgs {
            referee_pk: pk(4),
            timing: TIMING,
            max_stake_lux: MAX_STAKE_LUX,
            max_total_locked_lux: MAX_TOTAL_LOCKED_LUX,
        },
    );
    // Across a contract boundary the VM reports its own refusal as `Unknown`.
    for i in [OWNER, OUTSIDER] {
        c.reject_call(i, again.clone(), 0, "Unknown");
    }
    // Straight from the host it says why. The contract's own guard is never reached.
    let err = c
        .session
        .call_raw(ESC, "init", again.fn_args, GAS)
        .unwrap_err();
    assert!(
        format!("{err:?}").contains("init call not allowed"),
        "{err:?}"
    );
    assert_eq!(c.status().referee_pk, pk(REF));
}

#[test]
fn a01_match_terms() {
    let mut c = Chain::new();
    for creator_side in [Side::White, Side::Black] {
        let args = CreateMatch {
            opponent: pk(2),
            creator_side,
            ..create(1)
        };
        c.reject(2, "create_match", args, S, "SelfMatch");
    }
    let mid = c.open(1);
    c.reject(2, "create_match", create(1), S, "MatchExists");
    // Different terms can't take over a used salt.
    let args = CreateMatch {
        opponent: pk(4),
        creator_side: Side::Black,
        ..terms(1, MAX)
    };
    c.reject(2, "create_match", args, MAX, "MatchExists");
    // The same salt from another creator is another match.
    c.ok(
        6,
        "create_match",
        CreateMatch {
            opponent: pk(2),
            ..create(1)
        },
        S,
    );
    assert_ne!(id(6, 1), mid);
    assert_eq!(c.record(id(6, 1)).white, pk(6));
    // A closed, fully paid match keeps its ID forever.
    c.ok(2, "cancel_match", mid, 0);
    c.reject(2, "create_match", create(1), S, "MatchExists");
    c.ok(2, "claim", mid, 0);
    assert_eq!(c.record(mid).state, MatchState::Claimed);
    c.reject(2, "create_match", create(1), S, "MatchExists");
}

/// The contract doesn't validate the opponent's curve point: that costs about 21M
/// gas (spec §1). This pins what happens instead. The seat can't be filled, and the
/// creator gets the exact stake back.
#[test]
fn a01_invalid_opponent_key_only_strands_the_seat() {
    let mut c = Chain::new();
    let opponent = PublicKey::default();
    assert!(!opponent.is_valid());
    c.ok(
        2,
        "create_match",
        CreateMatch {
            opponent,
            ..create(1)
        },
        S,
    );
    let mid = id(2, 1);
    for i in 1..=6 {
        c.reject(i, "join_match", mid, S, "NotOpponent");
    }
    c.ok(2, "cancel_match", mid, 0);
    c.reject(4, "claim_for", (mid, opponent), 0, "NothingToClaim");
    c.ok(2, "claim", mid, 0);
    assert_eq!((c.principal(2), c.locked()), (INITIAL, 0));
}

#[test]
fn a01_unknown_match() {
    let mut c = Chain::new();
    let known = c.fund(1);
    let mid = [7; 32];
    let v = VerificationArgs {
        match_id: mid,
        ..c.verify_args(known)
    };
    let s = SettleArgs {
        match_id: mid,
        ..c.settle_args(known, Outcome::Draw)
    };
    c.reject(3, "join_match", mid, S, "UnknownMatch");
    for name in ["cancel_match", "expire", "claim"] {
        c.reject(2, name, mid, 0, "UnknownMatch");
    }
    c.reject(2, "begin_verification", v, 0, "UnknownMatch");
    c.reject(2, "settle", s, 0, "UnknownMatch");
    c.reject(2, "claim_for", (mid, pk(2)), 0, "UnknownMatch");
}

#[test]
fn a01_deadline_overflow() {
    // u64::MAX - 40 leaves room for the join window (30) but not settlement (60).
    let mut c = Chain::new();
    c.at(u64::MAX - 40);
    let mid = c.open(1);
    c.reject(3, "join_match", mid, S, "Overflow");
    c.at(u64::MAX - 30);
    c.ok(2, "create_match", create(2), S);
    assert_eq!(c.record(id(2, 2)).join_deadline, u64::MAX);
    c.at(u64::MAX - 29);
    c.reject(2, "create_match", create(3), S, "Overflow");
    c.ok(2, "cancel_match", mid, 0);
    c.ok(2, "claim", mid, 0);
}

// --- A02: origin and call stack ---

#[test]
fn a02_direct_host_writes_are_rejected() {
    let mut c = Chain::new();
    let mid = c.fund(1);
    for input in c.writes(mid) {
        let before = c.snapshot();
        let err = c
            .session
            .call_raw(ESC, &input.fn_name, input.fn_args, GAS)
            .unwrap_err();
        assert!(
            format!("{err:?}").contains("DirectCallOnly"),
            "{}: {err:?}",
            input.fn_name
        );
        assert_eq!(c.snapshot(), before);
    }
}

/// True when the contract would decode `bytes` as `T`, so ABI validation can't be
/// what rejects the call.
fn decodes<T: Archive>(bytes: &[u8]) -> bool
where
    T::Archived: for<'a> CheckBytes<DefaultValidator<'a>>,
{
    let mut aligned = rkyv::AlignedVec::new();
    aligned.extend_from_slice(bytes);
    rkyv::check_archived_root::<T>(&aligned).is_ok()
}

/// Transfer → Alice → Transfer → escrow. The immediate caller is Transfer, exactly as
/// for a wallet call, so only the depth check stops it (control M1).
#[test]
fn a02_nested_transfer_callback_is_rejected() {
    // What Transfer hands the receiver. `rkyv` reads the argument from its end.
    let envelope = |value, data| {
        rkyv::to_bytes::<_, 1024>(&ReceiveFromContract {
            contract: ALICE,
            value,
            data,
        })
        .unwrap()
    };
    let checks: [(&str, fn(&[u8]) -> bool); 9] = [
        ("create_match", decodes::<CreateMatch>),
        ("join_match", decodes::<Id>),
        ("cancel_match", decodes::<Id>),
        ("claim", decodes::<Id>),
        ("set_paused", decodes::<bool>),
        ("begin_verification", decodes::<VerificationArgs>),
        ("settle", decodes::<SettleArgs>),
        ("expire", decodes::<Id>),
        ("claim_for", decodes::<(Id, PublicKey)>),
    ];
    let mut c = Chain::new();
    let mid = c.fund(1);
    for (name, valid) in checks {
        // 472 bytes make the envelope's data pointer end in 0x00, a valid `Side`.
        let data = vec![1; 472];
        assert!(valid(&envelope(1, data.clone())), "{name} must decode");
        c.reject_call(OWNER, nested(name, 1, data), 0, "DirectCallOnly");
    }
    // The envelope decodes as `false`, so without the depth check this would be a
    // fully valid unpause, signed by the owner who called a hostile contract.
    c.ok(OWNER, "set_paused", true, 0);
    let data = vec![0; 512];
    let archived = envelope(S, data.clone());
    assert!(!rkyv::check_archived_root::<bool>(&archived).unwrap());
    c.reject_call(OWNER, nested("set_paused", S, data), 0, "DirectCallOnly");
    assert!(c.status().paused);
    // The callback route itself works: a no-argument read accepts it.
    c.run(OWNER, nested("get_status", 1, vec![]), 0).unwrap();
    assert_eq!(c.record(mid).state, MatchState::Funded);
}

/// Transfer → Forwarder → escrow, with real arguments that succeed when sent directly.
#[test]
fn a02_forwarded_calls_are_rejected() {
    let mut c = Chain::new();
    let funded = c.fund(1);
    let open = c.open(2);
    let done = c.fund(3);
    c.resolve(done, Outcome::Draw);
    let late = c.open(4);
    c.at(F);
    let v = c.verify_args(funded);
    let s = c.settle_args(funded, Outcome::WhiteWin);
    // (signer, call, deposit when direct)
    for (i, input, deposit) in [
        (OWNER, call("set_paused", true), 0),
        (OWNER, call("set_paused", false), 0),
        (2, call("create_match", create(5)), S),
        (3, call("join_match", id(2, 5)), S),
        (2, call("cancel_match", open), 0),
        (OUTSIDER, call("begin_verification", v), 0),
        (OUTSIDER, call("settle", s), 0),
        (OUTSIDER, call("expire", late), 0),
        (2, call("claim", done), 0),
        (OUTSIDER, call("claim_for", (done, pk(3))), 0),
    ] {
        c.reject_call(i, forwarded(&input), 0, "DirectCallOnly");
        // A deposit attached to another contract's call can't be spent here either.
        c.reject_call(i, forwarded(&input), S, "DirectCallOnly");
        let name = input.fn_name.clone();
        c.run(i, input, deposit)
            .unwrap_or_else(|e| panic!("{name} directly: {e}"));
    }
    // Reads stay open to other contracts (spec §14).
    let read = c
        .run(4, forwarded(&call("total_locked_lux", ())), 0)
        .unwrap();
    assert_eq!(read, c.locked().to_le_bytes());
}

/// Player and owner actions need a public sender. Everything else works without one.
#[test]
fn a02_missing_or_shielded_sender() {
    for shielded in [false, true] {
        let mut c = Chain::new();
        let open = c.open(1);
        let done = c.fund(2);
        c.resolve(done, Outcome::Draw);
        let funded = c.fund(3);
        // Without the flag `execute` leaves the metadata alone: absent at first.
        c.config.with_public_sender = false;
        let code = if shielded {
            // What `execute` installs for a Phoenix transaction.
            c.session
                .set_meta(Metadata::PUBLIC_SENDER, None::<PublicKey>)
                .unwrap();
            "PublicAccountOnly"
        } else {
            "moonlight sender metadata"
        };
        c.reject(2, "create_match", create(9), S, code);
        c.reject(3, "join_match", open, S, code);
        c.reject(2, "cancel_match", open, 0, code);
        c.reject(2, "claim", done, 0, code);
        c.reject(OWNER, "set_paused", true, 0, code);

        let args = c.verify_args(funded);
        c.ok(6, "begin_verification", args, 0);
        c.resolve(funded, Outcome::WhiteWin);
        for (m, p) in [(done, 2), (done, 3), (funded, 2)] {
            c.ok(6, "claim_for", (m, pk(p)), 0);
        }
        c.at(F);
        if shielded {
            c.session
                .set_meta(Metadata::PUBLIC_SENDER, None::<PublicKey>)
                .unwrap();
        }
        c.ok(6, "expire", open, 0);
        c.ok(6, "claim_for", (open, pk(2)), 0);
        assert_eq!(c.locked(), 0);
        assert_eq!((c.principal(2), c.principal(3)), (INITIAL + S, INITIAL - S));
    }
}

#[test]
fn a02_wrong_account() {
    for creator_side in [Side::White, Side::Black] {
        let mut c = Chain::new();
        let args = CreateMatch {
            creator_side,
            ..create(1)
        };
        c.ok(2, "create_match", args, S);
        let mid = id(2, 1);
        for i in [OWNER, 2, OUTSIDER, REF, 6] {
            c.reject(i, "join_match", mid, S, "NotOpponent");
        }
        for i in [OWNER, 3, OUTSIDER, REF, 6] {
            c.reject(i, "cancel_match", mid, 0, "NotCreator");
        }
        for i in 2..=6 {
            c.reject(i, "set_paused", true, 0, "NotOwner");
        }
        c.ok(3, "join_match", mid, S);
    }
}

// --- A03: deposits and stake bounds ---

#[test]
fn a03_stake_bounds() {
    let mut c = Chain::new();
    c.reject(2, "create_match", terms(1, 0), 0, "StakeOutOfRange");
    c.reject(
        2,
        "create_match",
        terms(1, MAX + 1),
        MAX + 1,
        "StakeOutOfRange",
    );
    c.reject(2, "create_match", terms(1, u64::MAX), S, "StakeOutOfRange");
    for (salt, stake) in [(1, 1), (2, DEFAULT_STAKE_LUX), (3, MAX)] {
        let mid = c.fund_at(salt, stake);
        assert_eq!(
            (c.record(mid).white_lux, c.record(mid).black_lux),
            (stake, stake)
        );
    }
    assert_eq!(c.locked(), 2 * (1 + S + MAX));
}

#[test]
fn a03_deposit_must_equal_the_stake() {
    // With and without unsolicited DUSK that could have covered a short deposit.
    for surplus in [0, 3 * S] {
        let mut c = Chain::new();
        if surplus > 0 {
            c.run(OUTSIDER, nested("get_status", surplus, vec![]), 0)
                .unwrap();
        }
        for (salt, stake) in [(1, DEFAULT_STAKE_LUX), (2, MAX)] {
            let mid = id(2, salt);
            for joining in [false, true] {
                let (i, input) = if joining {
                    (3, call("join_match", mid))
                } else {
                    (2, call("create_match", terms(salt, stake)))
                };
                for wrong in [0, 1, stake - 1, stake + 1, 2 * stake] {
                    c.reject_call(i, input.clone(), wrong, "DepositRejected");
                }
                // An ordinary transfer of the right amount isn't a deposit.
                c.value = stake;
                c.reject_call(i, input.clone(), 0, "DepositRejected");
                c.value = 0;
                assert_eq!(c.get(mid).is_some(), joining);
                c.run(i, input, stake).unwrap();
            }
            assert_eq!(c.record(mid).state, MatchState::Funded);
        }
        assert_eq!(c.locked(), 2 * (S + MAX));
        assert_eq!(c.balance(ESC), c.locked() + surplus);
    }
}

// --- A04: one seat, one deposit ---

#[test]
fn a04_seats_fill_once() {
    let mut c = Chain::new();
    let mid = c.open(1);
    let early = c.settle_args(mid, Outcome::WhiteWin);
    let v = c.verify_args(mid);
    c.reject(OUTSIDER, "settle", early, 0, "WrongState");
    c.reject(OUTSIDER, "begin_verification", v, 0, "WrongState");
    c.ok(3, "join_match", mid, S);
    // Same block, then later, then by the creator.
    c.reject(3, "join_match", mid, S, "WrongState");
    c.at(2);
    c.reject(3, "join_match", mid, S, "WrongState");
    c.reject(2, "join_match", mid, S, "WrongState");
    c.reject(2, "cancel_match", mid, 0, "WrongState");
    assert_eq!(c.locked(), 2 * S);
}

#[test]
fn a04_unjoined_match_returns_the_stake() {
    // The creator changes their mind.
    let mut c = Chain::new();
    let mid = c.open(1);
    assert_eq!(c.principal(2), INITIAL - S);
    c.ok(2, "cancel_match", mid, 0);
    assert_eq!(c.record(mid).state, MatchState::Void);
    assert_eq!(c.record(mid).resolution, Resolution::Cancelled);
    c.reject(3, "join_match", mid, S, "WrongState");
    c.reject(2, "cancel_match", mid, 0, "WrongState");
    c.reject(3, "claim", mid, 0, "NothingToClaim");
    c.ok(2, "claim", mid, 0);
    assert_eq!((c.principal(2), c.locked()), (INITIAL, 0));

    // The creator is gone. A stranger does everything and gains nothing.
    let mut c = Chain::new();
    let mid = c.open(1);
    c.at(F);
    c.ok(OUTSIDER, "expire", mid, 0);
    c.reject(OUTSIDER, "claim_for", (mid, pk(OUTSIDER)), 0, "NotPlayer");
    c.reject(OUTSIDER, "claim_for", (mid, pk(3)), 0, "NothingToClaim");
    c.ok(OUTSIDER, "claim_for", (mid, pk(2)), 0);
    assert_eq!((c.principal(2), c.principal(OUTSIDER)), (INITIAL, INITIAL));
    assert_eq!(c.locked(), 0);
}

/// A cancel is allowed after the join window too, until someone expires the match.
#[test]
fn a04_late_cancel_and_expire_exclude_each_other() {
    let mut c = Chain::new();
    let (first, second) = (c.open(1), c.open(2));
    c.at(F + 1);
    c.ok(2, "cancel_match", first, 0);
    c.reject(OUTSIDER, "expire", first, 0, "WrongState");
    c.ok(OUTSIDER, "expire", second, 0);
    c.reject(2, "cancel_match", second, 0, "WrongState");
}

// --- A05: the 100 DUSK cap ---

#[test]
fn a05_cap_is_exact_and_only_claims_free_it() {
    for (matches, stake) in [(25, MAX), (50, S)] {
        let mut c = Chain::new();
        let ids: Vec<_> = (1..=matches).map(|n| c.fund_at(n, stake)).collect();
        assert_eq!(c.locked(), 100_000_000_000);
        c.reject(2, "create_match", terms(60, 1), 1, "ContractCapExceeded");

        // Settled but unpaid money still counts.
        c.resolve(ids[0], Outcome::WhiteWin);
        c.resolve(ids[1], Outcome::Draw);
        assert_eq!(c.locked(), 100_000_000_000);
        c.reject(2, "create_match", terms(60, 1), 1, "ContractCapExceeded");

        // Half a draw frees one stake, not a LUX more.
        c.ok(3, "claim", ids[1], 0);
        assert_eq!(c.locked(), 100_000_000_000 - stake);
        c.reject(
            2,
            "create_match",
            terms(60, stake / 2 + 1),
            stake / 2 + 1,
            "ContractCapExceeded",
        );
        c.ok(2, "create_match", terms(60, stake / 2), stake / 2);
        // Capacity for the second seat was checked but not reserved.
        c.fund_at(51, stake / 4);
        assert_eq!(c.locked(), MAX_TOTAL_LOCKED_LUX);
        c.reject(3, "join_match", id(2, 60), stake / 2, "ContractCapExceeded");

        // The winner's pot frees both seats.
        c.ok(OUTSIDER, "claim_for", (ids[0], pk(2)), 0);
        assert_eq!(c.locked(), MAX_TOTAL_LOCKED_LUX - 2 * stake);
        c.ok(3, "join_match", id(2, 60), stake / 2);
        c.fund_at(52, 3 * stake / 4);
        assert_eq!(c.locked(), MAX_TOTAL_LOCKED_LUX);
    }
}

#[test]
fn a05_cap_headroom_to_the_lux() {
    let mut c = Chain::new();
    for n in 1..=24 {
        c.fund_at(n, MAX);
    }
    c.fund_at(25, MAX - 1); // 2 LUX left
    c.reject(2, "create_match", terms(26, 2), 2, "ContractCapExceeded");
    let mid = c.fund_at(26, 1);
    assert_eq!(c.locked(), MAX_TOTAL_LOCKED_LUX);
    c.reject(2, "create_match", terms(27, 1), 1, "ContractCapExceeded");
    c.resolve(mid, Outcome::BlackWin);
    c.ok(3, "claim", mid, 0);
    c.fund_at(27, 1);
}

// --- A06: unused deposits and surplus ---

#[test]
fn a06_unused_deposit_comes_back() {
    let mut c = Chain::new();
    let (funded, open, late) = (c.fund(1), c.open(2), c.open(3));
    let v = c.verify_args(funded);
    let s = c.settle_args(funded, Outcome::Draw);
    c.at(F);
    let (locked, sender) = (c.locked(), c.principal(6));
    c.ok(6, "begin_verification", v, 7 * S);
    c.ok(6, "settle", s, 7 * S);
    c.ok(6, "expire", late, 7 * S);
    c.ok(OWNER, "set_paused", true, 7 * S);
    c.ok(2, "cancel_match", open, 7 * S);
    assert_eq!((c.locked(), c.balance(ESC)), (locked, locked));
    assert_eq!((c.principal(6), c.principal(OWNER)), (sender, INITIAL));
    c.ok(2, "claim", funded, 7 * S);
    c.ok(6, "claim_for", (funded, pk(3)), 7 * S);
    c.ok(2, "claim", open, S); // equal to the slot it empties
    c.ok(2, "claim", late, 1);
    assert_eq!((c.locked(), c.balance(ESC)), (0, 0));
    for i in 1..=6 {
        assert_eq!(c.principal(i), INITIAL);
    }
}

#[test]
fn a06_surplus_is_inert() {
    // The same calls with and without 3 DUSK nobody asked for.
    let [plain, surplus] = [0, 3 * S].map(|surplus| {
        let mut c = Chain::new();
        if surplus > 0 {
            c.run(OUTSIDER, nested("get_status", surplus, vec![]), 0)
                .unwrap();
            assert_eq!((c.balance(ESC), c.locked()), (surplus, 0));
            // Pushed DUSK creates no claim.
            for i in 1..=6 {
                assert!(c.funds(i).is_empty());
            }
        }
        for n in 1..=25 {
            c.fund_at(n, MAX);
        }
        c.reject(2, "create_match", terms(26, 1), 1, "ContractCapExceeded");
        for (n, o) in OUTCOMES.into_iter().enumerate() {
            c.resolve(id(2, n as u8 + 1), o);
        }
        c.at(D);
        for n in 5..=25 {
            c.ok(OUTSIDER, "expire", id(2, n), 0);
        }
        for n in 1..=25 {
            for i in [2, 3] {
                if c.funds(i).contains(&id(2, n)) {
                    c.ok(i, "claim", id(2, n), 0);
                }
            }
        }
        assert_eq!((c.balance(ESC), c.locked()), (surplus, 0));
        let (status, _, records, players) = c.snapshot();
        (status, records, players)
    });
    assert_eq!(plain, surplus);
}

// --- A07 and A08: attestations ---

#[test]
fn a07_golden_vector_in_the_vm() {
    let mut c = Chain::new();
    // Match ID, derived by the contract.
    let derived: Id = c
        .session
        .call(ESC, "derive_match_id", &(pk(2), [0x33u8; 32]), GAS)
        .unwrap()
        .data;
    assert_eq!(
        hex(&derived),
        "09f0af4f03b7558bb41bab053cc5c3bd3043af7846d55612b7fc8e6da8752620"
    );
    assert_eq!(derived, id(2, 0x33));

    // Match IDs are hashes, so no real match can have the vector's 0x11 × 32. The same
    // VM query the contract uses checks those exact bytes instead.
    let f = AttestationFields {
        chain_id: 2,
        contract_id: &ESC,
        match_id: &[0x11; 32],
        white: &pk(2),
        black: &pk(3),
        stake_per_player: 1_000_000_000,
        game_hash: &[0x22; 32],
    };
    for (msg, digest, signature) in [
        (
            f.settle_message(Outcome::WhiteWin),
            "64eac112ca30b391080d2a4cc7272a113e5cdb93ac91941a37ea18b94fcf3dd3",
            "825b1445e657565d08531ef89187ab22cc34c264139f5b5ed237f5c2124908391b49f2be1c32371a7ac1528e5d1dd201",
        ),
        (
            f.verification_message(),
            "3456f24c6d31f48daef784b74bea1568e3e5d9a0355be756e11296e7b865b67c",
            "816beb864fb613d8a28898b02814afb293c3d6a9bc6856627392ce427a8cac52ef6af8b798e8e2d1cc30915717bf2548",
        ),
    ] {
        assert_eq!(msg.len(), ATTESTATION_LEN);
        assert_eq!(hex(&Sha256::digest(&msg)), digest);
        let sig = sk(REF).sign(&msg);
        assert_eq!(hex(&sig.to_bytes()), signature);
        let mut check = |msg: Vec<u8>, key, sig| {
            c.run(4, query("verify_bls", (msg, key, sig)), 0).unwrap() == [1]
        };
        assert!(check(msg.clone(), pk(REF), sig));
        assert!(!check(msg.clone(), pk(REF), sk(REF).sign_insecure(&msg)));
        assert!(!check(msg.clone(), pk(4), sig));
        // One byte from each field of §8 in the VM, and all 317 with the same library.
        let flipped = |at: usize| {
            let mut bad = msg.clone();
            bad[at] ^= 1;
            bad
        };
        for at in [0, 19, 20, 52, 84, 180, 276, 284, 285, 316] {
            assert!(!check(flipped(at), pk(REF), sig), "byte {at}");
        }
        let referee = pk(REF);
        assert!(referee.verify(&sig, &msg).is_ok());
        for at in 0..msg.len() {
            assert!(referee.verify(&sig, &flipped(at)).is_err(), "byte {at}");
        }
    }
}

/// Signatures over a message that differs from the match in one respect.
fn bad_signatures(
    m: &MatchRecord,
    mid: Id,
    message: fn(&AttestationFields) -> Vec<u8>,
) -> Vec<(&'static str, Signature)> {
    let f = || fields(m, &mid);
    let referee = |f: AttestationFields| sk(REF).sign(&message(&f));
    let (other_match, other_hash) = ([0x11; 32], [0x23; 32]);
    vec![
        ("V1", sk(REF).sign_insecure(&message(&f()))),
        ("player's key", sk(2).sign(&message(&f()))),
        ("owner's key", sk(OWNER).sign(&message(&f()))),
        ("identity", Signature::default()),
        ("chain", referee(AttestationFields { chain_id: 1, ..f() })),
        (
            "contract",
            referee(AttestationFields {
                contract_id: &ALICE,
                ..f()
            }),
        ),
        (
            "match",
            referee(AttestationFields {
                match_id: &other_match,
                ..f()
            }),
        ),
        (
            "swapped seats",
            referee(AttestationFields {
                white: &m.black,
                black: &m.white,
                ..f()
            }),
        ),
        (
            "white",
            referee(AttestationFields {
                white: &pk(4),
                ..f()
            }),
        ),
        (
            "black",
            referee(AttestationFields {
                black: &pk(4),
                ..f()
            }),
        ),
        (
            "stake",
            referee(AttestationFields {
                stake_per_player: m.stake_lux + 1,
                ..f()
            }),
        ),
        (
            "game hash",
            referee(AttestationFields {
                game_hash: &other_hash,
                ..f()
            }),
        ),
    ]
}

#[test]
fn a07_bad_attestations() {
    let mut c = Chain::new();
    let mid = c.fund(1);
    let m = c.record(mid);
    let settle_sigs = bad_signatures(&m, mid, |f| f.settle_message(Outcome::WhiteWin));
    let verify_sigs = bad_signatures(&m, mid, |f| f.verification_message());

    for (what, signature) in verify_sigs {
        println!("verify: {what}");
        let args = VerificationArgs {
            signature,
            ..verify(&m, mid)
        };
        c.reject(4, "begin_verification", args, 0, "BadAttestation");
    }
    // The other domain's signature, both ways.
    let args = VerificationArgs {
        signature: settle(&m, mid, Outcome::WhiteWin).signature,
        ..verify(&m, mid)
    };
    c.reject(4, "begin_verification", args, 0, "BadAttestation");
    for o in OUTCOMES {
        let args = signed(mid, o, HASH, verify(&m, mid).signature);
        c.reject(4, "settle", args, 0, "BadAttestation");
    }
    // Settling is checked from both states it is allowed in.
    for verified in [false, true] {
        if verified {
            c.ok(4, "begin_verification", verify(&m, mid), 0);
        }
        for (what, signature) in &settle_sigs {
            println!("settle: {what}");
            let args = signed(mid, Outcome::WhiteWin, HASH, *signature);
            c.reject(4, "settle", args, 0, "BadAttestation");
        }
        for given in OUTCOMES {
            for claimed in OUTCOMES.into_iter().filter(|o| *o != given) {
                let args = signed(mid, claimed, HASH, settle(&m, mid, given).signature);
                c.reject(4, "settle", args, 0, "BadAttestation");
            }
        }
    }
    c.resolve(mid, Outcome::WhiteWin);
}

/// Arguments that aren't a `SettleArgs` at all never reach the contract's logic.
#[test]
fn a07_malformed_arguments() {
    let mut c = Chain::new();
    let mid = c.fund(1);
    let good = call("settle", c.settle_args(mid, Outcome::WhiteWin)).fn_args;
    let black = call(
        "settle",
        SettleArgs {
            outcome: Outcome::BlackWin,
            ..c.settle_args(mid, Outcome::WhiteWin)
        },
    )
    .fn_args;
    let differs: Vec<_> = (0..good.len()).filter(|i| good[*i] != black[*i]).collect();
    let [outcome] = differs[..] else {
        panic!("one byte holds the outcome, got {differs:?}")
    };
    let raw = |args: Vec<u8>| ContractCall::new(ESC, "settle").with_raw_args(args);
    // Archived outcomes count from 0, so 4 is the first invalid one.
    assert_eq!((good[outcome], black[outcome]), (0, 1));
    for byte in [4, 5, 255] {
        let mut args = good.clone();
        args[outcome] = byte;
        c.reject_call(4, raw(args), 0, "InvalidTag");
    }
    for n in [0, 1, good.len() / 2, good.len() - 8] {
        assert!(c.run(4, raw(good[..n].to_vec()), 0).is_err(), "{n} bytes");
    }
    // A point that isn't on the curve decodes, and then fails the check.
    let sig = rkyv::to_bytes::<_, 256>(&settle(&c.record(mid), mid, Outcome::WhiteWin).signature)
        .unwrap();
    let at = good
        .windows(48)
        .position(|w| w == &sig[..48])
        .expect("signature bytes");
    let mut args = good.clone();
    args[at] ^= 1;
    c.reject_call(4, raw(args), 0, "BadAttestation");
    assert_eq!(c.record(mid).state, MatchState::Funded);
    c.run(4, raw(good), 0).unwrap();
}

#[test]
fn a07_verification_commits_the_game() {
    let mut c = Chain::new();
    let mid = c.verified(1);
    let m = c.record(mid);
    let game_hash = [0x23; 32];
    let f = AttestationFields {
        game_hash: &game_hash,
        ..fields(&m, &mid)
    };
    // Properly signed, for another game record.
    let args = signed(
        mid,
        Outcome::WhiteWin,
        game_hash,
        sk(REF).sign(&f.settle_message(Outcome::WhiteWin)),
    );
    c.reject(4, "settle", args, 0, "GameHashMismatch");
    let again = verify(&m, mid);
    c.reject(4, "begin_verification", again, 0, "WrongState");
    let other = VerificationArgs {
        match_id: mid,
        game_hash,
        signature: sk(REF).sign(&f.verification_message()),
    };
    c.reject(4, "begin_verification", other, 0, "WrongState");
    c.resolve(mid, Outcome::WhiteWin);

    // Without a commitment the same decision is fine.
    let mut c = Chain::new();
    c.fund(1);
    c.ok(4, "settle", args, 0);
    assert_eq!(c.record(mid).game_hash, game_hash);
}

#[test]
fn a08_decisions_are_single_use() {
    let mut c = Chain::new();
    // Identical terms. Only the match ID differs (control M2).
    let (first, second) = (c.fund(1), c.fund(2));
    let used = c.settle_args(first, Outcome::WhiteWin);
    let v = c.verify_args(first);
    let moved = VerificationArgs {
        match_id: second,
        ..v
    };
    c.reject(4, "begin_verification", moved, 0, "BadAttestation");
    let moved = SettleArgs {
        match_id: second,
        ..used
    };
    c.reject(4, "settle", moved, 0, "BadAttestation");
    c.ok(4, "settle", used, 0);
    c.reject(4, "settle", moved, 0, "BadAttestation");
    // A second or conflicting decision, before and after the payout.
    for paid in [false, true] {
        if paid {
            c.ok(2, "claim", first, 0);
        }
        c.reject(4, "settle", used, 0, "WrongState");
        for o in OUTCOMES {
            let args = c.settle_args(first, o);
            c.reject(4, "settle", args, 0, "WrongState");
        }
        c.reject(4, "begin_verification", v, 0, "WrongState");
        c.at(D);
        c.reject(4, "expire", first, 0, "WrongState");
    }
    assert_eq!(c.record(second).state, MatchState::Funded);
    // A rematch with seats swapped is a new match with its own decision.
    let mut c = Chain::new();
    c.fund(1);
    let args = CreateMatch {
        opponent: pk(2),
        ..create(1)
    };
    c.ok(3, "create_match", args, S);
    c.ok(2, "join_match", id(3, 1), S);
    let moved = SettleArgs {
        match_id: id(3, 1),
        ..used
    };
    c.reject(4, "settle", moved, 0, "BadAttestation");
    c.resolve(id(3, 1), Outcome::WhiteWin);
    assert_eq!(c.record(id(3, 1)).white_lux, 2 * S);
}

// --- A09: half-open deadlines ---

#[test]
fn a09_join_deadline() {
    for h in [F - 1, F, F + 1] {
        let fresh = || {
            let mut c = Chain::new();
            let mid = c.open(1);
            assert_eq!(c.record(mid).join_deadline, F);
            c.at(h);
            (c, mid)
        };
        let (mut c, mid) = fresh();
        if h < F {
            c.reject(OUTSIDER, "expire", mid, 0, "NotExpired");
            c.ok(3, "join_match", mid, S);
            assert_eq!(c.record(mid).settlement_deadline, h + 60);
            continue;
        }
        // Both orders at the same height.
        c.reject(3, "join_match", mid, S, "JoinClosed");
        c.ok(OUTSIDER, "expire", mid, 0);
        let (mut c, mid) = fresh();
        c.ok(OUTSIDER, "expire", mid, 0);
        assert_eq!(c.record(mid).resolution, Resolution::Expired);
        c.reject(3, "join_match", mid, S, "WrongState");
        c.reject(OUTSIDER, "expire", mid, 0, "WrongState");
        c.ok(2, "claim", mid, 0);
        c.reject(OUTSIDER, "expire", mid, 0, "WrongState");
    }
}

#[test]
fn a09_settlement_deadline() {
    for h in [D - 1, D, D + 1] {
        for verified in [false, true] {
            for paused in [false, true] {
                let fresh = || {
                    let mut c = Chain::new();
                    let mid = c.fund(1);
                    assert_eq!(c.record(mid).settlement_deadline, D);
                    if verified {
                        // Late in the window, to show the hold extends nothing (control M3
                        // needs the exact boundary below).
                        c.at(D - 1);
                        let args = c.verify_args(mid);
                        c.ok(4, "begin_verification", args, 0);
                        assert_eq!(c.record(mid).verification_at, D - 1);
                        assert_eq!(c.record(mid).settlement_deadline, D);
                    }
                    if paused {
                        c.ok(OWNER, "set_paused", true, 0);
                    }
                    c.at(h);
                    let args = c.settle_args(mid, Outcome::WhiteWin);
                    (c, mid, args)
                };
                let (mut c, mid, args) = fresh();
                if h < D {
                    c.reject(OUTSIDER, "expire", mid, 0, "NotExpired");
                    c.ok(OUTSIDER, "settle", args, 0);
                    c.reject(OUTSIDER, "expire", mid, 0, "WrongState");
                    continue;
                }
                c.reject(OUTSIDER, "settle", args, 0, "SettlementClosed");
                if !verified {
                    let v = c.verify_args(mid);
                    c.reject(OUTSIDER, "begin_verification", v, 0, "SettlementClosed");
                }
                c.ok(OUTSIDER, "expire", mid, 0);
                let (mut c, mid, args) = fresh();
                c.ok(OUTSIDER, "expire", mid, 0);
                c.reject(OUTSIDER, "settle", args, 0, "WrongState");
                c.reject(OUTSIDER, "expire", mid, 0, "WrongState");
                for i in [3, 2] {
                    c.ok(OUTSIDER, "claim_for", (mid, pk(i)), 0);
                    assert_eq!(c.principal(i), INITIAL);
                }
                assert_eq!(c.locked(), 0);
            }
        }
    }
}

// --- A10: pull claims ---

#[test]
fn a10_no_claim_before_a_result() {
    let mut c = Chain::new();
    let (open, funded, verified) = (c.open(1), c.fund(2), c.verified(3));
    for mid in [open, funded, verified] {
        for i in [2, 3, OUTSIDER] {
            c.reject(i, "claim", mid, 0, "NotClaimable");
            c.reject(OUTSIDER, "claim_for", (mid, pk(i)), 0, "NotClaimable");
        }
    }
}

#[test]
fn a10_winner_takes_both_stakes() {
    for (outcome, winner, loser) in [(Outcome::WhiteWin, 2, 3), (Outcome::BlackWin, 3, 2)] {
        for pushed in [false, true] {
            let mut c = Chain::new();
            let mid = c.fund(1);
            c.resolve(mid, outcome);
            c.reject(loser, "claim", mid, 0, "NothingToClaim");
            c.reject(OUTSIDER, "claim_for", (mid, pk(loser)), 0, "NothingToClaim");
            for i in [OWNER, REF, OUTSIDER] {
                c.reject(i, "claim", mid, 0, "NotPlayer");
                c.reject(i, "claim_for", (mid, pk(i)), 0, "NotPlayer");
            }
            if pushed {
                // Even the loser can only pay the winner.
                c.ok(loser, "claim_for", (mid, pk(winner)), 0);
            } else {
                c.ok(winner, "claim", mid, 0);
            }
            assert_eq!(c.principal(winner), INITIAL + S);
            assert_eq!(c.principal(loser), INITIAL - S);
            assert_eq!(c.principal(OUTSIDER), INITIAL);
            assert_eq!(c.record(mid).state, MatchState::Claimed);
            c.reject(winner, "claim", mid, 0, "NotClaimable");
            c.reject(OUTSIDER, "claim_for", (mid, pk(winner)), 0, "NotClaimable");
        }
    }
}

#[test]
fn a10_refunds_pay_each_player_once() {
    for outcome in [Some(Outcome::Draw), Some(Outcome::Void), None] {
        for [first, second] in [[2, 3], [3, 2]] {
            let mut c = Chain::new();
            // Another match keeps money in the contract that a double claim could take.
            let (mid, other) = (c.fund(1), c.fund(2));
            match outcome {
                Some(o) => c.resolve(mid, o),
                None => {
                    c.at(D);
                    c.ok(OUTSIDER, "expire", mid, 0);
                }
            }
            let open = c.record(mid).state;
            c.reject(OUTSIDER, "claim", mid, 0, "NotPlayer");
            c.ok(first, "claim", mid, 0);
            assert_eq!(c.principal(first), INITIAL - S);
            assert_eq!(c.record(mid).state, open);
            c.reject(first, "claim", mid, 0, "NothingToClaim");
            c.reject(second, "claim_for", (mid, pk(first)), 0, "NothingToClaim");
            c.ok(OUTSIDER, "claim_for", (mid, pk(second)), 0);
            assert_eq!(c.principal(second), INITIAL - S);
            assert_eq!(c.record(mid).state, MatchState::Claimed);
            for i in [first, second] {
                c.reject(i, "claim", mid, 0, "NotClaimable");
            }
            assert_eq!((c.locked(), c.balance(ESC)), (2 * S, 2 * S));
            assert_eq!(c.record(other).white_lux + c.record(other).black_lux, 2 * S);
        }
    }
}

// --- A11: pause ---

#[test]
fn a11_pause_blocks_only_new_money() {
    // The same exits, paused and not, must leave identical state, money and events.
    let [open, paused] = [false, true].map(|paused| {
        let mut c = Chain::new();
        let (cancelled, waiting) = (c.open(1), c.open(2));
        let (won, late, held) = (c.fund(3), c.fund(4), c.verified(5));
        if paused {
            for i in 2..=6 {
                c.reject(i, "set_paused", true, 0, "NotOwner");
            }
            c.ok(OWNER, "set_paused", true, 0);
            assert!(c.events.iter().any(|e| e == "pause_changed"));
            c.reject(2, "create_match", create(9), S, "Paused");
            c.reject(3, "join_match", waiting, S, "Paused");
            for i in 2..=6 {
                c.reject(i, "set_paused", false, 0, "NotOwner");
            }
        }
        let mut log = vec![];
        let mut go = |c: &mut Chain, i, input| {
            c.run(i, input, 0).unwrap();
            log.push(c.events.clone());
        };
        go(&mut c, 2, call("cancel_match", cancelled));
        let args = c.verify_args(won);
        go(&mut c, 4, call("begin_verification", args));
        let args = c.settle_args(won, Outcome::BlackWin);
        go(&mut c, 4, call("settle", args));
        go(&mut c, 3, call("claim", won));
        c.at(F);
        go(&mut c, 4, call("expire", waiting));
        c.at(D);
        go(&mut c, 4, call("expire", late));
        go(&mut c, 4, call("expire", held));
        go(&mut c, 3, call("claim", late));
        for (m, p) in [
            (cancelled, 2),
            (waiting, 2),
            (late, 2),
            (held, 2),
            (held, 3),
        ] {
            go(&mut c, 4, call("claim_for", (m, pk(p))));
        }
        assert_eq!((c.locked(), c.balance(ESC)), (0, 0));
        let (_, _, records, players) = c.snapshot();
        if paused {
            assert!(c.status().paused);
            c.ok(OWNER, "set_paused", false, 0);
            c.fund(9);
        }
        (log, records, players)
    });
    assert_eq!(open, paused);
}

// --- A12: rollback ---

/// The lowest gas limit at which `input` succeeds, tried on fresh copies of `setup`.
fn enough_gas(setup: &dyn Fn() -> Chain, i: u8, input: &ContractCall, deposit: u64) -> u64 {
    let (mut fails, mut works) = (0, GAS);
    while works - fails > 1 {
        let limit = fails + (works - fails) / 2;
        let mut c = setup();
        c.gas_limit = limit;
        match c.try_run(i, input.clone(), deposit) {
            Some(Ok(_)) => works = limit,
            _ => fails = limit,
        }
    }
    works
}

/// Runs out of gas at many points, including after Transfer has moved the money.
fn abort_everywhere(i: u8, input: ContractCall, deposit: u64, moved: &str) {
    let setup = || {
        let mut c = Chain::new();
        c.open(1);
        let done = c.fund(2);
        c.resolve(done, Outcome::Draw);
        c
    };
    let enough = enough_gas(&setup, i, &input, deposit);
    let mut c = setup();
    let mut after_transfer = 0;
    // Densest near success, where the escrow's own last steps run.
    for short in (1..=20).chain((21..enough).step_by(enough as usize / 60)) {
        c.gas_limit = enough - short;
        let (before, nonce) = (c.snapshot(), c.account(i).nonce);
        match c.try_run(i, input.clone(), deposit) {
            Some(result) => {
                assert!(result.is_err());
                assert_eq!(c.account(i).nonce, nonce + 1);
                // The receipt keeps events from the reverted call (spec §1).
                after_transfer += u32::from(c.events.iter().any(|e| e == moved));
            }
            None => assert_eq!(c.account(i).nonce, nonce),
        }
        assert_eq!(c.snapshot(), before, "short by {short}");
    }
    println!("{after_transfer} aborts after `{moved}`, success at {enough}");
    assert!(after_transfer > 0, "no abort after the money moved");
    c.gas_limit = GAS;
    c.run(i, input, deposit).unwrap();
}
#[test]
fn a12_aborted_create_changes_nothing() {
    abort_everywhere(2, call("create_match", create(3)), S, "deposit");
}
#[test]
fn a12_aborted_join_changes_nothing() {
    abort_everywhere(3, call("join_match", id(2, 1)), S, "deposit");
}
#[test]
fn a12_aborted_claim_changes_nothing() {
    abort_everywhere(2, call("claim", id(2, 2)), 0, "contract_to_account");
}
#[test]
fn a12_aborted_claim_for_changes_nothing() {
    let input = call("claim_for", (id(2, 2), pk(3)));
    abort_everywhere(4, input, 0, "contract_to_account");
}

#[test]
fn a12_rejected_payout_keeps_the_credit() {
    let mut c = Chain::new();
    let mid = c.fund(1);
    c.resolve(mid, Outcome::WhiteWin);
    // Break solvency from outside the escrow, the only way to make Transfer refuse.
    c.run(OUTSIDER, drain(1), 0).unwrap();
    assert_eq!(c.balance(ESC), 2 * S - 1);
    c.reject(2, "claim", mid, 0, "PayoutRejected");
    c.reject(4, "claim_for", (mid, pk(2)), 0, "PayoutRejected");
    assert_eq!(c.record(mid).white_lux, 2 * S);
    c.session
        .call::<_, ()>(TRANSFER_CONTRACT, "add_contract_balance", &(ESC, 1u64), GAS)
        .unwrap();
    c.ok(2, "claim", mid, 0);
    assert_eq!((c.principal(2), c.locked()), (INITIAL + S, 0));
}

#[test]
fn funds_page_empty_and_exclusive_cursor() {
    let mut c = Chain::new();
    let empty = FundsPage {
        ids: vec![],
        next: None,
    };
    assert_eq!(c.page(2, [0; 32]), empty);
    for n in 1..=4 {
        c.fund(n);
    }
    let ids = c.funds(2);
    assert_eq!(c.all_pages(3), ids);
    assert_eq!(
        c.page(2, ids[1]),
        FundsPage {
            ids: ids[2..].to_vec(),
            next: None
        }
    );
    assert_eq!(c.page(2, ids[3]), empty);
    assert_eq!(c.page(2, [255; 32]), empty);
}

#[test]
fn funds_page_limits_scanned_records_even_when_no_funds_match() {
    let mut c = Chain::new();
    for n in 0..500u32 {
        let mut args = terms(0, 1);
        args.salt[..4].copy_from_slice(&n.to_le_bytes());
        c.ok(2, "create_match", args, 1);
    }
    let mut sorted = c.ids.clone();
    sorted.sort_unstable();
    assert_eq!(
        c.page(2, [0; 32]),
        FundsPage {
            ids: sorted.clone(),
            next: None
        }
    );
    // Only the very last ID will have funds for Black.
    c.ok(2, "create_match", terms(1, 1), 1);
    sorted.push(*c.ids.last().unwrap());
    sorted.sort_unstable();
    c.ok(3, "join_match", sorted[500], 1);
    let next = Some(sorted[499]);
    assert_eq!(c.page(3, [0; 32]), FundsPage { ids: vec![], next });
    assert_eq!(
        c.page(2, [0; 32]),
        FundsPage {
            ids: sorted[..500].to_vec(),
            next
        }
    );
    assert_eq!(c.all_pages(3), c.funds(3));
    assert_eq!(c.all_pages(3), vec![sorted[500]]);
    assert_eq!(c.all_pages(2), sorted);
    assert_eq!(c.funds(2), sorted[..500]);
}
