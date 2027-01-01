#!/usr/bin/env bash
# Open the short maintenance window that backup.sh insists on, then close it again.
# Restarts only what was running before, whether or not the backup succeeded.
set -euo pipefail

(( EUID == 0 )) || { echo 'No backup: run as root' >&2; exit 1; }
# Without recipients or a valid local DATABASE_URL backup.sh would refuse anyway. Find out before interrupting any game.
[[ -s /etc/duskchess/backup-recipients.txt ]] ||
    { echo 'No backup: put your public age recipient in /etc/duskchess/backup-recipients.txt' >&2; exit 1; }
backup_script="$(dirname -- "$(readlink -f -- "$0")")/backup.sh"
bash "$backup_script" --check-config

resume=()
for unit in duskchess-signer.service duskchess-game.service; do
    # "activating" includes a service waiting for its automatic restart.
    state=$(systemctl show "$unit" -p ActiveState --value) ||
        { echo "No backup: cannot query $unit" >&2; exit 1; }
    case "$state" in
        active | activating | reloading) resume+=("$unit") ;;
        inactive | failed) ;;
        *) echo "No backup: unexpected state '$state' for $unit" >&2; exit 1 ;;
    esac
done
finish() {
    local status=$? unit
    for unit in "${resume[@]}"; do systemctl start "$unit" || status=1; done
    exit "$status"
}
trap finish EXIT

# The game first, so nothing asks a stopped signer for a decision.
systemctl stop duskchess-game.service
systemctl stop duskchess-signer.service
bash "$backup_script"
