use crate::{
    RecordContext, RecordValidator, Referee, Snapshot,
    journal::{self, Journal},
    node::Node,
    parse_hex32,
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use clap::Args;
use dusk_core::{abi::ContractId, signatures::bls::PublicKey};
use escrow_types::{EscrowStatus, Outcome, REQUIRED_CHAIN_ID};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    io::{self, Write},
    net::SocketAddr,
    path::PathBuf,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tiny_http::Header;
use zeroize::Zeroizing;

mod http;

const STATUS_TIP_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Args)]
pub struct ServeArgs {
    #[arg(long)]
    pub bind: String,
    #[arg(long, value_parser = parse_hex32, value_name="64-hex")]
    pub contract_id: [u8; 32],
    #[arg(long)]
    pub node_url: String,
    #[arg(long)]
    pub secondary_node_url: Option<String>,
    #[arg(long)]
    pub journal: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Verify {
    match_id: String,
    record: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settle {
    match_id: String,
    record: String,
    outcome: Outcome,
}

struct Tokens {
    primary: [u8; 32],
    next: [u8; 32],
    status: Option<[u8; 32]>,
}

impl Tokens {
    fn from_env() -> Result<Self> {
        fn digest(name: &str) -> Result<[u8; 32]> {
            let token = Zeroizing::new(
                env::var(name).map_err(|_| anyhow::anyhow!("missing or invalid {name}"))?,
            );
            ensure!(
                token.len() >= 32 && token.bytes().all(|b| b.is_ascii_graphic()),
                "invalid {name}"
            );
            Ok(Sha256::digest(token.as_bytes()).into())
        }
        let primary = digest("DUSKCHESS_SIGNER_TOKEN")?;
        let next = if env::var_os("DUSKCHESS_SIGNER_TOKEN_NEXT").is_some() {
            digest("DUSKCHESS_SIGNER_TOKEN_NEXT")?
        } else {
            primary
        };
        let status = if env::var_os("DUSKCHESS_SIGNER_STATUS_TOKEN").is_some() {
            let hash = digest("DUSKCHESS_SIGNER_STATUS_TOKEN")?;
            ensure!(
                !bool::from(primary.ct_eq(&hash) | next.ct_eq(&hash)),
                "DUSKCHESS_SIGNER_STATUS_TOKEN must differ from signing tokens"
            );
            Some(hash)
        } else {
            None
        };
        Ok(Self {
            primary,
            next,
            status,
        })
    }

    fn role(&self, headers: &[Header], is_status: bool) -> Option<&'static str> {
        let mut auth = headers.iter().filter(|h| h.field.equiv("Authorization"));
        let token = auth
            .next()
            .and_then(|h| h.value.as_str().strip_prefix("Bearer "))?;
        if auth.next().is_some() {
            return None;
        }
        // Fixed-size comparisons hide token lengths. Always check both signing slots.
        let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        let signing = self.primary.ct_eq(&digest) | self.next.ct_eq(&digest);
        let status = self.status.is_some_and(|s| bool::from(s.ct_eq(&digest)));
        if bool::from(signing) {
            Some("signer")
        } else if is_status && status {
            Some("status")
        } else {
            None
        }
    }
}

fn same_configuration(a: &EscrowStatus, b: &EscrowStatus) -> bool {
    a.chain_id == b.chain_id
        && a.contract_id == b.contract_id
        && a.referee_pk == b.referee_pk
        && a.timing == b.timing
        && a.max_stake_lux == b.max_stake_lux
        && a.max_total_locked_lux == b.max_total_locked_lux
}

impl ServeArgs {
    #[cfg(feature = "chess")]
    pub fn run(self) -> Result<()> {
        self.run_with_validator(crate::ChessRecordValidator)
    }

    pub fn run_with_validator<V: RecordValidator>(self, validator: V) -> Result<()> {
        self.run_with_validator_on_ready(validator, |_| {})
    }

