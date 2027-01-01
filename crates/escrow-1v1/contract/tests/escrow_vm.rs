mod common;

use std::path::PathBuf;
use std::process::Command;

use common::*;
use dusk_core::abi::Metadata;

#[test]
fn init_validation_and_custom_chain_id_support() {
    let (vm, base) = genesis(1);
    // Rejects wrong expected_chain_id.
    let mut s = vm.session(base, 1, 1).unwrap();
    let err = deploy_contract(&mut s, ESC, &default_init_args()).unwrap_err();
    assert!(format!("{err:?}").contains("WrongChain"));

    // Accepts custom expected_chain_id = 1 (mainnet-like) with valid caps & app_id.
    let mut valid_chain1 = default_init_args();
    valid_chain1.expected_chain_id = 1;
    let mut s = vm.session(base, 1, 1).unwrap();
    deploy_contract(&mut s, ESC, &valid_chain1).unwrap();
    let status: EscrowStatus = s.call(ESC, "get_status", &(), GAS).unwrap().data;
    assert_eq!(status.chain_id, 1);
    assert_eq!(status.app_id, APP_ID);
    assert_eq!(status.min_stake_lux, S);

    // Rejects zero app_id, invalid caps, identity referee_pk, non-canonical referee_pk, bad timing.
    let invalid_cases: Vec<(&str, InitArgs)> = vec![
        (
            "InvalidAppId",
            InitArgs {
                app_id: [0; 32],
                ..valid_chain1
            },
        ),
        (
            "InvalidPublicKey",
            InitArgs {
                referee_pk: PublicKey::default(),
                ..valid_chain1
            },
        ),
        (
            "InvalidPublicKey",
            InitArgs {
                referee_pk: {
                    let mut raw = pk(REF).to_raw_bytes();
                    let last = raw.len() - 1;
                    raw[last] = 2;
                    unsafe { PublicKey::from_slice_unchecked(&raw) }
                },
                ..valid_chain1
            },
        ),
        (
            "InvalidCaps",
            InitArgs {
                min_stake_lux: 0,
                ..valid_chain1
            },
        ),
        (
            "InvalidCaps",
            InitArgs {
                min_stake_lux: 11 * S,
                max_stake_lux: 10 * S,
                ..valid_chain1
            },
        ),
        (
            "InvalidCaps",
            InitArgs {
                min_stake_lux: 60 * S,
                max_stake_lux: 0,
                max_total_locked_lux: 100 * S,
                ..valid_chain1
            },
        ),
        (
            "InvalidTiming",
            InitArgs {
                timing: Timing {
                    join_window_blocks: 0,
                    ..TIMING
                },
                ..valid_chain1
            },
        ),
    ];
    for (code, args) in invalid_cases {
        let mut s = vm.session(base, 1, 1).unwrap();
        let err = deploy_contract(&mut s, ESC, &args).unwrap_err();
        assert!(
            format!("{err:?}").contains(code),
            "wanted {code}, got {err:?}"
        );
    }
}

