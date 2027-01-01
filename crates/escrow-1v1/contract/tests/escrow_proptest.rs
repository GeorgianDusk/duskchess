//! Independent differential state-machine model equivalence test running on real `dusk-vm`
//! against the compiled `escrow-1v1-contract` WASM.
mod common;

use std::collections::{BTreeMap, BTreeSet};

use common::*;
use proptest::prelude::*;

#[derive(Debug, Clone)]
enum Step {
    Create {
        salt: u8,
        creator: u8,
        opponent: u8,
        seat_a: bool,
        stake_dusk: u64,
    },
    Join {
        idx: usize,
        caller: u8,
    },
    Cancel {
        idx: usize,
        caller: u8,
    },
    Verify {
        idx: usize,
    },
    Settle {
        idx: usize,
        outcome: u8,
    },
    Expire {
        idx: usize,
    },
    Claim {
        idx: usize,
        caller: u8,
    },
    ClaimFor {
        idx: usize,
        target: u8,
    },
    Pause(bool),
    Advance(u64),
}

fn step_strategy() -> impl Strategy<Value = Step> {
    prop_oneof![
        4 => (0u8..20, 2u8..=4, 2u8..=4, any::<bool>(), 1u64..=3).prop_map(
            |(salt, creator, opponent, seat_a, stake_dusk)| Step::Create {
                salt,
                creator,
                opponent,
                seat_a,
                stake_dusk,
            }
        ),
        4 => (0usize..12, 2u8..=4).prop_map(|(idx, caller)| Step::Join { idx, caller }),
        2 => (0usize..12, 2u8..=4).prop_map(|(idx, caller)| Step::Cancel { idx, caller }),
        2 => (0usize..12).prop_map(|idx| Step::Verify { idx }),
        4 => (0usize..12, 0u8..4).prop_map(|(idx, outcome)| Step::Settle { idx, outcome }),
        2 => (0usize..12).prop_map(|idx| Step::Expire { idx }),
        4 => (0usize..12, 2u8..=4).prop_map(|(idx, caller)| Step::Claim { idx, caller }),
        3 => (0usize..12, 2u8..=4).prop_map(|(idx, target)| Step::ClaimFor { idx, target }),
        1 => any::<bool>().prop_map(Step::Pause),
        2 => (1u64..=25).prop_map(Step::Advance),
    ]
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ModelMatch {
    player_a: u8,
    player_b: u8,
    creator_seat: Seat,
    state: MatchState,
    resolution: Resolution,
    stake_lux: u64,
    player_a_lux: u64,
    player_b_lux: u64,
    join_deadline: u64,
    settlement_deadline: u64,
    transcript_hash: Id,
}

/// Pure reference model predicting exact success/error codes and post-state independently of WASM.
struct Model {
    paused: bool,
    height: u64,
    total_locked: u64,
    max_total_locked: u64,
    ids: Vec<Id>,
    matches: BTreeMap<Id, ModelMatch>,
    open_index: BTreeSet<(u8, Id)>,
}

impl Model {
    fn new(max_total_locked: u64) -> Self {
        Self {
            paused: false,
            height: 1,
            total_locked: 0,
            max_total_locked,
            ids: Vec::new(),
            matches: BTreeMap::new(),
            open_index: BTreeSet::new(),
        }
    }

    fn create(
        &mut self,
        salt: u8,
        creator: u8,
        opponent: u8,
        seat_a: bool,
        stake: u64,
    ) -> Result<Id, &'static str> {
        if self.paused {
            return Err("Paused");
        }
        if opponent == creator {
            return Err("SelfMatch");
        }
        let mid = id(creator, salt);
        if self.matches.contains_key(&mid) {
            return Err("MatchExists");
        }
        let pot = stake * 2;
        if self.max_total_locked > 0 && self.total_locked + pot > self.max_total_locked {
            return Err("ContractCapExceeded");
        }
        let (creator_seat, player_a, player_b, player_a_lux, player_b_lux) = if seat_a {
            (Seat::A, creator, opponent, stake, 0)
        } else {
            (Seat::B, opponent, creator, 0, stake)
        };
        self.total_locked += stake;
        self.ids.push(mid);
        self.matches.insert(
            mid,
            ModelMatch {
                player_a,
                player_b,
                creator_seat,
                state: MatchState::Created,
                resolution: Resolution::Pending,
                stake_lux: stake,
                player_a_lux,
                player_b_lux,
                join_deadline: self.height + TIMING.join_window_blocks,
                settlement_deadline: 0,
                transcript_hash: [0; 32],
            },
        );
        self.open_index.insert((creator, mid));
        Ok(mid)
    }

    fn join(&mut self, mid: Id, caller: u8) -> Result<(), &'static str> {
        if self.paused {
            return Err("Paused");
        }
        let m = self.matches.get_mut(&mid).ok_or("UnknownMatch")?;
        if m.state != MatchState::Created {
            return Err("WrongState");
        }
        if self.height >= m.join_deadline {
            return Err("JoinClosed");
        }
        let expected_opponent = match m.creator_seat {
            Seat::A => m.player_b,
            Seat::B => m.player_a,
        };
        if caller != expected_opponent {
            return Err("NotOpponent");
        }
        if self.max_total_locked > 0 && self.total_locked + m.stake_lux > self.max_total_locked {
            return Err("ContractCapExceeded");
        }
        match m.creator_seat {
            Seat::A => m.player_b_lux = m.stake_lux,
            Seat::B => m.player_a_lux = m.stake_lux,
        }
        m.state = MatchState::Funded;
        m.settlement_deadline = self.height + TIMING.settlement_window().unwrap();
        self.total_locked += m.stake_lux;
        self.open_index.insert((caller, mid));
        Ok(())
    }

    fn cancel(&mut self, mid: Id, caller: u8) -> Result<(), &'static str> {
        let m = self.matches.get_mut(&mid).ok_or("UnknownMatch")?;
        if m.state != MatchState::Created {
            return Err("WrongState");
        }
        let creator = match m.creator_seat {
            Seat::A => m.player_a,
            Seat::B => m.player_b,
        };
        if caller != creator {
            return Err("NotCreator");
        }
        m.state = MatchState::Void;
        m.resolution = Resolution::Cancelled;
        Ok(())
    }

    fn verify(&mut self, mid: Id) -> Result<(), &'static str> {
        let m = self.matches.get_mut(&mid).ok_or("UnknownMatch")?;
        if m.state != MatchState::Funded {
            return Err("WrongState");
        }
        if self.height >= m.settlement_deadline {
            return Err("SettlementClosed");
        }
        m.state = MatchState::Verification;
        m.transcript_hash = HASH;
        Ok(())
    }

    fn settle(&mut self, mid: Id, outcome: Outcome) -> Result<(), &'static str> {
        let m = self.matches.get_mut(&mid).ok_or("UnknownMatch")?;
        if !matches!(m.state, MatchState::Funded | MatchState::Verification) {
            return Err("WrongState");
        }
        if self.height >= m.settlement_deadline {
            return Err("SettlementClosed");
        }
        m.transcript_hash = HASH;
        match outcome {
            Outcome::AWins => {
                m.player_a_lux += m.player_b_lux;
                m.player_b_lux = 0;
                self.open_index.remove(&(m.player_b, mid));
                m.state = MatchState::Settled;
                m.resolution = Resolution::AWins;
            }
            Outcome::BWins => {
                m.player_b_lux += m.player_a_lux;
                m.player_a_lux = 0;
                self.open_index.remove(&(m.player_a, mid));
                m.state = MatchState::Settled;
                m.resolution = Resolution::BWins;
            }
            Outcome::Draw => {
                m.state = MatchState::Drawn;
                m.resolution = Resolution::Draw;
            }
            Outcome::Void => {
                m.state = MatchState::Void;
                m.resolution = Resolution::Void;
            }
        }
        Ok(())
    }

    fn expire(&mut self, mid: Id) -> Result<(), &'static str> {
        let m = self.matches.get_mut(&mid).ok_or("UnknownMatch")?;
        let deadline = match m.state {
            MatchState::Created => m.join_deadline,
            MatchState::Funded | MatchState::Verification => m.settlement_deadline,
            _ => return Err("WrongState"),
        };
        if self.height < deadline {
            return Err("NotExpired");
        }
        m.state = MatchState::Expired;
        m.resolution = Resolution::Expired;
        Ok(())
    }

    fn pay(&mut self, mid: Id, player: u8) -> Result<(), &'static str> {
        let m = self.matches.get_mut(&mid).ok_or("UnknownMatch")?;
        if !matches!(
            m.state,
            MatchState::Settled | MatchState::Drawn | MatchState::Void | MatchState::Expired
        ) {
            return Err("NotClaimable");
        }
        let is_a = if player == m.player_a {
            true
        } else if player == m.player_b {
            false
        } else {
            return Err("NotPlayer");
        };
        let amount = if is_a { m.player_a_lux } else { m.player_b_lux };
        if amount == 0 {
            return Err("NothingToClaim");
        }
        if is_a {
            m.player_a_lux = 0;
        } else {
            m.player_b_lux = 0;
        }
        if m.player_a_lux == 0 && m.player_b_lux == 0 {
            m.state = MatchState::Claimed;
        }
        self.total_locked -= amount;
        self.open_index.remove(&(player, mid));
        Ok(())
    }
}

