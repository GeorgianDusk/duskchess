#![no_std]
#![cfg(target_family = "wasm")]

extern crate alloc;

#[dusk_forge::contract(events = [
    MatchCreated, MatchFunded, VerificationStarted, MatchClosed, PayoutClaimed, PauseChanged,
])]
mod escrow_1v1_contract {
    use alloc::vec::Vec;

    use dusk_core::abi;
    use dusk_core::abi::ContractId;
    use dusk_core::signatures::bls::{PublicKey, Signature};
    use dusk_core::transfer::{ContractToAccount, TRANSFER_CONTRACT};
    use escrow_1v1::{
        ATTESTATION_VERSION, CreateMatch, EscrowCore, EscrowError, EscrowEvent, EscrowHost,
        EscrowStatus, FundsPage, InitArgs, MatchClosed, MatchCreated, MatchFunded, MatchRecord,
        PauseChanged, PayoutClaimed, SCHEME_BLS12_381, SettleArgs, VerificationArgs,
        VerificationStarted,
    };

    /// Dusk Moonlight/Transfer host adapter isolating the four runtime seams
    /// (caller auth, deposit intake, payout dispatch, referee verification).
    struct WasmMoonlightHost;

    impl EscrowHost for WasmMoonlightHost {
        fn chain_id(&self) -> u8 {
            abi::chain_id()
        }

        fn self_id(&self) -> ContractId {
            abi::self_id()
        }

        fn block_height(&self) -> u64 {
            abi::block_height()
        }

        fn require_direct_call(&self) -> Result<(), EscrowError> {
            if abi::callstack().as_slice() == [TRANSFER_CONTRACT] {
                Ok(())
            } else {
                Err(EscrowError::DirectCallOnly)
            }
        }

        fn public_sender(&self) -> Result<PublicKey, EscrowError> {
            abi::public_sender().ok_or(EscrowError::PublicAccountOnly)
        }

        fn self_owner_raw(&self) -> [u8; 96] {
            abi::self_owner_raw()
        }

        fn take_deposit(&mut self, lux: u64) -> Result<(), EscrowError> {
            abi::call::<_, ()>(TRANSFER_CONTRACT, "deposit", &lux)
                .map_err(|_| EscrowError::DepositRejected)
        }

        fn send_payout(&mut self, recipient: PublicKey, amount: u64) -> Result<(), EscrowError> {
            abi::call::<_, ()>(
                TRANSFER_CONTRACT,
                "contract_to_account",
                &ContractToAccount {
                    account: recipient,
                    value: amount,
                },
            )
            .map_err(|_| EscrowError::PayoutRejected)
        }

        fn verify_referee(
            &self,
            scheme: u8,
            version: u8,
            message: Vec<u8>,
            referee_pk: PublicKey,
            signature: Signature,
        ) -> Result<(), EscrowError> {
            if scheme != SCHEME_BLS12_381 || version != ATTESTATION_VERSION {
                return Err(EscrowError::UnsupportedAttestation);
            }
            if abi::verify_bls(message, referee_pk, signature) {
                Ok(())
            } else {
                Err(EscrowError::BadAttestation)
            }
        }

        fn sha256(&self, preimage: Vec<u8>) -> [u8; 32] {
            abi::sha256(preimage)
        }

        fn emit_event(&mut self, topic: &'static str, event: EscrowEvent) {
            match event {
                EscrowEvent::MatchCreated(e @ MatchCreated { .. }) => abi::emit(topic, e),
                EscrowEvent::MatchFunded(e @ MatchFunded { .. }) => abi::emit(topic, e),
                EscrowEvent::VerificationStarted(e @ VerificationStarted { .. }) => {
                    abi::emit(topic, e)
                }
                EscrowEvent::MatchClosed(e @ MatchClosed { .. }) => abi::emit(topic, e),
                EscrowEvent::PayoutClaimed(e @ PayoutClaimed { .. }) => abi::emit(topic, e),
                EscrowEvent::PauseChanged(e @ PauseChanged { .. }) => abi::emit(topic, e),
            }
        }
    }

