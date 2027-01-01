use std::io::Read;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use escrow_types::{EscrowStatus, MatchRecord, REQUIRED_CHAIN_ID};
use rkyv::{AlignedVec, Archive};
use serde::Deserialize;

use crate::Snapshot;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const FRESHNESS_NODE_TIMEOUT: Duration = Duration::from_secs(5);

/// ureq 2's request timeout does not cover DNS and has a separate connect timeout.
/// Bound the caller's wait too. Only a read can outlive it, never a signing operation.
fn rpc<T: Send + 'static>(
    deadline: Instant,
    cap: Duration,
    read: impl FnOnce(Duration) -> Result<T> + Send + 'static,
) -> Result<T> {
    let end = deadline.min(Instant::now() + cap);
    ensure!(end > Instant::now(), "node RPC deadline exceeded");
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new().spawn(move || {
        let remaining = end.saturating_duration_since(Instant::now());
        if !remaining.is_zero() {
            let _ = send.send(read(remaining));
        }
    })?;
    let result = receive
        .recv_timeout(end.saturating_duration_since(Instant::now()))
        .context("node RPC deadline exceeded")?;
    ensure!(Instant::now() < end, "node RPC deadline exceeded");
    result
}

#[derive(Deserialize)]
struct NodeInfo {
    chain_id: u8,
}

#[derive(Deserialize)]
struct BlockPair {
    last_block: (u64, String),
    last_finalized_block: (u64, String),
}

pub(super) struct Node {
    agent: ureq::Agent,
    base: String,
}

impl Node {
    pub(super) fn new(url: &str) -> Result<Self> {
        ensure!(
            url.split_once("://").is_some_and(|(scheme, _)| {
                scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http")
            }),
            "expected an https:// or loopback http:// node URL"
        );
        let parsed = url::Url::parse(url).context("invalid node URL")?;
        ensure!(
            parsed.scheme() == "https"
                || (parsed.scheme() == "http"
                    && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))),
            "node URL requires HTTPS except on localhost, 127.0.0.1 or [::1]"
        );
        ensure!(
            parsed.query().is_none() && parsed.fragment().is_none(),
            "node URL must not contain a query or fragment"
        );
        let agent = ureq::AgentBuilder::new()
            .timeout(REQUEST_TIMEOUT)
            .timeout_connect(FRESHNESS_NODE_TIMEOUT)
            .redirects(0)
            .build();
        let base = format!("{}/on", parsed.as_str().trim_end_matches('/'));
        Ok(Self { agent, base })
    }

    fn block_pair(&self, deadline: Instant, cap: Duration) -> Result<BlockPair> {
        // Rusk's RUES endpoint returns GraphQL data without a "data" envelope.
        let request = self.agent.post(&format!("{}/graphql/query", self.base));
        let response: serde_json::Value = rpc(deadline, cap, move |timeout| {
            request
                .timeout(timeout)
                .set("Content-Type", "text/plain")
                .send_string("{ lastBlockPair { json } }")
                .context("block height query failed")?
                .into_json()
                .context("invalid block heights")
        })?;
        let pair: BlockPair = serde_json::from_value(response["lastBlockPair"]["json"].clone())
            .context("missing or invalid block heights")?;
        ensure!(
            pair.last_finalized_block.0 <= pair.last_block.0,
            "finalized height exceeds tip"
        );
        Ok(pair)
    }

    pub(super) fn fetch_tip_height_within(&self, deadline: Instant) -> Result<u64> {
        Ok(self
            .block_pair(deadline, FRESHNESS_NODE_TIMEOUT)?
            .last_block
            .0)
    }
    fn query(
        &self,
        contract_id: [u8; 32],
        method: &'static str,
        body: &[u8],
        size: usize,
        deadline: Instant,
    ) -> Result<AlignedVec> {
        let Node { agent, base } = self;
        let contract = format!("{base}/contracts:{}", hex::encode(contract_id));
        let request = agent.post(&format!("{contract}/{method}"));
        let body = body.to_vec();
        rpc(deadline, REQUEST_TIMEOUT, move |timeout| {
            let response = request
                .timeout(timeout)
                .set("Content-Type", "application/octet-stream")
                .set("Accept", "application/octet-stream")
                .send_bytes(&body)
                .with_context(|| format!("{method} query failed"))?;
            // Both return types have fixed-size archives with no out-of-line data.
            let mut bytes = AlignedVec::new();
            bytes.resize(size, 0);
            let mut reader = response.into_reader();
            reader
                .read_exact(&mut bytes)
                .with_context(|| format!("short {method} response"))?;
            ensure!(reader.read(&mut [0])? == 0, "oversized {method} response");
            Ok(bytes)
        })
    }

    pub(super) fn status(&self, contract_id: [u8; 32], deadline: Instant) -> Result<EscrowStatus> {
        let Node { agent, base } = self;
        let request = agent.post(&format!("{base}/node/info"));
        let node: NodeInfo = rpc(deadline, REQUEST_TIMEOUT, move |timeout| {
            request
                .timeout(timeout)
                .call()
                .context("node info query failed")?
                .into_json()
                .context("invalid node info")
        })?;
        ensure!(
            node.chain_id == REQUIRED_CHAIN_ID,
            "expected node chain_id 2"
        );

        let status_bytes = self.query(
            contract_id,
            "get_status",
            &[],
            size_of::<<EscrowStatus as Archive>::Archived>(),
            deadline,
        )?;
        let status = rkyv::from_bytes::<EscrowStatus>(&status_bytes)
            .map_err(|_| anyhow::anyhow!("invalid get_status archive"))?;
        ensure!(
            status.contract_id.as_bytes() == contract_id,
            "contract_id mismatch"
        );
        ensure!(
            status.chain_id == node.chain_id,
            "escrow chain_id differs from node"
        );

        Ok(status)
    }
}