fn assert_outcome<T>(vm: Result<T, String>, model: Result<(), &'static str>, ctx: &str) {
    match (vm, model) {
        (Ok(_), Ok(())) => {}
        (Err(e), Err(code)) => assert!(
            e.contains(code),
            "{ctx}: model expected {code}, VM returned {e}"
        ),
        (Ok(_), Err(code)) => panic!("{ctx}: model expected Err({code}), VM succeeded"),
        (Err(e), Ok(())) => panic!("{ctx}: model expected Ok, VM failed with {e}"),
    }
}

fn assert_equivalent(c: &mut Chain, model: &Model) {
    let status = c.status();
    let esc_balance = c.balance(ESC);
    assert_eq!(status.paused, model.paused, "paused mismatch");
    assert_eq!(
        status.total_locked_lux, model.total_locked,
        "model total_locked mismatch"
    );
    assert_eq!(esc_balance, model.total_locked, "TVL != model total_locked");
    assert_eq!(status.match_count as usize, model.ids.len());
    assert_eq!(c.ids, model.ids, "created match IDs diverged");
    assert_eq!(
        status.open_index_entries as usize,
        model.open_index.len(),
        "open_index_entries mismatch"
    );

    for (mid, want) in &model.matches {
        let got = c.record(*mid);
        assert_eq!(got.state, want.state, "state mismatch for {mid:?}");
        assert_eq!(
            got.resolution, want.resolution,
            "resolution mismatch for {mid:?}"
        );
        assert_eq!(got.player_a_lux, want.player_a_lux);
        assert_eq!(got.player_b_lux, want.player_b_lux);
        assert_eq!(got.join_deadline, want.join_deadline);
        assert_eq!(got.settlement_deadline, want.settlement_deadline);
        assert_eq!(got.transcript_hash, want.transcript_hash);
    }

    for p in 2u8..=4 {
        let want: Vec<Id> = model
            .open_index
            .iter()
            .filter_map(|&(player, mid)| (player == p).then_some(mid))
            .collect();
        let got = c.all_open_matches(p, 3);
        assert_eq!(got, want, "open_matches_for diverged for player {p}");
    }

    // Global principal conservation across all 6 accounts + escrow balance.
    let total_principal: u64 = (1..=6).map(|p| c.principal(p)).sum::<u64>() + esc_balance;
    assert_eq!(
        total_principal,
        6 * INITIAL,
        "conservation of funds violated"
    );
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(16))]

    #[test]
    fn randomized_operations_match_independent_model_and_preserve_funds(
        steps in proptest::collection::vec(step_strategy(), 1..40)
    ) {
        let mut init = default_init_args();
        // Tight cap so randomized runs regularly exercise ContractCapExceeded on both create and join.
        init.max_stake_lux = 6 * S;
        init.max_total_locked_lux = 12 * S;
        let mut c = Chain::with_init(init);
        let mut model = Model::new(init.max_total_locked_lux);

        for step in steps {
            match step {
                Step::Create { salt, creator, opponent, seat_a, stake_dusk } => {
                    let stake = stake_dusk * S;
                    let args = CreateMatch {
                        salt: [salt; 32],
                        opponent: pk(opponent),
                        creator_seat: if seat_a { Seat::A } else { Seat::B },
                        stake_lux: stake,
                    };
                    let want = model.create(salt, creator, opponent, seat_a, stake).map(|_| ());
                    let got = c.run(creator, call("create_match", args), stake);
                    assert_outcome(got, want, "create_match");
                }
                Step::Join { idx, caller } => {
                    if let Some(&mid) = model.ids.get(idx % model.ids.len().max(1)) {
                        let stake = model.matches[&mid].stake_lux;
                        let want = model.join(mid, caller);
                        let got = c.run(caller, call("join_match", mid), stake);
                        assert_outcome(got, want, "join_match");
                    }
                }
                Step::Cancel { idx, caller } => {
                    if let Some(&mid) = model.ids.get(idx % model.ids.len().max(1)) {
                        let want = model.cancel(mid, caller);
                        let got = c.run(caller, call("cancel_match", mid), 0);
                        assert_outcome(got, want, "cancel_match");
                    }
                }
                Step::Verify { idx } => {
                    if let Some(&mid) = model.ids.get(idx % model.ids.len().max(1)) {
                        let m = c.record(mid);
                        let want = model.verify(mid);
                        let got = c.run(4, call("begin_verification", verify_args(&m, mid)), 0);
                        assert_outcome(got, want, "begin_verification");
                    }
                }
                Step::Settle { idx, outcome } => {
                    if let Some(&mid) = model.ids.get(idx % model.ids.len().max(1)) {
                        let m = c.record(mid);
                        let o = match outcome {
                            0 => Outcome::AWins,
                            1 => Outcome::BWins,
                            2 => Outcome::Draw,
                            _ => Outcome::Void,
                        };
                        let want = model.settle(mid, o);
                        let got = c.run(4, call("settle", settle_args(&m, mid, o)), 0);
                        assert_outcome(got, want, "settle");
                    }
                }
                Step::Expire { idx } => {
                    if let Some(&mid) = model.ids.get(idx % model.ids.len().max(1)) {
                        let want = model.expire(mid);
                        let got = c.run(4, call("expire", mid), 0);
                        assert_outcome(got, want, "expire");
                    }
                }
                Step::Claim { idx, caller } => {
                    if let Some(&mid) = model.ids.get(idx % model.ids.len().max(1)) {
                        let want = model.pay(mid, caller);
                        let got = c.run(caller, call("claim", mid), 0);
                        assert_outcome(got, want, "claim");
                    }
                }
                Step::ClaimFor { idx, target } => {
                    if let Some(&mid) = model.ids.get(idx % model.ids.len().max(1)) {
                        let want = model.pay(mid, target);
                        let got = c.run(4, call("claim_for", (mid, pk(target))), 0);
                        assert_outcome(got, want, "claim_for");
                    }
                }
                Step::Pause(paused) => {
                    model.paused = paused;
                    let got = c.run(OWNER, call("set_paused", paused), 0);
                    assert_outcome(got, Ok(()), "set_paused");
                }
                Step::Advance(delta) => {
                    let next = model.height + delta;
                    model.height = next;
                    c.at(next);
                }
            }
            assert_equivalent(&mut c, &model);
        }
    }
}
