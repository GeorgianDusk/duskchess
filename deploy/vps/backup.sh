#!/usr/bin/env bash
# Run as root during a drained maintenance window. Never stop or restart services here.
set -euo pipefail
umask 077

fail() { printf 'Backup refused: %s\n' "$*" >&2; exit 1; }
require_stopped() {
    local unit
    for unit in duskchess-game.service duskchess-signer.service; do
        [[ $(systemctl show "$unit" -p LoadState --value) == loaded &&
           $(systemctl show "$unit" -p ActiveState --value) == inactive ]] ||
            fail "$unit must be installed and stopped"
    done
}

(( EUID == 0 )) || fail 'run as root'
check_only=0
if [[ ${1:-} == --check-config ]]; then
    check_only=1
    shift
fi
(( $# == 0 )) || fail 'usage: backup.sh [--check-config]'

state=/var/lib/duskchess-signer
journal=$state/referee.journal.json
game_env=/etc/duskchess/game.env
recipients=/etc/duskchess/backup-recipients.txt
out=/var/backups/duskchess
[[ -s $recipients ]] || fail 'supply public age recipients'
[[ -r $game_env ]] || fail "missing or unreadable $game_env"

node_bin=/usr/bin/node
if [[ ! -x $node_bin ]]; then
    node_bin=$(command -v node || true)
fi
[[ -n $node_bin && -x $node_bin ]] || fail 'node binary not found for parsing game.env'

# Parse game.env and DATABASE_URL with Node's own env/URL parser so whitespace, quoting,
# percent-encoding, PG* env fallbacks, and duplicate query parameters match duskchess-game.service fail-closed.
parsed=$("$node_bin" -e '
const fs = require("node:fs");
const { parseEnv } = require("node:util");
const fail = (msg) => { process.stderr.write(msg + "\n"); process.exit(1); };
const env = parseEnv(fs.readFileSync(process.argv[1], "utf8"));
const raw = (env.DATABASE_URL ?? "").trim();
if (!raw) fail("DATABASE_URL is missing in " + process.argv[1]);
const hostAddr = (env.PGHOSTADDR ?? "").trim();
if (hostAddr && hostAddr !== "127.0.0.1" && hostAddr !== "::1") {
  fail("PGHOSTADDR targets non-local host " + JSON.stringify(hostAddr) + "; refusing to dump an unrelated local database");
}
let url;
try { url = new URL(raw); } catch { fail("invalid DATABASE_URL in " + process.argv[1]); }
if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
  fail("unsupported DATABASE_URL protocol: " + url.protocol);
}
// Reject extra path components before URL normalization can hide dot segments.
if (!/^postgres(?:ql)?:\/\/[^/?#]*(?:\/[^/?#]*)?(?:\?[^#]*)?$/i.test(raw) || /[\r\n\t]/.test(raw)) {
  fail("ambiguous path or fragment in DATABASE_URL");
}
for (const [option, value] of url.searchParams) {
  if (option !== "host" && option !== "port") fail("unsupported query option in DATABASE_URL");
  if (!value) fail("empty query option in DATABASE_URL");
}
const hosts = url.searchParams.getAll("host");
const ports = url.searchParams.getAll("port");
if (hosts.length > 1) fail("ambiguous duplicate host query parameter in DATABASE_URL");
if (ports.length > 1) fail("ambiguous duplicate port query parameter in DATABASE_URL");
if (url.hostname && hosts.length === 1) fail("ambiguous host in both authority and query of DATABASE_URL");
if (url.port && ports.length === 1) fail("ambiguous port in both authority and query of DATABASE_URL");
const urlHost = hosts.length === 1 ? hosts[0] : url.hostname;
const dbHost = urlHost !== "" ? urlHost : (env.PGHOST ?? "").trim();
const urlPort = ports.length === 1 ? ports[0] : url.port;
const dbPort = urlPort !== "" ? urlPort : (env.PGPORT ?? "").trim();
if (dbPort && (!/^[0-9]+$/.test(dbPort) || Number(dbPort) < 1 || Number(dbPort) > 65535)) {
  fail("invalid port in DATABASE_URL/PGPORT: " + dbPort);
}
const rawPath = url.pathname.replace(/^\//, "");
if (rawPath.includes("/")) fail("invalid database path in DATABASE_URL");
let dbname = "";
if (rawPath) {
  try { dbname = decodeURIComponent(rawPath); } catch { fail("invalid percent-encoding in DATABASE_URL database name"); }
} else {
  dbname = (env.PGDATABASE ?? "").trim();
}
if (!dbname || !/^[A-Za-z0-9_-]+$/.test(dbname)) fail("missing or unsupported database name in DATABASE_URL: " + dbname);
const allowedHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "/var/run/postgresql", "/run/postgresql"]);
if (dbHost !== "" && !allowedHosts.has(dbHost)) {
  fail("DATABASE_URL/PGHOST targets non-local host " + JSON.stringify(dbHost) + "; refusing to dump an unrelated local database");
}
const pgSocket = dbHost.startsWith("/") ? dbHost : "/var/run/postgresql";
for (const field of [dbHost, dbPort, dbname, pgSocket]) {
  if (/[\r\n\0]/.test(field)) fail("invalid control character in parsed DATABASE_URL");
}
process.stdout.write([dbHost, dbPort, dbname, pgSocket].join("\n") + "\n");
' "$game_env") || fail 'cannot parse DATABASE_URL from /etc/duskchess/game.env'

mapfile -t parsed_fields <<< "$parsed"
(( ${#parsed_fields[@]} == 4 )) || fail 'unexpected DATABASE_URL parser output'
db_host=${parsed_fields[0]}
db_port=${parsed_fields[1]}
dbname=${parsed_fields[2]}
pg_socket=${parsed_fields[3]}
[[ $dbname =~ ^[A-Za-z0-9_-]+$ ]] || fail "invalid parsed database name: $dbname"
[[ $pg_socket == /* ]] || fail "invalid PostgreSQL socket path: $pg_socket"
[[ -z $db_port || $db_port =~ ^[0-9]+$ ]] || fail "invalid parsed port: $db_port"
pg_port_args=()
if [[ -n $db_port ]]; then pg_port_args=(--port="$db_port"); fi

db_ident=$(runuser -u postgres -- psql --host="$pg_socket" "${pg_port_args[@]}" -v ON_ERROR_STOP=1 -qXAt \
    --dbname="$dbname" -c "SELECT current_database() || '@' || COALESCE(inet_server_port()::text, 'socket')") ||
    fail "cannot verify local PostgreSQL database '$dbname'"
[[ $db_ident == "$dbname@socket" ]] || fail 'unexpected PostgreSQL database or connection type'

if (( check_only )); then
    exit 0
fi

require_stopped
mountpoint -q "$state" || fail 'signer volume is not mounted'
[[ -s $journal && -f $journal && ! -L $journal && -f $journal.lock && ! -L $journal.lock ]] ||
    fail 'missing or unsafe journal or sibling lock'
# Hold the same stable sibling lock as the Rust signer across both snapshots.
exec 9<"$journal.lock"
flock -n 9 || fail 'journal is busy'
require_stopped
pending=$journal.pending.json
if [[ -e $pending || -L $pending ]]; then
    fail "unresolved signer pending reservation at $pending; run 'sudo -u duskchess-signer DUSKCHESS_REFEREE_KEY_FILE=/var/lib/duskchess-signer/referee.key /usr/local/bin/duskchess-referee-signer recover --journal $journal' before backing up"
fi

install -d -m 0700 -o root -g root "$out"
stage=$(mktemp -d "$out/.partial-XXXXXXXX")
trap 'rm -rf -- "${stage:-}"' EXIT
stamp=$(date -u +%Y%m%dT%H%M%SZ)
dest="$out/$stamp"
[[ ! -e $dest ]] || fail 'snapshot already exists'
cd "$stage"
# Peer authentication over the local Unix socket. Plaintext never lands in staging.
runuser -u postgres -- pg_dump --host="$pg_socket" "${pg_port_args[@]}" --format=custom --dbname="$dbname" |
    age -R "$recipients" -o duskchess.dump.age
sha256sum < "$journal" | sed 's/  -$/  referee.journal.json/' > JOURNAL.sha256
age -R "$recipients" -o referee.journal.json.age "$journal"
(cd "$state" && sha256sum --check "$stage/JOURNAL.sha256")
printf 'timestamp=%s\ndatabase=%s\nverified_target=%s\ndatabase_url_host=%s\njournal=%s\n' \
    "$stamp" "$dbname" "$db_ident" "${db_host:-local-socket}" "$journal" > MANIFEST.txt
require_stopped
sha256sum duskchess.dump.age referee.journal.json.age JOURNAL.sha256 MANIFEST.txt > SHA256SUMS
sha256sum --check SHA256SUMS
mv -T -- "$stage" "$dest"
stage=''
printf 'Snapshot ready for verified off-host copy: %s\n' "$dest"
