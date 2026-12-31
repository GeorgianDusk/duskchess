//! Common signed-transaction harness for the scenario and model tests.
#![allow(dead_code, unused_imports)]
pub use dusk_bytes::Serializable;
pub use dusk_core::{
    abi::{ContractId, Metadata},
    signatures::bls::{PublicKey, SecretKey},
    stake::STAKE_CONTRACT,
    transfer::{
        ContractToContract, ReceiveFromContract, TRANSFER_CONTRACT, Transaction,
        data::ContractCall, moonlight::AccountData,
    },
};
pub use dusk_vm::{
    ContractData, ExecutionConfig, Session, VM, execute,
    host_queries::{self, HardFork},
};
pub use escrow_types::*;
use rkyv::{Serialize, ser::serializers::AllocSerializer};
use sha2::{Digest, Sha256};
pub type Id = [u8; 32];
pub const ESC: ContractId = ContractId::from_bytes([0xce; 32]);
/// All ones, so the ID bytes that end a `ReceiveFromContract` also decode as
/// `bool`, `Side`, `Outcome` and point flags. See `a02_nested_*`.
pub const ALICE: ContractId = ContractId::from_bytes([1; 32]);
pub const FORWARDER: ContractId = ContractId::from_bytes([0xfd; 32]);
pub const WASM: &[u8] = include_bytes!("../../artifacts/chess_escrow.opt.wasm");
const FORWARDER_WASM: &[u8] = include_bytes!("../fixtures/forwarder.wasm");
pub const GAS: u64 = 30_000_000;
pub const S: u64 = LUX_PER_DUSK;
pub const INITIAL: u64 = 100 * S;
pub const TIMING: Timing = Timing {
    join_window_blocks: 30,
    max_game_blocks: 24,
    verification_hold_blocks: 12,
    outage_margin_blocks: 24,
};
pub const OWNER: u8 = 1;
pub const REF: u8 = 5;
pub const HASH: Id = [0x22; 32];

