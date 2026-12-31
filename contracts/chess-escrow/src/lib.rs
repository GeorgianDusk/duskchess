#![no_std]
#![cfg(target_family = "wasm")]

extern crate alloc;

#[dusk_forge::contract(events = [
    MatchCreated, MatchFunded, VerificationStarted, MatchClosed, PayoutClaimed, PauseChanged,
])]
mod chess_escrow {
    use alloc::collections::BTreeMap;
    use alloc::vec::Vec;

    use dusk_core::abi;
    use dusk_core::abi::ContractId;
    use dusk_core::signatures::bls::PublicKey;
    use dusk_core::transfer::{ContractToAccount, TRANSFER_CONTRACT};
    use escrow_types::{
        AttestationFields, CreateMatch, EscrowStatus, FundsPage, InitArgs, MAX_JOIN_WINDOW_BLOCKS,
        MAX_SETTLEMENT_WINDOW_BLOCKS, MatchClosed, MatchCreated, MatchFunded, MatchRecord,
        MatchState, Outcome, PauseChanged, PayoutClaimed, REQUIRED_CHAIN_ID, Resolution,
        SettleArgs, Side, VerificationArgs, VerificationStarted, match_id_preimage, pk_bytes,
    };

    pub struct ChessEscrow {
        config: Option<InitArgs>,
        paused: bool,
        total_locked_lux: u64,
        matches: BTreeMap<[u8; 32], MatchRecord>,
    }

    impl ChessEscrow {
        pub const fn new() -> Self {
            Self {
                config: None,
                paused: false,
                total_locked_lux: 0,
                matches: BTreeMap::new(),
            }
        }

        /// Deploy-time configuration. The VM refuses any later call to `init`.
        pub fn init(&mut self, args: InitArgs) {
            assert!(self.config.is_none(), "AlreadyInitialized");
            assert!(abi::chain_id() == REQUIRED_CHAIN_ID, "WrongChain");
            let t = args.timing;
            assert!(
                t.join_window_blocks > 0
                    && t.max_game_blocks > 0
                    && t.verification_hold_blocks > 0
                    && t.outage_margin_blocks > 0,
                "InvalidTiming"
            );
            assert!(
                t.join_window_blocks <= MAX_JOIN_WINDOW_BLOCKS,
                "InvalidTiming"
            );
            let window = t.settlement_window().expect("InvalidTiming");
            assert!(window <= MAX_SETTLEMENT_WINDOW_BLOCKS, "InvalidTiming");
            if args.max_stake_lux > 0 {
                let pot = args.max_stake_lux.checked_mul(2).expect("InvalidCaps");
                assert!(
                    args.max_total_locked_lux == 0 || pot <= args.max_total_locked_lux,
                    "InvalidCaps"
                );
            }
            self.config = Some(args);
        }

        /// Creates a match and takes the creator's stake in the same transaction.
        pub fn create_match(&mut self, args: CreateMatch) -> [u8; 32] {
            let creator = direct_sender();
            assert!(!self.paused, "Paused");
            assert!(args.opponent != creator, "SelfMatch");
            let cfg = self.config();
            assert!(args.stake_lux > 0, "StakeOutOfRange");
            if cfg.max_stake_lux > 0 {
                assert!(args.stake_lux <= cfg.max_stake_lux, "StakeOutOfRange");
            }
            let pot = args.stake_lux.checked_mul(2).expect("StakeOutOfRange");
            let match_id = self.derive_match_id(creator, args.salt);
            assert!(!self.matches.contains_key(&match_id), "MatchExists");
            // Check room for both seats, but only lock the creator's deposit.
            let projected = self
                .total_locked_lux
                .checked_add(pot)
                .expect("ContractCapExceeded");
            if cfg.max_total_locked_lux > 0 {
                assert!(projected <= cfg.max_total_locked_lux, "ContractCapExceeded");
            }
            let now = abi::block_height();
            let join_deadline = now
                .checked_add(cfg.timing.join_window_blocks)
                .expect("Overflow");
            let (white, black, white_lux, black_lux) = match args.creator_side {
                Side::White => (creator, args.opponent, args.stake_lux, 0),
                Side::Black => (args.opponent, creator, 0, args.stake_lux),
            };
            self.total_locked_lux = self
                .total_locked_lux
                .checked_add(args.stake_lux)
                .expect("ContractCapExceeded");
            self.matches.insert(
                match_id,
                MatchRecord {
                    white,
                    black,
                    creator_side: args.creator_side,
                    state: MatchState::Created,
                    resolution: Resolution::Pending,
                    stake_lux: args.stake_lux,
                    white_lux,
                    black_lux,
                    created_at: now,
                    join_deadline,
                    funded_at: 0,
                    settlement_deadline: 0,
                    verification_at: 0,
                    game_hash: [0; 32],
                },
            );
            take_deposit(args.stake_lux);
            abi::emit(
                "match_created",
                MatchCreated {
                    match_id,
                    white,
                    black,
                    creator_side: args.creator_side,
                    stake_lux: args.stake_lux,
                    join_deadline,
                },
            );
            match_id
        }

