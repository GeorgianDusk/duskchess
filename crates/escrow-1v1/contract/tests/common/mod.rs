//! Signed-transaction `dusk-vm` test harness for `escrow-1v1-contract`.
#![allow(dead_code)]

use std::path::PathBuf;
use std::process::Command;
use std::sync::{LazyLock, OnceLock};

pub use dusk_bytes::Serializable;
pub use dusk_core::{
    abi::ContractId,
    signatures::bls::{PublicKey, SecretKey},
    stake::STAKE_CONTRACT,
    transfer::{
        ContractToContract, TRANSFER_CONTRACT, Transaction, data::ContractCall,
        moonlight::AccountData,
    },
};
pub use dusk_vm::{
    ContractData, ExecutionConfig, Session, VM, execute,
    host_queries::{self, HardFork},
};
pub use escrow_1v1::*;
use rkyv::{Serialize, ser::serializers::AllocSerializer};
use sha2::{Digest, Sha256};

pub type Id = [u8; 32];

pub const ESC: ContractId = ContractId::from_bytes([0xe2; 32]);
pub const ESC_ALT: ContractId = ContractId::from_bytes([0xe3; 32]);
const ALICE: ContractId = ContractId::from_bytes([1; 32]);
const FORWARDER: ContractId = ContractId::from_bytes([0xfd; 32]);

const TRANSFER_WASM: &[u8] =
    include_bytes!("../../../../../contracts/chess-escrow/tests/fixtures/transfer_contract.wasm");
const ALICE_WASM: &[u8] =
    include_bytes!("../../../../../contracts/chess-escrow/tests/fixtures/alice.wasm");
const FORWARDER_WASM: &[u8] =
    include_bytes!("../../../../../contracts/chess-escrow/tests/fixtures/forwarder.wasm");

pub const GAS: u64 = 30_000_000;
pub const S: u64 = LUX_PER_DUSK;
pub const INITIAL: u64 = 200 * S;
pub const APP_ID: [u8; 32] = [0xa1; 32];
pub const APP_ID_ALT: [u8; 32] = [0xb2; 32];
pub const TIMING: Timing = Timing {
    join_window_blocks: 30,
    max_game_blocks: 24,
    verification_hold_blocks: 12,
    outage_margin_blocks: 24,
};
pub const OWNER: u8 = 1;
pub const REF: u8 = 5;
pub const HASH: Id = [0x22; 32];

fn contract_wasm() -> &'static [u8] {
    static WASM: OnceLock<Vec<u8>> = OnceLock::new();
    WASM.get_or_init(|| {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let target_dir = manifest_dir.join("target/wasm-contract");
        let status = Command::new("cargo")
            .current_dir(&manifest_dir)
            .env(
                "CARGO_ENCODED_RUSTFLAGS",
                "-C\x1flink-args=-zstack-size=65536\x1f-C\x1flink-args=--allow-undefined",
            )
            .args([
                "build",
                "--locked",
                "--release",
                "--features",
                "contract",
                "--target",
                "wasm32-unknown-unknown",
                "--target-dir",
            ])
            .arg(&target_dir)
            .status()
            .expect("failed to invoke cargo for wasm32 contract build");
        assert!(status.success(), "wasm32 contract build failed");
        let raw = target_dir.join("wasm32-unknown-unknown/release/escrow_1v1_contract.wasm");
        let opt = target_dir.join("wasm32-unknown-unknown/release/escrow_1v1_contract.opt.wasm");
        let res = Command::new("wasm-opt")
            .args(["-Oz", "--strip-debug"])
            .arg(&raw)
            .arg("-o")
            .arg(&opt)
            .status()
            .expect("wasm-opt is required so tests exercise the optimized contract binary");
        assert!(res.success(), "wasm-opt failed");
        std::fs::read(&opt).expect("failed to read optimized contract wasm")
    })
}

pub fn sk(i: u8) -> SecretKey {
    let mut b = [0u8; 32];
    b[0] = i;
    SecretKey::from_bytes(&b).unwrap()
}