#[test]
fn happy_paths_for_all_outcomes_seats_and_partial_claims_maintain_open_index() {
    for (creator_seat, outcome) in [
        (Seat::A, Outcome::AWins),
        (Seat::B, Outcome::BWins),
        (Seat::A, Outcome::Draw),
        (Seat::B, Outcome::Void),
    ] {
        let mut c = Chain::new();
        let (creator, opponent) = (2u8, 3u8);
        let (seat_a, seat_b) = match creator_seat {
            Seat::A => (creator, opponent),
            Seat::B => (opponent, creator),
        };
        let args = CreateMatch {
            salt: [7; 32],
            opponent: pk(opponent),
            creator_seat,
            stake_lux: 2 * S,
        };
        c.ok(creator, "create_match", args, 2 * S);
        let mid = *c.ids.last().unwrap();
        assert_eq!(c.all_open_matches(creator, 10), vec![mid]);
        assert!(c.all_open_matches(opponent, 10).is_empty());
        assert_eq!(c.status().open_index_entries, 1);

        c.ok(opponent, "join_match", mid, 2 * S);
        assert_eq!(c.all_open_matches(seat_a, 10), vec![mid]);
        assert_eq!(c.all_open_matches(seat_b, 10), vec![mid]);
        assert_eq!(c.status().open_index_entries, 2);
        assert_eq!(c.balance(ESC), 4 * S);

        c.resolve(mid, outcome);
        match outcome {
            Outcome::AWins => {
                // Seat B lost immediately; only seat A stays in the open index.
                assert_eq!(c.all_open_matches(seat_a, 10), vec![mid]);
                assert!(c.all_open_matches(seat_b, 10).is_empty());
                assert_eq!(c.status().open_index_entries, 1);
                c.reject(seat_b, "claim", mid, 0, "NothingToClaim");
                c.ok(seat_a, "claim", mid, 0);
                assert_eq!(c.principal(seat_a), INITIAL + 2 * S);
                assert_eq!(c.principal(seat_b), INITIAL - 2 * S);
            }
            Outcome::BWins => {
                assert!(c.all_open_matches(seat_a, 10).is_empty());
                assert_eq!(c.all_open_matches(seat_b, 10), vec![mid]);
                assert_eq!(c.status().open_index_entries, 1);
                c.ok(4, "claim_for", (mid, pk(seat_b)), 0);
                assert_eq!(c.principal(seat_a), INITIAL - 2 * S);
                assert_eq!(c.principal(seat_b), INITIAL + 2 * S);
            }
            Outcome::Draw | Outcome::Void => {
                assert_eq!(c.status().open_index_entries, 2);
                // Partial claim: seat A claims, seat B stays indexed until seat B claims.
                c.ok(seat_a, "claim", mid, 0);
                assert!(c.all_open_matches(seat_a, 10).is_empty());
                assert_eq!(c.all_open_matches(seat_b, 10), vec![mid]);
                assert_eq!(c.status().open_index_entries, 1);
                assert_eq!(
                    c.record(mid).state,
                    if outcome == Outcome::Draw {
                        MatchState::Drawn
                    } else {
                        MatchState::Void
                    }
                );

                c.ok(4, "claim_for", (mid, pk(seat_b)), 0);
                assert_eq!(c.principal(seat_a), INITIAL);
                assert_eq!(c.principal(seat_b), INITIAL);
            }
        }
        assert_eq!(c.record(mid).state, MatchState::Claimed);
        assert_eq!(c.locked(), 0);
        assert_eq!(c.balance(ESC), 0);
        assert_eq!(c.status().open_index_entries, 0);
        assert!(c.all_open_matches(seat_a, 10).is_empty());
        assert!(c.all_open_matches(seat_b, 10).is_empty());
    }
}