    pub struct Escrow1v1Contract {
        core: EscrowCore,
    }

    impl Escrow1v1Contract {
        pub const fn new() -> Self {
            Self {
                core: EscrowCore::new(),
            }
        }

        /// Deploy-time configuration. The VM refuses any later call to `init`.
        pub fn init(&mut self, args: InitArgs) {
            unwrap_or_panic(self.core.init(&WasmMoonlightHost, args));
        }

        /// Creates a match and takes the creator's stake in the same transaction.
        pub fn create_match(&mut self, args: CreateMatch) -> [u8; 32] {
            unwrap_or_panic(self.core.create_match(&mut WasmMoonlightHost, args))
        }

        /// The named opponent funds the second seat. Fixes `settlement_deadline` for good.
        pub fn join_match(&mut self, match_id: [u8; 32]) {
            unwrap_or_panic(self.core.join_match(&mut WasmMoonlightHost, match_id));
        }

        /// The creator takes back an unjoined match. Works while paused.
        pub fn cancel_match(&mut self, match_id: [u8; 32]) {
            unwrap_or_panic(self.core.cancel_match(&mut WasmMoonlightHost, match_id));
        }

        /// Commits the finished game's transcript hash. Never moves a deadline.
        pub fn begin_verification(&mut self, args: VerificationArgs) {
            unwrap_or_panic(self.core.begin_verification(&mut WasmMoonlightHost, args));
        }

        /// Applies the referee's signed outcome. Anyone may submit it. Moves no DUSK.
        pub fn settle(&mut self, args: SettleArgs) {
            unwrap_or_panic(self.core.settle(&mut WasmMoonlightHost, args));
        }

        /// Permissionless refund path after join or settlement deadlines pass.
        pub fn expire(&mut self, match_id: [u8; 32]) {
            unwrap_or_panic(self.core.expire(&mut WasmMoonlightHost, match_id));
        }

        /// Pays the caller's own entitlement.
        pub fn claim(&mut self, match_id: [u8; 32]) {
            unwrap_or_panic(self.core.claim(&mut WasmMoonlightHost, match_id));
        }

        /// Pays a recorded player's entitlement to that player. Anyone may submit it.
        pub fn claim_for(&mut self, match_id: [u8; 32], player: PublicKey) {
            unwrap_or_panic(
                self.core
                    .claim_for(&mut WasmMoonlightHost, match_id, player),
            );
        }

        /// Owner only. Blocks `create_match` and `join_match`, nothing else.
        pub fn set_paused(&mut self, paused: bool) {
            unwrap_or_panic(self.core.set_paused(&mut WasmMoonlightHost, paused));
        }

        pub fn get_match(&self, match_id: [u8; 32]) -> Option<MatchRecord> {
            self.core.get_match(match_id)
        }

        /// Per-player indexed query for matches currently holding LUX for `player`.
        pub fn open_matches_for(
            &self,
            player: PublicKey,
            after: Option<[u8; 32]>,
            limit: u32,
        ) -> FundsPage {
            unwrap_or_panic(self.core.open_matches_for(player, after, limit))
        }

        pub fn get_status(&self) -> EscrowStatus {
            unwrap_or_panic(self.core.get_status(&WasmMoonlightHost))
        }

        pub fn total_locked_lux(&self) -> u64 {
            self.core.total_locked_lux()
        }

        pub fn derive_match_id(&self, creator: PublicKey, salt: [u8; 32]) -> [u8; 32] {
            unwrap_or_panic(self.core.derive_match_id(&WasmMoonlightHost, creator, salt))
        }
    }

    fn unwrap_or_panic<T>(res: Result<T, EscrowError>) -> T {
        match res {
            Ok(v) => v,
            Err(e) => panic!("{}", e.as_str()),
        }
    }
}