pub fn pk(i: u8) -> PublicKey {
    static KEYS: LazyLock<[PublicKey; 6]> =
        LazyLock::new(|| std::array::from_fn(|j| PublicKey::from(&sk(j as u8 + 1))));
    KEYS[usize::from(i) - 1]
}

pub fn id_for(chain: u8, app_id: &[u8; 32], cid: &ContractId, creator: u8, salt: u8) -> Id {
    let creator_bytes = canonical_pk_bytes(&pk(creator)).unwrap();
    Sha256::digest(match_id_preimage(
        chain,
        app_id,
        cid,
        &creator_bytes,
        &[salt; 32],
    ))
    .into()
}

pub fn id(creator: u8, salt: u8) -> Id {
    id_for(2, &APP_ID, &ESC, creator, salt)
}

pub fn create(salt: u8) -> CreateMatch {
    CreateMatch {
        salt: [salt; 32],
        opponent: pk(3),
        creator_seat: Seat::A,
        stake_lux: S,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn fields_for<'a>(
    chain_id: u8,
    app_id: &'a [u8; 32],
    contract_id: &'a ContractId,
    m: &MatchRecord,
    mid: &'a Id,
    pa: &'a [u8; 96],
    pb: &'a [u8; 96],
    transcript_hash: &'a Id,
) -> AttestationFields<'a> {
    AttestationFields {
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        chain_id,
        app_id,
        contract_id,
        match_id: mid,
        player_a: pa,
        player_b: pb,
        stake_per_player: m.stake_lux,
        transcript_hash,
    }
}

pub fn settle_args(m: &MatchRecord, mid: Id, outcome: Outcome) -> SettleArgs {
    let (pa, pb) = (
        canonical_pk_bytes(&m.player_a).unwrap(),
        canonical_pk_bytes(&m.player_b).unwrap(),
    );
    let msg = fields_for(2, &APP_ID, &ESC, m, &mid, &pa, &pb, &HASH).settle_message(outcome);
    SettleArgs {
        match_id: mid,
        outcome,
        transcript_hash: HASH,
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        signature: sk(REF).sign(&msg),
    }
}

pub fn verify_args(m: &MatchRecord, mid: Id) -> VerificationArgs {
    let (pa, pb) = (
        canonical_pk_bytes(&m.player_a).unwrap(),
        canonical_pk_bytes(&m.player_b).unwrap(),
    );
    let msg = fields_for(2, &APP_ID, &ESC, m, &mid, &pa, &pb, &HASH).verification_message();
    VerificationArgs {
        match_id: mid,
        transcript_hash: HASH,
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        signature: sk(REF).sign(&msg),
    }
}

pub fn call_on<T: Serialize<AllocSerializer<1024>>>(
    cid: ContractId,
    name: &str,
    arg: T,
) -> ContractCall {
    ContractCall::new(cid, name).with_raw_args(rkyv::to_bytes::<_, 1024>(&arg).unwrap().to_vec())
}

pub fn call<T: Serialize<AllocSerializer<1024>>>(name: &str, arg: T) -> ContractCall {
    call_on(ESC, name, arg)
}

pub fn nested(name: &str, value: u64, data: Vec<u8>) -> ContractCall {
    call_on(
        ALICE,
        "contract_to_contract",
        ContractToContract {
            contract: ESC,
            value,
            fn_name: name.into(),
            data,
        },
    )
}

pub fn forwarded(c: &ContractCall) -> ContractCall {
    let mut raw = c.contract.as_bytes().to_vec();
    raw.extend((c.fn_name.len() as u32).to_le_bytes());
    raw.extend(c.fn_name.as_bytes());
    raw.resize(68, 0);
    raw.extend(&c.fn_args);
    ContractCall::new(FORWARDER, "forward").with_raw_args(raw)
}

