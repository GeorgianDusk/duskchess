#![no_std]
extern crate alloc;

pub mod types;
pub use types::*;

use alloc::collections::{BTreeMap, BTreeSet};
use alloc::vec::Vec;
use core::ops::Bound;

use dusk_core::abi::ContractId;
use dusk_core::signatures::bls::{PublicKey, Signature};

/// Deterministic error codes for every rejected state transition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EscrowError {
    AlreadyInitialized,
    NotInitialized,
    WrongChain,
    InvalidAppId,
    InvalidTiming,
    InvalidCaps,
    InvalidPublicKey,
    Paused,
    SelfMatch,
    StakeOutOfRange,
    MatchExists,
    ContractCapExceeded,
    Overflow,
    UnknownMatch,
    WrongState,
    JoinClosed,
    NotOpponent,
    NotCreator,
    NotPlayer,
    NotOwner,
    SettlementClosed,
    TranscriptHashMismatch,
    UnsupportedAttestation,
    BadAttestation,
    NotExpired,
    NotClaimable,
    NothingToClaim,
    LockedUnderflow,
    DirectCallOnly,
    PublicAccountOnly,
    DepositRejected,
    PayoutRejected,
}

impl EscrowError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AlreadyInitialized => "AlreadyInitialized",
            Self::NotInitialized => "NotInitialized",
            Self::WrongChain => "WrongChain",
            Self::InvalidAppId => "InvalidAppId",
            Self::InvalidTiming => "InvalidTiming",
            Self::InvalidCaps => "InvalidCaps",
            Self::InvalidPublicKey => "InvalidPublicKey",
            Self::Paused => "Paused",
            Self::SelfMatch => "SelfMatch",
            Self::StakeOutOfRange => "StakeOutOfRange",
            Self::MatchExists => "MatchExists",
            Self::ContractCapExceeded => "ContractCapExceeded",
            Self::Overflow => "Overflow",
            Self::UnknownMatch => "UnknownMatch",
            Self::WrongState => "WrongState",
            Self::JoinClosed => "JoinClosed",
            Self::NotOpponent => "NotOpponent",
            Self::NotCreator => "NotCreator",
            Self::NotPlayer => "NotPlayer",
            Self::NotOwner => "NotOwner",
            Self::SettlementClosed => "SettlementClosed",
            Self::TranscriptHashMismatch => "TranscriptHashMismatch",
            Self::UnsupportedAttestation => "UnsupportedAttestation",
            Self::BadAttestation => "BadAttestation",
            Self::NotExpired => "NotExpired",
            Self::NotClaimable => "NotClaimable",
            Self::NothingToClaim => "NothingToClaim",
            Self::LockedUnderflow => "LockedUnderflow",
            Self::DirectCallOnly => "DirectCallOnly",
            Self::PublicAccountOnly => "PublicAccountOnly",
            Self::DepositRejected => "DepositRejected",
            Self::PayoutRejected => "PayoutRejected",
        }
    }
}

/// Typed events emitted by [`EscrowCore`] through [`EscrowHost::emit_event`].
/// Kept unboxed so `no_std` WASM contracts emit events without heap allocation.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EscrowEvent {
    MatchCreated(MatchCreated),
    MatchFunded(MatchFunded),
    VerificationStarted(VerificationStarted),
    MatchClosed(MatchClosed),
    PayoutClaimed(PayoutClaimed),
    PauseChanged(PauseChanged),
}

