# DuskChess on one VPS

Budget target **€5.99/month** for a Hetzner CX23 (2 vCPU, 4 GB RAM, 40 GB NVMe), plus Cloudflare Free for DNS, WAF and DDoS protection and Cloudflare Pages Free for recovery. Confirm pricing, domain, IPv4, tax and off-host storage costs before ordering. The VPS is a single point of failure. Recovery must remain usable during a complete VPS outage.

## Quick Launch (3 steps)

**Before you start:** order the server with Ubuntu 24.04 and your SSH key. In Cloudflare, add a proxied A record from the game domain to its IP address and set SSL/TLS to **Full (strict)**. The release runbook's approvals still apply.

**1. Pack and upload.** In PowerShell, from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File deploy\vps\package-upload.ps1 -ServerIp <server-ip> -Domain duskchess.com -ContractId <64-hex>
```

It needs `web-dist\` and `linux-amd64\` in `..\duskchess-release-staging`. Build `web-dist` with `VITE_ESCROW_CONTRACT_ID` set to the same contract ID, or `$DUSK` play stays off in the browser. The script warns you if it is missing. Leave out `-ServerIp` to build the bundle without uploading it.

**2. Set up the server.** Run the `ssh` command that step 1 prints. It runs [bootstrap-vps.sh](bootstrap-vps.sh), which does all of sections 1 to 3 below and then prints how to place the referee key and its journal. It never creates either one. Once they are in place and the services are started, `curl -s http://127.0.0.1:8080/healthz` on the server must show `"ok":true`. Then open the site.

**3. Publish recovery.** In Cloudflare, create a separate **Pages** project with **Direct Upload** and drag the `cloudflare-pages-recover` folder from the staging directory onto it. Section 5 has the checks to make first.

Useful to know:

- Add `--dry-run` to the setup command to check the bundle and see the plan without changing anything.
- Add `--george-account <pubkey>` to reserve the George name on `/profile`.
- Run the same command again after a failure, or with a new bundle to upgrade. It keeps every secret, the database, the key and the journal, and moves the last release to `/opt/duskchess.previous`. It restarts the services, so drain games first.
- The gas relayer turns on only if its separate key is in `/etc/duskchess/gas.key`. Cap that account at 5 test-DUSK.
- Copy `/etc/duskchess/game.env` somewhere safe and off the server. Its `SERVER_SECRET` can't be replaced.
- **Two things stay open until you do them.** The signer's directory is on the system disk and not encrypted (section 4), and nightly backups fail until you add an age recipient (section 6).

## Full runbook

Follow the [release runbook](../README.md) and its approval rules. These are templates. Use one game instance and at most one signer. Public staked matchmaking stays disabled. Start with casual play.

## 1. Prepare Linux and PostgreSQL

`bootstrap-vps.sh` does sections 1 to 3. They explain the setup and let you do or repair any part by hand. The script allows SSH from anywhere. To restrict it, add the `$ADMIN_CIDR` rule below, then run `sudo ufw delete allow 22/tcp`. Running the script again keeps your rule.

Use a fresh x86-64 systemd host. Install Node 24 at `/usr/bin/node`, PostgreSQL 17 server and client, Caddy 2.8+ with systemd, UFW, age and util-linux. Build off-host to leave RAM for games. Keep a second SSH session open and verify the admin rule before enabling UFW.

```sh
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow from "$ADMIN_CIDR" to any port 22 proto tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status verbose
for role in game signer engine; do
  sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "duskchess-$role"
done
sudo install -d -o root -g root -m 0751 /etc/duskchess
sudo -u postgres createuser --pwprompt --no-superuser --no-createdb --no-createrole duskchess
sudo -u postgres createdb -O duskchess duskchess
```

Set `ADMIN_CIDR` to your SSH source first. Apply equivalent IPv6 and provider firewall rules. Keep PostgreSQL on localhost with SCRAM authentication for the game role. Preserve local peer access for the postgres administrator. Only the game runs migrations. Monitor free space and leave memory for PostgreSQL, Caddy and Linux.

## 2. Stage one release

On a compatible Linux builder with Rust 1.94 and pnpm 11.7.0, use a clean, secret-free checkout. For approved private stakes, export `VITE_ESCROW_CONTRACT_ID` as the approved 64 lowercase hex characters before building. Leave it unset for casual play.

```sh
pnpm install --frozen-lockfile
node deploy/scripts/check-release-gates.mjs
pnpm --filter @duskchess/web run build
cargo build --locked --release --manifest-path crates/chain-helper/Cargo.toml
cargo build --locked --release --manifest-path crates/referee-signer/Cargo.toml
```