pub fn default_init_args() -> InitArgs {
    InitArgs {
        referee_pk: pk(REF),
        expected_chain_id: 2,
        app_id: APP_ID,
        timing: TIMING,
        min_stake_lux: S,
        max_stake_lux: 10 * S,
        max_total_locked_lux: 100 * S,
    }
}

pub fn deploy_contract(
    s: &mut Session,
    cid: ContractId,
    args: &InitArgs,
) -> Result<ContractId, dusk_vm::Error> {
    s.deploy(
        contract_wasm(),
        ContractData::builder()
            .owner(pk(OWNER).to_bytes())
            .contract_id(cid)
            .init_arg(args),
        GAS,
    )
}

static GENESIS_CHAIN2: LazyLock<(VM, [u8; 32])> = LazyLock::new(|| genesis(2));

pub fn genesis(chain_id: u8) -> (VM, [u8; 32]) {
    let vm = VM::ephemeral().unwrap();
    let mut s = vm.genesis_session(chain_id);
    for (cid, code) in [
        (TRANSFER_CONTRACT, TRANSFER_WASM),
        (ALICE, ALICE_WASM),
        (FORWARDER, FORWARDER_WASM),
        (STAKE_CONTRACT, FORWARDER_WASM),
    ] {
        s.deploy(
            code,
            ContractData::builder()
                .owner(pk(OWNER).to_bytes())
                .contract_id(cid),
            u64::MAX,
        )
        .unwrap();
    }
    for i in 1..=6 {
        s.call::<_, ()>(
            TRANSFER_CONTRACT,
            "add_account_balance",
            &(pk(i), INITIAL),
            u64::MAX,
        )
        .unwrap();
    }
    s.call::<_, ()>(
        TRANSFER_CONTRACT,
        "add_contract_balance",
        &(ALICE, INITIAL),
        u64::MAX,
    )
    .unwrap();
    let base = s.commit().unwrap();
    (vm, base)
}

pub struct Chain {
    pub session: Session,
    pub chain_id: u8,
    pub height: u64,
    pub gas: [u64; 6],
    pub ids: Vec<Id>,
    pub config: ExecutionConfig,
}

impl Chain {
    pub fn new() -> Self {
        Self::with_init(default_init_args())
    }

    pub fn with_init(init: InitArgs) -> Self {
        let (vm, base) = &*GENESIS_CHAIN2;
        let mut session = vm.session(*base, 2, 1).unwrap();
        deploy_contract(&mut session, ESC, &init).unwrap();
        Self {
            session,
            chain_id: 2,
            height: 1,
            gas: [0; 6],
            ids: vec![],
            config: ExecutionConfig {
                with_public_sender: true,
                ..ExecutionConfig::DEFAULT
            },
        }
    }

    pub fn at(&mut self, h: u64) {
        assert!(h >= self.height);
        if h == self.height {
            return;
        }
        let vm = &GENESIS_CHAIN2.0;
        let old = std::mem::replace(&mut self.session, vm.genesis_session(self.chain_id));
        self.session = vm.session(old.commit().unwrap(), self.chain_id, h).unwrap();
        self.height = h;
    }

    pub fn account(&mut self, i: u8) -> AccountData {
        self.session
            .call(TRANSFER_CONTRACT, "account", &pk(i), GAS)
            .unwrap()
            .data
    }

    pub fn balance(&mut self, c: ContractId) -> u64 {
        self.session
            .call(TRANSFER_CONTRACT, "contract_balance", &c, GAS)
            .unwrap()
            .data
    }

    pub fn status(&mut self) -> EscrowStatus {
        self.session.call(ESC, "get_status", &(), GAS).unwrap().data
    }

    pub fn locked(&mut self) -> u64 {
        self.session
            .call(ESC, "total_locked_lux", &(), GAS)
            .unwrap()
            .data
    }

    pub fn open_matches_page(&mut self, player: u8, after: Option<Id>, limit: u32) -> FundsPage {
        self.session
            .call(ESC, "open_matches_for", &(pk(player), after, limit), GAS)
            .unwrap()
            .data
    }