#[test]
fn verification_commit_and_attestation_domain_scheme_and_app_separation() {
    let mut c = Chain::new();
    // Deploy a second escrow contract with a different app_id on the same chain & referee key.
    let mut alt_init = default_init_args();
    alt_init.app_id = APP_ID_ALT;
    deploy_contract(&mut c.session, ESC_ALT, &alt_init).unwrap();

    let mid = c.fund(1);
    let m = c.record(mid);
    let pa = canonical_pk_bytes(&m.player_a).unwrap();
    let pb = canonical_pk_bytes(&m.player_b).unwrap();

    // Wrong scheme or version rejected as UnsupportedAttestation.
    let mut bad_scheme = verify_args(&m, mid);
    bad_scheme.scheme = 2;
    c.reject(
        4,
        "begin_verification",
        bad_scheme,
        0,
        "UnsupportedAttestation",
    );

    let mut bad_version = verify_args(&m, mid);
    bad_version.version = 1;
    c.reject(
        4,
        "begin_verification",
        bad_version,
        0,
        "UnsupportedAttestation",
    );

    // Signature bound to APP_ID_ALT cannot verify on APP_ID contract.
    let wrong_app_msg =
        fields_for(2, &APP_ID_ALT, &ESC, &m, &mid, &pa, &pb, &HASH).verification_message();
    let wrong_app_verify = VerificationArgs {
        match_id: mid,
        transcript_hash: HASH,
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        signature: sk(REF).sign(&wrong_app_msg),
    };
    c.reject(
        4,
        "begin_verification",
        wrong_app_verify,
        0,
        "BadAttestation",
    );

    // Signature bound to ESC_ALT (with the SAME APP_ID) cannot replay onto ESC.
    let wrong_contract_msg =
        fields_for(2, &APP_ID, &ESC_ALT, &m, &mid, &pa, &pb, &HASH).verification_message();
    let wrong_contract_verify = VerificationArgs {
        match_id: mid,
        transcript_hash: HASH,
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        signature: sk(REF).sign(&wrong_contract_msg),
    };
    c.reject(
        4,
        "begin_verification",
        wrong_contract_verify,
        0,
        "BadAttestation",
    );

    // ESC_ALT itself operates independently with its own contract_id and APP_ID_ALT.
    c.run(2, call_on(ESC_ALT, "create_match", create(1)), S)
        .unwrap();
    let alt_mid = id_for(2, &APP_ID_ALT, &ESC_ALT, 2, 1);
    assert_ne!(alt_mid, mid);
    c.run(3, call_on(ESC_ALT, "join_match", alt_mid), S)
        .unwrap();
    let alt_m: MatchRecord = c
        .session
        .call::<_, Option<MatchRecord>>(ESC_ALT, "get_match", &alt_mid, GAS)
        .unwrap()
        .data
        .unwrap();
    let alt_pa = canonical_pk_bytes(&alt_m.player_a).unwrap();
    let alt_pb = canonical_pk_bytes(&alt_m.player_b).unwrap();
    let alt_settle_msg = fields_for(
        2,
        &APP_ID_ALT,
        &ESC_ALT,
        &alt_m,
        &alt_mid,
        &alt_pa,
        &alt_pb,
        &HASH,
    )
    .settle_message(Outcome::Draw);
    let alt_settle = SettleArgs {
        match_id: alt_mid,
        outcome: Outcome::Draw,
        transcript_hash: HASH,
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        signature: sk(REF).sign(&alt_settle_msg),
    };
    // ESC_ALT signature cannot be replayed onto ESC either.
    c.reject(4, "settle", alt_settle, 0, "UnknownMatch");
    c.run(4, call_on(ESC_ALT, "settle", alt_settle), 0).unwrap();

    // Valid verification commits transcript_hash without extending settlement_deadline.
    let deadline_before = m.settlement_deadline;
    c.ok(4, "begin_verification", verify_args(&m, mid), 0);
    let mv = c.record(mid);
    assert_eq!(mv.state, MatchState::Verification);
    assert_eq!(mv.settlement_deadline, deadline_before);
    assert_eq!(mv.transcript_hash, HASH);

    // Verification signature cannot be replayed into settle.
    let mut replay_as_settle = settle_args(&mv, mid, Outcome::AWins);
    replay_as_settle.signature = verify_args(&mv, mid).signature;
    c.reject(4, "settle", replay_as_settle, 0, "BadAttestation");

    // Different transcript hash is rejected before signature check.
    let mut wrong_hash = settle_args(&mv, mid, Outcome::AWins);
    wrong_hash.transcript_hash = [0x99; 32];
    c.reject(4, "settle", wrong_hash, 0, "TranscriptHashMismatch");

    // Valid settle succeeds with the committed transcript hash.
    c.ok(4, "settle", settle_args(&mv, mid, Outcome::AWins), 0);
    assert_eq!(c.record(mid).state, MatchState::Settled);
}

#[test]
fn non_canonical_public_keys_rejected_in_create_claim_for_and_queries() {
    let mut c = Chain::new();
    let mid = c.fund(3);
    c.resolve(mid, Outcome::AWins);

    // Craft a non-canonical PublicKey with modified trailing infinity flag byte.
    let mut raw = pk(2).to_raw_bytes();
    let last = raw.len() - 1;
    raw[last] = 2;
    let non_canonical = unsafe { PublicKey::from_slice_unchecked(&raw) };

    c.reject(
        2,
        "create_match",
        CreateMatch {
            salt: [9; 32],
            opponent: non_canonical,
            creator_seat: Seat::A,
            stake_lux: S,
        },
        S,
        "InvalidPublicKey",
    );
    c.reject(4, "claim_for", (mid, non_canonical), 0, "InvalidPublicKey");
    c.reject(
        4,
        "claim_for",
        (mid, PublicKey::default()),
        0,
        "InvalidPublicKey",
    );

    let query_err = c
        .session
        .call::<_, FundsPage>(
            ESC,
            "open_matches_for",
            &(non_canonical, None::<Id>, 10u32),
            GAS,
        )
        .unwrap_err();
    assert!(format!("{query_err:?}").contains("InvalidPublicKey"));

    // Legitimate claim_for with genuine stored player key succeeds and pays player 2.
    c.ok(4, "claim_for", (mid, pk(2)), 0);
    assert_eq!(c.principal(2), INITIAL + S);
}

