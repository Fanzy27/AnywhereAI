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
- Corporate intranet / private-network direct HTTP (no SSH `-L`, no VPN): `--intranet --advertise-host <reachable-host> --port 8787`
- Personal NAT / mainland China VPS without 80/443: `--tunnel tailscale` (or `--tunnel cloudflare --public-url https://...` with `CLOUDFLARE_TUNNEL_TOKEN`)
- Explicit China download mirror: `--mirror https://ghfast.top/`
- Also install Playwright Chromium headless browser: `--with-browser`

Parse the final JSON line from stdout:
```json
{
  "ok": true,
  "url": "https://203.0.113.10",
  "deviceCode": "XXXX-YYYY",
  "clientCode": "AAAA-BBBB",
  "deepLink": "anywhereai://connect?url=https%3A%2F%2F203.0.113.10&code=XXXX-YYYY",
  "tlsMode": "ip-https",
  "chiefInstalled": true
}
```

### Step 2.4 — Verify Health & Services

```bash
ssh <target> 'systemctl is-active anywhereai-core anywhereai-chief'
curl -fsS "<url>/healthz"
# Expect: {"ok":true}
```

> If `tlsMode` is `"http-local-only"` (ports 80/443 blocked or private IP), immediately tell the user:
> - On a public overseas VPS: open TCP ports `80` and `443` in the cloud firewall/security group and re-run `install-server.sh`.
> - On a mainland China VPS (no ICP filing) or home NAT machine: re-run with `--tunnel tailscale` so both desktop and phone get valid HTTPS.

### Step 2.5 — Install Desktop Client & Trigger 1-Click Pairing

1. Install the local Desktop App using the exact commands in **Phase 1** (skip if already installed).
2. Trigger the 1-click desktop deep link returned in JSON (macOS: `open "<deepLink>"`, Linux: `xdg-open "<deepLink>"`, Windows: `start "" "<deepLink>"`) — the AnywhereAI Desktop App opens with the connection code prefilled!
3. Also present both codes cleanly to the user:
   - **Desktop connection code**: `<url>|<deviceCode>`
   - **Mobile connection code**: `<url>|<clientCode>`
   - **Mobile setup**: Install the official **Android** (`.apk` from GitHub Releases) or **iOS** (TestFlight / official build) app, then scan the QR code or paste the mobile connection code.
4. Remind the user:
   - Once connected in the Desktop App, saving their **Model API** in **Settings → Agents** (or during onboarding) automatically syncs to the remote 24/7 **Chief (Super Agent)** — no SSH editing of `/etc/anywhereai/chief.env` needed!
   - Anytime later, they can run **`sudo anywhereai-code`** (`desktop|mobile|both|token`) on the server to mint fresh connection codes or a long-lived client token (never prints `AA_ADMIN_TOKEN`).

---

## Phase 3 — Fast Troubleshooting Reference

| Symptom | Cause | Fix |
|---|---|---|
| Connection code expired or lost | One-time codes expire after 1 hour | Run `sudo anywhereai-code` (or `sudo anywhereai-code mobile` / `sudo anywhereai-code token`) on the server anytime |
| `curl` times out downloading from `github.com` | Restricted network / mainland China VPS | Pass `--mirror https://ghfast.top/` (or your own mirror prefix via `AA_MIRROR_PREFIX`) |
| `tlsMode: "http-local-only"` / IP HTTPS cert failed | TCP 80/443 closed in cloud security group, private IP, or mainland China ICP block | Open TCP 80 & 443 and re-run, OR re-run with `--tunnel tailscale` (personal hosts only; never use VPN/tunnels on restricted corporate intranets) |
| `anywhereai-chief` active but Chief not showing in chat yet | Chief is in standby awaiting Model API | Save Model API once in Desktop App (auto-syncs via `PUT /api/v1/server/chief-model`), or check `journalctl -u anywhereai-chief -n 40` / `tail -n 40 /var/log/anywhereai/chief.log` |
| `anywhereai-core` failed to start | Check logs / port 8787 conflict | `sudo journalctl -u anywhereai-core -n 60 --no-pager` (or `/opt/anywhereai/bin/anywhereai-ctl logs core` on container supervisor); pass `--port <free-port>` to switch port |
| Non-root user fails `sudo -n` | Sudo requires password | Ask user to run the one-line `sudo bash /tmp/aa-install.sh ...` command in their own terminal |
| macOS says app is damaged / unverified | Unsigned DMG quarantine attribute | User runs `xattr -cr /Applications/AnywhereAI.app` or Right-click → Open |