Install the two release binaries from the respective `target/release` directories in `/usr/local/bin`. Install the pinned Stockfish 19 binary there as `stockfish` using the [archive checksum and licence steps](../stockfish-worker/Dockerfile). Verify `printf 'uci\nquit\n' | stockfish | grep -Fx uciok`. Copy the workspace to `/opt/duskchess`, preserving relative paths, pnpm symlinks, service sources, migrations, packages, dependencies and contract artifacts, and the web build (`apps/web/dist`) to `/opt/duskchess/web-dist`. Exclude Git metadata, build caches and local secrets. Keep code and binaries root-owned and read-only to the service users.

On the VPS, from `/opt/duskchess`, install templates **once**. Preserve live environment files on upgrades.

```sh
sudo install -m 0644 deploy/vps/systemd/duskchess-* /etc/systemd/system/
for role in game engine signer; do
  sudo install -m 0600 -o "duskchess-$role" -g "duskchess-$role" "deploy/vps/env/$role.env.example" "/etc/duskchess/$role.env"
done
sudo systemd-analyze verify /etc/systemd/system/duskchess-*.service
sudo systemctl daemon-reload
```

Edit `game.env` with the database URL, the exact HTTPS origin and a stable random `SERVER_SECRET` of at least 32 characters. Back up this secret separately. Keep the six escrow settings commented for casual play. The game unit pins `PROXY_TRUST=caddy`, `PUBLIC_STAKED_LOBBY_ENABLED=false` and the 2160-block outage margin. The engine receives its address, its own access token and tuning only. Its 80% CPU quota limits Stockfish and its worker together to 0.8 of one vCPU.

## 3. Configure the edge

