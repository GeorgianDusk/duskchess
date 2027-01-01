#!/usr/bin/env node
// Local and read-only. It imports nothing but Node, and inspects the installed node_modules, so run
// `pnpm install --frozen-lockfile` first. Paths are relative to the script, not cwd.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const path = (name) => resolve(root, name);
const read = (name) => readFileSync(path(name), "utf8").replace(/^\uFEFF/, "");
const json = (name) => JSON.parse(read(name));
const artifacts = "contracts/chess-escrow/artifacts";
// A test that imports the licence rules below runs no gates. Started as a script, it always runs them all.
const isScript = Boolean(process.argv[1]) && existsSync(process.argv[1])
  && realpathSync.native(process.argv[1]) === realpathSync.native(import.meta.filename);
let total = 0;
let failures = 0;

function requireGate(condition, message) {
  if (!condition) throw new Error(message);
}

function check(label, run) {
  if (!isScript) return;
  total++;
  try {
    const detail = run();
    console.log(`PASS  ${label}${detail ? ` (${detail})` : ""}`);
  } catch (error) {
    failures++;
    console.error(`FAIL  ${label} — ${error.message}`);
  }
}

// Accept just the Fly template dialect. Fail closed on quoted/dotted keys,
// inline tables, multiline strings or other syntax we cannot inspect safely.
function config(app) {
  const name = `deploy/${app}/fly.toml`;
  const fields = new Map();
  const signerTables = new Set();
  let section = "";
  for (const [index, raw] of read(name).split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const where = `${name}:${index + 1}`;
    const header = /^(\[{1,2})\s*([\w-]+(?:\s*\.\s*[\w-]+)*)\s*(\]{1,2})\s*(?:#.*)?$/.exec(line);
    if (header) {
      requireGate(header[1].length === header[3].length, `${where} malformed header`);
      section = header[2].replace(/\s/g, "");
      requireGate(!/^processes(?:\.|$)/i.test(section), `${where} process overrides forbidden`);
      if (section === "env" || section === "deploy") {
        requireGate(header[1] === "[", `${where} expected [${section}]`);
      }
      if (app === "referee-signer" && (section === "mounts" || section === "files")) {
        requireGate(header[1] === "[[", `${where} expected [[${section}]]`);
        // Never combine a source and destination from different array entries.
        requireGate(!signerTables.has(section), `${where} duplicate [[${section}]]`);
        signerTables.add(section);
      }
      if (app !== "game-server") {
        requireGate(!/^(?:http_service|services)(?:\.|$)/i.test(section), `${where} public service section`);
      }
      continue;
    }
    const field = /^([\w-]+)\s*=\s*("[^"\\]*"|'[^']*'|true|false|\d+)\s*(?:#.*)?$/.exec(line);
    requireGate(field, `${where} unsupported TOML syntax`);
    const key = section ? `${section}.${field[1]}` : field[1];
    requireGate(!fields.has(key), `${where} duplicate ${key}`);
    fields.set(key, field[2]);
  }
  return fields;
}

for (const [app, key, bind] of [
  ["stockfish-worker", "HOST", "fly-local-6pn"],
  ["referee-signer", "SIGNER_BIND", "fly-local-6pn:8081"],
]) {
  check(`${app} is private and bound to Fly 6PN`, () => {
    const fields = config(app);
    requireGate(fields.get(`env.${key}`) === JSON.stringify(bind), `expected ${key}=${bind}`);
  });
}

check("Signer uses rolling replacement, the journal volume and the injected key", () => {
  const fields = config("referee-signer");
  requireGate(fields.get("deploy.strategy") === '"rolling"', 'expected strategy = "rolling" under [deploy]');
  requireGate(fields.get("mounts.source") === '"referee_journal"' && fields.get("mounts.destination") === '"/data"',
    "expected [[mounts]] for referee_journal at /data");
  requireGate(fields.get("files.guest_path") === '"/run/referee.key"' && fields.get("files.secret_name") === '"REFEREE_KEY_B64"'
    && fields.get("env.DUSKCHESS_REFEREE_KEY_FILE") === '"/run/referee.key"', "expected REFEREE_KEY_B64 at /run/referee.key");
});

check("Game server disables the public staked lobby and reserves 2160 outage blocks", () => {
  const fields = config("game-server");
  requireGate(fields.get("env.PUBLIC_STAKED_LOBBY_ENABLED") === '"false"',
    'expected PUBLIC_STAKED_LOBBY_ENABLED = "false" under [env]');
  requireGate(fields.get("env.OUTAGE_MARGIN_BLOCKS") === '"2160"',
    'expected OUTAGE_MARGIN_BLOCKS = "2160" under [env]');
});

// Inspect active, joined Docker instructions, so comments cannot satisfy a gate.
function instructions(app) {
  return read(`deploy/${app}/Dockerfile`).replace(/\\\r?\n\s*/g, "").split(/\r?\n/)
    .map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
}

check("Signer opens the mounted journal without initializing it", () => {
  for (const file of ["Dockerfile", "fly.toml"]) {
    const name = `deploy/referee-signer/${file}`;
    requireGate(!read(name).replace(/\\\r?\n\s*/g, "").includes("--init-journal"), `${name} contains --init-journal`);
  }
  const entries = instructions("referee-signer").filter((line) => /^ENTRYPOINT\s/i.test(line));
  requireGate(entries.length === 1, "expected one signer ENTRYPOINT");
  const [sh, flags, command] = JSON.parse(entries[0].slice("ENTRYPOINT".length));
  requireGate(sh === "/bin/sh" && flags === "-ec"
    && command.startsWith('set -- serve --bind "$SIGNER_BIND" --journal /data/referee.journal.json ')
    && command.lastIndexOf("--journal") === command.indexOf("--journal")
    && command.endsWith('exec duskchess-referee-signer "$@"'), "expected signer to serve with --journal /data/referee.journal.json");
});

check("Web build accepts only a single VITE_ESCROW_CONTRACT_ID assignment", () => {
  const uses = instructions("game-server").filter((line) => line.includes("WEB_CONTRACT_ENV"));
  const guard = [
    'RUN if [ -n "$WEB_CONTRACT_ENV" ]; then',
    `printf '%s' "$WEB_CONTRACT_ENV" | LC_ALL=C grep -zExq 'VITE_ESCROW_CONTRACT_ID=[a-f0-9]{64}' &&`,
    `printf '%s\\n' "$WEB_CONTRACT_ENV" > apps/web/.env.production || exit 1; fi &&`,
    "pnpm --filter @duskchess/web run build &&",
  ].join(" ");
  requireGate(uses.length === 2 && uses[0] === 'ARG WEB_CONTRACT_ENV=""' && uses[1].startsWith(guard),
    "expected whole-argument validation of VITE_ESCROW_CONTRACT_ID=[a-f0-9]{64} before the web build");
});

// Include untracked source, fixtures and WASM, without traversing dependencies
// or local build caches. Never follow links out of the release tree.
const generated = new Set(["node_modules", "target", "dist", "build", "coverage", ".git", ".vite", ".pnpm-store"]);
function scan(dir) {
  for (const entry of readdirSync(path(dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (generated.has(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) continue;
    requireGate(!entry.isSymbolicLink(), `unexpected symlink ${file}`);
    requireGate(!/DRC721/i.test(entry.name), `Phase 2 reference in ${file}`);
    if (entry.isDirectory()) scan(file);
    else if (entry.isFile()) {
      requireGate(!/DRC721/i.test(read(file)), `Phase 2 reference in ${file}`);
    }
  }
}

check("Phase 1 contract, crates, services, packages and web source contain no DRC721", () => {
  for (const dir of ["contracts/chess-escrow", "crates", "services", "packages", "apps/web/src"]) scan(dir);
});

function verifyWasm(name, bytes, sha256) {
  const data = readFileSync(path(name));
  requireGate(data.length === bytes, `${name} byte length mismatch`);
  requireGate(createHash("sha256").update(data).digest("hex") === sha256, `${name} SHA-256 mismatch`);
}

check("Current escrow and driver WASM match manifest", () => {
  const manifest = json(`${artifacts}/manifest.json`);
  const files = new Set(["chess_escrow.opt.wasm", "chess_escrow_data_driver.wasm"]);
  for (const name of Object.keys(manifest).filter((key) => key.endsWith(".wasm"))) {
    requireGate(/^[\w.-]+\.wasm$/.test(name), "invalid WASM filename");
    files.add(name);
  }
  for (const name of files) {
    requireGate(Object.hasOwn(manifest, name), `${name} missing from manifest`);
    verifyWasm(`${artifacts}/${name}`, manifest[name].bytes, manifest[name].sha256);
  }
});

check("Archived Phase 0 driver matches deployed manifest", () => {
  const dir = `${artifacts}/deployed/phase0`;
  const archive = json(`${dir}/manifest.json`);
  requireGate(archive.driver_file === "chess_escrow_p0_driver.wasm", "unexpected archived driver filename");
  verifyWasm(`${dir}/${archive.driver_file}`, archive.driver_bytes, archive.driver_sha256);
});

check("Web Phase 0 driver matches the deployed manifest", () => {
  const archive = json(`${artifacts}/deployed/phase0/manifest.json`);
  verifyWasm("apps/web/public/drivers/chess_escrow_p0_driver.wasm", archive.driver_bytes, archive.driver_sha256);
});

check("Web Phase 1 driver matches the current manifest", () => {
  const driver = json(`${artifacts}/manifest.json`)["chess_escrow_data_driver.wasm"];
  verifyWasm("apps/web/public/drivers/chess_escrow_p1_driver.wasm", driver.bytes, driver.sha256);
});

function webWorkspaces() {
  const dirs = ["apps/web"];
  for (const entry of readdirSync(path("packages"), { withFileTypes: true })) {
    const dir = `packages/${entry.name}`;
    if (entry.isDirectory() && statSync(path(`${dir}/package.json`), { throwIfNoEntry: false })) dirs.push(dir);
  }
  return dirs;
}

// Match package names, including scoped names, npm aliases and pnpm peer suffixes.
const banned = /(?:^|[\s'":/(])(?:chessground|chessops|stockfish(?:\.js)?)(?=$|[\s'":@)])/i;
function checkManifest(name) {
  const pkg = json(name);
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies"]) {
    const deps = pkg[field] ?? {};
    const entries = Array.isArray(deps) ? deps.map((dep) => [dep, ""]) : Object.entries(deps);
    for (const [dep, spec] of entries) {
      requireGate(!banned.test(dep) && !banned.test(spec), `banned package in ${name} ${field}.${dep}`);
    }
  }
}

check("Web and shared package manifests exclude banned chess packages", () => {
  for (const dir of webWorkspaces()) checkManifest(`${dir}/package.json`);
});

check("Web and shared pnpm importers exclude banned chess packages", () => {
  // Only accept pnpm's generated block layout. Ignore unrelated apps, services
  // and the global package index, which are outside the web importer scope.
  const lines = read("pnpm-lock.yaml").split(/\r?\n/);
  const start = lines.findIndex((line) => /^importers:\s*$/.test(line));
  requireGate(start !== -1, "missing pnpm-lock.yaml importers");
  const seen = new Set();
  let importer;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].replace(/\s+#.*$/, "").trimEnd();
    if (!line || line.startsWith("#")) continue;
    if (/^\S/.test(line)) break;
    const where = `pnpm-lock.yaml:${i + 1}`;
    if (!line.startsWith("    ")) {
      const match = /^  (?:'([^']+)'|"([^"\\]+)"|([\w./-]+)):(?: \{\})?$/.exec(line);
      requireGate(match, `${where} unsupported importer header`);
      importer = match[1] ?? match[2] ?? match[3];
      requireGate(!seen.has(importer), `${where} duplicate importer ${importer}`);
      seen.add(importer);
    } else if (importer === "apps/web" || /^packages\//.test(importer)) {
      requireGate(!/[\\{}\[\]]/.test(line), `${where} unsupported importer syntax`);
      requireGate(!banned.test(line), `${where} banned package in ${importer}`);
    }
  }
  for (const dir of webWorkspaces()) requireGate(seen.has(dir), `missing pnpm-lock.yaml importer ${dir}`);
});

// Licences that web code may come under. A package under any other one stops the release until
// someone has read that licence and added it here, so this list only names what it is sure of.
const allowedLicences = new Set([
  "0BSD", "Apache-2.0", "BlueOak-1.0.0", "BSD-2-Clause", "BSD-3-Clause", "CC-BY-4.0", "CC0-1.0", "ISC",
  "MIT", "MPL-2.0", "OFL-1.1", "Unlicense", "WTFPL", "Zlib",
]);
// Known, so that "GPL-3.0-only OR MIT" can be read, and never enough on their own.
const refusedLicences = new Set(
  ["AGPL-1.0", "AGPL-3.0", "GPL-1.0", "GPL-2.0", "GPL-3.0", "LGPL-2.0", "LGPL-2.1", "LGPL-3.0"]
    .flatMap((id) => [id, `${id}-only`, `${id}-or-later`]),
);
// Each one only adds permissions to the licence before it.
const licenceExceptions = new Set([
  "Autoconf-exception-3.0", "Bison-exception-2.2", "Classpath-exception-2.0", "Font-exception-2.0",
  "GCC-exception-3.1", "LLVM-exception",
]);

/**
 * What an SPDX expression comes down to: "allowed", "refused", or "unreadable" for anything that isn't
 * one in full. OR needs one side that is allowed and AND needs both, but every name in it has to be a
 * known one either way: "MIT OR garbage" is no expression. Operators are upper case, as SPDX writes them.
 */
function judgeExpression(text) {
  const tokens = text.match(/[()]|[^\s()]+/g) ?? [];
  let at = 0;
  const unreadable = () => {
    throw new SyntaxError("not an SPDX licence expression");
  };
  const any = () => {
    let allowed = all();
    while (tokens[at] === "OR") {
      at++;
      allowed = all() || allowed;
    }
    return allowed;
  };
  const all = () => {
    let allowed = one();
    while (tokens[at] === "AND") {
      at++;
      allowed = one() && allowed;
    }
    return allowed;
  };
  const one = () => {
    const token = tokens[at++];
    if (token === "(") {
      const allowed = any();
      return tokens[at++] === ")" ? allowed : unreadable();
    }
    // "GPL-2.0+" is the old way to write "or later". A name that already says which versions takes no plus.
    const id = token?.replace(/(?<!-only|-or-later)\+$/, "");
    if (!allowedLicences.has(id) && !refusedLicences.has(id)) unreadable();
    if (tokens[at] === "WITH") {
      at++;
      if (!licenceExceptions.has(tokens[at++])) unreadable();
    }
    return allowedLicences.has(id);
  };
  try {
    const allowed = any();
    return at < tokens.length ? "unreadable" : allowed ? "allowed" : "refused";
  } catch (error) {
    if (error instanceof SyntaxError) return "unreadable";
    throw error;
  }
}

/** The same for whatever stands in a package.json. Old packages write `{ type }`, or a list to choose from. */
export function judgeLicence(raw) {
  if (typeof raw === "string") return judgeExpression(raw);
  if (Array.isArray(raw)) {
    const each = raw.map(judgeLicence);
    if (each.length === 0 || each.includes("unreadable")) return "unreadable";
    return each.includes("allowed") ? "allowed" : "refused";
  }
  return typeof raw?.type === "string" ? judgeExpression(raw.type) : "unreadable";
}

check("Resolved web runtime dependency tree has no banned package and only allowed licences", () => {
  const rootReal = realpathSync(root);
  const withinRoot = (dir) => dir === rootReal || dir.startsWith(`${rootReal}${sep}`);
  const workspaces = webWorkspaces();
  const workspaceDirs = new Set(workspaces.map((dir) => realpathSync(path(dir))));
  const seen = new Set();
  const findPkg = (dep, from) => {
    let cur = from;
    while (withinRoot(cur)) {
      const cand = join(cur, "node_modules", dep);
      if (existsSync(join(cand, "package.json"))) {
        const target = realpathSync(cand);
        requireGate(withinRoot(target), `dependency ${dep} escapes repository root: ${target}`);
        return target;
      }
      if (cur === rootReal) break;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  };
  const walk = (pkgDir) => {
    const real = realpathSync(pkgDir);
    requireGate(withinRoot(real), `package escapes repository root: ${real}`);
    if (seen.has(real)) return;
    seen.add(real);
    const pkgPath = join(real, "package.json");
    requireGate(existsSync(pkgPath), `missing package.json at ${real}`);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const name = typeof pkg.name === "string" ? pkg.name : real;
    const isWorkspace = workspaceDirs.has(real);
    if (typeof pkg.name === "string") {
      requireGate(!banned.test(pkg.name), `banned transitive package ${pkg.name}`);
    }
    const licence = pkg.license ?? pkg.licenses;
    // Our own packages are private and may leave it out.
    if (!isWorkspace || licence !== undefined) {
      const verdict = judgeLicence(licence);
      requireGate(verdict === "allowed", `${verdict} licence on ${name}: ${JSON.stringify(licence)}`);
    }
    const bundled = [
      ...(Array.isArray(pkg.bundledDependencies) ? pkg.bundledDependencies : []),
      ...(Array.isArray(pkg.bundleDependencies) ? pkg.bundleDependencies : []),
    ];
    const required = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...bundled,
      ...Object.keys(pkg.peerDependencies ?? {}).filter((dep) => !pkg.peerDependenciesMeta?.[dep]?.optional),
    ]);
    const optional = new Set([
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}).filter((dep) => Boolean(pkg.peerDependenciesMeta?.[dep]?.optional)),
    ]);
    for (const dep of new Set([...required, ...optional])) {
      const found = findPkg(dep, real);
      if (found) walk(found);
      else requireGate(!required.has(dep), `unresolved required runtime dependency ${dep} of ${name}`);
    }
  };
  for (const dir of workspaces) {
    const nm = path(`${dir}/node_modules`);
    requireGate(existsSync(nm), `missing ${dir}/node_modules — run pnpm install first`);
    walk(path(dir));
  }
  return `${seen.size} packages`;
});

