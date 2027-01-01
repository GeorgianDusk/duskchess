use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use anyhow::{Context, Result, ensure};
use dusk_bytes::Serializable;
use dusk_core::{
    abi::ContractId,
    signatures::bls::{PublicKey, SecretKey, Signature},
};
use escrow_types::{ATTESTATION_LEN, Outcome, REQUIRED_CHAIN_ID, SETTLE_DOMAIN, VERIFY_DOMAIN};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::atomic_write;

const VERSION: u32 = 2;

#[derive(Clone, Copy)]
struct VerifiedJournal {
    sha256: [u8; 32],
    referee_pk_bytes: [u8; 96],
    version: u32,
    count: usize,
}

static VERIFIED_CACHE: OnceLock<Mutex<HashMap<PathBuf, VerifiedJournal>>> = OnceLock::new();

#[cfg(test)]
thread_local! {
    // Count only verification of historical entries, isolated per test.
    pub(super) static HISTORY_CHECKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

// Call only under the sibling lock. Never hold the global mutex during I/O
// or signature verification for an individual journal.
fn verified_cache() -> &'static Mutex<HashMap<PathBuf, VerifiedJournal>> {
    VERIFIED_CACHE.get_or_init(Mutex::default)
}

fn cached(path: &Path, sha256: [u8; 32], pk: &PublicKey) -> Option<VerifiedJournal> {
    let entry = *verified_cache().lock().ok()?.get(path)?;
    (entry.sha256 == sha256 && entry.referee_pk_bytes == pk.to_bytes()).then_some(entry)
}

