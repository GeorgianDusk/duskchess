#!/usr/bin/env bash
# Write Cloudflare's current address ranges to caddy.env and reload Caddy if they changed.
# Run as root, weekly from duskchess-cf-ips.timer. Any doubt keeps the ranges already in use.
# Usage: refresh-cloudflare-ips.sh [game-domain]
set -euo pipefail
umask 077

fail() { printf 'Cloudflare refresh failed: %s\n' "$*" >&2; exit 1; }

(( EUID == 0 )) || fail 'run as root'
env_file=/etc/duskchess/caddy.env
lock_file=/etc/duskchess/.caddy.env.lock
# Serialize overlapping weekly timer and deployment refreshes across read, swap, reload, and rollback.
exec 9>"$lock_file"
flock 9 || fail 'cannot lock caddy.env update'
domain=${1:-}
if [[ -z $domain && -f $env_file ]]; then domain=$(sed -n 's/^GAME_DOMAIN=//p' "$env_file"); fi
[[ $domain =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,63}$ ]] || fail 'missing or invalid GAME_DOMAIN'

# A short answer or an implausibly wide range would shut visitors out or trust strangers.
ranges=()
add_ranges() { # url, pattern, widest allowed prefix, longest prefix, fewest expected
    local list range bits count=0
    list=$(curl -fsSL --retry 3 --connect-timeout 15 --max-time 60 --proto '=https' --proto-redir '=https' "$1") ||
        fail "cannot read $1"
    while IFS= read -r range || [[ -n $range ]]; do
        range=${range%$'\r'}
        [[ -n $range ]] || continue
        [[ $range =~ $2 ]] || fail "unexpected line in $1"
        bits=${range#*/}
        (( bits >= $3 && bits <= $4 )) || fail "implausible range $range"
        ranges+=("$range")
        count=$((count + 1))
    done <<< "$list"
    (( count >= $5 )) || fail "only $count ranges in $1"
}
add_ranges https://www.cloudflare.com/ips-v4 '^[0-9]{1,3}(\.[0-9]{1,3}){3}/[1-9][0-9]?$' 10 32 5
add_ranges https://www.cloudflare.com/ips-v6 '^[0-9a-f:]*:[0-9a-f:]*/[1-9][0-9]{0,2}$' 20 128 3

new=$(mktemp /etc/duskchess/.caddy.env.XXXXXX)
prev=''
rollback_needed=0
cleanup() {
    local status=$?
    if (( rollback_needed )); then
        if [[ -n $prev ]]; then
            if ! mv -T -- "$prev" "$env_file"; then
                printf 'ERROR: could not restore %s. Recover manually from %s\n' "$env_file" "$prev" >&2
                status=1
            fi
            # A failed restore leaves the backup in place for manual recovery.
            prev=''
        elif ! rm -f -- "$env_file"; then
            printf 'ERROR: could not remove new %s after failed refresh\n' "$env_file" >&2
            status=1
        fi
    fi
    if [[ -n $new ]]; then rm -f -- "$new"; fi
    if [[ -n $prev ]]; then rm -f -- "$prev"; fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
printf 'GAME_DOMAIN=%s\nCLOUDFLARE_CIDRS="%s"\n' "$domain" "${ranges[*]}" > "$new"
# A release can change the Caddyfile even when every range is unchanged.
runuser -u caddy -- env HOME=/var/lib/caddy "GAME_DOMAIN=$domain" "CLOUDFLARE_CIDRS=${ranges[*]}" \
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile || fail 'caddy validate refused the configuration'
if cmp -s "$new" "$env_file"; then
    echo "Cloudflare ranges are current (${#ranges[@]})."
    exit 0
fi

if [[ -f $env_file ]]; then
    prev=$(mktemp /etc/duskchess/.caddy.env.prev.XXXXXX)
    cp -p -- "$env_file" "$prev"
fi
rollback_needed=1
mv -T -- "$new" "$env_file"
new=''
# The reload reads caddy.env again. It drops open sockets, so it happens only on a change.
set +e
systemctl is-active --quiet caddy.service
active_rc=$?
set -e
if (( active_rc == 0 )); then
    systemctl reload caddy.service || fail 'caddy reload failed'
elif (( active_rc != 3 )); then
    fail "cannot check caddy.service status (exit $active_rc)"
fi
rollback_needed=0
echo "Cloudflare ranges updated (${#ranges[@]})."
