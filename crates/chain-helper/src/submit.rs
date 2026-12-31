use anyhow::{Context, Result, ensure};
use clap::Args;
use dusk_bytes::Serializable;
use dusk_core::{
    abi::ContractId,
    signatures::bls::PublicKey,
    transfer::{Transaction, data::ContractCall},
};
use escrow_types::{REQUIRED_CHAIN_ID, SettleArgs, VerificationArgs};
use rkyv::{
    AlignedVec, Archive, CheckBytes, Deserialize, Serialize,
    de::deserializers::SharedDeserializeMap, ser::serializers::AllocSerializer,
    validation::validators::DefaultValidator,
};
use serde_json::Value;
use std::time::Duration;

#[derive(Args)]
pub struct Submit {
    #[arg(long)]
    node_url: String,
    #[arg(long)]
    contract_id: String,
    #[arg(long = "fn")]
    function: String,
    #[arg(long)]
    args_hex: String,
    #[arg(long, default_value_t = 30_000_000)]
    gas_limit: u64,
    #[arg(long, default_value_t = 1)]
    gas_price: u64,
    /// Lower bound for the nonce when earlier submissions are still pending.
    #[arg(long, default_value_t = 0)]
    min_nonce: u64,
}

fn node_base(url: &str) -> Result<String> {
    ensure!(
        url.split_once("://")
            .is_some_and(|(scheme, _)| matches!(scheme, "http" | "https")),
        "invalid node URL"
    );
    let parsed = url::Url::parse(url)?;
    ensure!(
        parsed.scheme() == "https"
            || (parsed.scheme() == "http"
                && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))),
        "HTTPS required except on loopback"
    );
    ensure!(
        parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.query().is_none()
            && parsed.fragment().is_none(),
        "unexpected node URL components"
    );
    Ok(format!("{}/on", parsed.as_str().trim_end_matches('/')))
}

// These four ABI payloads are fixed-size. A valid archived root alone would
// also accept leading bytes. Re-encoding checks canonical padding as well.
fn decode<T>(bytes: &[u8]) -> Result<T>
where
    T: Archive + Serialize<AllocSerializer<512>>,
    T::Archived: for<'a> CheckBytes<DefaultValidator<'a>> + Deserialize<T, SharedDeserializeMap>,
{
    ensure!(
        bytes.len() == size_of::<T::Archived>(),
        "wrong argument length"
    );
    let mut aligned = AlignedVec::new();
    aligned.extend_from_slice(bytes);
    let args =
        rkyv::from_bytes::<T>(&aligned).map_err(|_| anyhow::anyhow!("invalid argument archive"))?;
    ensure!(
        rkyv::to_bytes::<_, 512>(&args)?.as_slice() == bytes,
        "noncanonical arguments"
    );
    Ok(args)
}

fn validated_call(contract_id: &str, function: &str, args_hex: &str) -> Result<ContractCall> {
    let mut id = [0; 32];
    hex::decode_to_slice(contract_id, &mut id).context("expected 64 hex digits for contract ID")?;
    let args = hex::decode(args_hex).context("invalid argument hex")?;
    match function {
        "begin_verification" => ensure!(
            decode::<VerificationArgs>(&args)?.signature.is_valid(),
            "invalid signature point"
        ),
        "settle" => ensure!(
            decode::<SettleArgs>(&args)?.signature.is_valid(),
            "invalid signature point"
        ),
        "expire" => {
            decode::<[u8; 32]>(&args)?;
        }
        "claim_for" => ensure!(
            decode::<([u8; 32], PublicKey)>(&args)?.1.is_valid(),
            "invalid player key"
        ),
        _ => anyhow::bail!("function not permitted"),
    }
    Ok(ContractCall::new(ContractId::from_bytes(id), function).with_raw_args(args))
}

