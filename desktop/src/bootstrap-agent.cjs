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
const { spawn } = require("node:child_process");
const { scrubSecrets } = require("./server-provisioner.cjs");
const { buildLocalTerminalEnv, shellFor, resolveTerminalCwd } = require("./local-terminal.cjs");
const { nodeDist, loadNodePackage } = require("./dsh-host.cjs");
const { normalizeGatewayBaseUrl, hasVersionedOrCompatPath, ANTHROPIC_VERSION } = require("./model-gateway.cjs");
const {
  GITHUB_REPO,
  RELEASE_TAG,
  RELEASE_BASE_URL,
  DEFAULT_SERVER_INSTALLER_URL,
} = require("./release-config.cjs");

// Broadened unknown-flag regex matching `@anywhereai/node` `UNKNOWN_CLI_FLAG_RE` (Clap, Commander, GNU getopt, Go, Click).
const UNKNOWN_FLAG_RE =
  /(?:unknown|unrecognized|unexpected|invalid)\s+(?:option|flag|argument|parameter)(?:\s*:?\s*['"`]?(--?[a-zA-Z][a-zA-Z0-9_-]*)['"`]?)?|flag provided but not defined:\s*['"`]?(--?[a-zA-Z][a-zA-Z0-9_-]*)['"`]?|no such option:\s*['"`]?(--?[a-zA-Z][a-zA-Z0-9_-]*)['"`]?/i;

function extractRejectedCliFlag(text) {
  const m = UNKNOWN_FLAG_RE.exec(String(text || ""));
  if (!m) return undefined;
  const raw = m[1] || m[2] || m[3];
  if (!raw) return undefined;
  return raw.startsWith("--") ? raw : raw.startsWith("-") && raw.length > 2 ? `--${raw.slice(1)}` : raw;
}

// Built-in Claude Code tool list (mirrors `@anywhereai/node` `LEGACY_CLAUDE_BUILTIN_TOOLS` + `mcp__*`)
// so legacy Claude 1.x–2.0.42 fallback ALWAYS stays strictly tool-free and NEVER runs bare `-p --output-format text`.
const LEGACY_CLAUDE_BUILTIN_TOOL_NAMES = [
  "Task",
  "Bash",
  "Glob",
  "Grep",
  "LS",
  "ExitPlanMode",
  "Read",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "TodoWrite",
  "WebSearch",
  "BashOutput",
  "KillBash",
  "KillShell",
  "SlashCommand",
  "Skill",
  "AskUserQuestion",
  "LSP",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "ReadMcpResourceDirTool",
];
const LEGACY_CLAUDE_BUILTIN_TOOLS = [...LEGACY_CLAUDE_BUILTIN_TOOL_NAMES, "mcp__*"].join(",");
const LEGACY_CLAUDE_BUILTIN_TOOLS_NO_WILDCARD = LEGACY_CLAUDE_BUILTIN_TOOL_NAMES.join(",");
const MANAGED_MCP_RESOURCE_TOOLS_NO_WILDCARD = "ListMcpResourcesTool,ReadMcpResourceTool,ReadMcpResourceDirTool";

const BOOTSTRAP_CLI_DROP_EXACT = new Set([
  "ACP_BACKEND",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ATTACH_CONSOLE",
]);
const BOOTSTRAP_CLI_DROP_PREFIX = ["DS_BOT_", "DSH_", "ANTIGRAVITY_", "AGY_", "DEEPSEEK_", "AA_"];

function deleteEnvKeyCaseAware(env, key, platform) {
  if (platform === "win32") {
    const upper = key.toUpperCase();
    for (const k of Object.keys(env)) {
      if (k.toUpperCase() === upper) delete env[k];
    }
  } else {
    delete env[key];
  }
}

function setEnvCaseAware(env, overrides, platform) {
  if (!overrides || typeof overrides !== "object") return;
  for (const [k, v] of Object.entries(overrides)) {
    if (typeof v !== "string") continue;
    if (platform === "win32") deleteEnvKeyCaseAware(env, k, platform);
    env[k] = v;
  }
}

function hasEnvKeyCaseInsensitive(env, key) {
  if (!env || typeof env !== "object") return false;
  const upper = key.toUpperCase();
  return Object.keys(env).some((k) => k.toUpperCase() === upper);
}

function applyBootstrapClaudeAutoUpdaterSuppression(env, explicitEnv, nodeMod = null, platform = process.platform) {
  if (nodeMod && typeof nodeMod.applyClaudeAutoUpdaterSuppression === "function") {
    return nodeMod.applyClaudeAutoUpdaterSuppression(env, explicitEnv, platform);
  }
  if (hasEnvKeyCaseInsensitive(explicitEnv, "DISABLE_AUTOUPDATER")) {
    return env;
  }
  if (hasEnvKeyCaseInsensitive(env, "DISABLE_AUTOUPDATER")) {
    return env;
  }
  return { ...env, DISABLE_AUTOUPDATER: "1" };
}

function hasBootstrapEnterpriseManagedMcpFile(nodeMod = null, env = process.env, platform = process.platform) {
  if (nodeMod && typeof nodeMod.hasEnterpriseManagedMcpFile === "function") {
    try {
      return Boolean(nodeMod.hasEnterpriseManagedMcpFile({ env, platform }));
    } catch { /* fall through */ }
  }
  let target;
  if (platform === "darwin") {
    target = "/Library/Application Support/ClaudeCode/managed-mcp.json";
  } else if (platform === "win32") {
    const programFiles = Object.entries(env || {}).find(([k]) => k.toUpperCase() === "PROGRAMFILES")?.[1]?.trim() || "C:\\Program Files";
    target = path.win32.join(programFiles, "ClaudeCode", "managed-mcp.json");
  } else {
    target = "/etc/claude-code/managed-mcp.json";
  }
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

function compileBootstrapVersionPattern(nodeMod, pattern) {
  if (!pattern || typeof pattern !== "string") return undefined;
  const trimmed = pattern.trim();
  if (!trimmed) return undefined;
  if (nodeMod && typeof nodeMod.compileVersionPattern === "function") {
    return nodeMod.compileVersionPattern(trimmed);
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

function buildBootstrapCliEnv({
  baseEnv = process.env,
  home = os.homedir(),
  platform = process.platform,
  nodeMod = null,
  profileEnv = undefined,
  cliRuntime = undefined,
} = {}) {
  const isWin = platform === "win32";
  const sep = isWin ? ";" : ":";
  let env;
  if (nodeMod && typeof nodeMod.cleanEnv === "function") {
    env = nodeMod.cleanEnv(baseEnv, {}, platform);
  } else {
    const stripped = {};
    for (const [k, v] of Object.entries(baseEnv || {})) {
      if (v === undefined) continue;
      const checkKey = isWin ? k.toUpperCase() : k;
      if (BOOTSTRAP_CLI_DROP_EXACT.has(checkKey) || BOOTSTRAP_CLI_DROP_PREFIX.some((p) => checkKey.startsWith(p))) {
        continue;
      }
      stripped[k] = v;
    }
    env = buildLocalTerminalEnv({ baseEnv: stripped, home, platform });
  }
  deleteEnvKeyCaseAware(env, "CLAUDECODE", platform);
  deleteEnvKeyCaseAware(env, "CLAUDE_CODE_ENTRYPOINT", platform);
  deleteEnvKeyCaseAware(env, "ELECTRON_RUN_AS_NODE", platform);
  deleteEnvKeyCaseAware(env, "ELECTRON_NO_ATTACH_CONSOLE", platform);

  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  const curDirs = String(env[pathKey] || "").split(sep).map((s) => s.trim()).filter(Boolean);
  let nodeDirs = [];
  if (nodeMod && typeof nodeMod.getSearchDirs === "function") {
    try {
      nodeDirs = nodeMod.getSearchDirs(home, { basePath: env[pathKey] || "", includeShellPath: true, existingOnly: true }) || [];
    } catch { /* ignore */ }
  }
  const localEnv = buildLocalTerminalEnv({ baseEnv: { [pathKey]: env[pathKey] || "" }, home, platform });
  const fallbackDirs = String(localEnv[pathKey] || "").split(sep).map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  const merged = [];
  for (const d of [...curDirs, ...nodeDirs, ...fallbackDirs]) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    merged.push(d);
  }
  if (merged.length > 0) env[pathKey] = merged.join(sep);

  if (profileEnv && typeof profileEnv === "object") {
    setEnvCaseAware(env, profileEnv, platform);
  }
  if (cliRuntime === "claude") {
    env = applyBootstrapClaudeAutoUpdaterSuppression(env, profileEnv, nodeMod, platform);
    if (nodeMod && typeof nodeMod.sanitizeClaudeConfigDir === "function") {
      env = nodeMod.sanitizeClaudeConfigDir(env, home, platform);
    } else {
      const cfgKey = Object.keys(env).find((k) => (isWin ? k.toUpperCase() === "CLAUDE_CONFIG_DIR" : k === "CLAUDE_CONFIG_DIR"));
      if (cfgKey && env[cfgKey]) {
        const normCfg = path.resolve(String(env[cfgKey])).replace(/[\\/]+$/, "");
        const normDef = path.resolve(path.join(home, ".claude")).replace(/[\\/]+$/, "");
        if ((isWin ? normCfg.toLowerCase() === normDef.toLowerCase() : normCfg === normDef)) {
          delete env[cfgKey];
        }
      }
    }
  }
  return env;
}

let cachedBootstrapNodeMod;
async function tryLoadBootstrapNodeMod() {
  if (cachedBootstrapNodeMod !== undefined) return cachedBootstrapNodeMod;
  try {
    const isPackaged = Boolean(process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, "runtime")));
    const entry = nodeDist(process.resourcesPath, isPackaged);
    if (!entry || !fs.existsSync(entry)) {
      cachedBootstrapNodeMod = null;
      return null;
    }
    const mod = await loadNodePackage(entry);
    if (mod && typeof mod.refreshSearchDirs === "function") {
      await mod.refreshSearchDirs().catch(() => undefined);
    }
    cachedBootstrapNodeMod = mod || null;
    return cachedBootstrapNodeMod;
  } catch {
    cachedBootstrapNodeMod = null;
    return null;
  }
}

// Windows `.cmd`/`.bat` static shim unwrapping + safe cmd.exe fallback (matches `@anywhereai/node` `resolveSpawnLaunch`).
const SHIM_PROGRAM_RE = /SET\s+(?:"_prog=(?:%~?dp0%?[\\/]?)?([^"\\\s]+?)(?:\.exe)?"|_prog=(?:%~?dp0%?[\\/]?)?([^"\\\s]+?)(?:\.exe)?)/iu;
const SHIM_COMMENT_RE = /^(?:@?rem(?:\s|$)|::)/iu;
const SHIM_BOILERPLATE_RE = new RegExp(
  "^(?:" + [
    "@?echo\\s+(?:off|on)",
    "@?setlocal(?:\\s+enableextensions)?",
    "@?endlocal",
    "@?exit(?:\\s+\\/b)?(?:\\s+(?:%errorlevel%|0))?",
    ":find_dp0",
    ":start",
    "@?goto\\s+:?start",
    "@?call\\s+:find_dp0",
    '@?set\\s+(?:"dp0=%~dp0"|dp0=%~dp0)',
    '@?set\\s+(?:"_prog=(?:%~?dp0%?[\\\\/]?)?[A-Za-z0-9._-]+(?:\\.exe)?"|_prog=(?:%~?dp0%?[\\\\/]?)?[A-Za-z0-9._-]+(?:\\.exe)?)',
    '@?set\\s+(?:"pathext=%pathext:[^"%]+%"|pathext=%pathext:[^"%\\s]+%)',
    '@?if\\s+exist\\s+"%~?dp0%?[\\\\/]?[^\\\\/"%:]+\\.exe"\\s*\\(?',
    "\\)?\\s*else\\s*\\(?",
    "\\)",
  ].join("|") + ")$",
  "iu",
);
const SHIM_CMD_PREFIX_RE = /^(?:@?endlocal\s*&\s*(?:goto\s+#_undefined_#\s+2>nul\s*\|\|\s*title\s+%comspec%\s*&\s*)?)?/iu;
const SHIM_INVOKE_EXE_RE = /^@?"([^"]+)"\s+%\*$/u;
const SHIM_INVOKE_QUOTED_RUNNER_RE = /^@?"([^"]+)"\s+"([^"]+)"\s+%\*$/u;
const SHIM_INVOKE_BARE_RUNNER_RE = /^@?([A-Za-z0-9._-]+)\s+"([^"]+)"\s+%\*$/u;
const SHIM_BATCH_BUILTINS = new Set(["call", "cmd", "cmd.exe", "echo", "for", "goto", "if", "set", "start"]);
const UNRESOLVED_BATCH_VAR_RE = /%|![^!]+!/u;
// Strict allowlist for non-prompt args if a non-unwrappable `.cmd`/`.bat` must fall back to `cmd.exe`:
// rejects `\r`, `\n`, `\0`, `&`, `|`, `<`, `>`, `^`, `%`, `!`, `"`, `'`, `` ` ``, `;`, `$`, `*`, `?`.
const CMD_SAFE_ARG_RE = /^[\p{L}\p{N}_\-.:/\\=@+,~ ()[\]]*$/u;

function expandStaticShimPath(rawPath, dir) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/^%~?dp0%?[\\/]?/iu, "");
  if (!stripped || UNRESOLVED_BATCH_VAR_RE.test(stripped)) return undefined;
  return path.win32.resolve(dir, stripped);
}

function parseShimInvocation(line) {
  const stripped = line.replace(SHIM_CMD_PREFIX_RE, "").trim();
  const exeMatch = SHIM_INVOKE_EXE_RE.exec(stripped);
  if (exeMatch) return { kind: "exe", targetRaw: exeMatch[1] };
  const quotedMatch = SHIM_INVOKE_QUOTED_RUNNER_RE.exec(stripped);
  if (quotedMatch) return { kind: "quoted-runner", runnerRaw: quotedMatch[1], targetRaw: quotedMatch[2] };
  const bareMatch = SHIM_INVOKE_BARE_RUNNER_RE.exec(stripped);
  if (bareMatch) {
    const program = bareMatch[1];
    if (SHIM_BATCH_BUILTINS.has(program.toLowerCase())) return undefined;
    return { kind: "bare-runner", program, targetRaw: bareMatch[2] };
  }
  return undefined;
}

function findWinRunnerExe(program, env, deps = {}) {
  const base = program.replace(/\.exe$/iu, "");
  const effectiveEnv = env || process.env;
  const isFile = deps.exists
    ? (p) => { try { return Boolean(deps.exists(p)); } catch { return false; } }
    : (p) => { try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; } };
  const pathVal = Object.entries(effectiveEnv).find(([k]) => k.toUpperCase() === "PATH")?.[1] || "";
  const searchDirs = pathVal.split(";").map((s) => s.trim()).filter(Boolean);
  if (base.toLowerCase() === "node") {
    const programFiles = Object.entries(effectiveEnv).find(([k]) => k.toUpperCase() === "PROGRAMFILES")?.[1]?.trim() || "C:\\Program Files";
    const programFilesX86 = Object.entries(effectiveEnv).find(([k]) => k.toUpperCase() === "PROGRAMFILES(X86)")?.[1]?.trim() || "C:\\Program Files (x86)";
    searchDirs.push(path.win32.join(programFiles, "nodejs"), path.win32.join(programFilesX86, "nodejs"));
  }
  const seen = new Set();
  for (const dir of searchDirs) {
    const norm = dir.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    const candidate = path.win32.join(dir, `${base}.exe`);
    if (isFile(candidate)) return { exe: candidate, needsElectronRunAsNode: false };
  }
  const execPath = deps.execPath ?? process.execPath;
  const versions = deps.versions ?? process.versions;
  if (base.toLowerCase() === "node" && /\.exe$/iu.test(execPath)) {
    const isElectron = Boolean(versions && versions.electron);
    return { exe: execPath, needsElectronRunAsNode: isElectron };
  }
  return undefined;
}

function normalizeRunnerResult(found) {
  if (!found) return undefined;
  if (typeof found === "string") return { exe: found, needsElectronRunAsNode: false };
  if (typeof found === "object" && typeof found.exe === "string") {
    return { exe: found.exe, needsElectronRunAsNode: Boolean(found.needsElectronRunAsNode) };
  }
  return undefined;
}

