//! Testnet-only gas relayer and wallet signature verifier.
mod submit;

use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand};
use dusk_bytes::Serializable;
use dusk_core::signatures::bls::{PublicKey, SecretKey, Signature};
use rand::rngs::OsRng;
use serde_json::json;
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::ExitCode,
};
use tempfile::NamedTempFile;
use zeroize::Zeroizing;

const GAS_KEY: &str = "DUSKCHESS_GAS_KEY_FILE";

#[derive(Parser)]
#[command(version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Create a new gas key without overwriting an existing file.
    Keygen {
        #[arg(long)]
        out: PathBuf,
    },
    /// Verify the wallet signature over the exact bytes supplied by the login service.
    VerifyAuth {
        #[arg(long, allow_hyphen_values = true)]
        account: String,
        #[arg(long, allow_hyphen_values = true)]
        message_hex: String,
        /// 96 hex characters or the base58-encoded 48-byte signature.
        #[arg(long, alias = "signature-base58", allow_hyphen_values = true)]
        signature_hex: String,
    },
    /// Send a zero-value permissionless call paid by DUSKCHESS_GAS_KEY_FILE.
    Submit(submit::Submit),
}

fn keygen(path: &Path) -> Result<String> {
    let key = Zeroizing::new(SecretKey::random(&mut OsRng));
    ensure!(*key != SecretKey::default(), "invalid generated key");
    let bytes = Zeroizing::new(key.to_bytes());
    let text = Zeroizing::new(hex::encode(bytes.as_slice()));
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(text.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist_noclobber(path)
        .context("cannot create gas key")?;
    Ok(bs58::encode(PublicKey::from(&*key).to_bytes()).into_string())
}

fn gas_key() -> Result<Zeroizing<SecretKey>> {
    let path = env::var_os(GAS_KEY)
        .filter(|p| !p.is_empty())
        .context("missing DUSKCHESS_GAS_KEY_FILE")?;
    let text = Zeroizing::new(fs::read_to_string(path).context("cannot read gas key")?);
    let mut bytes = Zeroizing::new([0u8; 32]);
    hex::decode_to_slice(text.trim(), &mut *bytes)
        .map_err(|_| anyhow::anyhow!("expected 64 hex digits for gas key"))?;
    let key = SecretKey::from_bytes(&bytes)
        .map(Zeroizing::new)
        .map_err(|_| anyhow::anyhow!("invalid gas key"))?;
    ensure!(*key != SecretKey::default(), "invalid zero gas key");
    Ok(key)
}

fn verify_auth(account: &str, message: &str, signature: &str) -> Result<()> {
    let mut pk = [0u8; 96];
    ensure!(
        bs58::decode(account).onto(&mut pk[..])? == pk.len(),
        "invalid account length"
    );
    let pk = PublicKey::from_bytes(&pk).map_err(|_| anyhow::anyhow!("invalid account"))?;
    let mut sig = [0u8; 48];
    if signature.len() == 96 {
        hex::decode_to_slice(signature, &mut sig)?;
    } else {
        ensure!(
            bs58::decode(signature).onto(&mut sig[..])? == sig.len(),
            "invalid signature length"
        );
    }
    let sig = Signature::from_bytes(&sig).map_err(|_| anyhow::anyhow!("invalid signature"))?;
    let message = hex::decode(message)?;
    ensure!(!message.is_empty(), "empty challenge");
    pk.verify(&sig, &message)
        .map_err(|_| anyhow::anyhow!("signature mismatch"))
}

fn main() -> Result<ExitCode> {
    match Cli::parse().command {
        Command::Keygen { out } => println!("{}", keygen(&out)?),
        Command::Submit(args) => {
            let (hash, nonce) = args.run()?;
            println!("{}", json!({"txHash":hash, "nonce":nonce.to_string()}));
        }
        Command::VerifyAuth {
            account,
            message_hex,
            signature_hex,
        } => {
            let ok = verify_auth(&account, &message_hex, &signature_hex).is_ok();
            println!("{}", json!({"ok":ok}));
            if !ok {
                return Ok(ExitCode::FAILURE);
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}
