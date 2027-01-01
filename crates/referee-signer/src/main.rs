use std::path::PathBuf;

use anyhow::Result;
use clap::{Args, Parser, Subcommand};
use duskchess_referee_signer::{Referee, Snapshot, parse_hex32};
use escrow_types::Outcome;

#[derive(Parser)]
#[command(version, about = "DuskChess testnet escrow referee")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve authenticated signing requests using an existing journal.
    Serve(duskchess_referee_signer::ServeArgs),
    /// Generate a key and its empty .journal.json file and print the base58 public key.
    Keygen {
        #[arg(long)]
        out: PathBuf,
        /// Replace both the key and its journal, discarding previous decisions.
        #[arg(long)]
        force: bool,
    },
    /// Print the public key for DUSKCHESS_REFEREE_KEY_FILE.
    Pubkey,
    /// Sign a verification attestation for a funded match.
    SignVerify(SignArgs),
    /// Sign the final result of a funded or verifying match.
    SignSettle {
        #[command(flatten)]
        args: SignArgs,
        #[arg(long, value_parser = parse_outcome, value_name = "WhiteWin|BlackWin|Draw|Void")]
        outcome: Outcome,
    },
    /// Roll forward or clean up a validated pending signing reservation after a crash.
    Recover {
        /// Override the default <DUSKCHESS_REFEREE_KEY_FILE>.journal.json.
        #[arg(long)]
        journal: Option<PathBuf>,
        /// Allow creating a missing journal if a crash occurred on the very first --init-journal sign.
        #[arg(long)]
        init_journal: bool,
        /// Optional 64-hex contract ID that the pending reservation must match.
        #[arg(long, value_parser = parse_hex32, value_name = "64-hex")]
        contract_id: Option<[u8; 32]>,
    },
}

fn parse_outcome(name: &str) -> Result<Outcome, &'static str> {
    match name {
        "WhiteWin" => Ok(Outcome::WhiteWin),
        "BlackWin" => Ok(Outcome::BlackWin),
        "Draw" => Ok(Outcome::Draw),
        "Void" => Ok(Outcome::Void),
        _ => Err("expected WhiteWin, BlackWin, Draw, or Void"),
    }
}

#[derive(Args)]
struct SignArgs {
    #[arg(long, value_parser = parse_hex32, value_name = "64-hex")]
    match_id: [u8; 32],
    #[arg(long, value_parser = parse_hex32, value_name = "64-hex")]
    game_hash: [u8; 32],
    /// Override the default <DUSKCHESS_REFEREE_KEY_FILE>.journal.json.
    #[arg(long)]
    journal: Option<PathBuf>,
    /// Create a missing journal only on first use. Never resets an existing journal.
    #[arg(long)]
    init_journal: bool,
    /// Offline testing only. Never use a fixture for live signing.
    #[cfg(any(debug_assertions, feature = "offline-fixture"))]
    #[arg(long, required_unless_present = "node_url", conflicts_with_all = ["node_url", "contract_id"])]
    unsafe_offline_fixture: Option<PathBuf>,
    /// HTTPS node URL. HTTP is allowed only on localhost, 127.0.0.1 or [::1].
    #[cfg(any(debug_assertions, feature = "offline-fixture"))]
    #[arg(long, requires = "contract_id")]
    node_url: Option<String>,
    #[cfg(any(debug_assertions, feature = "offline-fixture"))]
    #[arg(long, requires = "node_url", value_parser = parse_hex32, value_name = "64-hex")]
    contract_id: Option<[u8; 32]>,
    /// HTTPS node URL. HTTP is allowed only on localhost, 127.0.0.1 or [::1].
    #[cfg(not(any(debug_assertions, feature = "offline-fixture")))]
    #[arg(long)]
    node_url: String,
    #[cfg(not(any(debug_assertions, feature = "offline-fixture")))]
    #[arg(long, value_parser = parse_hex32, value_name = "64-hex")]
    contract_id: [u8; 32],
}

impl SignArgs {
    fn sign(self, outcome: Option<Outcome>) -> Result<String> {
        let referee = Referee::from_env()?;
        #[cfg(any(debug_assertions, feature = "offline-fixture"))]
        let snapshot = match (self.unsafe_offline_fixture, self.node_url, self.contract_id) {
            (Some(path), None, None) => Snapshot::from_fixture(&path)?,
            (None, Some(url), Some(id)) => Snapshot::from_node(&url, id, self.match_id)?,
            _ => anyhow::bail!(
                "choose --unsafe-offline-fixture or both --node-url and --contract-id"
            ),
        };
        #[cfg(not(any(debug_assertions, feature = "offline-fixture")))]
        let snapshot = Snapshot::from_node(&self.node_url, self.contract_id, self.match_id)?;
        referee.sign(
            &snapshot,
            self.match_id,
            self.game_hash,
            outcome,
            self.journal.as_deref(),
            self.init_journal,
        )
    }
}

fn main() -> Result<()> {
    let output = match Cli::parse().command {
        Command::Serve(args) => return args.run(),
        Command::Keygen { out, force } => Referee::generate(&out, force)?,
        Command::Pubkey => Referee::from_env()?.public_key(),
        Command::SignVerify(args) => args.sign(None)?,
        Command::SignSettle { args, outcome } => args.sign(Some(outcome))?,
        Command::Recover {
            journal,
            init_journal,
            contract_id,
        } => {
            let recovered = Referee::from_env()?.recover_pending(
                journal.as_deref(),
                init_journal,
                contract_id,
            )?;
            if recovered {
                "recovered".to_owned()
            } else {
                "clean".to_owned()
            }
        }
    };
    println!("{output}");
    Ok(())
}