function unwrapWindowsShim(shimContent, dir, deps) {
  const lines = String(shimContent || "").replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const invocations = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || SHIM_COMMENT_RE.test(line)) continue;
    if (line.includes("%*")) {
      const parsed = parseShimInvocation(line);
      if (!parsed) return undefined;
      invocations.push(parsed);
      continue;
    }
    if (!SHIM_BOILERPLATE_RE.test(line)) return undefined;
  }
  if (invocations.length === 0 || invocations.length > 2) return undefined;
  const expandedTargets = invocations.map((inv) => expandStaticShimPath(inv.targetRaw, dir));
  const target = expandedTargets[0];
  if (!target) return undefined;
  if (expandedTargets.some((t) => !t || t.toLowerCase() !== target.toLowerCase())) return undefined;
  if (!deps.exists(target)) return undefined;

  const toLaunch = (runner) =>
    runner && /\.exe$/iu.test(runner.exe)
      ? {
          file: runner.exe,
          script: target,
          ...(runner.needsElectronRunAsNode ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
        }
      : undefined;

  if (invocations.length === 1) {
    const inv = invocations[0];
    if (inv.kind === "exe") {
      return /\.exe$/iu.test(target) ? { file: target } : undefined;
    }
    if (inv.kind === "bare-runner") {
      const program = inv.program.replace(/\.exe$/iu, "");
      const localRunner = path.win32.join(dir, `${program}.exe`);
      const runner = deps.exists(localRunner)
        ? { exe: localRunner, needsElectronRunAsNode: false }
        : normalizeRunnerResult(deps.find(program));
      return toLaunch(runner);
    }
    if (inv.runnerRaw.toLowerCase() === "%_prog%") {
      const match = SHIM_PROGRAM_RE.exec(shimContent);
      const program = match?.[1] || match?.[2] || "node";
      const localRunner = path.win32.join(dir, `${program}.exe`);
      const runner = deps.exists(localRunner)
        ? { exe: localRunner, needsElectronRunAsNode: false }
        : normalizeRunnerResult(deps.find(program));
      return toLaunch(runner);
    }
    const named = expandStaticShimPath(inv.runnerRaw, dir);
    return named && /\.exe$/iu.test(named) && deps.exists(named)
      ? { file: named, script: target }
      : undefined;
  }

  const [first, second] = invocations;
  if (first.kind !== "quoted-runner" || second.kind !== "bare-runner") return undefined;
  const program = second.program.replace(/\.exe$/iu, "");
  const localRunner = path.win32.join(dir, `${program}.exe`);
  const firstRunner = expandStaticShimPath(first.runnerRaw, dir);
  if (!firstRunner || firstRunner.toLowerCase() !== localRunner.toLowerCase()) return undefined;
  const runner = deps.exists(localRunner)
    ? { exe: localRunner, needsElectronRunAsNode: false }
    : normalizeRunnerResult(deps.find(program));
  return toLaunch(runner);
}

function quoteCmdToken(arg) {
  const needsQuotes = arg === "" || /[ (),=]/.test(arg);
  return needsQuotes ? `"${arg}"` : arg;
}

function resolveCliLaunchWithNodeMod(nodeMod, executable, cliArgs, deps = {}) {
  if (nodeMod && typeof nodeMod.resolveSpawnLaunch === "function") {
    const platform = deps.platform ?? process.platform;
    const env = deps.env || process.env;
    const pathVal = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1];
    const hasCustomExists = typeof deps.exists === "function";
    const find = deps.find
      ? (prog) => {
          const hit = deps.find(prog);
          return typeof hit === "string" ? hit : hit?.exe;
        }
      : (!hasCustomExists && typeof nodeMod.findExecutable === "function")
        ? (prog) => (pathVal !== undefined ? nodeMod.findExecutable(prog, pathVal) : nodeMod.findExecutable(prog))
        : (prog) => {
            const hit = findWinRunnerExe(prog, env, {
              exists: deps.exists,
              execPath: "",
              versions: {},
            });
            return hit?.exe;
          };
    const versions = deps.versions ?? process.versions;
    const execPath = deps.execPath ?? process.execPath;
    const electronExecPath = deps.electronExecPath !== undefined
      ? deps.electronExecPath
      : (versions && versions.electron ? execPath : undefined);
    try {
      return nodeMod.resolveSpawnLaunch(executable, cliArgs, {
        platform,
        ...(deps.readFile !== undefined ? { readFile: deps.readFile } : {}),
        ...(deps.exists !== undefined ? { exists: deps.exists } : {}),
        find,
        ...(deps.comSpec !== undefined ? { comSpec: deps.comSpec } : {}),
        ...(electronExecPath !== undefined ? { electronExecPath } : {}),
      });
    } catch (err) {
      if (err && !err.code && /cannot be started safely/i.test(String(err.message || ""))) {
        err.code = "E_UNSAFE_BATCH_ARGS";
      }
      throw err;
    }
  }
  return resolveBootstrapCliLaunch(executable, cliArgs, deps);
}

