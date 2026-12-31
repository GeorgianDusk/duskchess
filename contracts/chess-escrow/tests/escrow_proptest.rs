//! Random multi-match sequences against the real VM, checked after every step.
//!
//! The model below never reads the contract to decide anything. It keeps its own `u128`
//! ledger, predicts whether each call may succeed, and lists every rule a rejected call
//! breaks. Any of those codes is accepted, so the contract's check order isn't assumed.
mod common;
use common::*;
use proptest::{
    prelude::*,
    test_runner::{Config, RngAlgorithm, TestRng, TestRunner},
};
use std::{cell::RefCell, collections::BTreeMap};

// Enough for every operation to deposit half the test cap, plus gas.
const BANKROLL: u64 = 3_000 * S;
const HASHES: [Id; 2] = [HASH, [0x23; 32]];

#[derive(Debug, Clone, Copy)]
struct Caps {
    stake: u64,
    total: u64,
}

impl Caps {
    // Zero disables the policy limit. The pot and aggregate must still fit u64.
    fn stake_limit(self) -> u64 {
        if self.stake == 0 {
            u64::MAX / 2
        } else {
            self.stake
        }
    }

    fn total_limit(self) -> u128 {
        u128::from(if self.total == 0 {
            u64::MAX
        } else {
            self.total
        })
    }
}

#[derive(Debug, Clone, Copy)]
enum Who {
    White,
    Black,
    Any(u8),
}
#[derive(Debug, Clone, Copy)]
enum Stake {
    Lux(u64),
    /// Half the remaining capacity, plus this many LUX.
    Headroom(u64),
}
#[derive(Debug, Clone, Copy)]
enum Forgery {
    None,
    V1,
    WrongKey,
    OtherDomain,
    OtherMatch,
}
/// `m` picks a match, see `World::aim`. An empty book gives an unknown ID.
#[derive(Debug, Clone, Copy)]
enum Op {
    Create {
        by: u8,
        opponent: u8,
        black: bool,
        stake: Stake,
        off_by: i64,
        reuse_id: bool,
    },
    Join {
        m: usize,
        who: Who,
        off_by: i64,
    },
    Cancel {
        m: usize,
        who: Who,
        attached: u64,
    },
    Verify {
        m: usize,
        hash: usize,
        forgery: Forgery,
    },
    Settle {
        m: usize,
        outcome: Outcome,
        hash: usize,
        forgery: Forgery,
        attached: u64,
    },
    Expire {
        m: usize,
        by: u8,
        attached: u64,
    },
    Claim {
        m: usize,
        who: Who,
        attached: u64,
    },
    ClaimFor {
        m: usize,
        by: u8,
        who: Who,
    },
    Pause {
        by: u8,
        on: bool,
    },
    Blocks(u64),
    /// To a match's current deadline, plus -1, 0 or 1.
    Deadline {
        m: usize,
        offset: i64,
    },
    Surplus(u64),
    /// A claim or an unpause sent through another contract.
    Relayed {
        m: usize,
        who: Who,
    },
    Callback,
}