        /// The named opponent funds the second seat. Fixes `settlement_deadline` for good.
        pub fn join_match(&mut self, match_id: [u8; 32]) {
            let sender = direct_sender();
            assert!(!self.paused, "Paused");
            let now = abi::block_height();
            let cfg = self.config();
            let window = cfg.timing.settlement_window().expect("Overflow");
            let settlement_deadline = now.checked_add(window).expect("Overflow");
            let m = self.matches.get_mut(&match_id).expect("UnknownMatch");
            assert!(m.state == MatchState::Created, "WrongState");
            assert!(now < m.join_deadline, "JoinClosed");
            let stake = m.stake_lux;
            match m.creator_side {
                Side::White => {
                    assert!(sender == m.black, "NotOpponent");
                    m.black_lux = stake;
                }
                Side::Black => {
                    assert!(sender == m.white, "NotOpponent");
                    m.white_lux = stake;
                }
            }
            let new_locked = self
                .total_locked_lux
                .checked_add(m.stake_lux)
                .expect("ContractCapExceeded");
            if cfg.max_total_locked_lux > 0 {
                assert!(
                    new_locked <= cfg.max_total_locked_lux,
                    "ContractCapExceeded"
                );
            }
            m.state = MatchState::Funded;
            m.funded_at = now;
            m.settlement_deadline = settlement_deadline;
            self.total_locked_lux = new_locked;
            take_deposit(stake);
            abi::emit(
                "match_funded",
                MatchFunded {
                    match_id,
                    settlement_deadline,
                },
            );
        }

        /// The creator takes back an unjoined match. Works while paused.
        pub fn cancel_match(&mut self, match_id: [u8; 32]) {
            let sender = direct_sender();
            let m = self.matches.get_mut(&match_id).expect("UnknownMatch");
            assert!(m.state == MatchState::Created, "WrongState");
            let creator = match m.creator_side {
                Side::White => m.white,
                Side::Black => m.black,
            };
            assert!(sender == creator, "NotCreator");
            close(m, match_id, MatchState::Void, Resolution::Cancelled);
        }

        /// Commits the finished game's hash. Never moves a deadline.
        pub fn begin_verification(&mut self, args: VerificationArgs) {
            require_direct_call();
            let referee = self.config().referee_pk;
            let now = abi::block_height();
            let m = self.matches.get_mut(&args.match_id).expect("UnknownMatch");
            assert!(m.state == MatchState::Funded, "WrongState");
            assert!(now < m.settlement_deadline, "SettlementClosed");
            let msg = attestation(m, &abi::self_id(), &args.match_id, &args.game_hash)
                .verification_message();
            assert!(
                abi::verify_bls(msg, referee, args.signature),
                "BadAttestation"
            );
            m.state = MatchState::Verification;
            m.verification_at = now;
            m.game_hash = args.game_hash;
            abi::emit(
                "verification_started",
                VerificationStarted {
                    match_id: args.match_id,
                    game_hash: args.game_hash,
                },
            );
        }

