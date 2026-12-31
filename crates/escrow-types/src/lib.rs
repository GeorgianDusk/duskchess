#![no_std]
extern crate alloc;

use alloc::vec::Vec;
use bytecheck::CheckBytes;
use dusk_bytes::Serializable;
use dusk_core::abi::ContractId;
use dusk_core::signatures::bls::{PublicKey, Signature};
use dusk_forge::ContractEvent;
use rkyv::{Archive, Deserialize, Serialize};

pub const LUX_PER_DUSK: u64 = 1_000_000_000;
pub const DEFAULT_STAKE_LUX: u64 = LUX_PER_DUSK;
pub const MAX_STAKE_LUX: u64 = 2 * LUX_PER_DUSK;
pub const MAX_TOTAL_LOCKED_LUX: u64 = 100 * LUX_PER_DUSK;
pub const REQUIRED_CHAIN_ID: u8 = 2;
pub const MAX_JOIN_WINDOW_BLOCKS: u64 = 8_640;
pub const MAX_SETTLEMENT_WINDOW_BLOCKS: u64 = 8_640;

pub const SETTLE_DOMAIN: &[u8; 19] = b"DUSKCHESS_ESCROW_V1";
pub const VERIFY_DOMAIN: &[u8; 19] = b"DUSKCHESS_VERIFY_V1";
pub const MATCH_ID_DOMAIN: &[u8; 18] = b"DUSKCHESS_MATCH_V1";
pub const ATTESTATION_LEN: usize = 317;

macro_rules! abi_type {
    ($item:item) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Archive, Serialize, Deserialize)]
        #[archive_attr(derive(CheckBytes))]
        #[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
        $item
    };
}

abi_type! { pub enum Side { White, Black } }

abi_type! {
#[repr(u8)]
pub enum Outcome { WhiteWin = 1, BlackWin = 2, Draw = 3, Void = 4 }
}

abi_type! {
pub enum MatchState { Created, Funded, Verification, Settled, Drawn, Void, Expired, Claimed }
}

abi_type! {
pub enum Resolution { Pending, WhiteWin, BlackWin, Draw, Void, Expired, Cancelled }
}

abi_type! {
#[cfg_attr(feature = "serde", serde(deny_unknown_fields))]
pub struct Timing {
    pub join_window_blocks: u64,
    pub max_game_blocks: u64,
    pub verification_hold_blocks: u64,
    pub outage_margin_blocks: u64,
}
}

impl Timing {
    pub fn settlement_window(&self) -> Option<u64> {
        self.max_game_blocks
            .checked_add(self.verification_hold_blocks)?
            .checked_add(self.outage_margin_blocks)
    }
}

abi_type! {
#[cfg_attr(feature = "serde", serde(deny_unknown_fields))]
pub struct InitArgs {
    pub referee_pk: PublicKey,
    pub timing: Timing,
    /// Maximum entry per player in LUX. `0` means uncapped (bounded only by u64 arithmetic).
    pub max_stake_lux: u64,
    /// Maximum total locked LUX across all open matches. `0` means uncapped (bounded only by u64 arithmetic).
    pub max_total_locked_lux: u64,
}
}

abi_type! {
#[cfg_attr(feature = "serde", serde(deny_unknown_fields))]
pub struct CreateMatch {
    pub salt: [u8; 32],
    pub opponent: PublicKey,
    pub creator_side: Side,
    pub stake_lux: u64,
}
}

abi_type! {
#[cfg_attr(feature = "serde", serde(deny_unknown_fields))]
pub struct VerificationArgs {
    pub match_id: [u8; 32],
    pub game_hash: [u8; 32],
    pub signature: Signature,
}
}

abi_type! {
#[cfg_attr(feature = "serde", serde(deny_unknown_fields))]
pub struct SettleArgs {
    pub match_id: [u8; 32],
    pub outcome: Outcome,
    pub game_hash: [u8; 32],
    pub signature: Signature,
}
}

abi_type! {
pub struct MatchRecord {
    pub white: PublicKey,
    pub black: PublicKey,
    pub creator_side: Side,
    pub state: MatchState,
    pub resolution: Resolution,
    pub stake_lux: u64,
    pub white_lux: u64,
    pub black_lux: u64,
    pub created_at: u64,
    pub join_deadline: u64,
    pub funded_at: u64,
    pub settlement_deadline: u64,
    pub verification_at: u64,
    pub game_hash: [u8; 32],
}
}