fn who() -> impl Strategy<Value = Who> {
    prop_oneof![
        4 => Just(Who::White),
        4 => Just(Who::Black),
        1 => (1..=6u8).prop_map(Who::Any),
    ]
}
fn off_by() -> impl Strategy<Value = i64> {
    prop_oneof![12 => Just(0), 1 => Just(-1), 1 => Just(1), 1 => Just(i64::MIN)]
}
fn attached() -> impl Strategy<Value = u64> {
    prop_oneof![4 => Just(0), 1 => Just(S)]
}
fn forgery() -> impl Strategy<Value = Forgery> {
    prop_oneof![
        12 => Just(Forgery::None),
        1 => Just(Forgery::V1),
        1 => Just(Forgery::WrongKey),
        1 => Just(Forgery::OtherDomain),
        1 => Just(Forgery::OtherMatch),
    ]
}
fn hash() -> impl Strategy<Value = usize> {
    prop_oneof![5 => Just(0), 1 => Just(1)]
}
fn stake() -> impl Strategy<Value = Stake> {
    prop_oneof![
        5 => Just(Stake::Lux(2 * S)),
        3 => Just(Stake::Lux(S)),
        1 => (1..=2 * S).prop_map(Stake::Lux),
        1 => prop::sample::select(vec![0, 1, 2 * S + 1, u64::MAX]).prop_map(Stake::Lux),
        2 => (0..=1u64).prop_map(Stake::Headroom),
    ]
}
fn op() -> impl Strategy<Value = Op> {
    let m = || 0..16usize;
    let by = || 1..=6u8;
    let outcome = prop::sample::select(vec![
        Outcome::WhiteWin,
        Outcome::BlackWin,
        Outcome::Draw,
        Outcome::Void,
    ]);
    prop_oneof![
        10 => (by(), by(), any::<bool>(), stake(), off_by(), prop::bool::weighted(0.1)).prop_map(
            |(by, opponent, black, stake, off_by, reuse_id)|
                Op::Create { by, opponent, black, stake, off_by, reuse_id }),
        10 => (m(), who(), off_by()).prop_map(|(m, who, off_by)| Op::Join { m, who, off_by }),
        3 => (m(), who(), attached())
            .prop_map(|(m, who, attached)| Op::Cancel { m, who, attached }),
        5 => (m(), hash(), forgery())
            .prop_map(|(m, hash, forgery)| Op::Verify { m, hash, forgery }),
        14 => (m(), outcome, hash(), forgery(), attached()).prop_map(
            |(m, outcome, hash, forgery, attached)|
                Op::Settle { m, outcome, hash, forgery, attached }),
        5 => (m(), by(), attached()).prop_map(|(m, by, attached)| Op::Expire { m, by, attached }),
        10 => (m(), who(), attached()).prop_map(|(m, who, attached)| Op::Claim { m, who, attached }),
        5 => (m(), by(), who()).prop_map(|(m, by, who)| Op::ClaimFor { m, by, who }),
        1 => (by(), any::<bool>()).prop_map(|(by, on)| Op::Pause { by, on }),
        3 => Just(Op::Pause { by: OWNER, on: true }),
        5 => Just(Op::Pause { by: OWNER, on: false }),
        4 => (1..8u64).prop_map(Op::Blocks),
        2 => (m(), -1..=1i64).prop_map(|(m, offset)| Op::Deadline { m, offset }),
        2 => (1..=S).prop_map(Op::Surplus),
        1 => (m(), who()).prop_map(|(m, who)| Op::Relayed { m, who }),
        1 => Just(Op::Callback),
    ]
}

/// One match in the independent ledger. Index 0 is White, 1 is Black.
#[derive(Debug, Clone)]
struct Game {
    id: Id,
    creator: u8,
    salt: u8,
    seats: [u8; 2],
    creator_side: Side,
    stake: u128,
    deposited: [u128; 2],
    paid: [u128; 2],
    result: Option<Resolution>,
    created_at: u64,
    join_deadline: u64,
    funded_at: Option<u64>,
    verification_at: Option<u64>,
    game_hash: Id,
}
impl Game {
    fn deadline(&self) -> u64 {
        self.funded_at.map_or(self.join_deadline, |h| h + 60)
    }
    /// Total owed over the match's whole life. Before a result, just the deposits.
    fn owed(&self) -> [u128; 2] {
        match self.result {
            Some(Resolution::WhiteWin) => [2 * self.stake, 0],
            Some(Resolution::BlackWin) => [0, 2 * self.stake],
            _ => self.deposited,
        }
    }
    fn held(&self) -> [u128; 2] {
        let owed = self.owed();
        [owed[0] - self.paid[0], owed[1] - self.paid[1]]
    }
    fn state(&self) -> MatchState {
        match self.result {
            None if self.funded_at.is_none() => MatchState::Created,
            None if self.verification_at.is_none() => MatchState::Funded,
            None => MatchState::Verification,
            Some(_) if self.held() == [0, 0] => MatchState::Claimed,
            Some(Resolution::WhiteWin | Resolution::BlackWin) => MatchState::Settled,
            Some(Resolution::Draw) => MatchState::Drawn,
            Some(Resolution::Expired) => MatchState::Expired,
            Some(_) => MatchState::Void,
        }
    }
    fn account(&self, who: Who) -> u8 {
        match who {
            Who::White => self.seats[0],
            Who::Black => self.seats[1],
            Who::Any(i) => i,
        }
    }
    fn opponent(&self) -> u8 {
        self.seats[usize::from(self.seats[0] == self.creator)]
    }
    /// The codes that stop `player` from being paid.
    fn payout_blockers(&self, player: u8) -> Vec<&'static str> {
        let mut no = vec![];
        if self.result.is_none() || self.held() == [0, 0] {
            no.push("NotClaimable");
        }
        match self.seats.iter().position(|s| *s == player) {
            None => no.push("NotPlayer"),
            Some(i) if self.held()[i] == 0 => no.push("NothingToClaim"),
            Some(_) => {}
        }
        no
    }
}