impl Submit {
    pub fn run(self) -> Result<(String, u64)> {
        let call = validated_call(&self.contract_id, &self.function, &self.args_hex)?;
        let base = node_base(&self.node_url)?;
        ensure!(
            self.gas_price > 0
                && self.gas_limit > 0
                && self.gas_price.checked_mul(self.gas_limit).is_some(),
            "invalid gas settings"
        );
        let key = crate::gas_key()?;
        let pk = PublicKey::from(&*key);
        let account = bs58::encode(pk.to_bytes()).into_string();
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .redirects(0)
            .build();
        let query = |path: &str| -> Result<Value> {
            let response = agent.post(&format!("{base}/{path}")).call()?;
            ensure!(
                (200..300).contains(&response.status()),
                "node refused query"
            );
            Ok(response.into_json()?)
        };
        let info = query("node/info")?;
        ensure!(
            info["chain_id"].as_u64() == Some(REQUIRED_CHAIN_ID.into()),
            "expected chain_id 2"
        );
        let status = query(&format!("account:{account}/status"))?;
        let node_next_nonce = status["next_nonce"]
            .as_u64()
            .filter(|n| *n > 0)
            .context("missing or invalid next_nonce")?;
        let nonce = node_next_nonce.max(self.min_nonce);
        let tx = Transaction::moonlight(
            &key,
            None,
            0,
            0,
            self.gas_limit,
            self.gas_price,
            nonce,
            REQUIRED_CHAIN_ID,
            Some(call),
        )
        .map_err(|_| anyhow::anyhow!("cannot build transaction"))?;
        let Transaction::Moonlight(moon) = &tx else {
            anyhow::bail!("expected Moonlight transaction")
        };
        pk.verify(moon.signature(), &moon.signature_message())
            .map_err(|_| anyhow::anyhow!("local verification failed"))?;
        let response = agent
            .post(&format!("{base}/transactions/propagate"))
            .set("Content-Type", "application/octet-stream")
            .send_bytes(&tx.to_var_bytes())?;
        ensure!(
            (200..300).contains(&response.status()),
            "propagation refused"
        );
        Ok((hex::encode(tx.hash().to_bytes()), nonce))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dusk_core::signatures::bls::SecretKey;
    use escrow_types::Outcome;

    fn archive<T: Serialize<AllocSerializer<512>>>(args: &T) -> String {
        hex::encode(rkyv::to_bytes::<_, 512>(args).unwrap())
    }

    #[test]
    fn only_permissionless_methods_and_exact_archives() {
        let id = "ce".repeat(32);
        let key = SecretKey::from_bytes(&[1; 32]).unwrap();
        let signature = key.sign(b"test");
        let match_id = [1u8; 32];
        let game_hash = [2u8; 32];
        let valid = [
            (
                "begin_verification",
                archive(&VerificationArgs {
                    match_id,
                    game_hash,
                    signature,
                }),
            ),
            (
                "settle",
                archive(&SettleArgs {
                    match_id,
                    game_hash,
                    signature,
                    outcome: Outcome::Draw,
                }),
            ),
            ("expire", archive(&match_id)),
            ("claim_for", archive(&(match_id, PublicKey::from(&key)))),
        ];
        for (name, args) in &valid {
            let call = validated_call(&id, name, args).unwrap();
            assert_eq!(call.fn_name, *name);
            assert_eq!(call.fn_args, hex::decode(args).unwrap());
            for bad in [
                format!("00{args}"),
                format!("{args}00"),
                args[2..].to_string(),
                "gg".into(),
            ] {
                assert!(validated_call(&id, name, &bad).is_err());
            }
            for (method, other) in &valid {
                if method != name {
                    assert!(validated_call(&id, name, other).is_err());
                }
            }
        }
        for name in [
            "claim",
            "set_paused",
            "create_match",
            "join_match",
            "cancel_match",
            "init",
            "get_status",
            "expire ",
            "other",
        ] {
            assert!(validated_call(&id, name, &archive(&match_id)).is_err());
        }
        assert!(validated_call("aa", "expire", &archive(&match_id)).is_err());
        for (name, args) in &valid {
            if *name != "expire" {
                assert!(validated_call(&id, name, &"00".repeat(args.len() / 2)).is_err());
            }
        }
    }

    #[test]
    fn requires_https_outside_loopback() {
        for url in [
            "http://localhost:8000",
            "http://127.0.0.1",
            "http://[::1]",
            "https://node.example/",
        ] {
            assert!(node_base(url).is_ok());
        }
        for url in [
            "http://node.example",
            "http://localhost.example",
            "http://127.0.0.1@node.example",
            "ftp://localhost",
            "https:node.example",
            "http://localhost/?test",
        ] {
            assert!(node_base(url).is_err());
        }
    }
}
