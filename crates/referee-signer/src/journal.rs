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
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::atomic_write;

const VERSION: u32 = 2;
const PENDING_VERSION: u32 = 1;
const PENDING_MAC_DOMAIN: &[u8] = b"duskchess.pending-reservation.mac.v1";

#[derive(Clone, Copy)]
struct VerifiedJournal {
    sha256: [u8; 32],
    referee_pk: PublicKey,
    version: u32,
    count: usize,
}

static VERIFIED_CACHE: OnceLock<Mutex<HashMap<PathBuf, VerifiedJournal>>> = OnceLock::new();

#[cfg(test)]
thread_local! {
    // Count only verification of historical entries, isolated per test.
    pub(super) static HISTORY_CHECKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    // Count durability barrier syncs when resuming or recovering an existing pending file.
    pub(super) static PENDING_SYNC_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

// Call only under the sibling lock. Never hold the global mutex during I/O
// or signature verification for an individual journal.
fn verified_cache() -> &'static Mutex<HashMap<PathBuf, VerifiedJournal>> {
    VERIFIED_CACHE.get_or_init(Mutex::default)
}

fn cached(path: &Path, sha256: [u8; 32], pk: &PublicKey) -> Option<VerifiedJournal> {
    let entry = *verified_cache().lock().ok()?.get(path)?;
    (entry.sha256 == sha256 && entry.referee_pk == *pk).then_some(entry)
}

pub(super) fn default_path(key: &Path) -> PathBuf {
    let mut path = key.as_os_str().to_owned();
    path.push(".journal.json");
    path.into()
}

pub(super) fn pending_path(path: &Path) -> PathBuf {
    let mut pending = path.as_os_str().to_owned();
    pending.push(".pending.json");
    pending.into()
}

/// Returns `Ok(true)` if `path` exists and is not a symbolic link, `Ok(false)` if absent.
pub(super) fn check_regular_exists(path: &Path, label: &str) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                !meta.file_type().is_symlink(),
                "{label} must not be a symbolic link"
            );
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e).with_context(|| format!("cannot inspect {label}")),
    }
}

/// Re-establishes durability for an already-visible file and its parent directory
/// (covers crashes between rename and directory fsync).
fn sync_path_and_parent(path: &Path, count_pending_sync: bool) -> Result<()> {
    // Windows requires write access on the handle for FlushFileBuffers (sync_all).
    File::options()
        .read(true)
        .write(true)
        .open(path)
        .with_context(|| format!("cannot open {} for sync", path.display()))?
        .sync_all()
        .with_context(|| format!("cannot sync {}", path.display()))?;
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        let parent = if parent.as_os_str().is_empty() {
            Path::new(".")
        } else {
            parent
        };
        File::open(parent)
            .with_context(|| format!("cannot open {} directory for sync", path.display()))?
            .sync_all()
            .with_context(|| format!("cannot sync {} directory", path.display()))?;
    }
    #[cfg(test)]
    if count_pending_sync {
        PENDING_SYNC_CALLS.set(PENDING_SYNC_CALLS.get() + 1);
    }
    #[cfg(not(test))]
    let _ = count_pending_sync;
    Ok(())
}

pub(super) fn remove_if_exists(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => {
            #[cfg(unix)]
            if let Some(parent) = path.parent() {
                let parent = if parent.as_os_str().is_empty() {
                    Path::new(".")
                } else {
                    parent
                };
                File::open(parent)?.sync_all()?;
            }
            Ok(())
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).context("cannot remove pending reservation"),
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Journal {
    version: u32,
    referee_pk: PublicKey,
    entries: Vec<Entry>,
}

#[derive(Clone, Serialize, Deserialize)]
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

/// Write-ahead signing intent persisted, authenticated with an HMAC-SHA256 keyed from
/// the referee secret key, and `fsync`'d under the journal lock before any signature is
/// produced. Guarantees crash-safe equivocation and sequence-slot reservation.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PendingReservation {
    version: u32,
    referee_pk: PublicKey,
    sequence: u64,
    #[serde(flatten)]
    decision: Decision,
    message: String,
    mac: String,
}