type Seen = BTreeMap<String, u32>;

struct World {
    chain: Chain,
    caps: Caps,
    games: Vec<Game>,
    paused: bool,
    surplus: u128,
    /// Paid in and paid out per account, 1 to 6. Index 0 is unused.
    into: [u128; 7],
    out: [u128; 7],
    seen: Seen,
    steps: u8,
}

impl World {
    fn new(caps: Caps) -> Self {
        let mut chain = Chain::with_caps(caps.stake, caps.total, INITIAL);
        for i in 1..=6 {
            chain
                .session
                .call::<_, ()>(
                    TRANSFER_CONTRACT,
                    "add_account_balance",
                    &(pk(i), BANKROLL - INITIAL),
                    GAS,
                )
                .unwrap();
        }
        Self {
            chain,
            caps,
            games: vec![],
            paused: false,
            surplus: 0,
            into: [0; 7],
            out: [0; 7],
            seen: Seen::new(),
            steps: 0,
        }
    }
    fn locked(&self) -> u128 {
        self.games.iter().flat_map(Game::held).sum()
    }
    fn note(&mut self, what: impl Into<String>) {
        *self.seen.entry(what.into()).or_default() += 1;
    }

    /// Sends a call and holds the contract to the model's verdict.
    fn send(&mut self, by: u8, c: ContractCall, deposit: u64, broken: &[&str]) -> bool {
        let name = c.fn_name.clone();
        let nonce = self.chain.account(by).nonce;
        let result = self.chain.run(by, c, deposit);
        assert_eq!(self.chain.account(by).nonce, nonce + 1);
        match result {
            Ok(_) => {
                assert!(broken.is_empty(), "{name} succeeded despite {broken:?}");
                self.note(name);
                true
            }
            Err(e) => {
                let Some(code) = broken.iter().find(|code| e.contains(**code)) else {
                    panic!("{name} failed with {e}, model expected {broken:?}")
                };
                self.note(*code);
                false
            }
        }
    }