/// Host/runtime boundary isolating caller authentication, value transfer, and referee
/// attestation verification from the core escrow state transitions.
///
/// Note: V2 currently embeds 96-byte BLS public keys and 48-byte BLS signatures in its
/// record, index, and 352-byte attestation types; migrating to Account Framework or
/// post-quantum signatures will evolve both this adapter and the core key/attestation types.
pub trait EscrowHost {
    fn chain_id(&self) -> u8;
    fn self_id(&self) -> ContractId;
    fn block_height(&self) -> u64;
    fn require_direct_call(&self) -> Result<(), EscrowError>;
    fn public_sender(&self) -> Result<PublicKey, EscrowError>;
    fn self_owner_raw(&self) -> [u8; 96];
    fn take_deposit(&mut self, lux: u64) -> Result<(), EscrowError>;
    fn send_payout(&mut self, recipient: PublicKey, amount: u64) -> Result<(), EscrowError>;
    fn verify_referee(
        &self,
        scheme: u8,
        version: u8,
        message: Vec<u8>,
        referee_pk: PublicKey,
        signature: Signature,
    ) -> Result<(), EscrowError>;
    fn sha256(&self, preimage: Vec<u8>) -> [u8; 32];
    fn emit_event(&mut self, topic: &'static str, event: EscrowEvent);
}

/// Application-agnostic, reusable 1v1 escrow state machine.
pub struct EscrowCore {
    config: Option<InitArgs>,
    paused: bool,
    total_locked_lux: u64,
    /// Permanent record of every created match (never pruned, preserving replay protection).
    matches: BTreeMap<[u8; 32], MatchRecord>,
    /// Per-player index of matches currently holding `> 0 LUX` for that player.
    /// Keyed by `(canonical_compressed_pk_96, match_id)` for `O(log N + k)` recovery queries.
    funds_index: BTreeSet<([u8; 96], [u8; 32])>,
}

impl Default for EscrowCore {
    fn default() -> Self {
        Self::new()
    }
}

impl EscrowCore {
    pub const fn new() -> Self {
        Self {
            config: None,
            paused: false,
            total_locked_lux: 0,
            matches: BTreeMap::new(),
            funds_index: BTreeSet::new(),
        }
    }

    pub fn init(&mut self, host: &impl EscrowHost, args: InitArgs) -> Result<(), EscrowError> {
        if self.config.is_some() {
            return Err(EscrowError::AlreadyInitialized);
        }
        if host.chain_id() != args.expected_chain_id {
            return Err(EscrowError::WrongChain);
        }
        if args.app_id == [0u8; 32] {
            return Err(EscrowError::InvalidAppId);
        }
        if canonical_pk_bytes(&args.referee_pk).is_none() || !args.referee_pk.is_valid() {
            return Err(EscrowError::InvalidPublicKey);
        }
        let t = args.timing;
        if t.join_window_blocks == 0
            || t.max_game_blocks == 0
            || t.verification_hold_blocks == 0
            || t.outage_margin_blocks == 0
            || t.join_window_blocks > MAX_JOIN_WINDOW_BLOCKS
        {
            return Err(EscrowError::InvalidTiming);
        }
        let window = t.settlement_window().ok_or(EscrowError::InvalidTiming)?;
        if window > MAX_SETTLEMENT_WINDOW_BLOCKS {
            return Err(EscrowError::InvalidTiming);
        }
        if args.min_stake_lux == 0 {
            return Err(EscrowError::InvalidCaps);
        }
        let min_pot = args
            .min_stake_lux
            .checked_mul(2)
            .ok_or(EscrowError::InvalidCaps)?;
        if args.max_total_locked_lux > 0 && min_pot > args.max_total_locked_lux {
            return Err(EscrowError::InvalidCaps);
        }
        if args.max_stake_lux > 0 {
            if args.min_stake_lux > args.max_stake_lux {
                return Err(EscrowError::InvalidCaps);
            }
            let max_pot = args
                .max_stake_lux
                .checked_mul(2)
                .ok_or(EscrowError::InvalidCaps)?;
            if args.max_total_locked_lux > 0 && max_pot > args.max_total_locked_lux {
                return Err(EscrowError::InvalidCaps);
            }
        }
        self.config = Some(args);
        Ok(())
    }