pub fn sk(i: u8) -> SecretKey {
    let mut b = [0; 32];
    b[0] = i;
    SecretKey::from_bytes(&b).unwrap()
}
pub fn pk(i: u8) -> PublicKey {
    static KEYS: std::sync::LazyLock<[PublicKey; 6]> =
        std::sync::LazyLock::new(|| std::array::from_fn(|j| PublicKey::from(&sk(j as u8 + 1))));
    KEYS[usize::from(i) - 1]
}
pub fn id(i: u8, salt: u8) -> Id {
    Sha256::digest(match_id_preimage(&ESC, &pk(i), &[salt; 32])).into()
}
pub fn create(salt: u8) -> CreateMatch {
    CreateMatch {
        salt: [salt; 32],
        opponent: pk(3),
        creator_side: Side::White,
        stake_lux: S,
    }
}
pub fn fields<'a>(m: &'a MatchRecord, mid: &'a Id) -> AttestationFields<'a> {
    AttestationFields {
        chain_id: 2,
        contract_id: &ESC,
        match_id: mid,
        white: &m.white,
        black: &m.black,
        stake_per_player: m.stake_lux,
        game_hash: &HASH,
    }
}
pub fn settle(m: &MatchRecord, mid: Id, outcome: Outcome) -> SettleArgs {
    SettleArgs {
        match_id: mid,
        outcome,
        game_hash: HASH,
        signature: sk(REF).sign(&fields(m, &mid).settle_message(outcome)),
    }
}
pub fn verify(m: &MatchRecord, mid: Id) -> VerificationArgs {
    VerificationArgs {
        match_id: mid,
        game_hash: HASH,
        signature: sk(REF).sign(&fields(m, &mid).verification_message()),
    }
}
pub fn call<T: Serialize<AllocSerializer<1024>>>(name: &str, arg: T) -> ContractCall {
    ContractCall::new(ESC, name).with_raw_args(rkyv::to_bytes::<_, 1024>(&arg).unwrap().to_vec())
}
pub fn nested(name: &str, value: u64, data: Vec<u8>) -> ContractCall {
    let mut c = call(
        "contract_to_contract",
        ContractToContract {
            contract: ESC,
            value,
            fn_name: name.into(),
            data,
        },
    );
    c.contract = ALICE;
    c
}
fn relay(function: &str, target: ContractId, name: &str, args: &[u8]) -> ContractCall {
    let mut raw = target.as_bytes().to_vec();
    raw.extend((name.len() as u32).to_le_bytes());
    raw.extend(name.as_bytes());
    raw.resize(68, 0);
    raw.extend(args);
    ContractCall::new(FORWARDER, function).with_raw_args(raw)
}
/// `c` sent through a contract that calls the escrow itself, without Transfer.
pub fn forwarded(c: &ContractCall) -> ContractCall {
    relay("forward", c.contract, &c.fn_name, &c.fn_args)
}
/// Takes LUX from the escrow behind its back. Transfer allows that only to the stake
/// contract, so the fixture genesis puts a forwarder at that ID.
pub fn drain(lux: u64) -> ContractCall {
    let args = rkyv::to_bytes::<_, 64>(&(ESC, lux)).unwrap();
    let mut c = relay("forward", TRANSFER_CONTRACT, "sub_contract_balance", &args);
    c.contract = STAKE_CONTRACT;
    c
}
/// A VM host query, run inside a contract.
pub fn query<T: Serialize<AllocSerializer<1024>>>(name: &str, arg: T) -> ContractCall {
    relay(
        "query",
        ESC,
        name,
        &rkyv::to_bytes::<_, 1024>(&arg).unwrap(),
    )
}
/// The escrow with no init argument at all.
pub fn deploy_without_args(s: &mut Session) -> Result<ContractId, dusk_vm::Error> {
    s.deploy(
        WASM,
        ContractData::builder()
            .owner(pk(OWNER).to_bytes())
            .contract_id(ESC),
        u64::MAX,
    )
}
pub fn deploy(s: &mut Session, timing: Timing) -> Result<ContractId, dusk_vm::Error> {
    deploy_with_caps(s, timing, MAX_STAKE_LUX, MAX_TOTAL_LOCKED_LUX)
}
pub fn deploy_with_caps(
    s: &mut Session,
    timing: Timing,
    max_stake_lux: u64,
    max_total_locked_lux: u64,
) -> Result<ContractId, dusk_vm::Error> {
    s.deploy(
        WASM,
        ContractData::builder()
            .owner(pk(OWNER).to_bytes())
            .contract_id(ESC)
            .init_arg(&InitArgs {
                referee_pk: pk(REF),
                timing,
                max_stake_lux,
                max_total_locked_lux,
            }),
        GAS,
    )
}
/// One VM and one committed genesis per test binary. Each `Chain` branches off it.
static GENESIS: std::sync::LazyLock<(VM, [u8; 32])> = std::sync::LazyLock::new(genesis);