    fn step(&mut self, op: Op) {
        let now = self.chain.height;
        match op {
            Op::Create {
                by,
                opponent,
                black,
                stake,
                off_by,
                reuse_id,
            } => {
                let room = (self.caps.total_limit() - self.locked()) as u64;
                let stake_lux = match stake {
                    Stake::Lux(n) => n,
                    Stake::Headroom(extra) => room / 2 + extra,
                };
                let reused = self.games.last().filter(|_| reuse_id);
                let (by, salt) =
                    reused.map_or((by, self.games.len() as u8), |g| (g.creator, g.salt));
                let duplicate = reused.is_some();
                let mut broken = vec![];
                if self.paused {
                    broken.push("Paused");
                }
                if by == opponent {
                    broken.push("SelfMatch");
                }
                if stake_lux == 0 || stake_lux > self.caps.stake_limit() {
                    broken.push("StakeOutOfRange");
                }
                if duplicate {
                    broken.push("MatchExists");
                }
                let pot = 2 * u128::from(stake_lux);
                if pot <= u128::from(u64::MAX) && self.locked() + pot > self.caps.total_limit() {
                    broken.push("ContractCapExceeded");
                }
                // Only arithmetic probes are too large for the fixture accounts.
                let deposit = shifted(stake_lux, off_by).min(MAX_TOTAL_LOCKED_LUX / 2 + 1);
                if deposit != stake_lux {
                    broken.push("DepositRejected");
                }
                let creator_side = if black { Side::Black } else { Side::White };
                let args = CreateMatch {
                    salt: [salt; 32],
                    opponent: pk(opponent),
                    creator_side,
                    stake_lux,
                };
                if self.send(by, call("create_match", args), deposit, &broken) {
                    let id = id(by, salt);
                    assert_eq!(self.chain.ids.last(), Some(&id));
                    let stake = u128::from(stake_lux);
                    self.into[usize::from(by)] += stake;
                    self.games.push(Game {
                        id,
                        creator: by,
                        salt,
                        seats: if black {
                            [opponent, by]
                        } else {
                            [by, opponent]
                        },
                        creator_side,
                        stake,
                        deposited: if black { [0, stake] } else { [stake, 0] },
                        paid: [0, 0],
                        result: None,
                        created_at: now,
                        join_deadline: now + 30,
                        funded_at: None,
                        verification_at: None,
                        game_hash: [0; 32],
                    });
                }
            }
            Op::Blocks(n) => self.chain.at(now + n),
            Op::Deadline { m, offset } => {
                if let Some(i) = self.pick(m) {
                    let h = self.games[i].deadline().saturating_add_signed(offset);
                    self.chain.at(h.max(now));
                }
            }
            Op::Surplus(lux) => {
                assert!(self.send(4, nested("get_status", lux, vec![]), 0, &[]));
                self.note("surplus");
                self.surplus += u128::from(lux);
            }
            Op::Pause { by, on } => {
                let broken: &[&str] = if by == OWNER { &[] } else { &["NotOwner"] };
                if self.send(by, call("set_paused", on), 0, broken) {
                    self.paused = on;
                }
            }
            Op::Callback => {
                // Decodes as `set_paused(false)`, signed by the owner.
                let input = nested("set_paused", 1, vec![0; 512]);
                self.send(OWNER, input, 0, &["DirectCallOnly"]);
            }
            _ => match self.aim(op) {
                Some(i) => self.step_match(i, op),
                None => {
                    self.send(2, call("claim", [9u8; 32]), 0, &["UnknownMatch"]);
                }
            },
        }
        self.check();
    }

    fn pick(&self, m: usize) -> Option<usize> {
        // Index 0 is the newest, so short books and fresh matches get most of the work.
        (!self.games.is_empty()).then(|| self.games.len() - 1 - m % self.games.len())
    }

    /// Seven times in eight, a match in a state the call is meant for. Otherwise any.
    fn aim(&self, op: Op) -> Option<usize> {
        use MatchState::*;
        let (m, fits): (usize, &[MatchState]) = match op {
            Op::Join { m, .. } | Op::Cancel { m, .. } => (m, &[Created]),
            Op::Verify { m, .. } => (m, &[Funded]),
            Op::Settle { m, .. } => (m, &[Funded, Verification]),
            Op::Expire { m, .. } => (m, &[Created, Funded, Verification]),
            Op::Claim { m, .. } | Op::ClaimFor { m, .. } | Op::Relayed { m, .. } => {
                (m, &[Settled, Drawn, Void, Expired])
            }
            _ => unreachable!(),
        };
        let fitting: Vec<_> = (0..self.games.len())
            .rev()
            .filter(|i| fits.contains(&self.games[*i].state()))
            .collect();
        if m < 14 && !fitting.is_empty() {
            Some(fitting[m % fitting.len()])
        } else {
            self.pick(m)
        }
    }

