use alloc::vec::Vec;
use bytecheck::CheckBytes;
use dusk_bytes::Serializable;
use dusk_core::abi::ContractId;
use dusk_core::signatures::bls::{PublicKey, Signature};
use dusk_forge::ContractEvent;
use rkyv::{Archive, Deserialize, Serialize};

pub const LUX_PER_DUSK: u64 = 1_000_000_000;
pub const MAX_JOIN_WINDOW_BLOCKS: u64 = 8_640;
pub const MAX_SETTLEMENT_WINDOW_BLOCKS: u64 = 8_640;
pub const MAX_PAGE_SIZE: usize = 500;

/// Attestation signature scheme identifier for BLS12-381 (G2 pubkey, G1 sig).
pub const SCHEME_BLS12_381: u8 = 1;
/// Wire/preimage version for V2 1v1 escrow attestations.
pub const ATTESTATION_VERSION: u8 = 2;

pub const SETTLE_DOMAIN: &[u8; 20] = b"ESCROW_1V1_SETTLE_V2";
pub const VERIFY_DOMAIN: &[u8; 20] = b"ESCROW_1V1_VERIFY_V2";
pub const MATCH_ID_DOMAIN: &[u8; 19] = b"ESCROW_1V1_MATCH_V2";

/// Fixed length of a V2 attestation preimage:
/// domain(20) + scheme(1) + version(1) + chain_id(1) + app_id(32) + contract_id(32)
/// + match_id(32) + player_a(96) + player_b(96) + stake_lux(8) + outcome(1) + transcript_hash(32).
pub const ATTESTATION_LEN: usize = 352;

/// Fixed length of a V2 match ID preimage:
/// domain(19) + chain_id(1) + app_id(32) + contract_id(32) + creator_pk(96) + salt(32).
pub const MATCH_ID_PREIMAGE_LEN: usize = 212;

macro_rules! abi_type {
    ($item:item) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Archive, Serialize, Deserialize)]
        #[archive_attr(derive(CheckBytes))]
        #[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
        $item
    };
}

abi_type! {
    /// Neutral seat identifier for a two-player match.
    pub enum Seat {
        A,
        B,
    }
}

abi_type! {
    /// Referee-attested match outcome.
    #[repr(u8)]
    pub enum Outcome {
        AWins = 1,
        BWins = 2,
        Draw = 3,
        Void = 4,
    }
}

abi_type! {
    pub enum MatchState {
        Created,
        Funded,
        Verification,
        Settled,
        Drawn,
        Void,
        Expired,
        Claimed,
    }
}

abi_type! {
    pub enum Resolution {
        Pending,
        AWins,
        BWins,
        Draw,
        Void,
        Expired,
        Cancelled,
    }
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
        /// Chain ID required at deploy time (checked against the host chain ID).
        pub expected_chain_id: u8,
        /// 32-byte application domain separator (must be non-zero).
        pub app_id: [u8; 32],
        pub timing: Timing,
        /// Minimum entry per player in LUX. Must be >= 1.
        pub min_stake_lux: u64,
        /// Maximum entry per player in LUX. `0` means uncapped (bounded only by u64 pot arithmetic).
        pub max_stake_lux: u64,
        /// Maximum total locked LUX across all open matches. `0` means uncapped.
        pub max_total_locked_lux: u64,
    }
}

abi_type! {
    #[cfg_attr(feature = "serde", serde(deny_unknown_fields))]
    pub struct CreateMatch {
        pub salt: [u8; 32],
        pub opponent: PublicKey,
        pub creator_seat: Seat,
        pub stake_lux: u64,
    }
}

abi_type! {
    #[cfg_attr(feature = "serde", serde(deny_unknown_fields))]
    pub struct VerificationArgs {
        pub match_id: [u8; 32],
        pub transcript_hash: [u8; 32],
        pub scheme: u8,
        pub version: u8,
        pub signature: Signature,
    }
}

abi_type! {
    #[cfg_attr(feature = "serde", serde(deny_unknown_fields))]
    pub struct SettleArgs {
        pub match_id: [u8; 32],
        pub outcome: Outcome,
        pub transcript_hash: [u8; 32],
        pub scheme: u8,
        pub version: u8,
        pub signature: Signature,
    }
}