    pub fn create_match(
        &mut self,
        host: &mut impl EscrowHost,
        args: CreateMatch,
    ) -> Result<[u8; 32], EscrowError> {
        let creator = direct_sender(host)?;
        let creator_bytes = canonical_pk_bytes(&creator).ok_or(EscrowError::InvalidPublicKey)?;
        let opponent_bytes =
            canonical_pk_bytes(&args.opponent).ok_or(EscrowError::InvalidPublicKey)?;
        let cfg = self.config()?;
        if self.paused {
            return Err(EscrowError::Paused);
        }
        if opponent_bytes == creator_bytes {
            return Err(EscrowError::SelfMatch);
        }
        if args.stake_lux < cfg.min_stake_lux {
            return Err(EscrowError::StakeOutOfRange);
        }
        if cfg.max_stake_lux > 0 && args.stake_lux > cfg.max_stake_lux {
            return Err(EscrowError::StakeOutOfRange);
        }
        let pot = args
            .stake_lux
            .checked_mul(2)
            .ok_or(EscrowError::StakeOutOfRange)?;
        let match_id = host.sha256(match_id_preimage(
            host.chain_id(),
            &cfg.app_id,
            &host.self_id(),
            &creator_bytes,
            &args.salt,
        ));
        if self.matches.contains_key(&match_id) {
            return Err(EscrowError::MatchExists);
        }
        // Check room for both seats, but lock only the creator's deposit now (ED-08).
        let projected = self
            .total_locked_lux
            .checked_add(pot)
            .ok_or(EscrowError::ContractCapExceeded)?;
        if cfg.max_total_locked_lux > 0 && projected > cfg.max_total_locked_lux {
            return Err(EscrowError::ContractCapExceeded);
        }
        let new_locked = self
            .total_locked_lux
            .checked_add(args.stake_lux)
            .ok_or(EscrowError::ContractCapExceeded)?;
        let now = host.block_height();
        let join_deadline = now
            .checked_add(cfg.timing.join_window_blocks)
            .ok_or(EscrowError::Overflow)?;
        let (player_a, player_b, player_a_lux, player_b_lux) = match args.creator_seat {
            Seat::A => (creator, args.opponent, args.stake_lux, 0),
            Seat::B => (args.opponent, creator, 0, args.stake_lux),
        };

        // Take deposit before committing state so failed deposits leave state untouched.
        host.take_deposit(args.stake_lux)?;

        self.total_locked_lux = new_locked;
        self.matches.insert(
            match_id,
            MatchRecord {
                player_a,
                player_b,
                creator_seat: args.creator_seat,
                state: MatchState::Created,
                resolution: Resolution::Pending,
                stake_lux: args.stake_lux,
                player_a_lux,
                player_b_lux,
                created_at: now,
                join_deadline,
                funded_at: 0,
                settlement_deadline: 0,
                verification_at: 0,
                transcript_hash: [0; 32],
            },
        );
        self.funds_index.insert((creator_bytes, match_id));
        host.emit_event(
            "match_created",
            EscrowEvent::MatchCreated(MatchCreated {
                match_id,
                player_a,
                player_b,
                creator_seat: args.creator_seat,
                stake_lux: args.stake_lux,
                join_deadline,
            }),
        );
        Ok(match_id)
    }