    fn step_match(&mut self, i: usize, op: Op) {
        let now = self.chain.height;
        let g = self.games[i].clone();
        let created = g.state() == MatchState::Created;
        let mut broken = vec![];
        match op {
            Op::Join { who, off_by, .. } => {
                // Prefer the seat that can join. `Any` still brings the wrong people.
                let by = match who {
                    Who::Any(n) => n,
                    _ => g.opponent(),
                };
                if self.paused {
                    broken.push("Paused");
                }
                if !created {
                    broken.push("WrongState");
                }
                if now >= g.join_deadline {
                    broken.push("JoinClosed");
                }
                if by != g.opponent() {
                    broken.push("NotOpponent");
                }
                if self.locked() + g.stake > self.caps.total_limit() {
                    broken.push("ContractCapExceeded");
                }
                let deposit = shifted(g.stake as u64, off_by);
                if u128::from(deposit) != g.stake {
                    broken.push("DepositRejected");
                }
                if self.send(by, call("join_match", g.id), deposit, &broken) {
                    self.into[usize::from(by)] += g.stake;
                    self.games[i].deposited = [g.stake; 2];
                    self.games[i].funded_at = Some(now);
                }
            }
            Op::Cancel { who, attached, .. } => {
                let by = g.account(who);
                if !created {
                    broken.push("WrongState");
                }
                if by != g.creator {
                    broken.push("NotCreator");
                }
                if self.send(by, call("cancel_match", g.id), attached, &broken) {
                    self.games[i].result = Some(Resolution::Cancelled);
                }
            }
            Op::Verify { hash, forgery, .. } => {
                if g.state() != MatchState::Funded {
                    broken.push("WrongState");
                }
                if g.funded_at.is_some() && now >= g.deadline() {
                    broken.push("SettlementClosed");
                }
                if !matches!(forgery, Forgery::None) {
                    broken.push("BadAttestation");
                }
                let args = VerificationArgs {
                    match_id: g.id,
                    game_hash: HASHES[hash],
                    signature: self.sign(&g, hash, forgery, None),
                };
                if self.send(4, call("begin_verification", args), 0, &broken) {
                    self.games[i].verification_at = Some(now);
                    self.games[i].game_hash = HASHES[hash];
                }
            }
            Op::Settle {
                outcome,
                hash,
                forgery,
                attached,
                ..
            } => {
                if !matches!(g.state(), MatchState::Funded | MatchState::Verification) {
                    broken.push("WrongState");
                }
                if g.funded_at.is_some() && now >= g.deadline() {
                    broken.push("SettlementClosed");
                }
                if g.verification_at.is_some() && g.game_hash != HASHES[hash] {
                    broken.push("GameHashMismatch");
                }
                if !matches!(forgery, Forgery::None) {
                    broken.push("BadAttestation");
                }
                let args = SettleArgs {
                    match_id: g.id,
                    outcome,
                    game_hash: HASHES[hash],
                    signature: self.sign(&g, hash, forgery, Some(outcome)),
                };
                if self.send(6, call("settle", args), attached, &broken) {
                    self.games[i].game_hash = HASHES[hash];
                    self.games[i].result = Some(match outcome {
                        Outcome::WhiteWin => Resolution::WhiteWin,
                        Outcome::BlackWin => Resolution::BlackWin,
                        Outcome::Draw => Resolution::Draw,
                        Outcome::Void => Resolution::Void,
                    });
                }
            }
            Op::Expire { by, attached, .. } => {
                if g.result.is_some() {
                    broken.push("WrongState");
                } else if now < g.deadline() {
                    broken.push("NotExpired");
                }
                if self.send(by, call("expire", g.id), attached, &broken) {
                    self.note(format!("expired from {:?}", g.state()));
                    self.games[i].result = Some(Resolution::Expired);
                }
            }
            Op::Claim { who, attached, .. } => {
                let by = g.account(who);
                if self.send(by, call("claim", g.id), attached, &g.payout_blockers(by)) {
                    self.credit(i, by);
                }
            }
            Op::ClaimFor { by, who, .. } => {
                let player = g.account(who);
                let input = call("claim_for", (g.id, pk(player)));
                if self.send(by, input, 0, &g.payout_blockers(player)) {
                    self.credit(i, player);
                }
            }
            Op::Relayed { who, .. } => {
                let input = forwarded(&call("claim", g.id));
                self.send(g.account(who), input, 0, &["DirectCallOnly"]);
            }
            _ => unreachable!(),
        }
    }

    /// I8: the whole slot, to its owner, once.
    fn credit(&mut self, i: usize, player: u8) {
        let g = &mut self.games[i];
        let seat = g.seats.iter().position(|s| *s == player).unwrap();
        let amount = g.held()[seat];
        g.paid[seat] += amount;
        self.out[usize::from(player)] += amount;
    }

