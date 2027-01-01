// Own first-run runtime. Reuses core/embedded PG, DeviceManager and Electron safeStorage.
"use strict";
const path = require("node:path"),
  fs = require("node:fs"),
  http = require("node:http"),
  https = require("node:https"),
  net = require("node:net"),
  tls = require("node:tls");
const { randomBytes, createHash, createCipheriv, createDecipheriv, timingSafeEqual } = require("node:crypto"),
  { pathToFileURL } = require("node:url");
const { nodeDist, loadNodePackage } = require("./dsh-host.cjs");
const { createCoreProcess } = require("./core-process.cjs");
const { createRotatingPinoDestination } = require("./diagnostics.cjs");
const { spawn, execFileSync } = require("node:child_process");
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
const {
  normalizeGatewayBaseUrl,
  sameGatewayUrl,
  listGatewayModels,
  verifyGatewayModel,
} = require('./model-gateway.cjs');
const {
  prepareVaultForHubSwitch,
  hasAnyUserVaultFiles,
  emptyHubSummary,
  inspectHubSummary,
  buildLegacyPreview,
  applyMigrationLegacyFallback,
  syncOmittedAssets,
} = require('./migration.cjs');
const {
  isPrivateLanIpv4,
  isPrivateClientRemoteIp,
  validateCustomTunnelUrl,
  normalizeHostHeader,
  normalizeTailscaleHttpsPort,
  normalizeLanPort,
  probeTailscale,
  enableTailscaleServe,
  disableTailscaleServe,
  computeGatewayProbeProof,
  verifyCustomTunnel,
  listLanInterfaces,
  createSleepGuard,
} = require('./personal-server.cjs');
const { createLocalFsGateway, hasProxyForwardingHeaders } = require('./local-fs-gateway.cjs');
function resolveDefaultMachineFingerprint() {
  if (
    process.env.AA_SHELL_DATA ||
    process.env.AA_ALLOW_MULTI_INSTANCE === "1" ||
    process.env.NODE_ENV === "test"
  ) {
    return null;
  }
  let raw = "";
  try {
    if (process.platform === "darwin") {
      const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 1500,
      });
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      if (m && m[1]) raw = m[1].trim();
    } else if (process.platform === "linux") {
      for (const candidate of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        if (fs.existsSync(candidate)) {
          raw = fs.readFileSync(candidate, "utf8").trim();
          if (raw) break;
        }
      }
    } else if (process.platform === "win32") {
      const out = execFileSync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { encoding: "utf8", timeout: 1500, windowsHide: true },
      );
      const m = /MachineGuid\s+REG_\w+\s+([^\r\n]+)/i.exec(out);
      if (m && m[1]) raw = m[1].trim();
    }
  } catch {
    raw = "";
  }
  if (!raw) return null;
  return createHash("sha256")
    .update("anywhereai-machine-v1:" + raw.toLowerCase())
    .digest("hex")
    .slice(0, 32);
}

function sameServerHost(a, b) {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.hostname.toLowerCase() !== ub.hostname.toLowerCase()) return false;
    if (ua.pathname.replace(/\/+$/, "") !== ub.pathname.replace(/\/+$/, "")) return false;
    const pa = ua.port || (ua.protocol === "https:" ? "443" : "80");
    const pb = ub.port || (ub.protocol === "https:" ? "443" : "80");
    return pa === pb || ((pa === "80" || pa === "443") && (pb === "80" || pb === "443"));
  } catch {
    return a === b;
  }
}

const BUILTIN_DSH_NAMES = new Set(["dsh", "ds-bot"]);
const INTERNAL_BOT_COMMAND_NAMES = new Set(["ds-bot"]);
function baseExecutableName(rawCmd) {
  const s = String(rawCmd ?? "").trim();
  if (!s) return "";
  const parts = s.split(/[\\/]+/).filter(Boolean);
  const base = (parts[parts.length - 1] || "").toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com|sh|mjs|cjs)$/i, "");
}
function isBuiltinDshAgentId(id) {
  const norm = typeof id === "string" ? id.trim().toLowerCase() : "";
  if (!norm) return false;
  return BUILTIN_DSH_NAMES.has(norm) || BUILTIN_DSH_NAMES.has(baseExecutableName(norm));
}
function isBundledDshRuntimePath(rawPath) {
  const norm = String(rawPath ?? "").trim().replace(/\\/g, "/").toLowerCase();
  if (!norm) return false;
  if (norm.includes("/dsh-runtime/")) return true;
  if (norm.includes("/runtime/node_modules/@deepseek-ai/dsh")) return true;
  if (norm.includes("/runtime/node_modules/.bin/dsh")) return true;
  if (norm.includes("/opt/anywhereai/") && (norm.endsWith("/host.mjs") || /\/dsh(\.(exe|cmd|bat|com|sh|mjs|cjs))?$/.test(norm))) {
    return true;
  }
  if (norm.endsWith("/runtime/host.mjs") || norm.endsWith("/runtime/src/host.mjs")) return true;
  return false;
}
function isBuiltinDshCommand(rawCmd, mod, searchDirs) {
  const cmd = String(rawCmd ?? "").trim();
  if (!cmd) return false;
  if (INTERNAL_BOT_COMMAND_NAMES.has(baseExecutableName(cmd)) || isBundledDshRuntimePath(cmd)) return true;
  const candidates = [];
  if (path.isAbsolute(cmd) || /[\\/]/.test(cmd)) {
    candidates.push(cmd);
  } else if (mod && typeof mod.findExecutable === "function") {
    const found = mod.findExecutable(cmd, "", searchDirs);
    if (found) candidates.push(found);
  }
  for (const cand of candidates) {
    if (INTERNAL_BOT_COMMAND_NAMES.has(baseExecutableName(cand)) || isBundledDshRuntimePath(cand)) return true;
    try {
      const real = fs.realpathSync(cand);
      if (INTERNAL_BOT_COMMAND_NAMES.has(baseExecutableName(real)) || isBundledDshRuntimePath(real)) return true;
    } catch { /* missing or unreadable target */ }
  }
  return false;
}
const FALLBACK_STRUCTURED_CLI_SPECS = {
  claude: {
    id: "claude",
    name: "Claude Code",
    outdatedBelow: "2.0.0",
    installHint: "npm install -g @anthropic-ai/claude-code",
  },
  codex: {
    id: "codex",
    name: "Codex",
    minimumVersions: ["0.136.0"],
    installHint: "npm install -g @openai/codex",
  },
};

function getStructuredCliSpecSafe(mod, baseId) {
  const fromMod = typeof mod?.getStructuredCliSpec === "function"
    ? mod.getStructuredCliSpec(baseId)
    : mod?.STRUCTURED_CLI_SPECS?.[baseId];
  return fromMod || FALLBACK_STRUCTURED_CLI_SPECS[baseId];
}

function claudeNativeAgentConfig(home, claudeConfigDir) {
  const customDir = typeof claudeConfigDir === "string" && claudeConfigDir.trim()
    ? claudeConfigDir.trim()
    : "";
  if (!customDir) return nativeAgentConfig(home, "claude");
  try {
    const file = path.join(customDir, "settings.json");
    if (fs.statSync(file).size > 1024 * 1024) return { files: {}, ready: false, configured: false };
    const settings = fs.readFileSync(file, "utf8");
    let parsed;
    try { parsed = JSON.parse(settings); } catch { /* ignore */ }
    const ready = !!(parsed?.env?.ANTHROPIC_API_KEY || parsed?.env?.ANTHROPIC_AUTH_TOKEN);
    return {
      files: ready ? { "settings.json": JSON.stringify({ env: parsed.env, modelSettings: parsed.modelSettings }) } : {},
      ready,
      configured: !!settings,
    };
  } catch {
    return { files: {}, ready: false, configured: false };
  }
}

function profileOverriddenEnvKeys(structuredProfile) {
  const keys = new Set();
  const envObj = structuredProfile?.env;
  if (envObj && typeof envObj === "object") {
    for (const k of Object.keys(envObj)) keys.add(k);
  }
  return keys;
}

const DESKTOP_DIAG_SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\bsk-[A-Za-z0-9._-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[bpa]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\bya29\.[A-Za-z0-9._-]{15,}/g,
  /\b(?:tok|aa)_[A-Za-z0-9._-]{8,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\b((?:https?|wss?|ftp|ssh):\/\/[^/\s:@]+):([^/\s@]+)@/gi,
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|bot[_-]?token|device[_-]?token|token|secret|password|passwd|authorization|cookie|private[_-]?key)\s*([:=])\s*(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s'",;}{)\]]{4,})/gi,
];

const DESKTOP_DIAG_SECRET_KEY = /^(device_?token|pairing_?code|token|access_?token|auth_?token|refresh_?token|id_?token|bot_?token|api_?token|oauth_?token|authorization|cookie|set-cookie|password|passwd|secret|client_?secret|api_?key|x-api-key|private_?key|ticket)$/i;

function redactDesktopDiagText(raw, maxLen = 300) {
  let out = String(raw ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!out) return "";
  for (const re of DESKTOP_DIAG_SECRET_PATTERNS) {
    out = out.replace(re, (match, g1, g2) => {
      if (match.includes("://") && g1 && g2) return `${g1}:[redacted]@`;
      if (g1 && (g2 === "=" || g2 === ":")) return `${g1}${g2}[redacted]`;
      return "[redacted]";
    });
  }
  return out.slice(0, maxLen);
}

function sanitizeDesktopDiagValue(val, depth = 0) {
  if (val === null || typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  if (typeof val === "string") return redactDesktopDiagText(val, 200);
  if (depth >= 4) return undefined;
  if (Array.isArray(val)) {
    const out = [];
    for (const item of val.slice(0, 16)) {
      const cleaned = sanitizeDesktopDiagValue(item, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (typeof val === "object") {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(val)) {
      if (count >= 16) break;
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      const key = String(k).slice(0, 80);
      if (!key) continue;
      const cleaned = DESKTOP_DIAG_SECRET_KEY.test(key) ? "[redacted]" : sanitizeDesktopDiagValue(v, depth + 1);
      if (cleaned !== undefined) {
        out[key] = cleaned;
        count += 1;
      }
    }
    return out;
  }
  return undefined;
}

function sanitizeDesktopDiagnostics(list) {
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const out = [];
  for (const item of list) {
    if (!item || typeof item.code !== "string" || !item.code.trim()) continue;
    const code = item.code.trim().slice(0, 80);
    const level = item.level === "info" || item.level === "error" ? item.level : "warn";
    const message = redactDesktopDiagText(item.message ?? code, 300) || code;
    const at = typeof item.at === "number" && Number.isFinite(item.at) && item.at >= 0 && item.at <= Number.MAX_SAFE_INTEGER
      ? Math.trunc(item.at)
      : undefined;
    const rawDetail = item.detail && typeof item.detail === "object" && !Array.isArray(item.detail)
      ? sanitizeDesktopDiagValue(item.detail, 0)
      : undefined;
    const detail = rawDetail && Object.keys(rawDetail).length > 0 ? rawDetail : undefined;
    out.push({
      code,
      level,
      message,
      ...(at !== undefined ? { at } : {}),
      ...(detail !== undefined ? { detail } : {}),
    });
    if (out.length >= 16) break;
  }
  return out.length > 0 ? out : undefined;
}

function buildDesktopProbeFailureDiagnostics(name, status, exitCode) {
  const safeName = String(name || "CLI").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120) || "CLI";
  const safeStatus = String(status || "missing").slice(0, 40);
  let message;
  switch (safeStatus) {
    case "timeout":
      message = `${safeName} CLI version probe timed out`;
      break;
    case "cwd_access_denied":
      message = `${safeName} CLI version probe failed due to working directory access permissions`;
      break;
    case "output_limit":
      message = `${safeName} CLI version probe exceeded maximum output limit`;
      break;
    case "refused":
      message = `${safeName} CLI refused version probe${typeof exitCode === "number" ? ` (exit ${exitCode})` : ""}`;
      break;
    default:
      message = `${safeName} CLI executable could not be started`;
      break;
  }
  return sanitizeDesktopDiagnostics([
    {
      code: `cli_probe_${safeStatus}`,
      level: "error",
      message,
      at: Date.now(),
      detail: {
        probeStatus: safeStatus,
        ...(typeof exitCode === "number" && Number.isFinite(exitCode) ? { exitCode } : {}),
      },
    },
  ]);
}

function clampScannedAgentCard(card) {
  if (!card || typeof card !== "object") return card;
  const out = { ...card };
  if (typeof out.id === "string") out.id = out.id.trim().slice(0, 200);
  out.name = String(out.name || out.id || "").trim().slice(0, 200) || String(out.id || "").slice(0, 200);
  if (out.command !== undefined) out.command = String(out.command).slice(0, 400);
  if (Array.isArray(out.args)) out.args = out.args.slice(0, 40).map((a) => String(a).slice(0, 400));
  if (out.path !== undefined) out.path = String(out.path).slice(0, 4096);
  if (out.version !== undefined) out.version = String(out.version).slice(0, 200);
  if (out.minimumVersion !== undefined) out.minimumVersion = String(out.minimumVersion).slice(0, 100);
  if (out.compatWarning !== undefined) out.compatWarning = String(out.compatWarning).slice(0, 500);
  if (out.upgradeHint !== undefined) out.upgradeHint = String(out.upgradeHint).slice(0, 300);
  if (out.diagnostics !== undefined) {
    const cleanDiags = sanitizeDesktopDiagnostics(out.diagnostics);
    if (cleanDiags) out.diagnostics = cleanDiags;
    else delete out.diagnostics;
  }
  if (out.extends !== undefined) out.extends = String(out.extends).slice(0, 120);
  if (out.loginHint !== undefined) out.loginHint = String(out.loginHint).slice(0, 500);
  if (out.loginCommand !== undefined) out.loginCommand = String(out.loginCommand).slice(0, 300);
  if (out.resumeCommand !== undefined) out.resumeCommand = String(out.resumeCommand).slice(0, 300);
  if (out.installHint !== undefined) out.installHint = String(out.installHint).slice(0, 500);
  if (out.error !== undefined) out.error = String(out.error).slice(0, 200);
  return out;
}

function compileVersionPatternDesktop(mod, pattern) {
  if (!pattern || typeof pattern !== "string") return undefined;
  const trimmed = pattern.trim();
  if (!trimmed) return undefined;
  if (typeof mod?.compileVersionPattern === "function") {
    return mod.compileVersionPattern(trimmed);
  }
  try {
    const re = new RegExp(trimmed, "i");
    return (raw) => {
      const clean = String(raw || "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
      const m = re.exec(clean);
      const captured = (m?.[1] ?? m?.[0])?.trim();
      return captured || undefined;
    };
  } catch {
    return undefined;
  }
}

function resolveStructuredMinimumPolicyDesktop(mod, profile, baseMinimumVersions) {
  if (typeof mod?.resolveStructuredMinimumPolicy === "function") {
    return mod.resolveStructuredMinimumPolicy(profile, baseMinimumVersions);
  }
  if (Array.isArray(profile?.minimumVersions) && profile.minimumVersions.length > 0) {
    return [...profile.minimumVersions];
  }
  if (profile?.minimumVersion) {
    if (Array.isArray(baseMinimumVersions) && baseMinimumVersions.length > 1) {
      const parseMajor = (v) => {
        const m = /^v?(\d+)/.exec(String(v || "").trim());
        return m ? Number.parseInt(m[1], 10) : undefined;
      };
      const patchedMajor = parseMajor(profile.minimumVersion);
      if (patchedMajor !== undefined) {
        const updated = baseMinimumVersions.filter((f) => parseMajor(f) !== patchedMajor);
        updated.push(profile.minimumVersion);
        return updated;
      }
    }
    return [profile.minimumVersion];
  }
  return Array.isArray(baseMinimumVersions) && baseMinimumVersions.length > 0 ? [...baseMinimumVersions] : undefined;
}

const CLAUDE_AUTH_ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];
function readEnvKeyCaseAwareDesktop(env, key, platform = process.platform) {
  if (!env || typeof env !== "object") return undefined;
  if (platform !== "win32") return typeof env[key] === "string" ? env[key] : undefined;
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === "string") return v;
  }
  return undefined;
}
function deleteEnvKeyCaseAwareDesktop(env, key, platform = process.platform) {
  if (!env || typeof env !== "object") return;
  if (platform !== "win32") {
    delete env[key];
    return;
  }
  const upper = key.toUpperCase();
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() === upper) delete env[k];
  }
}
function hasExplicitClaudeAuthEnvDesktop(env, platform = process.platform) {
  if (!env || typeof env !== "object") return false;
  return CLAUDE_AUTH_ENV_KEYS.some((k) => Boolean(readEnvKeyCaseAwareDesktop(env, k, platform)?.trim()));
}

async function probeStructuredProfileAuthDesktop(mod, profile, bin, env) {
  const authCheck = profile?.authCheck;
  if (!authCheck || !Array.isArray(authCheck.args) || authCheck.args.length === 0) {
    return undefined;
  }
  if (typeof mod?.probeStructuredProfileAuth === "function") {
    try {
      return await mod.probeStructuredProfileAuth(profile, bin, { env });
    } catch {
      return "unknown";
    }
  }
  if (typeof mod?.probeAcpAuthStatus !== "function" || typeof mod?.buildDeclarativeAuthParser !== "function") {
    return undefined;
  }
  const synthSpec = {
    id: profile.id,
    name: profile.name || profile.id,
    command: bin,
    args: () => [],
    authCheckArgs: authCheck.args,
    ...(authCheck.timeoutMs !== undefined ? { authCheckTimeoutMs: authCheck.timeoutMs } : {}),
    parseAuthStatus: mod.buildDeclarativeAuthParser(authCheck),
  };
  try {
    return await mod.probeAcpAuthStatus(synthSpec, bin, { env });
  } catch {
    return "unknown";
  }
}

const stripBuiltinDsh = (ids) =>
  Array.isArray(ids)
    ? [...new Set(ids.map((id) => (typeof id === "string" ? id.trim() : "")).filter((id) => Boolean(id) && !isBuiltinDshAgentId(id)))]
    : [];
const hasLegacyDshIds = (ids) =>
  Array.isArray(ids) && ids.some((id) => typeof id !== "string" || id.trim() !== id || isBuiltinDshAgentId(id));

const FORBIDDEN_CAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function normalizeModelCapabilities(raw, allowedModels) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const allowSet = Array.isArray(allowedModels) ? new Set(allowedModels) : null;
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (count >= 64) break;
    const key = String(rawKey || "").trim();
    if (!key || key.length > 200 || FORBIDDEN_CAP_KEYS.has(key)) continue;
    if (allowSet && !allowSet.has(key)) continue;
    const arr = Array.isArray(rawVal)
      ? rawVal
      : (rawVal && typeof rawVal === "object" ? (rawVal.input ?? rawVal.inputModalities) : null);
    if (!Array.isArray(arr)) continue;
    let hasText = false;
    let hasImage = false;
    for (const item of arr) {
      if (typeof item !== "string") continue;
      const v = item.trim().toLowerCase();
      if (v === "text") hasText = true;
      else if (v === "image") hasImage = true;
    }
    if (!hasText && !hasImage) continue;
    out[key] = { input: hasImage ? ["text", "image"] : ["text"] };
    count += 1;
  }
  return out;
}