    pub fn join_match(
        &mut self,
        host: &mut impl EscrowHost,
        match_id: [u8; 32],
    ) -> Result<(), EscrowError> {
        let sender = direct_sender(host)?;
        let sender_bytes = canonical_pk_bytes(&sender).ok_or(EscrowError::InvalidPublicKey)?;
        if self.paused {
            return Err(EscrowError::Paused);
        }
        let now = host.block_height();
        let cfg = self.config()?;
        let window = cfg
            .timing
            .settlement_window()
            .ok_or(EscrowError::Overflow)?;
        let settlement_deadline = now.checked_add(window).ok_or(EscrowError::Overflow)?;
        let m = self
            .matches
            .get(&match_id)
            .ok_or(EscrowError::UnknownMatch)?;
        if m.state != MatchState::Created {
            return Err(EscrowError::WrongState);
        }
        if now >= m.join_deadline {
            return Err(EscrowError::JoinClosed);
        }
        let stake = m.stake_lux;
        let expected_opponent = match m.creator_seat {
            Seat::A => canonical_pk_bytes(&m.player_b).ok_or(EscrowError::InvalidPublicKey)?,
            Seat::B => canonical_pk_bytes(&m.player_a).ok_or(EscrowError::InvalidPublicKey)?,
        };
        if sender_bytes != expected_opponent {
            return Err(EscrowError::NotOpponent);
        }
        let new_locked = self
            .total_locked_lux
            .checked_add(stake)
            .ok_or(EscrowError::ContractCapExceeded)?;
        if cfg.max_total_locked_lux > 0 && new_locked > cfg.max_total_locked_lux {
            return Err(EscrowError::ContractCapExceeded);
        }

        host.take_deposit(stake)?;

        let m = self
            .matches
            .get_mut(&match_id)
            .ok_or(EscrowError::UnknownMatch)?;
        // Store the runtime-authenticated sender key so both funded seats hold verified keys.
        match m.creator_seat {
            Seat::A => {
                m.player_b = sender;
                m.player_b_lux = stake;
            }
            Seat::B => {
                m.player_a = sender;
                m.player_a_lux = stake;
            }
        }
        m.state = MatchState::Funded;
        m.funded_at = now;
        m.settlement_deadline = settlement_deadline;
        self.total_locked_lux = new_locked;
        self.funds_index.insert((sender_bytes, match_id));
        host.emit_event(
            "match_funded",
            EscrowEvent::MatchFunded(MatchFunded {
                match_id,
                settlement_deadline,
            }),
        );
        Ok(())
    }

    pub fn cancel_match(
        &mut self,
        host: &mut impl EscrowHost,
        match_id: [u8; 32],
    ) -> Result<(), EscrowError> {
        let sender = direct_sender(host)?;
        let sender_bytes = canonical_pk_bytes(&sender).ok_or(EscrowError::InvalidPublicKey)?;
        let m = self
            .matches
            .get_mut(&match_id)
            .ok_or(EscrowError::UnknownMatch)?;
        if m.state != MatchState::Created {
            return Err(EscrowError::WrongState);
        }
        let creator = match m.creator_seat {
            Seat::A => m.player_a,
            Seat::B => m.player_b,
        };
        let creator_bytes = canonical_pk_bytes(&creator).ok_or(EscrowError::InvalidPublicKey)?;
        if sender_bytes != creator_bytes {
            return Err(EscrowError::NotCreator);
        }
        close(host, m, match_id, MatchState::Void, Resolution::Cancelled);
        Ok(())
    }

    pub fn begin_verification(
        &mut self,
        host: &mut impl EscrowHost,
        args: VerificationArgs,
    ) -> Result<(), EscrowError> {
        host.require_direct_call()?;
        let cfg = self.config()?;
        let now = host.block_height();
        let m = self
            .matches
            .get(&args.match_id)
            .ok_or(EscrowError::UnknownMatch)?;
        if m.state != MatchState::Funded {
            return Err(EscrowError::WrongState);
        }
        if now >= m.settlement_deadline {
            return Err(EscrowError::SettlementClosed);
        }
        let player_a_bytes =
            canonical_pk_bytes(&m.player_a).ok_or(EscrowError::InvalidPublicKey)?;
        let player_b_bytes =
            canonical_pk_bytes(&m.player_b).ok_or(EscrowError::InvalidPublicKey)?;
        let contract_id = host.self_id();
        let msg = AttestationFields {
            scheme: args.scheme,
            version: args.version,
            chain_id: host.chain_id(),
            app_id: &cfg.app_id,
            contract_id: &contract_id,
            match_id: &args.match_id,
            player_a: &player_a_bytes,
            player_b: &player_b_bytes,
            stake_per_player: m.stake_lux,
            transcript_hash: &args.transcript_hash,
        }
        .verification_message();
        host.verify_referee(
            args.scheme,
            args.version,
            msg,
            cfg.referee_pk,
            args.signature,
        )?;

        let m = self
            .matches
            .get_mut(&args.match_id)
            .ok_or(EscrowError::UnknownMatch)?;
        m.state = MatchState::Verification;
        m.verification_at = now;
        m.transcript_hash = args.transcript_hash;
        host.emit_event(
            "verification_started",
            EscrowEvent::VerificationStarted(VerificationStarted {
                match_id: args.match_id,
                transcript_hash: args.transcript_hash,
            }),
        );
        Ok(())
    }