1. Set a proxied Cloudflare DNS record for the game domain, enable WebSockets and Full (strict) TLS. Disable caching for dynamic traffic including `/api/*`, `/ws` and `/healthz`. Allow HTTP-01 challenges through on port 80. Avoid redirects or challenges on `/.well-known/acme-challenge/*`.
2. Install [Caddyfile](Caddyfile) at `/etc/caddy/Caddyfile`. Its settings are in `/etc/duskchess/caddy.env`: `GAME_DOMAIN` and, as `CLOUDFLARE_CIDRS`, the current [Cloudflare IPv4 and IPv6 prefixes](https://www.cloudflare.com/ips/). `refresh-cloudflare-ips.sh` in step 3 writes both, and `duskchess-cf-ips.timer` refreshes the ranges weekly. It keeps the old ones if the answer is short, malformed or refused by `caddy validate`. It reloads Caddy only on a change, because a reload drops open sockets. Never trust all addresses. Caddy rejects other peers, derives the client IP from `CF-Connecting-IP`, and overwrites `X-Forwarded-For` for the loopback backend.
3. Run `sudo systemctl edit caddy` and add the following drop-in.

```ini
[Service]
EnvironmentFile=/etc/duskchess/caddy.env
```

```sh
sudo bash deploy/vps/refresh-cloudflare-ips.sh chess.example.org   # your real hostname
sudo caddy validate --config /etc/caddy/Caddyfile --envfile /etc/duskchess/caddy.env
sudo systemctl daemon-reload
sudo systemctl enable --now duskchess-engine duskchess-game duskchess-cf-ips.timer
sudo systemctl enable caddy
sudo systemctl restart caddy
sudo ss -lntp
# The engine wants its token if engine.env sets one.
sudo sed -n 's/^ENGINE_TOKEN=/Authorization: Bearer /p' /etc/duskchess/engine.env | curl -fsS -H @- http://127.0.0.1:8082/healthz
curl -fsS http://127.0.0.1:8080/healthz
```

Check the health JSON, HTTPS certificate, HTTP redirect and a real `/ws` session. Verify two clients get distinct IP-based limits and that supplied forwarding headers cannot override them. Only Caddy and SSH should be public. Never proxy ports 8081, 8082 or 5432.

## 4. Enable private stakes only after approval

1. Drain and stop the game. Mount a dedicated encrypted filesystem (for example LUKS2, unlocked before service startup) at `/var/lib/duskchess-signer`. Verify its backing device and mount with `lsblk -f` and `findmnt`. Give the mounted directory to `duskchess-signer:duskchess-signer` with mode `0700`. The unit checks the mount and a nonempty file. The operator verifies encryption. If nothing is mounted there, `bootstrap-vps.sh` mounts the directory onto itself with an `/etc/fstab` line. That satisfies the check **without encrypting anything**. To move to an encrypted volume later, stop the game and signer, copy the directory's contents across, replace that line with the volume's and mount it.
2. For an existing contract, securely transfer its **matching key and complete current journal**, after fencing the previous signer. Only for a brand-new contract, generate the pair once offline using `duskchess-referee-signer keygen --out <new-private-path>`. It prints the public key to deploy with and names the journal `<new-private-path>.journal.json`. Install the key as `/var/lib/duskchess-signer/referee.key` (signer, `0600`) and the journal as `/var/lib/duskchess-signer/referee.journal.json` (signer, `0600`). The signer needs sibling lock and rename access. Never bootstrap a missing journal at startup.
3. Fill `signer.env` and all six private game settings. Match node URL, contract ID and signing token. Copy the driver SHA-256 from the release manifest. Check chain 2, referee public key, timing and both approved DC-15 caps against `get_status()`. The default `0 / 0` is uncapped. Use a separate status-only token for monitoring. Keep the optional gas relayer off until a separate game-only key is approved.
4. Start `sudo systemctl enable --now duskchess-signer`. Confirm authenticated `GET http://127.0.0.1:8081/v1/status` with the status token, expected journal entries and a current tip. Start the game with `sudo systemctl start duskchess-game`. Recheck health, listener addresses, queue age, gas and deadlines. Drain before each upgrade and keep the latest journal across rollbacks.

## 5. Publish independent recovery with separate approval

From the approved private-stakes web build, create a fresh static directory on the builder. Both pinned drivers must match their respective manifests.

```sh
recovery=$(mktemp -d)
cp -R apps/web/dist/{recover.html,assets,drivers,icon.svg,licences.txt} "$recovery/"
cmp "$recovery/drivers/chess_escrow_p0_driver.wasm" contracts/chess-escrow/artifacts/deployed/phase0/chess_escrow_p0_driver.wasm
cmp "$recovery/drivers/chess_escrow_p1_driver.wasm" contracts/chess-escrow/artifacts/chess_escrow_data_driver.wasm
(cd "$recovery" && zip -qr recovery.zip recover.html assets drivers icon.svg licences.txt && sha256sum recovery.zip > recovery.zip.sha256)
```

Create a separate Cloudflare Pages Free project using Direct Upload. Upload only that directory. Use its independent `pages.dev` URL and publish links to `/recover.html`, the ZIP and checksum. Confirm both contracts, WASM MIME type, wallet access and recovery reads against the approved node with the entire game domain blocked. Repeat monthly and after any registry change. Keep a verified offline copy.

## 6. Back up and practise restoring

For private stakes, install only public age recipients in `/etc/duskchess/backup-recipients.txt`. Keep the decryption identity, referee key and stable game secrets separately off-host. Schedule approved maintenance windows and back up before releases. Casual-only deployments need the database and stable game secrets only.

`duskchess-backup.timer` runs [nightly-backup.sh](nightly-backup.sh) at 03:30 UTC. It stops the game and then the signer for a few seconds, calls `backup.sh` and restarts what was running. It does not drain games, funding or signing first, so take the backup before a release by hand as described below. Until `backup-recipients.txt` exists it fails without interrupting anything, and `systemctl --failed` shows it. It never copies anything off the server and never deletes old snapshots. Both stay your job.

1. Pause funding, drain games and signing, record authenticated status and chain height, then stop the game followed by the signer. Fence other writers. Run `sudo bash deploy/vps/backup.sh`. It checks both services are inactive, locks the journal and encrypts the PostgreSQL dump and journal under `/var/backups/duskchess`. Ignore incomplete `.partial-*` directories. On failure inspect the cause before resuming.
2. Copy the completed timestamped directory off-host, preserve its checksums in an authenticated backup store and verify them there. Start only the original signer, verify its status, then start the game. Confirm jobs resume.
3. Drill on a disconnected replacement with PostgreSQL 17, the same database role, an empty `duskchess_restore` database owned by that role and a private encrypted working directory. From a verified copy of the snapshot run the following in Bash with `AGE_IDENTITY` pointing at the offline identity.

```sh
set -euo pipefail
umask 077
sha256sum --check SHA256SUMS
age -d -i "$AGE_IDENTITY" -o referee.journal.json referee.journal.json.age
sha256sum --check JOURNAL.sha256
age -d -i "$AGE_IDENTITY" duskchess.dump.age |
  sudo -u postgres pg_restore --exit-on-error --single-transaction --no-owner --no-acl --role=duskchess --dbname=duskchess_restore
```

4. Keep the replacement signer stopped. Compare every decision with `settlement_jobs`, `escrow_bindings`, transcripts and verified final chain evidence, including activity after the snapshot. Check contract, match, domain, game hash, outcome and signature. Counts alone cannot prove equivalence. If history is uncertain, retire the key and allow expiry and permissionless claims. For a real cutover, fence the original host, restore the reconciled journal and permissions, point the game at the restored database and repeat the single-signer startup checks.
