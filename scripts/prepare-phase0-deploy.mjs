#!/usr/bin/env node
/**
 * Read-only Phase 0 deployment preparation helper (never touches secret keys or broadcasts txs).
 *
 * Usage:
 *   node scripts/prepare-phase0-deploy.mjs --referee-pk <BASE58_PK> [--deployer <BASE58_PK>] [--deploy-nonce 1] [--offline]
 *
 * Verifies:
 *   1. Byte-for-byte SHA-256 parity across manifest.json, contract WASM, driver WASM, and frontend driver copy.
 *   2. Unless --offline is set, confirms https://testnet.nodes.dusk.network reports chain_id === 2.
 *   3. Encodes and round-trip decodes the exact 232-byte `init` rkyv payload through the SHA-256 pinned WASM driver.
 *   4. Prints the exact copy-paste `rusk-wallet contract-deploy` command and `.env.local` template.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const requireFromSpike = createRequire(path.join(repoRoot, "apps", "phase0-spike", "package.json"));
const contractsPkgPath = requireFromSpike.resolve("@dusk-network/contracts");
const { loadWasmDataDriver, encodeDriverJson } = await import(
  `file:///${contractsPkgPath.replace(/\\/g, "/")}`
);

function parseArgs(argv) {
  const out = {
    refereePk: "",
    deployer: "<DEPLOYER_PUBLIC_ACCOUNT>",
    deployNonce: "1",
    joinWindow: 30,
    maxGame: 24,
    verificationHold: 12,
    outageMargin: 24,
    nodeUrl: "https://testnet.nodes.dusk.network",
    offline: false,
    initHexOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === "--referee-pk") out.refereePk = next().trim();
    else if (a === "--deployer") out.deployer = next().trim();
    else if (a === "--deploy-nonce") out.deployNonce = next().trim();
    else if (a === "--join-window") out.joinWindow = Number(next());
    else if (a === "--max-game") out.maxGame = Number(next());
    else if (a === "--verification-hold") out.verificationHold = Number(next());
    else if (a === "--outage-margin") out.outageMargin = Number(next());
    else if (a === "--node-url") out.nodeUrl = next().trim();
    else if (a === "--offline") out.offline = true;
    else if (a === "--init-hex-only") out.initHexOnly = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/prepare-phase0-deploy.mjs --referee-pk <BASE58_PK> [--deployer <BASE58_PK>] [--deploy-nonce 1] [--join-window 30] [--max-game 24] [--verification-hold 12] [--outage-margin 24] [--offline]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!out.refereePk) throw new Error("--referee-pk <BASE58_PK> is required");
  if (!/^[0-9]+$/.test(out.deployNonce)) throw new Error("--deploy-nonce must be a non-negative integer");
  for (const [k, v] of Object.entries({
    joinWindow: out.joinWindow,
    maxGame: out.maxGame,
    verificationHold: out.verificationHold,
    outageMargin: out.outageMargin,
  })) {
    if (!Number.isInteger(v) || v <= 0) throw new Error(`${k} must be a positive integer`);
  }
  if (out.joinWindow > 8640) throw new Error("joinWindow exceeds MAX_JOIN_WINDOW_BLOCKS (8640)");
  if (out.maxGame + out.verificationHold + out.outageMargin > 8640) {
    throw new Error("settlement window exceeds MAX_SETTLEMENT_WINDOW_BLOCKS (8640)");
  }
  return out;
}

function sha256File(filePath) {
  const bytes = fs.readFileSync(filePath);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  return { bytes, hash };
}

const args = parseArgs(process.argv.slice(2));

const manifestPath = path.join(repoRoot, "contracts", "chess-escrow", "artifacts", "manifest.json");
const contractWasmPath = path.join(repoRoot, "contracts", "chess-escrow", "artifacts", "chess_escrow.opt.wasm");
const driverArtifactPath = path.join(repoRoot, "contracts", "chess-escrow", "artifacts", "chess_escrow_data_driver.wasm");
const driverPublicPath = path.join(repoRoot, "apps", "phase0-spike", "public", "drivers", "chess_escrow_data_driver.wasm");

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const contract = sha256File(contractWasmPath);
const driverArtifact = sha256File(driverArtifactPath);
const driverPublic = sha256File(driverPublicPath);

if (contract.hash !== manifest["chess_escrow.opt.wasm"].sha256) {
  throw new Error(`Contract WASM SHA-256 mismatch vs manifest.json`);
}
if (driverArtifact.hash !== manifest["chess_escrow_data_driver.wasm"].sha256) {
  throw new Error(`Driver artifact SHA-256 mismatch vs manifest.json`);
}
if (driverPublic.hash !== driverArtifact.hash) {
  throw new Error(`Frontend public driver SHA-256 differs from contract artifact`);
}

let nodeSummary = "skipped (--offline)";
if (!args.offline) {
  const res = await fetch(`${args.nodeUrl.replace(/\/$/, "")}/on/node/info`, { method: "POST" });
  if (!res.ok) throw new Error(`Node info failed: HTTP ${res.status}`);
  const info = await res.json();
  if (Number(info.chain_id) !== 2) {
    throw new Error(`Refusing non-testnet node: chain_id=${info.chain_id} (expected 2)`);
  }
  nodeSummary = `OK (chain_id=2, version=${info.version ?? "unknown"})`;
}

const driver = await loadWasmDataDriver(driverArtifact.bytes, { sha256: driverArtifact.hash });
driver.init?.();

const timing = {
  join_window_blocks: args.joinWindow,
  max_game_blocks: args.maxGame,
  verification_hold_blocks: args.verificationHold,
  outage_margin_blocks: args.outageMargin,
};
const initPayload = { referee_pk: args.refereePk, timing };
const encoded = driver.encodeInputFn("init", encodeDriverJson(initPayload));
const decoded = driver.decodeInputFn("init", encoded);
if (decoded?.referee_pk !== args.refereePk) {
  throw new Error("Round-trip init decode mismatch on referee_pk");
}
if (encoded.length !== 232) {
  throw new Error(`Unexpected init byte length: ${encoded.length} (expected 232)`);
}
const initHex = Buffer.from(encoded).toString("hex");
if (args.initHexOnly) {
  process.stdout.write(initHex);
} else {
  console.log("=== DuskChess Phase 0 Deploy Prep (Read-Only) ===");
  console.log(`Contract WASM : ${contract.bytes.length} bytes | sha256=${contract.hash}`);
  console.log(`Driver WASM   : ${driverArtifact.bytes.length} bytes | sha256=${driverArtifact.hash} (public copy matches)`);
  console.log(`Testnet Node  : ${nodeSummary}`);
  console.log(`Timing        : join=${timing.join_window_blocks}, game=${timing.max_game_blocks}, hold=${timing.verification_hold_blocks}, margin=${timing.outage_margin_blocks} (settlement=${timing.max_game_blocks + timing.verification_hold_blocks + timing.outage_margin_blocks} blocks)`);
  console.log(`Init Args     : ${encoded.length} bytes (${initHex.length} hex chars)`);
  console.log("");
  console.log("1) Deploy command (rusk-wallet 0.4.0, gas-limit 20,000,000 reserves <=40 tDUSK, ~18.3 tDUSK spent):");
  console.log(
    `rusk-wallet --network testnet contract-deploy --address ${args.deployer} --code contracts/chess-escrow/artifacts/chess_escrow.opt.wasm --init-args ${initHex} --deploy-nonce ${args.deployNonce} --gas-limit 20000000`
  );
  console.log("");
  console.log("2) After deployment, paste the returned 64-hex CONTRACT_ID into apps/phase0-spike/.env.local:");
  console.log("VITE_ESCROW_CONTRACT_ID=<PASTE_64_HEX_CONTRACT_ID>");
  console.log(`VITE_DRIVER_SHA256=${driverArtifact.hash}`);
  if (args.deployer !== "<DEPLOYER_PUBLIC_ACCOUNT>") {
    console.log(`VITE_ESCROW_OWNER=${args.deployer}`);
  } else {
    console.log("VITE_ESCROW_OWNER=<DEPLOYER_PUBLIC_ACCOUNT>");
  }
}