    fn sign(
        &self,
        g: &Game,
        hash: usize,
        forgery: Forgery,
        outcome: Option<Outcome>,
    ) -> dusk_core::signatures::bls::Signature {
        let (white, black) = (pk(g.seats[0]), pk(g.seats[1]));
        let f = AttestationFields {
            chain_id: 2,
            contract_id: &ESC,
            match_id: if matches!(forgery, Forgery::OtherMatch) {
                &[0x11; 32]
            } else {
                &g.id
            },
            white: &white,
            black: &black,
            stake_per_player: g.stake as u64,
            game_hash: &HASHES[hash],
        };
        let other_domain = matches!(forgery, Forgery::OtherDomain);
        let msg = match outcome {
            Some(o) if !other_domain => f.settle_message(o),
            None if other_domain => f.settle_message(Outcome::Draw),
            _ => f.verification_message(),
        };
        match forgery {
            Forgery::V1 => sk(REF).sign_insecure(&msg),
            Forgery::WrongKey => sk(2).sign(&msg),
            _ => sk(REF).sign(&msg),
        }
    }

    /// I1 to I9, read back from the chain and compared with the ledger. Run after every
    /// step, accepted or not: on a rejection the ledger hasn't moved, which is I9.
    fn check(&mut self) {
        let status = self.chain.status();
        let mut held_total = 0u128;
        for i in 0..self.games.len() {
            let g = &self.games[i];
            let r = self.chain.record(g.id);
            let held = [u128::from(r.white_lux), u128::from(r.black_lux)];

            // I1: terms and deadlines are exactly what was agreed.
            assert_ne!(r.white, r.black, "I1");
            assert!(
                r.stake_lux > 0 && r.stake_lux <= self.caps.stake_limit(),
                "I1"
            );
            assert_eq!(
                (r.white, r.black, r.creator_side, u128::from(r.stake_lux)),
                (pk(g.seats[0]), pk(g.seats[1]), g.creator_side, g.stake),
                "I1"
            );
            assert_eq!(
                (
                    r.created_at,
                    r.join_deadline,
                    r.funded_at,
                    r.settlement_deadline
                ),
                (
                    g.created_at,
                    g.join_deadline,
                    g.funded_at.unwrap_or(0),
                    g.funded_at.map_or(0, |h| h + 60),
                ),
                "I1"
            );
            // I2: a seat holds nothing or exactly one stake until there is a result.
            let deposited: u128 = g.deposited.iter().sum();
            assert!(g.deposited.iter().all(|d| *d == 0 || *d == g.stake), "I2");
            if r.resolution == Resolution::Pending {
                assert_eq!(held, g.deposited, "I2");
            }
            // I3: in equals held plus paid, for this match alone.
            let paid: u128 = g.paid.iter().sum();
            assert_eq!(deposited, held[0] + held[1] + paid, "I3");
            assert!(held[0] + held[1] <= 2 * g.stake, "I3");
            // I6 and I8: each side is owed its award, less what it already took.
            let owed = g.owed();
            assert_eq!([held[0] + g.paid[0], held[1] + g.paid[1]], owed, "I6");
            assert!((0..2).all(|s| g.paid[s] == 0 || g.paid[s] == owed[s]), "I8");
            // I7: the result is set once and survives the payout.
            assert_eq!(r.resolution, g.result.unwrap_or(Resolution::Pending), "I7");
            assert_eq!(r.state, g.state(), "I7");
            assert_eq!(
                (r.verification_at, r.game_hash),
                (g.verification_at.unwrap_or(0), g.game_hash),
                "I7"
            );
            held_total += held[0] + held[1];
        }
        // I4: the tracked total is the sum of the slots, and within the cap.
        let locked = u128::from(status.total_locked_lux);
        assert_eq!((locked, locked), (held_total, self.locked()), "I4");
        assert_eq!(self.chain.locked(), status.total_locked_lux, "I4");
        assert!(locked <= self.caps.total_limit(), "I4");
        assert_eq!(
            (status.max_stake_lux, status.max_total_locked_lux),
            (self.caps.stake, self.caps.total),
        );
        // I5: the real balance backs it, with only pushed DUSK on top.
        let balance = u128::from(self.chain.balance(ESC));
        assert_eq!(balance, locked + self.surplus, "I5");
        // I8 and I9: no account gained or lost anything else, apart from gas.
        for p in 1..=6u8 {
            let n = usize::from(p);
            assert_eq!(
                u128::from(self.chain.principal(p)) + self.into[n],
                u128::from(BANKROLL) + self.out[n],
                "I8/I9 account {p}"
            );
        }
        // The recovery read, for a different account each step to keep the walk fast.
        self.steps += 1;
        let p = self.steps % 6 + 1;
        let mut open: Vec<_> = self
            .games
            .iter()
            .filter(|g| (0..2).any(|s| g.seats[s] == p && g.held()[s] > 0))
            .map(|g| g.id)
            .collect();
        open.sort_unstable();
        assert_eq!(self.chain.funds(p), open, "matches_with_funds {p}");
        assert_eq!(self.chain.all_pages(p), open, "paged recovery {p}");
        assert_eq!(status.paused, self.paused);
        assert_eq!(status.match_count, self.games.len() as u64);
        assert_eq!((status.referee_pk, status.timing), (pk(REF), TIMING));
    }