    pub fn settle(
        &mut self,
        host: &mut impl EscrowHost,
        args: SettleArgs,
    ) -> Result<(), EscrowError> {
        host.require_direct_call()?;
        let cfg = self.config()?;
        let now = host.block_height();
        let m = self
            .matches
            .get(&args.match_id)
            .ok_or(EscrowError::UnknownMatch)?;
        if !matches!(m.state, MatchState::Funded | MatchState::Verification) {
            return Err(EscrowError::WrongState);
        }
        if now >= m.settlement_deadline {
            return Err(EscrowError::SettlementClosed);
        }
        if m.state == MatchState::Verification && m.transcript_hash != args.transcript_hash {
            return Err(EscrowError::TranscriptHashMismatch);
        }
        let player_a_bytes =
            canonical_pk_bytes(&m.player_a).ok_or(EscrowError::InvalidPublicKey)?;
        let player_b_bytes =
            canonical_pk_bytes(&m.player_b).ok_or(EscrowError::InvalidPublicKey)?;
        let contract_id = host.self_id();
        let msg = AttestationFields {
            scheme: args.scheme,
            version: args.version,
            chain_id: host.chain_id(),
            app_id: &cfg.app_id,
            contract_id: &contract_id,
            match_id: &args.match_id,
            player_a: &player_a_bytes,
            player_b: &player_b_bytes,
            stake_per_player: m.stake_lux,
            transcript_hash: &args.transcript_hash,
        }
        .settle_message(args.outcome);
        host.verify_referee(
            args.scheme,
            args.version,
            msg,
            cfg.referee_pk,
            args.signature,
        )?;

        let m = self
            .matches
            .get_mut(&args.match_id)
            .ok_or(EscrowError::UnknownMatch)?;
        let (state, resolution) = match args.outcome {
            Outcome::AWins => {
                let pot = m
                    .player_a_lux
                    .checked_add(m.player_b_lux)
                    .ok_or(EscrowError::Overflow)?;
                m.player_a_lux = pot;
                m.player_b_lux = 0;
                self.funds_index.remove(&(player_b_bytes, args.match_id));
                (MatchState::Settled, Resolution::AWins)
            }
            Outcome::BWins => {
                let pot = m
                    .player_b_lux
                    .checked_add(m.player_a_lux)
                    .ok_or(EscrowError::Overflow)?;
                m.player_b_lux = pot;
                m.player_a_lux = 0;
                self.funds_index.remove(&(player_a_bytes, args.match_id));
                (MatchState::Settled, Resolution::BWins)
            }
            Outcome::Draw => (MatchState::Drawn, Resolution::Draw),
            Outcome::Void => (MatchState::Void, Resolution::Void),
        };
        m.transcript_hash = args.transcript_hash;
        close(host, m, args.match_id, state, resolution);
        Ok(())
    }

    pub fn expire(
        &mut self,
        host: &mut impl EscrowHost,
        match_id: [u8; 32],
    ) -> Result<(), EscrowError> {
        host.require_direct_call()?;
        let now = host.block_height();
        let m = self
            .matches
            .get_mut(&match_id)
            .ok_or(EscrowError::UnknownMatch)?;
        let deadline = match m.state {
            MatchState::Created => m.join_deadline,
            MatchState::Funded | MatchState::Verification => m.settlement_deadline,
            _ => return Err(EscrowError::WrongState),
        };
        if now < deadline {
            return Err(EscrowError::NotExpired);
        }
        close(host, m, match_id, MatchState::Expired, Resolution::Expired);
        Ok(())
    }

    pub fn claim(
        &mut self,
        host: &mut impl EscrowHost,
        match_id: [u8; 32],
    ) -> Result<(), EscrowError> {
        let sender = direct_sender(host)?;
        self.pay(host, match_id, sender)
    }