abi_type! {
    pub struct MatchRecord {
        pub player_a: PublicKey,
        pub player_b: PublicKey,
        pub creator_seat: Seat,
        pub state: MatchState,
        pub resolution: Resolution,
        pub stake_lux: u64,
        pub player_a_lux: u64,
        pub player_b_lux: u64,
        pub created_at: u64,
        pub join_deadline: u64,
        pub funded_at: u64,
        pub settlement_deadline: u64,
        pub verification_at: u64,
        pub transcript_hash: [u8; 32],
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
        pub app_id: [u8; 32],
        pub contract_id: ContractId,
        pub referee_pk: PublicKey,
        pub timing: Timing,
        pub paused: bool,
        pub total_locked_lux: u64,
        pub match_count: u64,
        pub open_index_entries: u64,
        pub min_stake_lux: u64,
        pub max_stake_lux: u64,
        pub max_total_locked_lux: u64,
    }
}

abi_type! {
    pub struct MatchCreated {
        pub match_id: [u8; 32],
        pub player_a: PublicKey,
        pub player_b: PublicKey,
        pub creator_seat: Seat,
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
        pub transcript_hash: [u8; 32],
    }
}

abi_type! {
    pub struct MatchClosed {
        pub match_id: [u8; 32],
        pub resolution: Resolution,
        pub player_a_lux: u64,
        pub player_b_lux: u64,
        pub transcript_hash: [u8; 32],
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

/// Performs a constant-cost check on the raw infinity flag (`0`) and compressed flag bits
/// (`0b10`) suitable for gas-bounded WASM execution, returning the 96-byte compressed key.
///
/// Full curve and prime-order subgroup validation belongs to `PublicKey::is_valid()` at
/// deployment/host boundaries; funded match seats always overwrite the stored key with
/// the VM-authenticated `public_sender()`.
pub fn canonical_pk_bytes(pk: &PublicKey) -> Option<[u8; 96]> {
    let raw = pk.to_raw_bytes();
    // Reject the point at infinity and any non-canonical infinity flag value.
    if raw[raw.len() - 1] != 0 {
        return None;
    }
    let compressed = pk.to_bytes();
    // Compressed bit (7) must be set and infinity bit (6) must be clear.
    if (compressed[0] & 0b1100_0000) != 0b1000_0000 {
        return None;
    }
    Some(compressed)
}

pub struct AttestationFields<'a> {
    pub scheme: u8,
    pub version: u8,
    pub chain_id: u8,
    pub app_id: &'a [u8; 32],
    pub contract_id: &'a ContractId,
    pub match_id: &'a [u8; 32],
    pub player_a: &'a [u8; 96],
    pub player_b: &'a [u8; 96],
    pub stake_per_player: u64,
    pub transcript_hash: &'a [u8; 32],
}

impl AttestationFields<'_> {
    pub fn settle_message(&self, outcome: Outcome) -> Vec<u8> {
        self.encode(SETTLE_DOMAIN, outcome as u8)
    }

    pub fn verification_message(&self) -> Vec<u8> {
        self.encode(VERIFY_DOMAIN, 0)
    }

    fn encode(&self, domain: &[u8; 20], outcome: u8) -> Vec<u8> {
        let mut m = Vec::with_capacity(ATTESTATION_LEN);
        m.extend_from_slice(domain);
        m.push(self.scheme);
        m.push(self.version);
        m.push(self.chain_id);
        m.extend_from_slice(self.app_id);
        m.extend_from_slice(self.contract_id.as_bytes());
        m.extend_from_slice(self.match_id);
        m.extend_from_slice(self.player_a);
        m.extend_from_slice(self.player_b);
        m.extend_from_slice(&self.stake_per_player.to_le_bytes());
        m.push(outcome);
        m.extend_from_slice(self.transcript_hash);
        debug_assert_eq!(m.len(), ATTESTATION_LEN);
        m
    }
}

pub fn match_id_preimage(
    chain_id: u8,
    app_id: &[u8; 32],
    contract_id: &ContractId,
    creator_bytes: &[u8; 96],
    salt: &[u8; 32],
) -> Vec<u8> {
    let mut m = Vec::with_capacity(MATCH_ID_PREIMAGE_LEN);
    m.extend_from_slice(MATCH_ID_DOMAIN);
    m.push(chain_id);
    m.extend_from_slice(app_id);
    m.extend_from_slice(contract_id.as_bytes());
    m.extend_from_slice(creator_bytes);
    m.extend_from_slice(salt);
    debug_assert_eq!(m.len(), MATCH_ID_PREIMAGE_LEN);
    m
}
