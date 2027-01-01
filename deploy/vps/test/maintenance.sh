#!/usr/bin/env bash
# Exercise maintenance failures with isolated paths and no live services or network.
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export work
mkdir "$work/bin"
export PATH="$work/bin:$PATH"
if ! command -v node >/dev/null && command -v node.exe >/dev/null; then
    # WSL can use the Windows Node installation to parse the temporary game.env.
    cat > "$work/bin/node" <<'EOF'
#!/usr/bin/env bash
exec node.exe "$1" "$2" "$(wslpath -w "$3")"
EOF
    chmod +x "$work/bin/node"
fi
command -v node >/dev/null
for script in backup.sh nightly-backup.sh refresh-cloudflare-ips.sh; do
    bash -n "$here/$script"
    sed -e 's/(( EUID == 0 ))/true/g' -e "s|/etc/duskchess|$work|g" \
        -e "s|/var/lib/duskchess-signer|$work/signer|g" \
        -e 's|^node_bin=/usr/bin/node$|node_bin=$(command -v node)|' \
        "$here/$script" > "$work/$script"
done

runuser() {
    case "$2" in
        postgres)
            [[ $4 == psql ]] || return 1
            echo "$*" >> "$work/psql"
            [[ $* == *--dbname=chess* && $* == *--port=5433* ]] || return 1
            echo chess@socket
            ;;
        caddy) return 0 ;;
        *) return 1 ;;
    esac
}
systemctl() {
    echo "$*" >> "$work/systemctl"
    case "$1" in
        show)
            if [[ ${stopped_mode:-0} == 1 ]]; then
                if [[ $* == *LoadState* ]]; then echo loaded; else echo inactive; fi
                return 0
            fi
            echo active
            [[ $2 != "$fail_unit" ]]
            ;;
        is-active) return 0 ;;
        reload) return 1 ;;
        *) return 1 ;;
    esac
}
mountpoint() { return 0; }
curl() {
    case "$*" in
        *ips-v4) printf '192.0.2.%d/32\n' 1 2 3 4 5 ;;
        *ips-v6) printf '2001:db8::%d/128\n' 1 2 3 ;;
        *) return 1 ;;
    esac
}
mv() {
    if [[ $* == *".caddy.env.prev."* && $restore == fail ]]; then return 1; fi
    command mv "$@"
}
export -f runuser systemctl curl mv mountpoint
refused() {
    local reason=$1
    shift
    if bash "$@" > "$work/out" 2>&1 || ! grep -Fq -- "$reason" "$work/out"; then
        cat "$work/out" >&2
        echo "Expected failure containing $reason" >&2
        exit 1
    fi
}

echo recipient > "$work/backup-recipients.txt"
configure() { printf 'DATABASE_URL=postgresql://localhost:5433%s\n' "$1" > "$work/game.env"; }
configure //chess
refused 'ambiguous path' "$work/backup.sh" --check-config
configure /old/../chess
refused 'ambiguous path' "$work/backup.sh" --check-config
configure '/chess?dbname=another'
refused 'unsupported query option' "$work/backup.sh" --check-config
[[ ! -e $work/psql ]]
configure /missing
refused 'cannot verify local PostgreSQL' "$work/nightly-backup.sh"
[[ ! -e $work/systemctl && -s $work/psql ]]
configure /chess
bash "$work/backup.sh" --check-config
grep -q -- '--dbname=chess' "$work/psql"

export fail_unit
for fail_unit in duskchess-signer.service duskchess-game.service; do
    refused "cannot query $fail_unit" "$work/nightly-backup.sh"
    if grep -Eq '^(stop|start) ' "$work/systemctl"; then exit 1; fi
done

echo original > "$work/caddy.env"
export restore=ok
refused 'caddy reload failed' "$work/refresh-cloudflare-ips.sh" chess.example.org
[[ $(cat "$work/caddy.env") == original ]]
restore=fail
refused 'could not restore' "$work/refresh-cloudflare-ips.sh" chess.example.org
backup=("$work"/.caddy.env.prev.*)
[[ ${#backup[@]} == 1 && $(cat "${backup[0]}") == original ]]
grep -Fq -- "${backup[0]}" "$work/out"

mkdir -p "$work/signer"
echo '{}' > "$work/signer/referee.journal.json"
: > "$work/signer/referee.journal.json.lock"
echo '{}' > "$work/signer/referee.journal.json.pending.json"
export stopped_mode=1
refused 'duskchess-referee-signer recover --journal' "$work/backup.sh"
echo '10 maintenance checks passed'
