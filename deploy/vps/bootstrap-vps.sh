#!/usr/bin/env bash
# Set up Dusk.Chess on a fresh Ubuntu 24.04 x86-64 VPS. Safe to repeat: secrets, database, key and journal are kept.
# It never creates, resets or replaces a referee key or journal. Upload the bundle with package-upload.ps1 first.
set -euo pipefail
umask 022

readonly APP=/opt/duskchess
readonly ETC=/etc/duskchess
readonly STATE=/var/lib/duskchess-signer
readonly KEY=$STATE/referee.key
readonly JOURNAL=$STATE/referee.journal.json
readonly GAS_KEY=$ETC/gas.key
readonly RECIPIENTS=$ETC/backup-recipients.txt
readonly STOCKFISH_URL=https://github.com/official-stockfish/Stockfish/releases/download/sf_19/stockfish-linux-x86-64-universal.tar.gz
# Of the official archive. It is checked before anything is extracted, so the binary inside is the unmodified one.
readonly STOCKFISH_SHA256=9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f

DOMAIN='' CONTRACT_ID='' GEORGE_ACCOUNT=''
BUNDLE=/root/duskchess-bundle
NODE_URL=https://testnet.nodes.dusk.network
ENABLE_RELAYER=false DRY_RUN=false
STEP='checking the request' WORK=''

usage() {
    cat <<'EOF'
Set up Dusk.Chess on a fresh Ubuntu 24.04 x86-64 VPS. Run as root. Safe to repeat.

Usage: bootstrap-vps.sh --domain <domain> --contract-id <64-hex> [options]

Required
  --domain <domain>          Public host name, for example duskchess.com
  --contract-id <64-hex>     Phase 1 escrow contract, 64 lowercase hex characters

Options
  --bundle-dir <path>        Unpacked upload with app/, web-dist/ and linux-amd64/
                             (default /root/duskchess-bundle)
  --george-account <pubkey>  Dusk account that may use the reserved "George" name on /profile
  --node-url <url>           Dusk node (default https://testnet.nodes.dusk.network)
  --enable-relayer           Require the gas relayer. It needs /etc/duskchess/gas.key.
                             Without this flag it is on only if that key is already there.
  --dry-run                  Check the arguments and the bundle, print the plan, change nothing
  --help                     Show this text
EOF
}

say() { printf '    %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*" >&2; WARNINGS+=("$*"); }
die() { printf '\nStopped while %s: %s\n' "$STEP" "$*" >&2; exit 1; }
step() { STEP=$2; printf '\n[%s/11] %s\n' "$1" "${2^}"; }
WARNINGS=()

# ---------------------------------------------------------------- the request

value_of() { [[ $# -ge 2 && -n $2 && $2 != --* ]] || die "$1 needs a value"; printf '%s' "$2"; }

while (( $# )); do
    case $1 in
        --domain) DOMAIN=$(value_of "$@"); shift 2 ;;
        --contract-id) CONTRACT_ID=$(value_of "$@"); shift 2 ;;
        --bundle-dir) BUNDLE=$(value_of "$@"); shift 2 ;;
        --george-account) GEORGE_ACCOUNT=$(value_of "$@"); shift 2 ;;
        --node-url) NODE_URL=$(value_of "$@"); shift 2 ;;
        --enable-relayer) ENABLE_RELAYER=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        --help | -h) usage; exit 0 ;;
        *) usage >&2; die "unknown option $1" ;;
    esac
done