#[test]
fn join_match_replaces_opponent_key_with_authenticated_sender_for_both_seats() {
    for (creator_seat, win_outcome) in [(Seat::A, Outcome::BWins), (Seat::B, Outcome::AWins)] {
        let mut c = Chain::new();
        let real_opponent = pk(3);
        // Flip a low byte of the uncompressed y coordinate while preserving x and the y sign bit
        // so compressed bytes match real_opponent, while raw bytes differ.
        let mut raw = real_opponent.to_raw_bytes();
        raw[96] ^= 1;
        let altered = unsafe { PublicKey::from_slice_unchecked(&raw) };
        assert_eq!(
            canonical_pk_bytes(&altered),
            canonical_pk_bytes(&real_opponent),
            "test fixture must match compressed bytes"
        );
        assert_ne!(
            altered.to_raw_bytes(),
            real_opponent.to_raw_bytes(),
            "test fixture must differ in raw bytes"
        );

        c.ok(
            2,
            "create_match",
            CreateMatch {
                salt: [42; 32],
                opponent: altered,
                creator_seat,
                stake_lux: S,
            },
            S,
        );
        let mid = id(2, 42);
        // Real opponent joins; join_match must overwrite the stored opponent key with sender.
        c.ok(3, "join_match", mid, S);
        let funded = c.record(mid);
        let stored_opponent = match creator_seat {
            Seat::A => funded.player_b,
            Seat::B => funded.player_a,
        };
        assert_eq!(stored_opponent.to_raw_bytes(), real_opponent.to_raw_bytes());

        c.resolve(mid, win_outcome);
        // Claiming with the malformed key must be rejected; genuine claim pays real_opponent.
        c.reject(4, "claim_for", (mid, altered), 0, "InvalidPublicKey");
        c.ok(3, "claim", mid, 0);
        assert_eq!(c.principal(3), INITIAL + S);
        assert_eq!(c.locked(), 0);
    }
}

