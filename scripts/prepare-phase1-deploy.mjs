#!/usr/bin/env node
/**
 * Read-only Phase 1 deployment preparation helper (never touches secret keys or broadcasts txs).
 *
 * Usage:
 *   node scripts/prepare-phase1-deploy.mjs --referee-pk <BASE58_PK> [--deployer <BASE58_PK>] [--deploy-nonce 3] [--max-stake-dusk 0] [--max-total-locked-dusk 0] [--offline [--skip-web-driver-check]]
 *
 * Defaults to locked Phase 1 timing (P1-D2): 360 / 360 / 180 / 2160 blocks (1h join / 7.5h settlement).
 * Verifies:
 *   1. Byte-for-byte SHA-256 parity across manifest.json, contract WASM, driver WASM, and apps/web Phase 1 driver copy.
 *   2. Unless --offline is set, confirms https://testnet.nodes.dusk.network reports chain_id === 2.
 *   3. Encodes and round-trip decodes the exact 248-byte `init` rkyv payload through the SHA-256 pinned Phase 1 WASM driver.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

// The web workspace directly pins this dependency in its manifest.
const requireFromWeb = createRequire(path.join(repoRoot, "apps", "web", "package.json"));
const contractsPkgPath = requireFromWeb.resolve("@dusk-network/contracts");
const { loadWasmDataDriver, encodeDriverJson } = await import(pathToFileURL(contractsPkgPath).href);

const LUX_PER_DUSK = 1_000_000_000n;
const U64_MAX = (1n << 64n) - 1n;

function capLux(option, value) {
  if (!/^[0-9]+$/.test(value)) throw new Error(`${option} must be a non-negative integer in DUSK`);
  const lux = BigInt(value) * LUX_PER_DUSK;
  if (lux > U64_MAX) throw new Error(`${option} exceeds u64 in LUX`);
  return lux;
}

function formatCap(lux) {
  return lux === 0n ? "uncapped" : `${lux / LUX_PER_DUSK} test-DUSK`;
}

function parseArgs(argv) {
  const out = {
    refereePk: "",
    deployer: "<DEPLOYER_PUBLIC_ACCOUNT>",
    deployNonce: "3",
    maxStakeLux: 0n,
    maxTotalLockedLux: 0n,
    skipWebDriverCheck: false,
    joinWindow: 360,
    maxGame: 360,
    verificationHold: 180,
    outageMargin: 2160,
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
    else if (a === "--max-stake-dusk") out.maxStakeLux = capLux(a, next());
    else if (a === "--max-total-locked-dusk") out.maxTotalLockedLux = capLux(a, next());
    else if (a === "--skip-web-driver-check") out.skipWebDriverCheck = true;
    else if (a === "--join-window") out.joinWindow = Number(next());
    else if (a === "--max-game") out.maxGame = Number(next());
    else if (a === "--verification-hold") out.verificationHold = Number(next());
    else if (a === "--outage-margin") out.outageMargin = Number(next());
    else if (a === "--node-url") out.nodeUrl = next().trim();
    else if (a === "--offline") out.offline = true;
    else if (a === "--init-hex-only") out.initHexOnly = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/prepare-phase1-deploy.mjs --referee-pk <BASE58_PK> [--deployer <BASE58_PK>] [--deploy-nonce 3] [--max-stake-dusk 0] [--max-total-locked-dusk 0] [--join-window 360] [--max-game 360] [--verification-hold 180] [--outage-margin 2160] [--offline [--skip-web-driver-check]]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (out.skipWebDriverCheck && !out.offline) {
    throw new Error("--skip-web-driver-check requires --offline");
  }
  const maxPot = 2n * out.maxStakeLux;
  if (maxPot > U64_MAX) throw new Error("Twice --max-stake-dusk exceeds u64 in LUX");
  if (out.maxTotalLockedLux > 0n && maxPot > out.maxTotalLockedLux) {
    throw new Error("--max-total-locked-dusk must accommodate twice --max-stake-dusk");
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
const driverWebPath = path.join(repoRoot, "apps", "web", "public", "drivers", "chess_escrow_p1_driver.wasm");

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const contract = sha256File(contractWasmPath);
const driverArtifact = sha256File(driverArtifactPath);

if (contract.hash !== manifest["chess_escrow.opt.wasm"].sha256) {
  throw new Error("Contract WASM SHA-256 mismatch vs manifest.json");
}
if (driverArtifact.hash !== manifest["chess_escrow_data_driver.wasm"].sha256) {
  throw new Error("Driver artifact SHA-256 mismatch vs manifest.json");
}
if (!args.skipWebDriverCheck && sha256File(driverWebPath).hash !== driverArtifact.hash) {
  throw new Error("apps/web Phase 1 driver SHA-256 differs from contract artifact");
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
const initPayload = {
  referee_pk: args.refereePk,
  timing,
  max_stake_lux: args.maxStakeLux,
  max_total_locked_lux: args.maxTotalLockedLux,
};
const encoded = driver.encodeInputFn("init", encodeDriverJson(initPayload));
const decoded = driver.decodeInputFn("init", encoded);
if (decoded?.referee_pk !== args.refereePk) {
  throw new Error("Round-trip init decode mismatch on referee_pk");
}
for (const [field, value] of Object.entries(timing)) {
  if (BigInt(decoded.timing?.[field]) !== BigInt(value)) {
    throw new Error(`Round-trip init decode mismatch on timing.${field}`);
  }
}
for (const field of ["max_stake_lux", "max_total_locked_lux"]) {
  if (BigInt(decoded[field]) !== initPayload[field]) {
    throw new Error(`Round-trip init decode mismatch on ${field}`);
  }
}
if (encoded.length !== 248) {
  throw new Error(`Unexpected init byte length: ${encoded.length} (expected 248)`);
}
const initHex = Buffer.from(encoded).toString("hex");
if (args.initHexOnly) {
  process.stdout.write(initHex);
} else {
  console.log("=== DuskChess Phase 1 Deploy Prep (Read-Only) ===");
  console.log(`Contract WASM : ${contract.bytes.length} bytes | sha256=${contract.hash}`);
  console.log(`Driver WASM   : ${driverArtifact.bytes.length} bytes | sha256=${driverArtifact.hash} (apps/web ${args.skipWebDriverCheck ? "check skipped" : "copy matches"})`);
  console.log(`Testnet Node  : ${nodeSummary}`);
  console.log(`Caps          : player=${formatCap(args.maxStakeLux)} | global=${formatCap(args.maxTotalLockedLux)}`);
  console.log(`Timing        : join=${timing.join_window_blocks}, game=${timing.max_game_blocks}, hold=${timing.verification_hold_blocks}, margin=${timing.outage_margin_blocks} (settlement=${timing.max_game_blocks + timing.verification_hold_blocks + timing.outage_margin_blocks} blocks)`);
  console.log(`Init Args     : ${encoded.length} bytes (${initHex.length} hex chars)`);
  console.log("");
  console.log("Deploy command (rusk-wallet 0.4.0):");
  console.log(
    `rusk-wallet --network testnet contract-deploy --address ${args.deployer} --code contracts/chess-escrow/artifacts/chess_escrow.opt.wasm --init-args ${initHex} --deploy-nonce ${args.deployNonce} --gas-limit 25000000`
  );
}
