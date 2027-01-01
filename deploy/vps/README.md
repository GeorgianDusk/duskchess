# DuskChess on one VPS

Budget target **€5.99/month** for a Hetzner CX23 (2 vCPU, 4 GB RAM, 40 GB NVMe), plus Cloudflare Free for DNS, WAF and DDoS protection and Cloudflare Pages Free for recovery. Confirm pricing, domain, IPv4, tax and off-host storage costs before ordering. The VPS is a single point of failure. Recovery must remain usable during a complete VPS outage.

## Quick Launch (3 steps)

**Before you start**, order the server with Ubuntu 24.04 and an SSH key. Verify a second key login as root and keep the first connection open. Set up the [provider firewall and edge rules](#3-configure-the-edge) before exposing the service. The release runbook's approvals still apply.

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

`bootstrap-vps.sh` sets up the host and Caddy. Apply the Hetzner and Cloudflare controls in section 3 separately. The initial local firewall allows SSH from anywhere. Restrict it at Hetzner first. For the same restriction on the host, add the `$ADMIN_CIDR` rule below for each approved source, test a new login and then run `sudo ufw delete allow 22/tcp`. Subsequent runs preserve the narrower SSH rules.

The script skips SSH changes with a warning if the root key file is empty, unreadable as a public key or has unsafe ownership or write permissions. It checks `sshd -t`, the effective root settings and public-key access before reloading `ssh.service`. An earlier cloud-init directive can take precedence over `99-duskchess-hardening.conf`. A failed check or reload restores the previous file and stops setup. Inspect `sudo sshd -T` and the earlier drop-ins before retrying. Keep provider console access available. A parseable key alone cannot prove that you hold the corresponding private key.

The kernel drop-in assumes a single symmetric uplink. Review strict IPv4 reverse-path filtering before using a VPN or asymmetric routes. After UFW starts, verify both address families and the effective kernel values. UFW and later system settings can change them.

Use a fresh x86-64 systemd host. Install Node 24 at `/usr/bin/node`, PostgreSQL 17 server and client, Caddy 2.8+ with systemd, UFW, age and util-linux. Build off-host to leave RAM for games. Keep a second SSH session open and verify the admin rule before enabling UFW.

```sh
grep -x 'IPV6=yes' /etc/default/ufw
sudo sshd -t
sudo sshd -T | grep -E '^(passwordauthentication|kbdinteractiveauthentication|pubkeyauthentication|permitrootlogin|maxauthtries|x11forwarding|allowagentforwarding) '
sudo sysctl net.ipv4.tcp_syncookies net.ipv4.conf.{all,default}.rp_filter net.ipv{4,6}.conf.all.accept_redirects net.ipv4.conf.all.send_redirects net.ipv4.icmp_echo_ignore_broadcasts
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

1. Apply the provider settings below. Use a proxied apex A record and a proxied `www` CNAME to the apex. Leave the recovery Pages record independent. Allow Caddy's HTTP-01 challenges through on port 80.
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

The host health commands above are for approved operations. The game health handler can read the chain tip. Use the separate checks below for a release check without chain access. Only Caddy and SSH should be public. Never proxy ports 8081, 8082 or 5432.

### Hetzner Cloud Firewall

Attach one firewall to the CX23 server, covering both address families. Enter the SSH sources first and test a second key login. Review every attached firewall for additional allows. Use these inbound rules and leave outbound rules empty so replies, DNS, ACME and updates work.

| Protocol | Destination port | Source |
|---|---:|---|
| TCP | 22 | Your administrative public IPv4 `/32` and, if used, IPv6 `/128` or reviewed management network. Keep the current SSH source included during rollout. |
| TCP | 80 | All Cloudflare IPv4 and IPv6 prefixes below, for HTTP-01 and redirects |
| TCP | 443 | The same Cloudflare prefixes, for HTTPS and WSS |
| All other unsolicited inbound traffic | All | Implicit deny. No additional allow rule, including UDP 443 or application ports. |

This is an offline reference set. **Compare with the published [IPv4](https://www.cloudflare.com/ips-v4) and [IPv6](https://www.cloudflare.com/ips-v6) feeds before applying.** Use their current contents if different. Repeat for both ports. Split a rule by address family if needed.

```text
173.245.48.0/20
103.21.244.0/22
103.22.200.0/22
103.31.4.0/22
141.101.64.0/18
108.162.192.0/18
190.93.240.0/20
188.114.96.0/20
197.234.240.0/22
198.41.128.0/17
162.158.0.0/15
104.16.0.0/13
104.24.0.0/14
172.64.0.0/13
131.0.72.0/22
2400:cb00::/32
2606:4700::/32
2803:f800::/32
2405:b500::/32
2405:8100::/32
2a06:98c0::/29
2c0f:f248::/32
```

The provider firewall filters direct traffic before it reaches the VPS. Source ranges identify the Cloudflare network shared by many customers. Keep the apex host check, Caddy's peer check and application controls. The weekly refresh updates **Caddy only**. Review the provider lists weekly too. Add new ranges before removing retired ones, reconcile both layers and rerun the comparison below.

### Cloudflare Free settings

This offline template uses four custom rules, one rate limit, two cache rules and two single redirects. Confirm field availability with the zone's expression validator before enabling each rule. Scope the rules to the game host as shown so recovery on `recover.duskchess.com` remains independent.

| Setting | Value and reason |
|---|---|
| DNS, TLS and Network | Orange-cloud apex and `www`. Use **Full (strict)**, minimum TLS **1.2**, TLS 1.3 and WebSockets **on**. Wait for edge certificates for both names. Enable DNSSEC, publish the matching DS record at the registrar and verify delegation. |
| HTTP to HTTPS | Use the scoped redirect below. Leave zone-wide **Always Use HTTPS off** while relying on HTTP-01. A blanket redirect can send a new certificate challenge to an unready strict-TLS origin. Keep port 80 reachable from Cloudflare. Maintain HTTPS on Pages independently. |
| DDoS and managed WAF | Keep automatic DDoS protection and the Free managed ruleset enabled. Review Security Events for false positives. Keep zone-wide Under Attack mode off during normal operation. |
| Bot Fight Mode | **Off.** Its browser challenges can interrupt non-JavaScript previews, unrecognized search or answer engines, API requests and the initial WebSocket handshake. Verified bot coverage varies. A custom WAF Skip rule cannot reliably exempt requests from Free Bot Fight Mode. |
| Browser Integrity Check | **Off** for this configuration. A browser-header heuristic can reject legitimate non-browser readers and API clients. Use the scoped method and Origin checks below. |
| AI Crawl Control | Disable blanket **Block AI bots**, AI Labyrinth and Cloudflare-managed robots content. Set **Allow** for OAI-SearchBot, ChatGPT-User, Claude-SearchBot and PerplexityBot wherever listed. Leave unlisted readers unrestricted on public GET/HEAD. For a discovery-first policy leave training crawlers allowed. If limiting reuse, block only positively identified training-only crawlers individually after reviewing their roles. A vendor-wide block can also remove search or user-requested retrieval. |
| HTML and scripts | Disable Rocket Loader and HTML/script rewrites, including email obfuscation on game pages. Rewriting the inline bootstrap can invalidate the origin's CSP hash. |

Googlebot, Bingbot and answer readers get the same public HTML and files as any visitor. For invite previews, `robots.txt` lets Discordbot, Twitterbot, TelegramBot and Slackbot fetch `/join/`. Other crawlers stay excluded. Invite pages still return `noindex, nofollow`. No JavaScript, cookies, bot classification or special user-agent string is required to fetch the page. Do not grant a global Skip on `cf.client.bot`, a verified category or a claimed name. An exclusion for verified bots alone would leave unclassified preview clients at risk. Keep the API, WebSocket and private routes protected for everyone.

#### Custom WAF rules in order

Choose **Block** for each. Keep the fifth slot free. Do not add a blanket challenge on HTML, discovery files, assets or ACME. An edge block returns a Cloudflare error, usually 403. Unrecognized paths reaching the app return 404.

1. Block requests for hidden files, PHP and unused CMS paths.

```text
(http.host eq "duskchess.com" and not starts_with(http.request.uri.path, "/.well-known/") and (http.request.uri.path contains "/." or ends_with(lower(http.request.uri.path), ".php") or starts_with(lower(http.request.uri.path), "/wp-") or lower(http.request.uri.path) in {"/xmlrpc" "/phpmyadmin" "/cgi-bin"}))
```

2. Accept public reads, the API's actual write methods and WebSocket GET. Reserve `/api/session` for POST so the path-only rate limit counts session requests. Leave Cloudflare's own endpoints alone.

```text
(http.host eq "duskchess.com" and not starts_with(http.request.uri.path, "/cdn-cgi/") and not ((http.request.method in {"GET" "HEAD"} and http.request.uri.path ne "/api/session") or (http.request.method eq "POST" and (http.request.uri.path in {"/api/session" "/api/auth/verify"} or (starts_with(http.request.uri.path, "/api/matches/") and ends_with(http.request.uri.path, "/report")))) or (http.request.method eq "PATCH" and http.request.uri.path eq "/api/profile")))
```

3. Reject writes and socket handshakes missing the game Origin. Ordinary same-origin GET requests can omit it. The origin repeats these checks and validates the session. A supplied Origin alone never authenticates someone.

```text
(http.host eq "duskchess.com" and ((starts_with(http.request.uri.path, "/api/") and http.request.method in {"POST" "PATCH"}) or http.request.uri.path eq "/ws") and not any(http.request.headers["origin"][*] eq "https://duskchess.com"))
```

4. Keep detailed health checks on loopback. Point external uptime monitors at `/` and check for the expected HTML. Omit this rule if an existing monitor requires public health JSON. The origin separately limits health traffic.

```text
(http.host eq "duskchess.com" and http.request.uri.path eq "/healthz")
```

#### Rate limit

Use the single Free rule with expression `(http.request.uri.path eq "/api/session")`, characteristic **IP**, threshold **30 requests per 10 seconds**, action **Block** for **10 seconds**. This path-only expression applies zone-wide, including any other host with that exact path. Pages recovery has no session endpoint. On the apex, rule 2 admits only POST there. Avoid a browser challenge on JSON. The origin independently caps all API requests at 30 per 10 seconds, new sessions at 30 per 10 minutes and upgrades at 30 per minute, counting each IPv4 address or IPv6 /64. These are refillable allowances. An existing cookie can resume without spending a creation token.

#### Cache Rules in order

1. **Bypass cache** for the game host by default, including HTML, recovery, `/api/*`, `/ws`, `/healthz` and ACME.

```text
(http.host eq "duskchess.com")
```

2. **Eligible for cache** only for these GET/HEAD objects. The later matching rule overrides the default. Choose **Use cache-control header if present, bypass cache if not** for Edge TTL and **Respect existing headers** for Browser TTL. Keep the default query-aware key. Never force a positive TTL on 404 or `no-store` responses.

```text
(http.host eq "duskchess.com" and http.request.method in {"GET" "HEAD"} and (starts_with(http.request.uri.path, "/assets/") or http.request.uri.path in {"/robots.txt" "/sitemap.xml" "/llms.txt" "/licences.txt" "/og-card.png" "/og-card.jpg" "/favicon.ico" "/icon.svg"}))
```

The origin sets 3,600 seconds for discovery and licence files, 86,400 for images and one year immutable for fingerprinted assets. Purge changed fixed URLs on release. The JPEG and ICO rules apply only when the build contains those files. The published card is PNG and the icon is SVG.

#### Single Redirects in order

Both use **Dynamic** target `concat("https://duskchess.com", http.request.uri.path)`, status **301** and **Preserve query string** enabled.

1. `(http.host eq "www.duskchess.com")` sends both schemes directly to the apex. Caddy needs only the apex certificate.
2. `(http.host eq "duskchess.com" and not ssl and not starts_with(http.request.uri.path, "/.well-known/acme-challenge/"))` upgrades public HTTP. Caddy handles an active HTTP-01 token before its automatic HTTP redirect. An arbitrary token cannot prove issuance. Check the real issuance and renewal logs.

The Caddy body ceiling is 64 KB. All application HTTP bodies already fit the lower 8 KiB Fastify ceiling. WebSocket frames have a separate 4 KiB cap. Header and body reads time out after 10 and 15 seconds, idle HTTP connections after a minute. Upstream dial and response-header timeouts do not limit the lifetime of an upgraded game.

### Read-only release checks without testnet calls

Run these **after deployment** from the repository root. They request public documents only, execute no page scripts and create no game sessions. Do not request the origin's `/healthz` for this check, even with HEAD. A real WebSocket session, wallet injection and chain health belong to separate acceptance testing.

```sh
node deploy/vps/check-public.mjs --live
curl -sSI 'http://duskchess.com/practice?src=check'
curl -sSI 'https://www.duskchess.com/practice?src=check'
curl -fsSI 'https://duskchess.com/og-card.png'
curl -fsSI 'https://duskchess.com/og-card.png'
```

Expect both redirects to point to `https://duskchess.com/practice?src=check`. The Node check validates public canonical URLs, CSP, JSON-LD, preview tags, MIME types, cache headers, PNG dimensions, recovery and a real 404. With the cache warm at one location look for `CF-Cache-Status: HIT` on the card. A miss does not prove a block. For offline use run `node deploy/vps/check-public.mjs http://127.0.0.1:8080` against a local test server with the built site, direct proxy mode and no chain configuration.

For the origin, save the Hetzner **server** and **firewall** JSON responses as `server.json` and `firewall.json` in a private working directory. Supply the official plain-text feeds and your actual approved management CIDRs. This compares the server address, attached firewall ID and applied status, protocols, ports and exact source sets without contacting the public IP.

```sh
curl -fsS https://www.cloudflare.com/ips-v4 -o ips-v4
curl -fsS https://www.cloudflare.com/ips-v6 -o ips-v6
node deploy/vps/check-firewall.mjs server.json firewall.json ips-v4 ips-v6 "$SERVER_IP" "$ADMIN_CIDR"
```

Inspect the configured rules in the provider dashboards, the effective UFW and SSH settings, Caddy validation and renewal logs, and Security Events for real preview and crawler requests. Confirm real unfurls after clearing cached cards. An ordinary HTTP response cannot prove bot identity, indexing, edge enforcement or protection from every flood. Use the isolated game-server tests for rate limits and admission decisions. Do not generate bursts on production.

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

1. Pause funding, drain games and signing, record authenticated status and chain height, then stop the game followed by the signer. Fence other writers. Run `sudo bash deploy/vps/backup.sh`. It checks both services are inactive, locks the journal, refuses if an uncommitted WAL file (`/var/lib/duskchess-signer/referee.journal.json.pending.json`) exists, and encrypts the PostgreSQL dump and journal under `/var/backups/duskchess`. Ignore incomplete `.partial-*` directories. On failure inspect the cause before resuming.

**Signer WAL recovery & migration note:** Before any signature is generated, `duskchess-referee-signer` persists an HMAC-authenticated write-ahead file next to the journal (`referee.journal.json.pending.json`). On normal startup or during signer-authenticated `/v1/status` and signing calls, the daemon reconciles any valid pending file automatically; if `backup.sh` refuses a backup or before migrating/downgrading the signer volume, reconcile offline as `duskchess-signer` with the explicit production journal path (the CLI defaults to `referee.key.journal.json`, not `referee.journal.json`):

```sh
sudo -u duskchess-signer env DUSKCHESS_REFEREE_KEY_FILE=/var/lib/duskchess-signer/referee.key \
  /usr/local/bin/duskchess-referee-signer recover \
  --journal /var/lib/duskchess-signer/referee.journal.json \
  --contract-id "$ESCROW_CONTRACT_ID"
```

Verify ownership (`duskchess-signer:duskchess-signer`, mode `0600`) and confirm `referee.journal.json.pending.json` is absent before copying or backing up the journal. When migrating a live host, check for and reconcile any `.pending.json` sibling before transferring `referee.key` and `referee.journal.json`.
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