#[test]
fn every_fund_critical_guard_rejects_invalid_transitions_and_caps() {
    // 1. UnknownMatch, SelfMatch, NotOpponent, NotCreator, NotPlayer, NotClaimable, WrongState,
    //    JoinClosed, SettlementClosed, PublicAccountOnly.
    let mut c = Chain::new();
    let unknown = [0xee; 32];
    let dummy_verify = VerificationArgs {
        match_id: unknown,
        transcript_hash: HASH,
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        signature: sk(REF).sign(&[0u8; 32]),
    };
    let dummy_settle = SettleArgs {
        match_id: unknown,
        outcome: Outcome::Draw,
        transcript_hash: HASH,
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        signature: sk(REF).sign(&[0u8; 32]),
    };
    c.reject(3, "join_match", unknown, S, "UnknownMatch");
    c.reject(2, "cancel_match", unknown, 0, "UnknownMatch");
    c.reject(4, "begin_verification", dummy_verify, 0, "UnknownMatch");
    c.reject(4, "settle", dummy_settle, 0, "UnknownMatch");
    c.reject(4, "expire", unknown, 0, "UnknownMatch");
    c.reject(2, "claim", unknown, 0, "UnknownMatch");
    c.reject(4, "claim_for", (unknown, pk(2)), 0, "UnknownMatch");

    c.reject(
        2,
        "create_match",
        CreateMatch {
            opponent: pk(2),
            ..create(1)
        },
        S,
        "SelfMatch",
    );

    let open_id = c.open(2);
    c.reject(4, "join_match", open_id, S, "NotOpponent");
    c.reject(3, "cancel_match", open_id, 0, "NotCreator");
    c.reject(2, "claim", open_id, 0, "NotClaimable");
    c.reject(4, "claim_for", (open_id, pk(2)), 0, "NotClaimable");

    // JoinClosed at join_deadline.
    let join_deadline = c.record(open_id).join_deadline;
    c.at(join_deadline);
    c.reject(3, "join_match", open_id, S, "JoinClosed");

    // Funded state checks: WrongState, NotClaimable, SettlementClosed.
    let funded_id = c.fund(3);
    c.reject(3, "join_match", funded_id, S, "WrongState");
    c.reject(2, "cancel_match", funded_id, 0, "WrongState");
    c.reject(2, "claim", funded_id, 0, "NotClaimable");

    let fm = c.record(funded_id);
    c.ok(4, "begin_verification", verify_args(&fm, funded_id), 0);
    c.reject(
        4,
        "begin_verification",
        verify_args(&fm, funded_id),
        0,
        "WrongState",
    );
    c.reject(2, "claim", funded_id, 0, "NotClaimable");

    // SettlementClosed at settlement_deadline for both begin_verification and settle.
    let funded_late = c.fund(4);
    let late_rec = c.record(funded_late);
    c.at(late_rec.settlement_deadline);
    c.reject(
        4,
        "begin_verification",
        verify_args(&late_rec, funded_late),
        0,
        "SettlementClosed",
    );
    c.reject(
        4,
        "settle",
        settle_args(&late_rec, funded_late, Outcome::AWins),
        0,
        "SettlementClosed",
    );

    // Expire funded_id, then check NotPlayer, WrongState, and post-claim NotClaimable.
    c.ok(4, "expire", funded_id, 0);
    c.reject(4, "expire", funded_id, 0, "WrongState");
    c.reject(
        4,
        "settle",
        settle_args(&fm, funded_id, Outcome::Draw),
        0,
        "WrongState",
    );
    c.reject(4, "claim", funded_id, 0, "NotPlayer");
    c.reject(4, "claim_for", (funded_id, pk(4)), 0, "NotPlayer");
    c.ok(2, "claim", funded_id, 0);
    c.ok(3, "claim", funded_id, 0);
    c.reject(2, "claim", funded_id, 0, "NotClaimable");

    // PublicAccountOnly when executed with shielded (Phoenix) None public-sender metadata.
    let open_for_shielded = c.open(98);
    c.config.with_public_sender = false;
    c.session
        .set_meta(Metadata::PUBLIC_SENDER, None::<PublicKey>)
        .unwrap();
    c.reject(2, "create_match", create(99), S, "PublicAccountOnly");
    c.reject(3, "join_match", open_for_shielded, S, "PublicAccountOnly");
    c.reject(2, "cancel_match", open_for_shielded, 0, "PublicAccountOnly");
    c.reject(2, "claim", funded_id, 0, "PublicAccountOnly");
    c.reject(OWNER, "set_paused", true, 0, "PublicAccountOnly");
    c.config.with_public_sender = true;

    // 2. ContractCapExceeded: exact cap succeeds, +1 LUX fails, and join fails when another
    //    unjoined match consumed the remaining cap room.
    let mut capped = default_init_args();
    capped.max_stake_lux = 0;
    capped.max_total_locked_lux = 4 * S;
    let mut cap_chain = Chain::with_init(capped);

    // One LUX over half-cap fails projected pot check (2 * (2S + 1) > 4S).
    cap_chain.reject(
        2,
        "create_match",
        CreateMatch {
            stake_lux: 2 * S + 1,
            ..create(10)
        },
        2 * S + 1,
        "ContractCapExceeded",
    );
    // Match A at exact cap (stake 2S, pot 4S) succeeds, locking 2S.
    cap_chain.ok(
        2,
        "create_match",
        CreateMatch {
            stake_lux: 2 * S,
            ..create(10)
        },
        2 * S,
    );
    let mid_a = id(2, 10);
    // Match B (stake S, projected 2S + 2S = 4S) succeeds, locking another S (total 3S).
    cap_chain.ok(
        2,
        "create_match",
        CreateMatch {
            stake_lux: S,
            ..create(11)
        },
        S,
    );
    // Joining Match A needs +2S (total 5S > 4S) -> ContractCapExceeded.
    cap_chain.reject(3, "join_match", mid_a, 2 * S, "ContractCapExceeded");
    // Joining Match B needs +S (total 4S == 4S) -> succeeds at exact cap.
    cap_chain.ok(3, "join_match", id(2, 11), S);
    assert_eq!(cap_chain.locked(), 4 * S);
}