    /// I9: a stranger can always empty the contract, paused or not.
    fn finish(&mut self) {
        let end = self.games.iter().map(Game::deadline).max().unwrap_or(0);
        self.chain.at(end.max(self.chain.height));
        for i in 0..self.games.len() {
            let g = self.games[i].clone();
            if g.result.is_none() {
                assert!(self.send(4, call("expire", g.id), 0, &[]));
                self.note(format!("expired from {:?}", g.state()));
                self.games[i].result = Some(Resolution::Expired);
                self.check();
            }
            for seat in 0..2 {
                if self.games[i].held()[seat] > 0 {
                    let input = call("claim_for", (g.id, pk(g.seats[seat])));
                    assert!(self.send(4, input, 0, &[]));
                    self.credit(i, g.seats[seat]);
                    self.check();
                }
            }
        }
        assert_eq!(self.chain.locked(), 0);
        assert_eq!(u128::from(self.chain.balance(ESC)), self.surplus);
        assert_eq!(
            self.into.iter().sum::<u128>(),
            self.out.iter().sum::<u128>()
        );
    }
}

/// `i64::MIN` means no deposit.
fn shifted(stake: u64, off_by: i64) -> u64 {
    if off_by == i64::MIN {
        0
    } else {
        stake.saturating_add_signed(off_by)
    }
}

/// Start with a small book or 25 funded matches at the 100 DUSK reference point.
fn play(caps: Caps, prefill: u8, ops: &[Op]) -> Seen {
    let mut w = World::new(caps);
    for n in 0..prefill {
        w.step(Op::Create {
            by: 2 + n % 2,
            opponent: 6,
            black: n % 2 == 1,
            stake: Stake::Lux(2 * S),
            off_by: 0,
            reuse_id: false,
        });
        w.step(Op::Join {
            m: 0,
            who: Who::White,
            off_by: 0,
        });
    }
    // Exercise a conflicting result before the random walk.
    if prefill == 25 {
        w.step(Op::Verify {
            m: 0,
            hash: 0,
            forgery: Forgery::None,
        });
        w.step(Op::Settle {
            m: 0,
            outcome: Outcome::WhiteWin,
            hash: 1,
            forgery: Forgery::None,
            attached: 0,
        });
    }
    for op in ops {
        w.step(*op);
    }
    w.finish();
    w.seen
}

/// `seed: None` draws a new one each run. A failure prints the shrunk operations.
fn explore(caps: Caps, seed: Option<u8>, cases: u32) -> Seen {
    let config = Config {
        cases,
        failure_persistence: None,
        max_shrink_time: 20_000,
        ..Config::default()
    };
    let mut runner = match seed {
        Some(n) => {
            TestRunner::new_with_rng(config, TestRng::from_seed(RngAlgorithm::ChaCha, &[n; 32]))
        }
        None => TestRunner::new(config),
    };
    let total = RefCell::new(Seen::new());
    let prefill =
        prop_oneof![1 => Just(0u8), 6 => (1..=5u8).prop_map(|n| if n == 5 { 25 } else { n })];
    let input = (prefill, prop::collection::vec(op(), 35..=50));
    runner
        .run(&input, |(prefill, ops)| {
            for (k, n) in play(caps, prefill, &ops) {
                *total.borrow_mut().entry(k).or_default() += n;
            }
            Ok(())
        })
        .unwrap_or_else(|e| panic!("{caps:?}: {e}"));
    total.into_inner()
}

