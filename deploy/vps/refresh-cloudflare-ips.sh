#!/usr/bin/env bash
# Write Cloudflare's current address ranges to caddy.env and reload Caddy if they changed.
# Run as root, weekly from duskchess-cf-ips.timer. Any doubt keeps the ranges already in use.
# Usage: refresh-cloudflare-ips.sh [game-domain]
set -euo pipefail
umask 077

fail() { printf 'Cloudflare ranges left unchanged: %s\n' "$*" >&2; exit 1; }

(( EUID == 0 )) || fail 'run as root'
env_file=/etc/duskchess/caddy.env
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
trap 'rm -f -- "$new"' EXIT
printf 'GAME_DOMAIN=%s\nCLOUDFLARE_CIDRS="%s"\n' "$domain" "${ranges[*]}" > "$new"
if cmp -s "$new" "$env_file"; then
    echo "Cloudflare ranges are current (${#ranges[@]})."
    exit 0
fi

# Caddy parses every range here, so a malformed one never reaches the live configuration.
runuser -u caddy -- env HOME=/var/lib/caddy "GAME_DOMAIN=$domain" "CLOUDFLARE_CIDRS=${ranges[*]}" \
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile || fail 'caddy validate refused the configuration'
mv -T -- "$new" "$env_file"
# The reload reads caddy.env again. It drops open sockets, so it happens only on a change.
if systemctl is-active --quiet caddy.service; then systemctl reload caddy.service; fi
echo "Cloudflare ranges updated (${#ranges[@]})."