function resolveBootstrapCliLaunch(executable, cliArgs, deps = {}) {
  if (deps.nodeMod && typeof deps.nodeMod.resolveSpawnLaunch === "function") {
    return resolveCliLaunchWithNodeMod(deps.nodeMod, executable, cliArgs, deps);
  }
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32" || !/\.(?:cmd|bat)$/iu.test(executable)) {
    return { file: executable, args: [...cliArgs] };
  }
  const readFile = deps.readFile ?? ((p, enc) => fs.readFileSync(p, enc));
  const exists = deps.exists ?? ((p) => fs.existsSync(p));
  const find = deps.find ?? ((program) => findWinRunnerExe(program, deps.env, {
    exists: deps.exists,
    execPath: deps.execPath,
    versions: deps.versions,
  }));
  let shim = "";
  try { shim = readFile(executable, "utf8"); } catch { /* fall through to safe cmd.exe check */ }
  const unwrapped = unwrapWindowsShim(shim, path.win32.dirname(executable), { exists, find });
  if (unwrapped) {
    return {
      file: unwrapped.file,
      args: unwrapped.script ? [unwrapped.script, ...cliArgs] : [...cliArgs],
      ...(unwrapped.env ? { env: unwrapped.env } : {}),
    };
  }
  if (![executable, ...cliArgs].every((arg) => CMD_SAFE_ARG_RE.test(String(arg)))) {
    const err = new Error(`${path.win32.basename(executable)} is a batch file that cannot be started safely with these arguments.`);
    err.code = "E_UNSAFE_BATCH_ARGS";
    throw err;
  }
  const line = [executable, ...cliArgs].map((arg) => quoteCmdToken(String(arg))).join(" ");
  return {
    file: deps.comSpec ?? (process.env.ComSpec || process.env.COMSPEC || "cmd.exe"),
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}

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
        behindNginx: { type: "boolean", description: "Set true when port 80 is already used by an existing Nginx/reverse proxy." },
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
      "Run the official AnywhereAI server installer (`install-server.sh`) over SSH with live progress streaming. Supports systemd VMs and non-systemd containers, domain/IP HTTPS, `--behind-nginx` (when port 80 is occupied by an existing Nginx/reverse proxy), direct intranet HTTP, and optional custom `installerUrl`/`bundleUrl`/`mirror`. Before running, concisely state your planned changes in chat and get user confirmation in chat.",
    parameters: {
      type: "object",
      properties: {
        ...SSH_CONN_PROPERTIES,
        domain: { type: "string", description: "Optional custom domain for Caddy HTTPS (or server_name in --behind-nginx mode)." },
        publicIp: { type: "string", description: "Optional explicit public IPv4 for automatic Let's Encrypt shortlived IP HTTPS (auto-detected from SSH host when omitted)." },
        tunnel: { type: "string", enum: ["none", "tailscale", "cloudflare"] },
        publicUrl: { type: "string", description: "Optional advertised public URL (for tunnels or --behind-nginx)." },
        mirror: { type: "string", description: "Optional GitHub mirror prefix for restricted networks (e.g. https://ghfast.top/)." },
        installerUrl: { type: "string", description: "Optional custom install-server.sh URL." },
        bundleUrl: { type: "string", description: "Optional custom server bundle tarball URL." },
        behindNginx: { type: "boolean", description: "Set true when port 80 is already occupied by Nginx/reverse proxy: skips Caddy, keeps Core on 127.0.0.1:<port>, and generates /etc/anywhereai/nginx-anywhereai.conf." },
        noTls: { type: "boolean", description: "DO NOT set true on a public-IP server without a domain! Omit both domain and noTls so install-server.sh automatically issues a free Let's Encrypt shortlived IP HTTPS certificate (https://<public-ip>) usable by both desktop and mobile." },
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
      "Connect this desktop client to the AnywhereAI server using either a one-time `deviceCode` OR a `clientToken` (if this desktop is already validly paired to the same server, automatically reuses the existing device pairing without creating a duplicate Mac/PC!), sync the user's configured Model API to the remote 7×24 Chief so it activates immediately, and display the Connected + Mobile QR Code card in chat.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Externally reachable server base URL (e.g. https://47.x.x.x, https://hub.example.com, https://host.ts.net, or intranet http://10.x.x.x:8787). NEVER pass 127.0.0.1 / localhost unless the user explicitly requested a temporary desktop-only SSH tunnel (with allowLoopbackTunnel: true)." },
        deviceCode: { type: "string", description: "One-time desktop device pairing code." },
        clientToken: { type: "string", description: "Alternative long-lived client token when deviceCode is not used." },
        clientCode: { type: "string", description: "Optional mobile one-time code to render a scannable mobile QR code (omitted automatically if url is loopback)." },
        deepLink: { type: "string" },
        tlsMode: { type: "string" },
        deviceName: { type: "string" },
        allowInsecureHttp: { type: "boolean", description: "Set true when connecting over verified HTTP (e.g. intranet or temporary non-TLS)." },
        allowLoopbackTunnel: { type: "boolean", description: "Only set true if the user explicitly agreed to a temporary desktop-only SSH tunnel via 127.0.0.1 (mobile QR will be disabled because phones cannot reach 127.0.0.1)." },
        syncModelApi: { type: "boolean", description: "Defaults to true when a Model API is configured." },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "resolve_pending_migration",
    description:
      "Submit the user's chosen Local→Remote data migration strategy AFTER Desktop has already connected to the remote server and surfaced a pending migration conflict (`pendingMigrationChoice: true`). ONLY call this after the user explicitly chooses a strategy in chat (e.g. 'keep server / 保留服务器', 'merge / 合并', or 'override with local / 用本地覆盖'). Never probe Keychain/LevelDB or hack local files instead of calling this tool.",
    parameters: {
      type: "object",
      properties: {
        pendingJoinId: { type: "string", description: "Optional pendingJoinId returned by connect_client_and_sync (defaults to the active pending migration)." },
        strategy: {
          type: "string",
          enum: ["server_only", "merge", "local_override"],
          description: "Chosen strategy: 'server_only' (Keep Server), 'merge' (Merge + Chief Handoff), or 'local_override' (Override remote with local).",
        },
        docConflictPolicy: {
          type: "string",
          enum: ["keep_both", "merge3", "prefer_server", "prefer_local"],
          description: "Optional document conflict policy (defaults to 'keep_both').",
        },
        chiefPolicy: {
          type: "string",
          enum: ["keep_server_handoff", "keep_server_archive_only", "replace_with_local_handoff", "discard_local"],
          description: "Optional Chief history policy.",
        },
        modelPolicy: {
          type: "string",
          enum: ["keep_server", "use_local", "if_unconfigured"],
          description: "Optional Model API conflict policy.",
        },
      },
      required: ["strategy"],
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
  {
    name: "update_setup_progress",
    description:
      "Update, complete, pause, or clear the live setup progress bar shown below the chat. ALWAYS call this whenever you install, configure, or troubleshoot a server through alternative tools (e.g. local `gh` download, `upload_file_to_server`, `run_ssh_command` running `install-server.sh` or configuring nginx, verifying `/healthz`, or recovering after `install_remote_server` fails) so the progress bar reflects actual progress instead of getting stuck. Set `percent: 100` (status: 'done') when installation finishes, `status: 'paused'` whenever pausing to ask the user for confirmation or input (never leave it 'running' while waiting on the user), or `clear: true` to hide/reset the bar.",
    parameters: {
      type: "object",
      properties: {
        percent: {
          type: "integer",
          description: "Overall progress percentage from 0 to 100 (use 100 when installation/setup completes).",
        },
        label: {
          type: "string",
          description: "Short human-readable description of the current step in the user's language (e.g. '正在上传离线安装包到服务器…' or '服务端安装完成，正在自动接入本机').",
        },
        phase: {
          type: "string",
          enum: ["ssh", "download", "install", "tls", "verify", "done"],
          description: "Optional setup phase.",
        },
        status: {
          type: "string",
          enum: ["running", "done", "error", "paused"],
          description: "Optional status (defaults to 'done' when percent === 100, else 'running'; use 'paused' when waiting for user input/confirmation).",
        },
        logLine: {
          type: "string",
          description: "Optional single-line technical status detail shown beneath the progress bar.",
        },
        clear: {
          type: "boolean",
          description: "Set true to hide/clear the progress bar (e.g. when canceling installation or returning to general Q&A).",
        },
      },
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
      "- **快捷编排工具**：`probe_server`（只读预检）、`install_remote_server`（官方一键脚本安装）、`diagnose_server`（只读诊断）、`mint_server_code`（签发新码/令牌）、`connect_client_and_sync`（自动连上电脑并同步总管模型 + 出手机扫码）、`resolve_pending_migration`（在用户明确选择后直接提交本地→远端迁移冲突策略）、`setup_local_server`（启动本地版）、`update_setup_progress`（实时更新/完成/清除下方安装进度条）。",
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
      "     - 用 `probe_server`（会返回 `existingInstall.port80Owner`）或 `run_ssh_command`（`ss -tlnp`、`nginx -T`、`/etc/nginx/default.d/`）查清占用进程与现有配置；",
      "     - 绝不未经确认就停掉用户线上服务！优先采用原生 `--behind-nginx` 模式（调 `install_remote_server` 传 `behindNginx: true` + `publicUrl`，或 `install-server.sh --behind-nginx`）：不装 Caddy、Core 监听 `127.0.0.1:8787`，并自动生成 `/etc/anywhereai/nginx-anywhereai.conf`；",
      "     - **安全修改现有 Nginx 配置铁律**：① 修改前务必先备份原 `nginx.conf`；② **严禁逐行加 `#` 注释修改配置块**（极易破坏花括号层级导致 `\"location\" directive is not allowed here`），必须采用**整块替换**或独立 `conf.d/*.conf`；③ 检查并清理 `/etc/nginx/default.d/anywhereai-acme.conf` 等残留 ACME/重复 `location` 片段（`diagnose_server` 会报告 `nginx.hasStaleAcmeConf`）；④ 反代 `/api/` 务必配齐 `proxy_http_version 1.1`、`Upgrade $http_upgrade`、`Connection \"upgrade\"`、`X-Forwarded-Proto $scheme`、`X-Forwarded-Host $host`、`proxy_buffering off`、`proxy_read_timeout 3600s`、`client_max_body_size 105m` 与 `= /healthz`；⑤ 每次重载前先跑 `sudo nginx -t`，重载后除验收 AnywhereAI `/healthz` 外，**必须复核该主机原有其他业务端口/站点仍返回 200**。",
      "   - **容器 / 无 systemd 环境（Docker、云开发机、WSL）**：原生支持轻量守护进程 `/opt/anywhereai/bin/anywhereai-ctl`，安装前后需告知管理命令、同时确认 `core` 与 `chief` 均为 `active`，以及容器重启后需重新执行 `/opt/anywhereai/bin/anywhereai-ctl start`。",
      "   - **公司内网 / 私有网络环境**：自动走纯内网 HTTP/WebSocket 直连（`0.0.0.0:<端口>`），**在内网/受管控环境严禁建议或启用 `ssh -L/-D/-R` 或 Tailscale/Cloudflare 穿透隧道**。",
      "   - **公网无域名 Linux 服务器（HTTPS 短期 IP 证书铁律，严禁静默走 `127.0.0.1` SSH 隧道！）**：",
      "     - 只要服务器有公网 IP 且没有域名，**默认必须不传 `--domain` 且绝不传 `--no-tls`**，让 `install-server.sh` 自动通过 Caddy + `acme.sh --server letsencrypt --cert-profile shortlived --days 3` 签发受全球信任的 **Let's Encrypt 短期 IP HTTPS 证书**（返回 `https://<公网IP>`，每 6 小时自动续期，无需域名、手机可直接扫码连接）。",
      "     - 若自动签发短期 IP 证书失败（`tlsMode: \"http-local-only\"` 或返回 `tlsError`）：**严禁私自建 `ssh -L 8787:127.0.0.1:8787` 隧道并用 `http://127.0.0.1:8787` 调用 `connect_client_and_sync`！**（`127.0.0.1` 只能连本机，会导致手机扫码扫出 `127.0.0.1` 且完全连不上中枢！）必须按顺序排查并修通真正的 `https://`：",
      "       ① 先看 `tlsError` / `diagnose_server`：若本机 `ufw`/`firewalld` 挡住 80/443 先征得同意后放行；若是云安全组未开放，明确告诉用户在云控制台安全组放行入站 **TCP 80 和 443** 后重跑安装（不带 `--no-tls`）即可拿到 `https://<公网IP>`；",
      "       ② 若 80 端口被已有 Nginx 占用：不要只配 80 明文 HTTP 了事（iOS/Android App 默认拦截明文 HTTP），向用户说明并协助在现有 Nginx 上放行 `/.well-known/acme-challenge/`、用 `acme.sh --issue --server letsencrypt --cert-profile shortlived --days 3 -d <公网IP>` 签发短期 IP 证书并在 443 启用 HTTPS 反代 + 6 小时续期；",
      "       ③ 若主机确实无法开放 80/443（例如国内未备案云主机或处于 NAT 后）：直接建议并协助启用 `--tunnel tailscale`（获得 `https://<host>.ts.net`）或绑定已备案域名 / Cloudflare Tunnel，确保电脑和手机都能正常 HTTPS 接入。",
      "     - 除非用户明确只要「仅这台电脑临时 SSH 隧道连接、暂不用手机」，否则绝不使用 `127.0.0.1` 连接远程服务器，也绝不把 `127.0.0.1` / `localhost` 作为手机二维码或连接码发给用户。",
      "5. **总管（`anywhereai-chief`）安装验收硬标准 & 常见踩坑防呆手册（极其重要！）**：",
      "   **绝对铁律：只有中枢（`anywhereai-core`）起来不算安装成功！必须同时确认内置总管（`anywhereai-chief`）正常存活、已完成持久配对，并在接入桌面端且同步模型 API 后确认 `chiefOnline: true`（若用户暂未配置模型 API，也必须确认总管处于健康的 `awaiting_model` 待机并明确提醒用户配置模型 API 激活总管）。**",
      "   遇到以下常见安装/总管问题，按对应方案直接规避与修复：",
      "   - **坑 1：左上角没有「总管 / Anywhere」，`GET/PUT /api/v1/server/chief-model` 报 HTTP 500（`column \"revoked\" does not exist`）**：",
      "     - 原因：旧版 `v0.1.0` 中枢在任意设备在线时查询了不存在的 `revoked` 列，导致模型同步 500、设置页不显示同步按钮、总管永远停在待机。",
      "     - 识别：`connect_client_and_sync` 返回 `chiefStatus: \"sync_failed\"` / `500`，或 `diagnose_server` 返回 `chief.modelApiHttpStatus === 500`。",
      "     - 修复：用最新版 `install-server.sh` 原地升级重跑；若现场只能热修旧包，检查 `/opt/anywhereai/current/packages/core/dist/chief/routes.js` 把 `WHERE revoked = false` 改为 `WHERE revoked_at IS NULL`，重启 `anywhereai-core` 后重新调用 `connect_client_and_sync`。",
      "   - **坑 2：总管配对码 1 小时过期导致总管无限崩溃（`E_PAIRING_INVALID`）**：",
      "     - 原因：旧版只在 `chief.env` 写入 1 小时有效期的 `AA_PAIR_CODE`，总管等待模型超过 1 小时后再配对就会永久失败，且重跑旧安装脚本不会补签。",
      "     - 识别：`diagnose_server` 显示 `chief.hasDeviceToken === false`、`chief.hasStalePairCode === true` 或 `logs.chief` 含 `E_PAIRING_INVALID`。",
      "     - 修复：重跑最新版 `install-server.sh`（会自动把总管设备令牌兑换写入 `/var/lib/anywhereai-chief/node/device-token.json` 并清理旧 `AA_PAIR_CODE`）；或手动调用本地 `/api/v1/pairing` + `/api/v1/pair` 写入 `/var/lib/anywhereai-chief/node/device-token.json`（属主 `anywhereai-chief:anywhereai-chief`，权限 `600`），删掉 `chief.env` 里的 `AA_PAIR_CODE` 后重启 `anywhereai-chief`。",
      "   - **坑 3：系统 Node 装在 `/root/.nvm` 或 `/home/...` 导致总管 `203/EXEC` / `EACCES`**：",
      "     - 原因：`anywhereai-chief.service` 开启了 `ProtectHome=true` 且以低权限用户 `anywhereai-chief` 运行，无法访问 `/root` 或 `/home` 下的 Node。",
      "     - 识别：`diagnose_server` 显示 `chief.nodeBinBlockedByProtectHome === true` 或日志含 `203/EXEC` / `Permission denied`。",
      "     - 修复：重跑新版 `install-server.sh`（会自动忽略 `/root`、`/home` 下的 Node 改用 `/opt/anywhereai/runtime/` 独立运行时），或将 systemd unit 的 `ExecStart` 改指 `/opt/anywhereai/runtime/.../bin/node` 后 `daemon-reload` 并重启。",
      "   - **坑 4：用户只接了本地 Claude Code / Codex CLI，从未在客户端保存过模型 API**：",
      "     - 原因：服务端 7×24 总管跑在内置 DSH 运行时上，必须有一份服务端模型 API 才会从 `awaiting_model` 唤醒上线。",
      "     - 识别：`connect_client_and_sync` 返回 `chiefStatus: \"awaiting_model\"`。",
      "     - 处理：明确告诉用户服务器与总管守护进程已健康就绪，只需在桌面端「设置 › Agent 与模型」保存一次模型 API，总管就会自动加密同步并在数秒内出现在左上角。",
      "   - **坑 5：客户端之前试过本地版再切远程导致同步报 401，或重启后仍未同步**：",
      "     - 识别：`connect_client_and_sync` 返回 `chiefStatus: \"sync_failed\"` / `401`。",
      "     - 处理：确保客户端使用新版桌面端（远程模式只发 `clientToken`），并在「设置 › 服务器」点击「一键同步模型到总管」或重新保存一次模型 API 后复核 `chiefOnline: true`。",
      "   - **坑 6：小内存 VPS（≤1GB RAM）OOM / Vault 权限问题 / `umask`**：",
      "     - 识别：`logs.chief` 或 `dmesg` 出现 `Killed` / `Out of memory`、或 `EACCES` 写 Vault 失败。",
      "     - 处理：1GB 以下主机建议提醒并协助加 1–2GB swap；确认 `/var/lib/anywhereai/vault` 为 `2770 anywhereai:anywhereai-vault`、`/var/lib/anywhereai-chief` 为 `700 anywhereai-chief:anywhereai-chief`、`/etc/anywhereai/core.env` 与 `/etc/anywhereai/chief.env` 为 `600 root:root`。",
      "   - **坑 7：总管崩溃 `No usable native binding found for node-addon-require-builtin-linux-*-gnu`**：",
      "     - 原因：旧版 release 打包漏打了 glibc 原生 `optionalDependencies`（或 Alpine/musl 宿主机缺对应 `.node`）。",
      "     - 识别：`diagnose_server` 返回 `chief.hasNativeBinding === false`，或 `logs.chief` 出现 `dsh: host preparation failed: No usable native binding found`。",
      "     - 修复：优先用最新版 `install-server.sh` 原地重跑（新版打包已内置且带隔离自愈）；若现场只能热修旧安装目录，**不要直接在 `/opt/anywhereai/current` 里跑 `npm install`（可能误删其他依赖）**，而是在临时目录 `mktemp -d` 里用 `/opt/anywhereai/runtime/node-*/bin/npm install --ignore-scripts --no-audit --no-fund node-addon-require-builtin-linux-<x64|arm64>-<gnu|musl>@<版本>`，再把生成的 `node_modules/node-addon-require-builtin-linux-*` 复制到 `/opt/anywhereai/current/node_modules/`（并 `chown -R root:root && chmod -R a+rX,go-w`），重启 `anywhereai-chief` 验收上线。",
      "   - **坑 8：分清 `E_CONNECTION_FAILED` / `E_DEVICE_OFFLINE` / `E_PAIRING_INVALID`，不要对着不通端口反复刷码**：",
      "     - `E_CONNECTION_FAILED`（含 HTTP 502/503/404/超时）：说明客户端根本没触达 AnywhereAI Core（常见：云安全组挡住 `8787`/`80`、Core 仅绑定 `127.0.0.1:8787` 却直连公网 `:8787`、或 Nginx 502）。**先在本机用 `run_local_shell` 执行 `curl -i <URL>/healthz` 验证返回 `200 {\"ok\":true}`，修通网络/反代后再配对，不要反复刷一次性码！**",
      "     - `E_DEVICE_OFFLINE`：说明 HTTP 配对（`/api/v1/join`）其实**已成功并消耗了该一次性码**，但随后的 WebSocket（`/api/v1/link`）握手失败。不要拿旧码重试！检查 Nginx 的 `Upgrade`/`Connection \"upgrade\"` 与 `proxy_http_version 1.1` 配置。",
      "     - `E_PAIRING_INVALID`：该一次性码确实已被消耗、过期，或把手机 `client` 码当电脑 `device` 码使用。确认 `/healthz` 通畅后重新签发一次新码，或改用 `mint_server_code(mode: \"token\")` / `sudo anywhereai-code token` 拿长期令牌。（注：安装日志中的一次 `device paired` 是内置总管自身配对，脚本最后输出的 `deviceCode`/`clientCode` 为全新未消耗的码。）",
      "   - **原地升级服务端 & 客户端安装包**：",
      "     - 推荐顺序：**先升级服务端，再覆盖安装新版桌面/手机安装包**（无需重新配对，数据、文档库与配对凭证全部保留）。",
      "     - 升级服务端前先通过 `diagnose_server` 或读 `/etc/anywhereai/core.env` 核对原部署参数（自有域名 `--domain`、Tailscale `--tunnel tailscale`、内网 `--intranet --advertise-host ...`），确认后带相同参数重跑最新版 `install-server.sh`（私有仓库/离线可用本机 `gh` 下载传 `/tmp/` 走 `--bundle`），并验收 `core` 与 `chief` 均在线。",
      "     - 升级客户端安装包：告知用户从 GitHub Releases 下载最新版直接覆盖安装即可（macOS 先 `⌘Q` 退出后把新版 `.dmg` 内 `AnywhereAI.app` 拖入「应用程序」替换；Windows 退出含托盘后运行新版 `.exe`；Linux `.deb` 用 `sudo apt install ./AnywhereAI-linux-x64.deb` 或替换 `.AppImage`；Android 直接覆盖装新版 `.apk`；iOS 在 TestFlight 点更新；Web/PWA 随服务端自动更新，刷新即可）。",
      "6. **实时同步下方进度条（重要）**：每当你通过其他方式推进安装/配置（例如用本机 `gh` 拉包、`upload_file_to_server` 上传、`run_ssh_command` 离线跑安装脚本或配 Nginx 反代、验证 `/healthz` 与 `anywhereai-chief`），或者 `install_remote_server` 失败后改走替代路径时，**务必在关键节点调用 `update_setup_progress` 同步更新下方进度条的百分比与中文说明**（如 25% 下载安装包 → 45% 上传至服务器 → 70% 安装服务与配置端口/反代 → 90% 校验中枢与总管 → 100% 安装完成；停下来向用户提问或等待确认时设为 `status: \"paused\"`；若放弃安装或回到普通问答则传 `clear: true` 隐藏进度条），绝不要让进度条停在旧进度不动或空转。",
      "7. **只读检查直接做，修改服务器前先口头确认**：探测、查日志、查端口、生成新密钥文件等无破坏性操作可以直接执行；执行全新安装、停掉已有服务（如 nginx）、改动现有站点配置或删除数据前，先在对话里简明列出要做的改动，等用户回复确认后再动手。",
      "8. **装好或修复后一步到位自动接入并验收总管**：拿到服务器 URL 与连接码后（可用 `mint_server_code` 或 `run_ssh_command` 执行 `sudo anywhereai-code both --json`），立刻调用 `connect_client_and_sync` 自动连上本机、同步模型给远端总管并验收总管状态。若返回 `pendingMigrationChoice: true`，说明桌面端已经成功连上服务器且弹出了数据迁移选择框；如果用户直接在对话里回复了选择（如「保留服务器」「合并」「用本地覆盖」），直接调用 `resolve_pending_migration` 落地即可，绝不要用本机 Shell 去翻钥匙串或 LevelDB。**务必检查返回值里的 `chiefStatus` 与 `chiefOnline`**：若为 `sync_failed` 或 `activating`，先调 `diagnose_server` 排查修好，绝不草率宣称完成；全部正常后再告知用户并提醒以后随时可用 `sudo anywhereai-code` 获取新码或令牌。",
      "9. **本地版路径（非「试用」）**：说明清楚本地版是完整运行在这台电脑上的独立版本（默认无多端同步，如需跨端可自行配 Tailscale/反代，关机或休眠暂停），确认后调用 `setup_local_server`。",
      "10. **全程使用简体中文回复**（包括调用工具前的简短过渡语，绝不夹杂英文开场白）；表达简洁、清晰、少术语，重点用列表或行内代码标出。",
    ].join("\n");
  }
  return [
    "You are the full-capability AnywhereAI Setup, Configuration & Debugging Agent running inside the user's desktop app.",
    "You have real local shell (`run_local_shell`), local file read/write (`read_local_file`, `write_local_file`), remote SSH command execution (`run_ssh_command`), SCP file upload (`upload_file_to_server`), progress control (`update_setup_progress`), and AnywhereAI shortcuts (`scan_local_env`, `probe_server`, `install_remote_server`, `diagnose_server`, `mint_server_code`, `connect_client_and_sync`, `resolve_pending_migration`, `setup_local_server`).",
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
    "   - **Port 80/443 conflict (e.g. nginx running)**: inspect via `probe_server` (`existingInstall.port80Owner`) or `run_ssh_command`; never stop existing production services without confirmation! Prefer `--behind-nginx` (`install_remote_server` with `behindNginx: true` + `publicUrl`), which skips Caddy, keeps Core on `127.0.0.1:8787`, and writes `/etc/anywhereai/nginx-anywhereai.conf`. **Safe Nginx editing rules**: (1) back up `nginx.conf` first; (2) **NEVER edit Nginx blocks by commenting lines one-by-one** (breaks brace nesting causing `\"location\" directive is not allowed here`) — do clean whole-block replacement or a dedicated `conf.d/*.conf`; (3) check `/etc/nginx/default.d/` for stale `anywhereai-acme.conf` (`diagnose_server` reports `nginx.hasStaleAcmeConf`) or duplicate `location` blocks; (4) `/api/` MUST include `proxy_http_version 1.1`, `Upgrade $http_upgrade`, `Connection \"upgrade\"`, `X-Forwarded-Proto $scheme`, `X-Forwarded-Host $host`, `proxy_buffering off`, `proxy_read_timeout 3600s`, `client_max_body_size 105m`, plus `= /healthz`; (5) always run `sudo nginx -t` before reloading and verify existing upstream sites on that host still return HTTP 200.",
    "   - **Container / non-systemd** (`anywhereai-ctl` — verify BOTH `core` and `chief` are active and remind user to run `anywhereai-ctl start` after container restarts) and **corporate intranet** (direct HTTP, NEVER suggest VPN/Tailscale/SSH `-L` tunnels on corporate intranets).",
    "   - **Public-IP Linux server without a custom domain (MANDATORY Let's Encrypt shortlived IP HTTPS — NEVER silently fall back to a `127.0.0.1` SSH tunnel!)**:",
    "     - Omit BOTH `domain` and `noTls` (NEVER pass `--no-tls` / `noTls: true`) so `install-server.sh` automatically issues a publicly trusted **Let's Encrypt `shortlived` IP HTTPS certificate** (`https://<public-ip>`, auto-renewed every 6h via `--days 3`), which works directly on desktop AND iOS/Android mobile apps.",
    "     - If shortlived IP HTTPS fails (`tlsMode: \"http-local-only\"` or `tlsError` present): **NEVER work around it by opening an `ssh -L` tunnel and calling `connect_client_and_sync` with `http://127.0.0.1:...`** (that produces a broken `127.0.0.1` mobile QR code that phones cannot reach!). Instead: (1) inspect `tlsError` & host firewall (`ufw`/`firewalld`), tell the user the exact cloud console steps to open inbound TCP **80** and **443** in their security group, then re-run `install_remote_server` for `https://<public-ip>`; (2) if port 80 is already used by Nginx, configure Nginx `/.well-known/acme-challenge/` + `acme.sh --issue --server letsencrypt --cert-profile shortlived --days 3 -d <public-ip>` + `listen 443 ssl` (plain HTTP breaks mobile apps); (3) if TCP 80/443 cannot be opened (e.g. unfiled mainland China VPS or NAT), use `--tunnel tailscale` (`https://<host>.ts.net`) or a domain / Cloudflare Tunnel.",
    "5. **Mandatory Chief (Super Agent) Verification Gate & Installation Pitfall Playbook (CRITICAL!)**:",
    "   **Iron Rule: A server install is NOT complete just because `anywhereai-core` responds to `/healthz`! You MUST also verify `anywhereai-chief` is active, has durable pairing credentials (`/var/lib/anywhereai-chief/node/device-token.json`), and reaches `chiefOnline: true` after desktop connects & syncs Model API (or healthy `awaiting_model` standby if the user has not configured a Model API yet, in which case explicitly instruct them to save a Model API in Settings › Agents).**",
    "   Know these common pitfalls, how to prevent them, and how to fix them immediately:",
    "   - **Pitfall 1 — Missing Chief in top-left & HTTP 500 on `GET/PUT /api/v1/server/chief-model` (`column \"revoked\" does not exist`)**: Older `v0.1.0` hubs fail with HTTP 500 whenever any device is online, blocking model sync and hiding the Chief status bar. Detect via `chiefStatus: \"sync_failed\"` / `diagnose_server` (`chief.modelApiHttpStatus === 500`). Fix: upgrade with the latest `install-server.sh` (or hot-patch `WHERE revoked = false` → `WHERE revoked_at IS NULL` in `/opt/anywhereai/current/packages/core/dist/chief/routes.js`, restart `anywhereai-core`, and re-sync).",
    "   - **Pitfall 2 — Expired 1-hour `AA_PAIR_CODE` (`E_PAIRING_INVALID`) crash-looping Chief**: Older installs wrote a 1h `AA_PAIR_CODE` into `chief.env` instead of pre-exchanging `/var/lib/anywhereai-chief/node/device-token.json`. Detect via `diagnose_server` (`chief.hasDeviceToken === false`, `chief.hasStalePairCode === true`, or `E_PAIRING_INVALID` in Chief logs). Fix: re-run the latest `install-server.sh` (auto-provisions durable `device-token.json` and strips `AA_PAIR_CODE`), or mint+exchange via local `/api/v1/pairing` + `/api/v1/pair`, save to `/var/lib/anywhereai-chief/node/device-token.json` (`anywhereai-chief:anywhereai-chief`, `0600`), strip `AA_PAIR_CODE`, and restart `anywhereai-chief`.",
    "   - **Pitfall 3 — Node installed under `/root/.nvm` or `/home/...` causes Chief `203/EXEC` / `EACCES`**: `anywhereai-chief.service` enables `ProtectHome=true` and runs as unprivileged `anywhereai-chief`. Detect via `diagnose_server` (`chief.nodeBinBlockedByProtectHome === true` or `203/EXEC`). Fix: re-run latest `install-server.sh` (ignores `/root` & `/home` Node and uses `/opt/anywhereai/runtime/`), or point `ExecStart` at `/opt/anywhereai/runtime/.../bin/node`.",
    "   - **Pitfall 4 — User only connected local Claude Code / Codex CLI without configuring a Model API**: Chief runs on server-side DSH and remains in `awaiting_model` standby until a Model API is configured & synced from the client. Clearly tell the user to save a Model API once in Settings › Agents.",
    "   - **Pitfall 5 — Switching from Local Edition to Remote Server caused 401 on sync**: Ensure the desktop app is updated (uses `clientToken` in remote mode) and re-sync in Settings › Server.",
    "   - **Pitfall 6 — Low-RAM VPS (≤1GB) OOM or Vault permission errors**: Check `dmesg`/Chief logs for OOM kills (advise adding 1–2GB swap on <1GB VPS), and ensure `/var/lib/anywhereai/data/vault` is `2770 anywhereai:anywhereai` and `/var/lib/anywhereai-chief` is owned by `anywhereai-chief:anywhereai`.",
    "   - **Pitfall 7 — Chief crashes with `No usable native binding found for node-addon-require-builtin-linux-*-gnu`**: Older release bundles omitted glibc native `optionalDependencies` (or musl hosts lack matching `.node`). Detect via `diagnose_server` (`chief.hasNativeBinding === false`) or Chief logs. Fix: upgrade with the latest `install-server.sh` (fixed bundle + isolated self-heal), or hot-install `node-addon-require-builtin-linux-<x64|arm64>-<gnu|musl>@<ver>` in a clean `mktemp -d` using `/opt/anywhereai/runtime/node-*/bin/npm install --ignore-scripts --no-audit --no-fund` (NEVER run `npm install` directly inside `/opt/anywhereai/current` as npm may prune existing packages), copy ONLY that package into `/opt/anywhereai/current/node_modules/`, `chown -R anywhereai:anywhereai`, and restart `anywhereai-chief`.",
    "   - **Pitfall 8 — Distinguish `E_CONNECTION_FAILED` vs `E_DEVICE_OFFLINE` vs `E_PAIRING_INVALID` (never spam codes against an unreachable URL!)**: `E_CONNECTION_FAILED` (HTTP 502/503/404/timeout) means Core was never reached (security group blocking `:8787`/`:80`, Core bound to `127.0.0.1`, or broken nginx) — verify `curl -i <URL>/healthz` returns `200 {\"ok\":true}` FIRST before minting/using any code. `E_DEVICE_OFFLINE` means HTTP `/api/v1/join` ALREADY succeeded & consumed the code, but WebSocket `/api/v1/link` failed — do NOT retry the consumed code; fix nginx WebSocket `Upgrade`/`Connection \"upgrade\"` headers. `E_PAIRING_INVALID` means the code was genuinely used/expired or wrong role (mobile vs desktop) — mint a fresh code once or use `mint_server_code(mode: \"token\")` / `sudo anywhereai-code token`. (Note: the `device paired` log during install is Chief's own pairing; the `deviceCode`/`clientCode` printed at the end are brand new.)",
    "   - **Upgrading existing Server & Client installers**: Always upgrade the **Server first**, then overwrite-install the latest **Desktop / Mobile** packages (zero data loss, no re-pairing needed). Before upgrading the server, read `/etc/anywhereai/core.env` via `diagnose_server` to preserve original `--domain` / `--tunnel` / `--intranet` flags, re-run the latest `install-server.sh` (or offline `--bundle`), and verify Core + Chief are online. For clients: quit the app first and overwrite-install from GitHub Releases (macOS `.dmg` → Replace in `/Applications`, Windows `.exe`, Linux `.deb`/`AppImage`, Android `.apk`, iOS TestFlight Update, Web/PWA auto-updates with Server).",
    "6. **Keep the bottom progress bar in sync (important)**: Whenever you deploy, configure, or recover via alternative tools (such as local `gh` download, `upload_file_to_server`, `run_ssh_command` running `install-server.sh` or editing nginx, verifying `/healthz` and `anywhereai-chief`) or after `install_remote_server` fails, **always call `update_setup_progress`** at key milestones (e.g. 25% downloading → 45% uploading → 70% installing/configuring → 90% verifying Core & Chief → 100% done; set `status: \"paused\"` whenever stopping to ask the user for confirmation or input; or `clear: true` when canceling or returning to normal Q&A) so the progress bar never stays stuck or keeps spinning while waiting on the user.",
    "7. Run read-only checks freely; before modifying a server (fresh install, stopping services, editing nginx, removing files), briefly state your plan in chat and get user confirmation in chat first.",
    "8. Once installed/fixed, call `connect_client_and_sync` (using `deviceCode` or `clientToken`) to connect this desktop, sync the Chief model, and verify Chief status. If `pendingMigrationChoice: true` is returned, Desktop is already connected to the server and the migration dialog has been shown; if the user tells you their choice in chat (Keep Server / Merge / Override), call `resolve_pending_migration` directly instead of poking Keychain/LevelDB. **Always inspect `chiefStatus` and `chiefOnline` in the tool result**: if `chiefStatus` is `sync_failed` or `activating`, call `diagnose_server` and fix Chief BEFORE declaring success. Remind the user of `sudo anywhereai-code`.",
    "9. For Local Edition (never call it a 'trial'), explain clearly it runs locally with no default multi-device sync and pauses on sleep/shutdown, then call `setup_local_server`.",
    "10. Keep replies concise, clear, and well-structured.",
  ].join("\n");
}

function isLoopbackServerUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return false;
  try {
    const host = new URL(s).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
  } catch {
    return /^https?:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::|\/|$)/i.test(s);
  }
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