impl Snapshot {
    pub fn from_node(url: &str, contract_id: [u8; 32], match_id: [u8; 32]) -> Result<Self> {
        Self::from_node_within(
            url,
            contract_id,
            match_id,
            Instant::now() + crate::RPC_BUDGET,
        )
    }

    pub(super) fn from_node_within(
        url: &str,
        contract_id: [u8; 32],
        match_id: [u8; 32],
        deadline: Instant,
    ) -> Result<Self> {
        let client = Node::new(url)?;
        // A later finality update must never certify an earlier contract read.
        let before = client.block_pair(deadline, REQUEST_TIMEOUT)?;
        let status = client.status(contract_id, deadline)?;
        let args = rkyv::to_bytes::<_, 32>(&match_id)?;
        let match_bytes = client.query(
            contract_id,
            "get_match",
            &args,
            size_of::<<Option<MatchRecord> as Archive>::Archived>(),
            deadline,
        )?;
        let record = rkyv::from_bytes::<Option<MatchRecord>>(&match_bytes)
            .map_err(|_| anyhow::anyhow!("invalid get_match archive"))?
            .context("match not found")?;

        ensure!(
            record.funded_at <= before.last_finalized_block.0,
            "funding block is not final"
        );
        Ok(Self {
            nodes: vec![client],
            rpc_deadline: Some(deadline),
            current_height: before.last_block.0,
            finalized_height: Some(before.last_finalized_block.0),
            status,
            match_id,
            record,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{Node, REQUEST_TIMEOUT, rpc};
    use std::time::{Duration, Instant};

    #[test]
    fn successive_reads_share_one_budget_even_if_a_read_stalls() {
        let start = Instant::now();
        let end = start + Duration::from_millis(300);
        rpc(end, REQUEST_TIMEOUT, |_| {
            std::thread::sleep(Duration::from_millis(100));
            Ok(())
        })
        .unwrap();
        let result = rpc(end, REQUEST_TIMEOUT, |remaining| {
            assert!(remaining <= Duration::from_millis(210));
            std::thread::sleep(Duration::from_secs(3));
            Ok(())
        });
        assert!(result.unwrap_err().to_string().contains("deadline"));
        assert!(start.elapsed() < Duration::from_secs(2));
        assert!(rpc(end, REQUEST_TIMEOUT, |_| Ok(())).is_err());
    }

    #[test]
    fn only_loopback_nodes_may_use_http() {
        for url in [
            "https://node.example",
            "http://localhost",
            "http://127.0.0.1:8080/",
            "http://[::1]:8080",
        ] {
            assert!(Node::new(url).is_ok(), "{url}");
        }
        for url in [
            "http://node.example",
            "http://localhost.example",
            "http://127.0.0.1@node.example",
            "http://[::2]",
            "ftp://localhost",
            "https:node.example",
        ] {
            assert!(Node::new(url).is_err(), "{url}");
        }
    }
}