/// Use exact deposits so a fee or deposit error cannot mask a cap refusal.
#[test]
fn cap_boundaries_to_one_lux() {
    let open = |stake| Op::Create {
        by: 2,
        opponent: 3,
        black: false,
        stake: Stake::Lux(stake),
        off_by: 0,
        reuse_id: false,
    };
    let join = |m| Op::Join {
        m,
        who: Who::Black,
        off_by: 0,
    };
    for stake in [0, MAX_STAKE_LUX] {
        for total in [0, MAX_TOTAL_LOCKED_LUX] {
            let caps = Caps { stake, total };
            let mut w = World::new(caps);
            w.step(open(0));
            w.step(open(MAX_STAKE_LUX + 1));
            assert_eq!(w.games.len(), usize::from(stake == 0));
            w.finish();

            let mut w = World::new(caps);
            for n in 0..25 {
                w.step(open(if n == 24 {
                    MAX_STAKE_LUX - 2
                } else {
                    MAX_STAKE_LUX
                }));
                w.step(join(0));
            }
            assert_eq!(w.locked(), u128::from(MAX_TOTAL_LOCKED_LUX - 4));
            w.step(open(3)); // One LUX above the largest fundable stake.
            if total != 0 {
                w.step(open(2)); // Fits exactly, but the second seat isn't reserved.
                w.step(open(1));
                w.step(join(1)); // Would exceed the aggregate by exactly one LUX.
                w.step(join(0));
                assert_eq!(w.locked(), u128::from(total));
            } else {
                w.step(join(0));
                assert_eq!(w.locked(), u128::from(MAX_TOTAL_LOCKED_LUX + 2));
            }
            if stake == 0 {
                // These probes cannot carry a real deposit. Require the precise
                // arithmetic error even though a deposit error would also apply.
                for (value, code) in [
                    (u64::MAX / 2 + 1, "StakeOutOfRange"),
                    (u64::MAX / 2, "ContractCapExceeded"),
                ] {
                    let args = CreateMatch {
                        stake_lux: value,
                        ..create(99)
                    };
                    w.chain.reject(2, "create_match", args, 0, code);
                    w.check();
                }
            }
            w.finish();
        }
    }
}

/// Check the same seeded operations in each mode, then draw fresh sequences.
fn check_mode(stake: u64, total: u64) {
    let caps = Caps { stake, total };
    let seen = explore(caps, Some(4), 16);
    println!("{caps:?}: {seen:#?}");
    for key in [
        "create_match",
        "join_match",
        "cancel_match",
        "begin_verification",
        "settle",
        "expire",
        "claim",
        "claim_for",
        "set_paused",
        "surplus",
        "expired from Created",
        "expired from Funded",
        "expired from Verification",
        "Paused",
        "StakeOutOfRange",
        "SelfMatch",
        "MatchExists",
        "DepositRejected",
        "NotOpponent",
        "NotCreator",
        "NotOwner",
        "NotPlayer",
        "WrongState",
        "JoinClosed",
        "SettlementClosed",
        "NotExpired",
        "BadAttestation",
        "GameHashMismatch",
        "NotClaimable",
        "NothingToClaim",
        "DirectCallOnly",
    ] {
        assert!(seen.contains_key(key), "{caps:?} never reached {key}");
    }
    if total != 0 {
        assert!(seen.contains_key("ContractCapExceeded"), "{caps:?}");
    }
    explore(caps, None, 24);
}

#[test]
fn uncapped() {
    check_mode(0, 0);
}

#[test]
fn total_cap_only() {
    check_mode(0, MAX_TOTAL_LOCKED_LUX);
}

#[test]
fn stake_cap_only() {
    check_mode(MAX_STAKE_LUX, 0);
}

#[test]
fn both_caps() {
    check_mode(MAX_STAKE_LUX, MAX_TOTAL_LOCKED_LUX);
}