# Everything below ends up in configuration files, so only exact shapes pass.
[[ -n $DOMAIN ]] || { usage >&2; die '--domain is required'; }
[[ -n $CONTRACT_ID ]] || { usage >&2; die '--contract-id is required'; }
(( ${#DOMAIN} <= 253 )) && [[ $DOMAIN =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$ ]] ||
    die '--domain must be a lowercase host name such as duskchess.com, without https:// or a path'
[[ $CONTRACT_ID =~ ^[0-9a-f]{64}$ && ! $CONTRACT_ID =~ ^0+$ ]] ||
    die '--contract-id must be exactly 64 lowercase hex characters, without 0x'
[[ $NODE_URL =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ ]] || die '--node-url must be a plain https:// address'
[[ -z $GEORGE_ACCOUNT || $GEORGE_ACCOUNT =~ ^[1-9A-HJ-NP-Za-km-z]{120,140}$ ]] ||
    die '--george-account must be a base58 Dusk public account'

# ---------------------------------------------------------------- read-only checks

env_get() { # role, name. Prints the current value, or nothing.
    [[ -f $ETC/$1.env ]] || return 0
    local value
    value=$(sed -n "s/^$2=//p" "$ETC/$1.env" | tail -n 1)
    value=${value#\"}
    printf '%s' "${value%\"}"
}

manifest_sha() { # Works before jq is installed.
    tr -d '[:space:]' < "$BUNDLE/app/contracts/chess-escrow/artifacts/manifest.json" |
        sed -nE 's/.*"chess_escrow_data_driver\.wasm":\{[^}]*"sha256":"([0-9a-f]{64})".*/\1/p'
}
sha_of() { sha256sum < "$1" | cut -d ' ' -f 1; }

check_host() {
    local id version problem problems=()
    id=$(. /etc/os-release 2>/dev/null && printf '%s' "${ID:-}") || true
    version=$(. /etc/os-release 2>/dev/null && printf '%s' "${VERSION_ID:-}") || true
    (( EUID == 0 )) || problems+=('this must run as root')
    [[ $id == ubuntu && $version == 24.04 ]] || problems+=("this needs Ubuntu 24.04, not ${id:-unknown} $version")
    [[ $(uname -m) == x86_64 ]] || problems+=("this needs an x86_64 machine, not $(uname -m)")
    [[ -d /run/systemd/system ]] || problems+=('systemd is not running')
    for problem in "${problems[@]}"; do
        if $DRY_RUN; then warn "On this machine a real run would stop: $problem"; else die "$problem"; fi
    done
    (( ${#problems[@]} )) || say 'Ubuntu 24.04 x86_64, root'
}

check_bundle() {
    local file found missing=()
    for file in \
        app/{package.json,pnpm-lock.yaml,pnpm-workspace.yaml} \
        app/services/game-server/{package.json,src/main.ts,migrations/001_init.sql} \
        app/services/stockfish-worker/{package.json,src/main.ts} \
        app/packages/{game-record,protocol}/package.json \
        app/contracts/chess-escrow/artifacts/{manifest.json,chess_escrow_data_driver.wasm} \
        app/deploy/vps/{Caddyfile,backup.sh,nightly-backup.sh,refresh-cloudflare-ips.sh} \
        app/deploy/vps/systemd/duskchess-{engine,signer,game,backup,cf-ips}.service \
        app/deploy/vps/systemd/duskchess-{backup,cf-ips}.timer \
        web-dist/{index.html,recover.html,drivers/chess_escrow_p1_driver.wasm} \
        linux-amd64/{duskchess-referee-signer,duskchess-chain-helper}
    do
        [[ -f $BUNDLE/$file && -s $BUNDLE/$file ]] || missing+=("$file")
    done
    if (( ${#missing[@]} )); then
        printf '  missing: %s\n' "${missing[@]}" >&2
        die "the bundle in $BUNDLE is incomplete. Build it with package-upload.ps1"
    fi
    for file in robots.txt sitemap.xml llms.txt og-card.png; do
        [[ -s $BUNDLE/web-dist/$file ]] || missing+=("$file")
    done
    if (( ${#missing[@]} )); then
        warn "Discovery or preview files missing from web-dist: ${missing[*]}. Refresh the staged web build before publishing"
    fi
    found=$(find "$BUNDLE" \( -type l -o -name node_modules -o -name .git -o -name target -o -name '*.key' -o -name '*.pem' \
        -o -name '*.seed' -o -name '*.env' -o -name '.env' -o -name '.env.*' ! -name '.env.example' \
        -o -name '*.journal.json*' \) -print -quit)
    [[ -z $found ]] || die "the bundle must not contain links, keys, journals, settings or build caches, but has $found"
    found=$(grep -rlI $'\r' "$BUNDLE/app/deploy/vps" | head -n 1) || true
    [[ -z $found ]] || die "$found has Windows line endings. Build the bundle with package-upload.ps1"

    if [[ -f $BUNDLE/SHA256SUMS ]]; then
        (cd -- "$BUNDLE" && sha256sum --check --quiet --strict SHA256SUMS) || die 'the bundle does not match its SHA256SUMS. Upload it again'
        say "$(wc -l < "$BUNDLE/SHA256SUMS") bundle files match SHA256SUMS"
    else
        warn 'The bundle has no SHA256SUMS, so a damaged upload would go unnoticed'
    fi

    DRIVER_SHA=$(manifest_sha)
    [[ $DRIVER_SHA =~ ^[0-9a-f]{64}$ ]] || die 'cannot read the driver checksum in manifest.json'
    for file in app/contracts/chess-escrow/artifacts/chess_escrow_data_driver.wasm web-dist/drivers/chess_escrow_p1_driver.wasm; do
        [[ $(sha_of "$BUNDLE/$file") == "$DRIVER_SHA" ]] || die "$file does not match manifest.json"
    done
    say "Both escrow driver copies match manifest.json ($DRIVER_SHA)"

    for file in duskchess-referee-signer duskchess-chain-helper; do
        # The ELF magic, 64-bit little-endian, then machine 0x3e (x86-64).
        [[ $(od -An -tx1 -N20 "$BUNDLE/linux-amd64/$file" | tr -d ' \n') =~ ^7f454c460201.{20}....3e00$ ]] ||
            die "linux-amd64/$file is not an x86-64 Linux program"
        say "$file $(sha_of "$BUNDLE/linux-amd64/$file")"
    done

    ! grep -qsF "\"$CONTRACT_ID\"" "$BUNDLE/app/contracts/chess-escrow/artifacts/deployed/phase0/manifest.json" ||
        die '--contract-id is the old Phase 0 contract. Use the Phase 1 one'
    if grep -rqF "$CONTRACT_ID" "$BUNDLE/web-dist/assets"; then
        say 'The web build uses this contract'
    else
        warn "The web build does not contain contract $CONTRACT_ID, so \$DUSK play will not work in the browser. Rebuild it with VITE_ESCROW_CONTRACT_ID set and upload again"
    fi
}

check_state() {
    local file
    for file in "$KEY" "$JOURNAL" "$JOURNAL.lock" "$GAS_KEY"; do
        [[ ! -L $file ]] || die "$file must not be a symbolic link"
    done
    HAS_KEY=false HAS_JOURNAL=false RELAYER=false
    if [[ -f $KEY && -s $KEY ]]; then HAS_KEY=true; fi
    if [[ -f $JOURNAL && -s $JOURNAL ]]; then HAS_JOURNAL=true; fi
    if [[ -f $GAS_KEY && -s $GAS_KEY ]]; then RELAYER=true; fi
    if $ENABLE_RELAYER && ! $RELAYER; then
        die "--enable-relayer needs the separate gas account key in $GAS_KEY. Leave the flag out to go live without it"
    fi
    local old
    old=$(env_get signer ESCROW_CONTRACT_ID)
    if [[ -n $old && $old != "$CONTRACT_ID" ]]; then
        warn "This changes the contract from $old. Settle or reclaim every open match there first"
    fi
}

print_plan() {
    local secrets='generate new' george signer='wait for you to place the key and its journal' relayer='off'
    [[ ! -f $ETC/game.env ]] || secrets='keep the existing'
    george=${GEORGE_ACCOUNT:-$(env_get game GEORGE_ACCOUNTS)}
    if $HAS_KEY && $HAS_JOURNAL; then signer='start it with the key and journal already there'; fi
    if $RELAYER; then relayer="on, paid by $GAS_KEY"; fi
    cat <<EOF

Plan for https://$DOMAIN (nothing has been changed)
   1. Repeat the checks above
   2. Install base packages and automatic updates. Harden SSH only with a root public key and validated settings.
      Apply network sysctls and enable IPv4 + IPv6 UFW for SSH, HTTP and HTTPS.
   3. Install Node 24 (NodeSource), $(sed -nE 's/.*"packageManager": *"(pnpm@[0-9.]+).*/\1/p' "$BUNDLE/app/package.json"), PostgreSQL 17 (PGDG) and Caddy, each from its own signed repository
   4. Download Stockfish 19, require SHA-256 $STOCKFISH_SHA256, install /usr/local/bin/stockfish
   5. Create the users duskchess-game, duskchess-signer and duskchess-engine, and $APP, $ETC and $STATE
   6. Install the release in $APP and both programs in /usr/local/bin
   7. Create the PostgreSQL role and database duskchess
   8. For the secrets: $secrets ones. Write engine.env, signer.env and game.env (0600, one owner each)
        contract $CONTRACT_ID
        node     $NODE_URL
        relayer  $relayer
        George   ${george:-nobody may use the reserved name}
   9. Fetch the Cloudflare ranges, install and validate the Caddyfile, refresh the ranges weekly
  10. Install the engine, signer and game services and the nightly backup at 03:30 UTC
  11. Start the engine and Caddy. Signer and game: $signer
EOF
}

# ---------------------------------------------------------------- the steps

finish() {
    local status=$?
    [[ -z $WORK ]] || rm -rf -- "$WORK"
    if (( status )) && [[ $STEP != checking* ]]; then
        printf 'Setup did not finish (%s). Fix the cause and run the same command again.\n' "$STEP" >&2
    fi
}

apt_get() {
    DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y -o DPkg::Lock::Timeout=600 -o Acquire::Retries=3 \
        -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@"
}
fetch() { # url, file
    curl -fsSL --retry 3 --retry-connrefused --connect-timeout 15 --proto '=https' --proto-redir '=https' -o "$2" "$1" ||
        die "cannot download $1"
}
wait_for() { # seconds, command
    local end=$((SECONDS + $1))
    shift
    until "$@"; do
        (( SECONDS < end )) || return 1
        sleep 2
    done
}

ssh_policy_ok() {
    local effective client=${SSH_CONNECTION:-}
    client=${client%% *}
    client=${client:-127.0.0.1}
    sshd -t || return 1
    # OpenSSH uses the first value it reads. Detect earlier cloud-init settings and Match blocks.
    effective=$(sshd -T -C "user=root,addr=$client,host=$client") || return 1
    local expected
    for expected in 'passwordauthentication no' 'kbdinteractiveauthentication no' 'pubkeyauthentication yes' \
        'permitrootlogin (prohibit-password|without-password)' 'maxauthtries 3' 'x11forwarding no' \
        'allowagentforwarding no' 'authenticationmethods (any|publickey)'; do
        grep -Eq "^$expected$" <<< "$effective" || return 1
    done
    grep -Eq '^authorizedkeysfile (.* )?(\.ssh/authorized_keys|%h/\.ssh/authorized_keys|/root/\.ssh/authorized_keys)( |$)' <<< "$effective"
}

harden_ssh() {
    local keys=/root/.ssh/authorized_keys file=/etc/ssh/sshd_config.d/99-duskchess-hardening.conf
    if [[ ! -s $keys || ! -f $keys || -L $keys ]] || ! ssh-keygen -l -f "$keys" >/dev/null 2>&1; then
        warn "SSH unchanged. Install and test a root public key in $keys and repeat setup"
        return
    fi
    local path
    for path in /root /root/.ssh "$keys"; do
        if [[ $(stat -c %u "$path") != 0 ]] || (( 8#$(stat -c %a "$path") & 022 )); then
            warn "SSH unchanged. Check ownership and write permissions on $path"
            return
        fi
    done
    install -d -m 0755 /etc/ssh/sshd_config.d
    [[ ! -L $file ]] || die "$file must not be a symbolic link"
    cat > "$WORK/ssh.conf" <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
ChallengeResponseAuthentication no
PermitRootLogin prohibit-password
MaxAuthTries 3
X11Forwarding no
AllowAgentForwarding no
EOF
    if cmp -s "$WORK/ssh.conf" "$file"; then
        ssh_policy_ok || die "SSH settings are shadowed or key login is unavailable. Check sshd -T and earlier drop-ins"
        return
    fi
    sshd -t || die 'existing SSH configuration is invalid'
    if [[ -f $file ]]; then cp -p "$file" "$WORK/ssh.previous"; fi
    install -m 0644 "$WORK/ssh.conf" "$file"
    if ! ssh_policy_ok || ! systemctl reload ssh.service; then
        if [[ -f $WORK/ssh.previous ]]; then cp -p "$WORK/ssh.previous" "$file"; else rm -f -- "$file"; fi
        die 'SSH validation or reload failed. Restored the previous file. Check sshd -T, earlier drop-ins and root public-key access'
    fi
    say 'SSH policy validated and reloaded. Confirm a second key login before closing this session'
}

harden_network() {
    cat > "$WORK/network.conf" <<'EOF'
net.ipv4.tcp_syncookies = 1
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1
net.ipv4.conf.all.accept_redirects = 0
net.ipv6.conf.all.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.icmp_echo_ignore_broadcasts = 1
EOF
    install -m 0644 "$WORK/network.conf" /etc/sysctl.d/99-duskchess-hardening.conf
    sysctl --system > /dev/null
}

setup_firewall() {
    local active=false ipv6_changed=false client='' ssh_port=''
    read -r client _ _ ssh_port <<< "${SSH_CONNECTION:-}" || true
    if [[ $(LC_ALL=C ufw status) == *'Status: active'* ]]; then active=true; fi
    if ! grep -qx 'IPV6=yes' /etc/default/ufw; then
        sed -i '/^[[:space:]]*IPV6=/d' /etc/default/ufw
        printf '\nIPV6=yes\n' >> /etc/default/ufw
        ipv6_changed=true
    fi
    grep -qx 'IPV6=yes' /etc/default/ufw || die 'UFW IPv6 is disabled'
    # Preserve tighter admin rules on repeat runs and retain access during an IPv6 migration.
    if ! $active; then
        ufw allow 22/tcp
        if [[ $ssh_port =~ ^[0-9]+$ && $ssh_port != 22 ]]; then ufw allow "$ssh_port/tcp"; fi
    elif $ipv6_changed && [[ $client == *:* && $ssh_port =~ ^[0-9]+$ ]]; then
        ufw allow from "$client" to any port "$ssh_port" proto tcp
    fi
    ufw default deny incoming
    ufw default allow outgoing
    ufw allow 80/tcp
    ufw allow 443/tcp
    ufw --force enable
    if $active && $ipv6_changed; then ufw reload; fi
    LC_ALL=C ufw status | grep -F '(v6)' > /dev/null || die 'UFW reports no active IPv6 rules'
}

install_base() {
    # A new server is often still installing its own updates.
    if command -v cloud-init > /dev/null; then timeout 600 cloud-init status --wait > /dev/null || true; fi
    apt_get update
    apt_get install ufw unattended-upgrades curl ca-certificates gnupg age openssl jq
    cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
    harden_ssh
    setup_firewall
    harden_network
}

add_repository() { # name, key url, "url suite component"
    local key=/etc/apt/keyrings/$1.asc
    fetch "$2" "$WORK/$1.asc"
    gpg --batch --show-keys "$WORK/$1.asc" > /dev/null || die "$2 is not a signing key"
    install -m 0644 "$WORK/$1.asc" "$key"
    printf 'deb [arch=amd64 signed-by=%s] %s\n' "$key" "$3" > "/etc/apt/sources.list.d/$1.list"
}

install_runtimes() {
    install -d -m 0755 /etc/apt/keyrings
    add_repository nodesource https://deb.nodesource.com/gpgkey/nodesource.gpg.key 'https://deb.nodesource.com/node_24.x nodistro main'
    add_repository pgdg https://www.postgresql.org/media/keys/ACCC4CF8.asc 'https://apt.postgresql.org/pub/repos/apt noble-pgdg main'
    add_repository caddy https://dl.cloudsmith.io/public/caddy/stable/gpg.key 'https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main'
    apt_get update
    apt_get install nodejs postgresql-17 caddy
    [[ $(/usr/bin/node --version) == v24.* ]] || die "/usr/bin/node is $(/usr/bin/node --version), not Node 24"

    # The exact version the lockfile was made with. A trailing hash is not part of it.
    local pnpm
    pnpm=$(jq -r '.packageManager // ""' "$BUNDLE/app/package.json")
    pnpm=${pnpm%%+*}
    [[ $pnpm =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 'package.json names no exact pnpm version'
    if [[ $(pnpm --version 2> /dev/null || true) != "${pnpm#pnpm@}" ]]; then npm install --global --ignore-scripts "$pnpm"; fi
    say "Node $(/usr/bin/node --version), $pnpm, $(psql --version), Caddy $(caddy version | cut -d ' ' -f 1)"
}

install_stockfish() {
    # Remembers which binary came out of the pinned archive, so a repeat needs no download.
    local record=/usr/local/share/duskchess/stockfish-$STOCKFISH_SHA256
    if [[ -s $record ]] && sha256sum --check --status "$record"; then
        say 'The verified Stockfish 19 is already installed'
        return
    fi
    fetch "$STOCKFISH_URL" "$WORK/stockfish.tar.gz"
    [[ $(sha_of "$WORK/stockfish.tar.gz") == "$STOCKFISH_SHA256" ]] ||
        die 'the Stockfish download does not match its pinned SHA-256. Nothing was extracted or installed'
    tar -xzf "$WORK/stockfish.tar.gz" -C "$WORK" --no-same-owner stockfish/stockfish-linux-x86-64-universal stockfish/Copying.txt
    install -m 0755 "$WORK/stockfish/stockfish-linux-x86-64-universal" /usr/local/bin/stockfish
    install -D -m 0644 "$WORK/stockfish/Copying.txt" /usr/share/doc/stockfish/COPYING
    echo 'https://github.com/official-stockfish/Stockfish/tree/sf_19' > /usr/share/doc/stockfish/SOURCE
    printf 'uci\nquit\n' | runuser -u nobody -- /usr/local/bin/stockfish | grep -Fx uciok > /dev/null || die 'Stockfish does not answer'
    install -d -m 0755 "${record%/*}"
    sha256sum /usr/local/bin/stockfish > "$record"
    say 'Stockfish 19 verified and installed'
}

create_users() {
    local role
    for role in game signer engine; do
        id -u "duskchess-$role" > /dev/null 2>&1 ||
            useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "duskchess-$role"
    done
    # 0751: each service may open its own file in here, but nobody except root can list them.
    install -d -o root -g root -m 0751 "$ETC"
    if ! mountpoint -q "$STATE"; then
        # The signer refuses to start unless this is a mount point, so a missing volume can never look like an empty
        # journal. An encrypted volume mounted here beforehand is used as it is. Otherwise the directory stands in.
        install -d -o root -g root -m 0700 "$STATE"
        if ! findmnt --fstab "$STATE" > /dev/null; then printf '%s %s none bind,nofail 0 0\n' "$STATE" "$STATE" >> /etc/fstab; fi
        systemctl daemon-reload
        mount "$STATE"
    fi
    chown duskchess-signer:duskchess-signer "$STATE"
    chmod 0700 "$STATE"
    if [[ $(findmnt -n -o SOURCE --mountpoint "$STATE") == *"[$STATE]" ]]; then
        warn "$STATE is on the system disk and not encrypted at rest. See section 4 of the README for an encrypted volume"
    fi
}

install_release() {
    local next=$APP.next file
    rm -rf -- "$next"
    install -d -m 0755 "$next"
    # Windows archives carry no useful modes or owners.
    cp -R --no-preserve=mode,ownership -- "$BUNDLE/app/." "$next/"
    cp -R --no-preserve=mode,ownership -- "$BUNDLE/web-dist" "$next/web-dist"
    (cd -- "$next" && CI=true pnpm install --prod --frozen-lockfile --ignore-scripts)
    # The services cannot see /root, so nothing may point back into a store there.
    file=$(find "$next" -type l -lname '/*' -print -quit)
    [[ -z $file ]] || die "$file points outside the release"
    chown -R root:root "$next"
    chmod -R u=rwX,go=rX "$next"
    chmod 0755 "$next"/deploy/vps/*.sh
    for file in duskchess-referee-signer duskchess-chain-helper; do
        install -m 0755 "$BUNDLE/linux-amd64/$file" "$WORK/$file"
        "$WORK/$file" --version > /dev/null || die "$file does not run on this machine"
        install -m 0755 "$WORK/$file" "/usr/local/bin/$file"
    done
    # Swap whole directories, so a failed install never leaves half a release. The last one stays for a rollback.
    rm -rf -- "$APP.previous"
    if [[ -d $APP ]]; then mv -T -- "$APP" "$APP.previous"; fi
    mv -T -- "$next" "$APP"
}

as_postgres() { runuser -u postgres -- psql -v ON_ERROR_STOP=1 -qXAt "$@"; }

setup_database() {
    local version password
    systemctl enable --now postgresql
    wait_for 60 runuser -u postgres -- pg_isready -q || die 'PostgreSQL does not answer'
    version=$(as_postgres -c 'SHOW server_version_num')
    (( version >= 170000 && version < 180000 )) || die "the server on the default port is PostgreSQL $version, not 17"

    DATABASE_URL=$(env_get game DATABASE_URL)
    SERVER_SECRET=$(env_get game SERVER_SECRET)
    if [[ -z $DATABASE_URL ]]; then
        password=$(openssl rand -hex 32)
        DATABASE_URL=postgresql://duskchess:$password@127.0.0.1:5432/duskchess
    elif [[ $DATABASE_URL =~ ^postgresql://duskchess:([0-9a-f]{64})@127\.0\.0\.1:5432/duskchess$ ]]; then
        password=${BASH_REMATCH[1]}
    else
        say 'Keeping your own DATABASE_URL. Its role and database are not touched'
        return
    fi
    # Through stdin, so the password never shows up in the process list.
    as_postgres <<EOF
SELECT 'CREATE ROLE duskchess LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE'
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'duskchess') \gexec
ALTER ROLE duskchess PASSWORD '$password';
SELECT 'CREATE DATABASE duskchess OWNER duskchess'
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'duskchess') \gexec
EOF
    # A new secret would orphan the salts and address hashes of an existing or restored database.
    if [[ -z $SERVER_SECRET && $(as_postgres -d duskchess -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'") != 0 ]]; then
        die "the database already has data, but $ETC/game.env has no SERVER_SECRET. Restore the original secret first"
    fi
}

write_env() { # role. Takes NAME=value lines and keeps other settings that are already in the file.
    local file=$ETC/$1.env managed new
    managed=$(cat)
    new=$(mktemp "$ETC/.$1.env.XXXXXX")
    {
        echo '# Written by bootstrap-vps.sh. A repeat keeps the secrets and any settings you add.'
        printf '%s\n' "$managed"
        if [[ -f $file ]]; then
            awk -F= 'NR == FNR { managed[$1]; next } /^[A-Z][A-Z0-9_]*=/ && !($1 in managed)' <(printf '%s\n' "$managed") "$file"
        fi
    } > "$new"
    chown "duskchess-$1:duskchess-$1" "$new"
    chmod 0600 "$new"
    mv -T -- "$new" "$file"
}

write_settings() {
    local signer_token
    ENGINE_TOKEN=$(env_get engine ENGINE_TOKEN)
    ENGINE_TOKEN=${ENGINE_TOKEN:-$(env_get game ENGINE_TOKEN)}
    ENGINE_TOKEN=${ENGINE_TOKEN:-$(openssl rand -hex 32)}
    signer_token=$(env_get signer DUSKCHESS_SIGNER_TOKEN)
    signer_token=${signer_token:-$(env_get game SIGNER_TOKEN)}
    signer_token=${signer_token:-$(openssl rand -hex 32)}
    SERVER_SECRET=${SERVER_SECRET:-$(openssl rand -hex 32)}

    write_env engine <<EOF
HOST=127.0.0.1
PORT=8082
STOCKFISH_BIN=/usr/local/bin/stockfish
ENGINE_TOKEN=$ENGINE_TOKEN
EOF
    write_env signer <<EOF
DUSKCHESS_REFEREE_KEY_FILE=$KEY
DUSKCHESS_SIGNER_TOKEN=$signer_token
ESCROW_CONTRACT_ID=$CONTRACT_ID
NODE_URL=$NODE_URL
EOF
    {
        cat <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=8080
PROXY_TRUST=caddy
PUBLIC_STAKED_LOBBY_ENABLED=false
OUTAGE_MARGIN_BLOCKS=2160
ALLOWED_ORIGINS=https://$DOMAIN
DATABASE_URL=$DATABASE_URL
SERVER_SECRET=$SERVER_SECRET
WEB_DIST=$APP/web-dist
CHAIN_HELPER_BIN=/usr/local/bin/duskchess-chain-helper
ENGINE_URL=http://127.0.0.1:8082
ENGINE_TOKEN=$ENGINE_TOKEN
SIGNER_URL=http://127.0.0.1:8081
SIGNER_TOKEN=$signer_token
NODE_URL=$NODE_URL
ESCROW_CONTRACT_ID=$CONTRACT_ID
ESCROW_DRIVER_PATH=$APP/contracts/chess-escrow/artifacts/chess_escrow_data_driver.wasm
ESCROW_DRIVER_SHA256=$DRIVER_SHA
GAS_RELAYER_ENABLED=$RELAYER
EOF
        if $RELAYER; then echo "DUSKCHESS_GAS_KEY_FILE=$GAS_KEY"; fi
        if [[ -n $GEORGE_ACCOUNT ]]; then echo "GEORGE_ACCOUNTS=$GEORGE_ACCOUNT"; fi
    } | write_env game
    if $RELAYER; then
        chown duskchess-game:duskchess-game "$GAS_KEY"
        chmod 0600 "$GAS_KEY"
    fi

    # Read each file as its own service will, so a mistake shows up now and not at the first game.
    local role dir
    for role in game engine; do
        dir=$APP/services/game-server
        [[ $role == game ]] || dir=$APP/services/stockfish-worker
        (cd -- "$dir" && runuser -u "duskchess-$role" -- /usr/bin/node --env-file="$ETC/$role.env" --input-type=module \
            -e 'const { loadConfig } = await import(`${process.cwd()}/src/config.ts`); loadConfig();') || die "$role.env is not valid"
    done
    say 'engine.env, signer.env and game.env written (0600, one owner each)'
}

setup_caddy() {
    install -m 0644 --backup=simple --suffix=.previous "$APP/deploy/vps/Caddyfile" /etc/caddy/Caddyfile
    install -d -m 0755 /etc/systemd/system/caddy.service.d
    printf '[Service]\nEnvironmentFile=%s/caddy.env\n' "$ETC" > /etc/systemd/system/caddy.service.d/duskchess.conf
    systemctl daemon-reload
    # Fetches the ranges, runs caddy validate and only then replaces caddy.env.
    bash "$APP/deploy/vps/refresh-cloudflare-ips.sh" "$DOMAIN"
}

install_units() {
    install -m 0644 "$APP"/deploy/vps/systemd/duskchess-*.{service,timer} /etc/systemd/system/
    systemctl daemon-reload
    systemctl enable --now duskchess-cf-ips.timer duskchess-backup.timer
    if [[ ! -s $RECIPIENTS ]]; then
        warn "Nightly backups fail until your public age recipient is in $RECIPIENTS. See section 6 of the README"
    fi
}

engine_ok() {
    curl -sf --max-time 20 -o /dev/null -H @<(printf 'Authorization: Bearer %s\n' "$ENGINE_TOKEN") http://127.0.0.1:8082/healthz
}
HEALTH=''
game_ok() {
    HEALTH=$(curl -s --max-time 20 http://127.0.0.1:8080/healthz) &&
        jq -e '.ok and ([.database, .engine, .signer, .node] | all(. == "ok"))' <<< "$HEALTH" > /dev/null 2>&1
}

start_services() {
    local unit
    systemctl enable duskchess-engine caddy
    systemctl restart duskchess-engine caddy
    wait_for 60 engine_ok || die 'the engine does not answer. See: journalctl -u duskchess-engine -n 50'
    say 'The engine answers and Caddy is running'

    if ! $HAS_KEY || ! $HAS_JOURNAL; then
        explain_key
        return
    fi
    for unit in "$KEY" "$JOURNAL" "$JOURNAL.lock"; do
        [[ -e $unit ]] || continue
        chown -h duskchess-signer:duskchess-signer "$unit"
        chmod 0600 "$unit"
    done
    systemctl enable duskchess-signer duskchess-game
    systemctl stop duskchess-game
    systemctl restart duskchess-signer
    systemctl start duskchess-game
    say 'Waiting for the database, engine, signer and node (up to 3 minutes)'
    if ! wait_for 180 game_ok; then
        printf '\n    /healthz: %s\n' "${HEALTH:-no answer}" >&2
        for unit in duskchess-signer duskchess-game; do
            printf '\n    Last lines of %s\n' "$unit" >&2
            # Without the game's routine lines (level 30 is "info").
            journalctl -u "$unit" -n 300 --no-pager -o cat | grep -v '^{"level":30,' | tail -n 8 >&2 || true
        done
        die 'not everything is healthy'
    fi
    curl -sf http://127.0.0.1:8080/healthz | jq -c .
    printf '\nDusk.Chess is running. Open https://%s once its DNS record points here (the certificate can take a minute).\n' "$DOMAIN"
}

explain_key() {
    local server start="chown duskchess-signer: $KEY $JOURNAL && chmod 0600 $KEY $JOURNAL && systemctl enable --now duskchess-signer duskchess-game"
    # The address this SSH session came in on.
    read -r _ _ server _ <<< "${SSH_CONNECTION:-}" || true
    if [[ $server == *:* ]]; then server="[$server]"; fi
    server=root@${server:-<server-ip>}
    printf '\nAlmost done. The engine and Caddy run. The signer and game wait for the referee key and journal.\n'
    if $HAS_KEY; then
        printf '%s is here, but its journal is missing. Do not make a new one. Bring the complete current journal:\n' "$KEY"
    elif $HAS_JOURNAL; then
        printf '%s is here, but its key is missing. Bring the matching key:\n' "$JOURNAL"
    fi
    cat <<EOF
  1. Contract already deployed: stop its old signer, then copy its key and complete current journal here:
     scp <key file> $server:$KEY
     scp <journal file> $server:$JOURNAL
EOF
    if ! $HAS_KEY && ! $HAS_JOURNAL; then
        cat <<EOF
  2. Or, only before deploying a brand-new contract, make the pair once and deploy with the public key it prints:
     duskchess-referee-signer keygen --out $KEY && mv -n $KEY.journal.json $JOURNAL
EOF
    else
        echo '  2. (A new key pair is not an option here. It would not match what is already in place.)'
    fi
    cat <<EOF
  3. Then start both, and check that everything says "ok" after a minute:
     $start
     curl -s http://127.0.0.1:8080/healthz
If the contract ID changes, run this script again with the new one.
EOF
}

summary() {
    local note
    (( ${#WARNINGS[@]} )) || return 0
    printf '\nStill to do\n'
    for note in "${WARNINGS[@]}"; do printf '  ! %s\n' "$note"; done
}

# ---------------------------------------------------------------- run

if ! $DRY_RUN; then
    trap finish EXIT
fi
step 1 'checking this server and the bundle'
check_host
# Absolute from here on. The postgres user cannot enter /root, so work from / instead.
BUNDLE=$(readlink -f -- "$BUNDLE") || die 'the bundle directory does not exist'
cd /
check_bundle
check_state
if $DRY_RUN; then
    print_plan
    summary
    printf '\nDry run finished. Nothing was changed.\n'
    exit 0
fi

exec 9> /run/duskchess-bootstrap.lock
flock -n 9 || die 'another setup is already running'
WORK=$(mktemp -d)

step 2 'installing base packages and the firewall'
install_base
step 3 'installing Node 24, PostgreSQL 17 and Caddy'
install_runtimes
step 4 'installing Stockfish 19'
install_stockfish
step 5 'creating service users and directories'
create_users
step 6 'installing the release'
install_release
step 7 'setting up the database'
setup_database
step 8 'writing settings and secrets'
write_settings
step 9 'configuring Caddy for Cloudflare'
setup_caddy
step 10 'installing services and timers'
install_units
step 11 'starting services'
start_services
summary