pub(super) fn default_path(key: &Path) -> PathBuf {
    let mut path = key.as_os_str().to_owned();
    path.push(".journal.json");
    path.into()
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Journal {
    version: u32,
    referee_pk: PublicKey,
    entries: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Decision {
    pub contract_id: ContractId,
    #[serde(with = "hex::serde")]
    pub match_id: [u8; 32],
    pub domain: String,
    pub outcome: Option<Outcome>,
    #[serde(with = "hex::serde")]
    pub game_hash: [u8; 32],
}

#[derive(Serialize, Deserialize)]
struct Entry {
    #[serde(flatten)]
    decision: Decision,
    signature: Signature,
    // Legacy v1 entries have no message and can only be verified on replay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

impl Decision {
    fn domain_bytes(&self) -> &'static [u8] {
        if self.outcome.is_some() {
            SETTLE_DOMAIN
        } else {
            VERIFY_DOMAIN
        }
    }

    fn matches_message(&self, domain: &[u8], message: &[u8; ATTESTATION_LEN]) -> bool {
        // AttestationFields encodes domain, chain, contract and match first,
        // followed by the two players and stake, then outcome and game hash.
        let contract = domain.len() + 1;
        let match_id = contract + self.contract_id.as_bytes().len();
        let hash = ATTESTATION_LEN - self.game_hash.len();
        message.starts_with(domain)
            && message[domain.len()] == REQUIRED_CHAIN_ID
            && &message[contract..match_id] == self.contract_id.as_bytes()
            && message[match_id..match_id + self.match_id.len()] == self.match_id
            && message[hash - 1] == self.outcome.map_or(0, |o| o as u8)
            && message[hash..] == self.game_hash
    }
}

impl Journal {
    fn parse(bytes: &[u8], pk: &PublicKey) -> Result<Self> {
        let journal: Journal = serde_json::from_slice(bytes).context("invalid decision journal")?;
        ensure!(
            matches!(journal.version, 1 | VERSION),
            "unsupported journal version"
        );
        ensure!(
            journal.referee_pk == *pk,
            "journal referee_pk differs from own key"
        );
        Ok(journal)
    }

    fn cache_verified(&self, path: &Path, sha256: [u8; 32]) {
        let entry = VerifiedJournal {
            sha256,
            referee_pk_bytes: self.referee_pk.to_bytes(),
            version: self.version,
            count: self.entries.len(),
        };
        if let Ok(mut cache) = verified_cache().lock() {
            cache.insert(path.to_owned(), entry);
        }
    }

    pub(super) fn summary(path: &Path, pk: &PublicKey) -> Result<(usize, [u8; 32])> {
        let _lock = lock(path)?;
        let bytes = fs::read(path).context("cannot open decision journal")?;
        let sha256 = Sha256::digest(&bytes).into();
        if let Some(entry) = cached(path, sha256, pk) {
            return Ok((entry.count, entry.sha256));
        }
        let journal = Self::parse(&bytes, pk)?;
        journal.validate(true)?;
        journal.cache_verified(path, sha256);
        Ok((journal.entries.len(), sha256))
    }

    #[cfg(test)]
    pub(super) fn count(path: &Path, pk: &PublicKey) -> Result<usize> {
        Ok(Self::summary(path, pk)?.0)
    }

    pub(super) fn empty(referee_pk: PublicKey) -> Self {
        Self {
            version: VERSION,
            referee_pk,
            entries: Vec::new(),
        }
    }

    pub(super) fn save(&self, path: &Path, replace: bool) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(self)?;
        atomic_write(path, &bytes, replace).context("cannot persist decision journal")?;
        self.cache_verified(path, Sha256::digest(&bytes).into());
        Ok(())
    }

    fn validate(&self, verify_signatures: bool) -> Result<()> {
        let mut seen = HashSet::new();
        let mut hashes = HashMap::new();
        for entry in &self.entries {
            let old = &entry.decision;
            let domain = old.domain_bytes();
            ensure!(old.domain.as_bytes() == domain, "invalid journal domain");
            ensure!(
                self.version == 1 || entry.message.is_some(),
                "missing journal message"
            );
            if verify_signatures {
                ensure!(entry.signature.is_valid(), "invalid journal signature");
            }
            if let Some(encoded) = &entry.message {
                let mut message = [0; ATTESTATION_LEN];
                hex::decode_to_slice(encoded, &mut message).context("invalid journal message")?;
                ensure!(
                    old.matches_message(domain, &message),
                    "journal decision differs from signed message"
                );
                if verify_signatures {
                    #[cfg(test)]
                    HISTORY_CHECKS.set(HISTORY_CHECKS.get() + 1);
                    self.referee_pk
                        .verify(&entry.signature, &message)
                        .map_err(|_| anyhow::anyhow!("invalid journal signature"))?;
                }
            }
            ensure!(
                seen.insert((old.contract_id.as_bytes(), &old.match_id, &old.domain)),
                "duplicate decision in journal"
            );
            let key = (old.contract_id.as_bytes(), &old.match_id);
            ensure!(
                *hashes.entry(key).or_insert(old.game_hash) == old.game_hash,
                "conflicting game_hash in journal"
            );
        }
        Ok(())
    }

    fn lookup(&self, decision: &Decision) -> Result<Option<Signature>> {
        let mut recorded = None;
        for entry in &self.entries {
            let old = &entry.decision;
            if old.contract_id == decision.contract_id && old.match_id == decision.match_id {
                ensure!(
                    old.game_hash == decision.game_hash,
                    "conflicting game_hash already recorded for this match"
                );
                if old.domain == decision.domain {
                    ensure!(
                        old.outcome == decision.outcome,
                        "conflicting outcome already recorded for this match and domain"
                    );
                    recorded = Some(entry.signature);
                }
            }
        }
        Ok(recorded)
    }
}

// The journal itself is replaced on every commit. Hold a stable sibling lock
// during key generation and across the entire read/check/sign/persist sequence.
pub(super) fn lock(path: &Path) -> Result<File> {
    let mut lock_path = path.as_os_str().to_owned();
    lock_path.push(".lock");
    let lock = File::options()
        .create(true)
        .append(true)
        .read(true)
        .open(lock_path)
        .context("cannot open journal lock")?;
    lock.lock().context("cannot lock journal")?;
    ensure!(!path.is_symlink(), "journal must not be a symbolic link");
    Ok(lock)
}

pub(super) fn record(
    path: &Path,
    init: bool,
    decision: Decision,
    sk: &SecretKey,
    pk: &PublicKey,
    message: &[u8],
    check_freshness: impl FnOnce() -> Result<()>,
) -> Result<String> {
    let _lock = lock(path)?;
    let (mut journal, existing) = match fs::read(path) {
        Ok(bytes) => {
            let sha256 = Sha256::digest(&bytes).into();
            let journal = Journal::parse(&bytes, pk)?;
            let verified = cached(path, sha256, pk).is_some_and(|entry| {
                entry.version == journal.version && entry.count == journal.entries.len()
            });
            journal.validate(!verified)?;
            if !verified {
                journal.cache_verified(path, sha256);
            }
            (journal, true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            ensure!(
                init,
                "decision journal missing at {}. Check the path or use --init-journal for first use",
                path.display()
            );
            (Journal::empty(*pk), false)
        }
        Err(e) => return Err(e).context("cannot read decision journal"),
    };

    // The saved digest will be trusted on the next call. Check the new
    // decision against its canonical message before extending that trust.
    let domain = decision.domain_bytes();
    ensure!(
        decision.domain.as_bytes() == domain
            && decision.matches_message(
                domain,
                message.try_into().context("invalid journal message")?
            ),
        "journal decision differs from signed message"
    );
    let recorded = journal.lookup(&decision)?;
    // Skip re-querying chain tips under the lock for idempotent replays of already-recorded decisions.
    if recorded.is_none() {
        check_freshness()?;
    }
    let signature = recorded.unwrap_or_else(|| sk.sign(message));
    pk.verify(&signature, message)
        .map_err(|_| anyhow::anyhow!("signature failed local verification"))?;
    if recorded.is_none() {
        journal.entries.push(Entry {
            decision,
            signature,
            message: Some(hex::encode(message)),
        });
        journal.save(path, existing)?;
    }
    Ok(bs58::encode(signature.to_bytes()).into_string())
}