    pub fn all_open_matches(&mut self, player: u8, page_size: u32) -> Vec<Id> {
        let (mut cursor, mut ids) = (None, Vec::new());
        for _ in 0..=self.ids.len() + 1 {
            let page = self.open_matches_page(player, cursor, page_size);
            if let Some(prev) = cursor {
                assert!(page.ids.iter().all(|id| *id > prev));
            }
            assert!(page.ids.windows(2).all(|w| w[0] < w[1]));
            ids.extend(page.ids);
            match page.next {
                None => return ids,
                Some(next) => {
                    assert!(cursor.is_none_or(|prev| next > prev));
                    cursor = Some(next);
                }
            }
        }
        panic!("open_matches_for paging did not terminate");
    }

    pub fn record(&mut self, mid: Id) -> MatchRecord {
        self.session
            .call::<_, Option<MatchRecord>>(ESC, "get_match", &mid, GAS)
            .unwrap()
            .data
            .unwrap()
    }

    pub fn principal(&mut self, i: u8) -> u64 {
        self.account(i).balance + self.gas[usize::from(i) - 1]
    }

    pub fn run(&mut self, i: u8, c: ContractCall, deposit: u64) -> Result<Vec<u8>, String> {
        let _guard = host_queries::set_hard_fork(HardFork::Aegis);
        let (name, target) = (c.fn_name.clone(), c.contract);
        let tx = Transaction::moonlight(
            &sk(i),
            None,
            0,
            deposit,
            GAS,
            1,
            self.account(i).nonce + 1,
            self.chain_id,
            Some(c),
        )
        .unwrap();
        let r = execute(&mut self.session, &tx, &self.config).expect("spendable transaction");
        self.gas[usize::from(i) - 1] += r.gas_spent;
        if let Ok(data) = &r.data {
            assert!(r.gas_spent < GAS / 2, "{name} used {}", r.gas_spent);
            if target == ESC && name == "create_match" {
                self.ids.push(data.as_slice().try_into().unwrap());
            }
        } else {
            assert_eq!(r.gas_spent, GAS);
        }
        r.data.map_err(|e| format!("{e:?}"))
    }

    pub fn ok<T: Serialize<AllocSerializer<1024>>>(&mut self, i: u8, name: &str, a: T, d: u64) {
        self.run(i, call(name, a), d).unwrap();
    }

    pub fn reject<T: Serialize<AllocSerializer<1024>>>(
        &mut self,
        i: u8,
        name: &str,
        a: T,
        d: u64,
        code: &str,
    ) {
        self.reject_call(i, call(name, a), d, code);
    }

    pub fn reject_call(&mut self, i: u8, c: ContractCall, d: u64, code: &str) {
        let before = self.snapshot();
        let nonce = self.account(i).nonce;
        let err = self.run(i, c, d).unwrap_err();
        assert!(err.contains(code), "wanted {code}, got {err}");
        assert_eq!(self.snapshot(), before);
        assert_eq!(self.account(i).nonce, nonce + 1);
    }

    fn snapshot(&mut self) -> (EscrowStatus, [u64; 3], Vec<MatchRecord>, Vec<u64>) {
        (
            self.status(),
            [ESC, ALICE, FORWARDER].map(|c| self.balance(c)),
            self.ids.clone().iter().map(|m| self.record(*m)).collect(),
            (1..=6).map(|p| self.principal(p)).collect(),
        )
    }

    pub fn open(&mut self, salt: u8) -> Id {
        self.ok(2, "create_match", create(salt), S);
        let mid = id(2, salt);
        assert_eq!(self.ids.last(), Some(&mid));
        mid
    }

    pub fn fund(&mut self, salt: u8) -> Id {
        let mid = self.open(salt);
        self.ok(3, "join_match", mid, S);
        mid
    }

    pub fn resolve(&mut self, mid: Id, outcome: Outcome) {
        let args = settle_args(&self.record(mid), mid, outcome);
        self.ok(4, "settle", args, 0);
    }
}
