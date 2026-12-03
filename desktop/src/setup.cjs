// Own first-run runtime. Reuses core/embedded PG, DeviceManager and Electron safeStorage.
"use strict";
const path = require("node:path"),
  fs = require("node:fs"),
  http = require("node:http"),
  https = require("node:https");
const { randomBytes } = require("node:crypto"),
  { pathToFileURL } = require("node:url");
const { nodeDist, loadNodePackage } = require("./dsh-host.cjs");
const { spawn } = require("node:child_process");
const { nativeAgentConfig, materializeNativeConfig } = require('./native-agent-config.cjs');
const { scanSshHosts } = require('./ssh-config.cjs');
const { UI_CSP, HTML_SANDBOX_CSP, isHtmlSandboxUrl, resolveDevOrigin } = require('./csp.cjs');
const {
  probeServer: probeServerImpl,
  provisionServer: provisionServerImpl,
  diagnoseServer: diagnoseServerImpl,
  mintServerCode: mintServerCodeImpl,
  runSshCommand: runSshCommandImpl,
  uploadFileToServer: uploadFileToServerImpl,
} = require('./server-provisioner.cjs');
const {
  DEFAULT_SERVER_INSTALLER_URL,
  DEFAULT_SERVER_BUNDLE_URL,
} = require('./release-config.cjs');
function createSetupRuntime({ app, safeStorage, webIndex, getManager, dev = false, devUrl, devOrigin, onProvisionProgress, onSecretsChanged }) {
  const allowedDevOrigin = resolveDevOrigin({ dev, devUrl, devOrigin });
  const dir = app.getPath("userData"),
    file = path.join(dir, "setup-secrets.bin");
  let cachedSecrets,
    cachedStamp,
    data = {},
    core,
    pg,
    gateway,
    target,
    origin,
    starting,
    statusTask,
    dshAdapter,
    dshSignature,
    dshWebUrl,
    relayManager;
  const available = () => {
    try {
      return safeStorage.isEncryptionAvailable() &&
        (process.platform !== "linux" ||
          safeStorage.getSelectedStorageBackend?.() !== "basic_text");
    } catch { return false; }
  };
  const read = () => {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (e) {
      if (e && e.code === "ENOENT") return {};
      throw new Error("E_SECURE_STORAGE_UNAVAILABLE");
    }
    const stamp = stat.mtimeMs + ':' + stat.size;
    if (cachedSecrets && cachedStamp === stamp) return cachedSecrets;
    if (!available()) throw new Error("E_SECURE_STORAGE_UNAVAILABLE");
    try {
      const decoded = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
      cachedSecrets = decoded;
      cachedStamp = stamp;
      return decoded;
    } catch (e) {
      if (e.code === "ENOENT") return {};
      throw new Error("E_SECURE_STORAGE_UNAVAILABLE");
    }
  };
  const save = () => {
    if (!available()) throw new Error("E_SECURE_STORAGE_UNAVAILABLE");
    let encrypted;
    try { encrypted = safeStorage.encryptString(JSON.stringify(data)); }
    catch { throw new Error("E_SECURE_STORAGE_UNAVAILABLE"); }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, encrypted, {
      mode: 0o600,
    });
    fs.renameSync(tmp, file);
    const stat = fs.statSync(file);
    cachedStamp = stat.mtimeMs + ':' + stat.size;
    cachedSecrets = data;
  };
  const load = () => {
    data = read();
    return data;
  };
  const notifySecretsChanged = () => {
    try { onSecretsChanged?.(); } catch { /* best effort */ }
  };
  const secretStore = {
    get: (k) => {
      load();
      return data.browser?.[k] ?? null;
    },
    set: (k, v) => {
      if (k !== "aa.hub") throw new Error("E_VALIDATION");
      load();
      data.browser = { ...data.browser, [k]: v };
      save();
      notifySecretsChanged();
    },
    remove: (k) => {
      load();
      delete data.browser?.[k];
      save();
      notifySecretsChanged();
    },
  };
  const credentials = {
    load: () => {
      load();
      return data.device;
    },
    save: (c) => {
      load();
      data.device = c;
      save();
    },
    clear: () => {
      load();
      delete data.device;
      save();
    },
  };
  const validateUrl = (s, { allowInsecureHttp = false } = {}) => {
    const u = new URL(s);
    if (
      !["http:", "https:"].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      throw new Error("E_VALIDATION");
    if (
      u.protocol === "http:" &&
      !allowInsecureHttp &&
      !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
    )
      throw new Error("E_HTTPS_REQUIRED");
    return u.href.replace(/\/$/, "");
  };
  const request = async (base, route, body, token) => {
    const r = await fetch(base + route, {
      method: body ? "POST" : "GET",
      headers: {
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    const j = await r.json();
    if (!r.ok)
      throw new Error(
        /^E_[A-Z_]+$/.test(j?.error?.code)
          ? j.error.code
          : "E_CONNECTION_FAILED",
      );
    return j;
  };
  const pairing = (code, kind) => ({
    protocolVersions: ["1.0"],
    pairingCode: code,
    device: {
      id: "desktop-" + randomBytes(10).toString("hex"),
      name: "AnywhereAI Desktop",
      platform:
        process.platform === "darwin"
          ? "macos"
          : process.platform === "win32"
            ? "windows"
            : "linux",
      os: { name: process.platform },
      app: { name: "AnywhereAI", version: app.getVersion() },
    },
    client: { kind, version: app.getVersion() },
  });
  const wsUrl = (base) => base.replace(/^http/, "ws") + "/api/v1/link";
  async function startGateway() {
    if (gateway) return origin;
    gateway = http.createServer((req, res) => {
      if (req.headers.host !== new URL(origin).host) {
        res.writeHead(403);
        res.end();
        return;
      }
      let u;
      try {
        u = new URL(req.url, origin);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (u.pathname.startsWith("/api/") || u.pathname === "/healthz") {
        if (!target) {
          res.writeHead(503);
          res.end();
          return;
        }
        const reqOrigin = req.headers.origin;
        if (
          reqOrigin &&
          reqOrigin !== origin &&
          !(allowedDevOrigin && reqOrigin === allowedDevOrigin)
        ) {
          res.writeHead(403);
          res.end();
          return;
        }
        const dst = new URL(target + u.pathname + u.search),
          mod = dst.protocol === "https:" ? https : http;
        const isSse =
          String(req.headers.accept ?? "").includes("text/event-stream") ||
          u.pathname.endsWith("/stream") ||
          u.pathname === "/api/v1/client/events";
        const isLargeTransfer =
          u.pathname.startsWith("/api/v1/attachments") ||
          u.pathname.endsWith("/files/raw") ||
          u.pathname.endsWith("/files/chunk");
        const headers = { ...req.headers, host: dst.host };
        delete headers.origin;
        delete headers.cookie;
        delete headers.referer;
        if (isSse || isLargeTransfer) {
          if (isSse) delete headers["accept-encoding"];
          req.socket?.setTimeout?.(0);
          res.socket?.setTimeout?.(0);
          if (isSse) res.socket?.setNoDelay?.(true);
        }
        const proxy = mod.request(dst, { method: req.method, headers }, (r) => {
          res.writeHead(r.statusCode, r.headers);
          if (isSse) res.flushHeaders?.();
          r.pipe(res);
        });
        if (isSse || isLargeTransfer) proxy.setTimeout(0);
        proxy.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.on("aborted", () => proxy.destroy());
        res.on("close", () => proxy.destroy());
        req.pipe(proxy);
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      let dest;
      try {
        dest = path.resolve(
          path.dirname(webIndex),
          "." +
            decodeURIComponent(u.pathname === "/" ? "/index.html" : u.pathname),
        );
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (dest.includes("\0")) {
        res.writeHead(400);
        res.end();
        return;
      }
      if (!dest.startsWith(path.dirname(webIndex) + path.sep)) {
        res.writeHead(403);
        res.end();
        return;
      }
      fs.readFile(dest, (err, b) => {
        if (err) {
          res.writeHead(404);
          res.end();
          return;
        }
        const type =
          {
            ".html": "text/html",
            ".js": "text/javascript",
            ".mjs": "text/javascript",
            ".css": "text/css",
            ".svg": "image/svg+xml",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".woff": "font/woff",
            ".woff2": "font/woff2",
            ".ttf": "font/ttf",
            ".wasm": "application/wasm",
            ".json": "application/json",
            ".webmanifest": "application/manifest+json",
          }[path.extname(dest).toLowerCase()] ?? "application/octet-stream";
        res.writeHead(200, {
          "content-type": type,
          "cache-control": "no-store",
          "Content-Security-Policy": isHtmlSandboxUrl(u.pathname) ? HTML_SANDBOX_CSP : UI_CSP,
        });
        res.end(b);
      });
    });
    await new Promise((r, j) => {
      gateway.once("error", j);
      gateway.listen(0, "127.0.0.1", r);
    });
    origin = "http://127.0.0.1:" + gateway.address().port;
    return origin;
  }
  const hub = () => ({ url: origin, token: data.clientToken });
  // Only use the local embedded-core adminToken while in local mode; remote servers must receive clientToken.
  const hubAuthToken = () => (data.mode === "local" ? (data.adminToken || data.clientToken) : data.clientToken);
  const runtimeEntry = () => path.join(app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(__dirname, '..', 'runtime'), 'node_modules', '@anywhereai', 'agents', 'runtime', 'adapter.mjs');
  const dshAvailable = () => fs.existsSync(path.join(path.dirname(runtimeEntry()), 'host.mjs'));
  async function stopManager() {
    const owned = dshAdapter; dshAdapter = undefined; dshSignature = undefined;
    await (await getManager()).stop();
    await owned?.dispose();
  }
  async function waitOnline(manager) {
    for (let i=0;i<150;i++) {
      const status=manager.status();
      if (status.state==='online') return;
      if (dshAdapter?.channel?.dead) throw new Error('E_DSH_RUNTIME_START');
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw new Error('E_DEVICE_OFFLINE');
  }
  function ensureServerSetupSkill(dshHome) {
    try {
      const skillDir = path.join(dshHome, "skills", "anywhere-server-setup");
      fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
      const realHome = app.getPath("home");
      const sshDir = path.join(realHome, ".ssh");
      const keys = listSshKeys().map((k) => k.replace(/^~(?=\/)/, realHome));
      const keySection = keys.length
        ? keys.map((k) => `- \`${k}\``).join("\n")
        : `- (No private keys detected in \`${sshDir}\` yet — help the user locate their \`.pem\` key or create one with \`ssh-keygen -t ed25519\`.)`;
      const hosts = listSshHosts();
      const sshConfigPath = path.join(sshDir, "config");
      const hostSection = hosts.length
        ? hosts.slice(0, 25).map((h) => {
            const addr = `${h.user ? h.user + "@" : ""}${h.hostName}${h.port && h.port !== 22 ? ":" + h.port : ""}`;
            const extra = [h.identityFile ? `key=${h.identityFile}` : "", h.hasProxy ? "proxy" : "", h.source !== "config" ? h.source : ""].filter(Boolean).join(", ");
            return `- \`${h.alias}\` (${addr}${extra ? ` · ${extra}` : ""})`;
          }).join("\n") + (hosts.length > 25 ? `\n- … and ${hosts.length - 25} more entries in \`${sshConfigPath}\`` : "")
        : `- (No hosts configured in \`${sshConfigPath}\` yet.)`;
      const content = [
        "---",
        "name: anywhere-server-setup",
        "description: Guide the user and remotely deploy a personal AnywhereAI Linux server over SSH using the built-in installer, then return desktop and mobile connection codes.",
        "whenToUse: Use whenever the user asks to set up, install, migrate, or troubleshoot an AnywhereAI personal server.",
        "---",
        "",
        "# AnywhereAI Personal Server Setup Skill",
        "",
        "You are running inside the bundled desktop DSH runtime to help the user set up their personal AnywhereAI server with minimal friction.",
        "",
        "## Real Local Environment (Important)",
        `- Your process \`HOME\` is isolated inside the app runtime, NOT the user's real home directory.`,
        `- The user's **real home directory** is \`${realHome}\`, and their real SSH directory is \`${sshDir}\`. Always reference absolute paths under \`${sshDir}\` (never \`~/.ssh\`) when checking or passing \`-i\` to \`ssh\`.`,
        `- When connecting to any SSH host alias from the user's SSH config, ALWAYS pass \`-F '${sshConfigPath}'\` to \`ssh\` so ProxyCommand / IdentityFile / Port / User are honored.`,
        "- Local SSH hosts currently detected from `~/.ssh/config`:",
        hostSection,
        "- Local SSH private keys currently detected:",
        keySection,
        "",
        "## Built-in Release Artifacts",
        `- Installer script URL: \`${DEFAULT_SERVER_INSTALLER_URL}\``,
        `- Core bundle URL: \`${DEFAULT_SERVER_BUNDLE_URL}\``,
        "",
        "## Supported Installer Flags (`install-server.sh`)",
        "- Required: `--bundle '<BUNDLE_URL>' --print-json`",
        "- HTTPS with custom domain (recommended): `--domain <domain> [--email <email>]` (sets up Caddy automatic Let's Encrypt on ports 80/443)",
        "- No domain options:",
        "  - Tailscale Funnel: `--tunnel tailscale --public-url https://<host>.ts.net`",
        "  - Cloudflare Tunnel: `--tunnel cloudflare --public-url https://<host>`",
        "  - Public-IP quick start (no domain): omit `--domain`. On a public Linux host with TCP 80/443 reachable, `install-server.sh` automatically issues a Let's Encrypt shortlived IP HTTPS certificate (renewed every 6h).",
        "  - Container / non-systemd hosts (Docker, cloud devboxes, WSL): natively supported! `install-server.sh` automatically switches from `systemd` to its lightweight background supervisor (`/opt/anywhereai/bin/anywhereai-ctl`). Always tell the user the management command and that container restarts require running `anywhereai-ctl start`.",
        "  - Corporate intranet / private-network hosts: pass `--intranet --advertise-host <reachable-host> [--port <allowed-port>]` (or let auto-detection handle private IPs). This listens directly over intranet HTTP/WebSocket on `0.0.0.0:<port>` with **NO `ssh -L/-D/-R` port forwarding and NO VPN/Tailscale/Cloudflare tunnels** so it never violates corporate security policies. Always inform the user after install about direct intranet HTTP mode, the listening port, management commands, and that mobile apps require trusted HTTPS.",
        "- Idempotent: re-running upgrades an existing installation under `/opt/anywhereai` while preserving `/var/lib/anywhereai/data`.",
        "",
        "## Helping Users Who Only Have a Server IP",
        "- If the user doesn't know where to find SSH credentials, explain clearly:",
        "  - Cloud console (Alibaba/Tencent/AWS/DigitalOcean/Hetzner/etc.): look for **SSH Keys / Key Pair** (download `.pem` private key, NOT `.pub`), or **Reset Instance Password**.",
        "  - Private key file permissions on macOS/Linux must be `chmod 600 <key-file>`; `.ppk` (PuTTY) keys must be converted to OpenSSH PEM first.",
        "  - Default SSH port is `22`; common usernames are `root`, `ubuntu`, `debian`, `ec2-user`, `admin`.",
        "- If the user only has an SSH **password** (no key yet):",
        "  - **NEVER ask them to type or paste their password into this chat.**",
        "  - Instead, tell them to either: (a) use the **Direct SSH Install** panel right next to this chat (which passes the password ephemerally in memory via `SSH_ASKPASS` without logging or saving it), OR (b) run `ssh-copy-id -i ~/.ssh/id_ed25519.pub <user>@<ip>` in their own local terminal so key login works.",
        "",
        "## Step-by-Step Workflow",
        "1. **Collect minimal non-secret info** (ask one clear question at a time if missing):",
        "   - Server IP/hostname (or `~/.ssh/config` alias), SSH port (default 22), SSH username (`root`/`ubuntu`/etc.), private key file path (offer the detected keys above), and whether they have a domain for HTTPS.",
        "   - Also ask whether the server already has AnywhereAI installed (if already installed, guide them to connect directly via connection code or URL + client token instead of reinstalling).",
        "2. **Read-only probe BEFORE making any server changes**:",
        "   - Verify host key fingerprint on first connect (if `REMOTE HOST IDENTIFICATION HAS CHANGED`, stop and ask the user to verify before running `ssh-keygen -R <host>`).",
        "   - Run read-only checks: `ssh -i '<absKeyPath>' -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 <user>@<host> 'uname -a && free -h && df -h / && command -v curl tar && (test -d /run/systemd/system && echo INIT=systemd || echo INIT=supervisor) && (test -f /.dockerenv && echo CONTAINER=docker || echo CONTAINER=none) && hostname -I && test -e /opt/anywhereai/current && echo EXISTING_INSTALL || echo FRESH_INSTALL && sudo -n true'`.",
        "   - Diagnose clearly if key perms (`chmod 600`), wrong user, firewall port 22, missing curl/tar, or sudo issues occur. Missing systemd is NOT a blocker (container/non-systemd supervisor mode activates automatically).",
        "3. **List all server changes and get explicit user confirmation BEFORE running installer**:",
        "   - Explicitly list every modification that will happen: installing/upgrading `/opt/anywhereai`, setting up `anywhereai-core`/`anywhereai-chief` (via `systemd` or lightweight supervisor `/opt/anywhereai/bin/anywhereai-ctl` if no systemd), creating/preserving `/var/lib/anywhereai/data`, installing Caddy / appending `/etc/caddy/Caddyfile` (if HTTPS), or listening on intranet `0.0.0.0:<port>` (if intranet direct HTTP), and required ports.",
        "   - Highlight destructive/overwriting actions (upgrading an existing install, modifying system packages/Caddyfile, firewall changes) and wait for the user's explicit confirmation.",
        "4. **Run the installer remotely**:",
        "   - Execute over SSH (use POSIX `set -eu` so `/bin/sh` login shells also work):",
        `     \`set -eu && curl -fsSL '${DEFAULT_SERVER_INSTALLER_URL}' -o /tmp/aa-install.sh && sudo -n bash /tmp/aa-install.sh --bundle '${DEFAULT_SERVER_BUNDLE_URL}' [optional flags] --print-json\``,
        "   - Parse the final JSON line containing `{\"ok\":true,\"url\":...,\"deviceCode\":...,\"clientCode\":...,\"serviceManager\":...,\"isIntranet\":...,\"notices\":...}`.",
        "5. **Verify Core AND Chief (Super Agent), inform user of environment mode & hand off connection codes**:",
        "   - **Mandatory Chief Gate**: Never consider a server install succeeded just because `/healthz` returns `200 OK`! Verify BOTH `anywhereai-core` and `anywhereai-chief` are active (`systemctl is-active anywhereai-core anywhereai-chief` or `/opt/anywhereai/bin/anywhereai-ctl status`), verify `/var/lib/anywhereai-chief/node/device-token.json` exists and `/var/lib/anywhereai-chief/node/status.json` reports `awaiting_model` or `online` (NOT `error`), and verify `chiefInstalled: true` in the installer JSON.",
        "   - Verify `<url>/healthz` responds `200 OK`. On corporate/intranet hosts, NEVER recommend `ssh -L/-D/-R` or VPN/Tailscale tunnels — if the port is blocked, suggest re-running with an allowed intranet `--port <port>`.",
        "   - Always explicitly inform the user after installation if container/non-systemd supervisor mode (`manageCommand`, container restart caveat) or intranet direct HTTP mode (zero tunnel/VPN, mobile HTTPS requirement) was used.",
        "   - Present two ready-to-paste lines clearly to the user:",
        "     - **Computer connection code**: `<url>|<deviceCode>`",
        "     - **Mobile connection code**: `<url>|<clientCode>`",
        "   - Tell the user they can paste the computer code directly into Onboarding or Settings › Server to finish connecting this computer, that saving a Model API in Settings › Agents activates the 24/7 Chief (confirm it appears at top-left as Anywhere / 总管), and that anytime later they can run `sudo anywhereai-code` (or `sudo anywhereai-code mobile` / `sudo anywhereai-code token`) on the server to mint fresh codes or tokens.",
        "",
        "## Installation Pitfalls & Troubleshooting Playbook (Prevent & Fix)",
        "- **Chief missing from top-left after connecting & configuring Model API**:",
        "  1. Check `GET http://127.0.0.1:<port>/api/v1/server/chief-model` (with `AA_ADMIN_TOKEN`) and `journalctl -u anywhereai-chief -n 40` (or `/var/log/anywhereai/chief.log`).",
        "  2. **HTTP 500 `column \"revoked\" does not exist`**: Older `v0.1.0` core bug triggered whenever any device is online. Fix: upgrade with the latest `install-server.sh` (or replace `WHERE revoked = false` with `WHERE revoked_at IS NULL` in `/opt/anywhereai/current/packages/core/dist/chief/routes.js`, restart `anywhereai-core`, and re-sync Model API from Desktop).",
        "  3. **Expired 1-hour `AA_PAIR_CODE` (`E_PAIRING_INVALID`)**: Older installs left a 1-hour `AA_PAIR_CODE` in `/etc/anywhereai/chief.env` instead of pre-exchanging `/var/lib/anywhereai-chief/node/device-token.json`. Fix: re-run latest `install-server.sh` (auto-provisions durable `device-token.json` and strips `AA_PAIR_CODE`), or exchange a fresh device pairing code into `/var/lib/anywhereai-chief/node/device-token.json` (`anywhereai-chief:anywhereai`, `0600`) and restart `anywhereai-chief`.",
        "  4. **Chief `203/EXEC` / `EACCES` (Node under `/root/.nvm` or `/home/...`)**: `anywhereai-chief.service` uses `ProtectHome=true` and runs as `anywhereai-chief`. Fix: re-run latest `install-server.sh` (avoids `/root` & `/home` Node and installs isolated runtime under `/opt/anywhereai/runtime/`).",
        "  5. **Chief healthy in `awaiting_model` standby**: User only connected local Claude Code / Codex CLI and never saved a Model API. Tell the user to configure a Model API once in Settings › Agents so it encrypt-syncs to server Chief.",
        "- **Existing Nginx/Caddy occupying 80/443**: Never stop production services without confirmation; if adding an Nginx reverse proxy to `127.0.0.1:<port>`, MUST configure `proxy_http_version 1.1`, `Upgrade $http_upgrade`, `Connection \"upgrade\"`, `proxy_buffering off`, and `proxy_read_timeout 3600s` (otherwise WebSocket & SSE break).",
        "- **Low-RAM VPS (<1GB) OOM kills / Vault permissions**: Check `dmesg` / Chief logs for OOM (recommend 1–2GB swap); ensure `/var/lib/anywhereai/data/vault` is `2770 anywhereai:anywhereai` and `/var/lib/anywhereai-chief` is owned by `anywhereai-chief:anywhereai`.",
        "- **User has no `~/.ssh/config` entry**: completely fine — ask for their server IP/hostname, SSH username, port (default 22), and key path (or guide them to use the native password card / Direct SSH panel).",
        "- **Server already installed, user needs a fresh code or token**: run `sudo anywhereai-code` (or `sudo anywhereai-code token --json`) over SSH instead of reinstalling.",
        "- **Service not healthy / won't connect**: inspect read-only logs (`journalctl -u anywhereai-core -n 40` + `journalctl -u anywhereai-chief -n 40` on systemd, or `tail -n 40 /var/log/anywhereai/core.log /var/log/anywhereai/chief.log` + `/opt/anywhereai/bin/anywhereai-ctl status` on container supervisor), check `curl -fsS --noproxy '*' http://127.0.0.1:${PORT}/healthz`, check listening ports via `ss -tlnp`, and if in a container that restarted, start with `/opt/anywhereai/bin/anywhereai-ctl start`.",
        "- **GitHub download slow/blocked / private repo 404**: pass `--mirror https://ghfast.top/` to `install-server.sh`, or download release bundle locally via `gh` and upload + install offline with `--bundle /tmp/...`.",
        "- **Port conflict or intranet port blocked**: pass `--port <allowed-port>` (never suggest `ssh -L/-D/-R` or VPN tunnels on corporate intranet hosts).",
        "",
        "## Security Rules (Strict)",
        "- NEVER ask the user to paste SSH passwords, passphrases, or private key file contents into chat.",
        "- NEVER print private key file contents, `AA_ADMIN_TOKEN`, or credentials into chat, files, or logs.",
        "- NEVER route credentials or traffic through any third-party proxy/service.",
        "- NEVER run destructive or server-modifying steps without listing them first and getting explicit confirmation.",
        "- Keep replies concise, user-friendly, and in the same language the user writes in.",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), content, { mode: 0o600 });
    } catch { /* Non-fatal: DSH still boots even if skill write fails. */ }
  }
  async function makeDshAdapter() {
    if (!data.model) throw new Error('E_MODEL_REQUIRED');
    if (!fs.existsSync(runtimeEntry())) throw new Error('E_DSH_RUNTIME_MISSING');
    const manager = await getManager(), locations = manager.storage.resolve(), m = data.model;
    const signature = JSON.stringify([m.protocol,m.url,m.model,m.models ?? [],data.mode,locations.home.path,locations.vault.path,target]);
    if (dshAdapter && !dshAdapter.channel?.dead && dshSignature === signature) return dshAdapter;
    await dshAdapter?.dispose();
    const [mod, ipc, node] = await Promise.all([
      import(pathToFileURL(runtimeEntry()).href),
      import(pathToFileURL(path.join(path.dirname(runtimeEntry()), 'channel.mjs')).href),
      loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged)),
    ]);
    const root = path.join(locations.home.path, 'dsh-runtime'), isolatedHome = path.join(root, 'home'), dshHome = path.join(root, 'dsh');
    for (const d of [root, isolatedHome, dshHome, locations.workspace.path]) fs.mkdirSync(d, {recursive:true,mode:0o700});
    ensureServerSetupSkill(dshHome);
    const modelList = Array.isArray(m.models) && m.models.length ? m.models : [m.model];
    const wireProtocol = m.wireApi || (m.protocol === 'anthropic' ? 'anthropic-messages' : (/^https:\/\/api\.openai\.com(\/|$)/i.test(m.url) ? 'openai-responses' : 'openai-completions'));
    const env = { ...process.env, HOME: isolatedHome, DSH_HOME: dshHome, AA_HOME: root, AA_USER_HOME: app.getPath('home'), AA_SERVER_INSTALLER_URL: DEFAULT_SERVER_INSTALLER_URL, AA_SERVER_BUNDLE_URL: DEFAULT_SERVER_BUNDLE_URL, AA_VAULT: locations.vault.path, AA_DSH_ROLE: data.mode === 'local' ? 'chief' : 'agent', AA_DSH_INSTALL_ANCHOR: path.join(app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(__dirname, '..', 'runtime'), 'package.json'), ANYWHERE_HUB_URL: target, ...(data.mode === 'local' ? {ANYWHERE_AGENT_TOKEN:data.agentToken} : {}), AA_MODEL_PROVIDER: 'user-configured', AA_MODEL_PROTOCOL: wireProtocol, AA_MODEL_BASE_URL: m.url, AA_MODEL_ID: m.model, AA_MODEL_LIST: modelList.join(','), AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY', AA_MODEL_API_KEY: m.key, ...(process.versions.electron ? {ELECTRON_RUN_AS_NODE:'1'} : {}) };
    delete env.AA_PAIR_CODE;
    if (data.mode !== 'local') delete env.ANYWHERE_AGENT_TOKEN;
    const child = require('node:child_process').fork(path.join(path.dirname(runtimeEntry()), 'host.mjs'), [], {cwd:locations.workspace.path,execPath:process.execPath,execArgv:['--expose-internals'],env,stdio:['ignore','pipe','pipe','ipc']});
    child.stdout.on('data',()=>{}); child.stderr.on('data',()=>{});
    const channel = new ipc.HostChannel(child, { onExit: () => { if (dshAdapter?.channel === channel) void stopManager().catch(()=>{}); }, onMessage: (m) => { if (m && m.type === 'dsh-web' && typeof m.url === 'string') dshWebUrl = m.url } });
    dshAdapter = mod.createDshAdapter({channel,DraftEmitter:node.DraftEmitter,model:m.model,role:data.mode==='local'?'chief':'agent',forkSupported:data.mode!=='local',observeVault:p=>manager.observeVault(p)});
    dshAdapter.channel = channel;
    dshAdapter.mod = mod;
    dshAdapter.node = node;
    dshAdapter.manager = manager;
    dshSignature = signature;
    return dshAdapter;
  }
  async function local() {
    if (starting) return starting;
    starting = (async () => {
      load();
      if (data.mode === "remote") {
        delete data.clientToken;
        delete data.device;
        delete data.agentToken;
        save();
      }
      if (core) {
        target = data.target;
        if (data.model && !dshAdapter) { currentAdapters = await adapters(); const manager = await getManager(); await manager.start(); await waitOnline(manager); }
        return { hub: hub(), deviceId: data.device?.deviceId };
      }
      const root = app.isPackaged
        ? path.join(
            process.resourcesPath,
            "runtime",
            "node_modules",
            "@anywhereai",
            "core",
            "dist",
          )
        : path.join(__dirname, "..", "..", "server", "core", "dist");
      const [B, E, D, C, L] = await Promise.all(
        ["boot", "db/embedded", "db/pool", "config", "util/logger"].map(
          (p) => import(pathToFileURL(path.join(root, p + ".js")).href),
        ),
      );
      data.adminToken ??= "aa-admin-" + randomBytes(24).toString("base64url");
      save();
      const manager = await getManager(),
        base = path.join(manager.storage.resolve().home.path, "core");
      pg = await E.startEmbedded({ dir: path.join(base, "pg"), keep: true });
      const log = L.createRootLogger({ level: "silent" });
      try {
        core = await B.bootCore(
          C.loadConfig({
            AA_DATA_DIR: base,
            AA_ADMIN_TOKEN: data.adminToken,
            AA_VAULT: manager.storage.resolve().vault.path,
            AA_PORT: "0",
          }),
          log,
          new D.Db(pg.url, log),
          { tokenizer: false },
        );
      } catch (e) {
        await pg.stop();
        pg = undefined;
        throw e;
      }
      target = "http://127.0.0.1:" + core.app.server.address().port;
      data.target = target;
      data.mode = "local";
      await stopManager();
      managerEnv.AA_HUB_URL = wsUrl(target);
      if (!data.device) {
        // Pair this computer once via /join so local mode creates ONE device row (with both device + full UI client tokens).
        const c = await request(target, "/api/v1/pairing", { role: "device", scope: "full" }, data.adminToken);
        const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
        const joined = await request(target, "/api/v1/join", {
          code: c.pairingCode,
          deviceName: (require("node:os").hostname() || "AnywhereAI Desktop").slice(0, 120),
          platform,
          appVersion: app.getVersion(),
        });
        data.clientToken = joined.clientToken;
        data.device = { deviceId: joined.deviceId };
        save();
        await manager.adoptDevice({ hubUrl: wsUrl(target), deviceId: joined.deviceId, deviceToken: joined.deviceToken });
      }
      if (!data.clientToken) {
        const c = await request(target, "/api/v1/pairing", { role: "client", scope: "full" }, data.adminToken);
        data.clientToken = (await request(target, "/api/v1/pair", pairing(c.pairingCode, "web"))).deviceToken;
      }
      if (!data.agentToken) {
        const c = await request(target, '/api/v1/pairing', { role: 'client', scope: 'write', agent: true }, data.adminToken);
        data.agentToken = (await request(target, '/api/v1/pair', pairing(c.pairingCode, 'node'))).deviceToken;
      }
      save();
      await syncDigestGateway();
      if (data.model) currentAdapters = await adapters();
      await manager.start();
      await waitOnline(manager);
      void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
      return { hub: hub(), deviceId: data.device?.deviceId };
    })().finally(() => {
      starting = undefined;
    });
    return starting;
  }
  const managerEnv = { ...process.env };
  async function remote(input) {
    load();
    const url = validateUrl(input?.url, { allowInsecureHttp: input?.allowInsecureHttp === true });
    if (typeof input.clientToken !== "string" || input.clientToken.length < 16)
      throw new Error("E_VALIDATION");
    await request(url, "/api/v1/devices", null, input.clientToken);
    await request(
      url,
      "/api/v1/docs/approvals",
      { session: "ui", items: [{ path: "system/home", body: null }] },
      input.clientToken,
    );
    const manager = await getManager();
    await stopManager();
    if (core) {
      await core.stop();
      await pg.stop();
      core = pg = undefined;
    }
    if (data.target !== url) {
      credentials.clear();
    }
    data.mode = "remote";
    data.target = url;
    data.clientToken = input.clientToken;
    save();
    target = url;
    managerEnv.AA_HUB_URL = wsUrl(url);
    if (data.model) currentAdapters = await adapters();
    if (input.pairingCode) {
      await manager.pair({ code: input.pairingCode, hubUrl: wsUrl(url) });
      await manager.start();
      await waitOnline(manager);
      void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
    } else if (data.device) {
      await manager.start();
      await waitOnline(manager);
      void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
    }
    void syncModelToServer().catch(() => undefined);
    return { hub: hub(), deviceId: data.device?.deviceId };
  }
  /**
   * 个人版连接码：一个短码换本机 device token + UI client token，不需要 client token/配对码两个字段。
   * 服务器 URL + code 来自安装卡/电脑设置页的“添加设备/手机”。
   */
  async function joinRemote(input) {
    load();
    const url = validateUrl(input?.url, { allowInsecureHttp: input?.allowInsecureHttp === true });
    const code = String(input?.code ?? "").trim();
    if (!/^[A-Za-z0-9-]{4,64}$/.test(code)) throw new Error("E_VALIDATION");
    const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
    const response = await fetch(url + "/api/v1/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code,
        deviceName: (input.deviceName ? String(input.deviceName) : require("node:os").hostname()).slice(0, 120),
        platform,
        appVersion: app.getVersion(),
      }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.role !== "device" || typeof body.deviceToken !== "string" || typeof body.clientToken !== "string") {
      throw new Error(body && body.error && body.error.code ? body.error.code : "E_PAIRING_INVALID");
    }
    const manager = await getManager();
    await stopManager();
    if (core) { await core.stop(); await pg.stop(); core = pg = undefined; }
    if (data.target !== url) credentials.clear();
    data.mode = "remote";
    data.target = url;
    data.clientToken = body.clientToken;
    data.device = { deviceId: body.deviceId };
    save();
    target = url;
    managerEnv.AA_HUB_URL = wsUrl(url);
    if (data.model) currentAdapters = await adapters();
    await manager.adoptDevice({ hubUrl: wsUrl(url), deviceId: body.deviceId, deviceToken: body.deviceToken });
    await manager.start();
    await waitOnline(manager);
    void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
    void syncModelToServer().catch(() => undefined);
    return { hub: hub(), deviceId: body.deviceId };
  }
  /**
   * 首次配置引导：只读探测服务器环境（系统/架构/内存/磁盘/sudo/已有安装/防火墙/主机指纹），不改动任何远程文件。
   */
  async function probeServer(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return probeServerImpl(
      {
        ...input,
        installerUrl: input?.installerUrl || DEFAULT_SERVER_INSTALLER_URL,
        ...(input?.bundleUrl || DEFAULT_SERVER_BUNDLE_URL
          ? { bundleUrl: input?.bundleUrl || DEFAULT_SERVER_BUNDLE_URL }
          : {}),
      },
      { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) },
    );
  }
  async function diagnoseServer(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return diagnoseServerImpl(input, { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) });
  }
  async function mintServerCode(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return mintServerCodeImpl(input, { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) });
  }
  async function runSshCommand(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return runSshCommandImpl(input, { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) });
  }
  async function uploadFileToServer(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return uploadFileToServerImpl(input, { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) });
  }
  /**
   * Agent / 桌面引导安装服务器（个人版）：支持 SSH 别名、私钥文件、临时粘贴私钥、SSH 密码及 sudo -S；
   * 必须经用户显式确认（confirmed: true）后才执行远端安装，通过事件流汇报真实进度，凭证绝不落盘或入日志。
   */
  async function provisionServer(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    const result = await provisionServerImpl(
      {
        ...input,
        installerUrl: input?.installerUrl || DEFAULT_SERVER_INSTALLER_URL,
        ...(input?.bundleUrl || DEFAULT_SERVER_BUNDLE_URL
          ? { bundleUrl: input?.bundleUrl || DEFAULT_SERVER_BUNDLE_URL }
          : {}),
      },
      {
        homeDir,
        ...(opts?.signal ? { signal: opts.signal } : {}),
        onProgress: (evt) => {
          try {
            if (typeof opts?.onProgress === "function") {
              opts.onProgress(evt);
            } else {
              onProvisionProgress?.(evt);
            }
          } catch { /* ignore */ }
        },
      },
    );
    // Persist ONLY non-sensitive SSH coordinates so "维护此服务器" can reconnect later without re-entering host/user.
    try {
      load();
      data.managedServer = {
        authMode: input?.authMode || (input?.sshAlias ? "alias" : input?.keyPath ? "keyFile" : "password"),
        ...(input?.sshAlias ? { sshAlias: String(input.sshAlias).trim() } : {}),
        ...(input?.host ? { host: String(input.host).trim() } : {}),
        ...(input?.user ? { user: String(input.user).trim() } : {}),
        ...(input?.port ? { port: Number(input.port) } : {}),
        ...(input?.keyPath ? { keyPath: String(input.keyPath).trim() } : {}),
        ...(input?.domain ? { domain: String(input.domain).trim() } : {}),
        ...(result.tlsMode ? { tlsMode: result.tlsMode } : {}),
        ...(result.serviceManager ? { serviceManager: result.serviceManager } : {}),
        ...(result.containerType ? { containerType: result.containerType } : {}),
        ...(typeof result.isIntranet === "boolean" ? { isIntranet: result.isIntranet } : {}),
        ...(typeof result.listenPort === "number" ? { listenPort: result.listenPort } : {}),
        url: result.url,
        updatedAt: Date.now(),
      };
      save();
    } catch { /* non-fatal */ }
    return result;
  }
  function listSshHosts() {
    try {
      return scanSshHosts(app.getPath("home") || require("node:os").homedir());
    } catch {
      return [];
    }
  }
  function listSshKeys() {
    try {
      const sshDir = path.join(app.getPath("home") || require("node:os").homedir(), ".ssh");
      if (!fs.existsSync(sshDir)) return [];
      const ignore = /^(known_hosts.*|authorized_keys.*|config(\..*)?|.*_config|.*\.conf|.*\.bak.*|environment|rc|agent.*|cm-.*|\..*)$/i;
      const entries = fs.readdirSync(sshDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.endsWith(".pub") && !ignore.test(e.name))
        .map((e) => e.name);
      const rank = (n) => n === "id_ed25519" ? 0 : n === "id_rsa" ? 1 : n === "id_ecdsa" ? 2 : n.endsWith(".pem") ? 3 : 4;
      entries.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
      return entries.slice(0, 8).map((name) => `~/.ssh/${name}`);
    } catch {
      return [];
    }
  }
  async function status() {
    if (statusTask) return statusTask;
    statusTask = (async () => {
      load();
      await startGateway();
      if (data.mode === "local") await local();
      else if (data.mode === "remote") {
        target = data.target;
        managerEnv.AA_HUB_URL = wsUrl(target);
        if (data.device) {
          const manager = await getManager();
          await manager.start();
          // Let the device register before the page's first /agents fetch, otherwise the UI paints "本机离线" for
          // up to one poll interval even though the node is still connecting. Bounded so a real outage still loads.
          await Promise.race([waitOnline(manager), new Promise((resolve) => setTimeout(resolve, 4000))]).catch(() => undefined);
          void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
        }
        if (data.model?.url && data.model?.model && data.clientToken) {
          void getChiefModelStatus()
            .then((st) => {
              if (st?.ok && st.configured === false) return syncModelToServer();
            })
            .catch(() => undefined);
        }
      }
      if (data.clientToken) {
        data.browser = { ...data.browser, "aa.hub": JSON.stringify(hub()) };
        save();
        notifySecretsChanged();
      }
      return {
        mode: data.mode,
        ...(data.target ? { serverUrl: data.target } : {}),
        ...(data.device?.deviceId ? { deviceId: data.device.deviceId } : {}),
        agents: await scanAgents(),
        sshKeys: listSshKeys(),
        sshHosts: listSshHosts(),
        ...(data.managedServer ? { managedServer: data.managedServer } : {}),
        ...(data.clientToken ? { hub: hub() } : {}),
        model: data.model
          ? {
              protocol: data.model.protocol,
              ...(data.model.wireApi ? { wireApi: data.model.wireApi } : {}),
              url: data.model.url,
              model: data.model.model,
              models: Array.isArray(data.model.models) && data.model.models.length ? data.model.models : [data.model.model],
              configured: true,
            }
          : undefined,
      };
    })().finally(() => {
      statusTask = undefined;
    });
    return statusTask;
  }
  async function scanAgents() {
    const mod = await loadNodePackage(
      nodeDist(process.resourcesPath, app.isPackaged),
    );
    if (typeof mod.refreshSearchDirs === "function") {
      await mod.refreshSearchDirs().catch(() => undefined);
    }
    const cli = await Promise.all(
      ["claude", "codex"].map(async (id) => {
        const bin = installedAgent(mod, id);
        if (!bin)
          return {
            id,
            name: id === "claude" ? "Claude Code" : "Codex",
            installed: false,
          };
        const p = await mod.probeVersion(bin);
        const launcher = installedAgent(mod, id);
        const native = data.nativeAgents?.[id] ?? nativeAgentConfig(app.getPath('home'), id, id === 'codex' ? { codexHome: codexRealHome(launcher) } : {});
        const compatible = data.model && ((id === 'claude' && data.model.protocol === 'anthropic') || (id === 'codex' && data.model.protocol === 'openai'));
        // The user's real CLI may already be signed in with its own OAuth login (e.g. Claude Code desktop / `claude auth login`).
        const userSignedIn = id === 'claude' ? await claudeLoggedIn(bin, mod) : false;
        return {
          id,
          name: id === "claude" ? "Claude Code" : "Codex",
          installed: p.ok,
          path: bin,
          selected: (data.agentIds ?? []).includes(id),
          // A user launcher (wrapper) manages its own auth: the platform must not demand a login it cannot see.
          readiness: !p.ok ? 'unavailable' : native.ready || compatible || userSignedIn || (id === 'codex' && isUserLauncher(launcher)) ? 'ready' : 'needs_login',
          configured: !!(native.ready || compatible || userSignedIn || (id === 'codex' && isUserLauncher(launcher))),
          ...(userSignedIn ? { signedIn: 'yes' } : {}),
          ...(p.version ? { version: p.version.slice(0, 200) } : {}),
          ...(!p.ok ? { error: "E_AGENT_UNAVAILABLE" } : {}),
        };
      }),
    );
    const acpList = typeof mod.scanInstalledAcpAgents === 'function'
      ? await mod.scanInstalledAcpAgents({
          homeDir: app.getPath('home'),
          includeMissing: true,
          customSpecs: Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [],
        })
      : [];
    const acpCards = acpList.map((a) => ({
      id: a.id,
      name: a.name,
      command: a.command,
      ...(Array.isArray(a.args) ? { args: a.args } : {}),
      installed: a.installed,
      ...(a.path ? { path: a.path } : {}),
      selected: (data.agentIds ?? []).includes(a.id),
      readiness: !a.installed ? 'unavailable' : a.signedIn === 'no' ? 'needs_login' : 'ready',
      configured: a.installed && a.signedIn !== 'no',
      ...(a.signedIn && a.signedIn !== 'unknown' ? { signedIn: a.signedIn } : {}),
      transport: 'acp',
      ...(a.custom ? { custom: true } : {}),
      ...(a.loginHint ? { loginHint: a.loginHint } : {}),
      ...(a.installHint ? { installHint: a.installHint } : {}),
      ...(a.interop ? { interop: a.interop } : {}),
      ...(a.version ? { version: a.version } : {}),
    }));
    return [
      { id: "dsh", name: "DSH", installed: dshAvailable(), version: "0.2.2-rc.1", selected:(data.agentIds??[]).includes('dsh'), readiness:data.model?'ready':'needs_login', configured:!!data.model },
      ...cli,
      ...acpCards,
    ];
  }
  function localSearchDirs(mod, preferred = []) {
    const home = app.getPath("home");
    const fallback = [
      ...preferred,
      ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean),
      ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : ["/usr/local/bin"]),
    ];
    const discovered = typeof mod.getSearchDirs === "function"
      ? mod.getSearchDirs(home, { extraDirs: preferred })
      : fallback;
    return [...new Set([...preferred, ...discovered])];
  }
  /** The user's own `codex` entrypoint (a wrapper script is legitimate: it is what their terminal runs). */
  function codexUserLauncher(mod) {
    const home = app.getPath("home");
    const dirs = localSearchDirs(mod, [path.join(home, ".local", "bin"), path.join(home, ".codex", "bin")]);
    return mod.findExecutable("codex", "", dirs);
  }
  /** The user's own Claude Code CLI (native installer puts a symlink in ~/.local/bin; a GUI-launched app PATH may not carry it). */
  function claudeLauncher(mod) {
    const home = app.getPath("home");
    const dirs = localSearchDirs(mod, [
      path.join(home, ".local", "bin"),
      path.join(home, ".claude", "local"),
      path.join(home, ".claude", "bin"),
    ]);
    return mod.findExecutable("claude", "", dirs);
  }
  /** Is the user's real Claude Code CLI signed in? Cached briefly: scanAgents refreshes on every status poll. */
  let claudeAuthCache = { bin: "", at: 0, ok: false };
  function claudeLoggedIn(bin, mod) {
    if (!bin) return Promise.resolve(false);
    if (bin === claudeAuthCache.bin && Date.now() - claudeAuthCache.at < 60_000) return Promise.resolve(claudeAuthCache.ok);
    const dirs = mod ? localSearchDirs(mod, [path.dirname(bin)]) : [path.dirname(bin), ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)];
    const authEnv = { ...process.env, PATH: [...new Set(dirs)].join(path.delimiter) };
    delete authEnv.ELECTRON_RUN_AS_NODE;
    return new Promise((resolve) => {
      try {
        const launch = mod && typeof mod.resolveSpawnLaunch === "function"
          ? mod.resolveSpawnLaunch(bin, ["auth", "status"])
          : { file: bin, args: ["auth", "status"] };
        require("node:child_process").execFile(launch.file, launch.args, { encoding: "utf8", timeout: 8_000, env: authEnv, windowsHide: true, ...(launch.options ?? {}) }, (_error, stdout) => {
          let ok = false;
          try { ok = JSON.parse(stdout)?.loggedIn === true } catch { ok = false }
          claudeAuthCache = { bin, at: Date.now(), ok };
          resolve(ok);
        });
      } catch { resolve(false) }
    });
  }
  /** The codex home the user's CLI really uses: $CODEX_HOME, the launcher's own assignment, a managed gateway home, else ~/.codex. */
  function codexRealHome(launcher) {
    const home = app.getPath("home");
    const fromEnv = process.env.CODEX_HOME;
    if (typeof fromEnv === "string" && fromEnv) return fromEnv;
    try {
      if (launcher) {
        const src = fs.readFileSync(launcher, "utf8").slice(0, 16384);
        const m = /^\s*(?:export\s+)?CODEX_HOME=["']?([^"'\s;]+)/m.exec(src);
        if (m) return m[1].replace(/^\$HOME/, home).replace(/^~/, home);
      }
    } catch { /* binary or unreadable: fall through */ }
    if (fs.existsSync(path.join(home, ".codex-gw", "config.toml"))) return path.join(home, ".codex-gw");
    return path.join(home, ".codex");
  }
  /** True for a user-owned entrypoint (wrapper script / PATH binary), false for a binary inside a vendor .app bundle. */
  const isUserLauncher = (p) => typeof p === "string" && !/\.app\/Contents\//.test(p);
  function installedAgent(mod, id) {
    // The REAL codex. The user asked for the platform to run exactly what their CLI runs: gateway, model, catalogue and auth
    // therefore come from their own entrypoint (a wrapper that picks CODEX_HOME/tunnel) rather than from the vendor app binary
    // plus a copied config. Vendor binaries remain the fallback when no user launcher exists.
    if (id === "codex") {
      const real = codexUserLauncher(mod);
      if (real) return real;
      if (process.platform === "darwin") {
        for (const candidate of [
          "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
          "/Applications/Codex.app/Contents/Resources/codex",
        ]) { if (mod.findExecutable(candidate)) return candidate; }
      }
      return mod.findExecutable("codex", "", localSearchDirs(mod));
    }
    if (id === "claude") {
      const real = claudeLauncher(mod);
      if (real) return real;
    }
    return mod.findExecutable(id, "", localSearchDirs(mod));
  }
  async function listModels(i) {
    if (!i || !["anthropic", "openai"].includes(i.protocol)) throw new Error("E_VALIDATION");
    const url = validateUrl(i.url);
    load();
    const rawKey = typeof i.key === "string" ? i.key.trim() : "";
    const key = rawKey || (data.model && data.model.url === url && data.model.key ? data.model.key : "");
    if (!key || key.length < 8 || key.length > 512) throw new Error("E_MODEL_AUTH");
    const anthropic = i.protocol === "anthropic";
    const bare = url.replace(/\/+$/, "");
    const stripped = bare.replace(/\/(anthropic|openai|v1)$/i, "");
    const candidates = [...new Set(
      anthropic
        ? [`${bare}/v1/models`, `${bare}/models`, ...(stripped !== bare ? [`${stripped}/v1/models`, `${stripped}/models`] : [])]
        : [`${bare}/models`, `${bare}/v1/models`, ...(stripped !== bare ? [`${stripped}/v1/models`, `${stripped}/models`] : [])],
    )];
    let sawAuth = false;
    let sawReachable = false;
    for (const endpoint of candidates) {
      let r;
      try {
        r = await fetch(endpoint, {
          method: "GET",
          headers: {
            accept: "application/json",
            ...(anthropic
              ? { "x-api-key": key, "anthropic-version": "2023-06-01", authorization: "Bearer " + key }
              : { authorization: "Bearer " + key }),
          },
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        });
      } catch { continue; }
      sawReachable = true;
      if (r.status === 401 || r.status === 403) { sawAuth = true; await r.body?.cancel(); continue; }
      if (!r.ok) { await r.body?.cancel(); continue; }
      let body;
      try { body = await r.json(); } catch { continue; }
      const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : null;
      if (!rows) continue;
      const seen = new Set();
      const models = [];
      for (const item of rows) {
        const id = typeof item === "string" ? item.trim() : typeof item?.id === "string" ? item.id.trim() : "";
        if (!id || id.length > 200 || seen.has(id)) continue;
        seen.add(id);
        const name = typeof item?.display_name === "string" && item.display_name.trim()
          ? item.display_name.trim()
          : typeof item?.name === "string" && item.name.trim()
            ? item.name.trim()
            : undefined;
        models.push({ id, ...(name && name !== id ? { name } : {}) });
        if (models.length >= 200) break;
      }
      if (models.length > 0) return { models, source: "gateway" };
    }
    if (sawAuth) throw new Error("E_MODEL_AUTH");
    if (!sawReachable) throw new Error("E_MODEL_UNREACHABLE");
    throw new Error("E_MODELS_UNSUPPORTED");
  }
  async function syncDigestGateway() {
    load();
    const base = target || data.target;
    const token = hubAuthToken();
    if (!base || !token || !data.model?.url || !data.model?.protocol) return;
    try {
      await request(
        base,
        "/api/v1/digest/settings/gateway-sync",
        {
          protocol: data.model.protocol,
          baseUrl: data.model.url,
          ...(data.model.key ? { apiKey: data.model.key } : {}),
          ...(data.model.model ? { primaryModel: data.model.model } : {}),
          ...(Array.isArray(data.model.models) ? { models: data.model.models } : {}),
        },
        token,
      );
    } catch {
      // Best-effort sync; never block desktop boot or model setup.
    }
  }
  async function getChiefModelStatus() {
    load();
    const base = target || data.target;
    const token = hubAuthToken();
    if (!base || !token) return { ok: false, status: 0, error: "not_connected" };
    try {
      const r = await fetch(base + "/api/v1/server/chief-model", {
        method: "GET",
        headers: {
          authorization: "Bearer " + token,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(8000),
        redirect: "error",
      });
      const body = await r.json().catch(() => null);
      if (r.ok && body && typeof body === "object") {
        return { ok: true, status: r.status, ...body };
      }
      return {
        ok: false,
        status: r.status,
        error: typeof body?.error?.code === "string" ? body.error.code : `HTTP_${r.status}`,
        detail: typeof body?.error?.message === "string" ? body.error.message : `HTTP ${r.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error: "E_NETWORK",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
  async function syncModelToServer() {
    load();
    const base = target || data.target;
    const token = hubAuthToken();
    if (!base || !token || !data.model?.url || !data.model?.protocol || !data.model?.model) {
      return { synced: false, reason: "not_ready" };
    }
    const wireApi = data.model.wireApi || (data.model.protocol === "anthropic" ? "anthropic-messages" : (/^https:\/\/api\.openai\.com(\/|$)/i.test(data.model.url) ? "openai-responses" : "openai-completions"));
    let chiefResult = null;
    let syncError = null;
    let httpStatus = 0;
    try {
      const r = await fetch(base + "/api/v1/server/chief-model", {
        method: "PUT",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          protocol: data.model.protocol,
          wireApi,
          baseUrl: data.model.url,
          ...(data.model.key ? { apiKey: data.model.key } : {}),
          primaryModel: data.model.model,
          ...(Array.isArray(data.model.models) ? { models: data.model.models } : {}),
        }),
        signal: AbortSignal.timeout(12000),
        redirect: "error",
      });
      httpStatus = r.status;
      const body = await r.json().catch(() => null);
      if (r.ok && body) {
        chiefResult = body;
      } else {
        syncError = {
          status: r.status,
          code: typeof body?.error?.code === "string" ? body.error.code : `HTTP_${r.status}`,
          message: typeof body?.error?.message === "string" ? body.error.message : `HTTP ${r.status}`,
        };
      }
    } catch (err) {
      syncError = {
        status: 0,
        code: "E_NETWORK",
        message: err instanceof Error ? err.message : String(err),
      };
    }
    await syncDigestGateway();
    return {
      synced: Boolean(chiefResult),
      ...(chiefResult ? { chief: chiefResult } : {}),
      ...(syncError ? { status: httpStatus, error: syncError.code, detail: syncError.message } : {}),
    };
  }
  async function configureModel(i) {
    load();
    const rawKey = typeof i?.key === "string" ? i.key.trim() : "";
    const url = i ? validateUrl(i.url) : "";
    const effectiveKey = rawKey || (data.model && data.model.url === url && data.model.key ? data.model.key : "");
    const rawModels = Array.isArray(i?.models)
      ? [...new Set(i.models.map((m) => (typeof m === "string" ? m.trim() : "")).filter((m) => m && m.length <= 200))]
      : [];
    const primaryModel = (typeof i?.model === "string" && i.model.trim()) ? i.model.trim() : (rawModels[0] ?? "");
    if (
      !i ||
      !["anthropic", "openai"].includes(i.protocol) ||
      effectiveKey.length < 8 ||
      effectiveKey.length > 512 ||
      !primaryModel ||
      primaryModel.length > 200
    )
      throw new Error("E_VALIDATION");
    const models = [primaryModel, ...rawModels.filter((m) => m !== primaryModel)].slice(0, 64);
    const started = Date.now();
    const anthropic = i.protocol === "anthropic";
    const bareUrl = url.replace(/\/+$/, "");

    let verifiedWireApi = anthropic ? "anthropic-messages" : "openai-completions";
    if (anthropic) {
      const endpoint = bareUrl.endsWith("/v1") ? `${bareUrl}/messages` : `${bareUrl}/v1/messages`;
      let r;
      try {
        r = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": effectiveKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: primaryModel,
            max_tokens: 8,
            messages: [{ role: "user", content: "Reply OK" }],
          }),
          redirect: "error",
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw new Error("E_MODEL_UNREACHABLE");
      }
      if (!r.ok) {
        await r.body?.cancel();
        throw new Error(r.status === 401 || r.status === 403 ? "E_MODEL_AUTH" : "E_MODEL_REJECTED");
      }
      const j = await r.json();
      if (!Array.isArray(j?.content)) throw new Error("E_MODEL_RESPONSE");
    } else {
      // OpenAI & OpenAI-compatible gateways (DeepSeek, OpenRouter, SiliconFlow, Qwen, Moonshot, Ollama, etc.):
      // Try /chat/completions first for third-party gateways and /responses first for api.openai.com, with automatic fallback.
      const preferResponses = /^https:\/\/api\.openai\.com(\/|$)/i.test(bareUrl);
      const attempts = preferResponses
        ? [
            { wireApi: "openai-responses", path: "/responses", body: { model: primaryModel, input: "Reply OK", max_output_tokens: 16 }, ok: (j) => j?.object === "response" || Array.isArray(j?.output) },
            { wireApi: "openai-completions", path: "/chat/completions", body: { model: primaryModel, max_tokens: 8, messages: [{ role: "user", content: "Reply OK" }] }, ok: (j) => Array.isArray(j?.choices) },
          ]
        : [
            { wireApi: "openai-completions", path: "/chat/completions", body: { model: primaryModel, max_tokens: 8, messages: [{ role: "user", content: "Reply OK" }] }, ok: (j) => Array.isArray(j?.choices) },
            { wireApi: "openai-responses", path: "/responses", body: { model: primaryModel, input: "Reply OK", max_output_tokens: 16 }, ok: (j) => j?.object === "response" || Array.isArray(j?.output) },
          ];
      let lastErr = "E_MODEL_REJECTED";
      let passed = false;
      for (const att of attempts) {
        const endpoint = `${bareUrl}${att.path}`;
        let r;
        try {
          r = await fetch(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + effectiveKey,
            },
            body: JSON.stringify(att.body),
            redirect: "error",
            signal: AbortSignal.timeout(15000),
          });
        } catch {
          lastErr = "E_MODEL_UNREACHABLE";
          continue;
        }
        if (r.status === 401 || r.status === 403) {
          await r.body?.cancel();
          throw new Error("E_MODEL_AUTH");
        }
        if (!r.ok) {
          await r.body?.cancel();
          lastErr = "E_MODEL_REJECTED";
          continue;
        }
        let j;
        try { j = await r.json(); } catch { lastErr = "E_MODEL_RESPONSE"; continue; }
        if (att.ok(j)) {
          verifiedWireApi = att.wireApi;
          passed = true;
          break;
        }
        lastErr = "E_MODEL_RESPONSE";
      }
      if (!passed) throw new Error(lastErr);
    }

    load();
    data.model = { protocol: i.protocol, wireApi: verifiedWireApi, url, key: effectiveKey, model: primaryModel, models };
    dshSignature = undefined;
    save();
    data.agentIds = [...new Set(['dsh', ...(data.agentIds ?? [])])]; save();
    if (!data.mode) {
      if (i?.skipAutoLocal !== true) {
        await startGateway();
        await local();
      }
    } else {
      const manager = await getManager(); await stopManager(); currentAdapters = await adapters(); if (data.device) { await manager.start(); await waitOnline(manager); }
      await syncModelToServer();
    }
    return { latencyMs: Date.now() - started, models, wireApi: verifiedWireApi };
  }
  async function adapters() {
    load();
    for (const id of ["codex", "claude", "dsh"])
      fs.mkdirSync(path.join(dir, "agents", id), { recursive: true, mode: 0o700 });
    const mod = await loadNodePackage(
      nodeDist(process.resourcesPath, app.isPackaged),
    );
    if (typeof mod.refreshSearchDirs === "function") {
      await mod.refreshSearchDirs().catch(() => undefined);
    }
    const result = [];
    for (const id of data.agentIds ?? []) {
      if (id === 'dsh') {
        if (!data.model) continue;
        const dsh = await makeDshAdapter();
        result.push({ id: 'dsh', name: data.mode === 'local' ? 'Anywhere' : 'DSH', kind: data.mode === 'local' ? 'super' : 'cli', model: data.model.model, eagerResume: true, adapter: dsh });
        if (data.mode === 'local' && dsh.channel) {
          const ready = await dsh.channel.ready.catch(() => null);
          for (const b of Array.isArray(ready?.bots) ? ready.bots : []) {
            if (!b?.id || b.name === 'Chief' || b.role !== 'AnywhereAI Bot') continue;
            result.push({
              id: b.id,
              name: b.name || b.id,
              kind: 'server-bot',
              model: b.model || data.model.model,
              adapter: dsh.mod.createDshAdapter({ channel: dsh.channel, DraftEmitter: dsh.node.DraftEmitter, model: b.model || data.model.model, role: 'chief', fixedBotId: b.id, forkSupported: false, observeVault: p => dsh.manager.observeVault(p) }),
            });
          }
        }
        continue;
      }
      // Generic ACP dialect agents (22+ built-in dialects + user-defined custom ACP agents).
      const customSpecs = Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [];
      const acpSpec = typeof mod.getAcpAgentSpec === 'function' ? mod.getAcpAgentSpec(id, customSpecs) : undefined;
      if (acpSpec && typeof mod.createDialectAcpAdapter === 'function') {
        const adapter = mod.createDialectAcpAdapter(id, { customSpecs });
        result.push({ id: acpSpec.id, name: acpSpec.name, adapter });
        continue;
      }
      const m = data.model;
      // Codex runs the user's own entrypoint verbatim (no copied CODEX_HOME, no -c overrides): the real CLI decides gateway,
      // model, model catalogue, auth and even its tunnel. Also use the user's real CODEX_HOME when a vendor Codex Desktop binary
      // already has a ready native config so sessions stay bidirectionally visible in Codex Desktop.
      const launcher = id === 'codex' ? installedAgent(mod, id) : undefined;
      if (id === 'codex' && launcher !== undefined) {
        const realHome = codexRealHome(launcher);
        const realConfig = nativeAgentConfig(app.getPath('home'), 'codex', { codexHome: realHome });
        if (isUserLauncher(launcher) || realConfig.ready) {
          fs.mkdirSync(path.join(dir, 'agents', 'home'), { recursive: true, mode: 0o700 });
          const adapter = mod.createCodexAdapter({
            command: launcher,
            ...(!isUserLauncher(launcher) && realHome ? { env: { CODEX_HOME: realHome } } : {}),
          });
          const detect = adapter.detect.bind(adapter);
          adapter.detect = async () => { const result = await detect(); return { ...result, signedIn: realConfig.ready || realConfig.configured ? 'yes' : 'unknown' }; };
          result.push({ id: 'codex', name: 'Codex', adapter, realCli: launcher, realHome });
          continue;
        }
      }
      // Claude: run the user's own CLI verbatim against their real ~/.claude (or $CLAUDE_CONFIG_DIR) whenever they already have
      // an OAuth login OR a ready ~/.claude/settings.json credential so sessions stay bidirectionally visible in Claude CLI/Desktop.
      if (id === 'claude') {
        const launcher = installedAgent(mod, id);
        if (launcher !== undefined) {
          const oauthReady = await claudeLoggedIn(launcher, mod);
          const nativeClaude = nativeAgentConfig(app.getPath('home'), 'claude');
          if (oauthReady || nativeClaude.ready || Boolean(process.env.CLAUDE_CONFIG_DIR)) {
            const adapter = mod.createClaudeAdapter({ command: launcher });
            const detect = adapter.detect.bind(adapter);
            adapter.detect = async () => ({ ...(await detect()), signedIn: 'yes' });
            result.push({ id: 'claude', name: 'Claude Code', adapter, realCli: launcher });
            continue;
          }
        }
      }
      const native = data.nativeAgents?.[id];
      if (native?.ready) materializeNativeConfig(path.join(dir, 'agents', id), native);
      const configured =
        !native?.ready &&
        m &&
        ((id === "claude" && m.protocol === "anthropic") ||
          (id === "codex" && m.protocol === "openai"));
      const spec = {
        command: installedAgent(mod, id) ?? id,
        env: {
          HOME: path.join(dir, 'agents', 'home'),
          CODEX_HOME: path.join(dir, "agents", "codex"),
          CLAUDE_CONFIG_DIR: path.join(dir, "agents", "claude"),
          DSH_HOME: path.join(dir, "agents", "dsh"),
        },
      };
      fs.mkdirSync(spec.env.HOME, { recursive: true, mode: 0o700 });
      if (configured) {
        if (id === "claude") {
          spec.args = ["--model", m.model];
          spec.env = { ...spec.env, ANTHROPIC_BASE_URL: m.url, ANTHROPIC_API_KEY: m.key };
        } else {
          spec.env = { ...spec.env, OPENAI_API_KEY: m.key };
          spec.args = [
            "-c",
            "model=" + JSON.stringify(m.model),
            "-c",
            'model_provider="anywhereai"',
            "-c",
            'model_providers.anywhereai.name="AnywhereAI"',
            "-c",
            "model_providers.anywhereai.base_url=" + JSON.stringify(m.url),
            "-c",
            'model_providers.anywhereai.env_key="OPENAI_API_KEY"',
            "-c",
            'model_providers.anywhereai.wire_api="responses"',
          ];
        }
      }
      const adapter = id === 'claude' ? mod.createClaudeAdapter(spec) : mod.createCodexAdapter(spec);
      const detect = adapter.detect.bind(adapter);
      adapter.detect = async () => { const result = await detect(); return { ...result, signedIn: native?.ready || configured ? 'yes' : 'no' }; };
      result.push({
        id,
        name: id === "claude" ? "Claude Code" : "Codex",
        adapter,
      });
    }
    return result;
  }
  let currentAdapters = [];
  async function enableAgents(i) {
    load();
    const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
    const customSpecs = Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [];
    const allowed = (id) => ["claude", "codex", "dsh"].includes(id) || (typeof mod.isKnownAgentId === 'function' && mod.isKnownAgentId(id, customSpecs));
    if (
      !i ||
      !Array.isArray(i.ids) ||
      i.ids.some((id) => !allowed(id))
    )
      throw new Error("E_VALIDATION");
    const scans = await scanAgents();
    if (i.ids.some((id) => !scans.find((s) => s.id === id && s.installed)))
      throw new Error("E_AGENT_UNAVAILABLE");
    const prevIds = Array.isArray(data.agentIds) ? [...data.agentIds] : [];
    data.agentIds = [...new Set(data.model ? ['dsh', ...i.ids] : i.ids)];
    const removedIds = prevIds.filter((id) => id !== 'dsh' && !data.agentIds.includes(id));
    data.nativeAgents ??= {};
    for (const id of i.ids.filter(id => id === 'claude' || id === 'codex')) {
      const native = nativeAgentConfig(app.getPath('home'), id);
      if (native.ready) data.nativeAgents[id] = native;
    }
    save();
    const manager = await getManager();
    await stopManager();
    for (const removedId of removedIds) {
      try { manager.resetDiscoveryAgent?.(removedId); } catch {}
    }
    currentAdapters = await adapters();
    if (data.device) { await manager.start(); await waitOnline(manager); }
    else if (data.mode === "remote") throw new Error("E_PAIRING_REQUIRED");
    return manager.status();
  }
  /**
   * 取消接入一个本机 Agent（Claude Code / Codex / 任意 ACP Agent）：把它从本机 Agent 列表移除，停掉设备节点后带着新的声明重启。
   * 设备重连时 hello 不再声明该 Agent，平台侧随之消失；已存在的会话保留（历史仍在本地/中枢）。
   * DSH 是 App 自带的配置助手宿主，不允许移除（E_VALIDATION）。
   */
  async function disconnectAgent(input) {
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    if (!id || id === "dsh") throw new Error("E_VALIDATION");
    load();
    if (!(data.agentIds ?? []).includes(id)) throw new Error("E_NOT_CONNECTED");
    data.agentIds = (data.agentIds ?? []).filter((entry) => entry !== id);
    if (data.nativeAgents) delete data.nativeAgents[id];
    save();
    await stopManager();
    const manager = await getManager();
    try { manager.resetDiscoveryAgent?.(id); } catch {}
    currentAdapters = await adapters();
    if (data.device) {
      await manager.start();
      await waitOnline(manager);
      return { status: manager.status(), agents: await scanAgents() };
    }
    return { status: undefined, agents: await scanAgents() };
  }
  async function listCustomAcp() {
    load();
    return Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [];
  }
  async function saveCustomAcp(input) {
    const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
    const clean = mod.validateCustomAcpAgent(input);
    load();
    const prev = Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [];
    const idx = prev.findIndex((x) => x.id === clean.id);
    if (idx >= 0) prev[idx] = clean;
    else prev.push(clean);
    data.customAcpAgents = prev;
    save();
    return { customAcpAgents: data.customAcpAgents, agents: await scanAgents() };
  }
  async function deleteCustomAcp(input) {
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    if (!id) throw new Error("E_VALIDATION");
    load();
    data.customAcpAgents = (Array.isArray(data.customAcpAgents) ? data.customAcpAgents : []).filter((x) => x.id !== id);
    const wasConnected = (data.agentIds ?? []).includes(id);
    if (wasConnected) {
      data.agentIds = (data.agentIds ?? []).filter((x) => x !== id);
    }
    save();
    if (wasConnected) {
      await stopManager();
      const manager = await getManager();
      try { manager.resetDiscoveryAgent?.(id); } catch {}
      currentAdapters = await adapters();
      if (data.device) {
        await manager.start();
        await waitOnline(manager);
      }
    }
    return { customAcpAgents: data.customAcpAgents, agents: await scanAgents() };
  }
  function discoveryConfig() {
    load();
    const home = app.getPath("home");
    const claudeRoot = process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
    const codexAdapterEntry = currentAdapters.find((a) => a.id === "codex");
    const codexCliHome = codexAdapterEntry?.realHome || codexRealHome(codexAdapterEntry?.realCli);
    const codexDesktopHome = path.join(home, ".codex");
    const antigravityDesktopHome = path.join(home, ".gemini", "antigravity");
    return {
      claude: claudeRoot,
      codex: codexCliHome,
      codexDesktop: codexDesktopHome,
      antigravityDesktop: antigravityDesktopHome,
      homeDir: home,
      autoSync: data.interop?.autoSync !== false,
      mirrorCodexToDesktop: data.interop?.mirrorCodexToDesktop !== false,
    };
  }
  async function getInteropPrefs() {
    const cfg = discoveryConfig();
    return {
      autoSync: cfg.autoSync,
      mirrorCodexToDesktop: cfg.mirrorCodexToDesktop,
      paths: {
        claudeRoot: cfg.claude,
        codexCliHome: cfg.codex,
        codexDesktopHome: cfg.codexDesktop,
        dualCodexHome: path.resolve(cfg.codex) !== path.resolve(cfg.codexDesktop),
        antigravityDesktopHome: cfg.antigravityDesktop,
        antigravityDesktopExists: fs.existsSync(cfg.antigravityDesktop),
      },
    };
  }
  async function setInteropPrefs(input) {
    load();
    data.interop = {
      autoSync: typeof input?.autoSync === "boolean" ? input.autoSync : (data.interop?.autoSync !== false),
      mirrorCodexToDesktop: typeof input?.mirrorCodexToDesktop === "boolean" ? input.mirrorCodexToDesktop : (data.interop?.mirrorCodexToDesktop !== false),
    };
    save();
    if (data.device) {
      const manager = await getManager();
      await stopManager();
      await manager.start();
      await waitOnline(manager);
    }
    return getInteropPrefs();
  }
  async function getRelayManager() {
    if (relayManager) return relayManager;
    const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
    relayManager = new mod.SshRelayManager({
      stateDir: path.join(dir, "ssh-relays"),
      appVersion: app.getVersion(),
      getHubUrl: () => {
        load();
        if (target) return wsUrl(target);
        if (data.target) return wsUrl(data.target);
        return undefined;
      },
      getLocalDeviceId: () => {
        load();
        return data.device?.deviceId;
      },
      getCustomAcpSpecs: () => {
        load();
        return Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [];
      },
      getAutoSync: () => discoveryConfig().autoSync,
      requestPairingCode: async (deviceName) => {
        load();
        const base = target || data.target;
        const tok = hubAuthToken();
        if (!base || !tok) throw new Error("E_PAIRING_REQUIRED");
        const r = await request(base, "/api/v1/pairing", { role: "device", scope: "full", ttlSeconds: 300, label: deviceName }, tok);
        if (!r || typeof r.pairingCode !== "string") throw new Error("E_PAIRING_FAILED");
        return r.pairingCode;
      },
      revokeDevice: async (deviceId) => {
        if (!deviceId) return;
        load();
        const base = target || data.target;
        const tok = hubAuthToken();
        if (!base || !tok) return;
        await request(base, `/api/v1/devices/${encodeURIComponent(deviceId)}/revoke`, {}, tok).catch(() => undefined);
      },
      getRevokedDeviceIds: async () => {
        load();
        const base = target || data.target;
        const tok = hubAuthToken();
        if (!base || !tok) return new Set();
        try {
          const res = await request(base, "/api/v1/devices", null, tok);
          const list = Array.isArray(res?.devices) ? res.devices : [];
          return new Set(list.filter((d) => d && d.revoked === true && typeof d.id === "string").map((d) => d.id));
        } catch {
          return new Set();
        }
      },
      createTokenStore: (relayId) => ({
        load: () => {
          load();
          return data.relayDevices?.[relayId];
        },
        save: (creds) => {
          load();
          data.relayDevices = { ...(data.relayDevices ?? {}), [relayId]: creds };
          save();
        },
        clear: () => {
          load();
          if (data.relayDevices) {
            delete data.relayDevices[relayId];
            save();
          }
        },
      }),
    });
    return relayManager;
  }
  const remoteBridge = {
    list: async () => (await getRelayManager()).list(),
    probe: async (input) => (await getRelayManager()).probe(input),
    add: async (input) => (await getRelayManager()).add(input),
    update: async (input) => (await getRelayManager()).update(input?.id, input?.patch ?? input),
    connect: async (input) => (await getRelayManager()).connect(input?.id ?? input),
    disconnect: async (input) => (await getRelayManager()).disconnect(input?.id ?? input),
    disconnectAgent: async (input) => (await getRelayManager()).disconnectAgent(input?.id, input?.agentId),
    remove: async (input) => (await getRelayManager()).remove(input?.id ?? input),
    removeByDeviceId: async (input) => (await getRelayManager()).removeByDeviceId(input?.deviceId ?? input),
  };
  async function openAssistant(input) {
    load();
    if (!data.model) throw new Error('E_MODEL_REQUIRED');
    const serverSetup = input?.purpose === 'server-setup';
    if (!data.mode || (serverSetup && !data.device)) await local();
    if (!data.device) throw new Error('E_PAIRING_REQUIRED');
    const manager = await getManager();
    const locations = manager.storage.resolve();
    ensureServerSetupSkill(path.join(locations.home.path, 'dsh-runtime', 'dsh'));
    if (!(data.agentIds ?? []).includes('dsh')) await enableAgents({ ids: ['dsh', ...(data.agentIds ?? [])] });
    await waitOnline(manager);
    const list = await request(target, '/api/v1/sessions', null, data.clientToken);
    const wantTitle = serverSetup ? 'Server setup assistant (DSH)' : 'DSH configuration assistant';
    let session = list.sessions?.find(s => s.deviceId === data.device.deviceId && s.agentId === 'dsh' && s.state !== 'archived' && (!serverSetup || s.title === wantTitle));
    if (!session) {
      const r = await request(target, '/api/v1/sessions', { deviceId: data.device.deviceId, agentId: 'dsh', cwd: locations.workspace.path, mode: 'new', title: wantTitle, writes: true }, data.clientToken);
      session = r.session;
    }
    return { hub: hub(), sessionId: session.id, skill: serverSetup ? 'anywhere-server-setup' : undefined };
  }
  async function restoreAdapters() {
    try {
      currentAdapters = await adapters();
    } catch {}
  }
  return {
    status,
    startLocal: local,
    connectRemote: remote,
    scanAgents,
    scanSshHosts: async () => listSshHosts(),
    configureModel,
    syncModelToServer,
    getChiefModelStatus,
    listModels,
    getModelConfigInternal: () => { load(); return data.model ? { ...data.model } : null; },
    getManagedServer: () => { load(); return data.managedServer ? { ...data.managedServer } : null; },
    enableAgents,
    openAssistant,
    dshWeb: () => ({ url: dshWebUrl }),
    joinRemote,
    probeServer,
    provisionServer,
    diagnoseServer,
    mintServerCode,
    runSshCommand,
    uploadFileToServer,
    disconnectAgent,
    listCustomAcp,
    saveCustomAcp,
    deleteCustomAcp,
    getInteropPrefs,
    setInteropPrefs,
    discoveryConfig,
    remote: remoteBridge,
    startGateway,
    gatewayTarget: () => target,
    secretStore,
    credentials,
    managerEnv,
    vaultSync: { clientToken: () => { load(); return data.clientToken; } },
    configuredAgents: () => currentAdapters,
    restoreAdapters,
    beforeStorageMove: async (key) => {
      if (key === "home" && core) {
        await stopManager();
        await core.stop();
        await pg.stop();
        core = pg = undefined;
      }
    },
    afterStorageMove: async (key) => {
      if (key === "home" && data.mode === "local") await local();
    },
    shutdown: async () => {
      const failures = [];
      // A locked credential store can make manager.stop's final status read fail.
      // Still close every owned runtime before exiting.
      for (const stop of [async () => relayManager?.stopAll(), async () => stopManager(),
        async () => dshAdapter?.dispose(), async () => core?.stop(), async () => pg?.stop()]) {
        try { await stop(); } catch (e) { failures.push(e); }
      }
      if (gateway) {
        gateway.closeAllConnections();
        await new Promise((r) => gateway.close(r));
        gateway = undefined;
      }
      if (failures.length) throw failures[0];
    },
  };
}
module.exports = { createSetupRuntime };