#[derive(Debug, Clone, PartialEq, Eq, Archive, Serialize, Deserialize)]
#[archive_attr(derive(CheckBytes))]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct FundsPage {
    pub ids: Vec<[u8; 32]>,
    pub next: Option<[u8; 32]>,
}

abi_type! {
pub struct EscrowStatus {
    pub chain_id: u8,
    pub contract_id: ContractId,
    pub referee_pk: PublicKey,
    pub timing: Timing,
    pub paused: bool,
    pub total_locked_lux: u64,
    pub match_count: u64,
    pub max_stake_lux: u64,
    pub max_total_locked_lux: u64,
}
}

abi_type! {
pub struct MatchCreated {
    pub match_id: [u8; 32],
    pub white: PublicKey,
    pub black: PublicKey,
    pub creator_side: Side,
    pub stake_lux: u64,
    pub join_deadline: u64,
}
}
abi_type! {
pub struct MatchFunded {
    pub match_id: [u8; 32],
    pub settlement_deadline: u64,
}
}
abi_type! {
pub struct VerificationStarted {
    pub match_id: [u8; 32],
    pub game_hash: [u8; 32],
}
}
abi_type! {
pub struct MatchClosed {
    pub match_id: [u8; 32],
    pub resolution: Resolution,
    pub white_lux: u64,
    pub black_lux: u64,
    pub game_hash: [u8; 32],
}
}
abi_type! {
pub struct PayoutClaimed {
    pub match_id: [u8; 32],
    pub player: PublicKey,
    pub amount_lux: u64,
}
}
abi_type! {
pub struct PauseChanged {
    pub paused: bool,
}
}

impl ContractEvent for MatchCreated {
    const TOPICS: &'static [&'static str] = &["match_created"];
}
impl ContractEvent for MatchFunded {
    const TOPICS: &'static [&'static str] = &["match_funded"];
}
impl ContractEvent for VerificationStarted {
    const TOPICS: &'static [&'static str] = &["verification_started"];
}
impl ContractEvent for MatchClosed {
    const TOPICS: &'static [&'static str] = &[
        "match_settled",
        "match_drawn",
        "match_voided",
        "match_expired",
        "match_cancelled",
    ];
}
impl ContractEvent for PayoutClaimed {
    const TOPICS: &'static [&'static str] = &["payout_claimed"];
}
impl ContractEvent for PauseChanged {
    const TOPICS: &'static [&'static str] = &["pause_changed"];
}

/// The 96 canonical bytes of an account key.
pub fn pk_bytes(pk: &PublicKey) -> [u8; 96] {
    pk.to_bytes()
}

pub struct AttestationFields<'a> {
    pub chain_id: u8,
    pub contract_id: &'a ContractId,
    pub match_id: &'a [u8; 32],
    pub white: &'a PublicKey,
    pub black: &'a PublicKey,
    pub stake_per_player: u64,
    pub game_hash: &'a [u8; 32],
}

impl AttestationFields<'_> {
    pub fn settle_message(&self, outcome: Outcome) -> Vec<u8> {
        self.encode(SETTLE_DOMAIN, outcome as u8)
    }
    pub fn verification_message(&self) -> Vec<u8> {
        self.encode(VERIFY_DOMAIN, 0)
    }
    fn encode(&self, domain: &[u8; 19], outcome: u8) -> Vec<u8> {
        let mut m = Vec::with_capacity(ATTESTATION_LEN);
        m.extend_from_slice(domain);
        m.push(self.chain_id);
        m.extend_from_slice(self.contract_id.as_bytes());
        m.extend_from_slice(self.match_id);
        m.extend_from_slice(&self.white.to_bytes());
        m.extend_from_slice(&self.black.to_bytes());
        m.extend_from_slice(&self.stake_per_player.to_le_bytes());
        m.push(outcome);
        m.extend_from_slice(self.game_hash);
        m
    }
}

pub fn match_id_preimage(
    contract_id: &ContractId,
    creator: &PublicKey,
    salt: &[u8; 32],
) -> Vec<u8> {
    let mut m = Vec::with_capacity(178);
    m.extend_from_slice(MATCH_ID_DOMAIN);
    m.extend_from_slice(contract_id.as_bytes());
    m.extend_from_slice(&creator.to_bytes());
    m.extend_from_slice(salt);
    m
}