    pub fn run_with_validator_on_ready<V: RecordValidator>(
        mut self,
        validator: V,
        on_ready: impl FnOnce(SocketAddr),
    ) -> Result<()> {
        if self.secondary_node_url.is_none() {
            self.secondary_node_url = match env::var("SECONDARY_NODE_URL") {
                Ok(url) => {
                    let trimmed = url.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                }
                Err(env::VarError::NotPresent) => None,
                Err(env::VarError::NotUnicode(_)) => {
                    anyhow::bail!("SECONDARY_NODE_URL must be valid UTF-8")
                }
            };
        }
        let tokens = Tokens::from_env()?;
        let referee = Referee::from_env()?;
        let pk = PublicKey::from(&*referee.key);
        let expected_contract = Some(ContractId::from(self.contract_id));
        // Validate the committed journal and any pending reservation (MAC, contract ID,
        // sequence) before touching any remote node, so tampered files fail closed immediately.
        journal::preflight_pending(&self.journal, &referee.key, &pk, expected_contract)?;
        let node = Node::new(&self.node_url)?;
        let deadline = Instant::now() + crate::RPC_BUDGET;
        let status = node.status(self.contract_id, deadline)?;
        ensure!(
            status.referee_pk == pk,
            "escrow referee_pk differs from own key"
        );
        if let Some(url) = &self.secondary_node_url {
            ensure!(
                same_configuration(
                    &status,
                    &Node::new(url)?.status(self.contract_id, deadline)?
                ),
                "nodes disagree on escrow status"
            );
        }
        // Only roll forward (sign & commit) a validated pending reservation AFTER the node
        // has confirmed our key matches the configured contract.
        journal::recover(&self.journal, false, &referee.key, &pk, expected_contract)?;
        Journal::summary(&self.journal, &pk)?;
        let bind = self.bind.clone();
        let single_node = self.secondary_node_url.is_none();
        http::serve(
            &bind,
            move |addr| {
                if single_node {
                    let _ = writeln!(
                        io::stderr(),
                        "warning: running with a single Dusk node; configure SECONDARY_NODE_URL or --secondary-node-url for cross-node verification"
                    );
                }
                on_ready(addr);
            },
            move |req| {
                let route = (req.method.as_str(), req.path.as_str());
                let Some(role) = tokens.role(&req.headers, route == ("GET", "/v1/status")) else {
                    return Ok((401, json!({"error":"unauthorized"})));
                };
                let body = match route {
                    ("GET", "/v1/status") => self.status(&referee, &node, role)?,
                    ("POST", "/v1/verify" | "/v1/settle") => {
                        let Some(body) = req.read_body()? else {
                            return Ok((413, json!({"error":"body too large"})));
                        };
                        self.sign(&referee, &validator, &body, req.path == "/v1/settle")?
                    }
                    _ => return Ok((404, json!({"error":"not found"}))),
                };
                Ok((200, body))
            },
        )
    }

    fn reconcile_pending_if_present(&self, referee: &Referee, pk: &PublicKey) -> Result<()> {
        if journal::check_regular_exists(
            &journal::pending_path(&self.journal),
            "pending reservation",
        )? {
            journal::recover(
                &self.journal,
                false,
                &referee.key,
                pk,
                Some(ContractId::from(self.contract_id)),
            )?;
        }
        Ok(())
    }

    fn status(&self, referee: &Referee, node: &Node, role: &str) -> Result<Value> {
        let pk = PublicKey::from(&*referee.key);
        // Reconcile any authenticated pending reservation when polled by a signing caller
        // (such as game-server's pre-sign status check) so transient disk errors recover
        // automatically without restarting the daemon, while keeping status-only tokens read-only.
        if role == "signer" {
            self.reconcile_pending_if_present(referee, &pk)?;
        }
        let (count, head) = Journal::summary(&self.journal, &pk)?;
        let tip = node.fetch_tip_height_within(Instant::now() + STATUS_TIP_TIMEOUT)?;
        Ok(
            json!({"refereePk":referee.public_key(),"contractId":hex::encode(self.contract_id),
            "journalEntries":count,"journalHead":hex::encode(head),"nodeTip":tip,"role":role}),
        )
    }

    fn sign<V: RecordValidator>(
        &self,
        referee: &Referee,
        validator: &V,
        body: &[u8],
        settle: bool,
    ) -> Result<Value> {
        let (id, encoded, outcome) = if settle {
            let s: Settle = serde_json::from_slice(body)?;
            (s.match_id, s.record, Some(s.outcome))
        } else {
            let v: Verify = serde_json::from_slice(body)?;
            (v.match_id, v.record, None)
        };
        let bytes = STANDARD.decode(encoded)?;
        let id = parse_hex32(&id).ok().context("invalid match ID")?;
        let ctx = RecordContext {
            chain_id: REQUIRED_CHAIN_ID,
            contract_id: self.contract_id,
            match_id: id,
            outcome,
        };
        let hash = validator.validate(&bytes, &ctx)?;
        let pk = PublicKey::from(&*referee.key);
        self.reconcile_pending_if_present(referee, &pk)?;
        let deadline = Instant::now() + crate::RPC_BUDGET;
        let mut snapshot =
            Snapshot::from_node_within(&self.node_url, self.contract_id, id, deadline)?;
        if let Some(url) = &self.secondary_node_url {
            // Each snapshot independently requires funding final before its contract read.
            let other = Snapshot::from_node_within(url, self.contract_id, id, deadline)?;
            ensure!(
                same_configuration(&snapshot.status, &other.status)
                    && snapshot.record == other.record,
                "nodes disagree"
            );
            snapshot.current_height = snapshot.current_height.max(other.current_height);
            snapshot.nodes.extend(other.nodes);
        }
        let signature = referee.sign(&snapshot, id, hash, outcome, Some(&self.journal), false)?;
        Ok(json!({"gameHash":hex::encode(hash),"signature":signature}))
    }
}