#[test]
fn direct_call_only_blocks_forwarder_and_nested_contract_calls() {
    let mut c = Chain::new();
    let mid = c.fund(4);
    let m = c.record(mid);

    c.reject_call(
        2,
        forwarded(&call("create_match", create(5))),
        S,
        "DirectCallOnly",
    );
    c.reject_call(3, forwarded(&call("join_match", mid)), S, "DirectCallOnly");
    c.reject_call(
        2,
        forwarded(&call("cancel_match", mid)),
        0,
        "DirectCallOnly",
    );
    c.reject_call(
        4,
        forwarded(&call("begin_verification", verify_args(&m, mid))),
        0,
        "DirectCallOnly",
    );
    c.reject_call(
        4,
        forwarded(&call("settle", settle_args(&m, mid, Outcome::Draw))),
        0,
        "DirectCallOnly",
    );
    c.reject_call(4, forwarded(&call("expire", mid)), 0, "DirectCallOnly");
    c.reject_call(2, forwarded(&call("claim", mid)), 0, "DirectCallOnly");
    c.reject_call(
        4,
        forwarded(&call("claim_for", (mid, pk(2)))),
        0,
        "DirectCallOnly",
    );
    c.reject_call(
        OWNER,
        forwarded(&call("set_paused", true)),
        0,
        "DirectCallOnly",
    );

    let nested_claim = nested("claim", 0, rkyv::to_bytes::<_, 64>(&mid).unwrap().to_vec());
    c.reject_call(2, nested_claim, 0, "DirectCallOnly");
}

#[test]
fn pause_min_stake_caps_and_expiry_paths() {
    let mut c = Chain::new();

    // Below min_stake_lux and above max_stake_lux rejected.
    c.reject(
        2,
        "create_match",
        CreateMatch {
            stake_lux: S - 1,
            ..create(10)
        },
        S - 1,
        "StakeOutOfRange",
    );
    c.reject(
        2,
        "create_match",
        CreateMatch {
            stake_lux: 10 * S + 1,
            ..create(10)
        },
        10 * S + 1,
        "StakeOutOfRange",
    );

    // Non-owner cannot pause.
    c.reject(2, "set_paused", true, 0, "NotOwner");

    let open_id = c.open(11);
    let funded_id = c.fund(12);

    // Owner pauses: blocks create and join, never blocks cancel/settle/expire/claim.
    c.ok(OWNER, "set_paused", true, 0);
    c.reject(2, "create_match", create(13), S, "Paused");
    c.reject(3, "join_match", open_id, S, "Paused");

    // Cancel + claim work while paused.
    c.ok(2, "cancel_match", open_id, 0);
    c.ok(2, "claim", open_id, 0);
    assert_eq!(c.record(open_id).resolution, Resolution::Cancelled);
    assert_eq!(c.record(open_id).state, MatchState::Claimed);

    // Expire + claim work while paused after settlement deadline.
    let deadline = c.record(funded_id).settlement_deadline;
    c.at(deadline - 1);
    c.reject(4, "expire", funded_id, 0, "NotExpired");
    c.at(deadline);
    c.ok(4, "expire", funded_id, 0);
    c.ok(2, "claim", funded_id, 0);
    c.ok(3, "claim", funded_id, 0);
    assert_eq!(c.locked(), 0);
    assert_eq!(c.status().open_index_entries, 0);

    // Owner unpauses; new matches, under/over-deposit rejection, and unjoined expiry work.
    c.ok(OWNER, "set_paused", false, 0);
    c.reject(2, "create_match", create(14), S - 1, "DepositRejected");
    c.reject(2, "create_match", create(14), 3 * S, "DepositRejected");
    let before_p2 = c.principal(2);
    c.ok(2, "create_match", create(14), S);
    let unjoined_id = id(2, 14);
    assert_eq!(c.principal(2), before_p2 - S);
    assert_eq!(c.balance(ESC), S);

    let derived: Id = c
        .session
        .call(ESC, "derive_match_id", &(pk(2), [14u8; 32]), GAS)
        .unwrap()
        .data;
    assert_eq!(derived, unjoined_id);

    let join_deadline = c.record(unjoined_id).join_deadline;
    c.at(join_deadline - 1);
    c.reject(4, "expire", unjoined_id, 0, "NotExpired");
    c.at(join_deadline);
    c.ok(4, "expire", unjoined_id, 0);
    c.ok(2, "claim", unjoined_id, 0);
    assert_eq!(c.principal(2), before_p2);
    assert_eq!(c.locked(), 0);
}

