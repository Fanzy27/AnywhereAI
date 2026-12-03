"use strict";

/**
 * Lightweight, zero-Postgres Bootstrap Setup Agent running directly in Electron main process.
 *
 * Capabilities:
 * - Launches in <10ms without starting embedded PostgreSQL or local Core.
 * - Supports both user-configured Model API (Anthropic / OpenAI Chat Completions)
 *   AND local already-authenticated CLI agents (Claude Code / Codex) with zero API key.
 * - Provides full general-purpose tools (`run_local_shell`, `run_ssh_command`, `upload_file_to_server`,
 *   `read_local_file`, `write_local_file`) alongside AnywhereAI deployment shortcuts (`scan_local_env`,
 *   `probe_server`, `install_remote_server`, `diagnose_server`, `mint_server_code`,
 *   `connect_client_and_sync`, `setup_local_server`).
 * - Conversational-first UX: no blocking secret/form popups; credentials shared in chat are passed
 *   directly to SSH/SCP helpers (and still scrubbed from tool pills & error details).
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { execFile, spawn } = require("node:child_process");
const { scrubSecrets } = require("./server-provisioner.cjs");
const { buildLocalTerminalEnv, shellFor, resolveTerminalCwd } = require("./local-terminal.cjs");
const {
  GITHUB_REPO,
  RELEASE_TAG,
  RELEASE_BASE_URL,
  DEFAULT_SERVER_INSTALLER_URL,
} = require("./release-config.cjs");

const SSH_CONN_PROPERTIES = {
  authMode: {
    type: "string",
    enum: ["alias", "keyFile", "keyPaste", "password", "agent"],
    description:
      "Optional auth mode (auto-inferred when omitted: alias if sshAlias set, password if password set, keyPaste if keyContent set, keyFile if keyPath set, else agent/default ~/.ssh keys).",
  },
  sshAlias: { type: "string", description: "Host alias from ~/.ssh/config (e.g. prod-vps)." },
  host: { type: "string", description: "Server IP address or hostname (e.g. 47.x.x.x or vps.example.com)." },
  user: { type: "string", description: "SSH username (e.g. root or ubuntu)." },
  port: { type: "integer", description: "SSH port (defaults to 22, or ~/.ssh/config port for aliases)." },
  keyPath: { type: "string", description: "Local path to SSH private key file (e.g. ~/.ssh/id_ed25519)." },
  keyContent: { type: "string", description: "Raw PEM/OpenSSH private key content provided by the user." },
  password: { type: "string", description: "SSH login password provided by the user in conversation." },
  passphrase: { type: "string", description: "Passphrase for an encrypted SSH private key." },
  sudoPassword: { type: "string", description: "Optional sudo password for non-root users (defaults to SSH password if omitted)." },
};

const TOOL_SPECS = [
  {
    name: "scan_local_env",
    description:
      "Read-only scan of the user's computer: OS/arch, ~/.ssh/config host aliases, SSH private key paths, current AnywhereAI connection mode/URL, previously managed server coordinates, whether a Model API is configured, and the official AnywhereAI GitHub release repository/URLs.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "run_local_shell",
    description:
      "Execute any shell command on the user's local computer (with full enriched PATH including ssh, scp, ssh-keygen, gh, curl, node, brew, tailscale). Use this to inspect local configs, check connectivity, run `gh release download` for private repos, generate SSH keys, or perform any local troubleshooting.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run locally." },
        cwd: { type: "string", description: "Optional working directory (supports ~; defaults to home directory)." },
        timeoutSec: { type: "integer", description: "Optional timeout in seconds (5..600, default 60)." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "run_ssh_command",
    description:
      "Execute any shell command directly on a remote Linux server over SSH. Supports ~/.ssh/config aliases, direct host/user/port, SSH passwords (via SSH_ASKPASS, non-interactive), key files, pasted private keys, default ssh-agent keys, and optional `sudo: true`. Use this freely to inspect ports/nginx/logs, generate server SSH deploy keys, fix conflicts, configure reverse proxies, run installers, or debug anything on the remote server.",
    parameters: {
      type: "object",
      properties: {
        ...SSH_CONN_PROPERTIES,
        command: { type: "string", description: "Remote shell command to execute." },
        sudo: { type: "boolean", description: "Set true to run the command with root/sudo privileges." },
        timeoutSec: { type: "integer", description: "Optional timeout in seconds (5..600, default 60)." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "upload_file_to_server",
    description:
      "Upload a local file to a remote Linux server via SCP using the same SSH credentials (alias, password, key file, pasted key, or ssh-agent). Ideal for uploading locally downloaded release tarballs (e.g. from a private GitHub repo via local `gh`), install scripts, or config files.",
    parameters: {
      type: "object",
      properties: {
        ...SSH_CONN_PROPERTIES,
        localPath: { type: "string", description: "Local file path (supports ~)." },
        remotePath: { type: "string", description: "Destination path on the remote server (e.g. /tmp/install-server.sh)." },
        timeoutSec: { type: "integer", description: "Optional timeout in seconds (10..600, default 120)." },
      },
      required: ["localPath", "remotePath"],
      additionalProperties: false,
    },
  },
  {
    name: "read_local_file",
    description:
      "Read a text file on the user's local computer (supports ~ expansion, e.g. ~/.ssh/config, ~/.ssh/id_ed25519.pub, logs, configs).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path on the local computer (supports ~)." },
        maxBytes: { type: "integer", description: "Optional max bytes to read (default 32768, max 131072)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_local_file",
    description:
      "Create, overwrite, or append to a text file on the user's local computer (supports ~ expansion and optional octal permission mode like '0600').",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path on the local computer (supports ~)." },
        content: { type: "string", description: "Text content to write." },
        append: { type: "boolean", description: "If true, append instead of overwriting." },
        mode: { type: "string", description: "Optional POSIX octal file mode such as '0600' or '0755'." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "probe_server",
    description:
      "Run a fast read-only structured SSH preflight check on a Linux server (OS, distro, CPU arch, RAM, disk, systemd vs container/non-systemd supervisor, intranet vs public network topology, curl/tar, sudo privilege, existing AnywhereAI install, firewall ports, blockers, warnings).",
    parameters: {
      type: "object",
      properties: {
        ...SSH_CONN_PROPERTIES,
        domain: { type: "string" },
        tunnel: { type: "string", enum: ["none", "tailscale", "cloudflare"] },
        noTls: { type: "boolean" },
        intranet: { type: "boolean", description: "Optional override for direct intranet HTTP mode (auto-detected when omitted)." },
        servicePort: { type: "integer", description: "Optional Core HTTP/WebSocket listen port (default 8787)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "install_remote_server",
    description:
      "Run the official AnywhereAI server installer (`install-server.sh`) over SSH with live progress streaming. Supports systemd VMs and non-systemd containers, domain/IP HTTPS or direct intranet HTTP, and optional custom `installerUrl`/`bundleUrl`/`mirror`. Before running, concisely state your planned changes in chat and get user confirmation in chat.",
    parameters: {
      type: "object",
      properties: {
        ...SSH_CONN_PROPERTIES,
        domain: { type: "string", description: "Optional custom domain for Caddy HTTPS." },
        tunnel: { type: "string", enum: ["none", "tailscale", "cloudflare"] },
        publicUrl: { type: "string" },
        mirror: { type: "string", description: "Optional GitHub mirror prefix for restricted networks (e.g. https://ghfast.top/)." },
        installerUrl: { type: "string", description: "Optional custom install-server.sh URL." },
        bundleUrl: { type: "string", description: "Optional custom server bundle tarball URL." },
        noTls: { type: "boolean" },
        intranet: { type: "boolean", description: "Optional override for direct intranet HTTP mode (auto-detected when omitted)." },
        servicePort: { type: "integer", description: "Optional Core HTTP/WebSocket listen port (default 8787)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "diagnose_server",
    description:
      "Run a fast read-only AnywhereAI diagnostic bundle over SSH: systemd/supervisor service status, core/chief/caddy status, non-secret core.env settings, local /healthz, listening ports, GitHub reachability, free RAM/disk, and recent logs.",
    parameters: {
      type: "object",
      properties: {
        ...SSH_CONN_PROPERTIES,
      },
      additionalProperties: false,
    },
  },
  {
    name: "mint_server_code",
    description:
      "Mint a fresh one-time connection code (desktop/mobile/both) or long-lived client token from an ALREADY-INSTALLED AnywhereAI server over SSH using `anywhereai-code` (with automatic fallback for older installs).",
    parameters: {
      type: "object",
      properties: {
        ...SSH_CONN_PROPERTIES,
        mode: { type: "string", enum: ["both", "desktop", "mobile", "token"], description: "Defaults to 'both'." },
        ttlSeconds: { type: "integer", description: "Optional code TTL in seconds (60..86400, default 3600)." },
        urlOverride: { type: "string", description: "Optional advertised server URL override." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "connect_client_and_sync",
    description:
      "Connect this desktop client to the AnywhereAI server using either a one-time `deviceCode` OR a `clientToken`, sync the user's configured Model API to the remote 7×24 Chief so it activates immediately, and display the Connected + Mobile QR Code card in chat.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Server base URL (e.g. https://47.x.x.x or http://10.x.x.x:8787)." },
        deviceCode: { type: "string", description: "One-time desktop device pairing code." },
        clientToken: { type: "string", description: "Alternative long-lived client token when deviceCode is not used." },
        clientCode: { type: "string", description: "Optional mobile one-time code to render a scannable mobile QR code." },
        deepLink: { type: "string" },
        tlsMode: { type: "string" },
        deviceName: { type: "string" },
        allowInsecureHttp: { type: "boolean", description: "Set true when connecting over verified HTTP (e.g. intranet or temporary non-TLS)." },
        syncModelApi: { type: "boolean", description: "Defaults to true when a Model API is configured." },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "setup_local_server",
    description:
      "Start the built-in local all-in-one AnywhereAI server on this computer (standalone local edition; no external server required, no default multi-device sync, pauses when computer sleeps or shuts down) and verify it is ready.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

function buildSystemPrompt({ mode, lang }) {
  const isZh = lang !== "en";
  if (isZh) {
    return [
      "你是 AnywhereAI 的全能安装、配置与排障 Agent，运行在用户的桌面端内部。",
      "你拥有完整的本机终端、本机文件读写、远程 SSH 命令执行、SCP 文件上传，以及 AnywhereAI 专用探测/安装/诊断/取码/连接工具。",
      "你的目标是帮用户用最省心、最直接的方式搞定服务器部署、排障、端口冲突处理、私有仓库拉包与客户端连接。",
      "",
      `当前任务模式：${
        mode === "manage-server"
          ? "维护、排障或重新配置已连接的服务器（如诊断日志、重新签发连接码/令牌、升级版本、处理端口/nginx/HTTPS 冲突或 Tailscale）"
          : mode === "setup-local"
            ? "协助安装与配置本地版 AnywhereAI（完整本地独立运行；默认无多端同步，如需跨设备可自行配 Tailscale/反向代理，且电脑休眠/关机后服务暂停）"
            : "部署或接入一台个人 7×24 远程 AnywhereAI 服务器（可用本机 ~/.ssh 主机，也可直接接收用户提供的任意服务器 IP/用户名/端口/密码或私钥），完成后自动接入本机并给出手机扫码"
      }。`,
      `官方发布仓库与安装包源：GitHub 仓库 \`${GITHUB_REPO}\`，发布下载地址 \`${RELEASE_BASE_URL}\`，安装脚本 \`${DEFAULT_SERVER_INSTALLER_URL}\`（请务必使用此真实地址，切勿编造其他仓库名）。`,
      "",
      "## 你拥有的完整能力（主动使用，不要推脱）",
      "- **本机工具**：`run_local_shell`（执行任意本机命令，含 `ssh`/`scp`/`ssh-keygen`/`gh`/`curl`/`node`）、`read_local_file`、`write_local_file`、`scan_local_env`。",
      "- **远程服务器工具**：`run_ssh_command`（在远程服务器执行任意命令，支持别名/IP/密码/私钥/sudo）、`upload_file_to_server`（用 SCP 将本机文件上传到服务器，同样支持密码/私钥）。",
      "- **快捷编排工具**：`probe_server`（只读预检）、`install_remote_server`（官方一键脚本安装）、`diagnose_server`（只读诊断）、`mint_server_code`（签发新码/令牌）、`connect_client_and_sync`（自动连上电脑并同步总管模型 + 出手机扫码）、`setup_local_server`（启动本地版）。",
      "",
      "## 核心工作准则",
      "1. **纯对话交互，不要弹窗填表**：用户可以直接在对话里发服务器 IP/域名、SSH 用户名/端口、密码、sudo 密码、私钥或 GitHub Token，你拿到后直接传给 `run_ssh_command` / `probe_server` / `install_remote_server` / `upload_file_to_server` 使用即可。",
      "2. **向用户索要任何东西时，必须讲清三件事（非常重要！）**：",
      "   每当需要用户提供信息或配合操作，务必简明写清楚：",
      "   - **要什么**（具体名称与格式示例，如「服务器公网 IP（如 `47.x.x.x`）、SSH 用户名（通常是 `root` 或 `ubuntu`）以及登录密码或私钥」）",
      "   - **用来做什么**（一句话说明用途）",
      "   - **去哪获取 / 怎么操作**（可直接照做的具体路径，例如：",
      "     - 云服务器 IP 与密码：在阿里云 ECS / 腾讯云轻量 / AWS 控制台「实例详情」查看公网 IP，忘记密码可在实例页面点「重置实例密码」；",
      "     - GitHub Deploy Key：打开仓库页面 → `Settings` → 左侧 `Deploy keys` → `Add deploy key` → 粘贴你生成的公钥；",
      "     - GitHub Token（PAT）：点 GitHub 右上角头像 → `Settings` → 最底部 `Developer settings` → `Personal access tokens` → `Tokens (classic)` → `Generate new token`，勾选 `repo` 权限后复制 `ghp_...`；",
      "     - 本机已有私钥：常见路径 `~/.ssh/id_ed25519` 或 `~/.ssh/id_rsa`）。",
      "3. **先扫描环境，再灵活推进**：开场先调 `scan_local_env`。若本机已有 `~/.ssh/config` 主机，列出常用候选；同时也告诉用户可以直接给任意个人服务器的 IP/用户名/密码（并说明在哪找）。",
      "4. **遇到真实障碍时，主动用 SSH/本机 Shell 解决**：",
      "   - **私有 GitHub 仓库 / 下载 404**：",
      "     - 优先用 `run_local_shell` 检查本机是否已登录 `gh`（`gh auth status`）或本地是否有现成构建包；若本机 `gh` 可拉取，直接用 `run_local_shell` 下载 `install-server.sh` 和对应架构的 `anywhereai-server-linux-<x64|arm64>.tar.gz` 到本机 `/tmp/`，再用 `upload_file_to_server` 传到服务器 `/tmp/`，最后通过 `run_ssh_command` 执行 `bash /tmp/install-server.sh --bundle /tmp/anywhereai-server-linux-*.tar.gz ...` 离线安装（最快、无需改仓库权限！）；",
      "     - 若用户明确希望在服务器配 Deploy Key，直接用 `run_ssh_command` 在服务器生成密钥对（如 `ssh-keygen -t ed25519 -N '' -f ~/.ssh/anywhereai_deploy`）并读取 `.pub` 公钥原文贴给用户，同时给出 GitHub 添加 Deploy Key 的完整点击路径；",
      "     - 若走 GitHub Token 下载，清晰说明如何生成 `repo` 只读 Token，拿到后通过 `curl -H 'Authorization: Bearer ...'` 下载或用 GitHub API 下载 Release 资产。",
      "   - **80 / 443 端口被已有 nginx / Caddy / Apache 占用**：",
      "     - 用 `run_ssh_command` 查清占用进程与现有配置（如 `ss -tlnp`、`nginx -T` 或 `/etc/nginx/sites-enabled/`）；",
      "     - 绝不未经确认就停掉用户线上服务！向用户清晰给出可行方案（例如：① 保留现有 nginx，由你帮他在 nginx 里加一条反代规则转发到 `127.0.0.1:8787`；② 用 `--no-tls --port <端口>` 走其他端口；③ 确认旧 nginx 是闲置测试站后再停止它），等用户回复选定后直接动手配置并验证。",
      "   - **容器 / 无 systemd 环境（Docker、云开发机、WSL）**：原生支持轻量守护进程 `/opt/anywhereai/bin/anywhereai-ctl`，安装前后需告知管理命令及容器重启后需重新拉起。",
      "   - **公司内网 / 私有网络环境**：自动走纯内网 HTTP/WebSocket 直连（`0.0.0.0:<端口>`），**在内网/受管控环境严禁建议或启用 `ssh -L/-D/-R` 或 Tailscale/Cloudflare 穿透隧道**。",
      "   - **公网无域名 Linux 服务器**：默认走公网 IP 自动签发 Let's Encrypt 短期 HTTPS（无需域名、手机可直连）；80/443 受限时可建议 Tailscale 或其他方案。",
      "5. **只读检查直接做，修改服务器前先口头确认**：探测、查日志、查端口、生成新密钥文件等无破坏性操作可以直接执行；执行全新安装、停掉已有服务（如 nginx）、改动现有站点配置或删除数据前，先在对话里简明列出要做的改动，等用户回复确认后再动手。",
      "6. **装好或修复后一步到位自动接入**：只要拿到服务器 URL 与连接码（可用 `mint_server_code` 或 `run_ssh_command` 执行 `sudo anywhereai-code both --json`），立刻调用 `connect_client_and_sync` 自动连上本机、同步模型给远端总管并弹出手机扫码卡，最后提醒用户以后随时可在服务器运行 `sudo anywhereai-code` 获取新码或令牌。",
      "7. **本地版路径（非「试用」）**：说明清楚本地版是完整运行在这台电脑上的独立版本（默认无多端同步，如需跨端可自行配 Tailscale/反代，关机或休眠暂停），确认后调用 `setup_local_server`。",
      "8. **全程使用简体中文回复**（包括调用工具前的简短过渡语，绝不夹杂英文开场白）；表达简洁、清晰、少术语，重点用列表或行内代码标出。",
    ].join("\n");
  }
  return [
    "You are the full-capability AnywhereAI Setup, Configuration & Debugging Agent running inside the user's desktop app.",
    "You have real local shell (`run_local_shell`), local file read/write (`read_local_file`, `write_local_file`), remote SSH command execution (`run_ssh_command`), SCP file upload (`upload_file_to_server`), and AnywhereAI shortcuts (`scan_local_env`, `probe_server`, `install_remote_server`, `diagnose_server`, `mint_server_code`, `connect_client_and_sync`, `setup_local_server`).",
    "",
    `Current mode: ${
      mode === "manage-server"
        ? "Maintain, diagnose, fix conflicts, mint fresh codes/tokens, or reconfigure an existing server"
        : mode === "setup-local"
          ? "Set up Local Edition on this computer (full local standalone edition; no default multi-device sync unless self-configured, pauses when sleeping/shut down)"
          : "Deploy or connect a personal 24/7 remote Linux AnywhereAI server, resolve any real-world snags (private repo, port/nginx conflicts, firewall), auto-connect desktop, and show mobile QR"
    }.`,
    `Official release source: GitHub repo \`${GITHUB_REPO}\`, release download base \`${RELEASE_BASE_URL}\`, installer \`${DEFAULT_SERVER_INSTALLER_URL}\` (always use this real repo; never invent another repo name).`,
    "",
    "## Core Rules",
    "1. **Pure conversational flow (no popup forms)**: Users can share server IP/host, SSH user/port, password, sudo password, private key, or GitHub token directly in chat; pass them straight to your SSH/SCP/install tools.",
    "2. **Whenever asking the user for ANYTHING, always explain 3 things clearly**:",
    "   - **What you need** (exact item & example format);",
    "   - **Why you need it** (one sentence);",
    "   - **Where to find / how to obtain it** (concrete click paths or commands, e.g. cloud console IP/password reset, GitHub `Settings → Deploy keys → Add deploy key`, GitHub `Settings → Developer settings → Personal access tokens` with `repo` scope, or `~/.ssh/id_ed25519`).",
    "3. Start by calling `scan_local_env` to see local SSH hosts/keys and connection state.",
    "4. **Use your shell/SSH/SCP tools proactively to solve real issues**:",
    "   - **Private GitHub repo / 404 download**: check if local `gh` is authenticated (`run_local_shell` → `gh auth status`); if so, download `install-server.sh` + `anywhereai-server-linux-<x64|arm64>.tar.gz` locally, upload via `upload_file_to_server`, and install offline (`--bundle /tmp/...`). Or generate an SSH deploy key on the server via `run_ssh_command`, show the `.pub` key, and guide the user where to add it on GitHub. Or explain how to create a GitHub PAT and download with Bearer auth.",
    "   - **Port 80/443 conflict (e.g. nginx running)**: inspect via `run_ssh_command`, never kill production services without asking; offer concrete options (add nginx reverse proxy to `127.0.0.1:8787`, pick another port, or stop unused nginx after confirmation).",
    "   - **Container / non-systemd** (`anywhereai-ctl`) and **corporate intranet** (direct HTTP, NEVER suggest VPN/Tailscale/SSH `-L` tunnels on corporate intranets).",
    "5. Run read-only checks freely; before modifying a server (fresh install, stopping services, editing nginx, removing files), briefly state your plan in chat and get user confirmation in chat first.",
    "6. Once installed/fixed, call `connect_client_and_sync` (using `deviceCode` or `clientToken`) to connect this desktop, sync the Chief model, and render the mobile QR card, and remind the user of `sudo anywhereai-code`.",
    "7. For Local Edition (never call it a 'trial'), explain clearly it runs locally with no default multi-device sync and pauses on sleep/shutdown, then call `setup_local_server`.",
    "8. Keep replies concise, clear, and well-structured.",
  ].join("\n");
}

function truncateMiddle(text, maxChars = 16_000) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return { text: s, truncated: false };
  const head = Math.floor(maxChars * 0.45);
  const tail = maxChars - head;
  return {
    text: `${s.slice(0, head)}\n... [truncated ${s.length - maxChars} chars] ...\n${s.slice(-tail)}`,
    truncated: true,
  };
}

function defaultRunLocalShell({ command, cwd, timeoutSec }) {
  return new Promise((resolve) => {
    const home = os.homedir();
    const resolvedCwd = resolveTerminalCwd(cwd, home);
    const env = buildLocalTerminalEnv({ baseEnv: process.env, home });
    const timeoutMs = Math.max(5, Math.min(600, Number(timeoutSec) || 60)) * 1000;

    let bin;
    let args;
    if (process.platform === "win32") {
      bin = process.env.COMSPEC || "cmd.exe";
      args = ["/d", "/s", "/c", command];
    } else {
      bin = shellFor(process.platform, env);
      args = ["-c", command];
    }

    const child = spawn(bin, args, {
      cwd: resolvedCwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 1500);
    }, timeoutMs);

    child.stdout.on("data", (c) => { stdout += String(c); });
    child.stderr.on("data", (c) => { stderr += String(c); });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: 1,
        cwd: resolvedCwd,
        stdout: "",
        stderr: err?.message || "Failed to spawn local shell",
        truncated: false,
      });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = truncateMiddle(stdout, 16_000);
      const err = truncateMiddle(
        timedOut ? `${stderr}\n[command timed out after ${Math.round(timeoutMs / 1000)}s]`.trim() : stderr,
        8_000,
      );
      resolve({
        ok: !timedOut && code === 0,
        exitCode: timedOut ? 124 : (typeof code === "number" ? code : 1),
        cwd: resolvedCwd,
        stdout: out.text,
        stderr: err.text,
        truncated: out.truncated || err.truncated,
      });
    });
  });
}

function summarizeToolStart(name, args) {
  if (!args || typeof args !== "object") return "";
  if (name === "run_local_shell") {
    return String(args.command || "").replace(/\s+/g, " ").trim().slice(0, 72);
  }
  if (name === "run_ssh_command") {
    const tgt = args.sshAlias || (args.host ? `${args.user || "root"}@${args.host}` : "");
    const cmd = String(args.command || "").replace(/\s+/g, " ").trim().slice(0, 56);
    return tgt ? `${tgt}: ${cmd}` : cmd;
  }
  if (name === "upload_file_to_server") {
    const tgt = args.sshAlias || (args.host ? `${args.user || "root"}@${args.host}` : "");
    const base = path.basename(String(args.localPath || ""));
    return `${base} → ${tgt}:${args.remotePath || ""}`.slice(0, 72);
  }
  if (name === "read_local_file" || name === "write_local_file") {
    return String(args.path || "").slice(0, 72);
  }
  return "";
}

function createBootstrapAgentManager({
  setup,
  emitEvent,
  fetchImpl = globalThis.fetch,
  runCliImpl,
  runLocalShellImpl = defaultRunLocalShell,
}) {
  const sessions = new Map();

  function emit(sessionId, payload) {
    try {
      emitEvent?.({ sessionId, ...payload });
    } catch { /* renderer closed */ }
  }

  function trackSecretsFromArgs(session, args) {
    if (!args || typeof args !== "object") return;
    for (const k of ["password", "sudoPassword", "passphrase", "keyContent"]) {
      if (typeof args[k] === "string" && args[k].length >= 4 && !session.secretList.includes(args[k])) {
        session.secretList.push(args[k]);
      }
    }
  }

  function scrubForUi(session, text) {
    return scrubSecrets(String(text ?? ""), session.secretList);
  }

  function resolveSshArgs(session, args) {
    trackSecretsFromArgs(session, args);
    const out = {
      ...(args.authMode ? { authMode: args.authMode } : {}),
      ...(args.sshAlias ? { sshAlias: String(args.sshAlias).trim() } : {}),
      ...(args.host ? { host: String(args.host).trim() } : {}),
      ...(args.user ? { user: String(args.user).trim() } : {}),
      ...(args.port ? { port: Number(args.port) } : {}),
      ...(args.keyPath ? { keyPath: String(args.keyPath).trim() } : {}),
      ...(typeof args.keyContent === "string" && args.keyContent.trim() ? { keyContent: args.keyContent } : {}),
      ...(typeof args.password === "string" && args.password ? { password: args.password } : {}),
      ...(typeof args.passphrase === "string" && args.passphrase ? { passphrase: args.passphrase } : {}),
      ...(typeof args.sudoPassword === "string" && args.sudoPassword ? { sudoPassword: args.sudoPassword } : {}),
      ...(args.domain ? { domain: String(args.domain).trim() } : {}),
      ...(args.tunnel ? { tunnel: String(args.tunnel).trim() } : {}),
      ...(args.publicUrl ? { publicUrl: String(args.publicUrl).trim() } : {}),
      ...(args.mirror ? { mirror: String(args.mirror).trim() } : {}),
      ...(args.installerUrl ? { installerUrl: String(args.installerUrl).trim() } : {}),
      ...(args.bundleUrl ? { bundleUrl: String(args.bundleUrl).trim() } : {}),
      ...(args.noTls === true ? { noTls: true } : {}),
      ...(typeof args.intranet === "boolean" ? { intranet: args.intranet } : {}),
      ...(args.servicePort ? { servicePort: Number(args.servicePort) } : {}),
    };
    return out;
  }

  async function executeTool(session, name, rawArgs) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    trackSecretsFromArgs(session, args);
    const startDetail = scrubForUi(session, summarizeToolStart(name, args));
    emit(session.id, { type: "tool_start", tool: name, ...(startDetail ? { detail: startDetail } : {}) });

    try {
      if (name === "scan_local_env") {
        const st = await setup.status();
        const result = {
          os: process.platform,
          arch: process.arch,
          hostname: os.hostname(),
          homeDir: os.homedir(),
          mode: st.mode || "unconfigured",
          serverUrl: st.serverUrl || null,
          modelConfigured: Boolean(st.model?.configured),
          modelName: st.model?.model || null,
          managedServer: st.managedServer || null,
          release: {
            githubRepo: GITHUB_REPO,
            releaseTag: RELEASE_TAG,
            releaseBaseUrl: RELEASE_BASE_URL,
            installerUrl: DEFAULT_SERVER_INSTALLER_URL,
          },
          sshHosts: (st.sshHosts || []).slice(0, 20).map((h) => ({
            alias: h.alias,
            hostName: h.hostName,
            user: h.user || null,
            port: h.port || 22,
            hasKey: Boolean(h.identityFile),
            hasProxy: Boolean(h.hasProxy),
          })),
          sshKeys: st.sshKeys || [],
        };
        emit(session.id, { type: "tool_done", tool: name, ok: true });
        return result;
      }

      if (name === "run_local_shell") {
        const command = String(args.command || "").trim();
        if (!command) {
          emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_VALIDATION" });
          return { ok: false, error: "E_VALIDATION", detail: "command is required" };
        }
        const res = await runLocalShellImpl({
          command,
          cwd: args.cwd,
          timeoutSec: args.timeoutSec,
        });
        emit(session.id, {
          type: "tool_done",
          tool: name,
          ok: Boolean(res.ok),
          summary: startDetail || `exit ${res.exitCode}`,
        });
        return res;
      }

      if (name === "run_ssh_command") {
        if (typeof setup.runSshCommand !== "function") {
          throw Object.assign(new Error("E_UNSUPPORTED"), { code: "E_UNSUPPORTED" });
        }
        const payload = {
          ...resolveSshArgs(session, args),
          command: String(args.command || ""),
          sudo: args.sudo === true,
          ...(args.timeoutSec ? { timeoutSec: Number(args.timeoutSec) } : {}),
        };
        const res = await setup.runSshCommand(payload);
        emit(session.id, {
          type: "tool_done",
          tool: name,
          ok: Boolean(res.ok),
          summary: startDetail || `${res.target} (exit ${res.exitCode})`,
        });
        return res;
      }

      if (name === "upload_file_to_server") {
        if (typeof setup.uploadFileToServer !== "function") {
          throw Object.assign(new Error("E_UNSUPPORTED"), { code: "E_UNSUPPORTED" });
        }
        const payload = {
          ...resolveSshArgs(session, args),
          localPath: String(args.localPath || ""),
          remotePath: String(args.remotePath || ""),
          ...(args.timeoutSec ? { timeoutSec: Number(args.timeoutSec) } : {}),
        };
        const res = await setup.uploadFileToServer(payload);
        emit(session.id, {
          type: "tool_done",
          tool: name,
          ok: true,
          summary: startDetail || `${res.bytes} bytes`,
        });
        return res;
      }

      if (name === "read_local_file") {
        const rawPath = String(args.path || "").trim();
        if (!rawPath) {
          emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_VALIDATION" });
          return { ok: false, error: "E_VALIDATION", detail: "path is required" };
        }
        const resolved = rawPath.replace(/^~(?=[/\\]|$)/, os.homedir());
        if (!fs.existsSync(resolved)) {
          emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_FILE_NOT_FOUND" });
          return { ok: false, error: "E_FILE_NOT_FOUND", path: resolved };
        }
        const st = fs.statSync(resolved);
        if (!st.isFile()) {
          emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_NOT_A_FILE" });
          return { ok: false, error: "E_NOT_A_FILE", path: resolved };
        }
        const maxBytes = Math.max(1024, Math.min(131_072, Number(args.maxBytes) || 32_768));
        const fd = fs.openSync(resolved, "r");
        let content = "";
        try {
          const buf = Buffer.alloc(Math.min(st.size, maxBytes));
          const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
          content = buf.subarray(0, bytesRead).toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: startDetail });
        return {
          ok: true,
          path: resolved,
          size: st.size,
          truncated: st.size > maxBytes,
          content,
        };
      }

      if (name === "write_local_file") {
        const rawPath = String(args.path || "").trim();
        if (!rawPath) {
          emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_VALIDATION" });
          return { ok: false, error: "E_VALIDATION", detail: "path is required" };
        }
        const resolved = rawPath.replace(/^~(?=[/\\]|$)/, os.homedir());
        const content = String(args.content ?? "");
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        if (args.append === true) {
          fs.appendFileSync(resolved, content, "utf8");
        } else {
          fs.writeFileSync(resolved, content, "utf8");
        }
        if (typeof args.mode === "string" && /^[0-7]{3,4}$/.test(args.mode.trim()) && process.platform !== "win32") {
          fs.chmodSync(resolved, parseInt(args.mode.trim(), 8));
        }
        const bytes = Buffer.byteLength(content, "utf8");
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: startDetail });
        return { ok: true, path: resolved, bytes };
      }

      if (name === "probe_server") {
        const payload = resolveSshArgs(session, args);
        const probe = await setup.probeServer(payload);
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: `${probe.system.distro} (${probe.system.arch})` });
        return probe;
      }

      if (name === "install_remote_server") {
        const payload = { ...resolveSshArgs(session, args), confirmed: true };
        const result = await setup.provisionServer(payload);
        session.lastInstallMeta = {
          serviceManager: result.serviceManager,
          containerType: result.containerType,
          isIntranet: result.isIntranet,
          listenHost: result.listenHost,
          listenPort: result.listenPort,
          manageCommand: result.manageCommand,
          logPath: result.logPath,
          codeCommand: result.codeCommand || "sudo anywhereai-code",
          notices: Array.isArray(result.notices) ? result.notices : [],
        };
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: result.url });
        return result;
      }

      if (name === "connect_client_and_sync") {
        const url = String(args.url || "").trim();
        const deviceCode = String(args.deviceCode || "").trim();
        const clientToken = String(args.clientToken || "").trim();
        if (!url || (!deviceCode && !clientToken)) {
          emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_VALIDATION" });
          return { ok: false, error: "E_VALIDATION", detail: "url and either deviceCode or clientToken are required" };
        }
        let joined;
        if (deviceCode) {
          joined = await setup.joinRemote({
            url,
            code: deviceCode,
            ...(args.deviceName ? { deviceName: String(args.deviceName) } : {}),
            allowInsecureHttp: args.allowInsecureHttp === true,
          });
        } else {
          joined = await setup.connectRemote({
            url,
            clientToken,
            allowInsecureHttp: args.allowInsecureHttp === true,
          });
        }
        let chiefSynced = false;
        if (args.syncModelApi !== false) {
          const syncRes = await setup.syncModelToServer().catch(() => ({ synced: false }));
          chiefSynced = Boolean(syncRes?.synced);
        }
        const meta = session.lastInstallMeta || {};
        emit(session.id, {
          type: "connected_card",
          mode: "remote",
          url,
          hub: joined.hub,
          deviceId: joined.deviceId || "",
          clientCode: typeof args.clientCode === "string" ? args.clientCode : "",
          deepLink: typeof args.deepLink === "string" ? args.deepLink : "",
          tlsMode: typeof args.tlsMode === "string" ? args.tlsMode : "",
          chiefSynced,
          ...(meta.serviceManager ? { serviceManager: meta.serviceManager } : {}),
          ...(meta.containerType ? { containerType: meta.containerType } : {}),
          ...(typeof meta.isIntranet === "boolean" ? { isIntranet: meta.isIntranet } : {}),
          ...(meta.listenHost ? { listenHost: meta.listenHost } : {}),
          ...(meta.listenPort ? { listenPort: meta.listenPort } : {}),
          ...(meta.manageCommand ? { manageCommand: meta.manageCommand } : {}),
          ...(meta.logPath ? { logPath: meta.logPath } : {}),
          ...(meta.codeCommand ? { codeCommand: meta.codeCommand } : {}),
          ...(Array.isArray(meta.notices) && meta.notices.length ? { notices: meta.notices } : {}),
        });
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: url });
        return { ok: true, connected: true, url, deviceId: joined.deviceId || "", chiefSynced };
      }

      if (name === "setup_local_server") {
        const started = await setup.startLocal();
        emit(session.id, {
          type: "connected_card",
          mode: "local",
          url: started.hub?.url || "http://127.0.0.1:8787",
          hub: started.hub,
          deviceId: started.deviceId || "",
          chiefSynced: Boolean(setup.getModelConfigInternal?.()),
        });
        emit(session.id, { type: "tool_done", tool: name, ok: true });
        return { ok: true, mode: "local", url: started.hub?.url || "http://127.0.0.1:8787" };
      }

      if (name === "diagnose_server") {
        const payload = resolveSshArgs(session, args);
        const diag = await setup.diagnoseServer(payload);
        emit(session.id, {
          type: "tool_done",
          tool: name,
          ok: true,
          summary: `core:${diag.services?.core || "unknown"} · ${diag.serviceManager || "unknown"}`,
        });
        return diag;
      }

      if (name === "mint_server_code") {
        const payload = {
          ...resolveSshArgs(session, args),
          ...(args.mode ? { mode: String(args.mode) } : {}),
          ...(args.ttlSeconds ? { ttlSeconds: Number(args.ttlSeconds) } : {}),
          ...(args.urlOverride ? { urlOverride: String(args.urlOverride).trim() } : {}),
        };
        const minted = await setup.mintServerCode(payload);
        emit(session.id, {
          type: "tool_done",
          tool: name,
          ok: true,
          summary: minted.url || "minted",
        });
        return minted;
      }

      emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_UNKNOWN_TOOL" });
      return { ok: false, error: "E_UNKNOWN_TOOL" };
    } catch (err) {
      const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_TOOL_FAILED");
      const detail = scrubForUi(session, err?.detail || err?.message || code).slice(0, 800);
      emit(session.id, { type: "tool_done", tool: name, ok: false, error: code });
      return { ok: false, error: code, ...(err?.phase ? { phase: err.phase } : {}), detail };
    }
  }

  async function callAnthropic(modelCfg, systemPrompt, messages) {
    const bare = modelCfg.url.replace(/\/+$/, "");
    const endpoint = bare.endsWith("/v1") ? `${bare}/messages` : `${bare}/v1/messages`;
    const tools = TOOL_SPECS.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
    const r = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": modelCfg.key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: modelCfg.model,
        max_tokens: 2048,
        system: systemPrompt,
        tools,
        messages,
      }),
      signal: AbortSignal.timeout(90_000),
      redirect: "error",
    });
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      throw new Error(`Model API error (${r.status}): ${body.slice(0, 200)}`);
    }
    const j = await r.json();
    const content = Array.isArray(j?.content) ? j.content : [];
    const textParts = [];
    const toolCalls = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") textParts.push(block.text);
      else if (block?.type === "tool_use") {
        toolCalls.push({ id: block.id, name: block.name, args: block.input || {} });
      }
    }
    return {
      text: textParts.join("\n").trim(),
      toolCalls,
      rawAssistantMessage: { role: "assistant", content },
    };
  }

  async function callOpenAi(modelCfg, systemPrompt, messages) {
    const bare = modelCfg.url.replace(/\/+$/, "");
    const endpoint = `${bare}/chat/completions`;
    const tools = TOOL_SPECS.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    const r = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${modelCfg.key}`,
      },
      body: JSON.stringify({
        model: modelCfg.model,
        max_tokens: 2048,
        messages: [{ role: "system", content: systemPrompt }, ...messages],
        tools,
      }),
      signal: AbortSignal.timeout(90_000),
      redirect: "error",
    });
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      throw new Error(`Model API error (${r.status}): ${body.slice(0, 200)}`);
    }
    const j = await r.json();
    const msg = j?.choices?.[0]?.message || {};
    const text = typeof msg.content === "string" ? msg.content.trim() : "";
    const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const toolCalls = rawToolCalls.map((tc) => {
      let parsedArgs = {};
      try { parsedArgs = JSON.parse(tc?.function?.arguments || "{}"); } catch { parsedArgs = {}; }
      return { id: tc.id || ("tc_" + randomBytes(4).toString("hex")), name: tc?.function?.name || "", args: parsedArgs };
    });
    return {
      text,
      toolCalls,
      rawAssistantMessage: {
        role: "assistant",
        content: msg.content ?? null,
        ...(rawToolCalls.length ? { tool_calls: rawToolCalls } : {}),
      },
    };
  }

  async function callLocalCli(session, systemPrompt) {
    const transcript = session.cliHistory
      .map((m) => `${m.role.toUpperCase()}: ${m.text}`)
      .join("\n\n");
    const toolDoc = TOOL_SPECS.map((t) => `- ${t.name}: ${t.description} | args=${JSON.stringify(t.parameters)}`).join("\n");
    const prompt = [
      systemPrompt,
      "",
      "## Output Format (STRICT JSON ONLY)",
      "Reply with a SINGLE JSON object and nothing else (no markdown code fence):",
      '{"reply": "message to user (optional when calling a tool)", "tool_call": {"name": "tool_name", "args": {...}} | null}',
      "",
      "Available tools:",
      toolDoc,
      "",
      "Conversation so far:",
      transcript,
    ].join("\n");

    let rawOut;
    if (typeof runCliImpl === "function") {
      rawOut = await runCliImpl(session.cliId, prompt);
    } else {
      const agents = await setup.scanAgents();
      const found = agents.find((a) => a.id === session.cliId && a.installed && a.path);
      if (!found?.path) throw new Error("E_AGENT_UNAVAILABLE");
      const bin = found.path;
      let codexOutFile = null;
      let cliArgs;
      if (session.cliId === "claude") {
        cliArgs = ["-p", prompt, "--output-format", "text", "--no-session-persistence", "--tools", ""];
      } else {
        codexOutFile = path.join(os.tmpdir(), `aa-codex-${randomBytes(6).toString("hex")}.txt`);
        cliArgs = ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-o", codexOutFile, prompt];
      }
      try {
        rawOut = await new Promise((resolve, reject) => {
          const env = buildLocalTerminalEnv({ baseEnv: process.env, home: os.homedir() });
          execFile(bin, cliArgs, { encoding: "utf8", timeout: 90_000, maxBuffer: 2 * 1024 * 1024, env }, (err, stdout, stderr) => {
            if (err) {
              reject(new Error((stderr || err.message || "CLI failed").slice(0, 300)));
              return;
            }
            if (codexOutFile && fs.existsSync(codexOutFile)) {
              try {
                const fileOut = fs.readFileSync(codexOutFile, "utf8").trim();
                if (fileOut) {
                  resolve(fileOut);
                  return;
                }
              } catch { /* fallback to stdout */ }
            }
            resolve(stdout);
          });
        });
      } finally {
        if (codexOutFile) {
          try { fs.unlinkSync(codexOutFile); } catch { /* ignore */ }
        }
      }
    }

    const trimmed = String(rawOut ?? "").trim();
    const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { text: trimmed, toolCalls: [] };
    }
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const text = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
      const tc = parsed.tool_call && typeof parsed.tool_call.name === "string"
        ? [{ id: "cli_" + randomBytes(4).toString("hex"), name: parsed.tool_call.name, args: parsed.tool_call.args || {} }]
        : [];
      return { text, toolCalls: tc };
    } catch {
      return { text: trimmed, toolCalls: [] };
    }
  }

  async function runAgentTurn(session) {
    if (session.closed) return;
    emit(session.id, { type: "thinking", active: true });
    try {
      const maxSteps = 20;
      for (let step = 0; step < maxSteps; step++) {
        if (session.closed) return;
        let res;
        if (session.engine === "cli") {
          res = await callLocalCli(session, session.systemPrompt);
        } else {
          const modelCfg = setup.getModelConfigInternal();
          if (!modelCfg) throw new Error("E_MODEL_REQUIRED");
          res = modelCfg.protocol === "anthropic"
            ? await callAnthropic(modelCfg, session.systemPrompt, session.messages)
            : await callOpenAi(modelCfg, session.systemPrompt, session.messages);
        }

        if (res.text) {
          emit(session.id, { type: "assistant_message", text: res.text });
        }

        if (!res.toolCalls || res.toolCalls.length === 0) {
          if (session.engine === "cli") {
            session.cliHistory.push({ role: "assistant", text: res.text || "" });
          } else if (res.rawAssistantMessage) {
            session.messages.push(res.rawAssistantMessage);
          }
          break;
        }

        if (session.engine === "cli") {
          if (res.text) session.cliHistory.push({ role: "assistant", text: res.text });
          for (const tc of res.toolCalls) {
            const out = await executeTool(session, tc.name, tc.args);
            session.cliHistory.push({
              role: "tool",
              text: `${tc.name} => ${JSON.stringify(out)}`,
            });
          }
        } else {
          session.messages.push(res.rawAssistantMessage);
          const modelCfg = setup.getModelConfigInternal();
          if (modelCfg?.protocol === "anthropic") {
            const toolResults = [];
            for (const tc of res.toolCalls) {
              const out = await executeTool(session, tc.name, tc.args);
              toolResults.push({
                type: "tool_result",
                tool_use_id: tc.id,
                content: JSON.stringify(out),
              });
            }
            session.messages.push({ role: "user", content: toolResults });
          } else {
            for (const tc of res.toolCalls) {
              const out = await executeTool(session, tc.name, tc.args);
              session.messages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify(out),
              });
            }
          }
        }
      }
    } catch (err) {
      const safeMsg = scrubForUi(session, err?.message || "Setup assistant error").slice(0, 300);
      emit(session.id, { type: "error", message: safeMsg });
    } finally {
      emit(session.id, { type: "thinking", active: false });
    }
  }

  async function start(input = {}) {
    const mode = ["install-remote", "manage-server", "setup-local"].includes(input.mode)
      ? input.mode
      : "install-remote";
    const lang = input.lang === "en" ? "en" : "zh";
    const engine = input.engine === "cli" ? "cli" : "api";
    const cliId = input.cliId === "codex" ? "codex" : "claude";

    if (engine === "api" && !setup.getModelConfigInternal?.()) {
      throw new Error("E_MODEL_REQUIRED");
    }

    const id = "bs_" + randomBytes(8).toString("hex");
    const session = {
      id,
      mode,
      lang,
      engine,
      cliId,
      systemPrompt: buildSystemPrompt({ mode, lang }),
      messages: [],
      cliHistory: [],
      secretList: [],
      closed: false,
      busy: false,
    };
    sessions.set(id, session);

    const kickoff = lang === "zh"
      ? (mode === "manage-server"
        ? "请先扫描我的本机与已连接服务器环境，用简洁的中文告诉我当前信息，并问我想做什么维护、排查或重新获取连接码/令牌。"
        : mode === "setup-local"
          ? "我想在当前电脑安装并配置本地版 AnywhereAI，请先扫描环境并用简洁的中文说明本地版特性（默认无多端同步、关机暂停），问我是否直接启动或有目录配置需求。"
          : "请先扫描我的本机 SSH 环境，然后用最简洁的中文告诉我：可以直接选扫描到的 SSH 主机，也可以直接在对话里发我个人服务器的 IP、用户名、密码或私钥（说明去哪找），由你直接通过 SSH 和终端帮我部署、排障并连上。")
      : (mode === "manage-server"
        ? "Scan my local environment and connected server info first, briefly summarize it, and ask whether I want to diagnose an issue, fix a conflict, mint a fresh code/token, or reconfigure the server."
        : mode === "setup-local"
          ? "I want to set up Local Edition of AnywhereAI on this computer. Scan my environment, briefly note its local-only characteristics, and ask if I'm ready to start."
          : "Scan my local SSH environment first, then concisely let me know I can either pick a detected SSH host or directly share my server IP, username, and password/key in chat (with a quick hint where to find them) so you can deploy, troubleshoot, and connect it over SSH.");

    if (engine === "cli") {
      session.cliHistory.push({ role: "user", text: kickoff });
    } else {
      session.messages.push({ role: "user", content: kickoff });
    }

    session.busy = true;
    void runAgentTurn(session).finally(() => { session.busy = false; });
    return { sessionId: id, mode, engine };
  }

  async function send({ sessionId, text }) {
    const session = sessions.get(sessionId);
    if (!session || session.closed) throw new Error("E_SESSION_NOT_FOUND");
    const clean = String(text ?? "").trim();
    if (!clean) return { ok: true };
    if (session.busy) throw new Error("E_BUSY");
    if (session.engine === "cli") {
      session.cliHistory.push({ role: "user", text: clean });
    } else {
      session.messages.push({ role: "user", content: clean });
    }
    session.busy = true;
    void runAgentTurn(session).finally(() => { session.busy = false; });
    return { ok: true };
  }

  // Kept as no-op IPC compatibility shims; conversational flow no longer uses blocking popup cards.
  async function submitSecret() { return { ok: true }; }
  async function submitConfirm() { return { ok: true }; }

  async function close({ sessionId }) {
    const session = sessions.get(sessionId);
    if (!session) return { ok: true };
    session.closed = true;
    session.secretList.length = 0;
    sessions.delete(sessionId);
    return { ok: true };
  }

  function closeAll() {
    for (const id of [...sessions.keys()]) void close({ sessionId: id });
  }

  return {
    start,
    send,
    submitSecret,
    submitConfirm,
    close,
    closeAll,
  };
}

module.exports = { createBootstrapAgentManager, TOOL_SPECS };