    pub fn claim_for(
        &mut self,
        host: &mut impl EscrowHost,
        match_id: [u8; 32],
        player: PublicKey,
    ) -> Result<(), EscrowError> {
        host.require_direct_call()?;
        self.pay(host, match_id, player)
    }

    pub fn set_paused(
        &mut self,
        host: &mut impl EscrowHost,
        paused: bool,
    ) -> Result<(), EscrowError> {
        let sender = direct_sender(host)?;
        let sender_bytes = canonical_pk_bytes(&sender).ok_or(EscrowError::InvalidPublicKey)?;
        let _ = self.config()?;
        if sender_bytes != host.self_owner_raw() {
            return Err(EscrowError::NotOwner);
        }
        self.paused = paused;
        host.emit_event(
            "pause_changed",
            EscrowEvent::PauseChanged(PauseChanged { paused }),
        );
        Ok(())
    }

    pub fn get_match(&self, match_id: [u8; 32]) -> Option<MatchRecord> {
        self.matches.get(&match_id).copied()
    }

    /// Returns matches where the contract currently holds `> 0 LUX` for `player`
    /// in `O(log(open_entries) + limit)` time via the per-player open-match index.
    ///
    /// Passing `limit == 0` defaults to `MAX_PAGE_SIZE` (500); larger values are clamped to 500.
    pub fn open_matches_for(
        &self,
        player: PublicKey,
        after: Option<[u8; 32]>,
        limit: u32,
    ) -> Result<FundsPage, EscrowError> {
        let player_bytes = canonical_pk_bytes(&player).ok_or(EscrowError::InvalidPublicKey)?;
        if after == Some([0xff; 32]) {
            return Ok(FundsPage {
                ids: Vec::new(),
                next: None,
            });
        }
        let take = if limit == 0 {
            MAX_PAGE_SIZE
        } else {
            (limit as usize).min(MAX_PAGE_SIZE)
        };
        let start = match after {
            None => Bound::Included((player_bytes, [0u8; 32])),
            Some(cursor) => Bound::Excluded((player_bytes, cursor)),
        };
        let end = Bound::Included((player_bytes, [0xffu8; 32]));
        let mut ids: Vec<[u8; 32]> = self
            .funds_index
            .range((start, end))
            .take(take + 1)
            .map(|(_, id)| *id)
            .collect();
        let next = if ids.len() > take {
            ids.pop();
            ids.last().copied()
        } else {
            None
        };
        Ok(FundsPage { ids, next })
    }

    pub fn get_status(&self, host: &impl EscrowHost) -> Result<EscrowStatus, EscrowError> {
        let c = self.config()?;
        Ok(EscrowStatus {
            chain_id: host.chain_id(),
            app_id: c.app_id,
            contract_id: host.self_id(),
            referee_pk: c.referee_pk,
            timing: c.timing,
            paused: self.paused,
            total_locked_lux: self.total_locked_lux,
            match_count: self.matches.len() as u64,
            open_index_entries: self.funds_index.len() as u64,
            min_stake_lux: c.min_stake_lux,
            max_stake_lux: c.max_stake_lux,
            max_total_locked_lux: c.max_total_locked_lux,
        })
    }

    pub fn total_locked_lux(&self) -> u64 {
        self.total_locked_lux
    }

    pub fn derive_match_id(
        &self,
        host: &impl EscrowHost,
        creator: PublicKey,
        salt: [u8; 32],
    ) -> Result<[u8; 32], EscrowError> {
        let cfg = self.config()?;
        let creator_bytes = canonical_pk_bytes(&creator).ok_or(EscrowError::InvalidPublicKey)?;
        Ok(host.sha256(match_id_preimage(
            host.chain_id(),
            &cfg.app_id,
            &host.self_id(),
            &creator_bytes,
            &salt,
        )))
    }

    fn config(&self) -> Result<InitArgs, EscrowError> {
        self.config.ok_or(EscrowError::NotInitialized)
    }