fn compute_pending_mac(
    sk: &SecretKey,
    version: u32,
    referee_pk: &PublicKey,
    sequence: u64,
    decision: &Decision,
    message_hex: &str,
) -> [u8; 32] {
    let key_bytes = Zeroizing::new(sk.to_bytes());
    let mac_key: Zeroizing<[u8; 32]> = Zeroizing::new(
        Sha256::new()
            .chain_update(PENDING_MAC_DOMAIN)
            .chain_update(key_bytes.as_slice())
            .finalize()
            .into(),
    );
    let mut ipad = Zeroizing::new([0x36u8; 64]);
    let mut opad = Zeroizing::new([0x5cu8; 64]);
    for (i, b) in mac_key.iter().enumerate() {
        ipad[i] ^= b;
        opad[i] ^= b;
    }
    let mut inner = Sha256::new();
    inner.update(ipad.as_slice());
    inner.update(version.to_le_bytes());
    inner.update(referee_pk.to_bytes());
    inner.update(sequence.to_le_bytes());
    inner.update(decision.contract_id.as_bytes());
    inner.update(decision.match_id);
    inner.update((decision.domain.len() as u32).to_le_bytes());
    inner.update(decision.domain.as_bytes());
    inner.update([decision.outcome.map_or(0, |o| o as u8)]);
    inner.update(decision.game_hash);
    inner.update((message_hex.len() as u32).to_le_bytes());
    inner.update(message_hex.as_bytes());
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad.as_slice());
    outer.update(inner_hash);
    outer.finalize().into()
}

impl PendingReservation {
    fn new(
        sk: &SecretKey,
        referee_pk: PublicKey,
        sequence: u64,
        decision: Decision,
        message: String,
    ) -> Self {
        let mac = hex::encode(compute_pending_mac(
            sk,
            PENDING_VERSION,
            &referee_pk,
            sequence,
            &decision,
            &message,
        ));
        Self {
            version: PENDING_VERSION,
            referee_pk,
            sequence,
            decision,
            message,
            mac,
        }
    }

    fn read_and_validate(
        path: &Path,
        sk: Option<&SecretKey>,
        pk: &PublicKey,
        expected_contract: Option<ContractId>,
    ) -> Result<Option<(Self, [u8; ATTESTATION_LEN])>> {
        if !check_regular_exists(path, "pending reservation")? {
            return Ok(None);
        }
        let bytes = fs::read(path).context("cannot read pending reservation")?;
        let pending: Self =
            serde_json::from_slice(&bytes).context("invalid pending reservation")?;
        ensure!(
            pending.version == PENDING_VERSION,
            "unsupported pending reservation version"
        );
        ensure!(
            pending.referee_pk == *pk,
            "pending reservation referee_pk differs from own key"
        );
        ensure!(
            pending.sequence >= 1,
            "invalid pending reservation sequence"
        );
        if let Some(contract_id) = expected_contract {
            ensure!(
                pending.decision.contract_id == contract_id,
                "pending reservation contract_id differs from configured contract"
            );
        }
        let domain = pending.decision.domain_bytes();
        ensure!(
            pending.decision.domain.as_bytes() == domain,
            "invalid pending reservation domain"
        );
        let mut message = [0u8; ATTESTATION_LEN];
        hex::decode_to_slice(&pending.message, &mut message)
            .context("invalid pending reservation message")?;
        ensure!(
            pending.decision.matches_message(domain, &message),
            "pending reservation decision differs from message"
        );
        let mut provided_mac = [0u8; 32];
        hex::decode_to_slice(&pending.mac, &mut provided_mac)
            .context("invalid pending reservation mac")?;
        if let Some(sk) = sk {
            let expected_mac = compute_pending_mac(
                sk,
                pending.version,
                &pending.referee_pk,
                pending.sequence,
                &pending.decision,
                &pending.message,
            );
            ensure!(
                bool::from(expected_mac.ct_eq(&provided_mac)),
                "pending reservation mac mismatch"
            );
        }
        Ok(Some((pending, message)))
    }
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
            referee_pk: self.referee_pk,
            version: self.version,
            count: self.entries.len(),
        };
        if let Ok(mut cache) = verified_cache().lock() {
            cache.insert(path.to_owned(), entry);
        }
    }

    fn matches_last_committed(
        &self,
        pending: &PendingReservation,
        message: &[u8; ATTESTATION_LEN],
    ) -> bool {
        if pending.sequence != self.entries.len() as u64 {
            return false;
        }
        let Some(entry) = self.entries.last() else {
            return false;
        };
        let old = &entry.decision;
        if old.contract_id != pending.decision.contract_id
            || old.match_id != pending.decision.match_id
            || old.domain != pending.decision.domain
            || old.outcome != pending.decision.outcome
            || old.game_hash != pending.decision.game_hash
        {
            return false;
        }
        match &entry.message {
            Some(stored) => stored == &pending.message,
            None => self.referee_pk.verify(&entry.signature, message).is_ok(),
        }
    }

    pub(super) fn summary(path: &Path, pk: &PublicKey) -> Result<(usize, [u8; 32])> {
        let _lock = lock(path)?;
        let pending = pending_path(path);
        let pending_exists = check_regular_exists(&pending, "pending reservation")?;
        let bytes = fs::read(path).context("cannot open decision journal")?;
        let sha256 = Sha256::digest(&bytes).into();
        if !pending_exists && let Some(entry) = cached(path, sha256, pk) {
            return Ok((entry.count, entry.sha256));
        }
        let (journal, sha256) = load_verified(path, pk, &bytes)?;
        if let Some((res, msg)) = PendingReservation::read_and_validate(&pending, None, pk, None)? {
            ensure!(
                journal.matches_last_committed(&res, &msg),
                "unresolved pending reservation in decision journal"
            );
        }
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

    fn commit_signed(
        &mut self,
        path: &Path,
        existing: bool,
        decision: Decision,
        message: &[u8; ATTESTATION_LEN],
        signature: Signature,
    ) -> Result<String> {
        self.referee_pk
            .verify(&signature, message)
            .map_err(|_| anyhow::anyhow!("signature failed local verification"))?;
        self.entries.push(Entry {
            decision,
            signature,
            message: Some(hex::encode(message)),
        });
        self.save(path, existing)?;
        remove_if_exists(&pending_path(path))?;
        Ok(bs58::encode(signature.to_bytes()).into_string())
    }
}