#[test]
fn per_player_open_index_stays_o_k_after_many_completed_historical_matches() {
    let mut c = Chain::new();
    // Create, fund, settle and claim 40 historical matches (kept permanently for replay protection).
    for salt in 0..40u8 {
        let mid = c.fund(salt);
        c.resolve(mid, Outcome::AWins);
        c.ok(2, "claim", mid, 0);
    }
    assert_eq!(c.status().match_count, 40);
    assert_eq!(c.status().open_index_entries, 0);
    assert!(c.all_open_matches(2, 5).is_empty());
    assert!(c.all_open_matches(3, 5).is_empty());

    // Now open 5 matches (3 funded, 2 unjoined).
    let mut expected_p2 = Vec::new();
    let mut expected_p3 = Vec::new();
    for salt in 100..105u8 {
        let mid = c.open(salt);
        expected_p2.push(mid);
        if salt < 103 {
            c.ok(3, "join_match", mid, S);
            expected_p3.push(mid);
        }
    }
    expected_p2.sort();
    expected_p3.sort();

    // Paginate player 2 with page size 2: 2 + 2 + 1 with zero empty pages.
    let p1 = c.open_matches_page(2, None, 2);
    assert_eq!(p1.ids, &expected_p2[0..2]);
    assert_eq!(p1.next, Some(expected_p2[1]));

    let p2 = c.open_matches_page(2, p1.next, 2);
    assert_eq!(p2.ids, &expected_p2[2..4]);
    assert_eq!(p2.next, Some(expected_p2[3]));

    let p3 = c.open_matches_page(2, p2.next, 2);
    assert_eq!(p3.ids, &expected_p2[4..5]);
    assert_eq!(p3.next, None);

    // Exact page size boundary (3 items, limit 3) returns next == None immediately.
    let exact = c.open_matches_page(3, None, 3);
    assert_eq!(exact.ids, expected_p3);
    assert_eq!(exact.next, None);

    // Edge cursors & limits: limit 0 and u32::MAX both return all items; max cursor returns empty.
    assert_eq!(c.open_matches_page(2, None, 0).ids, expected_p2);
    assert_eq!(c.open_matches_page(2, None, u32::MAX).ids, expected_p2);
    let at_max = c.open_matches_page(2, Some([0xff; 32]), 10);
    assert!(at_max.ids.is_empty());
    assert_eq!(at_max.next, None);

    // Historical match IDs remain replay-protected forever.
    c.reject(2, "create_match", create(0), S, "MatchExists");
}

#[test]
fn data_driver_js_wasm_builds_cleanly() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let target_dir = manifest_dir.join("target/wasm-data-driver");
    let status = Command::new("cargo")
        .current_dir(&manifest_dir)
        .args([
            "build",
            "--locked",
            "--release",
            "--features",
            "data-driver-js",
            "--target",
            "wasm32-unknown-unknown",
            "--target-dir",
        ])
        .arg(&target_dir)
        .status()
        .expect("failed to invoke cargo for data-driver-js build");
    assert!(status.success(), "data-driver-js wasm build failed");
    let wasm =
        std::fs::read(target_dir.join("wasm32-unknown-unknown/release/escrow_1v1_contract.wasm"))
            .expect("missing data-driver wasm output");
    assert!(wasm.starts_with(b"\0asm"), "invalid wasm header");
}