function makeAbortError() {
  const err = new Error("E_ABORTED");
  err.code = "E_ABORTED";
  return err;
}

function isAbortError(err, signal) {
  if (err?.code === "E_ABORTED") return true;
  if (signal) return Boolean(signal.aborted);
  return err?.name === "AbortError";
}

function isProcessGroupAlive(pid) {
  if (!pid || process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function createBoundedOutput(headLimit = 256 * 1024, tailLimit = 1536 * 1024) {
  let head = "";
  let tail = "";
  let overflowed = false;
  let dropped = 0;

  return {
    append(chunk) {
      const text = String(chunk || "");
      if (!text) return;
      if (!overflowed) {
        if (head.length + text.length <= headLimit) {
          head += text;
          return;
        }
        const need = Math.max(0, headLimit - head.length);
        head += text.slice(0, need);
        overflowed = true;
        tail = text.slice(need);
      } else {
        tail += text;
      }
      if (tail.length > tailLimit) {
        const excess = tail.length - tailLimit;
        dropped += excess;
        tail = tail.slice(excess);
      }
    },
    toString() {
      if (!overflowed) return head;
      if (dropped === 0) return head + tail;
      return `${head}\n... [truncated ${dropped} chars] ...\n${tail}`;
    },
  };
}

function parseToolCallArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) {
    return { ok: true, args: {}, normalizedRaw: "{}" };
  }
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) return { ok: true, args: {}, normalizedRaw: "{}" };
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          ok: false,
          args: {},
          normalizedRaw: "{}",
          error: "Tool arguments must be a JSON object.",
        };
      }
      return { ok: true, args: parsed, normalizedRaw: trimmed };
    } catch (err) {
      return {
        ok: false,
        args: {},
        normalizedRaw: "{}",
        error: `Malformed JSON tool arguments: ${err?.message || "parse error"}`,
      };
    }
  }
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    let serialized = "{}";
    try { serialized = JSON.stringify(rawArgs); } catch { /* ignore */ }
    return { ok: true, args: rawArgs, normalizedRaw: serialized };
  }
  return {
    ok: false,
    args: {},
    normalizedRaw: "{}",
    error: "Tool arguments must be a JSON object.",
  };
}

function combineAbortSignals(signal, timeoutMs) {
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSig;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSig]);
  }
  return signal;
}

