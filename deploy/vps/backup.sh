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
state=/var/lib/duskchess-signer
journal=$state/referee.journal.json
recipients=/etc/duskchess/backup-recipients.txt
out=/var/backups/duskchess
[[ -s $recipients ]] || fail 'supply public age recipients'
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
    fail "unresolved signer pending reservation at $pending; recover the signer journal before backing up"
fi

install -d -m 0700 -o root -g root "$out"
stage=$(mktemp -d "$out/.partial-XXXXXXXX")
stamp=$(date -u +%Y%m%dT%H%M%SZ)
dest="$out/$stamp"
[[ ! -e $dest ]] || fail 'snapshot already exists'
cd "$stage"
# Peer authentication over the local Unix socket. Plaintext never lands in staging.
runuser -u postgres -- pg_dump --host=/var/run/postgresql --format=custom --dbname=duskchess |
    age -R "$recipients" -o duskchess.dump.age
sha256sum < "$journal" | sed 's/  -$/  referee.journal.json/' > JOURNAL.sha256
age -R "$recipients" -o referee.journal.json.age "$journal"
(cd "$state" && sha256sum --check "$stage/JOURNAL.sha256")
require_stopped
sha256sum duskchess.dump.age referee.journal.json.age JOURNAL.sha256 > SHA256SUMS
sha256sum --check SHA256SUMS
mv -T -- "$stage" "$dest"
printf 'Snapshot ready for verified off-host copy: %s\n' "$dest"
