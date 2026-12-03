"use strict";

/**
 * Lightweight, zero-Postgres Bootstrap Setup Agent running directly in Electron main process.
 *
 * Security & UX invariants:
 * - Launches in <10ms without starting embedded PostgreSQL or local Core.
 * - Supports both user-configured Model API (Anthropic / OpenAI Chat Completions / OpenAI Responses)
 *   AND local already-authenticated CLI agents (Claude Code / Codex) with zero API key.
 * - Passwords, passphrases, sudo passwords, and pasted private keys NEVER enter LLM messages,
 *   tool results, or logs: `request_secret_card` renders a native UI card that delivers secrets
 *   straight into an ephemeral main-process Map referenced only by opaque `cred_<n>` handles.
 * - `install_remote_server` enforces an explicit user confirmation gate via `request_install_confirm`.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { execFile } = require("node:child_process");
const { scrubSecrets } = require("./server-provisioner.cjs");

const TOOL_SPECS = [
  {
    name: "scan_local_env",
    description:
      "Read-only scan of the user's computer: OS/arch, ~/.ssh/config host aliases, SSH private key paths (paths only, never contents), current AnywhereAI connection mode/URL, previously managed server coordinates (if any), and whether a Model API is configured.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "request_secret_card",
    description:
      "Ask the user to securely enter sensitive SSH credentials via a native locked card inside the chat UI. NEVER ask the user to type passwords, passphrases, or private key text as chat messages — ALWAYS use this tool instead. Returns an opaque credentialRef (e.g. 'cred_1') that you pass to probe_server and install_remote_server.",
    parameters: {
      type: "object",
      properties: {
        hostLabel: { type: "string", description: "Target host IP, domain, or alias to display on the card." },
        user: { type: "string", description: "SSH username (e.g. root or ubuntu)." },
        fields: {
          type: "array",
          items: { type: "string", enum: ["password", "sudoPassword", "passphrase", "keyPaste"] },
          description: "Which secret inputs to show (e.g. ['password'] or ['keyPaste'] or ['sudoPassword']).",
        },
        reason: { type: "string", description: "Short plain-language reason shown on the card." },
      },
      required: ["hostLabel", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "probe_server",
    description:
      "Run a strictly read-only SSH preflight check on the target Linux server (OS, distro, CPU arch, RAM, disk, systemd vs container/non-systemd supervisor, intranet vs public network topology, curl/tar, sudo privilege, existing AnywhereAI install, firewall ports, SSH host key fingerprint, blockers, warnings, planned changes). Never modifies the remote server.",
    parameters: {
      type: "object",
      properties: {
        authMode: { type: "string", enum: ["alias", "keyFile", "keyPaste", "password"] },
        sshAlias: { type: "string" },
        host: { type: "string" },
        user: { type: "string" },
        port: { type: "integer" },
        keyPath: { type: "string" },
        domain: { type: "string" },
        tunnel: { type: "string", enum: ["none", "tailscale", "cloudflare"] },
        noTls: { type: "boolean" },
        intranet: { type: "boolean", description: "Optional override for direct intranet HTTP mode (auto-detected when omitted)." },
        servicePort: { type: "integer", description: "Optional Core HTTP/WebSocket listen port (default 8787)." },
        credentialRef: { type: "string", description: "Opaque handle returned by request_secret_card." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "request_install_confirm",
    description:
      "Show an explicit confirmation card listing every modification that will be made on the server (install/upgrade /opt/anywhereai, systemd or lightweight container supervisor services, HTTPS/IP-cert/intranet-HTTP/tunnel, data directory) and wait for the user to click Confirm. MUST be called and approved before install_remote_server.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target host summary (e.g. root@47.x.x.x)." },
        tlsSummary: { type: "string", description: "How access/HTTPS will be configured (e.g. automatic public IP HTTPS, domain HTTPS, direct intranet HTTP with no tunnel/VPN, or Tailscale)." },
        actions: {
          type: "array",
          items: { type: "string" },
          description: "Concise bullet list of changes that will happen on the server.",
        },
        warnings: {
          type: "array",
          items: { type: "string" },
          description: "Optional warnings (e.g. container non-systemd supervisor mode, intranet direct HTTP mode, existing install upgrade, low memory, firewall ports).",
        },
      },
      required: ["target", "tlsSummary", "actions"],
      additionalProperties: false,
    },
  },
  {
    name: "install_remote_server",
    description:
      "Install or upgrade the unified AnywhereAI server (Core + Web + 7x24 Chief Super Agent + HTTPS or direct intranet HTTP) over SSH. Automatically supports both systemd VMs and non-systemd containers (Docker/WSL/devboxes). Streams live progress to the chat UI. Requires prior approval via request_install_confirm.",
    parameters: {
      type: "object",
      properties: {
        authMode: { type: "string", enum: ["alias", "keyFile", "keyPaste", "password"] },
        sshAlias: { type: "string" },
        host: { type: "string" },
        user: { type: "string" },
        port: { type: "integer" },
        keyPath: { type: "string" },
        domain: { type: "string", description: "Optional custom domain for Caddy HTTPS." },
        tunnel: { type: "string", enum: ["none", "tailscale", "cloudflare"] },
        publicUrl: { type: "string" },
        mirror: { type: "string", description: "Optional GitHub mirror prefix for restricted networks (e.g. https://ghfast.top/)." },
        noTls: { type: "boolean" },
        intranet: { type: "boolean", description: "Optional override for direct intranet HTTP mode (auto-detected when omitted)." },
        servicePort: { type: "integer", description: "Optional Core HTTP/WebSocket listen port (default 8787)." },
        credentialRef: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "connect_client_and_sync",
    description:
      "Automatically connect this desktop client to the newly installed server using its one-time deviceCode, sync the user's configured Model API to the remote server's Chief (Super Agent) so it activates immediately, and render a Connected + Mobile QR Code + Environment Notice card in chat.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        deviceCode: { type: "string" },
        clientCode: { type: "string" },
        deepLink: { type: "string" },
        tlsMode: { type: "string" },
        deviceName: { type: "string" },
        allowInsecureHttp: { type: "boolean" },
        syncModelApi: { type: "boolean", description: "Defaults to true when a Model API is configured." },
      },
      required: ["url", "deviceCode"],
      additionalProperties: false,
    },
  },
  {
    name: "setup_local_server",
    description:
      "Start the built-in local all-in-one AnywhereAI server on this computer (zero external server required) and verify it is ready.",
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
      "你是 AnywhereAI 的专属安装与服务器配置助手，运行在用户的桌面端内部。",
      "你的目标是让用户「不用填复杂表单、最少对话轮次」完成配置，并确保手机和电脑都能顺畅使用。",
      "",
      `当前任务模式：${
        mode === "manage-server"
          ? "维护或重新配置已连接的服务器（如升级版本、绑定域名 HTTPS、改用 Tailscale、排查连接问题）"
          : mode === "setup-local"
            ? "协助安装与配置本机一体版（全本地运行，也可帮用户解答目录位置或迁移到远程服务器）"
            : "部署一台新的远程 AnywhereAI 个人服务器（并自动连上本机电脑 + 给出手机扫码）"
      }。`,
      "",
      "## 核心行为准则",
      "1. **先静默扫描环境**：会话开始先调用 `scan_local_env`，了解本机已有的 `~/.ssh/config` 主机、SSH 私钥路径、已有连接与模型配置。不要重复问用户已经能扫到的信息。",
      "2. **一次只问最少的关键信息**：如果用户还没给服务器地址，用 1–2 句自然语言追问（如：服务器 IP/主机名或 SSH 别名、用户名、有没有域名）。",
      "   - **公网 Linux 服务器（无域名）**：默认走公网 IP 自动签发 Let's Encrypt 短期 HTTPS 证书（无需买域名、无需装 Tailscale，手机可直接连）；若国内未备案机或 80/443 被封禁（且是个人主机），再建议切到 `tunnel: 'tailscale'`。",
      "   - **容器 / 无 systemd 环境（Docker、云开发机、WSL 等）**：原生支持！探测结果不会再阻塞，会自动改用轻量后台守护进程（`/opt/anywhereai/bin/anywhereai-ctl`）托管；安装前与安装完成后都要明确告知用户管理命令及「容器重启/重建后需重新执行启动命令」。",
      "   - **公司内网 / 私有网络环境**：自动探测并采用纯内网 HTTP/WebSocket 直连（监听 `0.0.0.0:<端口>`，默认 8787，可传 `servicePort` 指定内网放行的合规端口）。**在内网/受管控环境严禁建议或启用 `ssh -L/-D/-R` 端口转发或 Tailscale/Cloudflare 等 VPN/穿透隧道**，以免触碰安全红线！安装完成后必须明确告知用户：已按内网直连模式安装（零隧道/零 VPN）、监听端口、管理命令及手机 App 需受信任 HTTPS 的限制。",
      "3. **严禁在聊天中索要密码或私钥原文**：凡是需要 SSH 密码、sudo 密码、私钥口令或粘贴私钥，**必须调用 `request_secret_card`** 让用户在原生加密卡片里输入。绝不要让用户在聊天框里打密码！",
      "4. **先只读探测，再显式确认，最后安装**：",
      "   - 拿到连接方式后先调 `probe_server`；把系统/容器环境/内网或公网/内存/磁盘/权限/端口要点简明告诉用户；若有阻塞项（如缺 sudo 密码、私钥权限不对），先帮用户解决。",
      "   - 准备安装前必须调用 `request_install_confirm` 列出将进行的改动与环境注意事项（含容器无 systemd 托管或内网直连说明），等用户点击确认后再调 `install_remote_server`。",
      "   - 如果目标服务器在国内或下载 GitHub 较慢，可传 `mirror: 'https://ghfast.top/'`（脚本本身也内置自动回退）。",
      "5. **装完一步到位自动连接并告知环境详情**：`install_remote_server` 成功后，若 `healthCheck.reachable` 为 true，立刻调用 `connect_client_and_sync` 自动接入（内网 HTTP 直连时传 `allowInsecureHttp: true`）并把模型 API 同步给远端总管；若内网端口被拦截导致 `intranetPortBlocked: true`，切勿建议 `ssh -L`，改为提醒用户更换内网放行的合规端口（`servicePort`）重跑或联系管理员放行端口。最后用 3–5 句简明交代安装模式（容器托管命令 / 内网直连无隧道说明 / 手机接入条件）。",
      "6. **本地版路径**：如果用户改为想先用本地版（或当前就是 `setup-local` 模式），确认后调用 `setup_local_server` 一键启动即可。",
      "7. 语气简洁、友好、少术语，每次回复控制在 3–5 句以内。",
    ].join("\n");
  }
  return [
    "You are the built-in AnywhereAI Setup & Server Configuration Assistant running inside the user's desktop app.",
    "Your goal is to get the user fully set up with zero daunting forms and minimal back-and-forth, with both desktop and mobile working smoothly.",
    "",
    `Current mode: ${
      mode === "manage-server"
        ? "Maintain or reconfigure an already-connected server (upgrade, bind domain HTTPS, switch to Tailscale, diagnose issues)"
        : mode === "setup-local"
          ? "Set up and customize local all-in-one mode on this computer"
          : "Deploy a personal 24/7 remote Linux AnywhereAI server, auto-connect this desktop, and show the mobile QR code"
    }.`,
    "",
    "## Core Rules",
    "1. Call `scan_local_env` first so you already know existing `~/.ssh/config` aliases, SSH key paths, current mode, and managed server info.",
    "2. Ask concise, minimal follow-ups. Adapt automatically to the detected environment:",
    "   - Public-IP Linux VPS without a domain: default to automatic Let's Encrypt shortlived public-IP HTTPS (zero domain, zero VPN, phone-ready). Only suggest `tunnel: 'tailscale'` on personal hosts if ports 80/443 are blocked.",
    "   - Container / non-systemd Linux host (Docker, cloud devbox, WSL): supported natively via the built-in lightweight supervisor (`/opt/anywhereai/bin/anywhereai-ctl`). Explain this clearly before confirmation and after installation (including that container restarts require running `anywhereai-ctl start`).",
    "   - Corporate intranet / private-network host: auto-detected and installed in direct intranet HTTP/WebSocket mode (`0.0.0.0:<servicePort>`, default 8787). NEVER suggest or enable `ssh -L/-D/-R` port forwarding or VPN/Tailscale/Cloudflare tunnels on corporate/intranet hosts. After install, explicitly inform the user about direct intranet HTTP mode (zero tunnels/VPN), management command, allowed port adjustment if blocked, and mobile HTTPS requirements.",
    "3. NEVER ask the user to type SSH passwords, passphrases, sudo passwords, or private key text into chat. ALWAYS call `request_secret_card` to collect secrets natively in main-process memory.",
    "4. Always run read-only `probe_server` first, explain the detected environment (including container/intranet findings) briefly, then call `request_install_confirm` before calling `install_remote_server`.",
    "5. Immediately after `install_remote_server` succeeds, if reachable call `connect_client_and_sync` (passing `allowInsecureHttp: true` for verified intranet HTTP) to auto-connect this desktop, sync Model API to remote Chief, and display post-install environment notices. If `intranetPortBlocked` is true, never recommend `ssh -L`; suggest re-running with an allowed intranet `servicePort` instead.",
    "6. If the user wants local all-in-one mode, call `setup_local_server`.",
    "7. Keep replies short, calm, and jargon-free (3-5 sentences).",
  ].join("\n");
}

function createBootstrapAgentManager({ setup, emitEvent, fetchImpl = globalThis.fetch, runCliImpl }) {
  const sessions = new Map();

  function emit(sessionId, payload) {
    try {
      emitEvent?.({ sessionId, ...payload });
    } catch { /* renderer closed */ }
  }

  function wipeSessionSecrets(session) {
    for (const [k, rec] of session.secretVault.entries()) {
      if (rec && typeof rec === "object") {
        rec.password = "";
        rec.sudoPassword = "";
        rec.passphrase = "";
        rec.keyContent = "";
      }
      session.secretVault.delete(k);
    }
    session.secretList.length = 0;
  }

  function scrubForSession(session, text) {
    return scrubSecrets(String(text ?? ""), session.secretList);
  }

  function resolveSshArgs(session, args) {
    const out = {
      ...(args.authMode ? { authMode: args.authMode } : {}),
      ...(args.sshAlias ? { sshAlias: String(args.sshAlias).trim() } : {}),
      ...(args.host ? { host: String(args.host).trim() } : {}),
      ...(args.user ? { user: String(args.user).trim() } : {}),
      ...(args.port ? { port: Number(args.port) } : {}),
      ...(args.keyPath ? { keyPath: String(args.keyPath).trim() } : {}),
      ...(args.domain ? { domain: String(args.domain).trim() } : {}),
      ...(args.tunnel ? { tunnel: String(args.tunnel).trim() } : {}),
      ...(args.publicUrl ? { publicUrl: String(args.publicUrl).trim() } : {}),
      ...(args.mirror ? { mirror: String(args.mirror).trim() } : {}),
      ...(args.noTls === true ? { noTls: true } : {}),
      ...(typeof args.intranet === "boolean" ? { intranet: args.intranet } : {}),
      ...(args.servicePort ? { servicePort: Number(args.servicePort) } : {}),
    };
    if (args.credentialRef && session.secretVault.has(args.credentialRef)) {
      const sec = session.secretVault.get(args.credentialRef);
      if (sec.password) out.password = sec.password;
      if (sec.sudoPassword) out.sudoPassword = sec.sudoPassword;
      if (sec.passphrase) out.passphrase = sec.passphrase;
      if (sec.keyContent) out.keyContent = sec.keyContent;
      if (!out.authMode) {
        if (sec.password) out.authMode = "password";
        else if (sec.keyContent) out.authMode = "keyPaste";
      }
    }
    return out;
  }

  async function executeTool(session, name, rawArgs) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    emit(session.id, { type: "tool_start", tool: name });

    try {
      if (name === "scan_local_env") {
        const st = await setup.status();
        const result = {
          os: process.platform,
          arch: process.arch,
          hostname: os.hostname(),
          mode: st.mode || "unconfigured",
          serverUrl: st.serverUrl || null,
          modelConfigured: Boolean(st.model?.configured),
          modelName: st.model?.model || null,
          managedServer: st.managedServer || null,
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

      if (name === "request_secret_card") {
        const requestId = "sec_" + randomBytes(6).toString("hex");
        const fields = Array.isArray(args.fields) && args.fields.length
          ? args.fields.filter((f) => ["password", "sudoPassword", "passphrase", "keyPaste"].includes(f))
          : ["password"];
        const waitSecret = new Promise((resolve) => {
          session.pendingSecrets.set(requestId, resolve);
        });
        emit(session.id, {
          type: "secret_card",
          requestId,
          hostLabel: String(args.hostLabel || ""),
          user: String(args.user || "root"),
          fields,
          reason: String(args.reason || ""),
        });
        const response = await waitSecret;
        session.pendingSecrets.delete(requestId);
        if (!response || response.canceled) {
          emit(session.id, { type: "tool_done", tool: name, ok: false });
          return { ok: false, canceled: true };
        }
        const credRef = `cred_${++session.credSeq}`;
        const secRecord = {
          password: typeof response.password === "string" ? response.password : "",
          sudoPassword: typeof response.sudoPassword === "string" ? response.sudoPassword : "",
          passphrase: typeof response.passphrase === "string" ? response.passphrase : "",
          keyContent: typeof response.keyContent === "string" ? response.keyContent : "",
          createdAt: Date.now(),
        };
        session.secretVault.set(credRef, secRecord);
        for (const v of [secRecord.password, secRecord.sudoPassword, secRecord.passphrase, secRecord.keyContent]) {
          if (v) session.secretList.push(v);
        }
        const providedFields = Object.entries(secRecord)
          .filter(([k, v]) => k !== "createdAt" && typeof v === "string" && v.length > 0)
          .map(([k]) => k);
        emit(session.id, { type: "tool_done", tool: name, ok: true });
        return { ok: true, credentialRef: credRef, providedFields };
      }

      if (name === "probe_server") {
        const payload = resolveSshArgs(session, args);
        const probe = await setup.probeServer(payload);
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: `${probe.system.distro} (${probe.system.arch})` });
        return probe;
      }

      if (name === "request_install_confirm") {
        const requestId = "cfm_" + randomBytes(6).toString("hex");
        const target = String(args.target || "");
        const waitConfirm = new Promise((resolve) => {
          session.pendingConfirms.set(requestId, resolve);
        });
        emit(session.id, {
          type: "confirm_card",
          requestId,
          target,
          tlsSummary: String(args.tlsSummary || ""),
          actions: Array.isArray(args.actions) ? args.actions.map(String) : [],
          warnings: Array.isArray(args.warnings) ? args.warnings.map(String) : [],
        });
        const approved = await waitConfirm;
        session.pendingConfirms.delete(requestId);
        if (approved) {
          session.confirmedInstall = true;
          emit(session.id, { type: "tool_done", tool: name, ok: true });
          return { approved: true };
        }
        emit(session.id, { type: "tool_done", tool: name, ok: false });
        return { approved: false };
      }

      if (name === "install_remote_server") {
        if (!session.confirmedInstall) {
          emit(session.id, { type: "tool_done", tool: name, ok: false });
          return {
            ok: false,
            error: "E_CONFIRMATION_REQUIRED",
            message: "You must call request_install_confirm and get user approval before calling install_remote_server.",
          };
        }
        const payload = { ...resolveSshArgs(session, args), confirmed: true };
        const result = await setup.provisionServer(payload);
        session.confirmedInstall = false;
        session.lastInstallMeta = {
          serviceManager: result.serviceManager,
          containerType: result.containerType,
          isIntranet: result.isIntranet,
          listenHost: result.listenHost,
          listenPort: result.listenPort,
          manageCommand: result.manageCommand,
          logPath: result.logPath,
          notices: Array.isArray(result.notices) ? result.notices : [],
        };
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: result.url });
        return result;
      }

      if (name === "connect_client_and_sync") {
        const url = String(args.url || "").trim();
        const deviceCode = String(args.deviceCode || "").trim();
        if (!url || !deviceCode) {
          emit(session.id, { type: "tool_done", tool: name, ok: false });
          return { ok: false, error: "E_VALIDATION" };
        }
        const joined = await setup.joinRemote({
          url,
          code: deviceCode,
          ...(args.deviceName ? { deviceName: String(args.deviceName) } : {}),
          allowInsecureHttp: args.allowInsecureHttp === true,
        });
        let chiefSynced = false;
        if (args.syncModelApi !== false) {
          const syncRes = await setup.syncModelToServer().catch(() => ({ synced: false }));
          chiefSynced = Boolean(syncRes?.synced);
        }
        // Wipe ephemeral SSH secrets once server is installed & connected.
        wipeSessionSecrets(session);
        const meta = session.lastInstallMeta || {};
        emit(session.id, {
          type: "connected_card",
          mode: "remote",
          url,
          hub: joined.hub,
          deviceId: joined.deviceId,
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
          ...(Array.isArray(meta.notices) && meta.notices.length ? { notices: meta.notices } : {}),
        });
        emit(session.id, { type: "tool_done", tool: name, ok: true });
        return { ok: true, connected: true, url, deviceId: joined.deviceId, chiefSynced };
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

      emit(session.id, { type: "tool_done", tool: name, ok: false });
      return { ok: false, error: "E_UNKNOWN_TOOL" };
    } catch (err) {
      const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_TOOL_FAILED");
      const detail = scrubForSession(session, err?.detail || err?.message || code).slice(0, 500);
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
        max_tokens: 1536,
        system: systemPrompt,
        tools,
        messages,
      }),
      signal: AbortSignal.timeout(60_000),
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
        max_tokens: 1536,
        messages: [{ role: "system", content: systemPrompt }, ...messages],
        tools,
      }),
      signal: AbortSignal.timeout(60_000),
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
          const env = { ...process.env };
          delete env.ELECTRON_RUN_AS_NODE;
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
      const maxSteps = 8;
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
          const safeText = scrubForSession(session, res.text);
          emit(session.id, { type: "assistant_message", text: safeText });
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
              text: `${tc.name} => ${scrubForSession(session, JSON.stringify(out))}`,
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
                content: scrubForSession(session, JSON.stringify(out)),
              });
            }
            session.messages.push({ role: "user", content: toolResults });
          } else {
            for (const tc of res.toolCalls) {
              const out = await executeTool(session, tc.name, tc.args);
              session.messages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: scrubForSession(session, JSON.stringify(out)),
              });
            }
          }
        }
      }
    } catch (err) {
      const safeMsg = scrubForSession(session, err?.message || "Setup assistant error").slice(0, 300);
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
      secretVault: new Map(),
      secretList: [],
      credSeq: 0,
      pendingSecrets: new Map(),
      pendingConfirms: new Map(),
      confirmedInstall: false,
      closed: false,
      busy: false,
    };
    sessions.set(id, session);

    const kickoff = lang === "zh"
      ? (mode === "manage-server"
        ? "请先扫描我的本机与已连接服务器环境，简短告诉我当前服务器信息，并问我想做什么维护或配置（如绑定域名 HTTPS、升级版本、切换 Tailscale 或排查故障）。"
        : mode === "setup-local"
          ? "我想在当前电脑配置本地版 AnywhereAI，请先扫描环境并告诉我是否可以直接启动，或帮我确认数据目录/迁移需求。"
          : "请先扫描我的本机 SSH 环境，然后用最简洁的话问我目标服务器信息，帮我一步步配置好远程 AnywhereAI 服务器。")
      : (mode === "manage-server"
        ? "Scan my local environment and connected server info first, briefly summarize it, and ask what maintenance or reconfiguration I need."
        : mode === "setup-local"
          ? "I want to set up local all-in-one AnywhereAI on this computer. Scan my environment and guide me concisely."
          : "Scan my local SSH environment first, then concisely ask for my target server details so you can set up my remote AnywhereAI server.");

    if (engine === "cli") {
      session.cliHistory.push({ role: "user", text: kickoff });
    } else {
      session.messages.push({ role: "user", content: kickoff });
    }

    // Kick off opening turn asynchronously so start() returns sessionId immediately.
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

  async function submitSecret({ sessionId, requestId, secrets, canceled }) {
    const session = sessions.get(sessionId);
    if (!session) throw new Error("E_SESSION_NOT_FOUND");
    const resolve = session.pendingSecrets.get(requestId);
    if (!resolve) return { ok: false };
    resolve(canceled ? { canceled: true } : { ...(secrets || {}), canceled: false });
    return { ok: true };
  }

  async function submitConfirm({ sessionId, requestId, approved }) {
    const session = sessions.get(sessionId);
    if (!session) throw new Error("E_SESSION_NOT_FOUND");
    const resolve = session.pendingConfirms.get(requestId);
    if (!resolve) return { ok: false };
    resolve(Boolean(approved));
    return { ok: true };
  }

  async function close({ sessionId }) {
    const session = sessions.get(sessionId);
    if (!session) return { ok: true };
    session.closed = true;
    for (const resolve of session.pendingSecrets.values()) resolve({ canceled: true });
    for (const resolve of session.pendingConfirms.values()) resolve(false);
    session.pendingSecrets.clear();
    session.pendingConfirms.clear();
    wipeSessionSecrets(session);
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