        /// Applies the referee's signed outcome. Anyone may submit it. Moves no DUSK.
        pub fn settle(&mut self, args: SettleArgs) {
            require_direct_call();
            let referee = self.config().referee_pk;
            let now = abi::block_height();
            let m = self.matches.get_mut(&args.match_id).expect("UnknownMatch");
            assert!(
                matches!(m.state, MatchState::Funded | MatchState::Verification),
                "WrongState"
            );
            assert!(now < m.settlement_deadline, "SettlementClosed");
            if m.state == MatchState::Verification {
                assert!(m.game_hash == args.game_hash, "GameHashMismatch");
            }
            let msg = attestation(m, &abi::self_id(), &args.match_id, &args.game_hash)
                .settle_message(args.outcome);
            assert!(
                abi::verify_bls(msg, referee, args.signature),
                "BadAttestation"
            );
            m.game_hash = args.game_hash;
            let (state, resolution) = match args.outcome {
                Outcome::WhiteWin => {
                    m.white_lux = m.white_lux.checked_add(m.black_lux).expect("Overflow");
                    m.black_lux = 0;
                    (MatchState::Settled, Resolution::WhiteWin)
                }
                Outcome::BlackWin => {
                    m.black_lux = m.black_lux.checked_add(m.white_lux).expect("Overflow");
                    m.white_lux = 0;
                    (MatchState::Settled, Resolution::BlackWin)
                }
                Outcome::Draw => (MatchState::Drawn, Resolution::Draw),
                Outcome::Void => (MatchState::Void, Resolution::Void),
            };
            close(m, args.match_id, state, resolution);
        }

        /// Refund path that needs nobody: no referee, no owner, no backend.
        pub fn expire(&mut self, match_id: [u8; 32]) {
            require_direct_call();
            let now = abi::block_height();
            let m = self.matches.get_mut(&match_id).expect("UnknownMatch");
            let deadline = match m.state {
                MatchState::Created => m.join_deadline,
                MatchState::Funded | MatchState::Verification => m.settlement_deadline,
                _ => panic!("WrongState"),
            };
            assert!(now >= deadline, "NotExpired");
            close(m, match_id, MatchState::Expired, Resolution::Expired);
        }

        /// Pays the caller's own entitlement.
        pub fn claim(&mut self, match_id: [u8; 32]) {
            self.pay(match_id, direct_sender());
        }

        /// Pays a recorded player's entitlement to that player. Anyone may submit it.
        pub fn claim_for(&mut self, match_id: [u8; 32], player: PublicKey) {
            require_direct_call();
            self.pay(match_id, player);
        }

        /// Owner only. Blocks `create_match` and `join_match`, nothing else.
        pub fn set_paused(&mut self, paused: bool) {
            // `abi::self_owner()` costs ~53M gas (point decompression in WASM). Compare raw bytes.
            assert!(
                pk_bytes(&direct_sender()) == abi::self_owner_raw(),
                "NotOwner"
            );
            self.paused = paused;
            abi::emit("pause_changed", PauseChanged { paused });
        }

        pub fn get_match(&self, match_id: [u8; 32]) -> Option<MatchRecord> {
            self.matches.get(&match_id).copied()
        }

        /// Match ids where this contract still holds LUX for `player`. First 500.
        pub fn matches_with_funds(&self, player: PublicKey) -> Vec<[u8; 32]> {
            self.matches
                .iter()
                .filter(|(_, m)| {
                    (m.white == player && m.white_lux > 0) || (m.black == player && m.black_lux > 0)
                })
                .map(|(id, _)| *id)
                .take(500)
                .collect()
        }

        /// Start with zero and follow the cursor even when no IDs matched.
        pub fn matches_with_funds_page(&self, player: PublicKey, after: [u8; 32]) -> FundsPage {
            use core::ops::Bound::{Excluded, Unbounded};

            let mut ids = Vec::new();
            let mut last = after;
            for (id, m) in self.matches.range((Excluded(after), Unbounded)).take(500) {
                last = *id;
                if (m.white == player && m.white_lux > 0) || (m.black == player && m.black_lux > 0)
                {
                    ids.push(last);
                }
            }
            let next = self
                .matches
                .last_key_value()
                .filter(|(id, _)| **id > last)
                .map(|_| last);
            FundsPage { ids, next }
        }