// The journal itself is replaced on every commit. Hold a stable sibling lock
// during key generation and across the entire read/check/reserve/sign/persist sequence.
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
    record_with_signer(
        path,
        init,
        decision,
        sk,
        pk,
        message,
        check_freshness,
        |msg| Ok(sk.sign(msg)),
    )
}

fn load_verified(path: &Path, pk: &PublicKey, bytes: &[u8]) -> Result<(Journal, [u8; 32])> {
    let sha256: [u8; 32] = Sha256::digest(bytes).into();
    let journal = Journal::parse(bytes, pk)?;
    let verified = cached(path, sha256, pk)
        .is_some_and(|e| e.version == journal.version && e.count == journal.entries.len());
    journal.validate(!verified)?;
    if !verified {
        journal.cache_verified(path, sha256);
    }
    Ok((journal, sha256))
}

fn next_sequence(journal: &Journal) -> Result<u64> {
    journal
        .entries
        .len()
        .checked_add(1)
        .and_then(|n| u64::try_from(n).ok())
        .context("journal sequence overflow")
}

#[allow(clippy::too_many_arguments)]
pub(super) fn record_with_signer(
    path: &Path,
    init: bool,
    decision: Decision,
    sk: &SecretKey,
    pk: &PublicKey,
    message: &[u8],
    check_freshness: impl FnOnce() -> Result<()>,
    sign: impl FnOnce(&[u8; ATTESTATION_LEN]) -> Result<Signature>,
) -> Result<String> {
    let _lock = lock(path)?;
    let pending = pending_path(path);
    let (mut journal, existing) = match fs::read(path) {
        Ok(bytes) => (load_verified(path, pk, &bytes)?.0, true),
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

    // Check the new decision against its canonical message before extending cached digest trust.
    let message_arr: &[u8; ATTESTATION_LEN] =
        message.try_into().context("invalid journal message")?;
    let domain = decision.domain_bytes();
    ensure!(
        decision.domain.as_bytes() == domain && decision.matches_message(domain, message_arr),
        "journal decision differs from signed message"
    );
    let message_hex = hex::encode(message_arr);

    let mut resuming_pending = false;
    if let Some((res, pending_msg)) =
        PendingReservation::read_and_validate(&pending, Some(sk), pk, None)?
    {
        if journal.matches_last_committed(&res, &pending_msg) {
            if existing {
                sync_path_and_parent(path, false)?;
            }
            remove_if_exists(&pending)?;
        } else {
            ensure!(
                res.sequence == next_sequence(&journal)?,
                "pending reservation sequence mismatch"
            );
            ensure!(
                res.decision.contract_id == decision.contract_id
                    && res.decision.match_id == decision.match_id,
                "unresolved pending reservation in decision journal"
            );
            ensure!(
                res.decision.game_hash == decision.game_hash,
                "conflicting game_hash in pending reservation for this match"
            );
            ensure!(
                res.decision.domain == decision.domain,
                "unresolved pending reservation in decision journal"
            );
            ensure!(
                res.decision.outcome == decision.outcome,
                "conflicting outcome in pending reservation for this match and domain"
            );
            ensure!(
                pending_msg == *message_arr,
                "conflicting message in pending reservation for this match and domain"
            );
            resuming_pending = true;
        }
    }

    // Skip re-querying chain tips under the lock for idempotent replays of already-recorded decisions.
    if let Some(signature) = journal.lookup(&decision)? {
        pk.verify(&signature, message_arr)
            .map_err(|_| anyhow::anyhow!("signature failed local verification"))?;
        return Ok(bs58::encode(signature.to_bytes()).into_string());
    }

    // Freshness check precedes reservation so an unreachable/expired node never leaves
    // an uncommitted pending reservation on disk.
    check_freshness()?;

    if resuming_pending {
        sync_path_and_parent(&pending, true)?;
    } else {
        let reservation = PendingReservation::new(
            sk,
            *pk,
            next_sequence(&journal)?,
            decision.clone(),
            message_hex,
        );
        atomic_write(&pending, &serde_json::to_vec_pretty(&reservation)?, false)
            .context("cannot persist pending signing reservation")?;
    }

    let signature = sign(message_arr)?;
    journal.commit_signed(path, existing, decision, message_arr, signature)
}

/// Validates the committed journal and any existing pending reservation (including MAC,
/// contract ID, and sequence) without signing. Used on daemon startup before touching any
/// remote node so tampered files fail closed immediately while actual signing waits until
/// node/contract verification succeeds.
pub(super) fn preflight_pending(
    path: &Path,
    sk: &SecretKey,
    pk: &PublicKey,
    expected_contract: Option<ContractId>,
) -> Result<()> {
    let _lock = lock(path)?;
    let bytes = fs::read(path).context("cannot open decision journal")?;
    let (journal, _) = load_verified(path, pk, &bytes)?;
    let pending = pending_path(path);
    let Some((res, pending_msg)) =
        PendingReservation::read_and_validate(&pending, Some(sk), pk, expected_contract)?
    else {
        return Ok(());
    };
    if journal.matches_last_committed(&res, &pending_msg) {
        return Ok(());
    }
    ensure!(
        res.sequence == next_sequence(&journal)?,
        "pending reservation sequence mismatch"
    );
    ensure!(
        journal.lookup(&res.decision)?.is_none(),
        "pending reservation duplicates an already-recorded decision"
    );
    Ok(())
}

/// Rolls forward a validated, authenticated, sequence-matching pending signing reservation
/// into the main journal (or cleans up a post-commit stale reservation). Returns `Ok(true)`
/// if a pending reservation was recovered or cleaned, `Ok(false)` if none existed.
pub(super) fn recover(
    path: &Path,
    init: bool,
    sk: &SecretKey,
    pk: &PublicKey,
    expected_contract: Option<ContractId>,
) -> Result<bool> {
    let _lock = lock(path)?;
    let pending = pending_path(path);
    let validated_pending =
        PendingReservation::read_and_validate(&pending, Some(sk), pk, expected_contract)?;
    let (mut journal, existing) = match fs::read(path) {
        Ok(bytes) => (load_verified(path, pk, &bytes)?.0, true),
        Err(e) if e.kind() == ErrorKind::NotFound && init => {
            ensure!(
                validated_pending.is_some(),
                "decision journal missing at {} and no pending reservation to recover",
                path.display()
            );
            (Journal::empty(*pk), false)
        }
        Err(e) => return Err(e).context("cannot open decision journal"),
    };

    let Some((res, pending_msg)) = validated_pending else {
        return Ok(false);
    };
    if journal.matches_last_committed(&res, &pending_msg) {
        if existing {
            sync_path_and_parent(path, false)?;
        }
        remove_if_exists(&pending)?;
        return Ok(true);
    }

    ensure!(
        res.sequence == next_sequence(&journal)?,
        "pending reservation sequence mismatch"
    );
    ensure!(
        journal.lookup(&res.decision)?.is_none(),
        "pending reservation duplicates an already-recorded decision"
    );

    sync_path_and_parent(&pending, true)?;
    let signature = sk.sign(&pending_msg);
    journal.commit_signed(path, existing, res.decision, &pending_msg, signature)?;
    Ok(true)
}

#[cfg(test)]
pub(super) fn test_pending_json(
    sk: &SecretKey,
    pk: PublicKey,
    sequence: u64,
    decision: Decision,
    message: &[u8],
) -> serde_json::Value {
    let res = PendingReservation::new(sk, pk, sequence, decision, hex::encode(message));
    serde_json::to_value(res).unwrap()
}