check("Escrow client PHASE1_DRIVER_SHA256 matches the current manifest", () => {
  const sha256 = json(`${artifacts}/manifest.json`)["chess_escrow_data_driver.wasm"].sha256;
  const source = read("packages/escrow-client/src/deployments.ts").replace(/\/\*[\s\S]*?\*\//g, "");
  const pins = source.split(/\r?\n/).filter((line) => /^\s*export\s+const\s+PHASE1_DRIVER_SHA256\b/.test(line));
  const literal = /^\s*export\s+const\s+PHASE1_DRIVER_SHA256\s*=\s*"([a-f0-9]{64})";\s*$/;
  requireGate(pins.length === 1 && literal.exec(pins[0])?.[1] === sha256,
    "expected one literal PHASE1_DRIVER_SHA256 matching chess_escrow_data_driver.wasm");
});

// Accept the simple unit dialect shipped here. Refuse resets, continuations,
// extra launch hooks or duplicate settings rather than guessing systemd's result.
function vpsUnit(role) {
  const name = `deploy/vps/systemd/duskchess-${role}.service`;
  const fields = new Map();
  let section;
  for (const [index, raw] of read(name).split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || /^[#;]/.test(line)) continue;
    const where = `${name}:${index + 1}`;
    const header = /^\[(Unit|Service|Install)\]$/.exec(line);
    if (header) {
      section = header[1];
      continue;
    }
    const field = /^([A-Za-z]+)=(.*)$/.exec(line);
    requireGate(section && field && !line.includes("\\") && !line.includes("--init-journal"),
      `${where} unsupported or unsafe directive`);
    let [, key, value] = field;
    if (key === "Environment") {
      const pair = /^([A-Z_]+)=([^\s"'\\]+)$/.exec(value);
      requireGate(pair, `${where} expected one simple environment assignment`);
      [, key, value] = pair;
      if (role === "engine") {
        requireGate(["HOST", "PORT", "NODE_ENV", "STOCKFISH_BIN"].includes(key),
          `${where} unexpected engine environment variable`);
      }
      key = "Environment." + key;
    }
    requireGate(!/^Exec(?!Start$)|^(PassEnvironment|UnsetEnvironment)$/.test(key), `${where} unexpected override`);
    key = `${section}.${key}`;
    requireGate(!fields.has(key), `${where} duplicate ${key}`);
    fields.set(key, value);
  }
  return (key, expected) => requireGate(fields.get(key) === expected, `${name} unexpected ${key}`);
}

check("VPS services use dedicated users, loopback only, private stakes and an existing journal", () => {
  for (const role of ["game", "engine", "signer"]) {
    const expect = vpsUnit(role);
    expect("Service.User", `duskchess-${role}`);
    expect("Service.Group", `duskchess-${role}`);
    expect("Service.NoNewPrivileges", "yes");
    expect("Service.ProtectSystem", "strict");
    expect("Service.PrivateTmp", "yes");
    expect("Service.MemoryMax", { game: "768M", signer: "256M", engine: "1G" }[role]);
    if (role === "signer") {
      const state = "/var/lib/duskchess-signer";
      expect("Unit.AssertPathIsMountPoint", state);
      expect("Unit.AssertFileNotEmpty", `${state}/referee.journal.json`);
      expect("Service.ReadWritePaths", state);
      expect("Service.EnvironmentFile", "/etc/duskchess/signer.env");
      expect("Service.ExecStart", "/usr/local/bin/duskchess-referee-signer serve --bind 127.0.0.1:8081 " +
        '--journal /var/lib/duskchess-signer/referee.journal.json --contract-id ${ESCROW_CONTRACT_ID} --node-url ${NODE_URL}');
      continue;
    }
    // Node's --env-file gives the unit's pinned environment precedence.
    expect("Service.EnvironmentFile", undefined);
    expect("Service.ExecStart", `/usr/bin/node --env-file=/etc/duskchess/${role}.env src/main.ts`);
    expect("Service.Environment.HOST", "127.0.0.1");
    expect("Service.Environment.PORT", role === "game" ? "8080" : "8082");
    if (role === "game") {
      expect("Service.Environment.PUBLIC_STAKED_LOBBY_ENABLED", "false");
      expect("Service.Environment.PROXY_TRUST", "caddy");
    } else {
      expect("Service.CPUQuota", "80%");
      for (const raw of read("deploy/vps/env/engine.env.example").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        requireGate(/^(?:NODES_PER_POSITION|MAX_POSITIONS_PER_PLAYER|JOB_TIMEOUT_MS|MAX_QUEUE|THRESHOLDS_CALIBRATED|STOCKFISH_SHA256)=\S+$/.test(line),
          "unexpected engine template setting");
      }
    }
  }
});

check("Phase 1 deployment requires an explicit address or DUSK_DEPLOY_ADDRESS", () => {
  const script = read("scripts/deploy-phase1.ps1");
  requireGate(!/[1-9A-HJ-NP-Za-km-z]{120,}/.test(script), "embedded base58 account in deploy-phase1.ps1");
  requireGate(/^\s*param\(\s*\[string\]\$Address\s*=\s*\$env:DUSK_DEPLOY_ADDRESS\s*,/i.test(script)
    && /^\s*if\s*\(\[string\]::IsNullOrWhiteSpace\(\$Address\)\)\s*\{\s*throw\b/im.test(script)
    && /^\s*--address\s+\$Address\s/im.test(script), "missing deployer input, guard or wallet argument");
});

if (isScript) {
  console.log(`${total - failures}/${total} release gates passed, ${failures} failed.`);
  process.exitCode = failures ? 1 : 0;
}