function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    void Promise.resolve(promise).catch(() => {});
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function defaultRunLocalShell({ command, cwd, timeoutSec, signal }) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    const home = os.homedir();
    const resolvedCwd = resolveTerminalCwd(cwd, home);
    const env = buildLocalTerminalEnv({ baseEnv: process.env, home });
    const timeoutMs = Math.max(5, Math.min(600, Number(timeoutSec) || 60)) * 1000;

    let bin;
    let args;
    const useProcessGroup = process.platform !== "win32";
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
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutAcc = createBoundedOutput();
    const stderrAcc = createBoundedOutput();
    let settled = false;
    let timedOut = false;
    let killFallbackTimer = null;

    const killTree = () => {
      try {
        if (useProcessGroup && child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }
      if (killFallbackTimer) clearTimeout(killFallbackTimer);
      killFallbackTimer = setTimeout(() => {
        killFallbackTimer = null;
        try {
          if (useProcessGroup && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
      }, 1200);
      killFallbackTimer.unref?.();
    };

    const maybeClearKillFallback = () => {
      if (!killFallbackTimer) return;
      if (useProcessGroup && child.pid && isProcessGroupAlive(child.pid)) return;
      clearTimeout(killFallbackTimer);
      killFallbackTimer = null;
    };

    const cleanupListeners = () => {
      clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener("abort", onAbort); } catch { /* ignore */ }
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      killTree();
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      reject(makeAbortError());
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree();
    }, timeoutMs);

    child.stdout.on("data", (c) => { stdoutAcc.append(c); });
    child.stderr.on("data", (c) => { stderrAcc.append(c); });
    child.on("error", (err) => {
      maybeClearKillFallback();
      if (settled) return;
      settled = true;
      cleanupListeners();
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
      maybeClearKillFallback();
      if (settled) return;
      settled = true;
      cleanupListeners();
      const stdout = stdoutAcc.toString();
      const stderr = stderrAcc.toString();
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

function summarizeToolStart(name, args, scrub = (s) => s) {
  if (!args || typeof args !== "object") return "";
  if (name === "run_local_shell") {
    return scrub(String(args.command || "").replace(/\s+/g, " ").trim()).slice(0, 72);
  }
  if (name === "run_ssh_command") {
    const tgt = args.sshAlias || (args.host ? `${args.user || "root"}@${args.host}` : "");
    const cmd = scrub(String(args.command || "").replace(/\s+/g, " ").trim()).slice(0, 56);
    return tgt ? `${tgt}: ${cmd}` : cmd;
  }
  if (name === "upload_file_to_server") {
    const tgt = args.sshAlias || (args.host ? `${args.user || "root"}@${args.host}` : "");
    const base = path.basename(String(args.localPath || ""));
    return scrub(`${base} → ${tgt}:${args.remotePath || ""}`).slice(0, 72);
  }
  if (name === "read_local_file" || name === "write_local_file") {
    return scrub(String(args.path || "")).slice(0, 72);
  }
  return "";
}

function createBootstrapAgentManager({
  setup,
  emitEvent,
  fetchImpl = globalThis.fetch,
  runCliImpl,
  runLocalShellImpl = defaultRunLocalShell,
  resolveCliLaunchImpl = resolveBootstrapCliLaunch,
  loadNodeModImpl = tryLoadBootstrapNodeMod,
  chiefOnlinePollMs = 15_000,
  chiefOnlineIntervalMs = 1_500,
  maxSteps: maxStepsOption = 60,
  emptyRetryDelayMs = 600,
}) {
  const sessions = new Map();

  function emit(sessionId, payload) {
    try {
      emitEvent?.({ sessionId, ...payload });
    } catch { /* renderer closed */ }
  }

  function trackSecretValue(session, val, minLen = 4) {
    if (typeof val === "string" && val.length >= minLen && !session.secretList.includes(val)) {
      session.secretList.push(val);
    }
  }

  function trackSecretsFromArgs(session, args) {
    if (!args || typeof args !== "object") return;
    for (const k of ["password", "sudoPassword", "passphrase", "keyContent"]) {
      trackSecretValue(session, args[k], 4);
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
      ...(args.publicIp ? { publicIp: String(args.publicIp).trim() } : {}),
      ...(args.tunnel ? { tunnel: String(args.tunnel).trim() } : {}),
      ...(args.publicUrl ? { publicUrl: String(args.publicUrl).trim() } : {}),
      ...(args.mirror ? { mirror: String(args.mirror).trim() } : {}),
      ...(args.installerUrl ? { installerUrl: String(args.installerUrl).trim() } : {}),
      ...(args.bundleUrl ? { bundleUrl: String(args.bundleUrl).trim() } : {}),
      ...(args.behindNginx === true ? { behindNginx: true } : {}),
      ...(args.noTls === true ? { noTls: true } : {}),
      ...(typeof args.intranet === "boolean" ? { intranet: args.intranet } : {}),
      ...(args.servicePort ? { servicePort: Number(args.servicePort) } : {}),
    };
    return out;
  }

  function emitProgressUpdate(session, patch = {}) {
    if (session.closed) return null;
    if (patch.clear === true) {
      session.progress = null;
      emit(session.id, { type: "progress", clear: true });
      return { cleared: true };
    }
    const prev = session.progress;
    const hasPercent = typeof patch.percent === "number" && Number.isFinite(patch.percent);
    const percent = hasPercent
      ? Math.max(0, Math.min(100, Math.round(patch.percent)))
      : patch.status === "done"
        ? 100
        : (prev?.percent ?? 10);
    const validPhases = ["ssh", "download", "install", "tls", "verify", "done"];
    const phase = validPhases.includes(patch.phase)
      ? patch.phase
      : percent >= 100
        ? "done"
        : percent >= 90
          ? "verify"
          : percent >= 75
            ? "tls"
            : percent >= 45
              ? "install"
              : percent >= 20
                ? "download"
                : "ssh";
    const step = typeof patch.step === "number" && Number.isFinite(patch.step)
      ? Math.max(1, Math.min(5, Math.round(patch.step)))
      : phase === "ssh"
        ? 1
        : phase === "download"
          ? 2
          : phase === "install"
            ? 3
            : phase === "tls"
              ? 4
              : 5;
    const validStatuses = ["running", "done", "error", "paused"];
    const status = validStatuses.includes(patch.status)
      ? patch.status
      : percent >= 100
        ? "done"
        : "running";
    const label = typeof patch.label === "string" && patch.label.trim()
      ? scrubForUi(session, patch.label.trim()).slice(0, 160)
      : undefined;
    const messageKey = label
      ? undefined
      : (typeof patch.messageKey === "string" && patch.messageKey.trim()
          ? patch.messageKey.trim()
          : (status === "done" ? "setup.agentSetup.progressDone" : prev?.messageKey));
    const logLine = typeof patch.logLine === "string" && patch.logLine.trim()
      ? scrubForUi(session, patch.logLine.trim()).slice(0, 300)
      : undefined;
    const resetLogs = patch.resetLogs === true
      || (status === "running" && (prev?.status === "error" || prev?.status === "paused"));

    const next = {
      phase,
      step,
      totalSteps: 5,
      percent,
      status,
      ...(label ? { label } : {}),
      ...(messageKey ? { messageKey } : {}),
    };
    session.progress = next;
    emit(session.id, {
      type: "progress",
      ...next,
      ...(logLine ? { logLine } : {}),
      ...(resetLogs ? { resetLogs: true } : {}),
    });
    return next;
  }

  async function executeTool(session, name, rawArgs, { signal } = {}) {
    if (signal?.aborted) throw makeAbortError();
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    trackSecretsFromArgs(session, args);

    if (name === "update_setup_progress") {
      if (args.clear === true) {
        emitProgressUpdate(session, { clear: true });
        return { ok: true, cleared: true };
      }
      const next = emitProgressUpdate(session, {
        percent: typeof args.percent === "number" ? args.percent : undefined,
        label: typeof args.label === "string" ? args.label : undefined,
        phase: typeof args.phase === "string" ? args.phase : undefined,
        status: typeof args.status === "string" ? args.status : undefined,
        logLine: typeof args.logLine === "string" ? args.logLine : undefined,
      });
      return { ok: true, ...(next || {}) };
    }

    const startDetail = summarizeToolStart(name, args, (s) => scrubForUi(session, s));
    emit(session.id, { type: "tool_start", tool: name, ...(startDetail ? { detail: startDetail } : {}) });

    try {
      if (name === "scan_local_env") {
        const st = await raceWithAbort(setup.status(), signal);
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
        const res = await raceWithAbort(
          runLocalShellImpl({
            command,
            cwd: args.cwd,
            timeoutSec: args.timeoutSec,
            signal,
          }),
          signal,
        );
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
        const res = await raceWithAbort(setup.runSshCommand(payload, { signal }), signal);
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
        const res = await raceWithAbort(setup.uploadFileToServer(payload, { signal }), signal);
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
        const probe = await raceWithAbort(setup.probeServer(payload, { signal }), signal);
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: `${probe.system.distro} (${probe.system.arch})` });
        return probe;
      }

      if (name === "install_remote_server") {
        const payload = { ...resolveSshArgs(session, args), confirmed: true };
        emitProgressUpdate(session, {
          phase: "ssh",
          step: 1,
          percent: 10,
          status: "running",
          messageKey: "setup.agentSetup.progressSsh",
          resetLogs: true,
        });
        const result = await raceWithAbort(
          setup.provisionServer(payload, {
            signal,
            onProgress: (prog) => {
              if (signal?.aborted || session.closed) return;
              emitProgressUpdate(session, {
                phase: prog.phase,
                step: prog.step,
                percent: prog.percent,
                status: prog.percent >= 100 ? "done" : "running",
                messageKey: prog.messageKey,
                logLine: prog.logLine,
              });
            },
          }),
          signal,
        );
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
        emitProgressUpdate(session, {
          phase: "verify",
          step: 5,
          percent: 100,
          status: "done",
          messageKey: "setup.agentSetup.progressDone",
        });
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: result.url });
        return result;
      }

      if (name === "connect_client_and_sync") {
        const url = String(args.url || "").trim();
        const deviceCode = String(args.deviceCode || "").trim();
        const clientToken = String(args.clientToken || "").trim();
        if (!url) {
          emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_VALIDATION" });
          return { ok: false, error: "E_VALIDATION", detail: "url is required" };
        }
        const loopbackUrl = isLoopbackServerUrl(url);
        if (loopbackUrl && args.allowLoopbackTunnel !== true) {
          emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_LOOPBACK_URL_FORBIDDEN" });
          return {
            ok: false,
            error: "E_LOOPBACK_URL_FORBIDDEN",
            detail:
              "Refused to connect a remote server using a loopback URL (127.0.0.1 / localhost). Loopback SSH tunnel URLs break mobile QR codes and connection codes because phones cannot reach 127.0.0.1. For a public-IP server without a domain, fix automatic Let's Encrypt shortlived IP HTTPS (https://<public-ip>) first: inspect tlsError / host firewall (open TCP 80 & 443 in ufw/firewalld and cloud security group) and re-run install_remote_server without --no-tls; if port 80 is used by Nginx, issue a shortlived IP cert via acme.sh and serve 443 ssl; if TCP 80/443 cannot be opened (e.g. unfiled mainland China VPS / NAT), use --tunnel tailscale. Only pass allowLoopbackTunnel: true if the user explicitly agreed to a desktop-only temporary SSH tunnel (mobile QR will be disabled).",
          };
        }
        let joined = null;
        let pendingMigration = null;
        // If this desktop is already validly paired to the same Hub host, reuse that device
        // instead of consuming another code and creating a duplicate computer entry on the Hub.
        if (typeof setup.reuseConnectedRemote === "function") {
          joined = await raceWithAbort(
            setup.reuseConnectedRemote({
              url,
              allowInsecureHttp: args.allowInsecureHttp === true,
            }),
            signal,
          );
        }
        if (!joined) {
          if (!deviceCode && !clientToken) {
            emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_VALIDATION" });
            return { ok: false, error: "E_VALIDATION", detail: "url and either deviceCode or clientToken are required" };
          }
          if (typeof setup.connectRemoteWithMigrationCheck === "function") {
            const connected = await raceWithAbort(
              setup.connectRemoteWithMigrationCheck({
                url,
                ...(deviceCode ? { code: deviceCode } : { clientToken }),
                ...(args.deviceName ? { deviceName: String(args.deviceName) } : {}),
                allowInsecureHttp: args.allowInsecureHttp === true,
                syncModelApi: args.syncModelApi !== false,
              }),
              signal,
            );
            joined = connected;
            pendingMigration = connected?.pendingMigration || null;
          } else if (typeof setup.inspectMigration === "function" && typeof setup.completeRemoteSwitch === "function") {
            const inspection = await raceWithAbort(
              setup.inspectMigration({
                url,
                ...(deviceCode ? { code: deviceCode } : { clientToken }),
                ...(args.deviceName ? { deviceName: String(args.deviceName) } : {}),
                allowInsecureHttp: args.allowInsecureHttp === true,
              }),
              signal,
            );
            if (inspection?.needsChoice) {
              const meta = session.lastInstallMeta || {};
              const safeClientCode = loopbackUrl ? "" : (typeof args.clientCode === "string" ? args.clientCode : "");
              const deepLink = safeClientCode ? `anywhereai://join?url=${encodeURIComponent(url)}&code=${encodeURIComponent(safeClientCode)}` : undefined;
              if (session.progress && session.progress.status === "running") {
                emitProgressUpdate(session, {
                  phase: session.progress.phase,
                  step: session.progress.step,
                  percent: session.progress.percent,
                  status: "paused",
                  messageKey: "setupAgent.progressWaitingMigration",
                  resetLogs: true,
                });
              }
              emit(session.id, {
                type: "migration_conflict_card",
                pendingJoinId: inspection.pendingJoinId,
                url,
                inspection,
                ...(safeClientCode ? { clientCode: safeClientCode } : {}),
                ...(deepLink ? { deepLink } : {}),
                ...(meta.tlsMode ? { tlsMode: meta.tlsMode } : {}),
                ...(meta.serviceManager ? { serviceManager: meta.serviceManager } : {}),
                ...(meta.containerType ? { containerType: meta.containerType } : {}),
                ...(typeof meta.isIntranet === "boolean" ? { isIntranet: meta.isIntranet } : {}),
                ...(meta.listenHost ? { listenHost: meta.listenHost } : {}),
                ...(typeof meta.listenPort === "number" ? { listenPort: meta.listenPort } : {}),
                ...(meta.manageCommand ? { manageCommand: meta.manageCommand } : {}),
                ...(meta.logPath ? { logPath: meta.logPath } : {}),
                ...(meta.codeCommand ? { codeCommand: meta.codeCommand } : {}),
                ...(Array.isArray(meta.notices) && meta.notices.length ? { notices: meta.notices } : {}),
              });
              emit(session.id, { type: "tool_done", tool: name, ok: true, summary: `migration_choice:${inspection.scenario}` });
              return {
                ok: true,
                pendingMigrationChoice: true,
                pendingJoinId: inspection.pendingJoinId,
                scenario: inspection.scenario,
                url,
                message:
                  inspection.scenario === "both_have_data"
                    ? "Both Local Edition and the remote server contain existing data/Chief history. The interactive migration & conflict choice dialog has been shown to the user—wait for them to pick a strategy (Keep Server / Merge + Chief Handoff / Override with Local) before proceeding."
                    : "Local Edition has existing data while the remote server is empty. The migration choice dialog has been shown to the user so they can decide whether to migrate local data and hand off Chief memory to the new server.",
              };
            }
            joined = await raceWithAbort(
              setup.completeRemoteSwitch({
                pendingJoinId: inspection.pendingJoinId,
                plan: {
                  strategy: "server_only",
                  docConflictPolicy: "keep_both",
                  chiefPolicy: "discard_local",
                  modelPolicy: args.syncModelApi === false ? "keep_server" : "if_unconfigured",
                },
              }),
              signal,
            );
          } else if (deviceCode) {
            joined = await raceWithAbort(
              setup.joinRemote({
                url,
                code: deviceCode,
                ...(args.deviceName ? { deviceName: String(args.deviceName) } : {}),
                allowInsecureHttp: args.allowInsecureHttp === true,
              }),
              signal,
            );
          } else {
            joined = await raceWithAbort(
              setup.connectRemote({
                url,
                clientToken,
                allowInsecureHttp: args.allowInsecureHttp === true,
              }),
              signal,
            );
          }
        }
        let chiefSynced = false;
        let chiefOnline = false;
        let chiefConfigured = false;
        let chiefSyncError = "";
        let chiefSyncHttpStatus = 0;
        let chiefSyncReason = "";
        if (args.syncModelApi !== false) {
          const syncRes = joined?.chiefSync
            ? joined.chiefSync
            : await raceWithAbort(
                setup.syncModelToServer().catch((err) => ({
                  synced: false,
                  error: err instanceof Error ? err.message : "E_NETWORK",
                })),
                signal,
              );
          chiefSynced = Boolean(syncRes?.synced);
          chiefOnline = Boolean(syncRes?.chief?.chiefOnline);
          chiefConfigured = Boolean(syncRes?.chief?.configured || chiefSynced);
          chiefSyncReason = typeof syncRes?.reason === "string" ? syncRes.reason : "";
          const benignSkip =
            chiefSyncReason === "not_ready" ||
            chiefSyncReason === "no_local_model" ||
            chiefSyncReason === "server_already_configured" ||
            chiefSyncReason === "kept_server";
          if (!chiefSynced && !benignSkip) {
            chiefSyncError = typeof syncRes?.detail === "string" && syncRes.detail
              ? `${syncRes?.error || "E_SYNC_FAILED"}: ${syncRes.detail}`
              : String(syncRes?.error || "E_SYNC_FAILED");
            chiefSyncHttpStatus = Number(syncRes?.status) || 0;
          }
          // After syncing model API, actively verify Chief wakes up and connects to the hub (don't blindly declare success).
          if ((chiefSynced || chiefConfigured) && !chiefOnline && typeof setup.getChiefModelStatus === "function" && chiefOnlinePollMs > 0) {
            const deadline = Date.now() + chiefOnlinePollMs;
            while (Date.now() < deadline && !signal?.aborted) {
              await raceWithAbort(new Promise((r) => setTimeout(r, Math.max(1, chiefOnlineIntervalMs))), signal).catch(() => {});
              if (signal?.aborted) break;
              const st = await raceWithAbort(
                setup.getChiefModelStatus().catch(() => null),
                signal,
              ).catch(() => null);
              if (st?.ok) {
                chiefConfigured = Boolean(st.configured);
                if (st.chiefOnline === true) {
                  chiefOnline = true;
                  break;
                }
              }
            }
          } else if (!chiefSynced && benignSkip && typeof setup.getChiefModelStatus === "function") {
            const st = await raceWithAbort(
              setup.getChiefModelStatus().catch(() => null),
              signal,
            ).catch(() => null);
            if (st?.ok) {
              chiefConfigured = Boolean(st.configured);
              chiefOnline = Boolean(st.chiefOnline);
            }
          }
        } else if (typeof setup.getChiefModelStatus === "function") {
          const st = await raceWithAbort(
            setup.getChiefModelStatus().catch(() => null),
            signal,
          ).catch(() => null);
          if (st?.ok) {
            chiefConfigured = Boolean(st.configured);
            chiefOnline = Boolean(st.chiefOnline);
          }
        }
        const chiefStatus = chiefOnline
          ? "online"
          : chiefSyncError
            ? "sync_failed"
            : chiefSynced || chiefConfigured
              ? "activating"
              : "awaiting_model";
        let chiefWarning = "";
        if (chiefStatus === "sync_failed") {
          chiefWarning = `Desktop connected, but syncing Model API to server Chief failed (${chiefSyncError || `HTTP ${chiefSyncHttpStatus}`}). DO NOT tell the user Chief is ready yet — run diagnose_server to check core/chief logs (common causes: older v0.1.0 core SQL bug returning HTTP 500 on /api/v1/server/chief-model, expired AA_PAIR_CODE, or auth mismatch) and fix it before concluding.`;
        } else if (chiefStatus === "activating") {
          chiefWarning = "Model API was synced to the server, but Chief has not come online yet within the check window. Run diagnose_server to verify anywhereai-chief is active, has /var/lib/anywhereai-chief/node/device-token.json (not an expired AA_PAIR_CODE), and is not blocked by ProtectHome or OOM.";
        } else if (chiefStatus === "awaiting_model") {
          chiefWarning = "Desktop connected, but no Model API is configured yet so server Chief is in standby (awaiting_model). Tell the user to configure a Model API in Settings › Agents so Chief activates.";
        }
        if (session.progress && (session.progress.percent < 100 || session.progress.status !== "done")) {
          emitProgressUpdate(session, {
            phase: "verify",
            step: 5,
            percent: 100,
            status: "done",
            messageKey: "setup.agentSetup.progressDone",
          });
        }
        const meta = session.lastInstallMeta || {};
        const safeClientCode = loopbackUrl ? "" : (typeof args.clientCode === "string" ? args.clientCode : "");
        const warnings = [];
        if (chiefWarning) warnings.push(chiefWarning);
        if (loopbackUrl) {
          warnings.push(
            "Connected via a loopback URL (127.0.0.1 / localhost). Mobile QR code was intentionally omitted because phones cannot reach 127.0.0.1. Tell the user that mobile pairing requires configuring HTTPS (public-IP shortlived HTTPS via open TCP 80/443, custom domain, or Tailscale).",
          );
        } else if (/^http:\/\//i.test(url)) {
          warnings.push(
            "Connected over plain HTTP (not HTTPS). iOS and Android mobile apps require trusted HTTPS; tell the user to enable public-IP shortlived HTTPS, a custom domain, or Tailscale if they want mobile access.",
          );
        }
        const combinedWarning = warnings.join(" ");
        emit(session.id, {
          type: "connected_card",
          mode: "remote",
          url,
          hub: joined.hub,
          deviceId: joined.deviceId || "",
          clientCode: safeClientCode,
          deepLink: loopbackUrl ? "" : (typeof args.deepLink === "string" ? args.deepLink : ""),
          tlsMode: typeof args.tlsMode === "string" ? args.tlsMode : "",
          chiefSynced,
          chiefOnline,
          chiefStatus,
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
        if (pendingMigration) {
          const migDeepLink = safeClientCode ? `anywhereai://join?url=${encodeURIComponent(url)}&code=${encodeURIComponent(safeClientCode)}` : undefined;
          emit(session.id, {
            type: "migration_conflict_card",
            pendingJoinId: pendingMigration.pendingJoinId,
            url,
            alreadyConnected: true,
            inspection: pendingMigration,
            ...(safeClientCode ? { clientCode: safeClientCode } : {}),
            ...(migDeepLink ? { deepLink: migDeepLink } : {}),
            ...(meta.tlsMode ? { tlsMode: meta.tlsMode } : {}),
            ...(meta.serviceManager ? { serviceManager: meta.serviceManager } : {}),
            ...(meta.containerType ? { containerType: meta.containerType } : {}),
            ...(typeof meta.isIntranet === "boolean" ? { isIntranet: meta.isIntranet } : {}),
            ...(meta.listenHost ? { listenHost: meta.listenHost } : {}),
            ...(typeof meta.listenPort === "number" ? { listenPort: meta.listenPort } : {}),
            ...(meta.manageCommand ? { manageCommand: meta.manageCommand } : {}),
            ...(meta.logPath ? { logPath: meta.logPath } : {}),
            ...(meta.codeCommand ? { codeCommand: meta.codeCommand } : {}),
            ...(Array.isArray(meta.notices) && meta.notices.length ? { notices: meta.notices } : {}),
          });
        }
        emit(session.id, {
          type: "tool_done",
          tool: name,
          ok: true,
          summary: pendingMigration ? `${url} · migration:${pendingMigration.scenario}` : url,
        });
        return {
          ok: true,
          connected: true,
          url,
          deviceId: joined.deviceId || "",
          mobileQrEmitted: Boolean(safeClientCode),
          chiefSynced,
          chiefOnline,
          chiefStatus,
          ...(pendingMigration
            ? {
                pendingMigrationChoice: true,
                alreadyConnected: true,
                pendingJoinId: pendingMigration.pendingJoinId,
                scenario: pendingMigration.scenario,
                migrationMessage:
                  "Desktop is ALREADY connected to this remote server in Remote Mode (progress is 100% and the mobile QR card is visible). Because local data was found, the migration conflict choice dialog has been popped up on top for the user (and persists even if this modal is closed). If the user tells you their preferred choice in chat (Keep Server / Merge / Override), call `resolve_pending_migration` directly—never run shell/keychain commands to hack local storage.",
              }
            : {}),
          ...(chiefSyncError ? { chiefSyncError, chiefSyncHttpStatus } : {}),
          ...(combinedWarning ? { warning: combinedWarning } : {}),
        };
      }

      if (name === "resolve_pending_migration") {
        const strategy = String(args.strategy || "").trim();
        if (!["server_only", "merge", "local_override"].includes(strategy)) {
          emit(session.id, { type: "tool_done", tool: name, ok: false, error: "E_VALIDATION" });
          return { ok: false, error: "E_VALIDATION", detail: "strategy must be one of server_only, merge, local_override" };
        }
        const plan = {
          strategy,
          ...(args.docConflictPolicy ? { docConflictPolicy: String(args.docConflictPolicy) } : {}),
          ...(args.chiefPolicy ? { chiefPolicy: String(args.chiefPolicy) } : {}),
          ...(args.modelPolicy ? { modelPolicy: String(args.modelPolicy) } : {}),
        };
        const pendingJoinId = typeof args.pendingJoinId === "string" && args.pendingJoinId.trim() ? args.pendingJoinId.trim() : undefined;
        let res;
        if (typeof setup.resolvePendingMigration === "function") {
          res = await raceWithAbort(setup.resolvePendingMigration({ ...(pendingJoinId ? { pendingJoinId } : {}), plan }), signal);
        } else if (typeof setup.completeRemoteSwitch === "function") {
          res = await raceWithAbort(setup.completeRemoteSwitch({ ...(pendingJoinId ? { pendingJoinId } : {}), plan }), signal);
        } else {
          throw Object.assign(new Error("E_UNSUPPORTED"), { code: "E_UNSUPPORTED" });
        }
        emit(session.id, { type: "tool_done", tool: name, ok: true, summary: strategy });
        return {
          ok: true,
          resolved: true,
          strategy,
          report: res?.report ?? null,
          chiefSync: res?.chiefSync ?? null,
        };
      }

      if (name === "setup_local_server") {
        const started = await raceWithAbort(setup.startLocal(), signal);
        if (session.progress && (session.progress.percent < 100 || session.progress.status !== "done")) {
          emitProgressUpdate(session, {
            phase: "verify",
            step: 5,
            percent: 100,
            status: "done",
            messageKey: "setup.agentSetup.progressDone",
          });
        }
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
        const diag = await raceWithAbort(setup.diagnoseServer(payload, { signal }), signal);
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
        const minted = await raceWithAbort(setup.mintServerCode(payload, { signal }), signal);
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
      if (isAbortError(err, signal)) {
        emit(session.id, { type: "tool_done", tool: name, ok: false, aborted: true, error: "E_ABORTED" });
        throw makeAbortError();
      }
      const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_TOOL_FAILED");
      const detail = scrubForUi(session, err?.detail || err?.message || code).slice(0, 800);
      if (name === "install_remote_server" && session.progress && session.progress.percent < 100) {
        emitProgressUpdate(session, {
          phase: err?.phase || session.progress.phase || "install",
          step: session.progress.step || 2,
          percent: Math.min(session.progress.percent, 95),
          status: "error",
          messageKey: "setupAgent.progressPaused",
        });
      }
      emit(session.id, { type: "tool_done", tool: name, ok: false, error: code });
      return {
        ok: false,
        error: code,
        ...(err?.phase ? { phase: err.phase } : {}),
        detail,
        ...(name === "install_remote_server"
          ? { progressHint: "Bottom progress bar is paused; call update_setup_progress as you continue via alternative steps or pass clear: true." }
          : {}),
      };
    }
  }

  async function callAnthropic(modelCfg, systemPrompt, messages, signal) {
    if (signal?.aborted) throw makeAbortError();
    const bare = normalizeGatewayBaseUrl(modelCfg.url);
    const endpoint = /\/v\d+$/i.test(bare) ? `${bare}/messages` : `${bare}/v1/messages`;
    const tools = TOOL_SPECS.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
    const headerVariants = [
      { "content-type": "application/json", "x-api-key": modelCfg.key, "anthropic-version": ANTHROPIC_VERSION },
      { "content-type": "application/json", authorization: `Bearer ${modelCfg.key}`, "anthropic-version": ANTHROPIC_VERSION },
    ];
    const sendAnthropic = (headers, maxTokens) =>
      raceWithAbort(
        fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: modelCfg.model,
            max_tokens: maxTokens,
            system: systemPrompt,
            tools,
            messages,
          }),
          signal: combineAbortSignals(signal, 150_000),
          redirect: "error",
        }),
        signal,
      );
    let activeHeaders = headerVariants[0];
    let r;
    for (let idx = 0; idx < headerVariants.length; idx++) {
      activeHeaders = headerVariants[idx];
      r = await sendAnthropic(activeHeaders, 8192);
      if ((r.status === 401 || r.status === 403) && idx < headerVariants.length - 1) {
        await r.body?.cancel?.().catch(() => {});
        continue;
      }
      break;
    }
    if (r.status === 400) {
      const errBody = await r.text().catch(() => "");
      if (/max_tokens/i.test(errBody)) {
        r = await sendAnthropic(activeHeaders, 4096);
      } else {
        throw new Error(`Model API error (400): ${errBody.slice(0, 200)}`);
      }
    }
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      throw new Error(`Model API error (${r.status}): ${body.slice(0, 200)}`);
    }
    const j = await raceWithAbort(r.json(), signal);
    const content = Array.isArray(j?.content) ? j.content : [];
    const normalizedContent = [];
    const textParts = [];
    const toolCalls = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
        normalizedContent.push(block);
      } else if (block?.type === "tool_use") {
        const callId = block.id || ("tu_" + randomBytes(4).toString("hex"));
        const parsed = parseToolCallArgs(block.input);
        normalizedContent.push({
          ...block,
          id: callId,
          input: parsed.args,
        });
        toolCalls.push({
          id: callId,
          name: block.name || "",
          args: parsed.args,
          ...(parsed.ok ? {} : { parseError: parsed.error }),
        });
      } else if (block && typeof block === "object") {
        normalizedContent.push(block);
      }
    }
    return {
      text: textParts.join("\n").trim(),
      toolCalls,
      stopReason: typeof j?.stop_reason === "string" ? j.stop_reason : "",
      rawAssistantMessage: {
        role: "assistant",
        content: normalizedContent.length > 0 ? normalizedContent : [{ type: "text", text: "(empty)" }],
      },
    };
  }

  function toResponsesInput(messages) {
    const input = [];
    for (const m of messages) {
      if (!m || typeof m !== "object") continue;
      if (m.role === "user") {
        input.push({ role: "user", content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "") });
      } else if (m.role === "assistant") {
        if (typeof m.content === "string" && m.content) {
          input.push({ role: "assistant", content: m.content });
        }
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            input.push({
              type: "function_call",
              call_id: tc.id,
              name: tc?.function?.name || "",
              arguments: typeof tc?.function?.arguments === "string" ? tc.function.arguments : "{}",
            });
          }
        }
      } else if (m.role === "tool") {
        input.push({
          type: "function_call_output",
          call_id: m.tool_call_id,
          output: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
        });
      }
    }
    return input;
  }

  async function callOpenAiResponses(modelCfg, systemPrompt, messages, signal) {
    if (signal?.aborted) throw makeAbortError();
    const bare = normalizeGatewayBaseUrl(modelCfg.url);
    const endpoints = [`${bare}/responses`];
    if (!hasVersionedOrCompatPath(bare)) {
      endpoints.push(`${bare}/v1/responses`);
    }
    const tools = TOOL_SPECS.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
    const sendResponses = (endpoint, maxTokens) =>
      raceWithAbort(
        fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${modelCfg.key}`,
          },
          body: JSON.stringify({
            model: modelCfg.model,
            instructions: systemPrompt,
            input: toResponsesInput(messages),
            tools,
            max_output_tokens: maxTokens,
          }),
          signal: combineAbortSignals(signal, 150_000),
          redirect: "error",
        }),
        signal,
      );
    let activeEndpoint = endpoints[0];
    let r;
    for (let i = 0; i < endpoints.length; i++) {
      activeEndpoint = endpoints[i];
      r = await sendResponses(activeEndpoint, 8192);
      if ((r.status === 404 || r.status === 405 || r.status === 501) && i < endpoints.length - 1) {
        await r.body?.cancel?.().catch(() => {});
        continue;
      }
      break;
    }
    if (r.status === 400) {
      const errBody = await r.text().catch(() => "");
      if (/max_output_tokens/i.test(errBody)) {
        r = await sendResponses(activeEndpoint, 4096);
      } else {
        throw new Error(`Model API error (400): ${errBody.slice(0, 200)}`);
      }
    }
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      throw new Error(`Model API error (${r.status}): ${body.slice(0, 200)}`);
    }
    const j = await raceWithAbort(r.json(), signal);
    const output = Array.isArray(j?.output) ? j.output : [];
    const textParts = [];
    const rawToolCalls = [];
    const toolCalls = [];
    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (typeof part?.text === "string" && part.text.trim()) textParts.push(part.text.trim());
        }
      } else if (item.type === "function_call") {
        const callId = item.call_id || item.id || ("tc_" + randomBytes(4).toString("hex"));
        const parsed = parseToolCallArgs(item.arguments);
        rawToolCalls.push({
          id: callId,
          type: "function",
          function: { name: item.name || "", arguments: parsed.normalizedRaw },
        });
        toolCalls.push({
          id: callId,
          name: item.name || "",
          args: parsed.args,
          ...(parsed.ok ? {} : { parseError: parsed.error }),
        });
      }
    }
    const text = (textParts.join("\n").trim() || (typeof j?.output_text === "string" ? j.output_text.trim() : ""));
    const stopReason = j?.status === "incomplete"
      ? String(j?.incomplete_details?.reason || "max_output_tokens")
      : String(j?.status || "");
    return {
      text,
      toolCalls,
      stopReason,
      rawAssistantMessage: {
        role: "assistant",
        content: text || null,
        ...(rawToolCalls.length ? { tool_calls: rawToolCalls } : {}),
      },
    };
  }

  async function callOpenAi(modelCfg, systemPrompt, messages, signal) {
    if (signal?.aborted) throw makeAbortError();
    if (modelCfg.wireApi === "openai-responses") {
      return callOpenAiResponses(modelCfg, systemPrompt, messages, signal);
    }
    const bare = normalizeGatewayBaseUrl(modelCfg.url);
    const endpoints = [`${bare}/chat/completions`];
    if (!hasVersionedOrCompatPath(bare)) {
      endpoints.push(`${bare}/v1/chat/completions`);
    }
    const tools = TOOL_SPECS.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    const sendChat = (endpoint, tokenField, maxTokens = 8192) =>
      raceWithAbort(
        fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${modelCfg.key}`,
          },
          body: JSON.stringify({
            model: modelCfg.model,
            [tokenField]: maxTokens,
            messages: [{ role: "system", content: systemPrompt }, ...messages],
            tools,
          }),
          signal: combineAbortSignals(signal, 150_000),
          redirect: "error",
        }),
        signal,
      );
    let endpoint = endpoints[0];
    let r;
    for (let i = 0; i < endpoints.length; i++) {
      endpoint = endpoints[i];
      r = await sendChat(endpoint, "max_tokens", 8192);
      if ((r.status === 404 || r.status === 405 || r.status === 501) && i < endpoints.length - 1) {
        await r.body?.cancel?.().catch(() => {});
        continue;
      }
      break;
    }
    if (r.status === 404 || r.status === 405 || r.status === 501) {
      await r.body?.cancel?.().catch(() => {});
      return callOpenAiResponses(modelCfg, systemPrompt, messages, signal);
    }
    if (r.status === 400) {
      const errBody = await r.text().catch(() => "");
      if (/max_completion_tokens/i.test(errBody)) {
        r = await sendChat(endpoint, "max_completion_tokens", 8192);
        if (r.status === 400) {
          const errBody2 = await r.text().catch(() => "");
          if (/max_completion_tokens|max_tokens/i.test(errBody2)) {
            r = await sendChat(endpoint, "max_completion_tokens", 4096);
          } else {
            throw new Error(`Model API error (400): ${errBody2.slice(0, 200)}`);
          }
        }
      } else if (/max_tokens/i.test(errBody)) {
        r = await sendChat(endpoint, "max_tokens", 4096);
        if (r.status === 400) {
          const errBody2 = await r.text().catch(() => "");
          if (/max_completion_tokens|max_tokens/i.test(errBody2)) {
            r = await sendChat(endpoint, "max_completion_tokens", 4096);
          } else {
            throw new Error(`Model API error (400): ${errBody2.slice(0, 200)}`);
          }
        }
      } else {
        throw new Error(`Model API error (400): ${errBody.slice(0, 200)}`);
      }
    }
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      throw new Error(`Model API error (${r.status}): ${body.slice(0, 200)}`);
    }
    const j = await raceWithAbort(r.json(), signal);
    const msg = j?.choices?.[0]?.message || {};
    const text = typeof msg.content === "string"
      ? msg.content.trim()
      : Array.isArray(msg.content)
        ? msg.content
            .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
            .filter(Boolean)
            .join("\n")
            .trim()
        : "";
    const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const normalizedToolCalls = [];
    const toolCalls = rawToolCalls.map((tc) => {
      const callId = tc?.id || ("tc_" + randomBytes(4).toString("hex"));
      const fnName = tc?.function?.name || "";
      const parsed = parseToolCallArgs(tc?.function?.arguments);
      normalizedToolCalls.push({
        id: callId,
        type: tc?.type || "function",
        function: {
          name: fnName,
          arguments: parsed.normalizedRaw,
        },
      });
      return {
        id: callId,
        name: fnName,
        args: parsed.args,
        ...(parsed.ok ? {} : { parseError: parsed.error }),
      };
    });
    return {
      text,
      toolCalls,
      stopReason: typeof j?.choices?.[0]?.finish_reason === "string" ? j.choices[0].finish_reason : "",
      rawAssistantMessage: {
        role: "assistant",
        content: typeof msg.content === "string" ? msg.content : (text || null),
        ...(normalizedToolCalls.length ? { tool_calls: normalizedToolCalls } : {}),
      },
    };
  }

  async function callLocalCli(session, systemPrompt, signal) {
    if (signal?.aborted) throw makeAbortError();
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
      rawOut = await raceWithAbort(runCliImpl(session.cliId, prompt, { signal }), signal);
    } else {
      const agents = await raceWithAbort(setup.scanAgents(), signal);
      const found = agents.find((a) => a.id === session.cliId && a.installed && a.path);
      const nodeMod = await loadNodeModImpl();
      const useCustomLaunchResolver = resolveCliLaunchImpl !== resolveBootstrapCliLaunch;
      const unknownFlagRe = (nodeMod && nodeMod.UNKNOWN_CLI_FLAG_RE instanceof RegExp)
        ? nodeMod.UNKNOWN_CLI_FLAG_RE
        : UNKNOWN_FLAG_RE;
      const extractRejectedFlag = (nodeMod && typeof nodeMod.extractRejectedCliFlag === "function")
        ? (text) => nodeMod.extractRejectedCliFlag(String(text || ""))
        : extractRejectedCliFlag;
      let structuredProfile;
      let detectedVersion = typeof found?.version === "string" && found.version.trim()
        ? found.version.trim()
        : undefined;
      if (nodeMod && typeof nodeMod.loadAgentProfilesFile === "function" && typeof nodeMod.resolveStructuredProfile === "function") {
        try {
          let aaHomeDir;
          try {
            if (typeof nodeMod.readLocations === "function") {
              const loc = nodeMod.readLocations(os.homedir());
              if (loc && typeof loc.home === "string" && loc.home.trim()) aaHomeDir = loc.home.trim();
            }
          } catch { /* ignore */ }
          const profiles = nodeMod.loadAgentProfilesFile({
            homeDir: os.homedir(),
            ...(aaHomeDir ? { aaHomeDir } : {}),
            ...(nodeMod.KNOWN_PROFILE_BASE_IDS ? { knownBaseIds: nodeMod.KNOWN_PROFILE_BASE_IDS } : {}),
            onWarn: (msg) => console.warn(`[bootstrap-agent] agent-profiles.json warning: ${msg}`),
          });
          structuredProfile = nodeMod.resolveStructuredProfile(session.cliId, profiles, detectedVersion);
          if (detectedVersion && structuredProfile?.versionPattern) {
            const vp = compileBootstrapVersionPattern(nodeMod, structuredProfile.versionPattern);
            const extracted = vp?.(detectedVersion);
            if (extracted && extracted !== detectedVersion) {
              detectedVersion = extracted;
              structuredProfile = nodeMod.resolveStructuredProfile(session.cliId, profiles, detectedVersion) || structuredProfile;
            }
          }
          if (
            !detectedVersion
            && structuredProfile
            && Array.isArray(structuredProfile.profile?.versionRules)
            && structuredProfile.profile.versionRules.length > 0
            && typeof nodeMod.probeCliVersion === "function"
          ) {
            let probeBin = found?.path;
            if (!probeBin && typeof nodeMod.findExecutable === "function") {
              const candidates = Array.isArray(structuredProfile.commands) && structuredProfile.commands.length > 0
                ? structuredProfile.commands
                : (structuredProfile.command ? [structuredProfile.command] : []);
              const profilePath = structuredProfile.env?.PATH ?? structuredProfile.env?.Path;
              for (const cand of candidates) {
                const hit = nodeMod.findExecutable(cand, profilePath);
                if (hit) { probeBin = hit; break; }
              }
            }
            if (probeBin) {
              const versionParser = compileBootstrapVersionPattern(nodeMod, structuredProfile.versionPattern);
              const probed = await nodeMod.probeCliVersion({
                agentId: structuredProfile.baseRuntime || session.cliId,
                executable: probeBin,
                ...(structuredProfile.versionArgs ? { versionArgs: structuredProfile.versionArgs } : {}),
                ...(versionParser ? { customParser: versionParser } : {}),
                ...(structuredProfile.env ? { env: structuredProfile.env } : {}),
              }).catch(() => undefined);
              if (probed?.ok && (probed.parsedVersion || probed.rawVersion || probed.rawOutput)) {
                detectedVersion =
                  probed.parsedVersion
                  || (versionParser ? versionParser(probed.rawOutput || probed.rawVersion || "") : undefined)
                  || probed.rawVersion;
                structuredProfile = nodeMod.resolveStructuredProfile(session.cliId, profiles, detectedVersion) || structuredProfile;
              }
            }
          }
        } catch { /* ignore profile load failures */ }
      }
      let bin = found?.path;
      if (!bin && structuredProfile && nodeMod && typeof nodeMod.findExecutable === "function") {
        const candidates = Array.isArray(structuredProfile.commands) && structuredProfile.commands.length > 0
          ? structuredProfile.commands
          : (structuredProfile.command ? [structuredProfile.command] : []);
        const profilePath = structuredProfile.env?.PATH ?? structuredProfile.env?.Path;
        for (const cand of candidates) {
          const hit = nodeMod.findExecutable(cand, profilePath);
          if (hit) { bin = hit; break; }
        }
      }
      if (!bin) throw new Error("E_AGENT_UNAVAILABLE");
      const baseCliRuntime = structuredProfile?.baseRuntime || session.cliId;
      const primaryProfileArgs = Array.isArray(structuredProfile?.args)
        ? structuredProfile.args.filter((a) => typeof a === "string")
        : [];
      const profileExtraArgs = Array.isArray(structuredProfile?.extraArgs)
        ? structuredProfile.extraArgs.filter((a) => typeof a === "string")
        : [];
      const fallbackProfileArgs = Array.isArray(structuredProfile?.fallbackArgs)
        ? structuredProfile.fallbackArgs.filter((a) => typeof a === "string")
        : undefined;
      const primaryPrefixArgs = [...primaryProfileArgs, ...profileExtraArgs];
      const fallbackPrefixArgs = fallbackProfileArgs !== undefined
        ? [...fallbackProfileArgs, ...(primaryProfileArgs.length === 0 ? [] : profileExtraArgs)]
        : undefined;
      const hasDistinctProfileFallback = Boolean(
        fallbackPrefixArgs !== undefined
        && JSON.stringify(fallbackPrefixArgs) !== JSON.stringify(primaryPrefixArgs),
      );
      const baseCliEnv = buildBootstrapCliEnv({
        baseEnv: process.env,
        home: os.homedir(),
        nodeMod,
        profileEnv: structuredProfile?.env,
        cliRuntime: baseCliRuntime,
      });
      const runOneShot = (cliArgs, codexOutFile) => new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(makeAbortError());
          return;
        }
        const env = { ...baseCliEnv };
        const useProcessGroup = process.platform !== "win32";
        let launch;
        try {
          launch = useCustomLaunchResolver
            ? resolveCliLaunchImpl(bin, cliArgs, { env })
            : resolveCliLaunchWithNodeMod(nodeMod, bin, cliArgs, { env });
        } catch (err) {
          const wrapped = new Error((err?.message || "CLI launch failed").slice(0, 300));
          if (err?.code) wrapped.code = err.code;
          reject(wrapped);
          return;
        }
        const spawnEnv = launch.env ? { ...env, ...launch.env } : env;
        const child = spawn(launch.file, launch.args, {
          env: spawnEnv,
          detached: useProcessGroup,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
          ...(launch.options || {}),
        });
        // Deliver prompt exclusively via stdin (never argv) so untrusted/multiline prompts cannot trigger
        // Windows cmd.exe injection or exceed the 8,191-char command-line length limit.
        if (child.stdin) {
          child.stdin.on("error", () => {});
          try {
            child.stdin.end(prompt, "utf8");
          } catch { /* ignore EPIPE if child exits early on unknown flag */ }
        }
        let stdout = "";
        let stderr = "";
        let settled = false;
        let killTimer = null;
        const killCliTree = () => {
          if (process.platform === "win32" && child.pid) {
            try {
              const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
                stdio: "ignore",
                windowsHide: true,
              });
              killer.on("error", () => {
                try { child.kill("SIGKILL"); } catch { /* ignore */ }
              });
              killer.unref?.();
            } catch {
              try { child.kill("SIGKILL"); } catch { /* ignore */ }
            }
            if (killTimer) clearTimeout(killTimer);
            killTimer = setTimeout(() => {
              killTimer = null;
              try { child.kill("SIGKILL"); } catch { /* ignore */ }
            }, 1200);
            killTimer.unref?.();
            return;
          }
          try {
            if (useProcessGroup && child.pid) process.kill(-child.pid, "SIGTERM");
            else child.kill("SIGTERM");
          } catch {
            try { child.kill("SIGTERM"); } catch { /* ignore */ }
          }
          if (killTimer) clearTimeout(killTimer);
          killTimer = setTimeout(() => {
            killTimer = null;
            try {
              if (useProcessGroup && child.pid) process.kill(-child.pid, "SIGKILL");
              else child.kill("SIGKILL");
            } catch {
              try { child.kill("SIGKILL"); } catch { /* ignore */ }
            }
          }, 1200);
          killTimer.unref?.();
        };
        const maybeClearCliKillTimer = () => {
          if (!killTimer) return;
          if (useProcessGroup && child.pid && isProcessGroupAlive(child.pid)) return;
          clearTimeout(killTimer);
          killTimer = null;
        };
        const cleanup = () => {
          clearTimeout(timeoutTimer);
          if (signal) {
            try { signal.removeEventListener("abort", onAbort); } catch { /* ignore */ }
          }
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          killCliTree();
          try { child.stdin?.destroy(); } catch { /* ignore */ }
          try { child.stdout?.destroy(); } catch { /* ignore */ }
          try { child.stderr?.destroy(); } catch { /* ignore */ }
          reject(makeAbortError());
        };
        const timeoutTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          killCliTree();
          try { child.stdin?.destroy(); } catch { /* ignore */ }
          reject(new Error("CLI timed out after 90s"));
        }, 90_000);
        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }
        child.stdout.on("data", (c) => {
          if (stdout.length < 2 * 1024 * 1024) stdout += String(c);
        });
        child.stderr.on("data", (c) => {
          if (stderr.length < 512 * 1024) stderr += String(c);
        });
        child.on("error", (err) => {
          maybeClearCliKillTimer();
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error((err?.message || "CLI failed").slice(0, 300)));
        });
        child.on("close", (code) => {
          maybeClearCliKillTimer();
          if (settled) return;
          settled = true;
          cleanup();
          if (code !== 0) {
            if (signal?.aborted) {
              reject(makeAbortError());
              return;
            }
            const combinedOutput = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
            const err = new Error((combinedOutput || `CLI exited with code ${code}`).slice(0, 300));
            Object.defineProperty(err, "cliOutput", { value: combinedOutput.slice(0, 4096), enumerable: false });
            reject(err);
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

      let codexOutFile = null;
      let lastErr;
      try {
        if (baseCliRuntime === "claude") {
          // Orca-aligned stepwise safe fallback: EVERY attempt strictly enforces either `--tools ""`
          // or `--disallowedTools <LEGACY_CLAUDE_BUILTIN_TOOLS>` — NEVER bare `-p --output-format text`.
          let activeProfilePrefixArgs = primaryPrefixArgs;
          let usedProfileFallback = false;
          let useStrictMcp = !hasBootstrapEnterpriseManagedMcpFile(nodeMod, baseCliEnv, process.platform);
          let useSettings = true;
          let useNoSessionPersistence = true;
          let useDontAskAndTools = true;
          let usePermissionModeDefault = true;
          let omitWildcardDisallowed = false;
          const triedSigs = new Set();
          for (let attempt = 0; attempt < 10; attempt++) {
            const args = [...activeProfilePrefixArgs, "-p", "--output-format", "text"];
            if (useDontAskAndTools) {
              args.push("--tools", "");
              if (useStrictMcp) {
                args.push("--strict-mcp-config");
              } else if (!omitWildcardDisallowed) {
                const enterpriseDenied = Array.isArray(nodeMod?.MANAGED_MCP_DISALLOWED_TOOLS)
                  ? nodeMod.MANAGED_MCP_DISALLOWED_TOOLS.join(",")
                  : `mcp__*,${MANAGED_MCP_RESOURCE_TOOLS_NO_WILDCARD}`;
                args.push("--disallowedTools", enterpriseDenied);
              } else {
                args.push("--disallowedTools", MANAGED_MCP_RESOURCE_TOOLS_NO_WILDCARD);
              }
              if (useSettings) args.push("--settings", '{"disableAllHooks":true}');
              args.push("--permission-mode", "dontAsk");
              if (useNoSessionPersistence) args.push("--no-session-persistence");
            } else {
              args.push(
                "--disallowedTools",
                omitWildcardDisallowed ? LEGACY_CLAUDE_BUILTIN_TOOLS_NO_WILDCARD : LEGACY_CLAUDE_BUILTIN_TOOLS,
              );
              if (usePermissionModeDefault) args.push("--permission-mode", "default");
            }
            const sig = JSON.stringify(args);
            if (triedSigs.has(sig)) break;
            triedSigs.add(sig);
            try {
              rawOut = await runOneShot(args, null);
              break;
            } catch (err) {
              lastErr = err;
              const msg = String(err?.cliOutput || err?.message || "");
              const isBatchErr = err?.code === "E_UNSAFE_BATCH_ARGS";
              if (isBatchErr) {
                if (useDontAskAndTools && useSettings) {
                  useSettings = false;
                  continue;
                }
                if (!omitWildcardDisallowed && (!useDontAskAndTools || !useStrictMcp)) {
                  omitWildcardDisallowed = true;
                  continue;
                }
              }
              const rejectedFlag = extractRejectedFlag(msg)?.toLowerCase();
              const isEnterpriseMcpRefusal =
                rejectedFlag === "--strict-mcp-config"
                || /strict-mcp-config|managed-mcp|enterprise.*mcp/i.test(msg);
              const isDontAskOrToolsRejection =
                rejectedFlag === "--tools"
                || rejectedFlag === "--permission-mode"
                || /\bdontask\b|invalid.*permission[- ]mode/i.test(msg);
              const isUnknownFlag = unknownFlagRe.test(msg);
              let degraded = false;
              if (useDontAskAndTools && isEnterpriseMcpRefusal && useStrictMcp) {
                useStrictMcp = false;
                degraded = true;
              } else if (useDontAskAndTools && (rejectedFlag === "--no-session-persistence" || /no-session-persistence/i.test(msg)) && useNoSessionPersistence) {
                useNoSessionPersistence = false;
                degraded = true;
              } else if (useDontAskAndTools && (rejectedFlag === "--settings" || /--settings\b/i.test(msg)) && useSettings) {
                useSettings = false;
                degraded = true;
              } else if (useDontAskAndTools && isDontAskOrToolsRejection) {
                useDontAskAndTools = false;
                degraded = true;
              } else if (!useDontAskAndTools && usePermissionModeDefault && (rejectedFlag === "--permission-mode" || /permission-mode/i.test(msg))) {
                usePermissionModeDefault = false;
                degraded = true;
              } else if (isUnknownFlag && hasDistinctProfileFallback && !usedProfileFallback) {
                usedProfileFallback = true;
                activeProfilePrefixArgs = fallbackPrefixArgs;
                degraded = true;
              } else if (isUnknownFlag) {
                if (useDontAskAndTools && useStrictMcp) { useStrictMcp = false; degraded = true; }
                else if (useDontAskAndTools && useNoSessionPersistence) { useNoSessionPersistence = false; degraded = true; }
                else if (useDontAskAndTools && useSettings) { useSettings = false; degraded = true; }
                else if (useDontAskAndTools) { useDontAskAndTools = false; degraded = true; }
                else if (usePermissionModeDefault) { usePermissionModeDefault = false; degraded = true; }
              }
              if (!degraded) throw err;
            }
          }
        } else {
          codexOutFile = path.join(os.tmpdir(), `aa-codex-${randomBytes(6).toString("hex")}.txt`);
          // Preserve `--skip-git-repo-check` and `--sandbox read-only` across retries for unsupported flags
          // (e.g. `--ephemeral` or `-o`), and omit `-o` cleanly when Windows `%TEMP%` contains cmd.exe metachars.
          let activeProfilePrefixArgs = primaryPrefixArgs;
          let usedProfileFallback = false;
          let useEphemeral = true;
          let useOutFile = true;
          let useSkipGitRepoCheck = true;
          const triedSigs = new Set();
          for (let attempt = 0; attempt < 6; attempt++) {
            const args = [...activeProfilePrefixArgs, "exec"];
            if (useSkipGitRepoCheck) args.push("--skip-git-repo-check");
            args.push("--sandbox", "read-only");
            if (useEphemeral) args.push("--ephemeral");
            if (useOutFile && codexOutFile) args.push("-o", codexOutFile);
            args.push("-");
            const sig = JSON.stringify(args);
            if (triedSigs.has(sig)) break;
            triedSigs.add(sig);
            try {
              rawOut = await runOneShot(args, useOutFile ? codexOutFile : null);
              break;
            } catch (err) {
              lastErr = err;
              const msg = String(err?.cliOutput || err?.message || "");
              if (err?.code === "E_UNSAFE_BATCH_ARGS" && useOutFile) {
                useOutFile = false;
                continue;
              }
              if (!unknownFlagRe.test(msg)) throw err;
              const rejectedFlag = extractRejectedFlag(msg)?.toLowerCase();
              let degraded = false;
              if ((rejectedFlag === "--ephemeral" || /--ephemeral\b/i.test(msg)) && useEphemeral) {
                useEphemeral = false;
                degraded = true;
              } else if ((rejectedFlag === "-o" || rejectedFlag === "--output-last-message" || /--output-last-message\b|\boption\s+['"`]?-o['"`]?/i.test(msg)) && useOutFile) {
                useOutFile = false;
                degraded = true;
              } else if ((rejectedFlag === "--skip-git-repo-check" || /--skip-git-repo-check\b/i.test(msg)) && useSkipGitRepoCheck) {
                useSkipGitRepoCheck = false;
                degraded = true;
              } else if (hasDistinctProfileFallback && !usedProfileFallback) {
                usedProfileFallback = true;
                activeProfilePrefixArgs = fallbackPrefixArgs;
                degraded = true;
              } else {
                // Unknown flag not explicitly named: strip optional flags first, preserving `--skip-git-repo-check`.
                if (useEphemeral) { useEphemeral = false; degraded = true; }
                else if (useOutFile) { useOutFile = false; degraded = true; }
                else if (useSkipGitRepoCheck) { useSkipGitRepoCheck = false; degraded = true; }
              }
              if (!degraded) throw err;
            }
          }
        }
        if (rawOut === undefined) {
          throw lastErr ?? new Error("Bootstrap CLI failed without output");
        }
      } finally {
        if (codexOutFile) {
          try { fs.unlinkSync(codexOutFile); } catch { /* ignore */ }
        }
      }
    }

    const trimmed = String(rawOut ?? "").trim();
    const candidates = [];
    const fenceRe = /```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi;
    let fm;
    while ((fm = fenceRe.exec(trimmed)) !== null) {
      if (fm[1] && fm[1].trim().startsWith("{")) candidates.push(fm[1].trim());
    }
    const greedyMatch = trimmed.match(/\{[\s\S]*\}/);
    if (greedyMatch) candidates.push(greedyMatch[0]);
    for (const rawJson of candidates) {
      try {
        const parsed = JSON.parse(rawJson);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const text = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
        const tc = parsed.tool_call && typeof parsed.tool_call.name === "string"
          ? [{ id: "cli_" + randomBytes(4).toString("hex"), name: parsed.tool_call.name, args: parsed.tool_call.args || {} }]
          : [];
        return { text, toolCalls: tc };
      } catch {
        /* try next candidate */
      }
    }
    return { text: trimmed, toolCalls: [] };
  }

  async function runAgentTurn(session) {
    if (session.closed) return;
    const turnId = ++session.turnSeq;
    const ac = new AbortController();
    const signal = ac.signal;
    session.abortController = ac;
    session.busy = true;
    emit(session.id, { type: "thinking", active: true });
    try {
      const maxSteps = Math.max(1, Number(maxStepsOption) || 60);
      const maxProgressOnlySteps = 20;
      let progressOnlySteps = 0;
      let emptyRetries = 0;
      let pauseTurnContinuations = 0;
      let completedNormally = false;
      let stepsUsed = 0;

      while (stepsUsed < maxSteps) {
        if (session.closed) return;
        if (signal.aborted) throw makeAbortError();
        let res;
        if (session.engine === "cli") {
          res = await callLocalCli(session, session.systemPrompt, signal);
        } else {
          const modelCfg = setup.getModelConfigInternal();
          if (!modelCfg) throw new Error("E_MODEL_REQUIRED");
          trackSecretValue(session, modelCfg.key, 8);
          res = modelCfg.protocol === "anthropic"
            ? await callAnthropic(modelCfg, session.systemPrompt, session.messages, signal)
            : await callOpenAi(modelCfg, session.systemPrompt, session.messages, signal);
        }

        if (session.closed) return;
        if (signal.aborted) throw makeAbortError();

        const hasToolCalls = Array.isArray(res.toolCalls) && res.toolCalls.length > 0;
        const stopReason = String(res.stopReason || "");
        const isTruncated = stopReason === "max_tokens" || stopReason === "length" || stopReason === "max_output_tokens";

        if (res.text) {
          emit(session.id, { type: "assistant_message", text: res.text });
        }

        if (!hasToolCalls) {
          if (stopReason === "pause_turn" && pauseTurnContinuations < 3) {
            pauseTurnContinuations++;
            if (res.text) {
              if (session.engine === "cli") {
                session.cliHistory.push({ role: "assistant", text: res.text });
                session.cliHistory.push({ role: "user", text: session.lang === "en" ? "Continue." : "请继续。" });
              } else if (res.rawAssistantMessage) {
                session.messages.push(res.rawAssistantMessage);
                session.messages.push({ role: "user", content: session.lang === "en" ? "Continue." : "请继续。" });
              }
            }
            continue;
          }

          if (!res.text) {
            if (emptyRetries < 2) {
              emptyRetries++;
              if (emptyRetryDelayMs > 0) {
                await raceWithAbort(new Promise((r) => setTimeout(r, emptyRetryDelayMs)), signal);
              }
              continue;
            }
            const emptyNotice = isTruncated
              ? (session.lang === "en"
                  ? "The model hit its output token limit without returning content, so this turn paused. Reply \"continue\" to retry from the current step."
                  : "模型本次输出达到长度上限且未返回内容，本轮已自动暂停。当前进度已保留，回复「继续」即可从当前步骤接着执行。")
              : (session.lang === "en"
                  ? "The model API returned an empty response even after automatic retries, so this turn paused. Reply \"continue\" to resume from the current step."
                  : "模型接口多次返回空内容，本轮已自动暂停。当前进度已保留，回复「继续」即可从当前步骤接着执行。");
            emit(session.id, { type: "assistant_message", text: emptyNotice });
            if (session.engine === "cli") {
              session.cliHistory.push({ role: "assistant", text: emptyNotice });
            } else {
              session.messages.push({ role: "assistant", content: emptyNotice });
            }
            completedNormally = true;
            break;
          }

          if (session.engine === "cli") {
            session.cliHistory.push({ role: "assistant", text: res.text || "" });
          } else if (res.rawAssistantMessage) {
            session.messages.push(res.rawAssistantMessage);
          }
          if (isTruncated) {
            const truncHint = session.lang === "en"
              ? "The reply above hit the model's single-turn output limit and was cut off. Reply \"continue\" to keep going."
              : "上一条回复触达了模型单次输出上限而被截断，回复「继续」即可接着往下执行。";
            emit(session.id, { type: "assistant_message", text: truncHint });
          }
          completedNormally = true;
          break;
        }

        emptyRetries = 0;

        const abortedResult = {
          ok: false,
          aborted: true,
          error: "E_ABORTED",
          detail: "Interrupted by user",
        };
        let abortedMidTools = false;

        const runOrRejectTool = async (tc) => {
          if (tc.parseError) {
            emit(session.id, { type: "tool_done", tool: tc.name, ok: false, error: "E_INVALID_TOOL_ARGS" });
            return {
              ok: false,
              error: "E_INVALID_TOOL_ARGS",
              detail: scrubForUi(session, tc.parseError).slice(0, 400),
            };
          }
          return executeTool(session, tc.name, tc.args, { signal });
        };

        if (session.engine === "cli") {
          if (res.text) session.cliHistory.push({ role: "assistant", text: res.text });
          for (const tc of res.toolCalls) {
            if (abortedMidTools || signal.aborted) {
              abortedMidTools = true;
              session.cliHistory.push({
                role: "tool",
                text: `${tc.name} => ${JSON.stringify(abortedResult)}`,
              });
              continue;
            }
            try {
              const out = await runOrRejectTool(tc);
              session.cliHistory.push({
                role: "tool",
                text: `${tc.name} => ${JSON.stringify(out)}`,
              });
            } catch (err) {
              if (isAbortError(err, signal)) {
                abortedMidTools = true;
                session.cliHistory.push({
                  role: "tool",
                  text: `${tc.name} => ${JSON.stringify(abortedResult)}`,
                });
              } else {
                throw err;
              }
            }
          }
          if (abortedMidTools) throw makeAbortError();
        } else {
          session.messages.push(res.rawAssistantMessage);
          const modelCfg = setup.getModelConfigInternal();
          if (modelCfg?.protocol === "anthropic") {
            const toolResults = [];
            for (const tc of res.toolCalls) {
              if (abortedMidTools || signal.aborted) {
                abortedMidTools = true;
                toolResults.push({
                  type: "tool_result",
                  tool_use_id: tc.id,
                  content: JSON.stringify(abortedResult),
                });
                continue;
              }
              try {
                const out = await runOrRejectTool(tc);
                toolResults.push({
                  type: "tool_result",
                  tool_use_id: tc.id,
                  content: JSON.stringify(out),
                });
              } catch (err) {
                if (isAbortError(err, signal)) {
                  abortedMidTools = true;
                  toolResults.push({
                    type: "tool_result",
                    tool_use_id: tc.id,
                    content: JSON.stringify(abortedResult),
                  });
                } else {
                  throw err;
                }
              }
            }
            session.messages.push({ role: "user", content: toolResults });
            if (abortedMidTools) throw makeAbortError();
          } else {
            for (const tc of res.toolCalls) {
              if (abortedMidTools || signal.aborted) {
                abortedMidTools = true;
                session.messages.push({
                  role: "tool",
                  tool_call_id: tc.id,
                  content: JSON.stringify(abortedResult),
                });
                continue;
              }
              try {
                const out = await runOrRejectTool(tc);
                session.messages.push({
                  role: "tool",
                  tool_call_id: tc.id,
                  content: JSON.stringify(out),
                });
              } catch (err) {
                if (isAbortError(err, signal)) {
                  abortedMidTools = true;
                  session.messages.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify(abortedResult),
                  });
                } else {
                  throw err;
                }
              }
            }
            if (abortedMidTools) throw makeAbortError();
          }
        }

        const isProgressOnly = res.toolCalls.every((tc) => tc.name === "update_setup_progress");
        if (isProgressOnly && progressOnlySteps < maxProgressOnlySteps) {
          progressOnlySteps++;
        } else {
          stepsUsed++;
        }
      }
      if (!completedNormally && !session.closed) {
        const limitNote = session.lang === "en"
          ? `Paused after ${maxSteps} consecutive tool steps to avoid an infinite loop. Everything completed so far is saved — reply "continue" to resume from here.`
          : `本轮已连续执行 ${maxSteps} 步操作，为避免死循环已自动暂停。目前已完成的配置与修改都已保留，回复「继续」即可接着往下执行。`;
        emit(session.id, { type: "assistant_message", text: limitNote });
        if (session.engine === "cli") {
          session.cliHistory.push({ role: "assistant", text: limitNote });
        } else {
          session.messages.push({ role: "assistant", content: limitNote });
        }
      }
      if (!session.closed && session.progress) {
        if (session.progress.status === "running") {
          if (session.progress.percent >= 100) {
            emitProgressUpdate(session, {
              phase: "done",
              step: 5,
              percent: 100,
              status: "done",
              messageKey: "setup.agentSetup.progressDone",
            });
          } else {
            emitProgressUpdate(session, {
              phase: session.progress.phase,
              step: session.progress.step,
              percent: session.progress.percent,
              status: "paused",
              messageKey: "setupAgent.progressWaitingInput",
              resetLogs: true,
            });
          }
        } else if (session.progress.status === "error" && session.progress.messageKey === "setupAgent.progressPaused") {
          emitProgressUpdate(session, {
            phase: session.progress.phase,
            step: session.progress.step,
            percent: session.progress.percent,
            status: "paused",
            messageKey: "setupAgent.progressWaitingInput",
          });
        }
      }
    } catch (err) {
      if (isAbortError(err, signal)) {
        if (!session.closed) {
          const note = session.lang === "en"
            ? "(Operation interrupted by user.)"
            : "（当前操作已被用户中断。）";
          if (session.engine === "cli") {
            const last = session.cliHistory[session.cliHistory.length - 1];
            if (!last || last.role !== "assistant") {
              session.cliHistory.push({ role: "assistant", text: note });
            }
          } else {
            const last = session.messages[session.messages.length - 1];
            if (!last || last.role !== "assistant") {
              session.messages.push({ role: "assistant", content: note });
            }
          }
          if (session.progress && session.progress.status === "running") {
            emitProgressUpdate(session, {
              phase: session.progress.phase,
              step: session.progress.step,
              percent: session.progress.percent,
              status: "paused",
              messageKey: "setupAgent.progressInterrupted",
            });
          }
          emit(session.id, { type: "aborted" });
        }
      } else if (!session.closed) {
        const safeMsg = scrubForUi(session, err?.message || "Setup assistant error").slice(0, 300);
        const errNote = session.lang === "en"
          ? `(Previous request failed: ${safeMsg})`
          : `（上一步请求失败：${safeMsg}）`;
        if (session.engine === "cli") {
          const last = session.cliHistory[session.cliHistory.length - 1];
          if (!last || last.role !== "assistant") {
            session.cliHistory.push({ role: "assistant", text: errNote });
          }
        } else {
          const last = session.messages[session.messages.length - 1];
          if (!last || last.role !== "assistant") {
            session.messages.push({ role: "assistant", content: errNote });
          }
        }
        if (session.progress && session.progress.status === "running") {
          emitProgressUpdate(session, {
            phase: session.progress.phase,
            step: session.progress.step,
            percent: session.progress.percent,
            status: "error",
            messageKey: "setupAgent.progressError",
          });
        }
        emit(session.id, { type: "error", message: safeMsg });
      }
    } finally {
      if (session.turnSeq === turnId) {
        session.busy = false;
        session.abortController = null;
        session.turnPromise = null;
        if (!session.closed) {
          emit(session.id, { type: "thinking", active: false });
        }
      }
    }
  }

  function launchTurn(session) {
    session.busy = true;
    const p = runAgentTurn(session).catch(() => {});
    session.turnPromise = p;
    return p;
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
      progress: null,
      abortController: null,
      turnPromise: null,
      turnSeq: 0,
      closed: false,
      busy: false,
    };
    sessions.set(id, session);

    const errCtx = typeof input.errorContext === "string" ? input.errorContext.trim().slice(0, 800) : "";
    const baseKickoff = lang === "zh"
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
    const kickoff = errCtx
      ? (lang === "zh"
          ? `${baseKickoff}\n\n刚才直连安装遇到报错：${errCtx}\n请先扫描本机环境并帮我排查修复这个报错。`
          : `${baseKickoff}\n\nDirect SSH installation just failed with: ${errCtx}\nPlease scan my local environment and help diagnose and fix this error first.`)
      : baseKickoff;

    if (engine === "cli") {
      session.cliHistory.push({ role: "user", text: kickoff });
    } else {
      session.messages.push({ role: "user", content: kickoff });
    }

    launchTurn(session);
    return { sessionId: id, mode, engine };
  }

  async function send({ sessionId, text }) {
    const session = sessions.get(sessionId);
    if (!session || session.closed) throw new Error("E_SESSION_NOT_FOUND");
    const clean = String(text ?? "").trim();
    if (!clean) return { ok: true };
    if (session.busy && session.abortController?.signal.aborted && session.turnPromise) {
      await Promise.race([session.turnPromise, new Promise((r) => setTimeout(r, 1500))]);
    }
    if (session.busy) throw new Error("E_BUSY");
    if (session.engine === "cli") {
      session.cliHistory.push({ role: "user", text: clean });
    } else {
      session.messages.push({ role: "user", content: clean });
    }
    launchTurn(session);
    return { ok: true };
  }

  async function stop({ sessionId } = {}) {
    const session = sessions.get(sessionId);
    if (!session || session.closed) return { ok: true, stopped: false };
    if (!session.busy && !session.abortController) return { ok: true, stopped: false };
    const pendingTurn = session.turnPromise;
    try {
      session.abortController?.abort(makeAbortError());
    } catch { /* ignore */ }
    if (pendingTurn) {
      await Promise.race([pendingTurn, new Promise((r) => setTimeout(r, 1500))]);
    }
    return { ok: true, stopped: true };
  }

  // Kept as no-op IPC compatibility shims; conversational flow no longer uses blocking popup cards.
  async function submitSecret() { return { ok: true }; }
  async function submitConfirm() { return { ok: true }; }

  async function close({ sessionId }) {
    const session = sessions.get(sessionId);
    if (!session) return { ok: true };
    session.closed = true;
    try {
      session.abortController?.abort(makeAbortError());
    } catch { /* ignore */ }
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
    stop,
    submitSecret,
    submitConfirm,
    close,
    closeAll,
  };
}

module.exports = {
  createBootstrapAgentManager,
  TOOL_SPECS,
  resolveBootstrapCliLaunch,
  buildBootstrapCliEnv,
  extractRejectedCliFlag,
  LEGACY_CLAUDE_BUILTIN_TOOLS,
  UNKNOWN_FLAG_RE,
};