    fn pay(
        &mut self,
        host: &mut impl EscrowHost,
        match_id: [u8; 32],
        player: PublicKey,
    ) -> Result<(), EscrowError> {
        let player_bytes = canonical_pk_bytes(&player).ok_or(EscrowError::InvalidPublicKey)?;
        let m = self
            .matches
            .get_mut(&match_id)
            .ok_or(EscrowError::UnknownMatch)?;
        if !matches!(
            m.state,
            MatchState::Settled | MatchState::Drawn | MatchState::Void | MatchState::Expired
        ) {
            return Err(EscrowError::NotClaimable);
        }
        let a_bytes = canonical_pk_bytes(&m.player_a).ok_or(EscrowError::InvalidPublicKey)?;
        let b_bytes = canonical_pk_bytes(&m.player_b).ok_or(EscrowError::InvalidPublicKey)?;
        let (is_a, recipient) = if player_bytes == a_bytes {
            if player.to_raw_bytes() != m.player_a.to_raw_bytes() {
                return Err(EscrowError::InvalidPublicKey);
            }
            (true, m.player_a)
        } else if player_bytes == b_bytes {
            if player.to_raw_bytes() != m.player_b.to_raw_bytes() {
                return Err(EscrowError::InvalidPublicKey);
            }
            (false, m.player_b)
        } else {
            return Err(EscrowError::NotPlayer);
        };

        let prev_record = *m;
        let prev_locked = self.total_locked_lux;
        let amount = if is_a { m.player_a_lux } else { m.player_b_lux };
        if amount == 0 {
            return Err(EscrowError::NothingToClaim);
        }
        let new_locked = self
            .total_locked_lux
            .checked_sub(amount)
            .ok_or(EscrowError::LockedUnderflow)?;
        if is_a {
            m.player_a_lux = 0;
        } else {
            m.player_b_lux = 0;
        }
        if m.player_a_lux == 0 && m.player_b_lux == 0 {
            m.state = MatchState::Claimed;
        }
        self.total_locked_lux = new_locked;
        self.funds_index.remove(&(player_bytes, match_id));

        // Always pay out to the stored canonical recipient key, never the caller-supplied arg.
        if let Err(err) = host.send_payout(recipient, amount) {
            if let Some(record) = self.matches.get_mut(&match_id) {
                *record = prev_record;
            }
            self.total_locked_lux = prev_locked;
            self.funds_index.insert((player_bytes, match_id));
            return Err(err);
        }
        host.emit_event(
            "payout_claimed",
            EscrowEvent::PayoutClaimed(PayoutClaimed {
                match_id,
                player: recipient,
                amount_lux: amount,
            }),
        );
        Ok(())
    }
}

fn direct_sender(host: &impl EscrowHost) -> Result<PublicKey, EscrowError> {
    host.require_direct_call()?;
    host.public_sender()
}

fn close(
    host: &mut impl EscrowHost,
    m: &mut MatchRecord,
    match_id: [u8; 32],
    state: MatchState,
    resolution: Resolution,
) {
    m.state = state;
    m.resolution = resolution;
    let topic = match resolution {
        Resolution::AWins | Resolution::BWins => "match_settled",
        Resolution::Draw => "match_drawn",
        Resolution::Void => "match_voided",
        Resolution::Cancelled => "match_cancelled",
        Resolution::Expired => "match_expired",
        Resolution::Pending => unreachable!(),
    };
    host.emit_event(
        topic,
        EscrowEvent::MatchClosed(MatchClosed {
            match_id,
            resolution,
            player_a_lux: m.player_a_lux,
            player_b_lux: m.player_b_lux,
            transcript_hash: m.transcript_hash,
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use dusk_bytes::Serializable;
    use dusk_core::signatures::bls::SecretKey;
    use sha2::{Digest, Sha256};

    struct MockHost {
        sender: Option<PublicKey>,
        fail_deposit: bool,
        fail_payout: bool,
        payouts: Vec<(PublicKey, u64)>,
    }

    impl EscrowHost for MockHost {
        fn chain_id(&self) -> u8 {
            2
        }
        fn self_id(&self) -> ContractId {
            ContractId::from_bytes([0xce; 32])
        }
        fn block_height(&self) -> u64 {
            10
        }
        fn require_direct_call(&self) -> Result<(), EscrowError> {
            Ok(())
        }
        fn public_sender(&self) -> Result<PublicKey, EscrowError> {
            self.sender.ok_or(EscrowError::PublicAccountOnly)
        }
        fn self_owner_raw(&self) -> [u8; 96] {
            [0; 96]
        }
        fn take_deposit(&mut self, _lux: u64) -> Result<(), EscrowError> {
            (!self.fail_deposit)
                .then_some(())
                .ok_or(EscrowError::DepositRejected)
        }
        fn send_payout(&mut self, recipient: PublicKey, amount: u64) -> Result<(), EscrowError> {
            if self.fail_payout {
                return Err(EscrowError::PayoutRejected);
            }
            self.payouts.push((recipient, amount));
            Ok(())
        }
        fn verify_referee(
            &self,
            _: u8,
            _: u8,
            _: Vec<u8>,
            _: PublicKey,
            _: Signature,
        ) -> Result<(), EscrowError> {
            Ok(())
        }
        fn sha256(&self, preimage: Vec<u8>) -> [u8; 32] {
            Sha256::digest(preimage).into()
        }
        fn emit_event(&mut self, _: &'static str, _: EscrowEvent) {}
    }

    fn pk(i: u8) -> PublicKey {
        let mut b = [0u8; 32];
        b[0] = i;
        PublicKey::from(&SecretKey::from_bytes(&b).unwrap())
    }

    #[test]
    fn failed_deposit_or_payout_leaves_core_and_index_atomic() {
        let mut core = EscrowCore::new();
        let mut host = MockHost {
            sender: Some(pk(2)),
            fail_deposit: true,
            fail_payout: false,
            payouts: Vec::new(),
        };
        core.init(
            &host,
            InitArgs {
                referee_pk: pk(5),
                expected_chain_id: 2,
                app_id: [0xaa; 32],
                timing: Timing {
                    join_window_blocks: 20,
                    max_game_blocks: 20,
                    verification_hold_blocks: 10,
                    outage_margin_blocks: 10,
                },
                min_stake_lux: LUX_PER_DUSK,
                max_stake_lux: 10 * LUX_PER_DUSK,
                max_total_locked_lux: 100 * LUX_PER_DUSK,
            },
        )
        .unwrap();

        let create_args = CreateMatch {
            salt: [1; 32],
            opponent: pk(3),
            creator_seat: Seat::A,
            stake_lux: LUX_PER_DUSK,
        };
        assert_eq!(
            core.create_match(&mut host, create_args),
            Err(EscrowError::DepositRejected)
        );
        assert_eq!(core.total_locked_lux(), 0);
        assert!(
            core.open_matches_for(pk(2), None, 10)
                .unwrap()
                .ids
                .is_empty()
        );

        host.fail_deposit = false;
        let mid = core.create_match(&mut host, create_args).unwrap();
        core.cancel_match(&mut host, mid).unwrap();

        host.fail_payout = true;
        assert_eq!(core.claim(&mut host, mid), Err(EscrowError::PayoutRejected));
        assert_eq!(core.total_locked_lux(), LUX_PER_DUSK);
        assert_eq!(core.get_match(mid).unwrap().player_a_lux, LUX_PER_DUSK);
        assert_eq!(
            core.open_matches_for(pk(2), None, 10).unwrap().ids,
            alloc::vec![mid]
        );

        host.fail_payout = false;
        core.claim(&mut host, mid).unwrap();
        assert_eq!(core.total_locked_lux(), 0);
        assert!(
            core.open_matches_for(pk(2), None, 10)
                .unwrap()
                .ids
                .is_empty()
        );
        assert_eq!(host.payouts, alloc::vec![(pk(2), LUX_PER_DUSK)]);
    }
}
