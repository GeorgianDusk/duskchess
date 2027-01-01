//! Testnet referee. Only the two escrow attestations can be signed.
mod daemon;
pub use daemon::ServeArgs;
mod journal;
mod node;

use std::env;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use dusk_bytes::Serializable;
use dusk_core::signatures::bls::{PublicKey, SecretKey};
use escrow_types::{
    AttestationFields, EscrowStatus, MatchRecord, MatchState, Outcome, REQUIRED_CHAIN_ID,
    SETTLE_DOMAIN, VERIFY_DOMAIN,
};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use zeroize::Zeroizing;

const KEY_VAR: &str = "DUSKCHESS_REFEREE_KEY_FILE";
const MIN_BLOCKS: u64 = 6;
/// One deadline for both nodes' snapshots and the final checks under the journal lock.
const RPC_BUDGET: Duration = Duration::from_secs(25);
/// Freshness checks also have a smaller budget while holding the journal lock.
const FRESHNESS_BUDGET: Duration = Duration::from_secs(8);

pub fn parse_hex32(input: &str) -> Result<[u8; 32], &'static str> {
    let mut bytes = [0; 32];
    hex::decode_to_slice(input, &mut bytes).map_err(|_| "expected exactly 64 hex digits")?;
    Ok(bytes)
}

/// Fixtures represent a trusted, offline copy of a single match. When no
/// finalized height is given the fixture itself represents a finalized block.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    #[serde(skip)]
    nodes: Vec<node::Node>,
    #[serde(skip)]
    rpc_deadline: Option<Instant>,
    pub current_height: u64,
    #[serde(default)]
    pub finalized_height: Option<u64>,
    pub status: EscrowStatus,
    #[serde(with = "hex::serde")]
    pub match_id: [u8; 32],
    pub record: MatchRecord,
}

impl Snapshot {
    fn check_margin(&self, tip: u64) -> Result<()> {
        ensure!(
            tip.checked_add(MIN_BLOCKS)
                .is_some_and(|height| height <= self.record.settlement_deadline),
            "fewer than 6 blocks remain before settlement deadline"
        );
        Ok(())
    }

    pub fn from_fixture(path: &Path) -> Result<Self> {
        let file = File::open(path).context("cannot open fixture")?;
        serde_json::from_reader(file).context("invalid fixture")
    }
}

pub struct Referee {
    key: Zeroizing<SecretKey>,
    default_journal: PathBuf,
}

impl Referee {
    pub fn generate(path: &Path, force: bool) -> Result<String> {
        let key = Zeroizing::new(SecretKey::random(&mut OsRng));
        ensure!(*key != SecretKey::default(), "invalid generated key");
        let bytes = Zeroizing::new(key.to_bytes());
        let encoded = Zeroizing::new(hex::encode(bytes.as_slice()));
        let pk = PublicKey::from(&*key);
        let journal_path = journal::default_path(path);
        let _lock = journal::lock(&journal_path)?;
        ensure!(
            force || !journal_path.try_exists()?,
            "journal already exists (use --force to replace both key and journal)"
        );
        ensure!(
            !journal_path.is_dir(),
            "cannot replace a directory with a journal"
        );
        atomic_write(path, encoded.as_bytes(), force)
            .context("cannot save referee key (use --force to replace an existing key)")?;
        journal::Journal::empty(pk)
            .save(&journal_path, force)
            .context("key saved but journal creation failed")?;
        Ok(bs58::encode(pk.to_bytes()).into_string())
    }

    pub fn from_env() -> Result<Self> {
        let path = env::var_os(KEY_VAR)
            .filter(|s| !s.is_empty())
            .context("DUSKCHESS_REFEREE_KEY_FILE is unset or empty")?;
        let text = Zeroizing::new(
            fs::read_to_string(&path).context("cannot read DUSKCHESS_REFEREE_KEY_FILE")?,
        );
        let mut bytes = Zeroizing::new([0u8; 32]);
        hex::decode_to_slice(text.trim(), &mut *bytes)
            .map_err(|_| anyhow::anyhow!("expected a 64-digit hex referee key"))?;
        let key = SecretKey::from_bytes(&bytes)
            .map(Zeroizing::new)
            .map_err(|_| anyhow::anyhow!("invalid referee key"))?;
        ensure!(*key != SecretKey::default(), "invalid zero referee key");
        Ok(Self {
            key,
            default_journal: journal::default_path(Path::new(&path)),
        })
    }

    pub fn public_key(&self) -> String {
        bs58::encode(PublicKey::from(&*self.key).to_bytes()).into_string()
    }

    /// None selects verification. A settlement always has an explicit outcome.
    pub fn sign(
        &self,
        snapshot: &Snapshot,
        match_id: [u8; 32],
        game_hash: [u8; 32],
        outcome: Option<Outcome>,
        journal: Option<&Path>,
        init_journal: bool,
    ) -> Result<String> {
        let status = &snapshot.status;
        let record = &snapshot.record;
        let pk = PublicKey::from(&*self.key);
        ensure!(
            status.chain_id == REQUIRED_CHAIN_ID,
            "expected escrow chain_id 2"
        );
        ensure!(
            status.referee_pk == pk,
            "escrow referee_pk differs from own key"
        );
        ensure!(snapshot.match_id == match_id, "fixture match_id mismatch");
        match (record.state, outcome) {
            (MatchState::Funded, _) => {}
            (MatchState::Verification, Some(_)) => {
                ensure!(
                    record.game_hash == game_hash,
                    "verification game_hash mismatch"
                );
            }
            _ => anyhow::bail!("cannot sign in match state {:?}", record.state),
        }
        let finalized = snapshot.finalized_height.unwrap_or(snapshot.current_height);
        ensure!(
            finalized <= snapshot.current_height,
            "finalized height exceeds tip"
        );
        ensure!(record.funded_at <= finalized, "funding block is not final");
        snapshot.check_margin(snapshot.current_height)?;

        let fields = AttestationFields {
            chain_id: status.chain_id,
            contract_id: &status.contract_id,
            match_id: &match_id,
            white: &record.white,
            black: &record.black,
            stake_per_player: record.stake_lux,
            game_hash: &game_hash,
        };
        let (domain, message) = match outcome {
            Some(result) => (SETTLE_DOMAIN, fields.settle_message(result)),
            None => (VERIFY_DOMAIN, fields.verification_message()),
        };
        let decision = journal::Decision {
            contract_id: status.contract_id,
            match_id,
            domain: std::str::from_utf8(domain)?.to_owned(),
            outcome,
            game_hash,
        };
        journal::record(
            journal.unwrap_or(&self.default_journal),
            init_journal,
            decision,
            &self.key,
            &pk,
            &message,
            || {
                let freshness = Instant::now() + FRESHNESS_BUDGET;
                let deadline = snapshot
                    .rpc_deadline
                    .map_or(freshness, |end| end.min(freshness));
                for node in &snapshot.nodes {
                    snapshot.check_margin(node.fetch_tip_height_within(deadline)?)?;
                }
                ensure!(Instant::now() < deadline, "node RPC deadline exceeded");
                Ok(())
            },
        )
    }
}

// Use the destination filesystem for the rename, including for bare filenames.
fn atomic_write(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    let parent = path.parent().context("missing file name")?;
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    if replace {
        tmp.persist(path)?;
    } else {
        tmp.persist_noclobber(path)?;
    }
    #[cfg(unix)]
    File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests;
