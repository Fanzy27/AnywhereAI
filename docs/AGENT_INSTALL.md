# AnywhereAI — Automated Installation Guide for AI Agents

> **Audience**: External AI coding & ops agents (**Claude Code**, **OpenAI Codex**, **Cursor**, **Antigravity**, **CodeBuddy**, etc.) invoked when a user hands you this GitHub repository URL and says *"install and configure AnywhereAI for me"*.
>
> **Architecture (Read First — Do Not Confuse Server and Client)**:
> - **Server (`anywhereai-core` + `anywhereai-chief`)**: Runs 24/7 with Chief, Project Bots, external source monitoring, scheduled digests, and the synced Markdown vault. **Recommended to install on an always-on Linux server** so everything keeps working when laptops sleep.
> - **Desktop Client (`macOS` / `Windows` / `Linux`)**: Serves two roles in one app — **the user's frontend UI** and **the local node that connects work agents installed on that computer** (**Claude Code**, **OpenAI Codex**, **Cursor**, **Antigravity**, **DeepSeek Harness (DSH)**, **CodeBuddy**; other ACP CLI agents are theoretically compatible though not individually tested). Users install the desktop client on every computer where they want agents to run, pointing all of them at the same Server. *(It also includes a full standalone Local Edition for single-machine use without an external server.)*
> - **Mobile Client (`iOS` / `Android`)**: Official mobile app paired to the same Server for briefings, reviewing deliverables in Inbox, approvals, and chat.
>
> **Golden Rules**:
> 1. **ALWAYS confirm the deployment mode with the user BEFORE downloading, installing, or modifying anything.**
> 2. **Prefer prebuilt GitHub Releases** — do NOT compile from source unless the user explicitly asks for a developer build or no release artifact exists yet for their platform.
> 3. **NEVER ask the user to paste SSH passwords, passphrases, or raw private key text into chat.**

---

## Phase 0 — Mandatory User Confirmation (Do Not Skip)

Before taking any action, scan the local machine read-only (`uname -sm`, check `~/.ssh/config` aliases and `~/.ssh/` key filenames — **never** read private key contents), then ask the user **one concise question**:

> **How would you like to install AnywhereAI?**
> 1. **Remote 24/7 Server + Client (Recommended)** — Installs the 24/7 Server (`Core + Chief + Markdown Vault + automatic HTTPS`) on your Linux server so monitoring and orchestration stay online even when your laptop is closed, then installs and pairs the Desktop Client on this computer (your UI + the bridge that connects your local work agents) and prints the QR/code for your phone.
> 2. **Local Edition (Single-Machine Standalone)** — Installs only the Desktop Client and runs the complete server locally on this computer with zero external cloud server. *(Note: this is a full local edition, not a trial, but it has no multi-device sync by default — self-configure Tailscale / Cloudflare Tunnel / reverse proxy if needed — and pauses when this computer sleeps or shuts down.)*

