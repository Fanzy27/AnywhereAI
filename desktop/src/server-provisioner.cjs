"use strict";

/**
 * Guided server probe & installation over SSH.
 *
 * Security invariants:
 * - Passwords, passphrases, and pasted private keys are NEVER written to logs, error messages,
 *   progress events, CLI argv, or persistent files.
 * - Password / passphrase delivery uses OpenSSH SSH_ASKPASS + SSH_ASKPASS_REQUIRE=force with an
 *   ephemeral 0700 askpass helper script that reads the secret strictly from a child-only env var.
 * - Pasted private keys live only in a 0600 temp file inside a 0700 temp directory, overwritten
 *   with zeroes and deleted in `finally`.
 * - Non-root `sudo -S` reads the password over stdin only; it never appears in remote shell argv.
 * - `provisionServer` refuses to mutate the server unless `input.confirmed === true`.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dns = require("node:dns");
const { spawn } = require("node:child_process");

const {
  DEFAULT_SERVER_INSTALLER_URL,
  DEFAULT_SERVER_BUNDLE_URL,
  DEFAULT_MIRROR_PREFIX,
  DEFAULT_MIRROR_FALLBACKS,
  normalizeMirrorPrefix,
} = require("./release-config.cjs");

const SUPPORTED_ARCHES = new Set(["x86_64", "amd64", "aarch64", "arm64"]);

function isIpv4(s) {
  const str = String(s || "").trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(str)) return false;
  return str.split(".").every((part) => {
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isPrivateIpv4(ip) {
  if (!isIpv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPublicIpv4(ip) {
  return isIpv4(ip) && !isPrivateIpv4(ip);
}

function parseLocalIps(raw) {
  const out = [];
  for (const tok of String(raw || "").split(/[\s,]+/)) {
    const t = tok.trim();
    if (!t || !isIpv4(t) || t.startsWith("127.")) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

async function resolveHostIpv4(host, hooks = {}) {
  const clean = String(host || "").trim().replace(/^\[|\]$/g, "");
  if (!clean) return "";
  if (isIpv4(clean)) return clean;
  if (typeof hooks.dnsLookup === "function") {
    try {
      const res = await hooks.dnsLookup(clean);
      return typeof res === "string" && isIpv4(res) ? res : "";
    } catch {
      return "";
    }
  }
  try {
    const lookupPromise = dns.promises.lookup(clean, { family: 4 }).then((r) => r?.address || "");
    const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(""), 2000));
    const ip = await Promise.race([lookupPromise, timeoutPromise]);
    return isIpv4(ip) ? ip : "";
  } catch {
    return "";
  }
}

async function resolveSshTargetHost(cfg, hooks = {}) {
  const sshBin = hooks.sshBin || "ssh";
  let targetHost = cfg.host;
  let targetPort = cfg.port || 22;
  let viaProxy = false;

  if (cfg.authMode === "alias") {
    try {
      const sshConfigPath = path.join(cfg.homeDir, ".ssh", "config");
      const gArgs = [
        ...(fs.existsSync(sshConfigPath) ? ["-F", sshConfigPath] : []),
        "-G",
        cfg.sshAlias,
      ];
      const resolved = await runCommand(sshBin, gArgs, { timeoutMs: 5000 });
      if (resolved.code === 0) {
        const lines = resolved.stdout.split(/\r?\n/);
        for (const line of lines) {
          const [k, ...rest] = line.trim().split(/\s+/);
          const v = rest.join(" ");
          if (k === "hostname" && v) targetHost = v;
          if (k === "port" && Number(v)) targetPort = Number(v);
          if ((k === "proxyjump" || k === "proxycommand") && v && v !== "none") {
            viaProxy = true;
          }
        }
      }
    } catch {
      /* fallback to alias */
    }
  }
  return {
    targetHost: targetHost || cfg.host || cfg.sshAlias || "",
    targetPort,
    viaProxy,
  };
}

function classifyNetworkTopology({
  cfg,
  targetHost,
  targetIp,
  viaProxy = false,
  localIps = [],
  hostname = "",
  containerType = "none",
}) {
  const isContainer = containerType !== "none";
  const targetIsPrivateIp = Boolean(targetIp && isPrivateIpv4(targetIp));
  const targetIsPublicIp = Boolean(targetIp && isPublicIpv4(targetIp));
  const hasPublicLocalIp = localIps.some((ip) => isPublicIpv4(ip));

  const detectedIntranet = Boolean(
    targetIsPrivateIp ||
      viaProxy ||
      (isContainer && !hasPublicLocalIp && !targetIsPublicIp),
  );

  const isIntranet =
    cfg.domain || (cfg.tunnel && cfg.tunnel !== "none")
      ? false
      : typeof cfg.intranet === "boolean"
        ? cfg.intranet
        : detectedIntranet;

  const usableTargetHost =
    targetHost && !/^(localhost|127\.0\.0\.1|::1)$/i.test(targetHost) ? targetHost : "";
  const advertiseHost = cfg.advertiseHost || usableTargetHost || localIps[0] || "";

  let recommendedAccessMode = "public-ip-https";
  if (cfg.domain && !cfg.noTls) recommendedAccessMode = "domain-https";
  else if (cfg.tunnel && cfg.tunnel !== "none") recommendedAccessMode = "tunnel";
  else if (isIntranet || cfg.noTls) recommendedAccessMode = "intranet-http";

  return {
    isIntranet,
    detectedIntranet,
    targetHost: targetHost || cfg.target,
    ...(targetIp ? { targetIp } : {}),
    localIps,
    ...(hostname ? { hostname } : {}),
    viaProxy: Boolean(viaProxy),
    recommendedAccessMode,
    listenPort: cfg.servicePort,
    ...(advertiseHost ? { advertiseHost } : {}),
  };
}

const PRIVATE_KEY_HEADERS = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "-----BEGIN RSA PRIVATE KEY-----",
  "-----BEGIN EC PRIVATE KEY-----",
  "-----BEGIN DSA PRIVATE KEY-----",
  "-----BEGIN PRIVATE KEY-----",
  "-----BEGIN ENCRYPTED PRIVATE KEY-----",
];

const PUBLIC_KEY_PREFIXES = [
  "ssh-rsa ",
  "ssh-ed25519 ",
  "ecdsa-sha2-",
  "sk-ssh-",
  "sk-ecdsa-",
];