fn genesis() -> (VM, [u8; 32]) {
    let vm = VM::ephemeral().unwrap();
    let mut s = vm.genesis_session(2);
    for (cid, code) in [
        (
            TRANSFER_CONTRACT,
            include_bytes!("../fixtures/transfer_contract.wasm").as_slice(),
        ),
        (ALICE, include_bytes!("../fixtures/alice.wasm").as_slice()),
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
    pub height: u64,
    pub gas: [u64; 6],
    pub ids: Vec<Id>,
    pub config: ExecutionConfig,
    pub value: u64,
    pub gas_limit: u64,
    pub events: Vec<String>,
}
impl Chain {
    pub fn new() -> Self {
        Self::with_caps(MAX_STAKE_LUX, MAX_TOTAL_LOCKED_LUX, INITIAL)
    }
    pub fn with_caps(max_stake: u64, max_total: u64, initial: u64) -> Self {
        let (vm, base) = &*GENESIS;
        let mut session = vm.session(*base, 2, 1).unwrap();
        deploy_with_caps(&mut session, TIMING, max_stake, max_total).unwrap();
        if initial > INITIAL {
            for i in [2, 3] {
                session
                    .call::<_, ()>(
                        TRANSFER_CONTRACT,
                        "add_account_balance",
                        &(pk(i), initial - INITIAL),
                        GAS,
                    )
                    .unwrap();
            }
        }
        Self {
            session,
            height: 1,
            gas: [0; 6],
            ids: vec![],
            config: ExecutionConfig {
                with_public_sender: true,
                ..ExecutionConfig::DEFAULT
            },
            value: 0,
            gas_limit: GAS,
            events: vec![],
        }
    }
    pub fn at(&mut self, h: u64) {
        assert!(h >= self.height);
        if h == self.height {
            return;
        }
        let vm = &GENESIS.0;
        let old = std::mem::replace(&mut self.session, vm.genesis_session(2));
        self.session = vm.session(old.commit().unwrap(), 2, h).unwrap();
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
    pub fn funds(&mut self, i: u8) -> Vec<Id> {
        self.session
            .call(ESC, "matches_with_funds", &pk(i), GAS)
            .unwrap()
            .data
    }
    pub fn page(&mut self, i: u8, after: Id) -> FundsPage {
        self.session
            .call(ESC, "matches_with_funds_page", &(pk(i), after), GAS)
            .unwrap()
            .data
    }

    pub fn all_pages(&mut self, i: u8) -> Vec<Id> {
        let mut after = [0; 32];
        let mut ids = Vec::new();
        for _ in 0..=self.ids.len() / 500 {
            let page = self.page(i, after);
            assert!(page.ids.len() <= 500 && page.ids.iter().all(|id| *id > after));
            ids.extend(page.ids);
            let Some(next) = page.next else {
                assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
                return ids;
            };
            assert!(next > after);
            after = next;
        }
        panic!("paging did not terminate");
    }
    pub fn get(&mut self, mid: Id) -> Option<MatchRecord> {
        self.session.call(ESC, "get_match", &mid, GAS).unwrap().data
    }
    pub fn record(&mut self, mid: Id) -> MatchRecord {
        self.get(mid).unwrap()
    }
    /// Balance before gas, so only principal moves it.
    pub fn principal(&mut self, i: u8) -> u64 {
        self.account(i).balance + self.gas[usize::from(i) - 1]
    }
    pub fn run(&mut self, i: u8, c: ContractCall, deposit: u64) -> Result<Vec<u8>, String> {
        self.try_run(i, c, deposit).expect("spendable transaction")
    }
    /// `None` when the transaction never reaches its call, so a block can't include it.
    pub fn try_run(
        &mut self,
        i: u8,
        c: ContractCall,
        deposit: u64,
    ) -> Option<Result<Vec<u8>, String>> {
        let _guard = host_queries::set_hard_fork(HardFork::Aegis);
        let name = c.fn_name.clone();
        let tx = Transaction::moonlight(
            &sk(i),
            None,
            self.value,
            deposit,
            self.gas_limit,
            1,
            self.account(i).nonce + 1,
            2,
            Some(c),
        )
        .unwrap();
        let r = execute(&mut self.session, &tx, &self.config).ok()?;
        self.events = r.events.iter().map(|e| e.topic.to_string()).collect();
        self.gas[usize::from(i) - 1] += r.gas_spent;
        if r.data.is_ok() {
            assert!(r.gas_spent < GAS / 2, "{name} used {}", r.gas_spent);
            if std::env::var_os("REPORT_GAS").is_some() {
                println!("{name} {}", r.gas_spent);
            }
            if name == "create_match" {
                self.ids
                    .push(r.data.as_ref().unwrap().as_slice().try_into().unwrap());
            }
        } else {
            assert_eq!(r.gas_spent, self.gas_limit);
        }
        Some(r.data.map_err(|e| format!("{e:?}")))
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
        self.reject_call(i, call(name, a), d, code)
    }
    pub fn reject_call(&mut self, i: u8, c: ContractCall, d: u64, code: &str) {
        let before = self.snapshot();
        let nonce = self.account(i).nonce;
        let err = self.run(i, c, d).unwrap_err();
        if code == "Unknown" {
            assert_eq!(err, code);
        } else {
            assert!(err.contains(code), "wanted {code}, got {err}");
        }
        assert_eq!(self.snapshot(), before);
        assert_eq!(self.account(i).nonce, nonce + 1);
    }
    /// Everything a failed call must leave alone. Fees are added back.
    pub fn snapshot(&mut self) -> (EscrowStatus, [u64; 3], Vec<MatchRecord>, Vec<u64>) {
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
    pub fn resolve(&mut self, mid: Id, o: Outcome) {
        let args = settle(&self.record(mid), mid, o);
        self.ok(4, "settle", args, 0);
    }
}