        pub fn get_status(&self) -> EscrowStatus {
            let c = self.config();
            EscrowStatus {
                chain_id: abi::chain_id(),
                contract_id: abi::self_id(),
                referee_pk: c.referee_pk,
                timing: c.timing,
                paused: self.paused,
                total_locked_lux: self.total_locked_lux,
                match_count: self.matches.len() as u64,
                max_stake_lux: c.max_stake_lux,
                max_total_locked_lux: c.max_total_locked_lux,
            }
        }

        pub fn total_locked_lux(&self) -> u64 {
            self.total_locked_lux
        }

        pub fn derive_match_id(&self, creator: PublicKey, salt: [u8; 32]) -> [u8; 32] {
            abi::sha256(match_id_preimage(&abi::self_id(), &creator, &salt))
        }

        fn config(&self) -> InitArgs {
            self.config.expect("NotInitialized")
        }

        fn pay(&mut self, match_id: [u8; 32], player: PublicKey) {
            let m = self.matches.get_mut(&match_id).expect("UnknownMatch");
            assert!(
                matches!(
                    m.state,
                    MatchState::Settled
                        | MatchState::Drawn
                        | MatchState::Void
                        | MatchState::Expired
                ),
                "NotClaimable"
            );
            let slot = if player == m.white {
                &mut m.white_lux
            } else if player == m.black {
                &mut m.black_lux
            } else {
                panic!("NotPlayer")
            };
            let amount = core::mem::take(slot);
            assert!(amount > 0, "NothingToClaim");
            if m.white_lux == 0 && m.black_lux == 0 {
                m.state = MatchState::Claimed;
            }
            self.total_locked_lux = self
                .total_locked_lux
                .checked_sub(amount)
                .expect("LockedUnderflow");
            abi::call::<_, ()>(
                TRANSFER_CONTRACT,
                "contract_to_account",
                &ContractToAccount {
                    account: player,
                    value: amount,
                },
            )
            .expect("PayoutRejected");
            abi::emit(
                "payout_claimed",
                PayoutClaimed {
                    match_id,
                    player,
                    amount_lux: amount,
                },
            );
        }
    }

    fn require_direct_call() {
        assert!(
            abi::callstack().as_slice() == [TRANSFER_CONTRACT],
            "DirectCallOnly"
        );
    }

    fn direct_sender() -> PublicKey {
        require_direct_call();
        abi::public_sender().expect("PublicAccountOnly")
    }

    fn take_deposit(lux: u64) {
        abi::call::<_, ()>(TRANSFER_CONTRACT, "deposit", &lux).expect("DepositRejected");
    }

    fn attestation<'a>(
        m: &'a MatchRecord,
        contract_id: &'a ContractId,
        match_id: &'a [u8; 32],
        game_hash: &'a [u8; 32],
    ) -> AttestationFields<'a> {
        AttestationFields {
            chain_id: abi::chain_id(),
            contract_id,
            match_id,
            white: &m.white,
            black: &m.black,
            stake_per_player: m.stake_lux,
            game_hash,
        }
    }

    fn close(m: &mut MatchRecord, match_id: [u8; 32], state: MatchState, resolution: Resolution) {
        m.state = state;
        m.resolution = resolution;
        let topic = match resolution {
            Resolution::WhiteWin | Resolution::BlackWin => "match_settled",
            Resolution::Draw => "match_drawn",
            Resolution::Void => "match_voided",
            Resolution::Cancelled => "match_cancelled",
            Resolution::Expired => "match_expired",
            Resolution::Pending => unreachable!(),
        };
        abi::emit(
            topic,
            MatchClosed {
                match_id,
                resolution,
                white_lux: m.white_lux,
                black_lux: m.black_lux,
                game_hash: m.game_hash,
            },
        );
    }
}