function makeError(code, extra = {}) {
  const err = new Error(code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function scrubSecrets(text, secrets = []) {
  let out = String(text ?? "");
  if (!out) return "";
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0) continue;
    out = out.split(secret).join("[REDACTED]");
    const trimmed = secret.trim();
    if (trimmed && trimmed !== secret && trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  // Always strip PEM/OpenSSH private key blocks and admin/bearer tokens if any ever appear.
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  out = out.replace(/AA_ADMIN_TOKEN=[^\s'"]+/g, "AA_ADMIN_TOKEN=[REDACTED]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]");
  return out;
}

function inspectKeyContent(raw, filePath = "") {
  const content = String(raw ?? "").trim();
  if (!content) return { ok: false, code: "E_SSH_KEY_MISSING" };
  if (
    filePath.endsWith(".pub") ||
    PUBLIC_KEY_PREFIXES.some((p) => content.startsWith(p))
  ) {
    return { ok: false, code: "E_SSH_KEY_PUBLIC" };
  }
  if (content.startsWith("PuTTY-User-Key-File-")) {
    return { ok: false, code: "E_SSH_KEY_PPK" };
  }
  const hasHeader = PRIVATE_KEY_HEADERS.some((h) => content.includes(h));
  if (!hasHeader) {
    return { ok: false, code: "E_SSH_KEY_FORMAT" };
  }
  const encrypted =
    content.includes("-----BEGIN ENCRYPTED PRIVATE KEY-----") ||
    content.includes("Proc-Type: 4,ENCRYPTED") ||
    (content.includes("-----BEGIN OPENSSH PRIVATE KEY-----") &&
      detectOpenSshEncrypted(content));
  return { ok: true, encrypted };
}

function detectOpenSshEncrypted(pem) {
  try {
    const body = pem
      .replace(/-----BEGIN OPENSSH PRIVATE KEY-----/, "")
      .replace(/-----END OPENSSH PRIVATE KEY-----/, "")
      .replace(/\s+/g, "");
    const buf = Buffer.from(body, "base64");
    // OpenSSH private key v1 magic: "openssh-key-v1\0" followed by ciphername string
    const magic = "openssh-key-v1\0";
    if (buf.subarray(0, magic.length).toString("latin1") !== magic) return false;
    const len = buf.readUInt32BE(magic.length);
    const cipher = buf
      .subarray(magic.length + 4, magic.length + 4 + len)
      .toString("ascii");
    return Boolean(cipher && cipher !== "none");
  } catch {
    return false;
  }
}

function inspectLocalKeyFile(keyPath, homeDir = os.homedir()) {
  const expanded = String(keyPath || "")
    .trim()
    .replace(/^~(?=[/\\]|$)/, homeDir);
  if (!expanded) return { ok: false, code: "E_SSH_KEY_MISSING", path: "" };
  if (expanded.endsWith(".pub")) {
    return { ok: false, code: "E_SSH_KEY_PUBLIC", path: expanded };
  }
  if (!fs.existsSync(expanded)) {
    return { ok: false, code: "E_SSH_KEY_MISSING", path: expanded };
  }
  let stat;
  try {
    stat = fs.statSync(expanded);
  } catch {
    return { ok: false, code: "E_SSH_KEY_MISSING", path: expanded };
  }
  if (!stat.isFile()) {
    return { ok: false, code: "E_SSH_KEY_FORMAT", path: expanded };
  }
  let content;
  try {
    content = fs.readFileSync(expanded, "utf8");
  } catch {
    return { ok: false, code: "E_SSH_KEY_UNREADABLE", path: expanded };
  }
  const checked = inspectKeyContent(content, expanded);
  if (!checked.ok) return { ...checked, path: expanded };
  let permissionsTooOpen = false;
  if (process.platform !== "win32") {
    permissionsTooOpen = (stat.mode & 0o077) !== 0;
  }
  return {
    ok: true,
    path: expanded,
    encrypted: checked.encrypted,
    permissionsTooOpen,
  };
}

function validateServerInput(input, homeDir = os.homedir()) {
  const rawAuthMode = typeof input?.authMode === "string" ? input.authMode.trim() : "";
  const sshAlias = typeof input?.sshAlias === "string" ? input.sshAlias.trim() : "";
  const host = typeof input?.host === "string" ? input.host.trim() : "";
  const keyPath = typeof input?.keyPath === "string" ? input.keyPath.trim() : "";
  const keyContent = typeof input?.keyContent === "string" ? input.keyContent : "";
  const password = typeof input?.password === "string" ? input.password : "";
  const passphrase = typeof input?.passphrase === "string" ? input.passphrase : "";
  const sudoPassword =
    typeof input?.sudoPassword === "string" ? input.sudoPassword : "";

  let authMode = rawAuthMode;
  if (!authMode) {
    if (sshAlias) authMode = "alias";
    else if (password) authMode = "password";
    else if (keyContent.trim()) authMode = "keyPaste";
    else authMode = "keyFile";
  }
  if (!["alias", "keyFile", "keyPaste", "password"].includes(authMode)) {
    throw makeError("E_VALIDATION");
  }

  const rawUser = typeof input?.user === "string" ? input.user.trim() : "";
  const user = rawUser || (authMode === "alias" ? "" : "root");
  const hasPort =
    input?.port !== undefined &&
    input?.port !== null &&
    String(input.port).trim() !== "";
  const port = hasPort
    ? Number(input.port)
    : authMode === "alias"
      ? undefined
      : 22;

  if (authMode === "alias") {
    if (
      !sshAlias ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(sshAlias) ||
      sshAlias.startsWith("-")
    ) {
      throw makeError("E_SERVER_ADDRESS");
    }
  } else {
    if (
      !host ||
      !/^[A-Za-z0-9.:[\]-]{1,253}$/.test(host) ||
      host.startsWith("-")
    ) {
      throw makeError("E_SERVER_ADDRESS");
    }
  }

  if (user && !/^(root|[a-z_][a-z0-9_-]{0,31})$/.test(user)) {
    throw makeError("E_SSH_USER");
  }
  if (
    port !== undefined &&
    (!Number.isInteger(port) || port < 1 || port > 65535)
  ) {
    throw makeError("E_VALIDATION");
  }

  let resolvedKey = "";
  let keyEncrypted = false;
  let keyPermissionsTooOpen = false;
  if (authMode === "keyFile") {
    const info = inspectLocalKeyFile(keyPath, homeDir);
    if (!info.ok) {
      throw makeError(info.code, {
        detail: info.path ? `Key file check failed (${path.basename(info.path)})` : undefined,
      });
    }
    resolvedKey = info.path;
    keyEncrypted = Boolean(info.encrypted);
    keyPermissionsTooOpen = Boolean(info.permissionsTooOpen);
    if (keyPermissionsTooOpen) {
      throw makeError("E_SSH_KEY_PERMS", {
        detail: `chmod 600 ${keyPath || info.path}`,
      });
    }
  } else if (authMode === "keyPaste") {
    const info = inspectKeyContent(keyContent);
    if (!info.ok) throw makeError(info.code);
    keyEncrypted = Boolean(info.encrypted);
  } else if (authMode === "password") {
    if (!password) throw makeError("E_SSH_PASSWORD_REQUIRED");
  } else if (authMode === "alias" && keyPath) {
    const info = inspectLocalKeyFile(keyPath, homeDir);
    if (!info.ok) throw makeError(info.code);
    resolvedKey = info.path;
    keyEncrypted = Boolean(info.encrypted);
    if (info.permissionsTooOpen) {
      throw makeError("E_SSH_KEY_PERMS", {
        detail: `chmod 600 ${keyPath || info.path}`,
      });
    }
  }

  const installerUrl = String(
    input?.installerUrl ?? DEFAULT_SERVER_INSTALLER_URL,
  ).trim();
  const bundleUrl = String(
    input?.bundleUrl ?? DEFAULT_SERVER_BUNDLE_URL,
  ).trim();
  const domain = String(input?.domain ?? "").trim();
  const tunnel = String(input?.tunnel ?? "none").trim().toLowerCase();
  const publicUrl = String(input?.publicUrl ?? "").trim();
  const mirror = normalizeMirrorPrefix(input?.mirror ?? DEFAULT_MIRROR_PREFIX);
  const noTls = input?.noTls === true;
  const lan = input?.lan === true;
  const intranet = typeof input?.intranet === "boolean" ? input.intranet : undefined;
  const hasServicePort =
    input?.servicePort !== undefined &&
    input?.servicePort !== null &&
    String(input.servicePort).trim() !== "";
  const servicePort = hasServicePort ? Number(input.servicePort) : 8787;
  const advertiseHost = String(input?.advertiseHost ?? "").trim();
  const withBrowser = input?.withBrowser === true;

  const urlish = (v) => /^https?:\/\/[^\s"'`]{4,2048}$/.test(v);
  if (!urlish(installerUrl)) throw makeError("E_VALIDATION");
  if (bundleUrl && !urlish(bundleUrl)) throw makeError("E_VALIDATION");
  if (!["none", "tailscale", "cloudflare"].includes(tunnel)) {
    throw makeError("E_VALIDATION");
  }
  if (publicUrl && !urlish(publicUrl)) throw makeError("E_VALIDATION");
  if (
    domain &&
    (!/^[A-Za-z0-9.-]{1,253}$/.test(domain) || domain.startsWith("-"))
  ) {
    throw makeError("E_VALIDATION");
  }
  if (!Number.isInteger(servicePort) || servicePort < 1 || servicePort > 65535) {
    throw makeError("E_VALIDATION");
  }
  if (
    advertiseHost &&
    (!/^[A-Za-z0-9.:[\]-]{1,253}$/.test(advertiseHost) || advertiseHost.startsWith("-"))
  ) {
    throw makeError("E_VALIDATION");
  }

  const secrets = [password, passphrase, sudoPassword, keyContent].filter(
    (s) => typeof s === "string" && s.length > 0,
  );

  return {
    authMode,
    sshAlias,
    host,
    user,
    port,
    keyPath,
    resolvedKey,
    keyContent,
    keyEncrypted,
    password,
    passphrase,
    sudoPassword: sudoPassword || (authMode === "password" ? password : ""),
    installerUrl,
    bundleUrl,
    domain,
    tunnel,
    publicUrl,
    mirror,
    noTls,
    lan,
    intranet,
    servicePort,
    advertiseHost,
    withBrowser,
    confirmed: input?.confirmed === true,
    target: authMode === "alias" ? sshAlias : `${user}@${host}`,
    secrets,
    homeDir,
  };
}

function createEphemeralSshContext(cfg) {
  let tmpDir = null;
  let tempKeyPath = null;
  let askpassPath = null;

  const ensureDir = () => {
    if (!tmpDir) {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ssh-"));
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {
        /* windows */
      }
    }
    return tmpDir;
  };

  if (cfg.authMode === "keyPaste") {
    const dir = ensureDir();
    tempKeyPath = path.join(dir, "id_key");
    const normalized = cfg.keyContent.replace(/\r\n/g, "\n").trimEnd() + "\n";
    fs.writeFileSync(tempKeyPath, normalized, { mode: 0o600 });
    try {
      fs.chmodSync(tempKeyPath, 0o600);
    } catch {
      /* windows */
    }
  }

  const askpassSecret =
    cfg.authMode === "password"
      ? cfg.password
      : cfg.passphrase || "";

  if (askpassSecret) {
    const dir = ensureDir();
    if (process.platform === "win32") {
      askpassPath = path.join(dir, "askpass.cmd");
      fs.writeFileSync(
        askpassPath,
        "@echo off\r\n<nul set /p=%AA_SSH_ASKPASS_SECRET%\r\necho.\r\n",
        { mode: 0o700 },
      );
    } else {
      askpassPath = path.join(dir, "askpass.sh");
      fs.writeFileSync(
        askpassPath,
        "#!/bin/sh\nprintf '%s\\n' \"$AA_SSH_ASKPASS_SECRET\"\n",
        { mode: 0o700 },
      );
      fs.chmodSync(askpassPath, 0o700);
    }
  }

  const sshConfigPath = path.join(cfg.homeDir, ".ssh", "config");
  const identityFile = tempKeyPath || cfg.resolvedKey;
  const sshArgs = [
    ...(cfg.authMode === "alias" && fs.existsSync(sshConfigPath)
      ? ["-F", sshConfigPath]
      : []),
    ...(identityFile ? ["-i", identityFile] : []),
    ...(cfg.port !== undefined ? ["-p", String(cfg.port)] : []),
    ...(cfg.authMode === "alias" && cfg.user ? ["-l", cfg.user] : []),
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
  ];

  if (cfg.authMode === "password") {
    sshArgs.push(
      "-o",
      "BatchMode=no",
      "-o",
      "PubkeyAuthentication=no",
      "-o",
      "PreferredAuthentications=password,keyboard-interactive",
      "-o",
      "NumberOfPasswordPrompts=1",
    );
  } else if (askpassSecret) {
    sshArgs.push(
      "-o",
      "BatchMode=no",
      "-o",
      "PasswordAuthentication=no",
      "-o",
      "KbdInteractiveAuthentication=no",
      "-o",
      "IdentitiesOnly=yes",
    );
  } else {
    sshArgs.push("-o", "BatchMode=yes");
    if (identityFile) sshArgs.push("-o", "IdentitiesOnly=yes");
  }

  const env = { ...process.env };
  if (askpassPath) {
    env.SSH_ASKPASS = askpassPath;
    env.SSH_ASKPASS_REQUIRE = "force";
    env.DISPLAY = env.DISPLAY || "aa-askpass:0";
    env.AA_SSH_ASKPASS_SECRET = askpassSecret;
  }

  const cleanup = () => {
    if (tempKeyPath) {
      try {
        const size = fs.statSync(tempKeyPath).size;
        fs.writeFileSync(tempKeyPath, Buffer.alloc(Math.max(size, 64), 0));
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(tempKeyPath);
      } catch {
        /* ignore */
      }
    }
    if (askpassPath) {
      try {
        fs.unlinkSync(askpassPath);
      } catch {
        /* ignore */
      }
    }
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  };

  return {
    sshArgs,
    env,
    detached: Boolean(askpassPath) && process.platform !== "win32",
    cleanup,
  };
}

function runCommand(bin, args, opts = {}) {
  const {
    env = process.env,
    stdinData = null,
    timeoutMs = 30_000,
    detached = false,
    secrets = [],
    onStdoutLine,
    onStderrLine,
  } = opts;

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env,
      detached,
      stdio: [stdinData !== null ? "pipe" : "ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let outBuf = "";
    let errBuf = "";
    let settled = false;

    const killChild = () => {
      try {
        if (detached && child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChild();
      reject(
        makeError("E_SSH_TIMEOUT", {
          detail: scrubSecrets(stderr.slice(-800), secrets),
        }),
      );
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      const text = String(chunk);
      stdout += text;
      if (onStdoutLine) {
        outBuf += text;
        let idx;
        while ((idx = outBuf.indexOf("\n")) >= 0) {
          const line = outBuf.slice(0, idx).replace(/\r$/, "");
          outBuf = outBuf.slice(idx + 1);
          onStdoutLine(scrubSecrets(line, secrets));
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = String(chunk);
      stderr += text;
      if (onStderrLine) {
        errBuf += text;
        let idx;
        while ((idx = errBuf.indexOf("\n")) >= 0) {
          const line = errBuf.slice(0, idx).replace(/\r$/, "");
          errBuf = errBuf.slice(idx + 1);
          onStderrLine(scrubSecrets(line, secrets));
        }
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        makeError(err?.code === "ENOENT" ? "E_SSH_BIN_MISSING" : "E_SSH_FAILED", {
          detail: scrubSecrets(err?.message || "spawn error", secrets),
        }),
      );
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (outBuf && onStdoutLine) onStdoutLine(scrubSecrets(outBuf, secrets));
      if (errBuf && onStderrLine) onStderrLine(scrubSecrets(errBuf, secrets));
      resolve({
        code: typeof code === "number" ? code : 1,
        stdout: scrubSecrets(stdout, secrets),
        stderr: scrubSecrets(stderr, secrets),
      });
    });

    if (stdinData !== null && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdinData);
    }
  });
}

function classifySshError(stderr, stdout = "", fallbackCode = "E_SSH_FAILED") {
  const combined = `${stderr || ""}\n${stdout || ""}`;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(combined)) {
    return "E_SSH_HOST_KEY_CHANGED";
  }
  if (/UNPROTECTED PRIVATE KEY FILE|bad permissions/i.test(combined)) {
    return "E_SSH_KEY_PERMS";
  }
  if (/invalid format|error in libcrypto|Load key .* invalid/i.test(combined)) {
    return "E_SSH_KEY_FORMAT";
  }
  if (
    /Permission denied|Authentication failed|Too many authentication failures|incorrect passphrase/i.test(
      combined,
    )
  ) {
    return "E_SSH_AUTH";
  }
  if (
    /Connection refused|No route to host|Network is unreachable|Could not resolve hostname|Temporary failure in name resolution/i.test(
      combined,
    )
  ) {
    return "E_SSH_UNREACHABLE";
  }
  if (/Operation timed out|Connection timed out|timed out/i.test(combined)) {
    return "E_SSH_TIMEOUT";
  }
  if (/sudo:.*password|a password is required|is not in the sudoers|incorrect password attempts/i.test(combined)) {
    return "E_SSH_SUDO";
  }
  if (/curl:.*Failed|Could not resolve host|download|404 Not Found/i.test(combined)) {
    return "E_INSTALL_DOWNLOAD";
  }
  if (/core did not become healthy|healthz/i.test(combined)) {
    return "E_INSTALL_HEALTH";
  }
  return fallbackCode;
}

async function checkHostKeyFingerprint(cfg, hooks = {}) {
  const sshBin = hooks.sshBin || "ssh";
  const keyscanBin = hooks.keyscanBin || "ssh-keyscan";
  const keygenBin = hooks.keygenBin || "ssh-keygen";
  let scanHost = cfg.host;
  let scanPort = cfg.port || 22;

  if (cfg.authMode === "alias") {
    try {
      const sshConfigPath = path.join(cfg.homeDir, ".ssh", "config");
      const gArgs = [
        ...(fs.existsSync(sshConfigPath) ? ["-F", sshConfigPath] : []),
        "-G",
        cfg.sshAlias,
      ];
      const resolved = await runCommand(sshBin, gArgs, { timeoutMs: 5000 });
      if (resolved.code === 0) {
        const lines = resolved.stdout.split(/\r?\n/);
        let viaProxy = false;
        for (const line of lines) {
          const [k, ...rest] = line.trim().split(/\s+/);
          const v = rest.join(" ");
          if (k === "hostname" && v) scanHost = v;
          if (k === "port" && Number(v)) scanPort = Number(v);
          if ((k === "proxyjump" || k === "proxycommand") && v && v !== "none") {
            viaProxy = true;
          }
        }
        if (viaProxy) {
          return { status: "unknown", host: scanHost || cfg.sshAlias, port: scanPort, viaProxy: true };
        }
      }
    } catch {
      return { status: "unknown", host: cfg.sshAlias, port: scanPort };
    }
  }

  if (!scanHost) {
    return { status: "unknown", host: cfg.target, port: scanPort };
  }

  const lookupHost = scanPort === 22 ? scanHost : `[${scanHost}]:${scanPort}`;
  let knownFingerprints = [];
  try {
    const known = await runCommand(keygenBin, ["-F", lookupHost, "-l"], {
      timeoutMs: 5000,
    });
    if (known.code === 0 && known.stdout.trim()) {
      knownFingerprints = known.stdout
        .split(/\r?\n/)
        .map((l) => l.match(/SHA256:[A-Za-z0-9+/=]+/)?.[0])
        .filter(Boolean);
    }
  } catch {
    /* known_hosts missing or ssh-keygen unavailable */
  }

  try {
    const scanned = await runCommand(
      keyscanBin,
      ["-T", "5", "-p", String(scanPort), scanHost],
      { timeoutMs: 8000 },
    );
    const keyLines = scanned.stdout
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.startsWith("#"));
    if (keyLines.length === 0) {
      return {
        status: knownFingerprints.length > 0 ? "known" : "unknown",
        host: scanHost,
        port: scanPort,
        fingerprint: knownFingerprints[0],
      };
    }
    const fpRes = await runCommand(keygenBin, ["-lf", "-"], {
      stdinData: keyLines.join("\n") + "\n",
      timeoutMs: 5000,
    });
    const scannedLines = fpRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const preferred =
      scannedLines.find((l) => /\(ED25519\)/i.test(l)) || scannedLines[0] || "";
    const scannedFps = scannedLines
      .map((l) => l.match(/SHA256:[A-Za-z0-9+/=]+/)?.[0])
      .filter(Boolean);
    const keyType = preferred.match(/\(([A-Z0-9-]+)\)/i)?.[1] || "SSH";
    const primaryFp = scannedFps[0] || "";

    if (knownFingerprints.length > 0 && scannedFps.length > 0) {
      const matched = scannedFps.some((fp) => knownFingerprints.includes(fp));
      return {
        status: matched ? "known" : "changed",
        host: scanHost,
        port: scanPort,
        fingerprint: primaryFp,
        knownFingerprint: knownFingerprints[0],
        keyType,
        resetCommand: `ssh-keygen -R ${lookupHost}`,
      };
    }
    return {
      status: primaryFp ? "new" : "unknown",
      host: scanHost,
      port: scanPort,
      fingerprint: primaryFp || undefined,
      keyType,
    };
  } catch {
    return {
      status: knownFingerprints.length > 0 ? "known" : "unknown",
      host: scanHost,
      port: scanPort,
      fingerprint: knownFingerprints[0],
    };
  }
}

const PROBE_SCRIPT = [
  "sh -c '",
  "echo AA_OS=$(uname -s 2>/dev/null || echo unknown);",
  "echo AA_ARCH=$(uname -m 2>/dev/null || echo unknown);",
  "DISTRO=$(sed -n \"s/^PRETTY_NAME=//p\" /etc/os-release 2>/dev/null | head -1 | tr -d \"\\\"\");",
  "echo AA_DISTRO=$DISTRO;",
  "MEM_KB=$(awk \"/^MemTotal:/{print \\$2}\" /proc/meminfo 2>/dev/null || echo 0);",
  "echo AA_MEM_MB=$((MEM_KB / 1024));",
  "DISK_MB=$(df -Pm / 2>/dev/null | awk \"NR==2{print \\$4}\" || echo 0);",
  "echo AA_DISK_MB=$DISK_MB;",
  "echo AA_USER=$(id -un 2>/dev/null || echo unknown);",
  "echo AA_UID=$(id -u 2>/dev/null || echo 1000);",
  "echo AA_HAS_SYSTEMD=$(command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system && echo 1 || echo 0);",
  "CONT=none; if [ -f /.dockerenv ]; then CONT=docker; elif [ -f /run/.containerenv ]; then CONT=podman; elif grep -qiE \"microsoft|wsl\" /proc/version 2>/dev/null; then CONT=wsl; elif grep -qaE \"docker|kubepods|containerd|lxc|podman\" /proc/1/cgroup 2>/dev/null; then CONT=container; fi;",
  "echo AA_CONTAINER=$CONT;",
  "echo AA_PID1=$(cat /proc/1/comm 2>/dev/null | tr -d \"\\r\\n\" || echo unknown);",
  "echo AA_HOSTNAME=$(hostname -f 2>/dev/null || hostname 2>/dev/null || echo \"\");",
  "LOCAL_IPS=$(hostname -I 2>/dev/null || ip -4 -o addr show scope global 2>/dev/null | awk \"{print \\$4}\" | cut -d/ -f1 | tr \"\\n\" \" \");",
  "echo AA_LOCAL_IPS=$LOCAL_IPS;",
  "echo AA_HAS_CURL=$(command -v curl >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_HAS_TAR=$(command -v tar >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_HAS_XZ=$(command -v xz >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_HAS_SUDO=$(command -v sudo >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_SUDO_NOPASS=$(sudo -n true >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_INSTALLED=$(test -e /opt/anywhereai/current && echo 1 || echo 0);",
  "HAS_SVC=0; SVC_ACT=inactive; if [ -f /etc/systemd/system/anywhereai-core.service ]; then HAS_SVC=1; SVC_ACT=$(systemctl is-active anywhereai-core 2>/dev/null || echo inactive); elif [ -x /opt/anywhereai/bin/anywhereai-ctl ]; then HAS_SVC=1; PIDF=/var/lib/anywhereai/run/core.sup.pid; if [ -s \"$PIDF\" ] && kill -0 \"$(cat \"$PIDF\" 2>/dev/null)\" 2>/dev/null; then SVC_ACT=active; fi; fi;",
  "echo AA_HAS_SERVICE=$HAS_SVC;",
  "echo AA_SERVICE_ACTIVE=$SVC_ACT;",
  "echo AA_HAS_DATA=$(test -d /var/lib/anywhereai/data && echo 1 || echo 0);",
  "echo AA_HAS_CADDY=$(command -v caddy >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_HAS_CADDYFILE=$(test -s /etc/caddy/Caddyfile && echo 1 || echo 0);",
  "FW=none; FW_ACTIVE=0;",
  "if command -v ufw >/dev/null 2>&1; then FW=ufw; ufw status 2>/dev/null | grep -qi \"Status: active\" && FW_ACTIVE=1; elif command -v firewall-cmd >/dev/null 2>&1; then FW=firewalld; firewall-cmd --state >/dev/null 2>&1 && FW_ACTIVE=1; fi;",
  "echo AA_FW=$FW;",
  "echo AA_FW_ACTIVE=$FW_ACTIVE;",
  "'",
].join(" ");

function parseProbeOutput(stdout) {
  const map = {};
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (!key.startsWith("AA_")) continue;
    map[key] = line.slice(idx + 1).trim();
  }
  return map;
}

function buildPlannedActions(info, cfg) {
  const actions = [];
  actions.push({
    id: "install_runtime",
    severity: info.existingInstall.installed ? "destructive" : "install",
    target: "/opt/anywhereai",
    params: {
      existing: info.existingInstall.installed,
    },
  });
  if (info.system.hasSystemd) {
    actions.push({
      id: "systemd_service",
      severity: info.existingInstall.hasService ? "destructive" : "modify",
      target: "/etc/systemd/system/anywhereai-core.service",
      params: {
        existing: info.existingInstall.hasService,
      },
    });
  } else {
    actions.push({
      id: "supervisor_service",
      severity: info.existingInstall.hasService ? "destructive" : "modify",
      target: "/opt/anywhereai/bin/anywhereai-ctl",
      params: {
        existing: info.existingInstall.hasService,
        containerType: info.system.containerType,
      },
    });
  }
  actions.push({
    id: "data_dir",
    severity: "install",
    target: "/var/lib/anywhereai/data",
    params: {
      preserved: info.existingInstall.hasDataDir,
    },
  });
  if (cfg.domain && !cfg.noTls) {
    if (!info.existingInstall.hasCaddy) {
      actions.push({
        id: "install_caddy",
        severity: "destructive",
        target: "caddy",
        params: { domain: cfg.domain },
      });
    }
    actions.push({
      id: "edit_caddyfile",
      severity: info.existingInstall.hasCaddyfile ? "destructive" : "modify",
      target: "/etc/caddy/Caddyfile",
      params: {
        domain: cfg.domain,
        backup: info.existingInstall.hasCaddyfile,
      },
    });
  } else if (info.network?.isIntranet && (!cfg.tunnel || cfg.tunnel === "none")) {
    actions.push({
      id: "intranet_http",
      severity: "modify",
      target: `0.0.0.0:${cfg.servicePort}`,
      params: {
        port: cfg.servicePort,
        host: info.network.advertiseHost || info.network.targetHost || "",
      },
    });
  }
  return actions;
}

/**
 * Read-only server preflight probe. Never modifies remote state.
 */
async function probeServer(input, hooks = {}) {
  const cfg = validateServerInput(input, hooks.homeDir || os.homedir());
  const sshBin = hooks.sshBin || "ssh";
  const hostKey = await checkHostKeyFingerprint(cfg, hooks);
  if (hostKey.status === "changed") {
    throw makeError("E_SSH_HOST_KEY_CHANGED", {
      phase: "ssh",
      detail: hostKey.resetCommand,
      hostKey,
    });
  }

  const targetHost = hostKey.host || cfg.host || cfg.sshAlias || "";
  const targetIpPromise = resolveHostIpv4(targetHost, hooks);

  const ctx = createEphemeralSshContext(cfg);
  try {
    const res = await runCommand(
      sshBin,
      [...ctx.sshArgs, cfg.target, PROBE_SCRIPT],
      {
        env: ctx.env,
        detached: ctx.detached,
        timeoutMs: hooks.probeTimeoutMs || 30_000,
        secrets: cfg.secrets,
      },
    );
    if (res.code !== 0) {
      const errCode = classifySshError(res.stderr, res.stdout, "E_SSH_FAILED");
      throw makeError(errCode, {
        phase: "ssh",
        detail: res.stderr.slice(-600) || res.stdout.slice(-600),
      });
    }

    const kv = parseProbeOutput(res.stdout);
    const osName = kv.AA_OS || "unknown";
    const arch = kv.AA_ARCH || "unknown";
    const uid = Number(kv.AA_UID ?? "1000");
    const isRoot = uid === 0;
    const hasSudo = kv.AA_HAS_SUDO === "1";
    const sudoNopass = kv.AA_SUDO_NOPASS === "1";

    let sudoMode = "none";
    if (isRoot) {
      sudoMode = "root";
    } else if (sudoNopass) {
      sudoMode = "nopasswd";
    } else if (hasSudo) {
      if (cfg.sudoPassword) {
        // Test sudo -S with provided password (read-only `true`).
        const sudoCheck = await runCommand(
          sshBin,
          [...ctx.sshArgs, cfg.target, "sudo -S -k -p '' true"],
          {
            env: ctx.env,
            detached: ctx.detached,
            stdinData: cfg.sudoPassword + "\n",
            timeoutMs: 15_000,
            secrets: cfg.secrets,
          },
        );
        sudoMode = sudoCheck.code === 0 ? "password_verified" : "password_invalid";
      } else {
        sudoMode = "password_needed";
      }
    }

    const hasSystemd = kv.AA_HAS_SYSTEMD === "1";
    const rawContainer = String(kv.AA_CONTAINER || "none").toLowerCase();
    const containerType = ["docker", "podman", "wsl", "container"].includes(rawContainer)
      ? rawContainer
      : "none";
    const isContainer = containerType !== "none";
    const pid1 = kv.AA_PID1 || (hasSystemd ? "systemd" : "unknown");
    const serviceManager = hasSystemd ? "systemd" : "supervisor";
    const localIps = parseLocalIps(kv.AA_LOCAL_IPS);
    const targetIp = await targetIpPromise;

    const system = {
      os: osName,
      distro: kv.AA_DISTRO || osName,
      arch,
      archSupported:
        osName.toLowerCase() === "linux" &&
        SUPPORTED_ARCHES.has(arch.toLowerCase()),
      memMb: Number(kv.AA_MEM_MB || "0"),
      diskFreeMb: Number(kv.AA_DISK_MB || "0"),
      hasSystemd,
      serviceManager,
      containerType,
      isContainer,
      pid1,
      hasCurl: kv.AA_HAS_CURL === "1",
      hasTar: kv.AA_HAS_TAR === "1",
      hasXz: kv.AA_HAS_XZ === "1",
    };

    const network = classifyNetworkTopology({
      cfg,
      targetHost,
      targetIp,
      viaProxy: Boolean(hostKey.viaProxy),
      localIps,
      hostname: kv.AA_HOSTNAME || "",
      containerType,
    });

    const existingInstall = {
      installed: kv.AA_INSTALLED === "1",
      hasService: kv.AA_HAS_SERVICE === "1",
      serviceActive: kv.AA_SERVICE_ACTIVE === "active",
      hasDataDir: kv.AA_HAS_DATA === "1",
      hasCaddy: kv.AA_HAS_CADDY === "1",
      hasCaddyfile: kv.AA_HAS_CADDYFILE === "1",
    };

    const portsNeeded =
      network.isIntranet || cfg.noTls
        ? [22, cfg.servicePort]
        : cfg.tunnel && cfg.tunnel !== "none"
          ? [22]
          : [22, 80, 443];
    const firewall = {
      tool: kv.AA_FW || "none",
      active: kv.AA_FW_ACTIVE === "1",
      portsNeeded,
    };

    const blockers = [];
    const warnings = [];

    if (osName.toLowerCase() !== "linux") blockers.push("E_OS_NOT_LINUX");
    else if (!system.archSupported) blockers.push("E_ARCH_UNSUPPORTED");
    if (!system.hasCurl) blockers.push("E_NO_CURL");
    if (!system.hasTar) blockers.push("E_NO_TAR");
    if (sudoMode === "none") blockers.push("E_NO_SUDO");
    if (sudoMode === "password_needed") blockers.push("E_SUDO_PASSWORD_NEEDED");
    if (sudoMode === "password_invalid") blockers.push("E_SUDO_PASSWORD_INVALID");

    if (!system.hasSystemd) {
      warnings.push(system.isContainer ? "W_NO_SYSTEMD_CONTAINER" : "W_NO_SYSTEMD");
    }
    if (system.memMb > 0 && system.memMb < 1024) warnings.push("W_LOW_MEMORY");
    if (system.diskFreeMb > 0 && system.diskFreeMb < 1536) warnings.push("W_LOW_DISK");
    if (existingInstall.installed) warnings.push("W_EXISTING_INSTALL");
    if (network.isIntranet && !cfg.domain && (!cfg.tunnel || cfg.tunnel === "none")) {
      warnings.push("W_INTRANET_HOST");
    } else if (!cfg.domain && !cfg.noTls && (!cfg.tunnel || cfg.tunnel === "none")) {
      warnings.push("W_NO_DOMAIN");
    }
    if (firewall.active) warnings.push("W_FIREWALL_ACTIVE");
    if (hostKey.status === "new") warnings.push("W_HOST_KEY_NEW");

    const info = {
      ok: true,
      target: cfg.target,
      authMode: cfg.authMode,
      domain: cfg.domain || undefined,
      hostKey,
      system,
      network,
      access: {
        user: kv.AA_USER || cfg.user || "root",
        isRoot,
        sudoMode,
      },
      existingInstall,
      firewall,
      blockers,
      warnings,
    };
    info.plannedActions = buildPlannedActions(info, cfg);
    return info;
  } finally {
    ctx.cleanup();
  }
}

async function verifyRemoteHealth(url, fetchImpl = globalThis.fetch) {
  const started = Date.now();
  const checkedUrl = String(url || "").replace(/\/$/, "") + "/healthz";
  try {
    const res = await fetchImpl(checkedUrl, {
      method: "GET",
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    });
    if (res.ok) {
      return {
        reachable: true,
        remoteHealthy: true,
        checkedUrl,
        latencyMs: Math.max(1, Date.now() - started),
      };
    }
    return {
      reachable: false,
      remoteHealthy: true,
      checkedUrl,
      status: res.status,
      reason: "E_HEALTH_NON_200",
    };
  } catch (err) {
    return {
      reachable: false,
      remoteHealthy: true,
      checkedUrl,
      reason: err?.name === "TimeoutError" ? "E_HEALTH_TIMEOUT" : "E_HEALTH_UNREACHABLE",
    };
  }
}

function buildInstallCommand(cfg, useSudo, useSudoStdin, hooks = {}, runtimeOpts = {}) {
  if (typeof hooks.buildInstallCommand === "function") {
    return hooks.buildInstallCommand(cfg, { useSudo, useSudoStdin, runtimeOpts });
  }
  const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const argList = [];
  if (cfg.bundleUrl) argList.push("--bundle", sq(cfg.bundleUrl));
  if (cfg.domain) argList.push("--domain", sq(cfg.domain));
  if (cfg.tunnel && cfg.tunnel !== "none") {
    argList.push("--tunnel", sq(cfg.tunnel));
    if (cfg.publicUrl) argList.push("--public-url", sq(cfg.publicUrl));
  }
  if (cfg.mirror) argList.push("--mirror", sq(cfg.mirror));
  const useIntranet = Boolean(runtimeOpts.intranet);
  if (useIntranet) {
    argList.push("--intranet");
  } else {
    if (cfg.noTls) argList.push("--no-tls");
    if (cfg.lan) argList.push("--lan");
  }
  if (cfg.servicePort && cfg.servicePort !== 8787) {
    argList.push("--port", String(cfg.servicePort));
  }
  const advertiseHost = runtimeOpts.advertiseHost || cfg.advertiseHost;
  if (advertiseHost && (useIntranet || cfg.noTls || cfg.lan)) {
    argList.push("--advertise-host", sq(advertiseHost));
  }
  if (cfg.withBrowser) argList.push("--with-browser");
  argList.push("--print-json");
  const installArgs = argList.join(" ");

  const runner = useSudo
    ? useSudoStdin
      ? `sudo -S -p '' bash /tmp/aa-install.sh ${installArgs}`
      : `sudo -n bash /tmp/aa-install.sh ${installArgs}`
    : `bash /tmp/aa-install.sh ${installArgs}`;

  // Support automatic mirror fallback when downloading install-server.sh from GitHub on restricted networks.
  const dlCandidates = [];
  if (cfg.mirror && cfg.installerUrl.startsWith("https://github.com/")) {
    dlCandidates.push(`${cfg.mirror}${cfg.installerUrl}`, cfg.installerUrl);
  } else if (cfg.installerUrl.startsWith("https://github.com/")) {
    dlCandidates.push(cfg.installerUrl);
    for (const m of DEFAULT_MIRROR_FALLBACKS) {
      dlCandidates.push(`${m}${cfg.installerUrl}`);
    }
  } else {
    dlCandidates.push(cfg.installerUrl);
  }
  const downloadStep = dlCandidates
    .map((u) => `curl -fsSL --connect-timeout 10 --max-time 30 ${sq(u)} -o /tmp/aa-install.sh`)
    .join(" || ");

  // Use POSIX-safe `set -eu` so hosts whose default login shell is /bin/sh (dash) never fail on pipefail.
  return [
    "set -eu",
    "echo '[aa-progress:download] Downloading server installer...'",
    `( ${downloadStep} )`,
    "echo '[aa-progress:install] Running server installer...'",
    runner,
  ].join(" && ");
}

function detectPhaseFromLine(line, currentPhase) {
  const s = String(line || "");
  if (/\[aa-progress:download\]/i.test(s)) return { phase: "download", step: 2, percent: 25 };
  if (/\[aa-progress:install\]|unpack|postgresql|systemd|supervisor|anywhereai-core/i.test(s)) {
    return currentPhase === "tls" || currentPhase === "verify"
      ? null
      : { phase: "install", step: 3, percent: 55 };
  }
  if (/caddy|https:\/\/|tailscale|cloudflared|Caddyfile|intranet direct HTTP/i.test(s)) {
    return currentPhase === "verify" ? null : { phase: "tls", step: 4, percent: 80 };
  }
  if (/"ok"\s*:\s*true/i.test(s)) {
    return { phase: "verify", step: 5, percent: 92 };
  }
  return null;
}

/**
 * Provision AnywhereAI server over SSH with real progress events, secret hygiene,
 * mandatory pre-change confirmation, container/intranet auto-detection, and
 * post-install connectivity verification.
 */
async function provisionServer(input, hooks = {}) {
  const cfg = validateServerInput(input, hooks.homeDir || os.homedir());
  if (!cfg.confirmed) {
    throw makeError("E_CONFIRMATION_REQUIRED", {
      phase: "confirm",
      detail: "Explicit confirmation of server changes is required before installation.",
    });
  }

  const onProgress = typeof hooks.onProgress === "function" ? hooks.onProgress : () => {};
  const sshBin = hooks.sshBin || "ssh";
  let currentPhase = "ssh";
  const emit = (phase, step, percent, messageKey, logLine) => {
    currentPhase = phase;
    try {
      onProgress({
        phase,
        step,
        totalSteps: 5,
        percent,
        messageKey,
        ...(logLine ? { logLine: scrubSecrets(logLine, cfg.secrets).slice(0, 300) } : {}),
      });
    } catch {
      /* never fail install on UI progress listener error */
    }
  };

  emit("ssh", 1, 10, "setup.agentSetup.progressSsh");

  const resolvedTarget = await resolveSshTargetHost(cfg, hooks);
  const targetIpPromise = resolveHostIpv4(resolvedTarget.targetHost, hooks);

  const ctx = createEphemeralSshContext(cfg);
  try {
    // Step 1: verify privilege + lightweight runtime/network check in a single SSH round-trip
    let useSudo = false;
    let useSudoStdin = false;

    const who = await runCommand(
      sshBin,
      [
        ...ctx.sshArgs,
        cfg.target,
        "sh -c 'echo UID=$(id -u); echo SUDO_NP=$(sudo -n true >/dev/null 2>&1 && echo 1 || echo 0); echo HAS_SYSTEMD=$(command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system && echo 1 || echo 0); CONT=none; if [ -f /.dockerenv ]; then CONT=docker; elif [ -f /run/.containerenv ]; then CONT=podman; elif grep -qiE \"microsoft|wsl\" /proc/version 2>/dev/null; then CONT=wsl; elif grep -qaE \"docker|kubepods|containerd|lxc|podman\" /proc/1/cgroup 2>/dev/null; then CONT=container; fi; echo CONTAINER=$CONT; echo LOCAL_IPS=$(hostname -I 2>/dev/null || ip -4 -o addr show scope global 2>/dev/null | awk \"{print \\$4}\" | cut -d/ -f1 | tr \"\\n\" \" \")'",
      ],
      {
        env: ctx.env,
        detached: ctx.detached,
        timeoutMs: hooks.checkTimeoutMs || 45_000,
        secrets: cfg.secrets,
      },
    );
    if (who.code !== 0) {
      const errCode = classifySshError(who.stderr, who.stdout, "E_SSH_FAILED");
      throw makeError(errCode, {
        phase: "ssh",
        detail: who.stderr.slice(-600) || who.stdout.slice(-600),
      });
    }

    const uid = Number((who.stdout.match(/UID=(\d+)/) || [])[1] ?? "1000");
    const sudoNp = /SUDO_NP=1/.test(who.stdout);
    const hasSystemdMatch = who.stdout.match(/HAS_SYSTEMD=([01])/);
    const detectedHasSystemd = hasSystemdMatch ? hasSystemdMatch[1] === "1" : true;
    const detectedContainerRaw = ((who.stdout.match(/CONTAINER=([a-z]+)/i) || [])[1] || "none").toLowerCase();
    const detectedContainerType = ["docker", "podman", "wsl", "container"].includes(detectedContainerRaw)
      ? detectedContainerRaw
      : "none";
    const detectedLocalIps = parseLocalIps((who.stdout.match(/LOCAL_IPS=(.*)/) || [])[1] || "");
    const targetIp = await targetIpPromise;
    const netTopology = classifyNetworkTopology({
      cfg,
      targetHost: resolvedTarget.targetHost,
      targetIp,
      viaProxy: resolvedTarget.viaProxy,
      localIps: detectedLocalIps,
      containerType: detectedContainerType,
    });

    if (uid === 0) {
      useSudo = false;
    } else if (sudoNp) {
      useSudo = true;
      useSudoStdin = false;
    } else if (cfg.sudoPassword) {
      const verifySudo = await runCommand(
        sshBin,
        [...ctx.sshArgs, cfg.target, "sudo -S -k -p '' true"],
        {
          env: ctx.env,
          detached: ctx.detached,
          stdinData: cfg.sudoPassword + "\n",
          timeoutMs: 20_000,
          secrets: cfg.secrets,
        },
      );
      if (verifySudo.code !== 0) {
        throw makeError("E_SSH_SUDO", {
          phase: "ssh",
          detail: verifySudo.stderr.slice(-400),
        });
      }
      useSudo = true;
      useSudoStdin = true;
    } else {
      throw makeError("E_SSH_SUDO", {
        phase: "ssh",
        detail: "Non-root user requires passwordless sudo or a sudo password.",
      });
    }

    emit("download", 2, 25, "setup.agentSetup.progressDownload");

    const cmd = buildInstallCommand(cfg, useSudo, useSudoStdin, hooks, {
      intranet: netTopology.isIntranet,
      advertiseHost: netTopology.advertiseHost,
    });
    const res = await runCommand(sshBin, [...ctx.sshArgs, cfg.target, cmd], {
      env: ctx.env,
      detached: ctx.detached,
      stdinData: useSudoStdin ? cfg.sudoPassword + "\n" : null,
      timeoutMs: hooks.installTimeoutMs || 30 * 60_000,
      secrets: cfg.secrets,
      onStdoutLine: (line) => {
        if (!line.trim()) return;
        const next = detectPhaseFromLine(line, currentPhase);
        if (next) {
          const msgKey =
            next.phase === "download"
              ? "setup.agentSetup.progressDownload"
              : next.phase === "install"
                ? "setup.agentSetup.progressInstall"
                : next.phase === "tls"
                  ? "setup.agentSetup.progressTls"
                  : "setup.agentSetup.progressVerify";
          emit(next.phase, next.step, next.percent, msgKey, line);
        } else if (!line.trim().startsWith("{")) {
          // Stream non-JSON lines (JSON card contains connection codes)
          emit(
            currentPhase,
            currentPhase === "download" ? 2 : currentPhase === "install" ? 3 : currentPhase === "tls" ? 4 : 5,
            currentPhase === "download" ? 30 : currentPhase === "install" ? 60 : currentPhase === "tls" ? 82 : 92,
            "setup.agentSetup.progressInstall",
            line,
          );
        }
      },
      onStderrLine: (line) => {
        if (!line.trim()) return;
        emit(
          currentPhase,
          currentPhase === "download" ? 2 : currentPhase === "install" ? 3 : currentPhase === "tls" ? 4 : 5,
          currentPhase === "download" ? 30 : currentPhase === "install" ? 60 : currentPhase === "tls" ? 82 : 92,
          "setup.agentSetup.progressInstall",
          line,
        );
      },
    });

    if (res.code !== 0) {
      const errCode = classifySshError(res.stderr, res.stdout, "E_SSH_FAILED");
      throw makeError(errCode, {
        phase: currentPhase,
        detail: (res.stderr || res.stdout).slice(-800),
      });
    }

    let card = null;
    const lines = res.stdout.trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line.trim());
        if (
          parsed &&
          parsed.ok === true &&
          typeof parsed.url === "string" &&
          typeof parsed.deviceCode === "string" &&
          typeof parsed.clientCode === "string"
        ) {
          card = parsed;
          break;
        }
      } catch {
        /* keep scanning */
      }
    }
    if (!card) {
      throw makeError("E_INSTALL_NO_CARD", {
        phase: "verify",
        detail: res.stdout.slice(-600),
      });
    }

    const serviceManager =
      card.serviceManager === "supervisor" || card.serviceManager === "systemd"
        ? card.serviceManager
        : detectedHasSystemd
          ? "systemd"
          : "supervisor";
    const containerType =
      typeof card.containerType === "string" && card.containerType
        ? card.containerType
        : detectedContainerType;
    const isIntranet =
      typeof card.isIntranet === "boolean"
        ? card.isIntranet
        : card.tlsMode === "intranet-http" || netTopology.isIntranet;
    const listenPort =
      typeof card.listenPort === "number" && Number.isInteger(card.listenPort)
        ? card.listenPort
        : cfg.servicePort;
    const listenHost =
      typeof card.listenHost === "string" && card.listenHost
        ? card.listenHost
        : isIntranet
          ? "0.0.0.0"
          : "127.0.0.1";
    const manageCommand =
      typeof card.manageCommand === "string" && card.manageCommand
        ? card.manageCommand
        : serviceManager === "supervisor"
          ? "/opt/anywhereai/bin/anywhereai-ctl status"
          : "systemctl status anywhereai-core anywhereai-chief";
    const logPath =
      typeof card.logPath === "string" && card.logPath
        ? card.logPath
        : serviceManager === "supervisor"
          ? "/var/log/anywhereai/core.log"
          : "journalctl -u anywhereai-core -n 60";

    const noticeSet = new Set(Array.isArray(card.notices) ? card.notices.map(String) : []);
    if (serviceManager === "supervisor") {
      noticeSet.add(containerType !== "none" ? "container_supervisor_mode" : "non_systemd_supervisor_mode");
    }
    if (isIntranet) {
      noticeSet.add("intranet_direct_http_mode");
    }

    emit("verify", 5, 95, "setup.agentSetup.progressVerify");
    const healthCheck = await verifyRemoteHealth(card.url, hooks.fetch);
    const isPlainHttpRemote =
      card.url.startsWith("http://") &&
      !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(card.url);
    if (!healthCheck.reachable && isPlainHttpRemote) {
      if (isIntranet) {
        // Never suggest SSH -L port forwarding or VPN tunnels on corporate / private intranet hosts.
        healthCheck.intranetPortBlocked = true;
        noticeSet.add("intranet_port_blocked");
      } else {
        const sshPortFlag = cfg.port && cfg.port !== 22 ? ` -p ${cfg.port}` : "";
        healthCheck.tunnelCommand = `ssh -N -L ${listenPort}:127.0.0.1:${listenPort}${sshPortFlag} ${cfg.target}`;
        healthCheck.tunnelUrl = `http://127.0.0.1:${listenPort}`;
      }
    }

    const notices = [...noticeSet];
    emit("verify", 5, 100, "setup.agentSetup.progressDone");
    return {
      ok: true,
      url: card.url,
      deviceCode: card.deviceCode,
      clientCode: card.clientCode,
      ...(typeof card.deepLink === "string" && card.deepLink ? { deepLink: card.deepLink } : {}),
      ...(typeof card.tlsMode === "string" && card.tlsMode ? { tlsMode: card.tlsMode } : {}),
      ...(typeof card.tlsWarning === "string" && card.tlsWarning ? { tlsWarning: card.tlsWarning } : {}),
      ...(typeof card.chiefInstalled === "boolean" ? { chiefInstalled: card.chiefInstalled } : {}),
      serviceManager,
      containerType,
      isIntranet,
      listenHost,
      listenPort,
      manageCommand,
      logPath,
      ...(notices.length ? { notices } : {}),
      dataDir: card.dataDir || "/var/lib/anywhereai/data",
      installRoot: card.installRoot || "/opt/anywhereai",
      healthCheck,
    };
  } finally {
    ctx.cleanup();
  }
}

module.exports = {
  DEFAULT_SERVER_INSTALLER_URL,
  DEFAULT_SERVER_BUNDLE_URL,
  isIpv4,
  isPrivateIpv4,
  isPublicIpv4,
  scrubSecrets,
  inspectKeyContent,
  inspectLocalKeyFile,
  validateServerInput,
  checkHostKeyFingerprint,
  classifySshError,
  probeServer,
  provisionServer,
};