function createSetupRuntime({ app, safeStorage, webIndex, getWebDir, getManager, hasManager, dev = false, devUrl, devOrigin, onProvisionProgress, onMigrationProgress, onPendingMigrationChanged, onVaultSyncState, onSecretsChanged, onAgentsUpdated, onLocalCoreReady, onLocalCoreState, onPersonalServerChanged, powerSaveBlocker, personalServerHooks, machineFingerprint, agentScanTtlMs = 60_000, shutdownStepTimeoutMs = 2_500, scanAgentsImpl, utilityProcess, diagnostics }) {
  const resolveWebDir = () => {
    try {
      const candidate = typeof getWebDir === "function" ? getWebDir() : null;
      if (typeof candidate === "string" && candidate.trim()) return path.resolve(candidate);
    } catch { /* fall back to bundled webIndex */ }
    return path.dirname(webIndex);
  };
  const allowedDevOrigin = resolveDevOrigin({ dev, devUrl, devOrigin });
  const dir = app.getPath("userData"),
    file = path.join(dir, "setup-secrets.bin");
  const scanTtlMs = Number.isFinite(agentScanTtlMs) && agentScanTtlMs >= 0 ? agentScanTtlMs : 60_000;
  const stepTimeoutMs = Number.isFinite(shutdownStepTimeoutMs) && shutdownStepTimeoutMs > 0 ? Math.floor(shutdownStepTimeoutMs) : 2_500;
  const withTimeout = (promise, ms) => {
    let timer;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };
  let cachedMachineFingerprint;
  const getMachineFingerprint = () => {
    if (typeof machineFingerprint === "string") return machineFingerprint.trim() || null;
    if (machineFingerprint === null) return null;
    if (cachedMachineFingerprint === undefined) {
      cachedMachineFingerprint = resolveDefaultMachineFingerprint();
    }
    return cachedMachineFingerprint;
  };
  // Local-mode Core + embedded PostgreSQL run in an Electron utility process when available, so hub CPU work never
  // blocks the main process. `AA_INPROCESS_CORE=1` (or no utilityProcess, e.g. unit tests) keeps the old in-process path.
  const coreProcess = utilityProcess && process.env.AA_INPROCESS_CORE !== "1"
    ? createCoreProcess({ utilityProcess, onUnexpectedExit: (info) => onCoreProcessExit(info) })
    : undefined;
  let inProcessCoreLog = null;
  const offDiagnosticsVerbose = diagnostics?.onVerboseChange?.(({ coreLevel }) => {
    if (inProcessCoreLog) {
      try { inProcessCoreLog.level = coreLevel; } catch { /* ignore */ }
    }
    if (coreProcess?.running?.()) {
      void coreProcess.setLogLevel(coreLevel);
    }
  });
  let lastLocalCorePort = 0,
    coreRestartTimer,
    coreRestartAttempt = 0,
    coreHealthySince = 0;
  let cachedSecrets,
    cachedStamp,
    data = {},
    core,
    pg,
    gateway,
    gatewayStarting,
    target,
    origin,
    starting,
    statusTask,
    dshAdapter,
    dshSignature,
    dshWebUrl,
    dshBotSyncTimer,
    relayManager,
    cachedAgents = null,
    agentsScannedAt = 0,
    agentsScanTask = null,
    agentsScanTaskEpoch = 0,
    agentsScanTaskForce = false,
    agentsScanEpoch = 0,
    agentsScanAbort = null,
    adaptersRestored = false,
    restoreAdaptersTask = null,
    shutdownPromise = null,
    disposed = false,
    lastVaultSyncState = { state: "stopped", documents: 0, conflicts: 0, conflictPaths: [] };
  // Personal Computer as Server (Mobile Remote Access) runtime state — strictly isolated to local mode.
  const CAPACITOR_MOBILE_ORIGINS = new Set(["capacitor://localhost", "https://localhost"]);
  const CHALLENGE_HEX_RE = /^[0-9a-f]{32}$/i;
  const EXTERNAL_PAIR_RATE_WINDOW_MS = 60_000;
  const allowedExternalHosts = new Set();
  const allowedExternalOrigins = new Set();
  const activeExternalSockets = new Set();
  const activeUpgradeSockets = new Set();
  const externalPairHits = new Map();
  const psHooks = personalServerHooks || {};
  const externalPairRateMax = Number.isInteger(psHooks.externalPairRateMax) && psHooks.externalPairRateMax > 0
    ? psHooks.externalPairRateMax
    : 20;
  const sleepGuard = createSleepGuard(powerSaveBlocker);
  const localFsGateway = createLocalFsGateway({
    getAuthTokens: () => {
      try { load(); } catch { /* ignore */ }
      const out = [];
      if (typeof data.clientToken === "string" && data.clientToken) out.push(data.clientToken);
      if (data.mode === "local" && typeof data.adminToken === "string" && data.adminToken) out.push(data.adminToken);
      return out;
    },
    resolveDirectDevice: async (deviceId) => {
      if (disposed || !deviceId) return null;
      try { load(); } catch { /* ignore */ }
      const localId = typeof data.device?.deviceId === "string" ? data.device.deviceId.trim() : "";
      if (localId && localId === deviceId && (typeof hasManager !== "function" || hasManager())) {
        try {
          const mgr = await getManager();
          const directNode = typeof mgr?.getDirectNode === "function" ? mgr.getDirectNode(deviceId) : undefined;
          if (directNode) return { kind: "local", node: directNode };
        } catch { /* fall through to Hub */ }
      }
      if (relayManager && typeof relayManager.getDirectNode === "function") {
        const relayNode = relayManager.getDirectNode(deviceId);
        if (relayNode) return { kind: "ssh-relay", node: relayNode };
      }
      return null;
    },
  });
  let lanGateway = null;
  let lanGatewayHost = null;
  let pendingTunnelVerify = null;
  let verifiedTunnelRecord = null;
  let personalServerEpoch = 0;
  let personalServerOpQueue = Promise.resolve();
  const serializePersonalServerOp = (fn) => {
    const next = personalServerOpQueue.then(fn, fn);
    personalServerOpQueue = next.catch(() => undefined);
    return next;
  };
  const checkExternalPairRateLimit = (req, isLan) => {
    const now = Date.now();
    let sourceKey = String(req.socket?.remoteAddress || "unknown").trim().toLowerCase();
    if (!isLan && (sourceKey === "127.0.0.1" || sourceKey === "::1" || sourceKey === "::ffff:127.0.0.1")) {
      const cfIp = typeof req.headers["cf-connecting-ip"] === "string" ? req.headers["cf-connecting-ip"].trim() : "";
      const realIp = typeof req.headers["x-real-ip"] === "string" ? req.headers["x-real-ip"].trim() : "";
      const xff = typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"].split(",")[0]?.trim() : "";
      const hint = (cfIp || realIp || xff).slice(0, 64).toLowerCase();
      sourceKey = hint ? `ext:${hint}` : `ext-host:${normalizeHostHeader(req.headers.host) || "unknown"}`;
    }
    if (externalPairHits.size >= 1024 && !externalPairHits.has(sourceKey)) {
      for (const [k, arr] of externalPairHits) {
        const fresh = arr.filter((t) => now - t < EXTERNAL_PAIR_RATE_WINDOW_MS);
        if (fresh.length === 0) externalPairHits.delete(k);
        else externalPairHits.set(k, fresh);
      }
      if (externalPairHits.size >= 1024) {
        const oldestKey = externalPairHits.keys().next().value;
        if (oldestKey !== undefined) externalPairHits.delete(oldestKey);
      }
    }
    const prev = externalPairHits.get(sourceKey) || [];
    const recent = prev.filter((t) => now - t < EXTERNAL_PAIR_RATE_WINDOW_MS);
    if (recent.length >= externalPairRateMax) {
      externalPairHits.set(sourceKey, recent);
      return false;
    }
    recent.push(now);
    externalPairHits.set(sourceKey, recent);
    return true;
  };
  let personalServerRuntime = {
    active: false,
    paused: false,
    publicUrl: undefined,
    allowedHost: undefined,
    derpRegion: undefined,
    derpSlow: false,
    errorCode: undefined,
    errorDetail: undefined,
    authUrl: undefined,
    conflictPort: undefined,
    conflictTarget: undefined,
    tailscale: undefined,
    updatedAt: 0,
  };
  const pendingSwitches = new Map();
  const PENDING_SWITCH_TTL_MS = 15 * 60_000;
  const pendingBotNames = new Set();
  const deletedBotIds = new Set();
  function safePrepareVaultSwitch(manager, opts) {
    try {
      if (typeof manager?.storage?.resolve !== "function") return { switched: false };
      const loc = manager.storage.resolve();
      if (!loc?.vault?.path || !loc?.home?.path) return { switched: false };
      return prepareVaultForHubSwitch({
        vaultDir: loc.vault.path,
        homeDir: loc.home.path,
        ...opts,
      });
    } catch {
      return { switched: false };
    }
  }
  const createRestHttpAgent = () => new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    timeout: 25_000,
    maxSockets: 48,
    maxFreeSockets: 16,
    scheduling: "lifo",
  });
  const createRestHttpsAgent = () => new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    timeout: 25_000,
    maxSockets: 48,
    maxFreeSockets: 16,
    scheduling: "lifo",
  });
  let restHttpAgent = createRestHttpAgent();
  let restHttpsAgent = createRestHttpsAgent();
  const retiredAgents = new Map();
  const loopbackProxySseRequests = new Set();
  const externalProxySseRequests = new Set();
  const loopbackRestProxies = new Set();
  const STALLED_LOOPBACK_REST_MS = 3_000;
  const destroyAgentFreeSockets = (ag) => {
    if (!ag || !ag.freeSockets) return;
    for (const list of Object.values(ag.freeSockets)) {
      if (!Array.isArray(list)) continue;
      for (const sock of [...list]) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
    }
  };
  const destroyAllRetiredAgents = () => {
    for (const [oldAg, poll] of [...retiredAgents.entries()]) {
      if (poll) clearInterval(poll);
      try { oldAg.destroy(); } catch { /* ignore */ }
    }
    retiredAgents.clear();
  };
  const retireAgentGracefully = (ag) => {
    if (!ag) return;
    destroyAgentFreeSockets(ag);
    const hasActive = () => {
      const sockMap = ag.sockets && typeof ag.sockets === "object" ? Object.values(ag.sockets) : [];
      if (sockMap.some((list) => Array.isArray(list) && list.length > 0)) return true;
      const reqMap = ag.requests && typeof ag.requests === "object" ? Object.values(ag.requests) : [];
      return reqMap.some((list) => Array.isArray(list) && list.length > 0);
    };
    if (!hasActive()) {
      try { ag.destroy(); } catch { /* ignore */ }
      return;
    }
    // Keep retired agent alive briefly so healthy in-flight writes/uploads/Personal Server requests finish cleanly,
    // then hard-destroy once drained (or after 120s ceiling) so wedged sockets can never leak forever.
    const started = Date.now();
    const poll = setInterval(() => {
      destroyAgentFreeSockets(ag);
      if (!retiredAgents.has(ag)) {
        clearInterval(poll);
        return;
      }
      if (!hasActive() || Date.now() - started >= 120_000) {
        clearInterval(poll);
        retiredAgents.delete(ag);
        try { ag.destroy(); } catch { /* ignore */ }
      }
    }, 2_000);
    poll.unref?.();
    retiredAgents.set(ag, poll);
  };
  const flushUpstreamConnections = ({
    destroyAllAgents = false,
    rotateAgents = false,
    abortStalledLoopbackRest = false,
    closeLoopbackSse = false,
    closeExternalSse = false,
  } = {}) => {
    if (destroyAllAgents) {
      const oldHttp = restHttpAgent;
      const oldHttps = restHttpsAgent;
      restHttpAgent = createRestHttpAgent();
      restHttpsAgent = createRestHttpsAgent();
      try { oldHttp.destroy(); } catch { /* ignore */ }
      try { oldHttps.destroy(); } catch { /* ignore */ }
      destroyAllRetiredAgents();
    } else if (rotateAgents) {
      // Swap to fresh Agent instances so all subsequent requests get fresh TCP/TLS connections, DNS,
      // and clean TLS session caches even if prior sockets were half-open or saturated, while allowing
      // healthy in-flight writes and Personal Server mobile requests on the retired pool to finish cleanly.
      const oldHttp = restHttpAgent;
      const oldHttps = restHttpsAgent;
      restHttpAgent = createRestHttpAgent();
      restHttpsAgent = createRestHttpsAgent();
      retireAgentGracefully(oldHttp);
      retireAgentGracefully(oldHttps);
    } else {
      // Only destroy idle pooled sockets so active in-flight HTTP writes, uploads, /ask calls,
      // and concurrent Personal Server mobile requests are never aborted while new requests dial fresh sockets.
      destroyAgentFreeSockets(restHttpAgent);
      destroyAgentFreeSockets(restHttpsAgent);
    }
    if (abortStalledLoopbackRest) {
      const now = Date.now();
      for (const entry of [...loopbackRestProxies]) {
        if (entry.headersReceived || now - entry.startedAt < STALLED_LOOPBACK_REST_MS) continue;
        // Always safe to abort idempotent GET/HEAD reads or writes whose upstream TCP/TLS never connected yet;
        // NEVER destroy a connected in-flight POST/PUT/PATCH/DELETE write/upload (avoids E_OUTCOME_UNKNOWN).
        const isIdempotentRead = entry.method === "GET" || entry.method === "HEAD";
        if (isIdempotentRead || !entry.connected) {
          try { entry.proxy.destroy(new Error("E_RECONNECT_FLUSH")); } catch { /* ignore */ }
        }
      }
    }
    if (closeLoopbackSse) {
      for (const reqProxy of [...loopbackProxySseRequests]) {
        try { reqProxy.destroy(new Error("E_RECONNECT_FLUSH")); } catch { /* ignore */ }
      }
      loopbackProxySseRequests.clear();
    }
    if (closeExternalSse) {
      for (const reqProxy of [...externalProxySseRequests]) {
        try { reqProxy.destroy(new Error("E_RECONNECT_FLUSH")); } catch { /* ignore */ }
      }
      externalProxySseRequests.clear();
    }
  };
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
  const toPublicPendingMigration = (pm) => {
    if (!pm || typeof pm !== "object") return null;
    return {
      pendingJoinId: pm.pendingJoinId,
      url: pm.url,
      scenario: pm.scenario,
      needsChoice: true,
      alreadyConnected: true,
      supportsMigrationApi: Boolean(pm.supportsMigrationApi),
      localLive: Boolean(pm.localLive),
      localSummary: pm.localSummary,
      remoteSummary: pm.remoteSummary,
      preview: pm.preview ?? null,
      localModel: pm.localModel ?? null,
    };
  };
  const notifyPendingMigrationChanged = () => {
    try {
      const pub = data.mode === "remote" && data.pendingMigration ? toPublicPendingMigration(data.pendingMigration) : null;
      onPendingMigrationChanged?.(pub);
    } catch { /* best effort */ }
  };
  const encryptStagedBuffer = (buf, key) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(buf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]);
  };
  const decryptStagedBuffer = (raw, keyHex) => {
    const key = Buffer.from(String(keyHex || ""), "hex");
    if (key.length !== 32 || raw.length < 28) throw new Error("E_MIGRATION_STAGE_CORRUPT");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const body = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  };
  const clearStagedPendingMigration = ({ saveNow = true, notify = true } = {}) => {
    const prev = data.pendingMigration;
    if (!prev) return;
    if (prev.stagedDir) {
      try { fs.rmSync(prev.stagedDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    delete data.pendingMigration;
    if (saveNow) save();
    if (notify) notifyPendingMigrationChanged();
  };
  async function stageLocalSnapshotForPendingMigration({ pendingId, localBase, localToken, sourceLabel }) {
    if (!localBase || !localToken) return null;
    const expRes = await fetch(localBase + "/api/v1/migration/export", {
      method: "POST",
      headers: {
        authorization: "Bearer " + localToken,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        includeSecrets: true,
        includeInlineAssets: true,
        sourceLabel,
      }),
      signal: AbortSignal.timeout(60000),
      redirect: "error",
    });
    const expJson = await expRes.json().catch(() => null);
    if (!expRes.ok || !expJson?.bundle) return null;
    const key = randomBytes(32);
    const stagedDir = path.join(dir, "pending-migrations", pendingId);
    fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
    const bundleFile = path.join(stagedDir, "bundle.enc");
    fs.writeFileSync(bundleFile, encryptStagedBuffer(Buffer.from(JSON.stringify(expJson.bundle), "utf8"), key), { mode: 0o600 });
    const assetFiles = [];
    const omitted = Array.isArray(expJson.bundle.assets)
      ? expJson.bundle.assets.filter((a) => a && !a.dataBase64 && a.path)
      : [];
    if (omitted.length > 0) {
      const assetsDir = path.join(stagedDir, "assets");
      fs.mkdirSync(assetsDir, { recursive: true, mode: 0o700 });
      const lBase = String(localBase).replace(/\/+$/, "");
      for (let i = 0; i < omitted.length; i++) {
        const a = omitted[i];
        try {
          const encoded = a.path.split("/").map((s) => encodeURIComponent(s)).join("/");
          const dl = await fetch(`${lBase}/api/v1/docs/assets/${encoded}`, {
            headers: { authorization: "Bearer " + localToken },
            signal: AbortSignal.timeout(30_000),
          });
          if (!dl.ok) continue;
          const rawBuf = Buffer.from(await dl.arrayBuffer());
          const outFile = path.join(assetsDir, `${i}.enc`);
          fs.writeFileSync(outFile, encryptStagedBuffer(rawBuf, key), { mode: 0o600 });
          assetFiles.push({ path: a.path, mediaType: a.mediaType || "application/octet-stream", file: outFile });
        } catch {
          /* non-fatal per-asset failure */
        }
      }
    }
    return {
      stagedDir,
      bundleFile,
      encKeyHex: key.toString("hex"),
      assetFiles,
    };
  }
  async function uploadStagedAssets(assetFiles, encKeyHex, remoteUrl, remoteToken) {
    if (!Array.isArray(assetFiles) || assetFiles.length === 0 || !remoteUrl || !remoteToken) return 0;
    const rBase = String(remoteUrl).replace(/\/+$/, "");
    let uploaded = 0;
    for (const item of assetFiles) {
      try {
        if (!item?.file || !item?.path || !fs.existsSync(item.file)) continue;
        const buf = decryptStagedBuffer(fs.readFileSync(item.file), encKeyHex);
        const up = await fetch(`${rBase}/api/v1/docs/assets`, {
          method: "POST",
          headers: {
            authorization: "Bearer " + remoteToken,
            "content-type": item.mediaType || "application/octet-stream",
            "x-asset-path": encodeURIComponent(item.path),
          },
          body: buf,
          signal: AbortSignal.timeout(60_000),
        });
        if (up.ok) uploaded++;
      } catch {
        /* non-fatal per-asset failure */
      }
    }
    return uploaded;
  }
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
  const makeSetupError = (code, detail, extra = {}) => {
    const err = new Error(code);
    err.code = code;
    if (detail) err.detail = String(detail);
    Object.assign(err, extra);
    return err;
  };
  const request = async (base, route, body, token) => {
    let r;
    try {
      r = await fetch(base + route, {
        method: body ? "POST" : "GET",
        headers: {
          ...(token ? { authorization: "Bearer " + token } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
    } catch (err) {
      throw makeSetupError(
        "E_CONNECTION_FAILED",
        `Cannot reach ${base}${route}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || typeof j !== "object") {
      const code = /^E_[A-Z_]+$/.test(j?.error?.code) ? j.error.code : "E_CONNECTION_FAILED";
      const msg = typeof j?.error?.message === "string" && j.error.message
        ? j.error.message
        : `HTTP ${r.status} from ${base}${route} (${j ? "unexpected response" : "non-JSON response — check firewall, security group, or reverse proxy"})`;
      throw makeSetupError(code, msg, { status: r.status });
    }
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
  const getGatewayPort = () => {
    try {
      const addr = gateway?.address?.();
      return addr && typeof addr === "object" && typeof addr.port === "number" ? addr.port : 0;
    } catch {
      return 0;
    }
  };
  const trackExternalSocket = (sock) => {
    if (!sock || activeExternalSockets.has(sock)) return;
    activeExternalSockets.add(sock);
    sock.once("close", () => {
      activeExternalSockets.delete(sock);
    });
  };
  const destroyActiveExternalSockets = () => {
    for (const sock of [...activeExternalSockets]) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    activeExternalSockets.clear();
  };
  const trackUpgradeSocket = (sock) => {
    if (!sock || activeUpgradeSockets.has(sock)) return;
    activeUpgradeSockets.add(sock);
    sock.once("close", () => {
      activeUpgradeSockets.delete(sock);
    });
  };
  const destroyActiveUpgradeSockets = () => {
    for (const sock of [...activeUpgradeSockets]) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    activeUpgradeSockets.clear();
  };
  const normalizeHeaderSingleLine = (v) => {
    if (typeof v !== "string") return null;
    if (/[\r\n\0]/.test(v)) return null;
    return v;
  };
  const createGatewayRequestHandler = ({
    getLoopbackHost,
    isLanListener = false,
    lanBindHost = null,
  }) => (req, res) => {
    if (isLanListener && !isPrivateClientRemoteIp(req.socket?.remoteAddress)) {
      res.writeHead(403);
      res.end();
      return;
    }
    const reqHost = normalizeHostHeader(req.headers.host);
    const reqHostNoDefaultHttps = reqHost && reqHost.endsWith(":443") ? reqHost.slice(0, -4) : null;
    const loopbackHost = getLoopbackHost();
    const isLoopbackReq = Boolean(!isLanListener && loopbackHost && reqHost === loopbackHost);
    const isLanReq = Boolean(isLanListener && lanBindHost && reqHost === lanBindHost);
    const isLocalMode = data.mode === "local";
    const matchedExternalHost = !isLanListener && isLocalMode && reqHost
      ? (allowedExternalHosts.has(reqHost)
          ? reqHost
          : (reqHostNoDefaultHttps && allowedExternalHosts.has(reqHostNoDefaultHttps) ? reqHostNoDefaultHttps : null))
      : null;
    const isExternalHttpsReq = Boolean(matchedExternalHost);
    const pendingMatchesHost = Boolean(
      pendingTunnelVerify &&
      (reqHost === pendingTunnelVerify.host || (reqHostNoDefaultHttps && reqHostNoDefaultHttps === pendingTunnelVerify.host)),
    );

    // Ephemeral tunnel ownership probe: strictly exact `GET/HEAD /healthz` (no query/dot-segments) for the exact
    // host being verified, gated by constant-time UTF-8 byte comparison and consumed immediately on match.
    if (
      !isLanListener &&
      isLocalMode &&
      pendingTunnelVerify &&
      Date.now() < pendingTunnelVerify.expiresAt &&
      pendingMatchesHost &&
      (req.method === "GET" || req.method === "HEAD") &&
      req.url === "/healthz"
    ) {
      const rawChallenge = typeof req.headers["x-aa-tunnel-challenge"] === "string"
        ? req.headers["x-aa-tunnel-challenge"].trim()
        : "";
      const expectedChallenge = pendingTunnelVerify.challenge;
      let challengeMatches = false;
      if (CHALLENGE_HEX_RE.test(rawChallenge) && typeof expectedChallenge === "string") {
        const rawBuf = Buffer.from(rawChallenge.toLowerCase(), "utf8");
        const expBuf = Buffer.from(expectedChallenge.toLowerCase(), "utf8");
        if (rawBuf.length === expBuf.length) {
          challengeMatches = timingSafeEqual(rawBuf, expBuf);
        }
      }
      if (challengeMatches) {
        const probeSecret = pendingTunnelVerify.secret;
        const probeChallenge = pendingTunnelVerify.challenge;
        pendingTunnelVerify = null;
        const proof = computeGatewayProbeProof(probeSecret, probeChallenge);
        res.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
          "x-aa-gateway-proof": proof,
        });
        res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok: true }));
        return;
      }
    }

    if (!isLoopbackReq && !isExternalHttpsReq && !isLanReq) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (isExternalHttpsReq || isLanReq) {
      trackExternalSocket(req.socket);
    }

    const reqBaseOrigin = isLanReq
      ? `http://${lanBindHost}`
      : isExternalHttpsReq
        ? `https://${matchedExternalHost}`
        : origin;

    let u;
    try {
      u = new URL(req.url, reqBaseOrigin);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }

    if (u.pathname.startsWith("/api/") || u.pathname === "/healthz") {
      const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
      if (reqOrigin) {
        let originAllowed = false;
        if (isLoopbackReq) {
          originAllowed = reqOrigin === origin || Boolean(allowedDevOrigin && reqOrigin === allowedDevOrigin);
        } else if (isExternalHttpsReq) {
          originAllowed = allowedExternalOrigins.has(reqOrigin) || CAPACITOR_MOBILE_ORIGINS.has(reqOrigin);
        } else if (isLanReq) {
          originAllowed = reqOrigin === `http://${lanBindHost}`;
        }
        if (!originAllowed) {
          res.writeHead(403);
          res.end();
          return;
        }
      }
      // Independent per-source-IP rate limit on external/LAN unauthenticated pairing routes so remote brute-force
      // cannot exhaust local Core's shared 127.0.0.1 rate-limit/lockout bucket.
      if (
        (isExternalHttpsReq || isLanReq) &&
        req.method === "POST" &&
        (u.pathname === "/api/v1/pair" || u.pathname === "/api/v1/join")
      ) {
        if (!checkExternalPairRateLimit(req, isLanReq)) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
          res.end(JSON.stringify({ error: { code: "E_RATE_LIMITED", message: "Too many pairing attempts from this address" } }));
          return;
        }
      }
      if (!target) {
        res.writeHead(503, { "retry-after": "1" });
        res.end();
        return;
      }
      const forwardToUpstream = (bufferedBody) => {
        if (req.aborted || (req.destroyed && !req.complete) || res.destroyed || res.writableEnded) {
          return;
        }
        if (!target) {
          if (!res.headersSent) {
            res.writeHead(503, { "retry-after": "1" });
            res.end();
          }
          return;
        }
        const dst = new URL(target + u.pathname + u.search),
          mod = dst.protocol === "https:" ? https : http;
        const isSse =
          req.method === "GET" &&
          (String(req.headers.accept ?? "").includes("text/event-stream") ||
            u.pathname.endsWith("/stream") ||
            u.pathname === "/api/v1/stream" ||
            u.pathname === "/api/v1/client/events" ||
            u.pathname === "/api/v1/chief/events");
        const isLargeTransfer =
          u.pathname.startsWith("/api/v1/attachments") ||
          u.pathname.startsWith("/api/v1/docs/assets") ||
          /^\/api\/v1\/plugins\/[^/]+\/blobs\//.test(u.pathname) ||
          u.pathname.endsWith("/files/raw") ||
          u.pathname.endsWith("/files/chunk");
        const isLongRest =
          u.pathname.endsWith("/ask") ||
          u.pathname.includes("/recheck") ||
          u.pathname.includes("/provision") ||
          u.pathname.startsWith("/api/v1/bots") ||
          u.pathname.startsWith("/api/v1/projects") ||
          u.pathname.startsWith("/api/v1/speech/") ||
          u.pathname.startsWith("/api/v1/plugins/") ||
          u.pathname.startsWith("/api/v1/mcp") ||
          u.pathname.startsWith("/api/v1/migration/") ||
          u.pathname.startsWith("/api/v1/server/upgrade/") ||
          u.pathname.startsWith("/api/v1/docs/import");
        const headers = { ...req.headers, host: dst.host };
        delete headers.origin;
        delete headers.cookie;
        delete headers.referer;
        delete headers["x-forwarded-host"];
        delete headers["x-forwarded-proto"];
        delete headers["x-forwarded-for"];
        delete headers["x-real-ip"];
        delete headers.forwarded;
        if (bufferedBody !== undefined) {
          delete headers["transfer-encoding"];
          headers["content-length"] = String(bufferedBody.length);
        }
        if (isExternalHttpsReq) {
          headers["x-forwarded-proto"] = "https";
          headers["x-forwarded-host"] = matchedExternalHost;
        } else if (isLanReq) {
          headers["x-forwarded-proto"] = "http";
          headers["x-forwarded-host"] = reqHost;
        }
        if (isSse || isLargeTransfer) {
          if (isSse) delete headers["accept-encoding"];
          req.socket?.setTimeout?.(0);
          res.socket?.setTimeout?.(0);
          if (isSse) res.socket?.setNoDelay?.(true);
        }
        const agent = isSse ? false : (dst.protocol === "https:" ? restHttpsAgent : restHttpAgent);
        const connectTimeoutMs = isSse ? 12_000 : 15_000;
        const preHeaderTimeoutMs = isSse
          ? 12_000
          : isLongRest
            ? 150_000
            : 60_000;
        const postHeaderIdleTimeoutMs = isSse
          ? 0
          : isLongRest
            ? 150_000
            : 60_000;
        const uploadIdleTimeoutMs = 60_000;
        let upstreamRes = null;
        let connectTimer = null;
        let uploadIdleTimer = null;
        let preHeaderTimer = null;
        let proxyDone = false;
        const clearConnectTimer = () => {
          if (connectTimer !== null) {
            clearTimeout(connectTimer);
            connectTimer = null;
          }
        };
        const clearUploadIdleTimer = () => {
          if (uploadIdleTimer !== null) {
            clearTimeout(uploadIdleTimer);
            uploadIdleTimer = null;
          }
        };
        const clearPreHeaderTimer = () => {
          if (preHeaderTimer !== null) {
            clearTimeout(preHeaderTimer);
            preHeaderTimer = null;
          }
        };
        const clearAllTimers = () => {
          clearConnectTimer();
          clearUploadIdleTimer();
          clearPreHeaderTimer();
        };
        const armPreHeaderTimer = () => {
          if (proxyDone || upstreamRes || preHeaderTimer !== null) return;
          preHeaderTimer = setTimeout(() => {
            preHeaderTimer = null;
            proxy.destroy(new Error("E_UPSTREAM_TIMEOUT"));
          }, preHeaderTimeoutMs);
          preHeaderTimer.unref?.();
        };
        const bumpUploadIdleTimer = () => {
          clearUploadIdleTimer();
          if (proxyDone || upstreamRes || proxy.writableFinished) return;
          uploadIdleTimer = setTimeout(() => {
            uploadIdleTimer = null;
            proxy.destroy(new Error("E_UPSTREAM_TIMEOUT"));
          }, uploadIdleTimeoutMs);
          uploadIdleTimer.unref?.();
        };
        const restTrackEntry = !isSse && isLoopbackReq
          ? { proxy: null, method: String(req.method || "GET").toUpperCase(), connected: false, headersReceived: false, startedAt: Date.now() }
          : null;
        const proxy = mod.request(dst, { method: req.method, headers, agent }, (r) => {
          upstreamRes = r;
          if (restTrackEntry) restTrackEntry.headersReceived = true;
          clearAllTimers();
          proxy.setTimeout(postHeaderIdleTimeoutMs);
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(r.statusCode, r.headers);
            if (isSse) res.flushHeaders?.();
          }
          r.on("aborted", () => { if (!res.writableEnded) res.destroy(); });
          r.on("error", () => { if (!res.writableEnded) res.destroy(); });
          r.on("close", () => { if (!r.complete && !res.writableEnded) res.destroy(); });
          r.pipe(res);
        });
        if (restTrackEntry) {
          restTrackEntry.proxy = proxy;
          loopbackRestProxies.add(restTrackEntry);
        }
        const cleanupTrack = () => {
          proxyDone = true;
          clearAllTimers();
          if (restTrackEntry) loopbackRestProxies.delete(restTrackEntry);
        };
        proxy.once("close", cleanupTrack);
        proxy.once("error", cleanupTrack);
        if (isSse) {
          const sseBucket = isLoopbackReq ? loopbackProxySseRequests : externalProxySseRequests;
          sseBucket.add(proxy);
          const untrackSse = () => { sseBucket.delete(proxy); };
          proxy.once("close", untrackSse);
          proxy.once("error", untrackSse);
        }
        const markConnected = () => {
          clearConnectTimer();
          if (restTrackEntry) restTrackEntry.connected = true;
        };
        proxy.on("socket", (sock) => {
          sock.setNoDelay?.(true);
          sock.setKeepAlive?.(true, 15_000);
          if (!sock.connecting) {
            markConnected();
          } else {
            const connectEv = dst.protocol === "https:" ? "secureConnect" : "connect";
            sock.once(connectEv, markConnected);
            proxy.once("close", () => { sock.removeListener(connectEv, markConnected); });
          }
        });
        // 1) Fast connect wall timer catches dead TCP SYN / TLS ClientHello / agent-queue hangs in 12-15s.
        connectTimer = setTimeout(() => {
          connectTimer = null;
          proxy.destroy(new Error("E_UPSTREAM_TIMEOUT"));
        }, connectTimeoutMs);
        connectTimer.unref?.();
        // 2) Arm response pre-header deadline once request body finishes flushing so large streaming uploads
        //    (up to 100 MiB attachments / 25 MiB PDFs) are never killed mid-upload by a short wall timer.
        proxy.once("finish", () => {
          clearUploadIdleTimer();
          armPreHeaderTimer();
        });
        proxy.setTimeout(preHeaderTimeoutMs, () => {
          proxy.destroy(new Error("E_UPSTREAM_TIMEOUT"));
        });
        proxy.on("error", () => {
          if (res.destroyed || res.writableEnded) return;
          try {
            if (!res.headersSent) {
              res.writeHead(502);
              res.end();
            } else {
              res.destroy();
            }
          } catch { /* ignore */ }
        });
        const abortUpstream = () => {
          proxyDone = true;
          clearAllTimers();
          if (upstreamRes && !upstreamRes.complete) {
            try { upstreamRes.destroy(); } catch { /* ignore */ }
          }
          try { proxy.destroy(); } catch { /* ignore */ }
        };
        req.on("aborted", abortUpstream);
        req.on("error", abortUpstream);
        res.on("close", () => {
          if (!res.writableEnded) abortUpstream();
        });
        if (bufferedBody !== undefined) {
          proxy.end(bufferedBody);
        } else if (req.complete && req.readableEnded) {
          proxy.end();
        } else {
          bumpUploadIdleTimer();
          req.on("data", bumpUploadIdleTimer);
          proxy.on("drain", bumpUploadIdleTimer);
          req.pipe(proxy);
        }
      };
      if (isLoopbackReq && !hasProxyForwardingHeaders(req.headers) && localFsGateway.isCandidate(req.method, u.pathname)) {
        void localFsGateway.tryHandle(req, res, u).then((handled) => {
          if (req.aborted || (req.destroyed && !req.complete) || res.destroyed || res.writableEnded) return;
          if (!handled?.handled) forwardToUpstream(handled?.bufferedBody);
        }).catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: { code: "E_INTERNAL", message: "local direct file request failed" } }));
          } else if (!res.writableEnded) {
            res.destroy();
          }
        });
        return;
      }
      forwardToUpstream(undefined);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      res.end();
      return;
    }
    const activeWebDir = resolveWebDir();
    let dest;
    try {
      dest = path.resolve(
        activeWebDir,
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
    if (!dest.startsWith(activeWebDir + path.sep)) {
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
  };
  const attachUpgradeProxy = (srv, { getLoopbackHost, isLanListener = false, lanBindHost = null }) => {
    const rejectUpgrade = (socket, statusLine) => {
      try {
        socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
    };
    srv.on("upgrade", (req, socket, head) => {
      if (isLanListener && !isPrivateClientRemoteIp(socket?.remoteAddress)) {
        rejectUpgrade(socket, "403 Forbidden");
        return;
      }
      if (req.method !== "GET" || typeof req.url !== "string" || /[\r\n\0]/.test(req.url)) {
        rejectUpgrade(socket, "400 Bad Request");
        return;
      }
      const reqHost = normalizeHostHeader(req.headers.host);
      const reqHostNoDefaultHttps = reqHost && reqHost.endsWith(":443") ? reqHost.slice(0, -4) : null;
      const loopbackHost = getLoopbackHost();
      const isLoopbackReq = Boolean(!isLanListener && loopbackHost && reqHost === loopbackHost);
      const isLanReq = Boolean(isLanListener && lanBindHost && reqHost === lanBindHost);
      const isLocalMode = data.mode === "local";
      const matchedExternalHost = !isLanListener && isLocalMode && reqHost
        ? (allowedExternalHosts.has(reqHost)
            ? reqHost
            : (reqHostNoDefaultHttps && allowedExternalHosts.has(reqHostNoDefaultHttps) ? reqHostNoDefaultHttps : null))
        : null;
      const isExternalHttpsReq = Boolean(matchedExternalHost);
      if (!isLoopbackReq && !isExternalHttpsReq && !isLanReq) {
        rejectUpgrade(socket, "403 Forbidden");
        return;
      }
      const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
      if (reqOrigin) {
        let originAllowed = false;
        if (isLoopbackReq) {
          originAllowed = reqOrigin === origin || Boolean(allowedDevOrigin && reqOrigin === allowedDevOrigin);
        } else if (isExternalHttpsReq) {
          originAllowed = allowedExternalOrigins.has(reqOrigin) || CAPACITOR_MOBILE_ORIGINS.has(reqOrigin);
        } else if (isLanReq) {
          originAllowed = reqOrigin === `http://${lanBindHost}`;
        }
        if (!originAllowed) {
          rejectUpgrade(socket, "403 Forbidden");
          return;
        }
      }
      const baseOrigin = isLanReq ? `http://${lanBindHost}` : isExternalHttpsReq ? `https://${matchedExternalHost}` : origin;
      let u;
      try {
        u = new URL(req.url, baseOrigin);
      } catch {
        rejectUpgrade(socket, "400 Bad Request");
        return;
      }
      // Strictly allow ONLY the authenticated device link WebSocket endpoint.
      if (u.pathname !== "/api/v1/link") {
        rejectUpgrade(socket, "403 Forbidden");
        return;
      }
      if (!target) {
        rejectUpgrade(socket, "503 Service Unavailable");
        return;
      }
      let dst;
      try {
        dst = new URL(target + u.pathname + u.search);
      } catch {
        rejectUpgrade(socket, "502 Bad Gateway");
        return;
      }
      // Pause client socket until upstream completes HTTP 101 handshake so pre-handshake frames are never lost.
      socket.pause();
      trackUpgradeSocket(socket);
      if (isExternalHttpsReq || isLanReq) {
        trackExternalSocket(socket);
      }
      const isTlsUpstream = dst.protocol === "https:";
      const upstreamPort = Number(dst.port || (isTlsUpstream ? 443 : 80));
      const upstream = isTlsUpstream
        ? tls.connect({ host: dst.hostname, port: upstreamPort, servername: dst.hostname })
        : net.connect({ host: dst.hostname, port: upstreamPort });
      trackUpgradeSocket(upstream);
      if (isExternalHttpsReq || isLanReq) {
        trackExternalSocket(upstream);
      }

      let handshakeDone = false;
      let headerBuf = Buffer.alloc(0);
      const MAX_UPGRADE_HEADER_BYTES = 16_384;
      const closeBoth = () => {
        try { if (!socket.destroyed) socket.destroy(); } catch { /* ignore */ }
        try { if (!upstream.destroyed) upstream.destroy(); } catch { /* ignore */ }
      };
      const handshakeTimeoutMs = Number.isInteger(psHooks.upgradeHandshakeTimeoutMs) && psHooks.upgradeHandshakeTimeoutMs > 0
        ? psHooks.upgradeHandshakeTimeoutMs
        : 10_000;
      const handshakeTimer = setTimeout(() => {
        if (!handshakeDone) {
          if (!socket.destroyed) rejectUpgrade(socket, "504 Gateway Timeout");
          closeBoth();
        }
      }, handshakeTimeoutMs);
      handshakeTimer.unref?.();

      socket.on("error", () => {
        clearTimeout(handshakeTimer);
        closeBoth();
      });
      upstream.on("error", () => {
        clearTimeout(handshakeTimer);
        if (!handshakeDone && !socket.destroyed) rejectUpgrade(socket, "502 Bad Gateway");
        closeBoth();
      });
      socket.on("close", () => {
        clearTimeout(handshakeTimer);
        if (!upstream.destroyed) upstream.destroy();
      });
      upstream.on("close", () => {
        clearTimeout(handshakeTimer);
        if (!handshakeDone && !socket.destroyed) rejectUpgrade(socket, "502 Bad Gateway");
        else if (!socket.destroyed) socket.destroy();
      });

      const onUpstreamHandshakeData = (chunk) => {
        if (handshakeDone) return;
        headerBuf = headerBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([headerBuf, chunk]);
        const sepIdx = headerBuf.indexOf("\r\n\r\n");
        if (sepIdx === -1) {
          if (headerBuf.length > MAX_UPGRADE_HEADER_BYTES) {
            clearTimeout(handshakeTimer);
            upstream.removeListener("data", onUpstreamHandshakeData);
            if (!socket.destroyed) rejectUpgrade(socket, "502 Bad Gateway");
            closeBoth();
          }
          return;
        }
        handshakeDone = true;
        clearTimeout(handshakeTimer);
        upstream.removeListener("data", onUpstreamHandshakeData);
        if (socket.destroyed) {
          upstream.destroy();
          return;
        }
        const statusLine = headerBuf.subarray(0, Math.min(sepIdx, 64)).toString("ascii");
        socket.write(headerBuf);
        headerBuf = Buffer.alloc(0);
        if (/^HTTP\/1\.1 101\b/.test(statusLine)) {
          upstream.pipe(socket);
          socket.pipe(upstream);
          socket.resume();
        } else {
          socket.end();
          upstream.destroy();
        }
      };

      upstream.once(isTlsUpstream ? "secureConnect" : "connect", () => {
        if (socket.destroyed) {
          clearTimeout(handshakeTimer);
          upstream.destroy();
          return;
        }
        socket.setNoDelay?.(true);
        upstream.setNoDelay?.(true);
        upstream.on("data", onUpstreamHandshakeData);
        const allowHeaders = [
          "upgrade",
          "connection",
          "sec-websocket-key",
          "sec-websocket-version",
          "sec-websocket-protocol",
          "sec-websocket-extensions",
          "authorization",
          "user-agent",
        ];
        const lines = [`GET ${dst.pathname}${dst.search} HTTP/1.1`, `Host: ${dst.host}`];
        for (const hName of allowHeaders) {
          const val = normalizeHeaderSingleLine(req.headers[hName]);
          if (val !== null) lines.push(`${hName}: ${val}`);
        }
        if (isExternalHttpsReq) {
          lines.push("x-forwarded-proto: https");
          lines.push(`x-forwarded-host: ${matchedExternalHost}`);
        } else if (isLanReq) {
          lines.push("x-forwarded-proto: http");
          lines.push(`x-forwarded-host: ${reqHost}`);
        }
        lines.push("", "");
        upstream.write(lines.join("\r\n"));
        if (head && head.length > 0) upstream.write(head);
      });
    });
  };
  async function startGateway() {
    if (gateway && origin) return origin;
    if (gatewayStarting) return gatewayStarting;
    gatewayStarting = (async () => {
      const getLoopbackHost = () => (origin ? new URL(origin).host.toLowerCase() : null);
      const srv = http.createServer(createGatewayRequestHandler({ getLoopbackHost, isLanListener: false }));
      attachUpgradeProxy(srv, { getLoopbackHost, isLanListener: false });
      srv.requestTimeout = 0;
      srv.keepAliveTimeout = 65_000;
      srv.headersTimeout = 70_000;
      // Prefer a deterministic loopback port on normal launches so Chromium keeps a stable origin
      // (preserving localStorage/IndexedDB list caches for instant 0ms relaunches in both dev and packaged builds),
      // falling back cleanly to an ephemeral port if occupied or running isolated multi-instance/test harnesses.
      const preferredPorts =
        process.env.AA_SHELL_DATA ||
        process.env.AA_ALLOW_MULTI_INSTANCE === "1" ||
        process.env.NODE_ENV === "test" ||
        Boolean(process.env.NODE_TEST_CONTEXT)
          ? [0]
          : [47921, 47922, 47923, 47924, 47925, 0];
      try {
        let bound = false;
        let lastErr;
        for (const candidatePort of preferredPorts) {
          try {
            await new Promise((resolve, reject) => {
              const onError = (err) => {
                srv.removeListener("listening", onListening);
                reject(err);
              };
              const onListening = () => {
                srv.removeListener("error", onError);
                resolve();
              };
              srv.once("error", onError);
              srv.once("listening", onListening);
              srv.listen(candidatePort, "127.0.0.1");
            });
            bound = true;
            break;
          } catch (err) {
            lastErr = err;
            if (candidatePort !== 0 && (err?.code === "EADDRINUSE" || err?.code === "EACCES")) {
              continue;
            }
            throw err;
          }
        }
        if (!bound) throw lastErr || new Error("E_GATEWAY_LISTEN_FAILED");
      } catch (err) {
        try { srv.close(); } catch { /* ignore */ }
        throw err;
      }
      if (disposed) {
        try { srv.closeAllConnections?.(); srv.close(); } catch { /* ignore */ }
        return undefined;
      }
      gateway = srv;
      origin = "http://127.0.0.1:" + srv.address().port;
      return origin;
    })().finally(() => {
      gatewayStarting = undefined;
    });
    return gatewayStarting;
  }
  async function syncCorePublicUrl(publicUrl) {
    const clean = typeof publicUrl === "string" && publicUrl.trim() ? publicUrl.trim() : null;
    try {
      if (core && typeof core.setPublicUrl === "function") {
        await core.setPublicUrl(clean);
      } else if (coreProcess?.running?.()) {
        await coreProcess.setPublicUrl(clean);
      }
    } catch { /* best-effort when core is shutting down */ }
  }
  async function closeHttpServerBounded(srv) {
    if (!srv) return;
    try { srv.closeAllConnections?.(); } catch { /* ignore */ }
    await withTimeout(new Promise((resolve) => {
      try { srv.close(() => resolve()); } catch { resolve(); }
    }), 1_000);
  }
  async function stopLanListener() {
    const srv = lanGateway;
    lanGateway = null;
    lanGatewayHost = null;
    await closeHttpServerBounded(srv);
  }
  async function bindLanListenerServer(lanIp, lanPort, { replaceSameEndpoint = true } = {}) {
    if (!isPrivateLanIpv4(lanIp)) {
      throw makeSetupError("E_VALIDATION", "LAN listener requires a valid private RFC1918 IPv4 address");
    }
    const port = normalizeLanPort(lanPort);
    const gwPort = getGatewayPort();
    if (gwPort && port === gwPort) {
      throw makeSetupError("E_VALIDATION", "LAN listener port must differ from the local loopback gateway port");
    }
    const bindHost = `${lanIp}:${port}`;
    if (replaceSameEndpoint && lanGateway && lanGatewayHost === bindHost) {
      await stopLanListener();
    }
    const srv = http.createServer(
      createGatewayRequestHandler({
        getLoopbackHost: () => null,
        isLanListener: true,
        lanBindHost: bindHost,
      }),
    );
    attachUpgradeProxy(srv, {
      getLoopbackHost: () => null,
      isLanListener: true,
      lanBindHost: bindHost,
    });
    srv.requestTimeout = 0;
    srv.keepAliveTimeout = 65_000;
    srv.headersTimeout = 70_000;
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          srv.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          srv.removeListener("error", onError);
          resolve();
        };
        srv.once("error", onError);
        srv.once("listening", onListening);
        srv.listen(port, lanIp);
      });
    } catch (err) {
      try { srv.close(); } catch { /* ignore */ }
      throw makeSetupError("E_LAN_BIND_FAILED", err instanceof Error ? err.message : String(err));
    }
    if (disposed || data.mode !== "local") {
      await closeHttpServerBounded(srv);
      return null;
    }
    const actualPort = srv.address()?.port || port;
    const actualHost = `${lanIp}:${actualPort}`;
    return { srv, lanIp, lanPort: actualPort, host: actualHost, url: `http://${actualHost}` };
  }
  async function startLanListener(lanIp, lanPort) {
    const bound = await bindLanListenerServer(lanIp, lanPort, { replaceSameEndpoint: true });
    if (!bound) return null;
    const prevSrv = lanGateway;
    lanGateway = bound.srv;
    lanGatewayHost = bound.host;
    if (prevSrv && prevSrv !== bound.srv) {
      await closeHttpServerBounded(prevSrv);
    }
    return { lanIp: bound.lanIp, lanPort: bound.lanPort, host: bound.host, url: bound.url };
  }
  function getPersonalServerConfig() {
    const saved = data.personalServer && typeof data.personalServer === "object" ? data.personalServer : {};
    return {
      enabled: Boolean(saved.enabled),
      mode: saved.mode === "custom_tunnel" || saved.mode === "lan" ? saved.mode : "tailscale",
      tailscaleHttpsPort: normalizeTailscaleHttpsPort(saved.tailscaleHttpsPort),
      ...(typeof saved.customUrl === "string" && saved.customUrl ? { customUrl: saved.customUrl } : {}),
      ...(typeof saved.lanIp === "string" && saved.lanIp ? { lanIp: saved.lanIp } : {}),
      lanPort: normalizeLanPort(saved.lanPort),
      lanConfirmed: Boolean(saved.lanConfirmed),
      preventSleep: Boolean(saved.preventSleep),
      autoRestore: saved.autoRestore !== false,
      ...(typeof saved.lastGatewayPort === "number" ? { lastGatewayPort: saved.lastGatewayPort } : {}),
    };
  }
  function buildPersonalServerStatus() {
    const cfg = getPersonalServerConfig();
    const isLocal = data.mode === "local";
    const active = Boolean(isLocal && personalServerRuntime.active && personalServerRuntime.publicUrl);
    return {
      enabled: Boolean(isLocal && cfg.enabled),
      active,
      paused: Boolean(isLocal && cfg.enabled && !active && personalServerRuntime.paused),
      mode: cfg.mode,
      gatewayPort: getGatewayPort(),
      ...(active && personalServerRuntime.publicUrl ? { publicUrl: personalServerRuntime.publicUrl } : {}),
      ...(active && personalServerRuntime.allowedHost ? { allowedHost: personalServerRuntime.allowedHost } : {}),
      tailscaleHttpsPort: cfg.tailscaleHttpsPort,
      ...(cfg.customUrl ? { customUrl: cfg.customUrl } : {}),
      ...(cfg.lanIp ? { lanIp: cfg.lanIp } : {}),
      lanPort: cfg.lanPort,
      lanConfirmed: cfg.lanConfirmed,
      preventSleep: cfg.preventSleep,
      preventSleepActive: sleepGuard.isActive(),
      autoRestore: cfg.autoRestore,
      ...(personalServerRuntime.derpRegion ? { derpRegion: personalServerRuntime.derpRegion } : {}),
      ...(personalServerRuntime.derpSlow ? { derpSlow: true } : {}),
      ...(personalServerRuntime.errorCode ? { errorCode: personalServerRuntime.errorCode } : {}),
      ...(personalServerRuntime.errorDetail ? { errorDetail: personalServerRuntime.errorDetail } : {}),
      ...(personalServerRuntime.authUrl ? { authUrl: personalServerRuntime.authUrl } : {}),
      ...(personalServerRuntime.conflictPort ? { conflictPort: personalServerRuntime.conflictPort } : {}),
      ...(personalServerRuntime.conflictTarget ? { conflictTarget: personalServerRuntime.conflictTarget } : {}),
      ...(personalServerRuntime.tailscale ? { tailscale: personalServerRuntime.tailscale } : {}),
      updatedAt: personalServerRuntime.updatedAt || Date.now(),
    };
  }
  function emitPersonalServerChanged() {
    try {
      onPersonalServerChanged?.(buildPersonalServerStatus());
    } catch { /* best effort */ }
  }
  async function deactivatePersonalServerRuntimeInner({ disableTailscale = false, clearSavedEnabled = false } = {}) {
    const prevCfg = getPersonalServerConfig();
    const gwPort = getGatewayPort();
    allowedExternalHosts.clear();
    allowedExternalOrigins.clear();
    pendingTunnelVerify = null;
    verifiedTunnelRecord = null;
    externalPairHits.clear();
    destroyActiveExternalSockets();
    await stopLanListener();
    sleepGuard.setEnabled(false);
    await syncCorePublicUrl(null);
    if (disableTailscale && prevCfg.mode === "tailscale" && (prevCfg.enabled || personalServerRuntime.active)) {
      await disableTailscaleServe(
        { httpsPort: prevCfg.tailscaleHttpsPort, gatewayPort: gwPort, ownedGatewayPort: prevCfg.lastGatewayPort },
        psHooks,
      ).catch(() => undefined);
    }
    personalServerRuntime = {
      active: false,
      paused: false,
      publicUrl: undefined,
      allowedHost: undefined,
      derpRegion: undefined,
      derpSlow: false,
      errorCode: undefined,
      errorDetail: undefined,
      authUrl: undefined,
      conflictPort: undefined,
      conflictTarget: undefined,
      tailscale: undefined,
      updatedAt: Date.now(),
    };
    if (clearSavedEnabled && data.personalServer) {
      data.personalServer = { ...data.personalServer, enabled: false, preventSleep: false };
      try { save(); } catch { /* ignore */ }
    }
    emitPersonalServerChanged();
  }
  async function deactivatePersonalServerRuntime(opts = {}) {
    // Advance epoch immediately so any in-flight enable/reconcile aborts cleanly upon waking from await.
    personalServerEpoch += 1;
    return serializePersonalServerOp(() => deactivatePersonalServerRuntimeInner(opts));
  }
  async function personalServerStatus() {
    load();
    await startGateway();
    return buildPersonalServerStatus();
  }
  async function personalServerProbeTailscale(input = {}) {
    load();
    await startGateway();
    const cfg = getPersonalServerConfig();
    const httpsPort = normalizeTailscaleHttpsPort(input?.httpsPort ?? cfg.tailscaleHttpsPort);
    const probe = await probeTailscale(
      { gatewayPort: getGatewayPort(), httpsPort, ownedGatewayPort: cfg.lastGatewayPort },
      psHooks,
    );
    if (!disposed && data.mode === "local") {
      personalServerRuntime.tailscale = probe;
      personalServerRuntime.derpRegion = probe.derpRegion;
      personalServerRuntime.updatedAt = Date.now();
      emitPersonalServerChanged();
    }
    return probe;
  }
  async function personalServerListLanInterfaces() {
    return listLanInterfaces(psHooks);
  }
  async function personalServerVerifyTunnelInner(input = {}) {
    load();
    await startGateway();
    if (disposed || data.mode !== "local") {
      return { ok: false, code: "E_LOCAL_MODE_REQUIRED", detail: "Personal server tunnel verification is only available in local mode" };
    }
    const gwPort = getGatewayPort();
    const rawUrl = typeof input?.url === "string" ? input.url : "";
    let probeToken = null;
    const result = await verifyCustomTunnel(
      {
        url: rawUrl,
        beginProbe: (host) => {
          const challenge = randomBytes(16).toString("hex");
          const secret = randomBytes(32).toString("hex");
          probeToken = { host, challenge, secret, expiresAt: Date.now() + 10_000 };
          pendingTunnelVerify = probeToken;
          return { challenge, secret };
        },
        endProbe: () => {
          if (probeToken && pendingTunnelVerify === probeToken) {
            pendingTunnelVerify = null;
          }
          probeToken = null;
        },
      },
      psHooks,
    );
    if (!disposed && data.mode === "local" && result.ok && result.url) {
      verifiedTunnelRecord = { url: result.url, host: result.host, gatewayPort: gwPort, verifiedAt: Date.now() };
    } else if (!result.ok) {
      verifiedTunnelRecord = null;
    }
    return result;
  }
  async function personalServerVerifyTunnel(input = {}) {
    return serializePersonalServerOp(() => personalServerVerifyTunnelInner(input));
  }
  async function personalServerEnable(input = {}) {
    return serializePersonalServerOp(() => personalServerEnableInner(input));
  }
  async function personalServerEnableInner(input = {}) {
    const opEpoch = ++personalServerEpoch;
    const isStale = () => disposed || data.mode !== "local" || opEpoch !== personalServerEpoch;
    load();
    await startGateway();
    if (data.mode !== "local") {
      throw makeSetupError("E_LOCAL_MODE_REQUIRED", "Switch to Local Edition before enabling Personal Server remote access");
    }
    if (isStale()) {
      throw makeSetupError("E_ABORTED", "Personal server operation aborted");
    }
    const mode = input?.mode === "custom_tunnel" || input?.mode === "lan" ? input.mode : "tailscale";
    const prevCfg = getPersonalServerConfig();
    const prevSavedRaw = data.personalServer ? { ...data.personalServer } : undefined;
    const prevWasActive = Boolean(personalServerRuntime.active || lanGateway || allowedExternalHosts.size > 0);
    const gwPort = getGatewayPort();
    if (!gwPort) throw makeSetupError("E_GATEWAY_NOT_READY", "Local gateway is not listening");
    const nextPreventSleep = typeof input?.preventSleep === "boolean" ? input.preventSleep : prevCfg.preventSleep;
    const nextAutoRestore = typeof input?.autoRestore === "boolean" ? input.autoRestore : prevCfg.autoRestore;

    if (mode === "tailscale") {
      const httpsPort = normalizeTailscaleHttpsPort(input?.httpsPort ?? prevCfg.tailscaleHttpsPort);
      const switchingTsPort = Boolean(
        prevCfg.mode === "tailscale" && (prevCfg.enabled || prevWasActive) && prevCfg.tailscaleHttpsPort !== httpsPort,
      );
      const alreadyServingSamePort = Boolean(
        prevCfg.mode === "tailscale" && prevWasActive && prevCfg.tailscaleHttpsPort === httpsPort,
      );
      // Validate & enable the new Tailscale Serve port FIRST so failures never tear down an existing working mode/port.
      let enabledRes;
      try {
        enabledRes = await enableTailscaleServe(
          { gatewayPort: gwPort, httpsPort, ownedGatewayPort: prevCfg.lastGatewayPort },
          psHooks,
        );
      } catch (err) {
        if (!isStale()) {
          personalServerRuntime = {
            ...personalServerRuntime,
            errorCode: err?.code || "E_TAILSCALE_SERVE_FAILED",
            errorDetail: err?.detail || err?.message,
            authUrl: err?.authUrl,
            conflictPort: err?.conflictPort,
            conflictTarget: err?.conflictTarget,
            updatedAt: Date.now(),
          };
          emitPersonalServerChanged();
        }
        throw err;
      }

      const rollbackNewTailscale = async () => {
        if (!alreadyServingSamePort) {
          await disableTailscaleServe(
            { httpsPort: enabledRes.httpsPort, gatewayPort: gwPort, ownedGatewayPort: prevCfg.lastGatewayPort },
            psHooks,
          ).catch(() => undefined);
        }
      };

      if (isStale()) {
        await rollbackNewTailscale();
        throw makeSetupError("E_ABORTED", "Personal server operation superseded");
      }

      data.personalServer = {
        ...prevCfg,
        enabled: true,
        mode: "tailscale",
        tailscaleHttpsPort: enabledRes.httpsPort,
        preventSleep: nextPreventSleep,
        autoRestore: nextAutoRestore,
        lastGatewayPort: gwPort,
      };
      try {
        save();
      } catch (saveErr) {
        if (prevSavedRaw) data.personalServer = prevSavedRaw;
        else delete data.personalServer;
        await rollbackNewTailscale();
        throw saveErr;
      }

      // New mode is enabled & persisted — now cleanly tear down any previous mode/port.
      if (prevWasActive || lanGateway) {
        destroyActiveExternalSockets();
        await stopLanListener();
      }
      if (switchingTsPort) {
        await disableTailscaleServe(
          { httpsPort: prevCfg.tailscaleHttpsPort, gatewayPort: gwPort, ownedGatewayPort: prevCfg.lastGatewayPort },
          psHooks,
        ).catch(() => undefined);
      }
      if (isStale()) {
        await rollbackNewTailscale();
        throw makeSetupError("E_ABORTED", "Personal server operation superseded");
      }
      allowedExternalHosts.clear();
      allowedExternalOrigins.clear();
      pendingTunnelVerify = null;
      verifiedTunnelRecord = null;
      allowedExternalHosts.add(enabledRes.allowedHost);
      allowedExternalOrigins.add(enabledRes.publicUrl);
      await syncCorePublicUrl(enabledRes.publicUrl);
      if (isStale()) {
        allowedExternalHosts.clear();
        allowedExternalOrigins.clear();
        sleepGuard.setEnabled(false);
        await syncCorePublicUrl(null);
        await rollbackNewTailscale();
        throw makeSetupError("E_ABORTED", "Personal server operation superseded");
      }
      sleepGuard.setEnabled(nextPreventSleep);
      personalServerRuntime = {
        active: true,
        paused: false,
        publicUrl: enabledRes.publicUrl,
        allowedHost: enabledRes.allowedHost,
        derpRegion: enabledRes.derpRegion,
        derpSlow: false,
        errorCode: undefined,
        errorDetail: undefined,
        authUrl: undefined,
        conflictPort: undefined,
        conflictTarget: undefined,
        tailscale: enabledRes.probe,
        updatedAt: Date.now(),
      };
      emitPersonalServerChanged();
      return buildPersonalServerStatus();
    }

    if (mode === "custom_tunnel") {
      // Validate & verify ownership FIRST before tearing down any existing active mode.
      const checked = validateCustomTunnelUrl(input?.customUrl ?? input?.url ?? prevCfg.customUrl);
      if (!checked.ok) {
        throw makeSetupError(checked.code, checked.reason);
      }
      const recentlyVerified = Boolean(
        verifiedTunnelRecord &&
        verifiedTunnelRecord.url === checked.url &&
        verifiedTunnelRecord.gatewayPort === gwPort &&
        Date.now() - verifiedTunnelRecord.verifiedAt < 5 * 60_000,
      );
      if (!recentlyVerified) {
        const verifyRes = await personalServerVerifyTunnelInner({ url: checked.url });
        if (!verifyRes.ok) {
          throw makeSetupError(verifyRes.code || "E_TUNNEL_MISMATCH", verifyRes.detail || "Custom tunnel verification failed");
        }
      }
      if (isStale()) {
        throw makeSetupError("E_ABORTED", "Personal server operation superseded");
      }

      data.personalServer = {
        ...prevCfg,
        enabled: true,
        mode: "custom_tunnel",
        customUrl: checked.url,
        preventSleep: nextPreventSleep,
        autoRestore: nextAutoRestore,
        lastGatewayPort: gwPort,
      };
      try {
        save();
      } catch (saveErr) {
        if (prevSavedRaw) data.personalServer = prevSavedRaw;
        else delete data.personalServer;
        throw saveErr;
      }

      // Now cleanly tear down any previous active mode (LAN / Tailscale / prior host sockets).
      if (prevWasActive || lanGateway) {
        destroyActiveExternalSockets();
        await stopLanListener();
      }
      if (prevCfg.mode === "tailscale" && (prevCfg.enabled || prevWasActive)) {
        await disableTailscaleServe(
          { httpsPort: prevCfg.tailscaleHttpsPort, gatewayPort: gwPort, ownedGatewayPort: prevCfg.lastGatewayPort },
          psHooks,
        ).catch(() => undefined);
      }
      if (isStale()) {
        throw makeSetupError("E_ABORTED", "Personal server operation superseded");
      }
      allowedExternalHosts.clear();
      allowedExternalOrigins.clear();
      pendingTunnelVerify = null;
      allowedExternalHosts.add(checked.host);
      allowedExternalOrigins.add(checked.url);
      await syncCorePublicUrl(checked.url);
      if (isStale()) {
        allowedExternalHosts.clear();
        allowedExternalOrigins.clear();
        sleepGuard.setEnabled(false);
        await syncCorePublicUrl(null);
        throw makeSetupError("E_ABORTED", "Personal server operation superseded");
      }
      sleepGuard.setEnabled(nextPreventSleep);
      personalServerRuntime = {
        active: true,
        paused: false,
        publicUrl: checked.url,
        allowedHost: checked.host,
        derpRegion: undefined,
        derpSlow: false,
        errorCode: undefined,
        errorDetail: undefined,
        authUrl: undefined,
        conflictPort: undefined,
        conflictTarget: undefined,
        tailscale: personalServerRuntime.tailscale,
        updatedAt: Date.now(),
      };
      emitPersonalServerChanged();
      return buildPersonalServerStatus();
    }

    // Mode 3: Same-Wi-Fi LAN direct (Issue #25) — validate & bind new listener BEFORE tearing down previous mode.
    if (input?.confirmed !== true) {
      throw makeSetupError("E_CONFIRMATION_REQUIRED", "Explicit user security confirmation is required before enabling LAN direct access");
    }
    const nics = listLanInterfaces(psHooks);
    const requestedIp = typeof input?.lanIp === "string" && input.lanIp.trim()
      ? input.lanIp.trim()
      : (nics[0]?.address || "");
    if (!isPrivateLanIpv4(requestedIp) || !nics.some((n) => n.address === requestedIp)) {
      throw makeSetupError("E_LAN_INTERFACE_UNAVAILABLE", "Selected LAN IPv4 address is not an active private interface on this computer");
    }
    const lanPort = normalizeLanPort(input?.lanPort ?? prevCfg.lanPort);
    const prevLanSrv = lanGateway;
    const boundLan = await bindLanListenerServer(requestedIp, lanPort, { replaceSameEndpoint: true });
    if (!boundLan) throw makeSetupError("E_ABORTED", "Setup runtime disposed");
    if (isStale()) {
      await closeHttpServerBounded(boundLan.srv);
      throw makeSetupError("E_ABORTED", "Personal server operation superseded");
    }

    data.personalServer = {
      ...prevCfg,
      enabled: true,
      mode: "lan",
      lanIp: boundLan.lanIp,
      lanPort: boundLan.lanPort,
      lanConfirmed: true,
      preventSleep: nextPreventSleep,
      autoRestore: nextAutoRestore,
      lastGatewayPort: gwPort,
    };
    try {
      save();
    } catch (saveErr) {
      if (prevSavedRaw) data.personalServer = prevSavedRaw;
      else delete data.personalServer;
      await closeHttpServerBounded(boundLan.srv);
      throw saveErr;
    }

    // Commit new LAN listener and tear down previous mode/listener.
    destroyActiveExternalSockets();
    allowedExternalHosts.clear();
    allowedExternalOrigins.clear();
    pendingTunnelVerify = null;
    verifiedTunnelRecord = null;
    lanGateway = boundLan.srv;
    lanGatewayHost = boundLan.host;
    if (prevLanSrv && prevLanSrv !== boundLan.srv) {
      await closeHttpServerBounded(prevLanSrv);
    }
    if (prevCfg.mode === "tailscale" && (prevCfg.enabled || prevWasActive)) {
      await disableTailscaleServe(
        { httpsPort: prevCfg.tailscaleHttpsPort, gatewayPort: gwPort, ownedGatewayPort: prevCfg.lastGatewayPort },
        psHooks,
      ).catch(() => undefined);
    }
    await syncCorePublicUrl(boundLan.url);
    if (isStale()) {
      await stopLanListener();
      sleepGuard.setEnabled(false);
      await syncCorePublicUrl(null);
      throw makeSetupError("E_ABORTED", "Personal server operation superseded");
    }
    sleepGuard.setEnabled(nextPreventSleep);
    personalServerRuntime = {
      active: true,
      paused: false,
      publicUrl: boundLan.url,
      allowedHost: boundLan.host,
      derpRegion: undefined,
      derpSlow: false,
      errorCode: undefined,
      errorDetail: undefined,
      authUrl: undefined,
      conflictPort: undefined,
      conflictTarget: undefined,
      tailscale: personalServerRuntime.tailscale,
      updatedAt: Date.now(),
    };
    emitPersonalServerChanged();
    return buildPersonalServerStatus();
  }
  async function personalServerDisable() {
    personalServerEpoch += 1;
    return serializePersonalServerOp(async () => {
      load();
      await deactivatePersonalServerRuntimeInner({ disableTailscale: true, clearSavedEnabled: true });
      return buildPersonalServerStatus();
    });
  }
  async function personalServerSetPrefs(input = {}) {
    return serializePersonalServerOp(async () => {
      if (disposed) throw makeSetupError("E_ABORTED", "Setup runtime disposed");
      load();
      const prevCfg = getPersonalServerConfig();
      const nextPreventSleep = typeof input?.preventSleep === "boolean" ? input.preventSleep : prevCfg.preventSleep;
      const nextAutoRestore = typeof input?.autoRestore === "boolean" ? input.autoRestore : prevCfg.autoRestore;
      data.personalServer = {
        ...prevCfg,
        preventSleep: nextPreventSleep,
        autoRestore: nextAutoRestore,
      };
      save();
      if (data.mode === "local" && personalServerRuntime.active) {
        sleepGuard.setEnabled(nextPreventSleep);
      } else if (!nextPreventSleep) {
        sleepGuard.setEnabled(false);
      }
      personalServerRuntime.updatedAt = Date.now();
      emitPersonalServerChanged();
      return buildPersonalServerStatus();
    });
  }
  async function recheckPersonalServerLanOnWake() {
    return serializePersonalServerOp(async () => {
      if (disposed || data.mode !== "local") return buildPersonalServerStatus();
      const cfg = getPersonalServerConfig();
      if (cfg.mode !== "lan" || (!personalServerRuntime.active && !lanGateway)) {
        return buildPersonalServerStatus();
      }
      const nics = listLanInterfaces(psHooks);
      if (cfg.lanIp && nics.some((n) => n.address === cfg.lanIp)) {
        return buildPersonalServerStatus();
      }
      // Wi-Fi/LAN IP disappeared after OS sleep/wake -> fail closed immediately.
      destroyActiveExternalSockets();
      await stopLanListener();
      sleepGuard.setEnabled(false);
      await syncCorePublicUrl(null);
      personalServerRuntime = {
        ...personalServerRuntime,
        active: false,
        paused: true,
        publicUrl: undefined,
        allowedHost: undefined,
        errorCode: "E_LAN_INTERFACE_CHANGED",
        errorDetail: "Previous LAN IP is no longer active on this computer after wake; confirm and re-enable on a trusted Wi-Fi.",
        updatedAt: Date.now(),
      };
      emitPersonalServerChanged();
      return buildPersonalServerStatus();
    });
  }
  async function reconcilePersonalServerOnLocalStart() {
    return serializePersonalServerOp(() => reconcilePersonalServerOnLocalStartInner());
  }
  async function reconcilePersonalServerOnLocalStartInner() {
    const opEpoch = ++personalServerEpoch;
    const isStale = () => disposed || data.mode !== "local" || opEpoch !== personalServerEpoch;
    if (isStale()) return;
    const cfg = getPersonalServerConfig();
    if (!cfg.enabled) {
      await syncCorePublicUrl(null);
      return;
    }
    if (cfg.autoRestore === false) {
      if (personalServerRuntime.active && personalServerRuntime.publicUrl) {
        await syncCorePublicUrl(personalServerRuntime.publicUrl);
      } else {
        await syncCorePublicUrl(null);
      }
      return;
    }
    const gwPort = getGatewayPort();
    if (!gwPort) return;
    try {
      if (cfg.mode === "tailscale") {
        const probe = await probeTailscale(
          { gatewayPort: gwPort, httpsPort: cfg.tailscaleHttpsPort, ownedGatewayPort: cfg.lastGatewayPort },
          psHooks,
        );
        if (isStale()) return;
        if (probe.state === "running" && probe.publicUrl && probe.dnsName) {
          const allowedHost = probe.httpsPort === 443 ? probe.dnsName : `${probe.dnsName}:${probe.httpsPort}`;
          allowedExternalHosts.clear();
          allowedExternalOrigins.clear();
          allowedExternalHosts.add(allowedHost);
          allowedExternalOrigins.add(probe.publicUrl);
          await syncCorePublicUrl(probe.publicUrl);
          if (isStale()) {
            allowedExternalHosts.clear();
            allowedExternalOrigins.clear();
            return;
          }
          sleepGuard.setEnabled(cfg.preventSleep);
          personalServerRuntime = {
            active: true,
            paused: false,
            publicUrl: probe.publicUrl,
            allowedHost,
            derpRegion: probe.derpRegion,
            derpSlow: false,
            errorCode: undefined,
            errorDetail: undefined,
            authUrl: undefined,
            conflictPort: undefined,
            conflictTarget: undefined,
            tailscale: probe,
            updatedAt: Date.now(),
          };
          if (cfg.lastGatewayPort !== gwPort) {
            data.personalServer = { ...cfg, lastGatewayPort: gwPort };
            try { save(); } catch { /* ignore */ }
          }
          emitPersonalServerChanged();
          return;
        }
        if (probe.state === "ready" && probe.portDrifted) {
          // Gateway port drifted on our AnywhereAI-managed Tailscale rule: attempt safe self-heal, fail-closed on failure.
          try {
            const healed = await enableTailscaleServe(
              { gatewayPort: gwPort, httpsPort: cfg.tailscaleHttpsPort, ownedGatewayPort: cfg.lastGatewayPort },
              psHooks,
            );
            if (isStale()) return;
            allowedExternalHosts.clear();
            allowedExternalOrigins.clear();
            allowedExternalHosts.add(healed.allowedHost);
            allowedExternalOrigins.add(healed.publicUrl);
            await syncCorePublicUrl(healed.publicUrl);
            if (isStale()) {
              allowedExternalHosts.clear();
              allowedExternalOrigins.clear();
              return;
            }
            sleepGuard.setEnabled(cfg.preventSleep);
            data.personalServer = { ...cfg, lastGatewayPort: gwPort };
            try { save(); } catch { /* ignore */ }
            personalServerRuntime = {
              active: true,
              paused: false,
              publicUrl: healed.publicUrl,
              allowedHost: healed.allowedHost,
              derpRegion: healed.derpRegion,
              derpSlow: false,
              errorCode: undefined,
              errorDetail: undefined,
              authUrl: undefined,
              conflictPort: undefined,
              conflictTarget: undefined,
              tailscale: healed.probe,
              updatedAt: Date.now(),
            };
            emitPersonalServerChanged();
            return;
          } catch (healErr) {
            if (isStale()) return;
            allowedExternalHosts.clear();
            allowedExternalOrigins.clear();
            sleepGuard.setEnabled(false);
            await syncCorePublicUrl(null);
            personalServerRuntime = {
              active: false,
              paused: true,
              publicUrl: undefined,
              allowedHost: undefined,
              errorCode: healErr?.code || "E_PORT_DRIFT",
              errorDetail: healErr?.detail || healErr?.message,
              authUrl: healErr?.authUrl,
              conflictPort: healErr?.conflictPort,
              conflictTarget: healErr?.conflictTarget,
              tailscale: probe,
              updatedAt: Date.now(),
            };
            emitPersonalServerChanged();
            return;
          }
        }
        if (isStale()) return;
        // Fail closed for any non-running Tailscale state (needs_login, stopped, https_off, port_conflict, not_installed, error)
        allowedExternalHosts.clear();
        allowedExternalOrigins.clear();
        sleepGuard.setEnabled(false);
        await syncCorePublicUrl(null);
        personalServerRuntime = {
          active: false,
          paused: true,
          publicUrl: undefined,
          allowedHost: undefined,
          errorCode: probe.errorCode || `E_TAILSCALE_${String(probe.state || "ERROR").toUpperCase()}`,
          errorDetail: probe.errorDetail,
          authUrl: probe.authUrl,
          conflictPort: probe.conflictPort,
          conflictTarget: probe.conflictTarget,
          tailscale: probe,
          updatedAt: Date.now(),
        };
        emitPersonalServerChanged();
        return;
      }

      if (cfg.mode === "custom_tunnel") {
        const checked = validateCustomTunnelUrl(cfg.customUrl);
        if (!checked.ok) {
          if (isStale()) return;
          allowedExternalHosts.clear();
          allowedExternalOrigins.clear();
          sleepGuard.setEnabled(false);
          await syncCorePublicUrl(null);
          personalServerRuntime = {
            ...personalServerRuntime,
            active: false,
            paused: true,
            publicUrl: undefined,
            allowedHost: undefined,
            errorCode: checked.code,
            errorDetail: checked.reason,
            updatedAt: Date.now(),
          };
          emitPersonalServerChanged();
          return;
        }
        // If local gateway port drifted since last run, fail closed unless the external tunnel still proves ownership.
        if (cfg.lastGatewayPort && cfg.lastGatewayPort !== gwPort) {
          const recheck = await personalServerVerifyTunnelInner({ url: checked.url });
          if (isStale()) return;
          if (!recheck.ok) {
            allowedExternalHosts.clear();
            allowedExternalOrigins.clear();
            sleepGuard.setEnabled(false);
            await syncCorePublicUrl(null);
            personalServerRuntime = {
              ...personalServerRuntime,
              active: false,
              paused: true,
              publicUrl: undefined,
              allowedHost: undefined,
              errorCode: "E_PORT_DRIFT",
              errorDetail: `Local gateway port changed from ${cfg.lastGatewayPort} to ${gwPort}; update your tunnel upstream to 127.0.0.1:${gwPort} and re-verify.`,
              updatedAt: Date.now(),
            };
            emitPersonalServerChanged();
            return;
          }
          data.personalServer = { ...cfg, lastGatewayPort: gwPort };
          try { save(); } catch { /* ignore */ }
        }
        if (isStale()) return;
        allowedExternalHosts.clear();
        allowedExternalOrigins.clear();
        allowedExternalHosts.add(checked.host);
        allowedExternalOrigins.add(checked.url);
        await syncCorePublicUrl(checked.url);
        if (isStale()) {
          allowedExternalHosts.clear();
          allowedExternalOrigins.clear();
          return;
        }
        sleepGuard.setEnabled(cfg.preventSleep);
        personalServerRuntime = {
          active: true,
          paused: false,
          publicUrl: checked.url,
          allowedHost: checked.host,
          derpRegion: undefined,
          derpSlow: false,
          errorCode: undefined,
          errorDetail: undefined,
          authUrl: undefined,
          conflictPort: undefined,
          conflictTarget: undefined,
          tailscale: personalServerRuntime.tailscale,
          updatedAt: Date.now(),
        };
        emitPersonalServerChanged();
        return;
      }

      if (cfg.mode === "lan") {
        // Fail closed if user moved to a different Wi-Fi / LAN IP changed (never bind to an unknown network).
        const nics = listLanInterfaces(psHooks);
        if (!cfg.lanConfirmed || !cfg.lanIp || !nics.some((n) => n.address === cfg.lanIp)) {
          await stopLanListener();
          if (isStale()) return;
          sleepGuard.setEnabled(false);
          await syncCorePublicUrl(null);
          personalServerRuntime = {
            ...personalServerRuntime,
            active: false,
            paused: true,
            publicUrl: undefined,
            allowedHost: undefined,
            errorCode: "E_LAN_INTERFACE_CHANGED",
            errorDetail: "Previous LAN IP is no longer active on this computer; confirm and re-enable on a trusted Wi-Fi.",
            updatedAt: Date.now(),
          };
          emitPersonalServerChanged();
          return;
        }
        const startedLan = await startLanListener(cfg.lanIp, cfg.lanPort);
        if (isStale()) {
          await stopLanListener();
          return;
        }
        if (startedLan) {
          await syncCorePublicUrl(startedLan.url);
          if (isStale()) {
            await stopLanListener();
            return;
          }
          sleepGuard.setEnabled(cfg.preventSleep);
          personalServerRuntime = {
            active: true,
            paused: false,
            publicUrl: startedLan.url,
            allowedHost: startedLan.host,
            derpRegion: undefined,
            derpSlow: false,
            errorCode: undefined,
            errorDetail: undefined,
            authUrl: undefined,
            conflictPort: undefined,
            conflictTarget: undefined,
            tailscale: personalServerRuntime.tailscale,
            updatedAt: Date.now(),
          };
          emitPersonalServerChanged();
        }
      }
    } catch (err) {
      if (isStale()) return;
      allowedExternalHosts.clear();
      allowedExternalOrigins.clear();
      await stopLanListener().catch(() => undefined);
      sleepGuard.setEnabled(false);
      await syncCorePublicUrl(null);
      personalServerRuntime = {
        ...personalServerRuntime,
        active: false,
        paused: true,
        publicUrl: undefined,
        allowedHost: undefined,
        errorCode: err?.code || "E_PERSONAL_SERVER_RESTORE_FAILED",
        errorDetail: err instanceof Error ? err.message : String(err),
        updatedAt: Date.now(),
      };
      emitPersonalServerChanged();
    }
  }
  /**
   * Minimal fast-path boot (<5ms) so main.cjs can open the BrowserWindow & register Dock activation
   * immediately without awaiting shell PATH probes, agent discovery, Vault bootstrap, or embedded PG.
   */
  async function prepareShell() {
    const orig = await startGateway();
    if (disposed || !orig) return orig;
    try {
      load();
    } catch {
      return orig;
    }
    if (data.mode === "remote" && data.target) {
      target = data.target;
      managerEnv.AA_HUB_URL = wsUrl(target);
    }
    if (data.clientToken) {
      const nextHubJson = JSON.stringify(hub());
      if (data.browser?.["aa.hub"] !== nextHubJson) {
        data.browser = { ...data.browser, "aa.hub": nextHubJson };
        try {
          save();
          notifySecretsChanged();
        } catch { /* non-fatal during fast shell boot */ }
      }
    }
    return orig;
  }
  const hub = () => ({ url: origin, token: data.clientToken });
  // Only use the local embedded-core adminToken while in local mode; remote servers must receive clientToken.
  const hubAuthToken = () => (data.mode === "local" ? (data.adminToken || data.clientToken) : data.clientToken);
  const runtimeEntry = () => path.join(app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(__dirname, '..', 'runtime'), 'node_modules', '@anywhereai', 'agents', 'runtime', 'adapter.mjs');
  const dshAvailable = () => fs.existsSync(path.join(path.dirname(runtimeEntry()), 'host.mjs'));
  async function stopManager({ skipIfUncreated = false } = {}) {
    if (dshBotSyncTimer) {
      clearTimeout(dshBotSyncTimer);
      dshBotSyncTimer = undefined;
    }
    pendingBotNames.clear();
    deletedBotIds.clear();
    const owned = dshAdapter; dshAdapter = undefined; dshSignature = undefined;
    if (!(skipIfUncreated && typeof hasManager === "function" && !hasManager())) {
      await (await getManager()).stop();
    }
    await owned?.dispose();
  }
  async function replayCachedMcpSync(manager) {
    if (data.mode !== "local" || !dshAdapter?.channel || dshAdapter.channel.dead) return;
    const cachedMcpSync = manager?.getLatestMcpSync?.();
    if (cachedMcpSync) {
      await dshAdapter.channel.request("mcp.sync", cachedMcpSync).catch(() => undefined);
    }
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
        "  - Existing Nginx / reverse proxy on port 80: `--behind-nginx [--public-url <url>]` (skips Caddy, keeps Core on `127.0.0.1:<port>`, and writes a ready-to-use Nginx reverse-proxy config to `/etc/anywhereai/nginx-anywhereai.conf`; `install-server.sh` also auto-detects non-Caddy port-80 owners and avoids breaking existing sites).",
        "  - Tailscale Funnel: `--tunnel tailscale --public-url https://<host>.ts.net`",
        "  - Cloudflare Tunnel: `--tunnel cloudflare --public-url https://<host>`",
        "  - Public-IP quick start (no domain, RECOMMENDED when no domain): omit BOTH `--domain` and `--no-tls` (pass `--public-ip <ip>` if behind cloud 1:1 NAT). On a public Linux host with TCP 80/443 reachable, `install-server.sh` automatically issues a publicly trusted **Let's Encrypt `shortlived` IP HTTPS certificate** (`https://<ip>`, renewed every 6h with `--days 3`) so both desktop and mobile apps can connect directly. If `tlsMode` is `http-local-only`, inspect `tlsError` & firewall (open TCP 80 & 443 in ufw/firewalld and cloud security group) and re-run — **NEVER silently work around failed HTTPS with an `ssh -L` `127.0.0.1` tunnel** (mobile phones cannot reach `127.0.0.1`!). If 80/443 cannot be opened (e.g. unfiled mainland China VPS or NAT), use `--tunnel tailscale`.",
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
        "  3. **Expired 1-hour `AA_PAIR_CODE` (`E_PAIRING_INVALID`)**: Older installs left a 1-hour `AA_PAIR_CODE` in `/etc/anywhereai/chief.env` instead of pre-exchanging `/var/lib/anywhereai-chief/node/device-token.json`. Fix: re-run latest `install-server.sh` (auto-provisions durable `device-token.json` and strips `AA_PAIR_CODE`), or exchange a fresh device pairing code into `/var/lib/anywhereai-chief/node/device-token.json` (`anywhereai-chief:anywhereai-chief`, `0600`) and restart `anywhereai-chief`.",
        "  4. **Chief `203/EXEC` / `EACCES` (Node under `/root/.nvm` or `/home/...`)**: `anywhereai-chief.service` uses `ProtectHome=true` and runs as `anywhereai-chief`. Fix: re-run latest `install-server.sh` (avoids `/root` & `/home` Node and installs isolated runtime under `/opt/anywhereai/runtime/`).",
        "  5. **Chief crashes with `dsh: host preparation failed: No usable native binding found for node-addon-require-builtin-linux-*-gnu`**: Older release bundles missed glibc native `optionalDependencies` (or musl hosts lack matching `.node`). Fix: upgrade with latest `install-server.sh` (fixed bundle + isolated self-heal), OR hot-install `node-addon-require-builtin-linux-<x64|arm64>-<gnu|musl>@<ver>` inside a clean `mktemp -d` via `/opt/anywhereai/runtime/node-*/bin/npm install --ignore-scripts --no-audit --no-fund` (never run `npm install` directly inside `/opt/anywhereai/current`), copy ONLY that package into `/opt/anywhereai/current/node_modules/`, `chown -R root:root && chmod -R a+rX,go-w`, and restart `anywhereai-chief`.",
        "  6. **Chief healthy in `awaiting_model` standby**: User only connected local Claude Code / Codex CLI and never saved a Model API. Tell the user to configure a Model API once in Settings › Agents so it encrypt-syncs to server Chief.",
        "- **Existing Nginx/Caddy occupying 80/443**: Never stop production services without confirmation; pass `--behind-nginx` (writes `/etc/anywhereai/nginx-anywhereai.conf`). When editing an existing Nginx config: (1) back up `nginx.conf` first; (2) NEVER edit blocks via line-by-line `#` commenting (breaks brace nesting) — do whole-block replacement or a separate `conf.d/*.conf`; (3) check & remove stale `/etc/nginx/default.d/anywhereai-acme.conf` or conflicting `location` snippets; (4) `/api/` MUST set `proxy_http_version 1.1`, `Upgrade $http_upgrade`, `Connection \"upgrade\"`, `X-Forwarded-Proto $scheme`, `X-Forwarded-Host $host`, `proxy_buffering off`, `proxy_read_timeout 3600s`, `client_max_body_size 105m`, plus `= /healthz`; (5) always run `sudo nginx -t` before reload and verify existing services on that host still return HTTP 200.",
        "- **Connection error triage (`E_CONNECTION_FAILED` vs `E_DEVICE_OFFLINE` vs `E_PAIRING_INVALID`)**: Never spam one-time pairing codes against an unreachable port! Check `curl -i <URL>/healthz` first (`200 {\"ok\":true}`). `E_CONNECTION_FAILED` (502/503/404/timeout) means network/security-group/proxy is broken; `E_DEVICE_OFFLINE` means HTTP `/api/v1/join` already succeeded & consumed the code but WebSocket `/api/v1/link` failed (check Nginx WS `Upgrade`/`Connection` headers); `E_PAIRING_INVALID` means the code was genuinely used/expired or wrong role — mint once via `sudo anywhereai-code` or use `sudo anywhereai-code token`.",
        "- **Low-RAM VPS (<1GB) OOM kills / Vault permissions**: Check `dmesg` / Chief logs for OOM (recommend 1–2GB swap); ensure `/var/lib/anywhereai/vault` is `2770 anywhereai:anywhereai-vault`, `/var/lib/anywhereai-chief` is `700 anywhereai-chief:anywhereai-chief`, and `/etc/anywhereai/{core,chief}.env` are `600 root:root`.",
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
  function makeLocalCatalog() {
    const m = data.model;
    if (!m?.model) return undefined;
    const modelList = Array.isArray(m.models) && m.models.length ? m.models : [m.model];
    return {
      models: modelList.map((id) => ({ id: String(id), name: String(id) })),
      model: m.model,
    };
  }
  function makeLocalServerBotAgent(dsh, { id, name, role: botRole, model: botModel }) {
    const effectiveModel = botModel || data.model?.model;
    const catalog = makeLocalCatalog();
    return {
      id,
      name: name || id,
      kind: "server-bot",
      eagerResume: true,
      ...(botRole ? { role: botRole } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      adapter: dsh.mod.createDshAdapter({
        channel: dsh.channel,
        DraftEmitter: dsh.node.DraftEmitter,
        model: effectiveModel,
        role: "chief",
        fixedBotId: id,
        forkSupported: false,
        observeVault: (p) => dsh.manager.observeVault(p),
        ...(catalog ? { catalog } : {}),
      }),
    };
  }
  function makeLocalBotHostError(dsh, error, fallbackMsg) {
    const rawCode = typeof error?.code === "string" ? error.code : "";
    const code = rawCode === "E_CHIEF_TIMEOUT"
      ? "E_TIMEOUT"
      : (rawCode === "E_CHIEF_HOST_EXIT" || rawCode === "E_CHIEF_HOST_START")
        ? "E_AGENT_UNAVAILABLE"
        : (/^E_[A-Z0-9_]+$/.test(rawCode) ? rawCode : "E_INTERNAL");
    const msg = error instanceof Error ? error.message : fallbackMsg;
    const rawDetails = error && typeof error === "object" && error.details && typeof error.details === "object" && !Array.isArray(error.details)
      ? error.details
      : undefined;
    const details = rawDetails ?? (msg === "E_BOT_NAME_TAKEN" ? { reason: "bot_name_taken" } : undefined);
    if (typeof dsh?.node?.ProtocolError === "function") {
      return new dsh.node.ProtocolError(code, msg, details);
    }
    return Object.assign(new Error(msg), { code, ...(details ? { details } : {}) });
  }
  function localBotHost() {
    if (data.mode !== "local" || !dshAdapter?.channel || dshAdapter.channel.dead) return undefined;
    return {
      async delete(input) {
        const dsh = dshAdapter;
        if (data.mode !== "local" || !dsh?.channel || dsh.channel.dead) {
          throw makeLocalBotHostError(dsh, Object.assign(new Error("local chief runtime is not available"), { code: "E_AGENT_UNAVAILABLE" }), "bot delete failed");
        }
        const id = typeof input?.agentId === "string" ? input.agentId : "";
        if (id) {
          deletedBotIds.add(id);
          if (dshBotSyncTimer) {
            clearTimeout(dshBotSyncTimer);
            dshBotSyncTimer = undefined;
          }
          if (Array.isArray(dsh.latestRuntimeBots)) {
            dsh.latestRuntimeBots = dsh.latestRuntimeBots.filter((b) => b && b.id !== id);
          }
        }
        try {
          const r = await dsh.channel.request("bot.delete", { agentId: input.agentId });
          return { deleted: r?.deleted === true };
        } catch (error) {
          const wrapped = makeLocalBotHostError(dsh, error, "bot delete failed");
          if (id && wrapped?.code !== "E_NOT_FOUND") deletedBotIds.delete(id);
          throw wrapped;
        }
      },
      async create(input) {
        const dsh = dshAdapter;
        if (data.mode !== "local" || !dsh?.channel || dsh.channel.dead) {
          throw makeLocalBotHostError(dsh, Object.assign(new Error("local chief runtime is not available"), { code: "E_AGENT_UNAVAILABLE" }), "bot create failed");
        }
        if (typeof input?.name === "string" && input.name !== "") pendingBotNames.add(input.name);
        try {
          const r = await dsh.channel.request("bot.create", input);
          return {
            agent: makeLocalServerBotAgent(dsh, {
              id: r.agentId,
              name: r.name,
              ...(r.role ? { role: r.role } : {}),
              model: r.model ?? data.model?.model,
            }),
          };
        } catch (error) {
          throw makeLocalBotHostError(dsh, error, "bot create failed");
        } finally {
          if (typeof input?.name === "string") pendingBotNames.delete(input.name);
        }
      },
    };
  }
  function makeStandbyChiefAdapter(DraftEmitter) {
    const standbyReply =
      "总管 Anywhere 已激活待命。你可以直接选用本机已登录的本地 Agent（Claude Code / Codex / Antigravity），或在当前页面点击「配置网关与模型」、前往「设置 › Agent 与模型」保存模型 API 后即可开始对话。";
    return {
      kind: "dsh",
      async detect() {
        return { found: true, signedIn: "yes" };
      },
      async listModels() {
        return [];
      },
      async catalog() {
        return { models: [], canSwitch: false, source: "static" };
      },
      defaultModel() {
        return undefined;
      },
      capabilities() {
        return {
          fork: "none",
          ask: [],
          steer: false,
          queue: { supported: false, durable: false, unifiedWakes: false },
          withdraw: false,
          discover: false,
          resume: true,
          transport: "rpc",
          awaitingModel: true,
        };
      },
      async open(opts) {
        const emitter = new DraftEmitter(opts.sessionId);
        let closed = false;
        const ref = opts.engineRef;
        return {
          sessionId: opts.sessionId,
          engineRef: () => ref,
          whenEngineRef: async () => ref,
          state: () => (closed ? "closed" : "idle"),
          canSteer: () => false,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: (cb) => emitter.onEvent(cb),
          async prompt(inputId, text, origin) {
            if (closed) throw new Error("Standby Chief session is closed");
            emitter.emit({
              kind: "user_message",
              input: text,
              inputId,
              evidence: "acknowledged",
              ...(origin ? { origin } : {}),
            });
            emitter.emit({ kind: "turn_started" });
            emitter.emit({
              kind: "text_delta",
              messageId: `standby_${inputId}`,
              text: standbyReply,
            });
            emitter.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
          },
          async cancel() {},
          async answer() {
            return false;
          },
          async close() {
            closed = true;
          },
        };
      },
      async dispose() {},
    };
  }
  async function makeDshAdapter() {
    if (!data.model) throw new Error('E_MODEL_REQUIRED');
    if (!fs.existsSync(runtimeEntry())) throw new Error('E_DSH_RUNTIME_MISSING');
    const manager = await getManager(), locations = manager.storage.resolve(), m = data.model;
    const effectiveBaseUrl = normalizeGatewayBaseUrl(m.url, m.protocol) || m.url;
    const keyHash = m.key ? createHash("sha256").update(String(m.key)).digest("hex").slice(0, 16) : "";
    const modelCapabilities = normalizeModelCapabilities(m.modelCapabilities);
    const modelCapabilitiesJson = Object.keys(modelCapabilities).length > 0 ? JSON.stringify(modelCapabilities) : "";
    const signature = JSON.stringify([m.protocol, m.wireApi || "", effectiveBaseUrl, m.model, m.models ?? [], modelCapabilitiesJson, keyHash, data.mode, locations.home.path, locations.vault.path, target]);
    if (dshAdapter && !dshAdapter.channel?.dead && dshSignature === signature) return dshAdapter;
    if (dshBotSyncTimer) {
      clearTimeout(dshBotSyncTimer);
      dshBotSyncTimer = undefined;
    }
    pendingBotNames.clear();
    deletedBotIds.clear();
    await dshAdapter?.dispose();
    const [mod, ipc, node, botHostMod] = await Promise.all([
      import(pathToFileURL(runtimeEntry()).href),
      import(pathToFileURL(path.join(path.dirname(runtimeEntry()), 'channel.mjs')).href),
      loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged)),
      import(pathToFileURL(path.join(path.dirname(runtimeEntry()), 'bot-host.mjs')).href),
    ]);
    const root = path.join(locations.home.path, 'dsh-runtime'), isolatedHome = path.join(root, 'home'), dshHome = path.join(root, 'dsh');
    for (const d of [root, isolatedHome, dshHome, locations.workspace.path]) fs.mkdirSync(d, {recursive:true,mode:0o700});
    ensureServerSetupSkill(dshHome);
    const modelList = Array.isArray(m.models) && m.models.length ? m.models : [m.model];
    const wireProtocol = m.wireApi || (m.protocol === 'anthropic' ? 'anthropic-messages' : (/^https:\/\/api\.openai\.com(\/|$)/i.test(effectiveBaseUrl) ? 'openai-responses' : 'openai-completions'));
    const env = { ...process.env, HOME: isolatedHome, DSH_HOME: dshHome, AA_HOME: root, AA_USER_HOME: app.getPath('home'), AA_SERVER_INSTALLER_URL: DEFAULT_SERVER_INSTALLER_URL, AA_SERVER_BUNDLE_URL: DEFAULT_SERVER_BUNDLE_URL, AA_VAULT: locations.vault.path, AA_DSH_ROLE: data.mode === 'local' ? 'chief' : 'agent', AA_HOST_ROLE: data.mode === 'local' ? 'local' : 'server', AA_DSH_INSTALL_ANCHOR: path.join(app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(__dirname, '..', 'runtime'), 'package.json'), ANYWHERE_HUB_URL: target, ...(data.mode === 'local' ? {ANYWHERE_AGENT_TOKEN:data.agentToken} : {}), AA_MODEL_PROVIDER: 'user-configured', AA_MODEL_PROTOCOL: wireProtocol, AA_MODEL_BASE_URL: effectiveBaseUrl, AA_MODEL_ID: m.model, AA_MODEL_LIST: modelList.join(','), ...(modelCapabilitiesJson ? { AA_MODEL_CAPABILITIES: modelCapabilitiesJson } : {}), AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY', AA_MODEL_API_KEY: m.key, ...(process.versions.electron ? {ELECTRON_RUN_AS_NODE:'1'} : {}) };
    delete env.AA_PAIR_CODE;
    if (!modelCapabilitiesJson) delete env.AA_MODEL_CAPABILITIES;
    if (data.mode !== 'local') delete env.ANYWHERE_AGENT_TOKEN;
    const child = require('node:child_process').fork(path.join(path.dirname(runtimeEntry()), 'host.mjs'), [], {cwd:locations.workspace.path,execPath:process.execPath,execArgv:['--expose-internals'],env,stdio:['ignore','pipe','pipe','ipc']});
    child.stdout.on('data',()=>{}); child.stderr.on('data',()=>{});
    const channel = new ipc.HostChannel(child, { onExit: () => { if (dshAdapter?.channel === channel) void stopManager().catch(()=>{}); }, onMessage: (msg) => { if (msg && msg.type === 'dsh-web' && typeof msg.url === 'string') dshWebUrl = msg.url } });
    const catalog = makeLocalCatalog();
    dshAdapter = mod.createDshAdapter({channel,DraftEmitter:node.DraftEmitter,model:m.model,role:data.mode==='local'?'chief':'agent',forkSupported:data.mode!=='local',observeVault:p=>manager.observeVault(p),...(catalog?{catalog}:{})});
    dshAdapter.channel = channel;
    dshAdapter.mod = mod;
    dshAdapter.node = node;
    dshAdapter.manager = manager;
    dshAdapter.botHostMod = botHostMod;
    dshAdapter.providerName = 'user-configured';
    dshAdapter.syncReady = false;
    dshAdapter.latestRuntimeBots = null;
    let pendingRuntimeBots;
    const applyRuntimeBots = (bots) => {
      if (data.mode !== 'local' || dshAdapter?.channel !== channel || !dshAdapter.syncReady) return;
      if (!currentAdapters.some((a) => a.id === 'dsh' && a.adapter === dshAdapter)) return;
      const dsh = dshAdapter;
      const list = botHostMod.botList(bots);
      const visible = list.filter((bot) => !pendingBotNames.has(bot.name) && !deletedBotIds.has(bot.id));
      const normalizeLocalModel = (raw) => (raw ? (botHostMod.bareModel(dsh.providerName || 'user-configured', raw) ?? data.model?.model) : data.model?.model);
      let changed = botHostMod.runBotAgentSync({
        agents: currentAdapters,
        bots: visible,
        normalizeModel: normalizeLocalModel,
        addAgent: (spec) => makeLocalServerBotAgent(dsh, {
          id: spec.id,
          name: spec.name,
          ...(spec.role ? { role: spec.role } : {}),
          model: normalizeLocalModel(spec.model),
        }),
        updateAgent: (agent, change) => {
          agent.name = change.name;
          if (change.role !== undefined) agent.role = change.role;
          if (change.model !== undefined) agent.model = change.model;
        },
      });
      if (botHostMod.removeMissingBotAgents({ agents: currentAdapters, bots: visible })) changed = true;
      if (changed) {
        void manager.refreshAgents?.().catch(() => undefined);
      }
    };
    if (data.mode === 'local') {
      channel.onMessage((msg) => {
        if (msg?.type !== 'runtime-state') return;
        const incoming = botHostMod.botList(msg.state?.bots ?? []).filter((b) => !deletedBotIds.has(b.id));
        pendingRuntimeBots = incoming;
        if (dshAdapter?.channel === channel) dshAdapter.latestRuntimeBots = incoming;
        if (dshAdapter?.channel !== channel || !dshAdapter.syncReady) return;
        if (dshBotSyncTimer) return;
        dshBotSyncTimer = setTimeout(() => {
          dshBotSyncTimer = undefined;
          applyRuntimeBots(pendingRuntimeBots);
        }, 250);
        dshBotSyncTimer.unref?.();
      });
    }
    dshSignature = signature;
    return dshAdapter;
  }
  async function local() {
    if (disposed) throw new Error("E_ABORTED");
    if (starting) return starting;
    starting = (async () => {
      load();
      const prevMode = data.mode;
      const prevTarget = data.target;
      if (data.mode === "remote") {
        // Stop remote manager + SSH relays + VaultReplica BEFORE parking the remote vault replica and starting local Core.
        localFsGateway.clearTickets();
        await stopRelayManager();
        await stopManager();
        if (disposed) throw new Error("E_ABORTED");
        clearStagedPendingMigration({ saveNow: false });
        delete data.clientToken;
        delete data.device;
        delete data.agentToken;
        save();
      }
      if (core) {
        target = data.target;
        const hasLocalChief = currentAdapters.some((a) => a && a.id === "dsh" && a.kind === "super");
        if ((data.model && !dshAdapter) || (!data.model && dshAvailable() && !hasLocalChief)) {
          await stopManager();
          if (disposed) throw new Error("E_ABORTED");
          currentAdapters = await adapters();
          adaptersRestored = true;
          if (disposed) {
            await stopManager({ skipIfUncreated: true }).catch(() => undefined);
            throw new Error("E_ABORTED");
          }
          const manager = await getManager();
          await manager.start();
          await waitOnline(manager);
          await replayCachedMcpSync(manager);
        }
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
      data.adminToken ??= "aa-admin-" + randomBytes(24).toString("base64url");
      save();
      const manager = await getManager(),
        base = path.join(manager.storage.resolve().home.path, "core");
      try {
        fs.mkdirSync(manager.storage.resolve().workspace.path, { recursive: true });
      } catch { /* non-fatal: DeviceNode also self-heals on open */ }
      if (disposed) throw new Error("E_ABORTED");
      // Park remote Vault replica cache & restore local Vault cache before local Core starts mirroring `~/AnywhereAI/Vault`.
      safePrepareVaultSwitch(manager, {
        prevMode,
        prevHubUrl: prevTarget,
        nextMode: "local",
        nextHubUrl: null,
        preserveLocalBackup: false,
      });
      try {
        if (coreProcess) {
          const started = await coreProcess.start({
            root,
            base,
            adminToken: data.adminToken,
            vault: manager.storage.resolve().vault.path,
            port: lastLocalCorePort,
            ...(diagnostics?.logPath ? { logFile: diagnostics.logPath("core"), logLevel: diagnostics.coreLogLevel?.() || "warn" } : {}),
          });
          core = started.core;
          pg = started.pg;
        } else {
        const [B, E, D, C, L] = await Promise.all(
          ["boot", "db/embedded", "db/pool", "config", "util/logger"].map(
            (p) => import(pathToFileURL(path.join(root, p + ".js")).href),
          ),
        );
        if (disposed) throw new Error("E_ABORTED");
        pg = await E.startEmbedded({ dir: path.join(base, "pg"), keep: true });
        if (disposed) {
          const p = pg;
          pg = undefined;
          await p.stop().catch(() => undefined);
          throw new Error("E_ABORTED");
        }
        const log = diagnostics?.logPath
          ? L.createRootLogger({
              level: diagnostics.coreLogLevel?.() || "warn",
              destination: createRotatingPinoDestination(diagnostics.logPath("core")),
            })
          : L.createRootLogger({ level: "silent" });
        inProcessCoreLog = log;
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
          const p = pg;
          pg = undefined;
          await p?.stop().catch(() => undefined);
          throw e;
        }
        }
      } catch (err) {
        if (err?.message !== "E_ABORTED") {
          diagnostics?.log?.("main", "error", "local_core.start_failed", {
            outOfProcess: Boolean(coreProcess),
            message: String(err?.message || err).slice(0, 1200),
            ...(err?.code ? { code: String(err.code) } : {}),
          });
        }
        throw err;
      }
      if (disposed) {
        const c = core;
        const p = pg;
        core = pg = undefined;
        await c?.stop().catch(() => undefined);
        await p?.stop().catch(() => undefined);
        throw new Error("E_ABORTED");
      }
      lastLocalCorePort = core.app.server.address().port;
      coreHealthySince = Date.now();
      try { onLocalCoreState?.({ state: "running", outOfProcess: Boolean(coreProcess), port: lastLocalCorePort }); } catch { /* best effort */ }
      target = "http://127.0.0.1:" + lastLocalCorePort;
      data.target = target;
      data.mode = "local";
      await stopManager();
      if (disposed) throw new Error("E_ABORTED");
      managerEnv.AA_HUB_URL = wsUrl(target);
      let adoptedDevice;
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
        adoptedDevice = { hubUrl: wsUrl(target), deviceId: joined.deviceId, deviceToken: joined.deviceToken };
        data.device = adoptedDevice;
        save();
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
      if (data.clientToken && origin) {
        const nextHubJson = JSON.stringify(hub());
        if (data.browser?.["aa.hub"] !== nextHubJson) {
          data.browser = { ...data.browser, "aa.hub": nextHubJson };
          save();
          notifySecretsChanged();
        }
      }
      // Wake the already-visible renderer as soon as local Core accepts requests (before DSH/node boot completes).
      try { onLocalCoreReady?.(); } catch { /* best effort */ }
      if (disposed) throw new Error("E_ABORTED");
      await syncDigestGateway();
      if (disposed) throw new Error("E_ABORTED");
      const hasLocalChief = currentAdapters.some((a) => a && a.id === "dsh" && a.kind === "super");
      if (data.model || !adaptersRestored || (dshAvailable() && !hasLocalChief)) {
        currentAdapters = await adapters();
        adaptersRestored = true;
      }
      if (disposed) {
        await stopManager({ skipIfUncreated: true }).catch(() => undefined);
        throw new Error("E_ABORTED");
      }
      if (adoptedDevice) {
        await manager.adoptDevice(adoptedDevice);
      }
      await manager.start();
      if (disposed) {
        await stopManager({ skipIfUncreated: true }).catch(() => undefined);
        throw new Error("E_ABORTED");
      }
      await waitOnline(manager);
      await replayCachedMcpSync(manager);
      if (!disposed) {
        // Non-blocking auto-restore & port-drift check so instant local boot is never delayed.
        void reconcilePersonalServerOnLocalStart().catch(() => undefined);
        if (prevMode === "remote") {
          await reconnectSshRelaysBounded({ timeoutMs: 10_000 });
        } else {
          void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
        }
      }
      return { hub: hub(), deviceId: data.device?.deviceId };
    })().finally(() => {
      starting = undefined;
    });
    return starting;
  }
  const managerEnv = { ...process.env };
  /**
   * Best-effort cleanup after pairing/re-pairing this desktop to a remote Hub:
   * - Revokes the previous `deviceId` owned by this same desktop on the same Hub host.
   * - Revokes any offline non-revoked duplicate registration carrying this physical machine's hashed
   *   `machineFingerprint` (never touches SSH relays, online devices, or the server's built-in Super Agent).
   */
  async function revokeSupersededDevices(baseUrl, token, { keepDeviceId, prevDeviceId, prevTarget, prevMode } = {}) {
    if (!baseUrl || !token || !keepDeviceId) return [];
    const fp = getMachineFingerprint();
    const toRevoke = new Set();
    const prevMatchesSameServer =
      prevMode === "remote" &&
      typeof prevDeviceId === "string" &&
      prevDeviceId &&
      prevDeviceId !== keepDeviceId &&
      sameServerHost(prevTarget, baseUrl);
    if (prevMatchesSameServer) {
      toRevoke.add(prevDeviceId);
    }
    try {
      const res = await request(baseUrl, "/api/v1/devices", null, token);
      const list = Array.isArray(res?.devices) ? res.devices : [];
      const isProtected = (d) => {
        if (!d || typeof d !== "object") return false;
        if (d.role === "client") return true;
        if (d.meta?.transport === "ssh-relay") return true;
        if (
          Array.isArray(d.meta?.capabilities) &&
          d.meta.capabilities.some((c) => c === "chief" || c === "dsh-host")
        ) {
          return true;
        }
        if (
          Array.isArray(d.agents) &&
          d.agents.some((a) => a && (a.kind === "super" || a.kind === "server-bot"))
        ) {
          return true;
        }
        return false;
      };
      for (const d of list) {
        if (!d || typeof d.id !== "string" || d.id === keepDeviceId) continue;
        if (d.revoked === true) {
          toRevoke.delete(d.id);
          continue;
        }
        if (isProtected(d)) {
          toRevoke.delete(d.id);
          continue;
        }
        if (fp && d.online !== true && d.meta?.machineFingerprint === fp) {
          toRevoke.add(d.id);
        }
      }
    } catch {
      // Keep explicit prevDeviceId cleanup best-effort even if /devices listing fails.
    }
    const revoked = [];
    for (const id of toRevoke) {
      if (!id || id === keepDeviceId) continue;
      const ok = await request(baseUrl, `/api/v1/devices/${encodeURIComponent(id)}/revoke`, {}, token)
        .then(() => true)
        .catch(() => false);
      if (ok) revoked.push(id);
    }
    return revoked;
  }
  /**
   * Reuse an already-valid remote pairing when this desktop is already connected to the same Hub host
   * (e.g. Setup Agent retrying `connect_client_and_sync` after fixing Chief or upgrading the server).
   * Returns `{ hub, deviceId, reused: true }` if valid, or `null` if a fresh pairing is required.
   */
  async function reuseConnectedRemote(input) {
    load();
    const url = validateUrl(input?.url, { allowInsecureHttp: input?.allowInsecureHttp === true });
    const existingDeviceId = data.device?.deviceId;
    const existingDeviceToken = data.device?.deviceToken;
    const existingClientToken = data.clientToken;
    if (
      data.mode !== "remote" ||
      !existingDeviceId ||
      !existingDeviceToken ||
      !existingClientToken ||
      !sameServerHost(data.target, url)
    ) {
      return null;
    }
    let res;
    try {
      res = await request(url, "/api/v1/devices", null, existingClientToken);
    } catch {
      return null;
    }
    const list = Array.isArray(res?.devices) ? res.devices : [];
    const mine = list.find((d) => d && d.id === existingDeviceId && d.revoked !== true);
    if (!mine) return null;

    await startGateway();
    const urlChanged = data.target !== url;
    const hadLegacyDsh = hasLegacyDshIds(data.agentIds);
    if (urlChanged || hadLegacyDsh) {
      data.target = url;
      if (hadLegacyDsh) data.agentIds = stripBuiltinDsh(data.agentIds);
      save();
    }
    target = url;
    managerEnv.AA_HUB_URL = wsUrl(url);
    const manager = await getManager();
    const st = manager.status?.();
    const canWakeExisting = !urlChanged && !hadLegacyDsh && st?.node === true && (st.state === "backoff" || st.state === "connecting");
    if (canWakeExisting) {
      // Transient link disconnect: wake the existing DeviceNode in place instead of stopping it so running local sessions continue uninterrupted.
      manager.wake?.();
      try {
        await waitOnline(manager);
      } catch (err) {
        const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_DEVICE_OFFLINE");
        throw makeSetupError(
          code,
          `Existing device pairing is valid (deviceId=${existingDeviceId}), but the WebSocket link (${wsUrl(url)}) did not come online. If behind nginx/proxy, verify proxy_http_version 1.1 + Upgrade + Connection "upgrade" headers.`,
        );
      }
    } else if (urlChanged || hadLegacyDsh || st?.state !== "online") {
      if (urlChanged) await stopRelayManager();
      await stopManager();
      currentAdapters = await adapters();
      if (urlChanged) {
        await manager.adoptDevice({ hubUrl: wsUrl(url), deviceId: existingDeviceId, deviceToken: existingDeviceToken });
      }
      await manager.start();
      try {
        await waitOnline(manager);
      } catch (err) {
        const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_DEVICE_OFFLINE");
        throw makeSetupError(
          code,
          `Existing device pairing is valid (deviceId=${existingDeviceId}), but the WebSocket link (${wsUrl(url)}) did not come online. If behind nginx/proxy, verify proxy_http_version 1.1 + Upgrade + Connection "upgrade" headers.`,
        );
      }
    }
    await reconnectSshRelaysBounded({ timeoutMs: 10_000 });
    return { hub: hub(), deviceId: existingDeviceId, reused: true };
  }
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
    await startGateway();
    const prevSnapshot = JSON.parse(JSON.stringify(data));
    const prevMode = data.mode,
      prevTarget = data.target,
      prevTargetVar = target,
      prevHubEnv = managerEnv.AA_HUB_URL,
      prevDeviceId = data.device?.deviceId;
    const manager = await getManager();
    try {
      fs.mkdirSync(manager.storage.resolve().workspace.path, { recursive: true });
    } catch { /* non-fatal: DeviceNode also self-heals on open */ }
    await stopRelayManager();
    await stopManager();
    if (prevMode === "local") {
      await deactivatePersonalServerRuntime({ disableTailscale: true, clearSavedEnabled: true }).catch(() => undefined);
    }
    if (core) {
      await core.stop();
      await pg.stop();
      core = pg = undefined;
    }
    const switchingServer = !sameServerHost(prevTarget, url);
    if (input.pairingCode) {
      // Pair BEFORE committing mutated target/clientToken/credentials so an invalid or expired
      // pairing code leaves the user's previous working credentials intact.
      managerEnv.AA_HUB_URL = wsUrl(url);
      currentAdapters = await adapters();
      let paired;
      try {
        paired = await manager.pair({ code: input.pairingCode, hubUrl: wsUrl(url) });
      } catch (err) {
        data = prevSnapshot;
        target = prevTargetVar;
        if (prevHubEnv === undefined) delete managerEnv.AA_HUB_URL;
        else managerEnv.AA_HUB_URL = prevHubEnv;
        save();
        throw err;
      }
      load();
      data.mode = "remote";
      data.target = url;
      data.clientToken = input.clientToken;
      if (hasLegacyDshIds(data.agentIds)) {
        data.agentIds = stripBuiltinDsh(data.agentIds);
      }
      save();
      target = url;
      localFsGateway.clearTickets();
      await revokeSupersededDevices(url, input.clientToken, {
        keepDeviceId: paired?.deviceId || data.device?.deviceId,
        prevDeviceId,
        prevTarget,
        prevMode,
      });
      safePrepareVaultSwitch(manager, {
        prevMode,
        prevHubUrl: prevTarget,
        nextMode: "remote",
        nextHubUrl: url,
        preserveLocalBackup: true,
      });
      await manager.start();
      await waitOnline(manager);
      await reconnectSshRelaysBounded({ timeoutMs: 12_000 });
    } else {
      if (switchingServer) {
        credentials.clear();
      }
      localFsGateway.clearTickets();
      data.mode = "remote";
      data.target = url;
      data.clientToken = input.clientToken;
      if (hasLegacyDshIds(data.agentIds)) {
        data.agentIds = stripBuiltinDsh(data.agentIds);
      }
      save();
      target = url;
      managerEnv.AA_HUB_URL = wsUrl(url);
      currentAdapters = await adapters();
      safePrepareVaultSwitch(manager, {
        prevMode,
        prevHubUrl: prevTarget,
        nextMode: "remote",
        nextHubUrl: url,
        preserveLocalBackup: true,
      });
      if (data.device) {
        if (prevTarget !== url) {
          await manager.adoptDevice({
            hubUrl: wsUrl(url),
            deviceId: data.device.deviceId,
            deviceToken: data.device.deviceToken,
          });
        }
        await manager.start();
        await waitOnline(manager);
        await reconnectSshRelaysBounded({ timeoutMs: 12_000 });
      }
    }
    void applyModelPolicy(input?.modelPolicy || "if_unconfigured").catch(() => undefined);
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

    // Read-only reachability preflight BEFORE consuming the one-time pairing code:
    // prevents blocked ports / HTTP 502 / nginx misconfigs from wasting codes or masquerading as E_PAIRING_INVALID.
    let healthRes;
    try {
      healthRes = await fetch(url + "/healthz", {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      });
    } catch (err) {
      throw makeSetupError(
        "E_CONNECTION_FAILED",
        `Cannot reach ${url}/healthz: ${err instanceof Error ? err.message : String(err)} (check server port, cloud security group, or reverse proxy before retrying)`,
      );
    }
    const healthBody = await healthRes.json().catch(() => null);
    if (!healthRes.ok || !healthBody || healthBody.ok !== true) {
      throw makeSetupError(
        "E_CONNECTION_FAILED",
        `HTTP ${healthRes.status} from ${url}/healthz (expected AnywhereAI Core {"ok":true} — port may be blocked by cloud security group or reverse proxy is misconfigured; pairing code was NOT consumed)`,
        { status: healthRes.status },
      );
    }

    const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
    let response;
    try {
      response = await fetch(url + "/api/v1/join", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          code,
          deviceName: (input.deviceName ? String(input.deviceName) : require("node:os").hostname()).slice(0, 120),
          platform,
          appVersion: app.getVersion(),
        }),
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
    } catch (err) {
      throw makeSetupError(
        "E_CONNECTION_FAILED",
        `Network error calling ${url}/api/v1/join: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      if (body && body.error && typeof body.error.code === "string" && /^E_[A-Z_]+$/.test(body.error.code)) {
        throw makeSetupError(body.error.code, body.error.message || body.error.code, { status: response.status });
      }
      if (response.status >= 500 || response.status === 404 || !body) {
        throw makeSetupError(
          "E_CONNECTION_FAILED",
          `HTTP ${response.status} from ${url}/api/v1/join (non-JSON or upstream gateway error — check reverse proxy / firewall)`,
          { status: response.status },
        );
      }
      throw makeSetupError("E_PAIRING_INVALID", `HTTP ${response.status} pairing rejected`, { status: response.status });
    }
    if (!body || typeof body.deviceToken !== "string") {
      throw makeSetupError("E_CONNECTION_FAILED", `Unexpected JSON payload from ${url}/api/v1/join`, { status: response.status });
    }
    if (body.role !== "device" || typeof body.clientToken !== "string") {
      throw makeSetupError(
        "E_PAIRING_INVALID",
        body.role === "client"
          ? "This is a mobile (client) code; desktop pairing requires a device code (mint via `sudo anywhereai-code desktop`)."
          : "Pairing code did not return desktop device + client tokens.",
      );
    }
    await startGateway();
    const prevMode = data.mode,
      prevTarget = data.target,
      prevDeviceId = data.device?.deviceId;
    const manager = await getManager();
    try {
      fs.mkdirSync(manager.storage.resolve().workspace.path, { recursive: true });
    } catch { /* non-fatal: DeviceNode also self-heals on open */ }
    await stopRelayManager();
    await stopManager();
    if (prevMode === "local") {
      await deactivatePersonalServerRuntime({ disableTailscale: true, clearSavedEnabled: true }).catch(() => undefined);
    }
    if (core) { await core.stop(); await pg.stop(); core = pg = undefined; }
    if (!sameServerHost(prevTarget, url)) credentials.clear();
    data.mode = "remote";
    data.target = url;
    data.clientToken = body.clientToken;
    data.device = { deviceId: body.deviceId, deviceToken: body.deviceToken, hubUrl: wsUrl(url) };
    if (hasLegacyDshIds(data.agentIds)) {
      data.agentIds = stripBuiltinDsh(data.agentIds);
    }
    save();
    target = url;
    localFsGateway.clearTickets();
    managerEnv.AA_HUB_URL = wsUrl(url);
    currentAdapters = await adapters();
    await manager.adoptDevice({ hubUrl: wsUrl(url), deviceId: body.deviceId, deviceToken: body.deviceToken });
    await revokeSupersededDevices(url, body.clientToken, {
      keepDeviceId: body.deviceId,
      prevDeviceId,
      prevTarget,
      prevMode,
    });
    safePrepareVaultSwitch(manager, {
      prevMode,
      prevHubUrl: prevTarget,
      nextMode: "remote",
      nextHubUrl: url,
      preserveLocalBackup: true,
    });
    await manager.start();
    try {
      await waitOnline(manager);
    } catch (err) {
      const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_DEVICE_OFFLINE");
      throw makeSetupError(
        code,
        `HTTP pairing succeeded (deviceId=${body.deviceId}; credentials saved — do NOT retry the consumed code), but the WebSocket link (${wsUrl(url)}) did not come online. If behind nginx/proxy, verify proxy_http_version 1.1 + Upgrade + Connection "upgrade" headers.`,
      );
    }
    await reconnectSshRelaysBounded({ timeoutMs: 12_000 });
    void applyModelPolicy(input?.modelPolicy || "if_unconfigured").catch(() => undefined);
    return { hub: hub(), deviceId: body.deviceId };
  }
  function pruneExpiredPendingSwitches() {
    const now = Date.now();
    for (const [id, entry] of pendingSwitches.entries()) {
      if (now - entry.createdAt > PENDING_SWITCH_TTL_MS) {
        pendingSwitches.delete(id);
      }
    }
  }
  async function applyModelPolicy(policy = "if_unconfigured") {
    load();
    if (!data.model?.url || !data.model?.protocol || !data.model?.model) {
      return { synced: false, reason: "no_local_model" };
    }
    if (policy === "keep_server") {
      return { synced: false, reason: "kept_server" };
    }
    if (policy === "if_unconfigured") {
      const st = await getChiefModelStatus().catch(() => null);
      if (st?.ok && st.configured === true) {
        return { synced: false, reason: "server_already_configured", chief: st };
      }
    }
    return syncModelToServer();
  }
  /**
   * Read-only pre-flight inspection BEFORE switching Desktop from Local Edition to a Remote Server:
   * - Exchanges a one-time connection code (or verifies clientToken) into an in-memory pending session
   *   WITHOUT stopping local Core, WITHOUT mutating `data.mode`, and WITHOUT starting `VaultReplica`.
   * - Compares Local Hub vs Remote Hub data summaries, document conflicts, Chief history, and Model API.
   * - Caller then passes `pendingJoinId` + user's chosen `plan` to `completeRemoteSwitch()` (or calls
   *   `cancelPendingRemoteSwitch()` to cleanly abort and revoke the temporary pairing).
   */
  async function inspectMigration(input) {
    load();
    pruneExpiredPendingSwitches();
    const url = validateUrl(input?.url, { allowInsecureHttp: input?.allowInsecureHttp === true });
    const hasCode = typeof input?.code === "string" && input.code.trim().length > 0;
    const hasToken = typeof input?.clientToken === "string" && input.clientToken.trim().length >= 16;
    if (!hasCode && !hasToken) throw new Error("E_VALIDATION");

    let authKind = "token";
    let remoteClientToken = hasToken ? input.clientToken.trim() : "";
    let joinedDeviceId;
    let joinedDeviceToken;
    const pairingCode = typeof input?.pairingCode === "string" && input.pairingCode.trim() ? input.pairingCode.trim() : undefined;

    if (hasCode) {
      authKind = "join";
      const code = input.code.trim();
      if (!/^[A-Za-z0-9-]{4,64}$/.test(code)) throw new Error("E_VALIDATION");
      // Preflight /healthz BEFORE consuming one-time pairing code.
      let healthRes;
      try {
        healthRes = await fetch(url + "/healthz", {
          method: "GET",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(10000),
          redirect: "error",
        });
      } catch (err) {
        throw makeSetupError(
          "E_CONNECTION_FAILED",
          `Cannot reach ${url}/healthz: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const healthBody = await healthRes.json().catch(() => null);
      if (!healthRes.ok || !healthBody || healthBody.ok !== true) {
        throw makeSetupError(
          "E_CONNECTION_FAILED",
          `HTTP ${healthRes.status} from ${url}/healthz`,
          { status: healthRes.status },
        );
      }
      const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
      let response;
      try {
        response = await fetch(url + "/api/v1/join", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            code,
            deviceName: (input.deviceName ? String(input.deviceName) : require("node:os").hostname()).slice(0, 120),
            platform,
            appVersion: app.getVersion(),
          }),
          signal: AbortSignal.timeout(15000),
          redirect: "error",
        });
      } catch (err) {
        throw makeSetupError(
          "E_CONNECTION_FAILED",
          `Network error calling ${url}/api/v1/join: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        if (body?.error?.code && /^E_[A-Z_]+$/.test(body.error.code)) {
          throw makeSetupError(body.error.code, body.error.message || body.error.code, { status: response.status });
        }
        if (response.status >= 500 || response.status === 404 || !body) {
          throw makeSetupError("E_CONNECTION_FAILED", `HTTP ${response.status} from ${url}/api/v1/join`, { status: response.status });
        }
        throw makeSetupError("E_PAIRING_INVALID", `HTTP ${response.status} pairing rejected`, { status: response.status });
      }
      if (body?.role !== "device" || typeof body?.deviceToken !== "string" || typeof body?.clientToken !== "string") {
        throw makeSetupError(
          "E_PAIRING_INVALID",
          body?.role === "client"
            ? "This is a mobile (client) code; desktop pairing requires a device code (mint via `sudo anywhereai-code desktop`)."
            : "Pairing code did not return desktop device + client tokens.",
        );
      }
      joinedDeviceId = body.deviceId;
      joinedDeviceToken = body.deviceToken;
      remoteClientToken = body.clientToken;
    } else {
      await request(url, "/api/v1/devices", null, remoteClientToken);
      await request(
        url,
        "/api/v1/docs/approvals",
        { session: "ui", items: [{ path: "system/home", body: null }] },
        remoteClientToken,
      );
    }

    const remoteInfo = await inspectHubSummary(url, remoteClientToken);
    const remoteSummary = remoteInfo.summary;
    const supportsMigrationApi = remoteInfo.supportsMigrationApi;

    let localSummary = emptyHubSummary("hub_local_empty");
    let localLive = false;
    let preview = null;
    const localToken = data.adminToken || data.clientToken;
    const localBase = data.mode === "local" ? (target || data.target) : undefined;

    if (localBase && localToken) {
      try {
        const localInfo = await inspectHubSummary(localBase, localToken);
        localSummary = localInfo.summary;
        localLive = true;
      } catch {
        localLive = false;
      }
    }
    if (!localLive && (!data.mode || data.mode === "local")) {
      // Disconnected or offline-local desktop with leftover local vault files: check without booting embedded PG.
      try {
        const mgr = await getManager();
        const loc = typeof mgr?.storage?.resolve === "function" ? mgr.storage.resolve() : null;
        if (loc?.vault?.path && hasAnyUserVaultFiles(loc.vault.path)) {
          localSummary.hasUserData = true;
          localSummary.docs.userDocs = 1;
        }
      } catch { /* non-fatal */ }
    }

    // Surface locally configured Model API even when Local Edition hasn't written a `chief_model_config` row.
    if (data.model?.model && !localSummary.chief.modelConfigured) {
      localSummary.chief.modelConfigured = true;
      localSummary.chief.modelName = data.model.model;
      localSummary.chief.protocol = data.model.protocol || null;
    }

    if (localLive && localBase && localSummary.hasUserData) {
      try {
        const expRes = await fetch(localBase + "/api/v1/migration/export", {
          method: "POST",
          headers: {
            authorization: "Bearer " + localToken,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            includeSecrets: false,
            includeInlineAssets: false,
            sourceLabel: (require("node:os").hostname() || "本机版").slice(0, 80),
          }),
          signal: AbortSignal.timeout(30000),
          redirect: "error",
        });
        const expJson = await expRes.json().catch(() => null);
        if (expRes.ok && expJson?.bundle) {
          if (data.model?.model && !expJson.bundle.modelMeta?.configured) {
            expJson.bundle.modelMeta = {
              configured: true,
              protocol: data.model.protocol,
              primaryModel: data.model.model,
              models: Array.isArray(data.model.models) ? data.model.models : [data.model.model],
            };
          }
          if (supportsMigrationApi) {
            const prevRes = await fetch(url + "/api/v1/migration/preview", {
              method: "POST",
              headers: {
                authorization: "Bearer " + remoteClientToken,
                "content-type": "application/json",
                accept: "application/json",
              },
              body: JSON.stringify({ bundle: expJson.bundle }),
              signal: AbortSignal.timeout(30000),
              redirect: "error",
            });
            const prevJson = await prevRes.json().catch(() => null);
            if (prevRes.ok && prevJson?.preview) {
              preview = prevJson.preview;
            }
          }
          if (!preview) {
            preview = await buildLegacyPreview(expJson.bundle, url, remoteClientToken, remoteSummary);
          }
        }
      } catch {
        // Preview is advisory; summary comparison still works even if preview fails.
      }
    }

    const localHasData = Boolean(localSummary.hasUserData);
    const remoteHasData = Boolean(remoteSummary.hasUserData);
    const scenario =
      localHasData && remoteHasData
        ? "both_have_data"
        : localHasData
          ? "local_only"
          : remoteHasData
            ? "remote_only"
            : "both_empty";
    const needsChoice = localHasData;

    const pendingJoinId = "mig_" + randomBytes(12).toString("hex");
    pendingSwitches.set(pendingJoinId, {
      id: pendingJoinId,
      url,
      allowInsecureHttp: input?.allowInsecureHttp === true,
      authKind,
      clientToken: remoteClientToken,
      ...(joinedDeviceId ? { deviceId: joinedDeviceId } : {}),
      ...(joinedDeviceToken ? { deviceToken: joinedDeviceToken } : {}),
      ...(pairingCode ? { pairingCode } : {}),
      supportsMigrationApi,
      localLive,
      localSummary,
      remoteSummary,
      createdAt: Date.now(),
    });

    return {
      pendingJoinId,
      url,
      scenario,
      needsChoice,
      supportsMigrationApi,
      localLive,
      localSummary,
      remoteSummary,
      preview,
      localModel: data.model
        ? { protocol: data.model.protocol, model: data.model.model, url: data.model.url }
        : null,
    };
  }
  async function cutOverToRemoteHub(pending, emitProgress = () => {}) {
    emitProgress("switch", 82, "migration.progress.switch");
    localFsGateway.clearTickets();
    await startGateway();
    const prevMode = data.mode,
      prevTarget = data.target,
      prevDeviceId = data.device?.deviceId;
    const manager = await getManager();
    try {
      fs.mkdirSync(manager.storage.resolve().workspace.path, { recursive: true });
    } catch { /* non-fatal: DeviceNode also self-heals on open */ }
    await stopRelayManager();
    await stopManager();
    if (prevMode === "local") {
      await deactivatePersonalServerRuntime({ disableTailscale: true, clearSavedEnabled: true }).catch(() => undefined);
    }
    if (core) {
      await core.stop();
      await pg.stop();
      core = pg = undefined;
    }

    const vaultSwitch = safePrepareVaultSwitch(manager, {
      prevMode,
      prevHubUrl: prevTarget,
      nextMode: "remote",
      nextHubUrl: pending.url,
      preserveLocalBackup: true,
    });

    if (pending.authKind === "join") {
      if (!sameServerHost(prevTarget, pending.url)) credentials.clear();
      data.mode = "remote";
      data.target = pending.url;
      data.clientToken = pending.clientToken;
      data.device = { deviceId: pending.deviceId, deviceToken: pending.deviceToken, hubUrl: wsUrl(pending.url) };
      if (hasLegacyDshIds(data.agentIds)) data.agentIds = stripBuiltinDsh(data.agentIds);
      save();
      target = pending.url;
      managerEnv.AA_HUB_URL = wsUrl(pending.url);
      currentAdapters = await adapters();
      await manager.adoptDevice({ hubUrl: wsUrl(pending.url), deviceId: pending.deviceId, deviceToken: pending.deviceToken });
      await revokeSupersededDevices(pending.url, pending.clientToken, {
        keepDeviceId: pending.deviceId,
        prevDeviceId,
        prevTarget,
        prevMode,
      });
      emitProgress("connect", 90, "migration.progress.connect");
      await manager.start();
      try {
        await waitOnline(manager);
      } catch (err) {
        const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_DEVICE_OFFLINE");
        throw makeSetupError(
          code,
          `Migration finished and pairing succeeded (deviceId=${pending.deviceId}), but the WebSocket link (${wsUrl(pending.url)}) did not come online.`,
        );
      }
    } else {
      const switchingServer = !sameServerHost(prevTarget, pending.url);
      if (pending.pairingCode) {
        managerEnv.AA_HUB_URL = wsUrl(pending.url);
        currentAdapters = await adapters();
        const paired = await manager.pair({ code: pending.pairingCode, hubUrl: wsUrl(pending.url) });
        load();
        data.mode = "remote";
        data.target = pending.url;
        data.clientToken = pending.clientToken;
        if (hasLegacyDshIds(data.agentIds)) data.agentIds = stripBuiltinDsh(data.agentIds);
        save();
        target = pending.url;
        await revokeSupersededDevices(pending.url, pending.clientToken, {
          keepDeviceId: paired?.deviceId || data.device?.deviceId,
          prevDeviceId,
          prevTarget,
          prevMode,
        });
        emitProgress("connect", 90, "migration.progress.connect");
        await manager.start();
        await waitOnline(manager);
      } else {
        if (switchingServer) credentials.clear();
        data.mode = "remote";
        data.target = pending.url;
        data.clientToken = pending.clientToken;
        if (hasLegacyDshIds(data.agentIds)) data.agentIds = stripBuiltinDsh(data.agentIds);
        save();
        target = pending.url;
        managerEnv.AA_HUB_URL = wsUrl(pending.url);
        currentAdapters = await adapters();
        if (data.device) {
          if (prevTarget !== pending.url) {
            await manager.adoptDevice({
              hubUrl: wsUrl(pending.url),
              deviceId: data.device.deviceId,
              deviceToken: data.device.deviceToken,
            });
          }
          emitProgress("connect", 90, "migration.progress.connect");
          await manager.start();
          await waitOnline(manager);
        }
      }
    }

    if (data.clientToken && origin) {
      const nextHubJson = JSON.stringify(hub());
      if (data.browser?.["aa.hub"] !== nextHubJson) {
        data.browser = { ...data.browser, "aa.hub": nextHubJson };
        save();
        notifySecretsChanged();
      }
    }
    await reconnectSshRelaysBounded({ timeoutMs: 15_000, emitProgress, percent: 93 });
    return vaultSwitch;
  }

  /**
   * Connect Desktop to the target Remote Server immediately.
   * When Local Edition holds existing data, exports & encrypts a complete local migration snapshot
   * BEFORE stopping local Core, switches Desktop cleanly to Remote Mode right away, and persists
   * `data.pendingMigration` so the conflict dialog pops up immediately and survives closing the setup
   * modal or restarting the app until resolved.
   */
  async function connectRemoteWithMigrationCheck(input) {
    const inspected = await inspectMigration(input);
    const pendingId = inspected.pendingJoinId;
    const pending = pendingSwitches.get(pendingId);
    if (!pending) throw makeSetupError("E_MIGRATION_EXPIRED", "Migration session expired; please reconnect.");

    const initialModelPolicy = input?.syncModelApi === false ? "keep_server" : "if_unconfigured";
    if (!inspected.needsChoice) {
      const done = await completeRemoteSwitch({
        pendingJoinId: pendingId,
        plan: {
          strategy: "server_only",
          docConflictPolicy: "keep_both",
          chiefPolicy: "discard_local",
          modelPolicy: initialModelPolicy,
        },
      });
      return { ...done, pendingMigration: null };
    }

    const sourceLabel = (require("node:os").hostname() || "本机版").slice(0, 80);
    const localBase = data.mode === "local" ? (target || data.target) : undefined;
    const localToken = data.adminToken || data.clientToken;
    let staged = null;
    if (pending.localLive && localBase && localToken) {
      try {
        staged = await stageLocalSnapshotForPendingMigration({
          pendingId,
          localBase,
          localToken,
          sourceLabel,
        });
      } catch {
        staged = null;
      }
    }

    const vaultSwitch = await cutOverToRemoteHub(pending);
    pendingSwitches.delete(pendingId);

    // Replace any older unresolved pending migration snapshot before saving the new one.
    clearStagedPendingMigration({ saveNow: false, notify: false });
    data.pendingMigration = {
      pendingJoinId: pendingId,
      url: inspected.url,
      scenario: inspected.scenario,
      needsChoice: true,
      alreadyConnected: true,
      supportsMigrationApi: inspected.supportsMigrationApi,
      localLive: inspected.localLive,
      localSummary: inspected.localSummary,
      remoteSummary: inspected.remoteSummary,
      preview: inspected.preview ?? null,
      localModel: inspected.localModel ?? null,
      targetDeviceId: pending.deviceId || data.device?.deviceId || null,
      ...(staged ? {
        stagedDir: staged.stagedDir,
        bundleFile: staged.bundleFile,
        encKeyHex: staged.encKeyHex,
        assetFiles: staged.assetFiles,
      } : {}),
      createdAt: Date.now(),
    };
    save();

    const chiefSync = await applyModelPolicy(initialModelPolicy).catch((err) => ({
      synced: false,
      error: err instanceof Error ? err.message : "E_NETWORK",
    }));

    notifyPendingMigrationChanged();
    return {
      hub: hub(),
      deviceId: data.device?.deviceId,
      chiefSync,
      ...(vaultSwitch?.backupDir ? { vaultBackupDir: vaultSwitch.backupDir } : {}),
      pendingMigration: toPublicPendingMigration(data.pendingMigration),
    };
  }

  /**
   * Execute the user's chosen migration strategy.
   * Supports BOTH:
   * - Pre-switch pending joins (`pendingSwitches` from `inspectMigration`): exports local data,
   *   applies to remote, cuts over Desktop to Remote Mode, and applies modelPolicy.
   * - Post-switch persisted pending migrations (`data.pendingMigration` from `connectRemoteWithMigrationCheck`):
   *   Desktop is ALREADY connected in Remote Mode; applies the staged encrypted local snapshot
   *   (or discards it for `server_only`), applies modelPolicy, and clears `data.pendingMigration`.
   */
  async function completeRemoteSwitch(input) {
    load();
    pruneExpiredPendingSwitches();
    const pendingId = typeof input?.pendingJoinId === "string" ? input.pendingJoinId.trim() : "";
    const pending = pendingSwitches.get(pendingId);
    const persisted = !pending && data.pendingMigration && (!pendingId || data.pendingMigration.pendingJoinId === pendingId)
      ? data.pendingMigration
      : null;
    if (!pending && !persisted) {
      throw makeSetupError("E_MIGRATION_EXPIRED", "Migration session expired; please reconnect.");
    }

    const effectiveId = pending ? pendingId : persisted.pendingJoinId;
    const plan = input?.plan && typeof input.plan === "object" ? input.plan : {};
    const strategy = ["server_only", "merge", "local_override"].includes(plan.strategy) ? plan.strategy : "server_only";
    const docConflictPolicy = ["keep_both", "merge3", "prefer_server", "prefer_local"].includes(plan.docConflictPolicy)
      ? plan.docConflictPolicy
      : "keep_both";
    const chiefPolicy = ["keep_server_handoff", "keep_server_archive_only", "replace_with_local_handoff", "discard_local"].includes(plan.chiefPolicy)
      ? plan.chiefPolicy
      : strategy === "server_only"
        ? "discard_local"
        : strategy === "local_override"
          ? "replace_with_local_handoff"
          : "keep_server_handoff";
    const modelPolicy = ["keep_server", "use_local", "if_unconfigured"].includes(plan.modelPolicy)
      ? plan.modelPolicy
      : "if_unconfigured";
    const categories = plan.categories && typeof plan.categories === "object" ? plan.categories : undefined;
    const sourceLabel = (require("node:os").hostname() || "本机版").slice(0, 80);

    const emitProgress = (step, percent, messageKey) => {
      try {
        onMigrationProgress?.({ pendingJoinId: effectiveId, step, percent, messageKey });
      } catch { /* ignore */ }
    };

    // Post-switch resolution path: Desktop is ALREADY connected to the remote server.
    if (persisted) {
      let report = null;
      const remoteUrl = data.target || persisted.url;
      const remoteToken = data.clientToken;
      if (strategy !== "server_only") {
        emitProgress("export", 20, "migration.progress.export");
        let bundle = null;
        if (persisted.bundleFile && persisted.encKeyHex && fs.existsSync(persisted.bundleFile)) {
          try {
            const raw = decryptStagedBuffer(fs.readFileSync(persisted.bundleFile), persisted.encKeyHex);
            bundle = JSON.parse(raw.toString("utf8"));
          } catch (err) {
            throw makeSetupError(
              "E_MIGRATION_EXPORT_FAILED",
              `Failed to read staged local migration snapshot: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (bundle && remoteUrl && remoteToken) {
          emitProgress("apply", 50, "migration.progress.apply");
          const applyOptions = {
            strategy,
            docConflictPolicy,
            chiefPolicy,
            modelPolicy,
            ...(categories ? { categories } : {}),
            ...(persisted.targetDeviceId || data.device?.deviceId ? { targetDeviceId: persisted.targetDeviceId || data.device?.deviceId } : {}),
            archiveRemoteOnlyDocsOnOverride: plan.archiveRemoteOnlyDocsOnOverride !== false,
            createBackup: plan.createBackup !== false,
            sourceLabel,
          };
          if (persisted.supportsMigrationApi) {
            const appRes = await fetch(remoteUrl + "/api/v1/migration/apply", {
              method: "POST",
              headers: {
                authorization: "Bearer " + remoteToken,
                "content-type": "application/json",
                accept: "application/json",
              },
              body: JSON.stringify({ bundle, options: applyOptions }),
              signal: AbortSignal.timeout(120000),
              redirect: "error",
            });
            const appJson = await appRes.json().catch(() => null);
            if (!appRes.ok || !appJson?.report) {
              throw makeSetupError(
                appJson?.error?.code || "E_MIGRATION_APPLY_FAILED",
                appJson?.error?.message || `Remote migration apply failed (HTTP ${appRes.status})`,
              );
            }
            report = appJson.report;
          } else {
            report = await applyMigrationLegacyFallback(bundle, applyOptions, remoteUrl, remoteToken);
          }
          emitProgress("assets", 70, "migration.progress.assets");
          const extraAssets = await uploadStagedAssets(persisted.assetFiles, persisted.encKeyHex, remoteUrl, remoteToken);
          if (report?.docs && extraAssets > 0) {
            report.docs.assetsImported = (report.docs.assetsImported || 0) + extraAssets;
          }
        }
      }

      await reconnectSshRelaysBounded({ timeoutMs: 15_000, emitProgress, percent: 85 });

      emitProgress("model", 95, "migration.progress.model");
      const chiefSync = await applyModelPolicy(modelPolicy).catch((err) => ({
        synced: false,
        error: err instanceof Error ? err.message : "E_NETWORK",
      }));

      clearStagedPendingMigration({ saveNow: true });
      emitProgress("done", 100, "migration.progress.done");
      return {
        hub: hub(),
        deviceId: data.device?.deviceId,
        report,
        chiefSync,
        alreadyConnected: true,
      };
    }

    let report = null;
    const localBase = data.mode === "local" ? (target || data.target) : undefined;
    const localToken = data.adminToken || data.clientToken;

    // 1. Export & apply local data BEFORE stopping local Core (only when user opted to merge or override).
    if (strategy !== "server_only" && localBase && localToken) {
      emitProgress("export", 20, "migration.progress.export");
      const expRes = await fetch(localBase + "/api/v1/migration/export", {
        method: "POST",
        headers: {
          authorization: "Bearer " + localToken,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          includeSecrets: true,
          includeInlineAssets: true,
          sourceLabel,
        }),
        signal: AbortSignal.timeout(60000),
        redirect: "error",
      });
      const expJson = await expRes.json().catch(() => null);
      if (!expRes.ok || !expJson?.bundle) {
        throw makeSetupError(
          expJson?.error?.code || "E_MIGRATION_EXPORT_FAILED",
          expJson?.error?.message || `Local export failed (HTTP ${expRes.status})`,
        );
      }

      emitProgress("apply", 50, "migration.progress.apply");
      const applyOptions = {
        strategy,
        docConflictPolicy,
        chiefPolicy,
        modelPolicy,
        ...(categories ? { categories } : {}),
        ...(pending.deviceId ? { targetDeviceId: pending.deviceId } : {}),
        archiveRemoteOnlyDocsOnOverride: plan.archiveRemoteOnlyDocsOnOverride !== false,
        createBackup: plan.createBackup !== false,
        sourceLabel,
      };
      if (pending.supportsMigrationApi) {
        const appRes = await fetch(pending.url + "/api/v1/migration/apply", {
          method: "POST",
          headers: {
            authorization: "Bearer " + pending.clientToken,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({ bundle: expJson.bundle, options: applyOptions }),
          signal: AbortSignal.timeout(120000),
          redirect: "error",
        });
        const appJson = await appRes.json().catch(() => null);
        if (!appRes.ok || !appJson?.report) {
          throw makeSetupError(
            appJson?.error?.code || "E_MIGRATION_APPLY_FAILED",
            appJson?.error?.message || `Remote migration apply failed (HTTP ${appRes.status})`,
          );
        }
        report = appJson.report;
      } else {
        report = await applyMigrationLegacyFallback(expJson.bundle, applyOptions, pending.url, pending.clientToken);
      }

      emitProgress("assets", 70, "migration.progress.assets");
      const extraAssets = await syncOmittedAssets(expJson.bundle.assets, {
        localTarget: localBase,
        localToken,
        remoteUrl: pending.url,
        remoteToken: pending.clientToken,
      });
      if (report?.docs && extraAssets > 0) {
        report.docs.assetsImported = (report.docs.assetsImported || 0) + extraAssets;
      }
    }

    // 2. Cut over Desktop to the Remote Hub cleanly (park local Vault first so VaultReplica starts clean).
    const vaultSwitch = await cutOverToRemoteHub(pending, emitProgress);

    emitProgress("model", 95, "migration.progress.model");
    const chiefSync = await applyModelPolicy(modelPolicy).catch((err) => ({
      synced: false,
      error: err instanceof Error ? err.message : "E_NETWORK",
    }));

    pendingSwitches.delete(pendingId);
    clearStagedPendingMigration({ saveNow: true });
    emitProgress("done", 100, "migration.progress.done");
    return {
      hub: hub(),
      deviceId: data.device?.deviceId,
      report,
      chiefSync,
      ...(vaultSwitch?.backupDir ? { vaultBackupDir: vaultSwitch.backupDir } : {}),
    };
  }
  async function resolvePendingMigration(input) {
    load();
    const pendingJoinId = typeof input?.pendingJoinId === "string" && input.pendingJoinId.trim()
      ? input.pendingJoinId.trim()
      : (data.pendingMigration?.pendingJoinId || "");
    if (!pendingJoinId) {
      throw makeSetupError("E_MIGRATION_EXPIRED", "No pending migration conflict to resolve.");
    }
    const plan = input?.plan && typeof input.plan === "object"
      ? input.plan
      : {
          strategy: input?.strategy,
          docConflictPolicy: input?.docConflictPolicy,
          chiefPolicy: input?.chiefPolicy,
          modelPolicy: input?.modelPolicy,
          categories: input?.categories,
          archiveRemoteOnlyDocsOnOverride: input?.archiveRemoteOnlyDocsOnOverride,
          createBackup: input?.createBackup,
        };
    return completeRemoteSwitch({ pendingJoinId, plan });
  }
  async function cancelPendingRemoteSwitch(input) {
    load();
    const pendingId = typeof input?.pendingJoinId === "string" ? input.pendingJoinId.trim() : "";
    const pending = pendingSwitches.get(pendingId);
    if (!pending) {
      if (data.pendingMigration && (!pendingId || data.pendingMigration.pendingJoinId === pendingId)) {
        // Desktop is already connected to the remote server; closing/deferring the modal must NOT disconnect
        // or drop the staged local snapshot. Keep it persisted until the user chooses a strategy.
        return { canceled: false, deferred: true, alreadyConnected: true };
      }
      return { canceled: true };
    }
    pendingSwitches.delete(pendingId);
    if (pending.authKind === "join" && pending.deviceId && pending.clientToken) {
      await request(
        pending.url,
        `/api/v1/devices/${encodeURIComponent(pending.deviceId)}/revoke`,
        {},
        pending.clientToken,
      ).catch(() => undefined);
    }
    return { canceled: true };
  }
  async function vaultSyncStatus() {
    try {
      if (typeof hasManager === "function" && !hasManager()) return lastVaultSyncState;
      const mgr = await getManager();
      if (typeof mgr?.vaultSyncStatus === "function") {
        lastVaultSyncState = mgr.vaultSyncStatus();
      }
    } catch { /* ignore */ }
    return lastVaultSyncState;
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
      if (disposed) {
        return {
          mode: data.mode,
          agents: cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [],
          agentsScanning: false,
          agentsScannedAt: agentsScannedAt || null,
          sshKeys: [],
          sshHosts: [],
        };
      }
      load();
      await startGateway();
      if (disposed) {
        return {
          mode: data.mode,
          agents: cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [],
          agentsScanning: false,
          agentsScannedAt: agentsScannedAt || null,
          sshKeys: [],
          sshHosts: [],
        };
      }
      if (data.mode === "local") await local();
      else if (data.mode === "remote") {
        if (hasLegacyDshIds(data.agentIds)) {
          data.agentIds = stripBuiltinDsh(data.agentIds);
          save();
        }
        target = data.target;
        managerEnv.AA_HUB_URL = wsUrl(target);
        if (data.device) {
          if (!adaptersRestored) await restoreAdapters();
          if (disposed) {
            return {
              mode: data.mode,
              agents: cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [],
              agentsScanning: false,
              agentsScannedAt: agentsScannedAt || null,
              sshKeys: [],
              sshHosts: [],
            };
          }
          const manager = await getManager();
          // Start saved SSH relays in parallel with local DeviceNode boot so remote SSH hosts don't wait
          // behind local CLI probing + waitOnline + adoptOfflineHubSshRelays.
          if (!disposed && hasAutoConnectSshRelays()) {
            void getRelayManager().then((rm) => { if (!disposed) return rm.connectAuto(); }).catch(() => undefined);
          }
          await manager.start();
          if (disposed) {
            await manager.stop().catch(() => undefined);
            return {
              mode: data.mode,
              agents: cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [],
              agentsScanning: false,
              agentsScannedAt: agentsScannedAt || null,
              sshKeys: [],
              sshHosts: [],
            };
          }
          // Let the device register before the page's first /agents fetch, otherwise the UI paints "本机离线" for
          // up to one poll interval even though the node is still connecting. Bounded so a real outage still loads.
          let onlineWaitTimer;
          try {
            await Promise.race([
              waitOnline(manager),
              new Promise((resolve) => {
                onlineWaitTimer = setTimeout(resolve, 4000);
                onlineWaitTimer.unref?.();
              }),
            ]).catch(() => undefined);
          } finally {
            clearTimeout(onlineWaitTimer);
          }
          if (!disposed) {
            void adoptOfflineHubSshRelays()
              .catch(() => undefined)
              .then(() => {
                if (!disposed && hasAutoConnectSshRelays()) {
                  return getRelayManager().then((rm) => { if (!disposed) return rm.connectAuto(); });
                }
              })
              .catch(() => undefined);
          }
        }
        if (!disposed && data.model?.url && data.model?.model && data.clientToken) {
          void getChiefModelStatus()
            .then((st) => {
              if (!disposed && st?.ok && st.configured === false) return syncModelToServer();
            })
            .catch(() => undefined);
        }
      }
      if (!disposed && data.clientToken && origin) {
        const nextHubJson = JSON.stringify(hub());
        if (data.browser?.["aa.hub"] !== nextHubJson) {
          data.browser = { ...data.browser, "aa.hub": nextHubJson };
          save();
          notifySecretsChanged();
        }
      }
      const cacheFresh = cachedAgents !== null && scanTtlMs > 0 && (Date.now() - agentsScannedAt < scanTtlMs);
      if (!cacheFresh && !disposed) {
        void startAgentScan({ force: false }).catch(() => undefined);
      }
      const agents = cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [];
      const agentsScanning = Boolean(agentsScanTask);
      const personalServer = buildPersonalServerStatus();
      const resolvedServerUrl =
        data.mode === "local" && personalServer.active && personalServer.publicUrl
          ? personalServer.publicUrl
          : data.target;
      return {
        mode: data.mode,
        ...(resolvedServerUrl ? { serverUrl: resolvedServerUrl } : {}),
        ...(data.device?.deviceId ? { deviceId: data.device.deviceId } : {}),
        personalServer,
        agents,
        agentsScanning,
        agentsScannedAt: agentsScannedAt || null,
        sshKeys: listSshKeys(),
        sshHosts: listSshHosts(),
        ...(data.managedServer ? { managedServer: data.managedServer } : {}),
        ...(data.mode === "remote" && data.pendingMigration ? { pendingMigration: toPublicPendingMigration(data.pendingMigration) } : {}),
        ...(data.clientToken ? { hub: hub() } : {}),
        model: data.model
          ? {
              protocol: data.model.protocol,
              ...(data.model.wireApi ? { wireApi: data.model.wireApi } : {}),
              url: data.model.url,
              model: data.model.model,
              models: Array.isArray(data.model.models) && data.model.models.length ? data.model.models : [data.model.model],
              ...(data.model.modelCapabilities !== undefined
                ? { modelCapabilities: normalizeModelCapabilities(data.model.modelCapabilities) }
                : {}),
              configured: true,
            }
          : undefined,
      };
    })().finally(() => {
      statusTask = undefined;
    });
    return statusTask;
  }
  function cloneAgentsWithSelection(list) {
    const selectedIds = new Set(Array.isArray(data.agentIds) ? data.agentIds : []);
    return list.map((a) => ({
      ...a,
      ...("selected" in a ? { selected: selectedIds.has(a.id) } : {}),
    }));
  }
  function invalidateAgentScanCache() {
    agentsScannedAt = 0;
    agentsScanEpoch += 1;
    if (agentsScanAbort) {
      try { agentsScanAbort.abort(); } catch { /* ignore */ }
      agentsScanAbort = null;
    }
    agentsScanTask = null;
    agentsScanTaskForce = false;
    claudeAuthCache.clear();
  }
  async function runRawAgentScan({ force = false, signal } = {}) {
    if (typeof scanAgentsImpl === "function") {
      return await scanAgentsImpl({ force, signal });
    }
    const mod = await loadNodePackage(
      nodeDist(process.resourcesPath, app.isPackaged),
    );
    if (signal?.aborted || disposed) return [];
    if (force) {
      try { mod.clearCliVersionCaches?.(); } catch { /* ignore */ }
      try { mod.clearAgentProfilesCache?.(); } catch { /* ignore */ }
    }
    if (typeof mod.refreshSearchDirs === "function") {
      await mod.refreshSearchDirs(force ? { force: true } : undefined).catch(() => undefined);
    }
    if (signal?.aborted || disposed) return [];
    const customSpecs = safeCustomAcpSpecs(mod);
    const agentProfiles = safeAgentProfiles(mod);
    const cli = await Promise.all(
      ["claude", "codex"].map(async (id) => {
        const cliSpec = getStructuredCliSpecSafe(mod, id);
        const profile = typeof mod.resolveStructuredProfile === 'function'
          ? mod.resolveStructuredProfile(id, agentProfiles)
          : undefined;
        const displayName = profile?.name || cliSpec?.name || (id === "claude" ? "Claude Code" : "Codex");
        const cmdCandidates = Array.isArray(profile?.commands) && profile.commands.length > 0
          ? profile.commands
          : [profile?.command || id];
        const profilePath = profile?.env?.PATH ?? profile?.env?.Path;
        const baseInstallHint = profile?.installHint ?? cliSpec?.installHint;
        let bin;
        for (const cand of cmdCandidates) {
          bin = cand === id && !profilePath
            ? installedAgent(mod, id)
            : mod.findExecutable(cand, profilePath, localSearchDirs(mod));
          if (bin) break;
        }
        if (!bin)
          return {
            id,
            name: displayName,
            installed: false,
            probeStatus: "missing",
            ...(baseInstallHint ? { upgradeHint: String(baseInstallHint).slice(0, 300), installHint: String(baseInstallHint).slice(0, 500) } : {}),
            ...(profile?.loginHint ? { loginHint: profile.loginHint } : {}),
            ...(profile?.loginCommand ? { loginCommand: profile.loginCommand } : {}),
            ...(profile?.resumeCommand ? { resumeCommand: profile.resumeCommand } : {}),
          };
        const baseParser = compileVersionPatternDesktop(mod, profile?.versionPattern);
        const p = typeof mod.probeCliVersion === 'function'
          ? await mod.probeCliVersion({
              agentId: id,
              executable: bin,
              ...(profile?.versionArgs ? { versionArgs: profile.versionArgs } : {}),
              ...(baseParser ? { customParser: baseParser } : {}),
              ...(profile?.env ? { env: profile.env } : {}),
            }).then((r) => ({
              ok: Boolean(r?.ok),
              version: r?.parsedVersion || r?.rawVersion,
              rawOutput: r?.rawOutput,
              status: r?.status || (r?.ok ? "ok" : "missing"),
              exitCode: r?.exitCode,
            })).catch(() => ({ ok: false, status: "missing" }))
          : await mod.probeVersion(bin).then((r) => ({
              ok: Boolean(r?.ok),
              version: (baseParser && r?.rawOutput ? baseParser(r.rawOutput) : undefined) || (baseParser && r?.version ? baseParser(r.version) : undefined) || r?.version,
              rawOutput: r?.rawOutput,
              status: r?.status || (r?.ok ? "ok" : "missing"),
              exitCode: r?.exitCode,
            })).catch(() => ({ ok: false, status: "missing" }));
        if (signal?.aborted || disposed) {
          return {
            id,
            name: displayName,
            installed: false,
            probeStatus: "unprobed",
          };
        }
        const launcher = bin;
        let versionStr = p.ok && p.version ? String(p.version).slice(0, 200) : undefined;
        const versionedProfile = versionStr && typeof mod.resolveStructuredProfile === 'function'
          ? (mod.resolveStructuredProfile(id, agentProfiles, versionStr) ?? profile)
          : profile;
        const effParser = compileVersionPatternDesktop(mod, versionedProfile?.versionPattern) ?? baseParser;
        if (p.ok && effParser && effParser !== baseParser && p.rawOutput) {
          const reparsed = effParser(p.rawOutput);
          if (reparsed) versionStr = String(reparsed).slice(0, 200);
        }
        const effectiveProfileEnv = versionedProfile?.env ?? profile?.env;
        const profileClaudeConfigDir = id === 'claude' ? (effectiveProfileEnv?.CLAUDE_CONFIG_DIR?.trim() || undefined) : undefined;
        const profileCodexHome = id === 'codex' ? (effectiveProfileEnv?.CODEX_HOME?.trim() || undefined) : undefined;
        const native = data.nativeAgents?.[id] ?? (
          id === 'codex'
            ? nativeAgentConfig(app.getPath('home'), id, { codexHome: profileCodexHome || codexRealHome(launcher) })
            : claudeNativeAgentConfig(app.getPath('home'), profileClaudeConfigDir)
        );
        const compatible = data.model && ((id === 'claude' && data.model.protocol === 'anthropic') || (id === 'codex' && data.model.protocol === 'openai'));
        const declaredAuth = p.ok
          ? await probeStructuredProfileAuthDesktop(mod, versionedProfile, bin, {
              HOME: app.getPath('home'),
              ...(effectiveProfileEnv ?? {}),
            })
          : undefined;
        // The user's real CLI may already be signed in with its own OAuth login (e.g. Claude Code desktop / `claude auth login`).
        const userSignedIn = declaredAuth !== undefined
          ? declaredAuth === 'yes'
          : (id === 'claude'
              ? await claudeLoggedIn(bin, mod, { force, signal, claudeConfigDir: profileClaudeConfigDir, env: effectiveProfileEnv })
              : false);
        const effInstallHint = versionedProfile?.installHint ?? baseInstallHint;
        const baseMinVersions = Array.isArray(cliSpec?.minimumVersions) && cliSpec.minimumVersions.length > 0
          ? [...cliSpec.minimumVersions]
          : (id === 'codex' && mod.CODEX_MINIMUM_VERSION ? [mod.CODEX_MINIMUM_VERSION] : undefined);
        const minPolicy = resolveStructuredMinimumPolicyDesktop(mod, versionedProfile, baseMinVersions);
        const hasProfileMinOverride = Boolean(
          versionedProfile?.minimumVersion
          || (Array.isArray(versionedProfile?.minimumVersions) && versionedProfile.minimumVersions.length > 0),
        );
        const outdatedBelow = !hasProfileMinOverride ? cliSpec?.outdatedBelow : undefined;
        const compat = p.ok && typeof mod.evaluateCliVersionCompat === 'function'
          ? mod.evaluateCliVersionCompat(versionStr, {
              agentId: id,
              agentName: displayName,
              command: bin,
              ...(effParser ? { customParser: effParser } : {}),
              minimumVersions: minPolicy ? [...minPolicy] : undefined,
              ...(outdatedBelow ? { outdatedBelow } : {}),
              ignoreMinimumVersion: versionedProfile?.ignoreMinimumVersion,
              ...(effInstallHint ? { installHint: effInstallHint } : {}),
            })
          : undefined;
        const rawUpgradeHint = p.ok
          ? (compat?.upgradeHint || (compat?.status === 'outdated' || compat?.status === 'too_old' ? effInstallHint : undefined))
          : effInstallHint;
        const upgradeHint = rawUpgradeHint ? String(rawUpgradeHint).slice(0, 300) : undefined;
        const probeStatus = p.status || (p.ok ? "ok" : "missing");
        const probeDiags = !p.ok ? buildDesktopProbeFailureDiagnostics(displayName, probeStatus, p.exitCode) : undefined;
        const readiness = !p.ok
          ? 'unavailable'
          : declaredAuth !== undefined
            ? (declaredAuth === 'no' ? 'needs_login' : 'ready')
            : (native.ready || compatible || userSignedIn || (id === 'codex' && isUserLauncher(launcher)) ? 'ready' : 'needs_login');
        const signedInField = declaredAuth !== undefined
          ? (declaredAuth !== 'unknown' ? { signedIn: declaredAuth } : {})
          : (userSignedIn ? { signedIn: 'yes' } : {});
        return {
          id,
          name: displayName,
          installed: p.ok,
          path: bin,
          probeStatus,
          selected: (data.agentIds ?? []).includes(id),
          // A user launcher (wrapper) manages its own auth: the platform must not demand a login it cannot see.
          readiness,
          configured: readiness === 'ready',
          ...signedInField,
          ...(versionStr ? { version: versionStr } : {}),
          ...(compat ? { compatStatus: compat.status } : {}),
          ...(compat?.minimumVersion ? { minimumVersion: String(compat.minimumVersion).slice(0, 100) } : {}),
          ...(compat?.warning ? { compatWarning: String(compat.warning).slice(0, 500) } : {}),
          ...(upgradeHint ? { upgradeHint } : {}),
          ...(probeDiags ? { diagnostics: probeDiags } : {}),
          ...(effInstallHint ? { installHint: String(effInstallHint).slice(0, 500) } : {}),
          ...(versionedProfile?.loginHint ? { loginHint: versionedProfile.loginHint } : {}),
          ...(versionedProfile?.loginCommand ? { loginCommand: versionedProfile.loginCommand } : {}),
          ...(versionedProfile?.resumeCommand ? { resumeCommand: versionedProfile.resumeCommand } : {}),
          ...(!p.ok ? { error: "E_AGENT_UNAVAILABLE" } : {}),
        };
      }),
    );
    if (signal?.aborted || disposed) return [];
    const extraStructuredProfiles = typeof mod.listCustomStructuredProfiles === 'function'
      ? mod.listCustomStructuredProfiles(agentProfiles)
      : [];
    const extraStructuredCards = await Promise.all(
      extraStructuredProfiles.map(async (sp) => {
        const baseSpec = getStructuredCliSpecSafe(mod, sp.baseRuntime);
        const baseInstallHint = sp.installHint ?? baseSpec?.installHint;
        const cmdCandidates = Array.isArray(sp.commands) && sp.commands.length > 0
          ? sp.commands
          : [sp.command || sp.baseRuntime];
        const profilePath = sp.env?.PATH ?? sp.env?.Path;
        let bin;
        let matchedCmd = cmdCandidates[0] || sp.baseRuntime;
        for (const cand of cmdCandidates) {
          const hit = mod.findExecutable(cand, profilePath, localSearchDirs(mod));
          if (hit) {
            bin = hit;
            matchedCmd = cand;
            break;
          }
        }
        if (!bin) {
          return {
            id: sp.id,
            name: sp.name || sp.id,
            command: matchedCmd,
            installed: false,
            probeStatus: "missing",
            ...(baseInstallHint ? { upgradeHint: String(baseInstallHint).slice(0, 300), installHint: String(baseInstallHint).slice(0, 500) } : {}),
            custom: true,
            extends: sp.baseRuntime,
            selected: (data.agentIds ?? []).includes(sp.id),
            readiness: 'unavailable',
            configured: false,
          };
        }
        const baseParser = compileVersionPatternDesktop(mod, sp.versionPattern);
        const p = typeof mod.probeCliVersion === 'function'
          ? await mod.probeCliVersion({
              agentId: sp.baseRuntime,
              executable: bin,
              ...(sp.versionArgs ? { versionArgs: sp.versionArgs } : {}),
              ...(baseParser ? { customParser: baseParser } : {}),
              ...(sp.env ? { env: sp.env } : {}),
            }).then((r) => ({
              ok: Boolean(r?.ok),
              version: r?.parsedVersion || r?.rawVersion,
              rawOutput: r?.rawOutput,
              status: r?.status || (r?.ok ? "ok" : "missing"),
              exitCode: r?.exitCode,
            })).catch(() => ({ ok: false, status: "missing" }))
          : await mod.probeVersion(bin).then((r) => ({
              ok: Boolean(r?.ok),
              version: (baseParser && r?.rawOutput ? baseParser(r.rawOutput) : undefined) || (baseParser && r?.version ? baseParser(r.version) : undefined) || r?.version,
              rawOutput: r?.rawOutput,
              status: r?.status || (r?.ok ? "ok" : "missing"),
              exitCode: r?.exitCode,
            })).catch(() => ({ ok: false, status: "missing" }));
        let versionStr = p.ok && p.version ? String(p.version).slice(0, 200) : undefined;
        const resolved = versionStr && typeof mod.resolveStructuredProfile === 'function'
          ? (mod.resolveStructuredProfile(sp.id, agentProfiles, versionStr) ?? sp)
          : sp;
        const effParser = compileVersionPatternDesktop(mod, resolved.versionPattern) ?? baseParser;
        if (p.ok && effParser && effParser !== baseParser && p.rawOutput) {
          const reparsed = effParser(p.rawOutput);
          if (reparsed) versionStr = String(reparsed).slice(0, 200);
        }
        const effInstallHint = resolved.installHint ?? baseInstallHint;
        const baseMinVersions = Array.isArray(baseSpec?.minimumVersions) && baseSpec.minimumVersions.length > 0
          ? [...baseSpec.minimumVersions]
          : (sp.baseRuntime === 'codex' && mod.CODEX_MINIMUM_VERSION ? [mod.CODEX_MINIMUM_VERSION] : undefined);
        const minPolicy = resolveStructuredMinimumPolicyDesktop(mod, resolved, baseMinVersions);
        const hasProfileMinOverride = Boolean(
          resolved.minimumVersion
          || (Array.isArray(resolved.minimumVersions) && resolved.minimumVersions.length > 0),
        );
        const outdatedBelow = !hasProfileMinOverride ? baseSpec?.outdatedBelow : undefined;
        const compat = p.ok && typeof mod.evaluateCliVersionCompat === 'function'
          ? mod.evaluateCliVersionCompat(versionStr, {
              agentId: sp.baseRuntime,
              agentName: resolved.name || sp.id,
              command: bin,
              ...(effParser ? { customParser: effParser } : {}),
              minimumVersions: minPolicy ? [...minPolicy] : undefined,
              ...(outdatedBelow ? { outdatedBelow } : {}),
              ignoreMinimumVersion: resolved.ignoreMinimumVersion,
              ...(effInstallHint ? { installHint: effInstallHint } : {}),
            })
          : undefined;
        const declaredAuth = p.ok
          ? await probeStructuredProfileAuthDesktop(mod, resolved, bin, {
              HOME: app.getPath('home'),
              ...(resolved.env ?? {}),
            })
          : undefined;
        const rawUpgradeHint = p.ok
          ? (compat?.upgradeHint || (compat?.status === 'outdated' || compat?.status === 'too_old' ? effInstallHint : undefined))
          : effInstallHint;
        const upgradeHint = rawUpgradeHint ? String(rawUpgradeHint).slice(0, 300) : undefined;
        const probeStatus = p.status || (p.ok ? "ok" : "missing");
        const probeDiags = !p.ok ? buildDesktopProbeFailureDiagnostics(resolved.name || sp.id, probeStatus, p.exitCode) : undefined;
        const readiness = !p.ok ? 'unavailable' : declaredAuth === 'no' ? 'needs_login' : 'ready';
        return {
          id: sp.id,
          name: resolved.name || sp.id,
          command: matchedCmd,
          installed: Boolean(p.ok),
          path: bin,
          probeStatus,
          custom: true,
          extends: sp.baseRuntime,
          selected: (data.agentIds ?? []).includes(sp.id),
          readiness,
          configured: readiness === 'ready',
          ...(p.ok && declaredAuth && declaredAuth !== 'unknown' ? { signedIn: declaredAuth } : {}),
          ...(resolved.loginHint ? { loginHint: resolved.loginHint } : {}),
          ...(resolved.loginCommand ? { loginCommand: resolved.loginCommand } : {}),
          ...(resolved.resumeCommand ? { resumeCommand: resolved.resumeCommand } : {}),
          ...(versionStr ? { version: versionStr } : {}),
          ...(compat ? { compatStatus: compat.status } : {}),
          ...(compat?.minimumVersion ? { minimumVersion: String(compat.minimumVersion).slice(0, 100) } : {}),
          ...(compat?.warning ? { compatWarning: String(compat.warning).slice(0, 500) } : {}),
          ...(upgradeHint ? { upgradeHint } : {}),
          ...(probeDiags ? { diagnostics: probeDiags } : {}),
          ...(effInstallHint ? { installHint: String(effInstallHint).slice(0, 500) } : {}),
          ...(!p.ok ? { error: "E_AGENT_UNAVAILABLE" } : {}),
        };
      }),
    );
    const acpList = typeof mod.scanInstalledAcpAgents === 'function'
      ? await mod.scanInstalledAcpAgents({
          homeDir: app.getPath('home'),
          includeMissing: true,
          customSpecs,
          profiles: agentProfiles,
        })
      : [];
    const acpCards = acpList.map((a) => {
      const probeStatus = a.probeStatus || (a.installed ? "ok" : "missing");
      const rawUpgradeHint = a.installed
        ? (a.compatStatus === 'outdated' || a.compatStatus === 'too_old' ? (a.upgradeHint || a.installHint) : undefined)
        : (a.upgradeHint || a.installHint);
      const upgradeHint = rawUpgradeHint ? String(rawUpgradeHint).slice(0, 300) : undefined;
      const acpDiags = Array.isArray(a.diagnostics) && a.diagnostics.length > 0
        ? sanitizeDesktopDiagnostics(a.diagnostics)
        : (!a.installed && a.path && probeStatus !== "missing" && probeStatus !== "ok"
            ? buildDesktopProbeFailureDiagnostics(a.name || a.id, probeStatus)
            : undefined);
      return {
        id: a.id,
        name: a.name,
        command: a.command,
        ...(Array.isArray(a.args) ? { args: a.args } : {}),
        installed: a.installed,
        ...(a.path ? { path: a.path } : {}),
        probeStatus,
        selected: (data.agentIds ?? []).includes(a.id),
        readiness: !a.installed ? 'unavailable' : a.signedIn === 'no' ? 'needs_login' : 'ready',
        configured: a.installed && a.signedIn !== 'no',
        ...(a.signedIn && a.signedIn !== 'unknown' ? { signedIn: a.signedIn } : {}),
        transport: 'acp',
        ...(a.custom ? { custom: true } : {}),
        ...(a.extends ? { extends: a.extends } : {}),
        ...(a.loginHint ? { loginHint: a.loginHint } : {}),
        ...(a.loginCommand ? { loginCommand: a.loginCommand } : {}),
        ...(a.resumeCommand ? { resumeCommand: a.resumeCommand } : {}),
        ...(a.installHint ? { installHint: String(a.installHint).slice(0, 500) } : {}),
        ...(upgradeHint ? { upgradeHint } : {}),
        ...(acpDiags ? { diagnostics: acpDiags } : {}),
        ...(a.interop ? { interop: a.interop } : {}),
        ...(a.version ? { version: String(a.version).slice(0, 200) } : {}),
        ...(a.compatStatus ? { compatStatus: a.compatStatus } : {}),
        ...(a.minimumVersion ? { minimumVersion: String(a.minimumVersion).slice(0, 100) } : {}),
        ...(a.compatWarning ? { compatWarning: String(a.compatWarning).slice(0, 500) } : {}),
      };
    });
    // Bundled DSH is AnywhereAI's built-in Super Agent runtime (auto-hosted on the remote server as
    // `anywhereai-chief`, or automatically enabled as `Anywhere` in Local Edition) — never expose it
    // as a selectable local CLI/device agent.
    return [
      ...cli,
      ...extraStructuredCards,
      ...acpCards,
    ].map(clampScannedAgentCard).slice(0, 120);
  }
  function startAgentScan({ force = false } = {}) {
    if (disposed) {
      return Promise.resolve(cachedAgents ? cloneAgentsWithSelection(cachedAgents) : []);
    }
    const now = Date.now();
    if (!force && cachedAgents !== null && scanTtlMs > 0 && now - agentsScannedAt < scanTtlMs) {
      return Promise.resolve(cloneAgentsWithSelection(cachedAgents));
    }
    if (agentsScanTask && agentsScanTaskEpoch === agentsScanEpoch) {
      if (!force || agentsScanTaskForce) {
        return agentsScanTask;
      }
      // Explicit force scan must NOT coalesce onto an in-flight passive scan!
      invalidateAgentScanCache();
    }
    const epoch = agentsScanEpoch;
    const ac = new AbortController();
    agentsScanAbort = ac;
    const task = (async () => {
      try {
        const fresh = await runRawAgentScan({ force, signal: ac.signal });
        if (disposed) {
          return cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [];
        }
        if (ac.signal.aborted) {
          if (agentsScanTask && agentsScanTask !== task) {
            return await agentsScanTask;
          }
          return cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [];
        }
        const snapshot = Array.isArray(fresh) ? fresh : [];
        if (epoch === agentsScanEpoch) {
          cachedAgents = snapshot;
          agentsScannedAt = Date.now();
          const view = cloneAgentsWithSelection(snapshot);
          try {
            onAgentsUpdated?.({
              agents: view,
              scannedAt: agentsScannedAt,
              scanning: false,
            });
          } catch { /* best effort IPC push */ }
          return view;
        }
        return cloneAgentsWithSelection(snapshot);
      } finally {
        if (agentsScanTask === task) {
          agentsScanTask = null;
          agentsScanTaskForce = false;
        }
        if (agentsScanAbort === ac) {
          agentsScanAbort = null;
        }
      }
    })();
    agentsScanTask = task;
    agentsScanTaskEpoch = epoch;
    agentsScanTaskForce = force;
    return task;
  }
  async function scanAgents(input) {
    load();
    const force = input === true || Boolean(input && typeof input === "object" && input.force === true);
    return startAgentScan({ force });
  }
  function safeCustomAcpSpecs(mod) {
    const raw = Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [];
    if (raw.length === 0) return [];
    const dirs = localSearchDirs(mod);
    return raw.filter((c) => c && !isBuiltinDshAgentId(c.id) && !isBuiltinDshCommand(c.command, mod, dirs));
  }
  function safeAgentProfiles(mod) {
    if (typeof mod.loadAgentProfilesFile !== "function") return [];
    const home = app.getPath("home");
    let aaHomeDir;
    try {
      const loc = typeof mod.readLocations === "function" ? mod.readLocations(dir) : undefined;
      if (loc && typeof loc.home === "string" && loc.home.trim()) aaHomeDir = loc.home.trim();
    } catch { /* fallback to default ~/.anywhereai */ }
    const loaded = mod.loadAgentProfilesFile({
      homeDir: home,
      ...(aaHomeDir ? { aaHomeDir } : {}),
      ...(mod.KNOWN_PROFILE_BASE_IDS ? { knownBaseIds: mod.KNOWN_PROFILE_BASE_IDS } : {}),
      onWarn: (msg) => {
        console.warn(`[setup] agent-profiles.json warning: ${msg}`);
      },
    });
    const dirs = localSearchDirs(mod);
    return loaded.filter((p) => p && !isBuiltinDshAgentId(p.id) && (!p.command || !isBuiltinDshCommand(p.command, mod, dirs)));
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
  /** Is the user's real Claude Code CLI signed in? Cached briefly: scanAgents refreshes on TTL or explicit force. */
  const claudeAuthCache = new Map();
  function hasClaudeLocalCredentials(homeDir, { claudeConfigDir, env, isolated = false } = {}) {
    // Only trust explicit profile/managed env overrides (NEVER ambient process.env API/OAuth keys,
    // which cleanEnv() strips at runtime).
    if (hasExplicitClaudeAuthEnvDesktop(env)) {
      return true;
    }
    const cfgDir = (typeof claudeConfigDir === "string" && claudeConfigDir.trim())
      || (readEnvKeyCaseAwareDesktop(env, "CLAUDE_CONFIG_DIR")?.trim())
      || (!isolated && readEnvKeyCaseAwareDesktop(process.env, "CLAUDE_CONFIG_DIR")?.trim())
      || path.join(homeDir, ".claude");
    for (const cand of [path.join(cfgDir, ".credentials.json"), path.join(cfgDir, "credentials.json")]) {
      try {
        if (fs.existsSync(cand) && fs.readFileSync(cand, "utf8").trim().length > 2) return true;
      } catch { /* ignore */ }
    }
    return false;
  }
  function claudeLoggedIn(bin, mod, { force = false, signal, claudeConfigDir, env, isolated = false } = {}) {
    if (!bin || signal?.aborted || disposed) return Promise.resolve(false);
    // Explicit API/OAuth credentials passed in `env` authenticate immediately without touching
    // `claudeAuthCache` so they can never poison the unauthenticated default CLI cache entry.
    if (hasExplicitClaudeAuthEnvDesktop(env)) {
      return Promise.resolve(true);
    }
    const effectiveCfgDir = (typeof claudeConfigDir === "string" && claudeConfigDir.trim())
      || (readEnvKeyCaseAwareDesktop(env, "CLAUDE_CONFIG_DIR")?.trim())
      || (!isolated && readEnvKeyCaseAwareDesktop(process.env, "CLAUDE_CONFIG_DIR")?.trim())
      || "";
    const cacheKey = `${bin}\0${effectiveCfgDir}\0${isolated ? "1" : "0"}`;
    const cached = claudeAuthCache.get(cacheKey);
    if (!force && cached && Date.now() - cached.at < 60_000) return Promise.resolve(cached.ok);
    if (hasClaudeLocalCredentials(app.getPath("home"), { claudeConfigDir: effectiveCfgDir, env, isolated })) {
      claudeAuthCache.set(cacheKey, { at: Date.now(), ok: true });
      return Promise.resolve(true);
    }
    const dirs = mod ? localSearchDirs(mod, [path.dirname(bin)]) : [path.dirname(bin), ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean)];
    const authEnv = typeof mod?.cleanEnv === "function"
      ? mod.cleanEnv(process.env)
      : { ...process.env };
    // Always strip ambient API/OAuth keys (case-insensitively on Windows) before running `claude auth status`
    // so the probe mirrors runtime cleanEnv() even when mod.cleanEnv is unavailable.
    for (const k of CLAUDE_AUTH_ENV_KEYS) {
      deleteEnvKeyCaseAwareDesktop(authEnv, k);
    }
    if (isolated) {
      deleteEnvKeyCaseAwareDesktop(authEnv, "CLAUDE_CONFIG_DIR");
    }
    if (env && typeof env === "object") {
      for (const [k, v] of Object.entries(env)) {
        if (typeof v === "string") {
          if (process.platform === "win32") deleteEnvKeyCaseAwareDesktop(authEnv, k);
          authEnv[k] = v;
        }
      }
    }
    if (effectiveCfgDir) {
      if (process.platform === "win32") deleteEnvKeyCaseAwareDesktop(authEnv, "CLAUDE_CONFIG_DIR");
      authEnv.CLAUDE_CONFIG_DIR = effectiveCfgDir;
    }
    // Strip CLAUDE_CONFIG_DIR when it points to the default ~/.claude so macOS Keychain lookup succeeds.
    if (typeof mod?.sanitizeClaudeConfigDir === "function") {
      const sanitized = mod.sanitizeClaudeConfigDir(authEnv, app.getPath("home"), process.platform);
      for (const k of Object.keys(authEnv)) {
        if (!(k in sanitized)) delete authEnv[k];
      }
      Object.assign(authEnv, sanitized);
    } else if (authEnv.CLAUDE_CONFIG_DIR) {
      const normCfg = path.resolve(String(authEnv.CLAUDE_CONFIG_DIR)).replace(/[\\/]+$/, "");
      const normDef = path.resolve(path.join(app.getPath("home"), ".claude")).replace(/[\\/]+$/, "");
      if (process.platform === "win32" ? normCfg.toLowerCase() === normDef.toLowerCase() : normCfg === normDef) {
        deleteEnvKeyCaseAwareDesktop(authEnv, "CLAUDE_CONFIG_DIR");
      }
    }
    if (process.platform === "win32") deleteEnvKeyCaseAwareDesktop(authEnv, "PATH");
    authEnv.PATH = [...new Set(dirs)].join(path.delimiter);
    deleteEnvKeyCaseAwareDesktop(authEnv, "ELECTRON_RUN_AS_NODE");
    return new Promise((resolve) => {
      let settled = false;
      let child;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.("abort", onAbort);
        resolve(ok);
      };
      const onAbort = () => {
        try { child?.kill?.("SIGTERM"); } catch { /* ignore */ }
        finish(false);
      };
      if (signal?.aborted || disposed) { finish(false); return; }
      signal?.addEventListener?.("abort", onAbort, { once: true });
      try {
        const launch = mod && typeof mod.resolveSpawnLaunch === "function"
          ? mod.resolveSpawnLaunch(bin, ["auth", "status", "--json"], {
              ...(typeof mod.findExecutable === "function"
                ? { find: (n) => mod.findExecutable(n, authEnv.PATH) }
                : {}),
            })
          : { file: bin, args: ["auth", "status", "--json"] };
        const execEnv = launch.env && Object.keys(launch.env).length > 0
          ? { ...authEnv, ...launch.env }
          : authEnv;
        child = require("node:child_process").execFile(launch.file, launch.args, { encoding: "utf8", timeout: 8_000, env: execEnv, windowsHide: true, ...(launch.options ?? {}) }, (error, stdout, stderr) => {
          const text = `${String(stdout ?? "")}\n${String(stderr ?? "")}`.trim();
          const timedOut = Boolean(error && (error.killed || error.signal === "SIGTERM" || error.code === "ETIMEDOUT"));
          let ok = false;
          let definitive = false;
          try {
            const parsed = JSON.parse(String(stdout ?? ""));
            if (parsed && typeof parsed === "object") {
              if (parsed.loggedIn === true || parsed.authenticated === true) { ok = true; definitive = true; }
              else if (parsed.loggedIn === false || parsed.authenticated === false) { ok = false; definitive = true; }
            }
          } catch {
            if (!error && /"loggedIn"\s*:\s*true|\blogged\s+in\b/i.test(text)) { ok = true; definitive = true; }
            else if (/\bnot\s+logged\s+in\b|"loggedIn"\s*:\s*false/i.test(text)) { ok = false; definitive = true; }
          }
          // Only cache definitive auth probe outcomes; never poison cache for 60s on cold-start timeouts.
          if (!signal?.aborted && !disposed && !timedOut && (ok || definitive)) {
            claudeAuthCache.set(cacheKey, { at: Date.now(), ok });
          }
          finish(ok);
        });
      } catch { finish(false) }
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
    if (fs.existsSync(path.join(home, ".codex-gw", "config.toml")) || fs.existsSync(path.join(home, ".codex-gw", "sessions"))) return path.join(home, ".codex-gw");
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
    const allowInsecureHttp = i.allowInsecureHttp === true;
    const cleaned = normalizeGatewayBaseUrl(i.url, i.protocol);
    const url = validateUrl(cleaned, { allowInsecureHttp });
    load();
    const rawKey = typeof i.key === "string" ? i.key.trim() : "";
    const key = rawKey || (data.model && sameGatewayUrl(data.model.url, url, i.protocol) && data.model.key ? data.model.key : "");
    if (!key || key.length < 8 || key.length > 1000) throw new Error("E_MODEL_AUTH");
    const res = await listGatewayModels({
      protocol: i.protocol,
      url,
      key,
    });
    return { models: res.models, source: res.source };
  }
  async function syncDigestGateway() {
    load();
    const base = target || data.target;
    const token = hubAuthToken();
    if (!base || !token || !data.model?.url || !data.model?.protocol) return;
    const normalizedBaseUrl = normalizeGatewayBaseUrl(data.model.url, data.model.protocol) || data.model.url;
    try {
      await request(
        base,
        "/api/v1/digest/settings/gateway-sync",
        {
          protocol: data.model.protocol,
          baseUrl: normalizedBaseUrl,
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
    const normalizedBaseUrl = normalizeGatewayBaseUrl(data.model.url, data.model.protocol) || data.model.url;
    const wireApi = data.model.wireApi || (data.model.protocol === "anthropic" ? "anthropic-messages" : (/^https:\/\/api\.openai\.com(\/|$)/i.test(normalizedBaseUrl) ? "openai-responses" : "openai-completions"));
    const hasCapabilitiesField = data.model.modelCapabilities !== undefined;
    const modelCapabilities = hasCapabilitiesField ? normalizeModelCapabilities(data.model.modelCapabilities) : undefined;
    const basePayload = {
      protocol: data.model.protocol,
      wireApi,
      baseUrl: normalizedBaseUrl,
      ...(data.model.key ? { apiKey: data.model.key } : {}),
      primaryModel: data.model.model,
      ...(Array.isArray(data.model.models) ? { models: data.model.models } : {}),
    };
    const sendChiefModelPut = async (payload) => {
      const r = await fetch(base + "/api/v1/server/chief-model", {
        method: "PUT",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
        redirect: "error",
      });
      const body = await r.json().catch(() => null);
      return { r, body };
    };
    let chiefResult = null;
    let syncError = null;
    let httpStatus = 0;
    try {
      let { r, body } = await sendChiefModelPut(
        hasCapabilitiesField ? { ...basePayload, modelCapabilities } : basePayload,
      );
      // Backward compatibility: older Core servers with strict ChiefModelConfigBody reject unknown `modelCapabilities`.
      if (!r.ok && r.status === 400 && hasCapabilitiesField && JSON.stringify(body || "").includes("modelCapabilities")) {
        ({ r, body } = await sendChiefModelPut(basePayload));
      }
      httpStatus = r.status;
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
    const allowInsecureHttp = i?.allowInsecureHttp === true;
    const rawKey = typeof i?.key === "string" ? i.key.trim() : "";
    const url = i ? validateUrl(normalizeGatewayBaseUrl(i.url, i.protocol), { allowInsecureHttp }) : "";
    const effectiveKey = rawKey || (data.model && sameGatewayUrl(data.model.url, url, i.protocol) && data.model.key ? data.model.key : "");
    const rawModels = Array.isArray(i?.models)
      ? [...new Set(i.models.map((m) => (typeof m === "string" ? m.trim() : "")).filter((m) => m && m.length <= 200))]
      : [];
    const primaryModel = (typeof i?.model === "string" && i.model.trim()) ? i.model.trim() : (rawModels[0] ?? "");
    if (
      !i ||
      !["anthropic", "openai"].includes(i.protocol) ||
      effectiveKey.length < 8 ||
      effectiveKey.length > 1000 ||
      !primaryModel ||
      primaryModel.length > 200
    )
      throw new Error("E_VALIDATION");
    const models = [primaryModel, ...rawModels.filter((m) => m !== primaryModel)].slice(0, 64);
    const started = Date.now();
    const verified = await verifyGatewayModel({
      protocol: i.protocol,
      url,
      key: effectiveKey,
      model: primaryModel,
    });
    const verifiedWireApi = verified.wireApi;
    const savedUrl = verified.effectiveUrl
      ? validateUrl(normalizeGatewayBaseUrl(verified.effectiveUrl, i.protocol), { allowInsecureHttp })
      : url;

    load();
    const sameExistingGateway = Boolean(data.model && sameGatewayUrl(data.model.url, savedUrl, i.protocol));
    const hasExplicitCaps = i?.modelCapabilities !== undefined;
    const modelCapabilities = hasExplicitCaps
      ? normalizeModelCapabilities(i.modelCapabilities)
      : (sameExistingGateway ? normalizeModelCapabilities(data.model.modelCapabilities, models) : {});
    data.model = {
      protocol: i.protocol,
      wireApi: verifiedWireApi,
      url: savedUrl,
      key: effectiveKey,
      model: primaryModel,
      models,
      ...(hasExplicitCaps || Object.keys(modelCapabilities).length > 0 ? { modelCapabilities } : {}),
    };
    dshSignature = undefined;
    invalidateAgentScanCache();
    if (hasLegacyDshIds(data.agentIds)) {
      data.agentIds = stripBuiltinDsh(data.agentIds);
    }
    save();
    let chiefSync;
    if (!data.mode) {
      if (i?.skipAutoLocal !== true) {
        await startGateway();
        await local();
      }
    } else if (data.mode === "local") {
      const manager = await getManager();
      await stopManager();
      currentAdapters = await adapters();
      if (data.device) {
        await manager.start();
        await waitOnline(manager);
        await replayCachedMcpSync(manager);
      }
      chiefSync = await syncModelToServer();
    } else {
      // Remote mode: always push model config to the 24/7 Server Chief over HTTP first — never block or
      // fail saving Model API just because the local desktop WebSocket link is momentarily offline.
      chiefSync = await syncModelToServer();
      const needsLocalAdapterReload = (data.agentIds ?? []).some((id) => id === "claude" || id === "codex");
      if (needsLocalAdapterReload) {
        const manager = await getManager();
        await stopManager();
        currentAdapters = await adapters();
        if (data.device) {
          await manager.start();
          await Promise.race([waitOnline(manager), new Promise((resolve) => setTimeout(resolve, 4000))]).catch(() => undefined);
          await replayCachedMcpSync(manager);
        }
      }
    }
    return {
      latencyMs: Date.now() - started,
      models,
      ...(hasExplicitCaps || Object.keys(modelCapabilities).length > 0 ? { modelCapabilities } : {}),
      wireApi: verifiedWireApi,
      url: savedUrl,
      ...(chiefSync ? { chiefSync } : {}),
    };
  }
  async function adapters() {
    if (disposed) return [];
    load();
    const wantChief = data.mode === "local" && dshAvailable();
    const wantDsh = wantChief && Boolean(data.model) && Boolean(target);
    const selectedIds = stripBuiltinDsh(data.agentIds);
    if (!wantChief && selectedIds.length === 0) {
      return [];
    }
    for (const id of ["codex", "claude", "dsh"])
      fs.mkdirSync(path.join(dir, "agents", id), { recursive: true, mode: 0o700 });
    const mod = await loadNodePackage(
      nodeDist(process.resourcesPath, app.isPackaged),
    );
    if (disposed) return [];
    if (selectedIds.length > 0 && typeof mod.refreshSearchDirs === "function") {
      await mod.refreshSearchDirs().catch(() => undefined);
    }
    if (disposed) return [];
    const result = [];
    // Built-in Super Agent (DSH): ONLY runs locally inside the desktop node in Local Edition.
    // In Remote Server mode, the server's `anywhereai-chief` already provides the built-in Super Agent;
    // advertising a second local bundled `dsh` as a device CLI agent duplicates the platform agent.
    if (wantDsh) {
      const dsh = await makeDshAdapter();
      if (disposed) {
        await dsh?.dispose?.().catch(() => undefined);
        if (dshAdapter === dsh) dshAdapter = undefined;
        return [];
      }
      result.push({ id: "dsh", name: "Anywhere", kind: "super", model: data.model.model, eagerResume: true, adapter: dsh });
      if (dsh.channel) {
        const ready = await dsh.channel.ready.catch(() => null);
        if (disposed) {
          await dsh?.dispose?.().catch(() => undefined);
          if (dshAdapter === dsh) dshAdapter = undefined;
          return [];
        }
        const providerName = typeof ready?.provider === "string" && ready.provider ? ready.provider : "user-configured";
        dsh.providerName = providerName;
        const bootBots = Array.isArray(dsh.latestRuntimeBots)
          ? dsh.latestRuntimeBots
          : (Array.isArray(ready?.bots) ? ready.bots : []);
        for (const b of bootBots) {
          if (!b?.id || deletedBotIds.has(b.id) || b.name === "Chief" || b.role !== "AnywhereAI Bot") continue;
          const bare = dsh.botHostMod?.bareModel
            ? (dsh.botHostMod.bareModel(providerName, b.model) ?? data.model.model)
            : (b.model || data.model.model);
          result.push(makeLocalServerBotAgent(dsh, { id: b.id, name: b.name || b.id, ...(b.brief ? { role: b.brief } : {}), model: bare }));
        }
        dsh.syncReady = true;
      }
    } else if (wantChief && typeof mod.DraftEmitter === "function") {
      // Local Edition without a configured Model API still activates Chief (`Anywhere`) in standby mode
      // so the Bot sidebar and default chat surface Chief immediately and prompt gateway & model setup.
      result.push({
        id: "dsh",
        name: "Anywhere",
        kind: "super",
        eagerResume: false,
        adapter: makeStandbyChiefAdapter(mod.DraftEmitter),
      });
    }
    const customSpecs = safeCustomAcpSpecs(mod);
    const reloadAgentProfiles = () => safeAgentProfiles(mod);
    const agentProfiles = reloadAgentProfiles();
    for (const id of selectedIds) {
      // Generic ACP dialect agents (22+ built-in dialects, profile overrides/extensions, and custom ACP agents).
      const acpSpec = typeof mod.getAcpAgentSpec === 'function' ? mod.getAcpAgentSpec(id, customSpecs, agentProfiles) : undefined;
      if (acpSpec && typeof mod.createDialectAcpAdapter === 'function') {
        const adapter = mod.createDialectAcpAdapter(id, { customSpecs, profiles: agentProfiles, reloadProfiles: reloadAgentProfiles });
        result.push({ id: acpSpec.id, name: acpSpec.name, adapter });
        continue;
      }
      // Coexisting structured profiles extending `claude` or `codex` (e.g. `claude-canary`, `codex-beta` in agent-profiles.json).
      const cachedVersion = cachedAgents?.find((a) => a.id === id && typeof a.version === 'string' && a.version.trim())?.version?.trim();
      let structuredProfile = typeof mod.resolveStructuredProfile === 'function'
        ? mod.resolveStructuredProfile(id, agentProfiles, cachedVersion)
        : undefined;
      if (structuredProfile && id !== 'claude' && id !== 'codex' && typeof mod.createRegisteredAdapter === 'function') {
        const adapter = mod.createRegisteredAdapter(id, { profiles: agentProfiles, reloadProfiles: reloadAgentProfiles });
        result.push({
          id: structuredProfile.id,
          name: structuredProfile.name || structuredProfile.id,
          adapter,
          ...(structuredProfile.loginHint ? { loginHint: structuredProfile.loginHint } : {}),
        });
        continue;
      }
      // Strict allow-list: never fall through to Codex for stale/unknown/tampered agent IDs.
      if (id !== 'claude' && id !== 'codex') continue;
      const m = data.model;
      const resolveStructuredLauncher = (baseId, profile) => {
        if (profile) {
          const candidates = Array.isArray(profile.commands) && profile.commands.length > 0
            ? profile.commands
            : (profile.command ? [profile.command] : []);
          const profilePath = profile.env?.PATH ?? profile.env?.Path;
          if (candidates.length > 0) {
            for (const cand of candidates) {
              const hit = cand === baseId && !profilePath
                ? installedAgent(mod, baseId)
                : mod.findExecutable(cand, profilePath, localSearchDirs(mod));
              if (hit) return hit;
            }
            // Never return an unresolved candidate string as a fake launcher path.
            return undefined;
          }
        }
        return installedAgent(mod, baseId);
      };
      // If versionRules exist and no cached version was available yet, probe once (cached inside cli-version.ts)
      // so `profileOverriddenEnvKeys(structuredProfile)` only sees env keys from actually matched rules.
      if (
        !cachedVersion
        && structuredProfile
        && Array.isArray(structuredProfile.profile?.versionRules)
        && structuredProfile.profile.versionRules.length > 0
        && typeof mod.probeCliVersion === 'function'
      ) {
        const probeBin = resolveStructuredLauncher(id, structuredProfile);
        if (probeBin) {
          const versionParser = compileVersionPatternDesktop(mod, structuredProfile.versionPattern);
          const probed = await mod.probeCliVersion({
            agentId: id,
            executable: probeBin,
            ...(structuredProfile.versionArgs ? { versionArgs: structuredProfile.versionArgs } : {}),
            ...(versionParser ? { customParser: versionParser } : {}),
            ...(structuredProfile.env ? { env: structuredProfile.env } : {}),
          }).catch(() => undefined);
          const detectedVer = probed?.ok
            ? (probed.parsedVersion || (versionParser ? versionParser(probed.rawOutput || probed.rawVersion || "") : undefined) || probed.rawVersion)
            : undefined;
          if (detectedVer) {
            structuredProfile = mod.resolveStructuredProfile(id, agentProfiles, detectedVer) ?? structuredProfile;
          }
        }
      }
      const hasVersionRuleCommand = Boolean(
        structuredProfile?.profile?.versionRules?.some((r) => Boolean(r?.command || (Array.isArray(r?.commands) && r.commands.length > 0))),
      );
      // Codex runs the user's own entrypoint verbatim (no copied CODEX_HOME, no -c overrides): the real CLI decides gateway,
      // model, model catalogue, auth and even its tunnel. Also use the user's real CODEX_HOME when a vendor Codex Desktop binary
      // already has a ready native config so sessions stay bidirectionally visible in Codex Desktop.
      const launcher = id === 'codex' ? resolveStructuredLauncher(id, structuredProfile) : undefined;
      if (id === 'codex' && launcher !== undefined) {
        const realHome = structuredProfile?.env?.CODEX_HOME?.trim() || codexRealHome(launcher);
        const realConfig = nativeAgentConfig(app.getPath('home'), 'codex', { codexHome: realHome });
        if (isUserLauncher(launcher) || realConfig.ready) {
          fs.mkdirSync(path.join(dir, 'agents', 'home'), { recursive: true, mode: 0o700 });
          const profileEnvKeys = profileOverriddenEnvKeys(structuredProfile);
          const callerEnvObj = {
            ...(!isUserLauncher(launcher) && realHome && !profileEnvKeys.has('CODEX_HOME') ? { CODEX_HOME: realHome } : {}),
          };
          const fallbackEnvObj = {
            ...callerEnvObj,
            ...(structuredProfile?.env ?? {}),
          };
          const adapter = structuredProfile && typeof mod.createRegisteredAdapter === 'function'
            ? mod.createRegisteredAdapter('codex', {
                ...(!hasVersionRuleCommand ? { command: launcher } : {}),
                ...(Object.keys(callerEnvObj).length > 0 ? { env: callerEnvObj } : {}),
                profiles: agentProfiles,
                reloadProfiles: reloadAgentProfiles,
              })
            : mod.createCodexAdapter(
                {
                  command: launcher,
                  ...(Object.keys(fallbackEnvObj).length > 0 ? { env: fallbackEnvObj } : {}),
                },
                structuredProfile
                  ? { profile: structuredProfile, reloadProfiles: reloadAgentProfiles }
                  : { reloadProfiles: reloadAgentProfiles },
              );
          const detect = adapter.detect.bind(adapter);
          adapter.detect = async () => {
            const res = await detect();
            if (!res.found) return res;
            const freshProfiles = reloadAgentProfiles();
            const liveProfile = typeof mod.resolveStructuredProfile === 'function'
              ? (mod.resolveStructuredProfile('codex', freshProfiles, res.version) ?? structuredProfile)
              : structuredProfile;
            if (liveProfile?.authCheck) {
              if (res.signedIn === 'yes' || res.signedIn === 'no') return res;
              const declared = await probeStructuredProfileAuthDesktop(mod, liveProfile, res.path || launcher, {
                HOME: app.getPath('home'),
                ...fallbackEnvObj,
                ...(liveProfile.env ?? {}),
              });
              if (declared !== undefined) return { ...res, signedIn: declared };
            }
            return { ...res, signedIn: realConfig.ready || realConfig.configured ? 'yes' : 'unknown' };
          };
          result.push({ id: 'codex', name: structuredProfile?.name || 'Codex', adapter, realCli: launcher, realHome });
          continue;
        }
      }
      // Claude: run the user's own CLI verbatim against their real ~/.claude (or $CLAUDE_CONFIG_DIR / profile CLAUDE_CONFIG_DIR)
      // whenever they already have an OAuth login OR a ready settings.json credential so sessions stay bidirectionally visible.
      if (id === 'claude') {
        const launcher = resolveStructuredLauncher(id, structuredProfile);
        if (launcher !== undefined) {
          const profileClaudeConfigDir = structuredProfile?.env?.CLAUDE_CONFIG_DIR?.trim() || undefined;
          const effectiveClaudeConfigDir = profileClaudeConfigDir || process.env.CLAUDE_CONFIG_DIR?.trim() || undefined;
          const declaredInitialAuth = structuredProfile?.authCheck
            ? await probeStructuredProfileAuthDesktop(mod, structuredProfile, launcher, {
                HOME: app.getPath('home'),
                ...(structuredProfile?.env ?? {}),
              })
            : undefined;
          const oauthReady = declaredInitialAuth !== undefined
            ? declaredInitialAuth === 'yes'
            : await claudeLoggedIn(launcher, mod, {
                claudeConfigDir: effectiveClaudeConfigDir,
                env: structuredProfile?.env,
              });
          const nativeClaude = claudeNativeAgentConfig(app.getPath('home'), effectiveClaudeConfigDir);
          const hasManagedAnthropicModel = Boolean(!data.nativeAgents?.claude?.ready && m && m.protocol === 'anthropic');
          if (
            oauthReady
            || nativeClaude.ready
            || Boolean(effectiveClaudeConfigDir)
            || (declaredInitialAuth !== undefined && !hasManagedAnthropicModel)
          ) {
            const adapter = structuredProfile && typeof mod.createRegisteredAdapter === 'function'
              ? mod.createRegisteredAdapter('claude', {
                  ...(!hasVersionRuleCommand ? { command: launcher } : {}),
                  profiles: agentProfiles,
                  reloadProfiles: reloadAgentProfiles,
                })
              : mod.createClaudeAdapter(
                  {
                    command: launcher,
                    ...(structuredProfile?.env ? { env: structuredProfile.env } : {}),
                  },
                  structuredProfile
                    ? { profile: structuredProfile.profile, profileId: structuredProfile.id, reloadProfiles: reloadAgentProfiles }
                    : { reloadProfiles: reloadAgentProfiles },
                );
            const detect = adapter.detect.bind(adapter);
            adapter.detect = async () => {
              const res = await detect();
              if (!res.found) return res;
              const freshProfiles = reloadAgentProfiles();
              const liveProfile = typeof mod.resolveStructuredProfile === 'function'
                ? (mod.resolveStructuredProfile('claude', freshProfiles, res.version) ?? structuredProfile)
                : structuredProfile;
              if (liveProfile?.authCheck) {
                if (res.signedIn === 'yes' || res.signedIn === 'no') return res;
                const declared = await probeStructuredProfileAuthDesktop(mod, liveProfile, res.path || launcher, {
                  HOME: app.getPath('home'),
                  ...(liveProfile.env ?? {}),
                });
                if (declared !== undefined) return { ...res, signedIn: declared };
              }
              // Always re-check live native credentials/OAuth instead of returning frozen boot-time `oauthReady`,
              // so post-logout / expired-OAuth demotions to `needs_login` never flicker back to `ready`.
              const liveNative = claudeNativeAgentConfig(app.getPath('home'), effectiveClaudeConfigDir);
              if (liveNative.ready) return { ...res, signedIn: 'yes' };
              const liveOauth = await claudeLoggedIn(res.path || launcher, mod, {
                force: true,
                claudeConfigDir: effectiveClaudeConfigDir,
                env: liveProfile?.env ?? structuredProfile?.env,
              });
              return { ...res, signedIn: liveOauth ? 'yes' : (res.signedIn === 'yes' ? 'yes' : 'no') };
            };
            result.push({ id: 'claude', name: structuredProfile?.name || 'Claude Code', adapter, realCli: launcher });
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
      const resolvedManagedLauncher = resolveStructuredLauncher(id, structuredProfile);
      const managedCommand = resolvedManagedLauncher || id;
      const baseManagedEnv = {
        HOME: path.join(dir, 'agents', 'home'),
        CODEX_HOME: path.join(dir, "agents", "codex"),
        CLAUDE_CONFIG_DIR: path.join(dir, "agents", "claude"),
        DSH_HOME: path.join(dir, "agents", "dsh"),
      };
      // Let explicit `agent-profiles.json` env overrides (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `HOME`, `DSH_HOME`, etc.)
      // take precedence over `baseManagedEnv` defaults instead of being silently clobbered.
      const profileEnvKeys = profileOverriddenEnvKeys(structuredProfile);
      const callerManagedDefaults = {};
      for (const [k, v] of Object.entries(baseManagedEnv)) {
        if (!profileEnvKeys.has(k)) callerManagedDefaults[k] = v;
      }
      const spec = {
        command: managedCommand,
        env: { ...callerManagedDefaults },
      };
      const effectiveManagedHome = structuredProfile?.env?.HOME?.trim() || baseManagedEnv.HOME;
      fs.mkdirSync(effectiveManagedHome, { recursive: true, mode: 0o700 });
      const configuredModelEnv = {};
      if (configured) {
        const canonicalModelUrl = normalizeGatewayBaseUrl(m.url, m.protocol) || m.url;
        if (id === "claude") {
          // Pass default model via `ANTHROPIC_MODEL` instead of `spec.args = ["--model", ...]` so
          // `claude.ts` never injects `--model` into `--version` probes and SDK mode remains usable.
          Object.assign(configuredModelEnv, {
            ANTHROPIC_BASE_URL: canonicalModelUrl,
            ANTHROPIC_API_KEY: m.key,
            ANTHROPIC_MODEL: m.model,
          });
          spec.env = { ...spec.env, ...configuredModelEnv };
        } else {
          Object.assign(configuredModelEnv, { OPENAI_API_KEY: m.key });
          spec.env = { ...spec.env, ...configuredModelEnv };
          spec.args = [
            "-c",
            "model=" + JSON.stringify(m.model),
            "-c",
            'model_provider="anywhereai"',
            "-c",
            'model_providers.anywhereai.name="AnywhereAI"',
            "-c",
            "model_providers.anywhereai.base_url=" + JSON.stringify(canonicalModelUrl),
            "-c",
            'model_providers.anywhereai.env_key="OPENAI_API_KEY"',
            "-c",
            'model_providers.anywhereai.wire_api="responses"',
          ];
        }
      }
      const effectiveManagedEnv = {
        ...baseManagedEnv,
        ...(structuredProfile?.env ?? {}),
        ...configuredModelEnv,
      };
      const adapter = structuredProfile && typeof mod.createRegisteredAdapter === 'function'
        ? mod.createRegisteredAdapter(id, {
            ...(resolvedManagedLauncher && !hasVersionRuleCommand ? { command: resolvedManagedLauncher } : {}),
            ...(spec.args ? { args: spec.args } : {}),
            env: spec.env,
            profiles: agentProfiles,
          })
        : (id === 'claude'
            ? mod.createClaudeAdapter(
                { ...spec, env: effectiveManagedEnv },
                structuredProfile ? { profile: structuredProfile.profile, profileId: structuredProfile.id } : {},
              )
            : mod.createCodexAdapter(
                { ...spec, env: effectiveManagedEnv },
                structuredProfile ? { profile: structuredProfile } : {},
              ));
      const detect = adapter.detect.bind(adapter);
      adapter.detect = async () => {
        const result = await detect();
        if (!result.found) return result;
        const liveProfile = result.version && typeof mod.resolveStructuredProfile === 'function'
          ? (mod.resolveStructuredProfile(id, agentProfiles, result.version) ?? structuredProfile)
          : structuredProfile;
        if (liveProfile?.authCheck && !configured) {
          if (result.signedIn === 'yes' || result.signedIn === 'no') {
            return result;
          }
          const declared = await probeStructuredProfileAuthDesktop(mod, liveProfile, result.path || resolvedManagedLauncher || spec.command, {
            ...effectiveManagedEnv,
            ...(liveProfile.env ?? {}),
          });
          if (declared !== undefined) return { ...result, signedIn: declared };
        }
        if (native?.ready || configured) return { ...result, signedIn: 'yes' };
        // Re-check live managed/profile credentials (NOT personal ~/.claude) on subsequent `recheck` calls.
        const liveHome = app.getPath("home");
        if (id === 'claude') {
          const liveBin = resolvedManagedLauncher || spec.command;
          const managedClaudeDir = effectiveManagedEnv.CLAUDE_CONFIG_DIR;
          const liveNative = claudeNativeAgentConfig(liveHome, managedClaudeDir);
          if (
            liveNative.ready
            || await claudeLoggedIn(liveBin, mod, {
              force: true,
              claudeConfigDir: managedClaudeDir,
              env: effectiveManagedEnv,
              isolated: true,
            })
          ) {
            return { ...result, signedIn: 'yes' };
          }
          return { ...result, signedIn: 'no' };
        }
        const managedCodexHome = effectiveManagedEnv.CODEX_HOME;
        const liveCodex = nativeAgentConfig(liveHome, 'codex', { codexHome: managedCodexHome });
        return { ...result, signedIn: liveCodex.ready ? 'yes' : 'no' };
      };
      result.push({
        id,
        name: structuredProfile?.name || (id === "claude" ? "Claude Code" : "Codex"),
        adapter,
      });
    }
    return result;
  }
  let currentAdapters = [];
  async function enableAgents(i) {
    load();
    const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
    const customSpecs = safeCustomAcpSpecs(mod);
    const agentProfiles = safeAgentProfiles(mod);
    const allowed = (id) =>
      ["claude", "codex"].includes(id) ||
      (!isBuiltinDshAgentId(id) && typeof mod.isKnownAgentId === 'function' && mod.isKnownAgentId(id, customSpecs, agentProfiles));
    if (!i || !Array.isArray(i.ids)) throw new Error("E_VALIDATION");
    // Silently drop legacy `'dsh'` selections (any case/whitespace) persisted by earlier builds:
    // DSH is the platform's built-in Super Agent, never a user-selected local CLI agent.
    const requestedIds = stripBuiltinDsh(i.ids);
    if (requestedIds.some((id) => !allowed(id))) throw new Error("E_VALIDATION");
    const scans = await scanAgents();
    if (requestedIds.some((id) => !scans.find((s) => s.id === id && s.installed)))
      throw new Error("E_AGENT_UNAVAILABLE");
    const prevIds = stripBuiltinDsh(data.agentIds);
    data.agentIds = requestedIds;
    const removedIds = prevIds.filter((id) => !data.agentIds.includes(id));
    data.nativeAgents ??= {};
    for (const id of requestedIds.filter(id => id === 'claude' || id === 'codex')) {
      const native = nativeAgentConfig(app.getPath('home'), id);
      if (native.ready) data.nativeAgents[id] = native;
    }
    save();
    invalidateAgentScanCache();
    const manager = await getManager();
    await stopManager();
    for (const removedId of removedIds) {
      try { manager.resetDiscoveryAgent?.(removedId); } catch {}
    }
    currentAdapters = await adapters();
    if (data.device) { await manager.start(); await waitOnline(manager); await replayCachedMcpSync(manager); }
    else if (data.mode === "remote") throw new Error("E_PAIRING_REQUIRED");
    return manager.status();
  }
  /**
   * 取消接入一个本机 Agent（Claude Code / Codex / 任意 ACP Agent）：把它从本机 Agent 列表移除，停掉设备节点后带着新的声明重启。
   * 设备重连时 hello 不再声明该 Agent，平台侧随之消失；已存在的会话保留（历史仍在本地/中枢）。
   * 本地版的内置总管（dsh）不允许移除（E_VALIDATION）。
   */
  async function disconnectAgent(input) {
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    load();
    if (!id || (isBuiltinDshAgentId(id) && data.mode === "local")) throw new Error("E_VALIDATION");
    if (!(data.agentIds ?? []).includes(id)) throw new Error("E_NOT_CONNECTED");
    data.agentIds = (data.agentIds ?? []).filter((entry) => entry !== id);
    if (data.nativeAgents) delete data.nativeAgents[id];
    save();
    invalidateAgentScanCache();
    await stopManager();
    const manager = await getManager();
    try { manager.resetDiscoveryAgent?.(id); } catch {}
    currentAdapters = await adapters();
    if (data.device) {
      await manager.start();
      await waitOnline(manager);
      await replayCachedMcpSync(manager);
      return { status: manager.status(), agents: await scanAgents({ force: true }) };
    }
    return { status: undefined, agents: await scanAgents({ force: true }) };
  }
  async function listCustomAcp() {
    load();
    const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
    return safeCustomAcpSpecs(mod);
  }
  async function saveCustomAcp(input) {
    const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
    const clean = mod.validateCustomAcpAgent(input);
    if (isBuiltinDshAgentId(clean.id) || isBuiltinDshCommand(clean.command, mod, localSearchDirs(mod))) {
      throw makeSetupError("E_VALIDATION", "Built-in DSH runtime cannot be registered as a custom CLI agent");
    }
    load();
    const prev = Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [];
    const idx = prev.findIndex((x) => x.id === clean.id);
    if (idx >= 0) prev[idx] = clean;
    else prev.push(clean);
    data.customAcpAgents = prev;
    save();
    invalidateAgentScanCache();
    return { customAcpAgents: data.customAcpAgents, agents: await scanAgents({ force: true }) };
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
    invalidateAgentScanCache();
    if (wasConnected) {
      await stopManager();
      const manager = await getManager();
      try { manager.resetDiscoveryAgent?.(id); } catch {}
      currentAdapters = await adapters();
      if (data.device) {
        await manager.start();
        await waitOnline(manager);
        await replayCachedMcpSync(manager);
      }
    }
    return { customAcpAgents: data.customAcpAgents, agents: await scanAgents({ force: true }) };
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
      autoSync: data.interop?.autoSync === true,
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
      autoSync: typeof input?.autoSync === "boolean" ? input.autoSync : (data.interop?.autoSync === true),
      mirrorCodexToDesktop: typeof input?.mirrorCodexToDesktop === "boolean" ? input.mirrorCodexToDesktop : (data.interop?.mirrorCodexToDesktop !== false),
    };
    save();
    if (data.device) {
      const manager = await getManager();
      await stopManager();
      currentAdapters = await adapters();
      await manager.start();
      await waitOnline(manager);
      await replayCachedMcpSync(manager);
    }
    return getInteropPrefs();
  }
  let relayManagerPromise;
  async function getRelayManager() {
    if (relayManager) return relayManager;
    if (relayManagerPromise) return relayManagerPromise;
    relayManagerPromise = (async () => {
      const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
      if (relayManager) return relayManager;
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
        return safeCustomAcpSpecs(mod);
      },
      getAgentProfiles: () => {
        load();
        return safeAgentProfiles(mod);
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
    })().finally(() => {
      relayManagerPromise = undefined;
    });
    return relayManagerPromise;
  }
  async function stopRelayManager() {
    if (!relayManager) return;
    try {
      await relayManager.stopAll?.();
    } catch { /* best-effort */ }
  }
  function hasAutoConnectSshRelays() {
    if (relayManager) {
      try {
        const list = relayManager.list?.();
        if (Array.isArray(list)) return list.some((r) => r && r.autoConnect === true);
      } catch { /* ignore */ }
    }
    try {
      const cfgPath = path.join(dir, "ssh-relays", "ssh-relays.json");
      if (!fs.existsSync(cfgPath)) return false;
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      return Array.isArray(parsed?.relays) && parsed.relays.some((r) => r && r.autoConnect === true);
    } catch {
      return false;
    }
  }
  /**
   * When a fresh Desktop (or a new machine / clean userData) connects to an existing Remote Server,
   * automatically discover offline `ssh-relay` devices already registered on the Hub whose `meta.sshHost`
   * matches a configured host in this computer's `~/.ssh/config`, and seed them into `SshRelayManager`
   * so `connectAuto()` reconnects them and the Hub seamlessly adopts their projects & sessions.
   */
  async function adoptOfflineHubSshRelays() {
    if (disposed) return { adopted: 0 };
    load();
    const base = target || data.target;
    const tok = hubAuthToken();
    if (data.mode !== "remote" || !base || !tok) return { adopted: 0 };
    const sshHosts = listSshHosts();
    if (!Array.isArray(sshHosts) || sshHosts.length === 0) return { adopted: 0 };

    let res;
    try {
      res = await request(base, "/api/v1/devices", null, tok);
    } catch {
      return { adopted: 0 };
    }
    const list = Array.isArray(res?.devices) ? res.devices : [];
    const offlineRelays = list.filter((d) =>
      d
      && d.revoked !== true
      && d.online !== true
      && d.meta?.transport === "ssh-relay"
      && typeof d.meta?.sshHost === "string"
      && d.meta.sshHost.trim().length > 0,
    );
    if (offlineRelays.length === 0) return { adopted: 0 };

    const findSshEntry = (sshHost) => {
      const want = sshHost.trim().toLowerCase();
      return (
        sshHosts.find((h) => typeof h?.alias === "string" && h.alias.trim().toLowerCase() === want)
        || sshHosts.find((h) => typeof h?.hostName === "string" && h.hostName.trim().toLowerCase() === want)
      );
    };

    const candidates = [];
    for (const d of offlineRelays) {
      const sshHost = d.meta.sshHost.trim();
      const matched = findSshEntry(sshHost);
      if (!matched) continue;
      candidates.push({ device: d, sshHost, matched });
    }
    if (candidates.length === 0) return { adopted: 0 };

    const rm = await getRelayManager();
    const existing = rm.list?.() ?? [];
    let adopted = 0;
    for (const { device: d, sshHost, matched } of candidates) {
      const remoteHostname = typeof d.meta?.remoteHostname === "string" ? d.meta.remoteHostname.trim().toLowerCase() : "";
      const remoteHome = typeof d.meta?.remoteHome === "string" ? d.meta.remoteHome.trim() : "";
      const sshUser = typeof d.meta?.sshUser === "string" && d.meta.sshUser.trim()
        ? d.meta.sshUser.trim()
        : (typeof matched.user === "string" && matched.user.trim() ? matched.user.trim() : undefined);

      const alreadyExists = existing.some((p) => {
        if (!p) return false;
        if (p.deviceId && p.deviceId === d.id) return true;
        const pHost = typeof p.host === "string" ? p.host.trim().toLowerCase() : "";
        const pUser = typeof p.user === "string" ? p.user.trim() : "";
        if (pHost && pHost === sshHost.toLowerCase() && (!pUser || !sshUser || pUser === sshUser)) return true;
        const pRemoteHost = typeof p.lastProbe?.hostname === "string" ? p.lastProbe.hostname.trim().toLowerCase() : "";
        const pRemoteHome = typeof p.lastProbe?.home === "string" ? p.lastProbe.home.trim() : "";
        if (remoteHostname && pRemoteHost && remoteHostname === pRemoteHost && (!remoteHome || !pRemoteHome || remoteHome === pRemoteHome)) {
          return true;
        }
        return false;
      });
      if (alreadyExists) continue;

      const rawAgents = Array.isArray(d.agents)
        ? d.agents
            .filter((a) => a && typeof a.id === "string" && a.id.trim() && a.id !== "dsh" && a.kind !== "super" && a.kind !== "server-bot")
            .map((a) => a.id.trim())
        : [];
      const agents = [...new Set(rawAgents)];
      const effectiveAgents = agents.length > 0 ? agents : ["claude", "codex"];
      try {
        const added = rm.add({
          displayName: (typeof d.name === "string" && d.name.trim()) ? d.name.trim() : sshHost,
          host: sshHost,
          ...(sshUser ? { user: sshUser } : {}),
          ...(typeof matched.port === "number" && matched.port > 0 ? { port: matched.port } : {}),
          agents: effectiveAgents,
          autoConnect: true,
        });
        existing.push(added);
        adopted++;
      } catch {
        /* ignore invalid host entry */
      }
    }
    return { adopted };
  }
  async function reconnectSshRelaysBounded({ timeoutMs = 15_000, emitProgress, percent = 85 } = {}) {
    if (disposed) {
      return { attempted: false, total: 0, online: 0 };
    }
    if (data.mode === "remote") {
      await adoptOfflineHubSshRelays().catch(() => undefined);
    }
    if (disposed || !hasAutoConnectSshRelays()) {
      return { attempted: false, total: 0, online: 0 };
    }
    let timer;
    try {
      const rm = await getRelayManager();
      const before = rm.list?.() ?? [];
      const autoBefore = before.filter((r) => r && r.autoConnect === true);
      const anyNeedsConnect = autoBefore.length === 0 || autoBefore.some((r) => r.state !== "online");
      if (anyNeedsConnect) {
        try { emitProgress?.("relays", percent, "migration.progress.relays"); } catch { /* ignore */ }
      }
      await Promise.race([
        rm.connectAuto().catch(() => undefined),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
      const after = rm.list?.() ?? [];
      const autoAfter = after.filter((r) => r && r.autoConnect === true);
      return {
        attempted: true,
        total: autoAfter.length,
        online: autoAfter.filter((r) => r.state === "online").length,
      };
    } catch {
      return { attempted: true, total: 0, online: 0 };
    } finally {
      clearTimeout(timer);
    }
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
    const wantTitle = serverSetup ? 'Server setup assistant (DSH)' : 'DSH configuration assistant';
    if (data.mode === 'remote') {
      const agentsRes = await request(target, '/api/v1/agents', null, data.clientToken);
      const superAgent = (agentsRes?.agents ?? []).find((a) => a && a.kind === 'super');
      if (!superAgent?.deviceId || !superAgent?.id) throw new Error('E_AGENT_UNAVAILABLE');
      const list = await request(target, '/api/v1/sessions', null, data.clientToken);
      let session = list.sessions?.find((s) => s.deviceId === superAgent.deviceId && s.agentId === superAgent.id && s.state !== 'archived');
      if (!session) {
        const r = await request(target, '/api/v1/sessions', { deviceId: superAgent.deviceId, agentId: superAgent.id, mode: 'new', title: wantTitle, writes: true }, data.clientToken);
        session = r.session;
      }
      return { hub: hub(), sessionId: session.id, skill: serverSetup ? 'anywhere-server-setup' : undefined };
    }
    ensureServerSetupSkill(path.join(locations.home.path, 'dsh-runtime', 'dsh'));
    if (!dshAdapter) {
      await stopManager();
      currentAdapters = await adapters();
      await manager.start();
    }
    await waitOnline(manager);
    await replayCachedMcpSync(manager);
    const list = await request(target, '/api/v1/sessions', null, data.clientToken);
    let session = list.sessions?.find(s => s.deviceId === data.device.deviceId && s.agentId === 'dsh' && s.state !== 'archived' && (!serverSetup || s.title === wantTitle));
    if (!session) {
      const r = await request(target, '/api/v1/sessions', { deviceId: data.device.deviceId, agentId: 'dsh', cwd: locations.workspace.path, mode: 'new', title: wantTitle, writes: true }, data.clientToken);
      session = r.session;
    }
    return { hub: hub(), sessionId: session.id, skill: serverSetup ? 'anywhere-server-setup' : undefined };
  }
  async function disconnect() {
    if (statusTask) {
      await statusTask.catch(() => undefined);
    }
    load();
    await deactivatePersonalServerRuntime({ disableTailscale: true, clearSavedEnabled: true }).catch(() => undefined);
    for (const stop of [
      async () => relayManager?.stopAll?.(),
      async () => stopManager(),
      async () => {
        if (core) {
          const c = core;
          core = undefined;
          await c.stop?.();
        }
      },
      async () => {
        if (pg) {
          const p = pg;
          pg = undefined;
          await p.stop?.();
        }
      },
    ]) {
      try {
        await stop();
      } catch {
        /* best-effort cleanup on disconnect */
      }
    }
    target = undefined;
    localFsGateway.clearTickets();
    flushUpstreamConnections({ destroyAllAgents: true, closeLoopbackSse: true, closeExternalSse: true });
    delete managerEnv.AA_HUB_URL;
    delete data.mode;
    delete data.target;
    delete data.clientToken;
    delete data.agentToken;
    delete data.device;
    delete data.managedServer;
    clearStagedPendingMigration({ saveNow: false });
    if (data.browser && "aa.hub" in data.browser) {
      delete data.browser["aa.hub"];
    }
    // Preserve data.model, data.agentIds, custom ACP/interop prefs, and local adminToken so
    // reconnecting to a new server (or restarting Local Edition) does not force re-entering API keys.
    save();
    adaptersRestored = false;
    notifySecretsChanged();
    return { disconnected: true };
  }
  async function restoreAdapters() {
    if (disposed) return;
    if (restoreAdaptersTask) return restoreAdaptersTask;
    restoreAdaptersTask = (async () => {
      try {
        currentAdapters = await adapters();
      } catch {}
      adaptersRestored = true;
    })().finally(() => {
      restoreAdaptersTask = null;
    });
    return restoreAdaptersTask;
  }
  /** The Core utility process died without being asked to: drop the dead handles and restart with backoff. */
  function onCoreProcessExit(info) {
    core = pg = undefined;
    if (disposed || shutdownPromise) return;
    load();
    if (data.mode !== "local") return;
    if (coreHealthySince && Date.now() - coreHealthySince > 60_000) coreRestartAttempt = 0;
    const delay = Math.min(30_000, 1_000 * 2 ** coreRestartAttempt);
    coreRestartAttempt++;
    diagnostics?.log?.("main", "error", "local_core.unexpected_exit", {
      exitCode: info?.code ?? null,
      retryInMs: delay,
      attempt: coreRestartAttempt,
    });
    try { onLocalCoreState?.({ state: "restarting", outOfProcess: true, exitCode: info?.code ?? null, retryInMs: delay }); } catch { /* best effort */ }
    if (coreRestartTimer) clearTimeout(coreRestartTimer);
    coreRestartTimer = setTimeout(() => {
      coreRestartTimer = undefined;
      if (disposed || shutdownPromise) return;
      void local().catch(() => onCoreProcessExit({ code: null }));
    }, delay);
    coreRestartTimer.unref?.();
  }
  let drainingDsh = null;
  let drainingPg = null;
  function forceTerminateChildren() {
    disposed = true;
    localFsGateway.clearTickets();
    personalServerEpoch += 1;
    try { offDiagnosticsVerbose?.(); } catch { /* ignore */ }
    inProcessCoreLog = null;
    if (coreRestartTimer) { clearTimeout(coreRestartTimer); coreRestartTimer = undefined; }
    try { coreProcess?.forceTerminate(); } catch { /* ignore */ }
    invalidateAgentScanCache();
    if (dshBotSyncTimer) {
      clearTimeout(dshBotSyncTimer);
      dshBotSyncTimer = undefined;
    }
    for (const dsh of [dshAdapter, drainingDsh]) {
      const child = dsh?.channel?.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }
    if (gateway) {
      try { gateway.closeAllConnections?.(); gateway.close(); } catch { /* ignore */ }
      gateway = undefined;
      origin = undefined;
    }
    allowedExternalHosts.clear();
    allowedExternalOrigins.clear();
    pendingTunnelVerify = null;
    verifiedTunnelRecord = null;
    externalPairHits.clear();
    destroyActiveExternalSockets();
    destroyActiveUpgradeSockets();
    if (lanGateway) {
      try { lanGateway.closeAllConnections?.(); lanGateway.close(); } catch { /* ignore */ }
      lanGateway = null;
      lanGatewayHost = null;
    }
    sleepGuard.dispose();
    try { restHttpAgent.destroy(); } catch { /* ignore */ }
    try { restHttpsAgent.destroy(); } catch { /* ignore */ }
    destroyAllRetiredAgents();
    loopbackRestProxies.clear();
    for (const p of [pg, drainingPg]) {
      if (p) {
        try { void p.stop?.().catch(() => undefined); } catch { /* ignore */ }
      }
    }
  }
  return {
    status,
    disconnect,
    startLocal: local,
    connectRemote: remote,
    reuseConnectedRemote,
    scanAgents,
    scanSshHosts: async () => listSshHosts(),
    configureModel,
    syncModelToServer,
    getChiefModelStatus,
    listModels,
    getModelConfigInternal: () => { load(); return data.model ? { ...data.model } : null; },
    getManagedServer: () => { load(); return data.managedServer ? { ...data.managedServer } : null; },
    saveManagedServer: (info = {}) => {
      if (!info || typeof info !== "object") return null;
      const authMode = info.authMode === "alias" || info.authMode === "keyFile" || info.authMode === "password"
        ? info.authMode
        : (info.sshAlias ? "alias" : info.keyPath ? "keyFile" : null);
      if (!authMode) return null;
      const sshAlias = typeof info.sshAlias === "string" ? info.sshAlias.trim() : "";
      const host = typeof info.host === "string" ? info.host.trim() : "";
      const keyPath = typeof info.keyPath === "string" ? info.keyPath.trim() : "";
      if (authMode === "alias" && !sshAlias) return null;
      if (authMode === "keyFile" && (!host || !keyPath)) return null;
      if (authMode === "password" && !host) return null;
      const isLoopbackUrlStr = (raw) => {
        try {
          const h = new URL(String(raw || "")).hostname.replace(/^\[|\]$/g, "").toLowerCase();
          return h === "127.0.0.1" || h === "localhost" || h === "::1";
        } catch {
          return false;
        }
      };
      const hostOfUrl = (raw) => {
        try {
          return new URL(String(raw || "")).hostname.replace(/^\[|\]$/g, "").toLowerCase() || null;
        } catch {
          return null;
        }
      };
      try {
        load();
        const prev = data.managedServer && typeof data.managedServer === "object" ? data.managedServer : null;
        const explicitUrl = typeof info.url === "string" && info.url.trim() && !isLoopbackUrlStr(info.url.trim())
          ? info.url.trim()
          : null;
        const remoteTargetUrl = data.mode === "remote" && typeof data.target === "string" && data.target.trim() && !isLoopbackUrlStr(data.target.trim())
          ? data.target.trim()
          : null;
        const prevUrl = prev && typeof prev.url === "string" && prev.url.trim() && !isLoopbackUrlStr(prev.url.trim())
          ? prev.url.trim()
          : null;
        const samePrev = Boolean(
          prev && (
            (explicitUrl && prevUrl && hostOfUrl(explicitUrl) && hostOfUrl(explicitUrl) === hostOfUrl(prevUrl)) ||
            (authMode === "alias" && prev.sshAlias && prev.sshAlias.trim().toLowerCase() === sshAlias.toLowerCase()) ||
            (authMode !== "alias" && prev.host && prev.host.trim().toLowerCase() === host.toLowerCase())
          ),
        );
        const nextUrl = explicitUrl || remoteTargetUrl || (samePrev ? prevUrl : null);
        const preservedMeta = samePrev && prev
          ? {
              ...(prev.domain ? { domain: prev.domain } : {}),
              ...(prev.tlsMode ? { tlsMode: prev.tlsMode } : {}),
              ...(prev.serviceManager ? { serviceManager: prev.serviceManager } : {}),
              ...(prev.containerType ? { containerType: prev.containerType } : {}),
              ...(typeof prev.isIntranet === "boolean" ? { isIntranet: prev.isIntranet } : {}),
              ...(typeof prev.listenPort === "number" ? { listenPort: prev.listenPort } : {}),
            }
          : {};
        data.managedServer = {
          ...preservedMeta,
          authMode,
          ...(authMode === "alias"
            ? { sshAlias }
            : {
                host,
                ...(typeof info.user === "string" && info.user.trim() ? { user: info.user.trim() } : {}),
                ...(Number(info.port) > 0 && Number(info.port) <= 65535 ? { port: Math.floor(Number(info.port)) } : {}),
                ...(authMode === "keyFile" ? { keyPath } : {}),
              }),
          ...(nextUrl ? { url: nextUrl } : {}),
          updatedAt: Date.now(),
        };
        save();
        return { ...data.managedServer };
      } catch {
        return null;
      }
    },
    enableAgents,
    openAssistant,
    dshWeb: () => ({ url: dshWebUrl }),
    joinRemote,
    inspectMigration,
    connectRemoteWithMigrationCheck,
    completeRemoteSwitch,
    resolvePendingMigration,
    cancelPendingRemoteSwitch,
    vaultSyncStatus,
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
    personalServerStatus,
    personalServerProbeTailscale,
    personalServerEnable,
    personalServerDisable,
    personalServerVerifyTunnel,
    personalServerListLanInterfaces,
    personalServerSetPrefs,
    reconcilePersonalServerOnLocalStart,
    recheckPersonalServerLanOnWake,
    discoveryConfig,
    nodeMeta: () => {
      const fp = getMachineFingerprint();
      return fp ? { machineFingerprint: fp } : undefined;
    },
    localDeviceId: () => {
      load();
      return data.device?.deviceId;
    },
    resolveRelayTerminal: async (deviceId, cwd) => {
      const cleanId = typeof deviceId === "string" ? deviceId.trim() : "";
      if (!cleanId) return undefined;
      if (!relayManager && !fs.existsSync(path.join(dir, "ssh-relays", "ssh-relays.json"))) {
        return undefined;
      }
      const rm = await getRelayManager();
      return typeof rm.resolveTerminalTarget === "function" ? rm.resolveTerminalTarget(cleanId, cwd) : undefined;
    },
    remote: remoteBridge,
    startGateway,
    prepareShell,
    gatewayTarget: () => target,
    getActiveHubIdentity: () => {
      try { load(); } catch { /* ignore */ }
      const mode = data.mode || "";
      const canonicalKey = mode === "local"
        ? "local-core"
        : (typeof data.target === "string" && data.target.trim()
          ? data.target.trim()
          : (typeof target === "string" ? target.trim() : ""));
      const baseUrl = (typeof target === "string" && target.trim()) ? target.trim() : (origin || "");
      const token = hubAuthToken() || "";
      return { mode, canonicalKey, baseUrl, token };
    },
    wakeConnections: (opts) => {
      if (disposed) return { ok: false, mode: null };
      const force = opts?.force === true;
      const closeSse = opts?.closeSse === true;
      try { load(); } catch { /* ignore */ }
      flushUpstreamConnections({
        destroyAllAgents: false,
        rotateAgents: force,
        abortStalledLoopbackRest: false,
        closeLoopbackSse: closeSse,
        closeExternalSse: false,
      });
      const wakeOpts = force ? { force: true } : undefined;
      if (typeof hasManager !== "function" || hasManager()) {
        void getManager().then((m) => m?.wake?.(wakeOpts)).catch(() => undefined);
      } else if (data.mode === "remote" && data.device) {
        void getManager().then((m) => m?.start?.()).catch(() => undefined);
      }
      if (relayManager) {
        try { relayManager.wakeAll?.(wakeOpts); } catch { /* ignore */ }
      } else if (data.device && fs.existsSync(path.join(dir, "ssh-relays", "ssh-relays.json"))) {
        void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
      }
      void recheckPersonalServerLanOnWake().catch(() => undefined);
      return { ok: true, mode: data.mode || null };
    },
    reconnect: (input) => {
      if (disposed) return { ok: false, mode: null };
      const force = input?.force !== false;
      const closeSse = input?.closeSse !== false;
      try { load(); } catch { /* ignore */ }
      flushUpstreamConnections({
        destroyAllAgents: false,
        rotateAgents: force,
        abortStalledLoopbackRest: force,
        closeLoopbackSse: closeSse,
        closeExternalSse: false,
      });
      if (data.mode === "local" && coreRestartTimer) {
        clearTimeout(coreRestartTimer);
        coreRestartTimer = undefined;
        coreRestartAttempt = 0;
        void local().catch(() => onCoreProcessExit({ code: null }));
      }
      const wakeOpts = force ? { force: true } : undefined;
      if (typeof hasManager !== "function" || hasManager()) {
        void getManager().then((m) => {
          if (!m) return;
          const st = m.status?.();
          if (st?.paired && st?.state === "stopped") return m.start?.();
          return m.wake?.(wakeOpts);
        }).catch(() => undefined);
      } else if (data.mode === "remote" && data.device) {
        void getManager().then((m) => m?.start?.()).catch(() => undefined);
      }
      if (relayManager) {
        try { relayManager.wakeAll?.(wakeOpts); } catch { /* ignore */ }
      } else if (data.device && fs.existsSync(path.join(dir, "ssh-relays", "ssh-relays.json"))) {
        void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
      }
      void recheckPersonalServerLanOnWake().catch(() => undefined);
      return { ok: true, mode: data.mode || null };
    },
    secretStore,
    credentials,
    managerEnv,
    // Local mode: Core mirrors the vault directory itself; running the replica on the same directory as well let it
    // replay a previous remote hub's baseline and delete files the local Core never imported (2026-12-04).
    vaultSync: {
      enabled: () => { load(); return data.mode !== "local"; },
      onState: (s) => {
        lastVaultSyncState = s;
        try { onVaultSyncState?.(s); } catch { /* best effort */ }
      },
    },
    configuredAgents: () => currentAdapters,
    botHost: () => localBotHost(),
    onMcpSync: async (payload) => {
      if (data.mode !== "local" || !dshAdapter?.channel || dshAdapter.channel.dead) return;
      await dshAdapter.channel.request("mcp.sync", payload);
    },
    capabilities: () => (data.mode === "local" && dshAdapter?.channel && !dshAdapter.channel.dead ? ["chief", "dsh-host", "local-bot-host"] : []),
    restoreAdapters,
    forceTerminateChildren,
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
    shutdown: () => {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        disposed = true;
        try { offDiagnosticsVerbose?.(); } catch { /* ignore */ }
        inProcessCoreLog = null;
        if (coreRestartTimer) { clearTimeout(coreRestartTimer); coreRestartTimer = undefined; }
        invalidateAgentScanCache();
        const failures = [];
        const runStep = async (fn, ms = stepTimeoutMs) => {
          try {
            await withTimeout(fn(), ms);
          } catch (e) {
            failures.push(e);
          }
        };

        // 1. Cut external access, LAN listener, sleep guard, gateway & pooled HTTP/SSE sockets FIRST so the renderer
        //    or any external phone/device cannot keep local Core's Fastify server pinned open while core.stop() drains.
        personalServerEpoch += 1;
        allowedExternalHosts.clear();
        allowedExternalOrigins.clear();
        pendingTunnelVerify = null;
        verifiedTunnelRecord = null;
        externalPairHits.clear();
        destroyActiveExternalSockets();
        destroyActiveUpgradeSockets();
        sleepGuard.dispose();
        await runStep(() => stopLanListener(), 1_000);
        if (gatewayStarting) {
          await withTimeout(gatewayStarting.catch(() => undefined), 500);
        }
        if (gateway) {
          const g = gateway;
          gateway = undefined;
          origin = undefined;
          try { g.closeAllConnections?.(); } catch { /* ignore */ }
          await withTimeout(new Promise((r) => {
            try { g.close(() => r()); } catch { r(); }
          }), 1_000);
        }
        flushUpstreamConnections({ destroyAllAgents: true, closeLoopbackSse: true, closeExternalSse: true });

        // 2. Stop relays, device manager (only if already created), and DSH child concurrently with bounded waits.
        //    A locked credential store can make manager.stop's final status read fail; still close every owned runtime.
        const ownedDsh = dshAdapter;
        dshAdapter = undefined;
        dshSignature = undefined;
        drainingDsh = ownedDsh;
        await Promise.all([
          runStep(async () => relayManager?.stopAll?.(), stepTimeoutMs),
          runStep(async () => stopManager({ skipIfUncreated: true }), stepTimeoutMs),
          runStep(async () => ownedDsh?.dispose?.(), stepTimeoutMs),
        ]);
        drainingDsh = null;

        // 3. Stop embedded Core and PostgreSQL last (now that zero clients/nodes remain connected).
        const ownedCore = core;
        core = undefined;
        if (ownedCore) {
          await runStep(async () => ownedCore.stop?.(), stepTimeoutMs);
        }
        const ownedPg = pg;
        pg = undefined;
        drainingPg = ownedPg;
        if (ownedPg) {
          await runStep(async () => ownedPg.stop?.(), Math.max(stepTimeoutMs, 3_000));
        }
        drainingPg = null;

        if (failures.length) throw failures[0];
      })();
      return shutdownPromise;
    },
  };
}
module.exports = { createSetupRuntime };