If the user chooses **Option 2 (Remote 24/7 Server)**, confirm these minimal non-secret details in one follow-up:
- **Target Linux server**: Offer any host aliases already found in `~/.ssh/config`, or ask for `<user>@<ip>` (and SSH port if not `22`, plus local `.pem` / `~/.ssh/id_*` key path).
  - *If the user only has an SSH password and no key yet*: Do NOT ask for the password in chat. Instead give them the single command to run in their own local terminal: `ssh-copy-id -i ~/.ssh/id_ed25519.pub <user>@<ip>` (or guide them to use the AnywhereAI Desktop App's built-in **Let AI Assistant set it up** button, which collects passwords via a native zero-LLM secure card).
- **Access & HTTPS mode** (phone access requires valid HTTPS):
  - **Have a custom domain?** → `--domain <domain>` (Caddy automatic Let's Encrypt HTTPS).
  - **Port 80 is already occupied by an existing Nginx / reverse proxy?** → `--behind-nginx [--public-url <url>]` (skips Caddy, keeps Core on `127.0.0.1:<port>`, and generates a ready-to-use reverse-proxy snippet at `/etc/anywhereai/nginx-anywhereai.conf`; `install-server.sh` also auto-detects non-Caddy port-80 owners and avoids disturbing existing sites).
  - **No domain, public IP with ports 80/443 reachable (most overseas VPS)?** → **Default** (zero extra flags! `install-server.sh` automatically issues a publicly trusted **Let's Encrypt `shortlived` IP HTTPS certificate** renewed every 6 hours — works directly on iOS, Android, and desktop with zero VPN/Tailscale!).
  - **Corporate intranet / private-network host (or Docker/dev container)?** → `--intranet --advertise-host <reachable-host> [--port <allowed-port>]` (also auto-detected when no public IP is present). Listens directly over intranet HTTP/WebSocket on `0.0.0.0:<port>` with **no SSH `-L/-D/-R` port forwarding and no VPN/Tailscale tunnels** to stay compliant with intranet security policies; if systemd is absent, `install-server.sh` automatically uses its lightweight supervisor (`/opt/anywhereai/bin/anywhereai-ctl`). Always inform the user after installation about container restart behavior, management commands, and that mobile apps require trusted HTTPS.
  - **Personal host behind NAT or mainland China VPS without ICP filing (ports 80/443 blocked)?** → `--tunnel tailscale` (zero-port-forwarding HTTPS at `https://<host>.ts.net`). *(Do NOT enable tunnels/VPN on restricted corporate intranets.)*
- **Network region**: If the server or local computer is in mainland China and GitHub is slow, append `--mirror https://ghfast.top/` (the installer also auto-falls back automatically).

---

## Phase 1 — Path A: Full Local Mode (All-in-One)

1. **Detect local OS and CPU architecture**:
   ```bash
   uname -sm
   ```
2. **Download and install the prebuilt Desktop App** from `https://github.com/Fanzy27/AnywhereAI/releases/latest`:
   - **macOS Apple Silicon (`arm64`)**: `AnywhereAI-mac-arm64.dmg`
   - **macOS Intel (`x86_64`)**: `AnywhereAI-mac-x64.dmg`
   - **Windows (`x64`)**: `AnywhereAI-win-x64.exe`
   - **Linux (`x64`)**: `AnywhereAI-linux-x64.AppImage` or `AnywhereAI-linux-x64.deb`

   Example automated macOS install (with mirror fallback if needed):
   ```bash
   ARCH=$([ "$(uname -m)" = "arm64" ] && echo "arm64" || echo "x64")
   URL="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-${ARCH}.dmg"
   curl -fsSL "$URL" -o /tmp/AnywhereAI.dmg || curl -fsSL "https://ghfast.top/${URL}" -o /tmp/AnywhereAI.dmg
   MOUNT=$(hdiutil attach /tmp/AnywhereAI.dmg -nobrowse | awk '/\/Volumes\// {for (i=3;i<=NF;i++) printf "%s%s",$i,(i<NF?" ":""); print ""}' | tail -n 1)
   rm -rf /Applications/AnywhereAI.app
   cp -R "${MOUNT}/AnywhereAI.app" /Applications/AnywhereAI.app
   hdiutil detach "$MOUNT" -quiet
   rm -f /tmp/AnywhereAI.dmg
   open /Applications/AnywhereAI.app
   ```
   *(If macOS Gatekeeper warns that the unsigned app cannot be verified, tell the user to run `xattr -cr /Applications/AnywhereAI.app` or Right-click → Open.)*
3. **Complete setup in app**:
   - Tell the user: In the opened **AnywhereAI** window, click **Use Local Edition** and **Start Local Edition** (or click **Let AI Assistant configure Local Edition** if they want to customize storage folders).
   - Once started, prompt them to configure a Model API (DeepSeek / OpenAI / Anthropic / custom gateway) or connect already-installed local work agents (**Claude Code**, **OpenAI Codex**, **Cursor**, **Antigravity**, **DeepSeek Harness**, **CodeBuddy**, or another ACP CLI agent).

> **Fallback (if no GitHub Release binary is published yet)**: Clone the repo, verify `node -v` is `>= 24.9`, run `npm ci && npm run build && (cd agents && npm run build) && (cd web && npm ci && npm run build) && (cd desktop && npm ci && npm run start)`.

---

## Phase 2 — Path B: Remote 24/7 Linux Server + Client

### Step 2.1 — Read-only SSH Preflight Probe

Run this strictly read-only check before modifying anything on the server:

```bash
ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 <target> \
  'echo "OS=$(uname -s) ARCH=$(uname -m)"; free -m | awk "/Mem:/{print \"RAM_MB=\"\$2}"; df -m / | awk "NR==2{print \"DISK_FREE_MB=\"\$4}"; command -v curl tar >/dev/null && echo "DEPS=ok" || echo "DEPS=missing"; (command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system && echo "INIT=systemd" || echo "INIT=supervisor"); (test -f /.dockerenv && echo "CONTAINER=docker" || echo "CONTAINER=none"); echo "LOCAL_IPS=$(hostname -I 2>/dev/null || true)"; test -e /opt/anywhereai/current && echo "EXISTING=1" || echo "EXISTING=0"; [ "$(id -u)" = 0 ] && echo "PRIV=root" || (sudo -n true 2>/dev/null && echo "PRIV=sudo_nopass" || echo "PRIV=sudo_needs_pass")'
```

Verify:
- `OS=Linux`, `ARCH` is `x86_64` or `aarch64`
- Recommended `RAM_MB >= 1024`, `DISK_FREE_MB >= 1536`
- `curl` and `tar` present; root or passwordless `sudo` available (if `sudo` requires a password, ask the user to run the installer command directly in their terminal or configure key+sudo).
- **Non-systemd containers** (`INIT=supervisor` / `CONTAINER=docker`): fully supported! `install-server.sh` automatically manages services via `/opt/anywhereai/bin/anywhereai-ctl` instead of `systemd`.

### Step 2.2 — Explicit Change Confirmation

List the exact planned changes clearly and wait for the user's explicit confirmation:
- Install/upgrade unified AnywhereAI server bundle (`Core + Web + 7x24 Chief + embedded Postgres`) to `/opt/anywhereai` (preserves `/var/lib/anywhereai/data` if upgrading)
- Set up `anywhereai-core` and `anywhereai-chief` via `systemd` (or lightweight background supervisor `/opt/anywhereai/bin/anywhereai-ctl` in container/non-systemd environments)
- Configure networking: HTTPS (`--domain <domain>`, automatic public IP Let's Encrypt `shortlived` HTTPS + 6h renewal, or `--tunnel tailscale` on personal hosts) OR direct intranet HTTP (`--intranet --port <port> --advertise-host <host>`, zero SSH tunnels/VPN)

### Step 2.3 — One-Line Prebuilt Server Install

Run over SSH (zero `git clone`, zero `npm ci`, zero compilation on the host; uses POSIX `set -eu` so `/bin/sh` login shells also work):

```bash
# Default (auto-selects linux-x64/arm64 bundle, systemd vs supervisor, and public-IP HTTPS or intranet HTTP):
ssh <target> 'set -eu; U="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh"; (curl -fsSL --connect-timeout 10 --max-time 30 "$U" -o /tmp/aa-install.sh || curl -fsSL --connect-timeout 10 --max-time 30 "https://ghfast.top/$U" -o /tmp/aa-install.sh) && sudo -n bash /tmp/aa-install.sh --print-json'
```

Optional flags to append to `install-server.sh`:
- Custom domain HTTPS: `--domain hub.example.com --email you@example.com`
- Behind an existing Nginx / reverse proxy on port 80 (skips Caddy, writes `/etc/anywhereai/nginx-anywhereai.conf`): `--behind-nginx [--public-url http://<ip-or-domain>]`
- Corporate intranet / private-network direct HTTP (no SSH `-L`, no VPN): `--intranet --advertise-host <reachable-host> --port 8787`
- Personal NAT / mainland China VPS without 80/443: `--tunnel tailscale` (or `--tunnel cloudflare --public-url https://...` with `CLOUDFLARE_TUNNEL_TOKEN`)
- Explicit China download mirror: `--mirror https://ghfast.top/`
- Skip headless Chromium installation (installed by default for Chief's `browser_task`; only skip on minimal/air-gapped hosts): `--without-browser`

Parse the final JSON line from stdout:
```json
{
  "ok": true,
  "url": "https://203.0.113.10",
  "deviceCode": "XXXX-YYYY",
  "clientCode": "AAAA-BBBB",
  "deepLink": "anywhereai://connect?url=https%3A%2F%2F203.0.113.10&code=XXXX-YYYY",
  "tlsMode": "ip-https",
  "chiefInstalled": true,
  "chiefStatus": "awaiting_model",
  "browserReady": true
}
```

### Step 2.4 — Mandatory Core + Chief Health Verification (Do NOT Skip)

**Never declare a server installation successful just because `/healthz` responds `200 OK`!** You MUST verify BOTH `anywhereai-core` AND `anywhereai-chief` (the built-in 24/7 Chief Super Agent):

```bash
# systemd hosts:
ssh <target> 'systemctl is-active anywhereai-core anywhereai-chief && sudo test -s /var/lib/anywhereai-chief/node/device-token.json && sudo cat /var/lib/anywhereai-chief/node/status.json'
# container / non-systemd hosts:
# ssh <target> '/opt/anywhereai/bin/anywhereai-ctl status && sudo test -s /var/lib/anywhereai-chief/node/device-token.json && sudo cat /var/lib/anywhereai-chief/node/status.json'

curl -fsS "<url>/healthz"
# Expect: {"ok":true}
# Expect status.json "state" to be "awaiting_model" (paired & waiting for Model API) or "online" — NEVER "error".
```

> If `tlsMode` is `"http-local-only"` (check `tlsError` in the JSON output — usually TCP 80/443 blocked by cloud security group/host firewall, or private IP):
> - **NEVER silently work around this with an `ssh -L 8787:127.0.0.1:8787` tunnel and connect the desktop/mobile to `http://127.0.0.1:8787`!** Loopback `127.0.0.1` URLs break mobile QR codes and connection codes because phones cannot reach `127.0.0.1`.
> - On a public VPS with ports 80/443 available: check host firewall (`ufw`/`firewalld`), ask the user to allow inbound TCP `80` and `443` in their cloud security group, and re-run `install-server.sh` (omit `--no-tls`; pass `--public-ip <ip>` if outbound IP detection timed out) to obtain the automatic **Let's Encrypt `shortlived` IP HTTPS certificate** (`https://<ip>`).
> - If port 80 is already occupied by Nginx on a public-IP no-domain server: configure Nginx `/.well-known/acme-challenge/` + `acme.sh --issue --server letsencrypt --cert-profile shortlived --days 3 -d <ip>` and `listen 443 ssl` (plain HTTP breaks iOS/Android apps).
> - On a mainland China VPS (no ICP filing) or home NAT machine where 80/443 cannot be opened: re-run with `--tunnel tailscale` so both desktop and phone get valid HTTPS (`https://<host>.ts.net`).

### Step 2.5 — Install Desktop Client, Trigger 1-Click Pairing & Confirm Chief Comes Online

1. Install the local Desktop App using the exact commands in **Phase 1** (skip if already installed).
2. Trigger the 1-click desktop deep link returned in JSON (macOS: `open "<deepLink>"`, Linux: `xdg-open "<deepLink>"`, Windows: `start "" "<deepLink>"`) — the AnywhereAI Desktop App opens with the connection code prefilled!
3. Also present both codes cleanly to the user:
   - **Desktop connection code**: `<url>|<deviceCode>`
   - **Mobile connection code**: `<url>|<clientCode>`
   - **Mobile setup**: Install the official **Android** (`.apk` from GitHub Releases) or **iOS** (TestFlight / official build) app, then scan the QR code or paste the mobile connection code.
4. **Verify Chief activates in the client**:
   - Once connected in the Desktop App, saving a **Model API** in **Settings → Agents** (or during onboarding) encrypt-syncs it to the remote 24/7 **Chief (Super Agent)** via `PUT /api/v1/server/chief-model` — no manual `/etc/anywhereai/chief.env` editing is needed.
   - If the user only connected local CLIs (`Claude Code` / `Codex`) without configuring a Model API, explicitly tell them Chief remains in `awaiting_model` standby until one Model API is saved in Desktop.
   - Verify **Anywhere (总管)** appears in the top-left Agent list (and `GET /api/v1/server/chief-model` returns `200` with `configured: true, chiefOnline: true`).
   - Remind the user they can run **`sudo anywhereai-code`** (`desktop|mobile|both|token`) on the server anytime to mint fresh connection codes or a long-lived client token (never prints `AA_ADMIN_TOKEN`).

---

## Phase 2.6 — Upgrading an Existing Installation (Server & Client Installers)

When the user asks you to **upgrade/update** AnywhereAI, follow this order: **upgrade the 24/7 Server first, then upgrade local/mobile client installers**. Re-pairing is **NOT** needed — all data, vaults, and device tokens are preserved in place.

### Step U1 — Inspect Current Server Flags Before Upgrading (Read-Only)

Always inspect existing server configuration first so you pass the matching network/TLS flags:
```bash
ssh <target> 'sudo grep -E "^(AA_HOST|AA_PORT|AA_PUBLIC_URL|AA_ADVERTISE_URL)=" /etc/anywhereai/core.env 2>/dev/null || true; cat /opt/anywhereai/current/RELEASE_MANIFEST.json 2>/dev/null || true'
```
- If `AA_PUBLIC_URL` uses a custom domain (`https://hub.example.com`), pass `--domain hub.example.com` (or `--behind-nginx --domain hub.example.com` if Nginx owns port 80).
- If `AA_PUBLIC_URL` ends with `.ts.net`, pass `--tunnel tailscale`.
- If `/etc/anywhereai/nginx-anywhereai.conf` exists or Nginx owns port 80, pass `--behind-nginx --public-url <AA_PUBLIC_URL or AA_ADVERTISE_URL>`.
- If `AA_HOST=0.0.0.0` with an `http://` `AA_ADVERTISE_URL`, pass `--intranet --advertise-host <host> --port <port>`.
- If `AA_PUBLIC_URL` is a public IP (`https://<ip>`), no extra TLS flag is needed (default).

### Step U2 — Confirm & Run In-Place Server Upgrade

Briefly list the planned changes (`/opt/anywhereai/current` updated to latest release, DB migrations run automatically, `/var/lib/anywhereai/data` & `/etc/anywhereai/*.env` preserved, `anywhereai-core` & `anywhereai-chief` restarted) and get user confirmation, then run:

```bash
# Public / mirror upgrade (pass matching flags from Step U1):
ssh <target> 'set -eu; U="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh"; (curl -fsSL --connect-timeout 10 --max-time 30 "$U" -o /tmp/aa-install.sh || curl -fsSL --connect-timeout 10 --max-time 30 "https://ghfast.top/$U" -o /tmp/aa-install.sh) && sudo -n bash /tmp/aa-install.sh [original-flags] --print-json'

# Private repo / offline fallback: download locally via `gh release download` -> `scp` to `/tmp/` ->
# ssh <target> 'sudo -n bash /tmp/install-server.sh --bundle /tmp/anywhereai-server-linux-<x64|arm64>.tar.gz [original-flags] --print-json'
```

Then run **Step 2.4** mandatory verification (`anywhereai-core` + `anywhereai-chief` active, `/var/lib/anywhereai-chief/node/device-token.json` present, `status.json` is `online` or `awaiting_model`, and `GET /api/v1/server/chief-model` returns HTTP `200`).

### Step U3 — Upgrade Client Installers (Zero Data / Pairing Loss)

- **macOS (`.dmg`)**: Quit the app (`osascript -e 'quit app "AnywhereAI"'`), download the latest `AnywhereAI-mac-<arm64|x64>.dmg`, replace `/Applications/AnywhereAI.app`, detach DMG, and relaunch (`open /Applications/AnywhereAI.app`). Local settings, pairings, and Local Edition data stay intact.
- **Windows (`.exe`)**: Ask the user to quit AnywhereAI (including tray icon) and run the latest `AnywhereAI-win-x64.exe` to overwrite in place.
- **Linux Desktop**: Download latest `AnywhereAI-linux-x64.deb` (`sudo apt install -y /tmp/AnywhereAI.deb`) or replace the `.AppImage` file after quitting the app.
- **Android / iOS / Web**:
  - **Android**: Install latest `AnywhereAI-android.apk` directly over the existing app.
  - **iOS**: Tap **Update** in **TestFlight**.
  - **Web / PWA**: Automatically updated with the Server; hard-refresh the page.

> If upgrading from `v0.1.0` where Chief was missing, verify after updating that **Settings → Server** shows **24/7 Chief online** (if it still says standby, click **Sync model to Chief** once).

---

## Phase 3 — Installation Pitfalls, Prevention & Fast Troubleshooting Reference

| Symptom / Pitfall | Root Cause | Prevention & Fix |
|---|---|---|
| **Top-left missing Chief (总管) after connecting Desktop & saving Model API; `GET/PUT /api/v1/server/chief-model` returns HTTP 500 (`column "revoked" does not exist`)** | Known `v0.1.0` Core SQL bug triggered whenever any device is online (`WHERE revoked = false` instead of `revoked_at IS NULL`); blocks sync and hides the Chief status bar in Settings | **Prevent**: use the latest server bundle. **Fix existing server**: re-run latest `install-server.sh` (idempotent upgrade), or hot-patch `WHERE revoked = false` → `WHERE revoked_at IS NULL` in `/opt/anywhereai/current/packages/core/dist/chief/routes.js`, restart `anywhereai-core`, and re-sync Model API from Desktop |
| **`anywhereai-chief` crash-looping with `E_PAIRING_INVALID` / missing `/var/lib/anywhereai-chief/node/device-token.json`** | Older installs wrote a 1-hour `AA_PAIR_CODE` into `/etc/anywhereai/chief.env` that expired before Model API was configured | **Prevent**: latest `install-server.sh` pre-exchanges a durable `device-token.json` at install time and `device.mjs` pairs before standby. **Fix**: re-run latest `install-server.sh` (auto-recovers missing `device-token.json` and removes stale `AA_PAIR_CODE`), or mint + exchange `/api/v1/pairing` → `/api/v1/pair` into `/var/lib/anywhereai-chief/node/device-token.json` (`anywhereai-chief:anywhereai-chief`, `0600`) and restart `anywhereai-chief` |
| **`anywhereai-chief` exits immediately with `203/EXEC` or `Permission denied`** | System `node` lives under `/root/.nvm` or `/home/...`, which `ProtectHome=true` and unprivileged user `anywhereai-chief` cannot access | **Prevent**: latest `install-server.sh` rejects `/root/*` and `/home/*` Node paths and installs isolated Node under `/opt/anywhereai/runtime/`. **Fix**: re-run latest `install-server.sh` or point `ExecStart` to `/opt/anywhereai/runtime/.../bin/node` |
| **`anywhereai-chief` active (`status.json`: `awaiting_model`) but Chief not showing in chat yet** | No Model API has been synced to the server yet (e.g. user only enabled local Claude Code / Codex CLI, or desktop switched from Local Edition to Remote with an old client that sent stale `adminToken` → 401) | Save a Model API once in Desktop App (**Settings → Agents**) or click **Sync model to Chief** in **Settings → Server**; verify `GET /api/v1/server/chief-model` returns `configured: true, chiefOnline: true` |
| **`anywhereai-chief` crashes with `dsh: host preparation failed: No usable native binding found for node-addon-require-builtin-linux-*-gnu`** | Older release tarballs omitted glibc `optionalDependencies` (or musl host lacks matching `.node` addon) | **Prevent**: fixed server bundles include `--include=optional --libc=glibc` plus CI load tests, and latest `install-server.sh` self-heals missing native addons in an isolated temp dir. **Fix existing server**: re-run latest `install-server.sh`, OR install `node-addon-require-builtin-linux-<x64|arm64>-<gnu|musl>@<ver>` in a clean `mktemp -d` using `/opt/anywhereai/runtime/node-*/bin/npm install --ignore-scripts --no-audit --no-fund` (never run `npm install` directly inside `/opt/anywhereai/current`), copy ONLY that package into `/opt/anywhereai/current/node_modules/`, `chown -R root:root && chmod -R a+rX,go-w`, and restart `anywhereai-chief` |
| **Ports 80/443 already used by existing Nginx / Caddy / Apache** | Existing web server bound on 80/443; fragile edits or stale `/etc/nginx/default.d/anywhereai-acme.conf` can break `nginx -t` | Never stop production services without confirmation. Use `--behind-nginx` (generates `/etc/anywhereai/nginx-anywhereai.conf` with mandatory WebSocket & SSE headers: `proxy_http_version 1.1`, `Upgrade $http_upgrade`, `Connection "upgrade"`, `X-Forwarded-Proto $scheme`, `X-Forwarded-Host $host`, `proxy_buffering off`, `proxy_read_timeout 3600s`, `client_max_body_size 105m`, `= /healthz`). Always back up `nginx.conf`, check & remove stale `/etc/nginx/default.d/anywhereai-acme.conf`, replace blocks as a **whole block** (never comment line-by-line), run `sudo nginx -t && sudo systemctl reload nginx`, and verify existing sites on that host still return HTTP 200 |
| **Repeated `E_PAIRING_INVALID` or `E_CONNECTION_FAILED` / `E_DEVICE_OFFLINE` when connecting client** | Network/security group blocking `:8787`/`:80` (HTTP 502/404), missing Nginx WebSocket headers, reusing a consumed one-time code, or pasting a mobile `client` code into desktop | **First verify `curl -i <url>/healthz` returns `200 {"ok":true}` from the client machine** before minting/using any code! Fix security group/proxy for `E_CONNECTION_FAILED`. For `E_DEVICE_OFFLINE`, HTTP `/api/v1/join` already succeeded and consumed the code — fix Nginx WebSocket `Upgrade`/`Connection` headers rather than reusing the old code. For true `E_PAIRING_INVALID`, mint a fresh code once with `sudo anywhereai-code` or use a long-lived token (`sudo anywhereai-code token`) |
| **Chief / Postgres killed randomly on low-RAM VPS (`≤ 1GB`)** | OOM Killer terminates embedded Postgres or Chief DSH process | Check `dmesg -T \| grep -i oom` and `journalctl -u anywhereai-chief -n 40`; add 1–2GB swap on low-RAM hosts |
| **Container restarted and services stopped** | Non-systemd containers do not auto-start supervisor processes on reboot | Run `/opt/anywhereai/bin/anywhereai-ctl start` and verify both `anywhereai-core` and `anywhereai-chief` are `active` |
| Connection code expired or lost | One-time codes expire after 1 hour | Run `sudo anywhereai-code` (or `sudo anywhereai-code mobile` / `sudo anywhereai-code token`) on the server anytime |
| `curl` times out downloading from `github.com` / private repo 404 | Restricted network, mainland China VPS, or private repo | Pass `--mirror https://ghfast.top/`, OR download bundle locally via `gh` and upload + install offline (`--bundle /tmp/anywhereai-server-linux-<arch>.tar.gz`) |
| `tlsMode: "http-local-only"` / IP HTTPS cert failed | TCP 80/443 closed in cloud security group, private IP, or mainland China ICP block | Open TCP 80 & 443 and re-run, OR re-run with `--tunnel tailscale` (personal hosts only; never use VPN/tunnels on restricted corporate intranets) |
| `anywhereai-core` failed to start | Check logs / port 8787 conflict | `sudo journalctl -u anywhereai-core -n 60 --no-pager` (or `/opt/anywhereai/bin/anywhereai-ctl logs core` on container supervisor); pass `--port <free-port>` to switch port |
| Non-root user fails `sudo -n` | Sudo requires password | Ask user to run the one-line `sudo bash /tmp/aa-install.sh ...` command in their own terminal |
| macOS says app is damaged / unverified | Unsigned DMG quarantine attribute | User runs `xattr -cr /Applications/AnywhereAI.app` or Right-click → Open |
