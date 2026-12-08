"use strict";

/**
 * Desktop-driven Remote Server Auto-Upgrader over SSH.
 *
 * Reuses `server-provisioner.cjs`'s hardened SSH machinery (alias / keyFile / keyPaste / password /
 * ssh-agent, SSH_ASKPASS, host-key change protection, secret scrubbing) and uploads the bundled
 * `ops/upgrade-server.sh` script to execute a backup-first, rollback-safe server upgrade with
 * real-time progress streaming back to the Desktop UI.
 *
 * Does NOT touch `desktop/src/setup.cjs`, `ops/install-server.sh`, or `server/core/src/http/server.ts`.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const {
  validateServerInput,
  checkHostKeyFingerprint,
  classifySshError,
  scrubSecrets,
  runSshCommand,
  uploadFileToServer,
} = require("./server-provisioner.cjs");
const { isNewerVersion, compareSemver } = require("./updater.cjs");
const { DEFAULT_RELEASES_PAGE_URL } = require("./release-config.cjs");

function shellQuote(s) {
  return "'" + String(s ?? "").replace(/'/g, "'\\''") + "'";
}

function parseKeyValueOutput(text) {
  const out = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const idx = rawLine.indexOf("=");
    if (idx <= 0) continue;
    const k = rawLine.slice(0, idx).trim();
    const v = rawLine.slice(idx + 1).trim();
    if (/^AA_[A-Z0-9_]+$/.test(k)) out[k] = v;
  }
  return out;
}

/** Parse one `AA_UPGRADE_PROGRESS phase=... pct=... msg=...` stderr line emitted by `ops/upgrade-server.sh`. */
function parseUpgradeProgressLine(line) {
  const m = /^AA_UPGRADE_PROGRESS\s+phase=([a-z0-9_-]+)\s+pct=(\d+)\s+msg=(.*)$/.exec(String(line || "").trim());
  if (!m) return null;
  return {
    phase: m[1],
    percent: Math.max(0, Math.min(100, Number(m[2]) || 0)),
    message: m[3].trim(),
  };
}

/** Parse the final JSON object printed on stdout by `ops/upgrade-server.sh`. */
function parseUpgradeResultJson(stdout) {
  const lines = String(stdout || "").trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.ok === "boolean") return parsed;
    } catch {
      /* continue scanning */
    }
  }
  return null;
}

function resolveBundledUpgradeScriptPath({ isPackaged = false, resourcesPath = "", devRoot = "" } = {}) {
  const candidates = [
    ...(isPackaged && resourcesPath ? [path.join(resourcesPath, "ops", "upgrade-server.sh")] : []),
    ...(devRoot ? [path.join(devRoot, "ops", "upgrade-server.sh")] : []),
    path.resolve(__dirname, "..", "..", "ops", "upgrade-server.sh"),
  ];
  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return null;
}

const INSPECT_SERVER_SCRIPT = [
  'ROOT="${AA_INSTALL_ROOT:-/opt/anywhereai}";',
  'STATE_DIR="${AA_STATE_DIR:-/etc/anywhereai}";',
  'DATA_DIR="${AA_DATA_DIR:-/var/lib/anywhereai/data}";',
  'BACKUP_ROOT="${AA_BACKUP_DIR:-/var/lib/anywhereai/backups}";',
  'RUN_DIR="${AA_RUN_DIR:-/var/lib/anywhereai/run}";',
  'echo AA_OS=$(uname -s 2>/dev/null || echo unknown);',
  'echo AA_ARCH=$(uname -m 2>/dev/null || echo unknown);',
  'echo AA_INSTALLED=$(test -e "$ROOT/current" && echo 1 || echo 0);',
  'HAS_SYS=$(command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system && echo 1 || echo 0);',
  'SM=$([ "$HAS_SYS" = 1 ] && echo systemd || echo supervisor);',
  'echo AA_SERVICE_MANAGER=$SM;',
  'CUR_VER="";',
  'if [ -f "$ROOT/current/RELEASE_MANIFEST.json" ]; then CUR_VER=$(sed -n "s/.*\\"version\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" "$ROOT/current/RELEASE_MANIFEST.json" 2>/dev/null | head -n 1 || true); fi;',
  'if [ -z "$CUR_VER" ] && [ -f "$ROOT/current/packages/core/package.json" ]; then CUR_VER=$(sed -n "s/.*\\"version\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" "$ROOT/current/packages/core/package.json" 2>/dev/null | head -n 1 || true); fi;',
  'echo AA_VERSION=${CUR_VER:-unknown};',
  'MIG_COUNT=0; LATEST_MIG="";',
  'if [ -d "$ROOT/current/packages/core/migrations" ]; then MIG_COUNT=$(ls -1 "$ROOT/current/packages/core/migrations"/*.sql 2>/dev/null | wc -l | tr -d "[:space:]"); LATEST_MIG=$(ls -1 "$ROOT/current/packages/core/migrations"/*.sql 2>/dev/null | sort | tail -n 1 | xargs -r basename 2>/dev/null || true); fi;',
  'echo AA_MIGRATION_COUNT=${MIG_COUNT:-0};',
  'echo AA_LATEST_MIGRATION=$LATEST_MIG;',
  'echo AA_DISK_FREE_MB=$(df -Pm "$ROOT" 2>/dev/null | awk "NR==2{print \\$4}" || df -Pm / 2>/dev/null | awk "NR==2{print \\$4}" || echo 0);',
  'PG_MB=0; if [ -d "$DATA_DIR/pg" ]; then PG_MB=$(du -sm "$DATA_DIR/pg" 2>/dev/null | awk "{print \\$1}" || echo 0); fi;',
  'echo AA_PG_MB=${PG_MB:-0};',
  'DB_MODE=none; if grep -q "^DATABASE_URL=." "$STATE_DIR/core.env" 2>/dev/null; then DB_MODE=external; elif [ -d "$DATA_DIR/pg/data" ]; then DB_MODE=embedded; fi;',
  'echo AA_DB_MODE=$DB_MODE;',
  'AA_PORT=$(sed -n "s/^AA_PORT=//p" "$STATE_DIR/core.env" 2>/dev/null | head -n 1 | tr -d "\\r" || true); AA_PORT=${AA_PORT:-8787};',
  'echo AA_PORT=$AA_PORT;',
  'if [ "$SM" = systemd ]; then echo AA_CORE_STATUS=$(systemctl is-active anywhereai-core 2>/dev/null || echo inactive); echo AA_CHIEF_STATUS=$(systemctl is-active anywhereai-chief 2>/dev/null || echo inactive); else CHK() { F="$RUN_DIR/$1.sup.pid"; if [ -s "$F" ] && kill -0 "$(cat "$F" 2>/dev/null)" 2>/dev/null; then echo active; else echo inactive; fi; }; echo AA_CORE_STATUS=$(CHK core); echo AA_CHIEF_STATUS=$(CHK chief); fi;',
  'HEALTH=$(curl -fsS --max-time 3 --noproxy "*" "http://127.0.0.1:${AA_PORT}/healthz" >/dev/null 2>&1 && echo 1 || echo 0);',
  'echo AA_HEALTH_OK=$HEALTH;',
  'ACTIVE_SESS=0;',
  'TOK=$(sed -n "s/^AA_ADMIN_TOKEN=//p" "$STATE_DIR/core.env" 2>/dev/null | head -n 1 | tr -d "\\r" || true);',
  'if [ -n "$TOK" ]; then SJ=$(curl -fsS --max-time 3 --noproxy "*" -H "authorization: Bearer $TOK" "http://127.0.0.1:${AA_PORT}/api/v1/sessions?state=running&limit=20" 2>/dev/null || true); if [ -n "$SJ" ]; then ACTIVE_SESS=$(printf "%s" "$SJ" | grep -o "\\"id\\"[[:space:]]*:" | wc -l | tr -d "[:space:]"); fi; fi;',
  'echo AA_ACTIVE_SESSIONS=${ACTIVE_SESS:-0};',
  'BACKUP_CNT=$(ls -1d "$BACKUP_ROOT"/upgrade-* 2>/dev/null | wc -l | tr -d "[:space:]" || echo 0);',
  'echo AA_BACKUP_COUNT=${BACKUP_CNT:-0};',
  'echo AA_HAS_CHIEF=$(test -f "$STATE_DIR/chief.env" && echo 1 || echo 0);',
].join(" ");

function buildSshContextCommand(cfg, remoteCmd, { useSudo = true } = {}) {
  if (!useSudo) return { cmd: `sh -c ${shellQuote(remoteCmd)}`, stdinData: null };
  if (cfg.sudoPassword) {
    return {
      cmd: `if [ "$(id -u)" -eq 0 ]; then sh -c ${shellQuote(remoteCmd)} </dev/null; elif sudo -n true >/dev/null 2>&1; then sudo -n sh -c ${shellQuote(remoteCmd)} </dev/null; else sudo -S -p '' sh -c ${shellQuote(remoteCmd)}; fi`,
      stdinData: cfg.sudoPassword + "\n",
    };
  }
  return {
    cmd: `if [ "$(id -u)" -eq 0 ]; then sh -c ${shellQuote(remoteCmd)}; else sudo -n sh -c ${shellQuote(remoteCmd)}; fi`,
    stdinData: null,
  };
}

function createServerUpdater(deps = {}) {
  const {
    app,
    setup,
    appUpdater,
    onProgress,
    hooks = {},
  } = deps;

  let activeUpgradeAbort = null;
  let upgrading = false;

  const emitProgress = (evt) => {
    try {
      onProgress?.(evt);
    } catch {
      /* ignore listener errors */
    }
  };

  function resolveSshInput(rawInput = {}) {
    const managed = setup?.getManagedServer?.() || null;
    const merged = { ...(managed || {}), ...(rawInput || {}) };
    // Never inherit stale authMode if user explicitly provided a different credential shape
    if (rawInput?.sshAlias && !rawInput?.authMode) merged.authMode = "alias";
    else if (rawInput?.keyContent && !rawInput?.authMode) merged.authMode = "keyPaste";
    else if (rawInput?.keyPath && !rawInput?.authMode) merged.authMode = "keyFile";
    else if (rawInput?.password && !rawInput?.authMode && !merged.keyPath && !merged.sshAlias) merged.authMode = "password";
    return merged;
  }

  async function getServerContext() {
    let status = null;
    try {
      status = await setup?.status?.();
    } catch {
      status = null;
    }
    const managedServer = setup?.getManagedServer?.() || status?.managedServer || null;
    const updaterState = appUpdater?.getState?.() || null;
    return {
      mode: status?.mode || null,
      connected: Boolean(status?.hub?.url),
      serverUrl: status?.serverUrl || status?.hub?.url || null,
      managedServer,
      sshHosts: Array.isArray(status?.sshHosts) ? status.sshHosts : [],
      sshKeys: Array.isArray(status?.sshKeys) ? status.sshKeys : [],
      latestServerRelease: updaterState?.serverManifest || null,
      latestVersion: updaterState?.latestVersion || null,
      upgrading,
    };
  }

  async function ensureLatestServerManifest(mirrorPrefix) {
    let manifest = appUpdater?.getLatestManifest?.() || null;
    if (!manifest) {
      await appUpdater?.check?.({ silent: true, mirrorPrefix });
      manifest = appUpdater?.getLatestManifest?.() || null;
    }
    return manifest;
  }

  async function inspectServer(rawInput = {}) {
    const input = resolveSshInput(rawInput);
    const runFn = hooks.runSshCommand || runSshCommand;
    const res = await runFn(
      { ...input, command: INSPECT_SERVER_SCRIPT, sudo: true, timeoutSec: 30 },
      { ...hooks, homeDir: hooks.homeDir || app?.getPath?.("home") || os.homedir() },
    );

    if (!res.ok && !String(res.stdout || "").includes("AA_INSTALLED=")) {
      const code = classifySshError(res.stderr, res.stdout, "E_SSH_FAILED");
      const err = new Error(code);
      err.code = code;
      err.detail = scrubSecrets(res.stderr || res.stdout || "SSH inspect failed").slice(0, 600);
      throw err;
    }

    const kv = parseKeyValueOutput(res.stdout);
    const archRaw = kv.AA_ARCH || "";
    const serverArch = archRaw === "aarch64" || archRaw === "arm64" ? "linux-arm64" : "linux-x64";
    const currentVersion = kv.AA_VERSION && kv.AA_VERSION !== "unknown" ? kv.AA_VERSION : null;
    const currentMigrations = Number(kv.AA_MIGRATION_COUNT || 0) || 0;
    const currentLatestMig = kv.AA_LATEST_MIGRATION || null;

    const manifest = await ensureLatestServerManifest(input.mirror);
    const latestVersion = manifest?.version || null;
    const serverAsset = manifest?.server?.[serverArch] || null;
    const targetMigrationCount = typeof manifest?.server?.migrationCount === "number" ? manifest.server.migrationCount : null;
    const targetLatestMig = manifest?.server?.latestMigration || null;

    const updateAvailable = Boolean(
      latestVersion && (!currentVersion || isNewerVersion(latestVersion, currentVersion)),
    );
    const hasNewMigrations = Boolean(
      (targetMigrationCount !== null && targetMigrationCount > currentMigrations) ||
        (targetLatestMig && currentLatestMig && targetLatestMig !== currentLatestMig),
    );

    return {
      ok: true,
      target: res.target,
      installed: kv.AA_INSTALLED === "1",
      os: kv.AA_OS || "Linux",
      arch: archRaw || "x86_64",
      serverArch,
      serviceManager: kv.AA_SERVICE_MANAGER === "systemd" ? "systemd" : "supervisor",
      currentVersion,
      latestVersion,
      tag: manifest?.tag || null,
      releaseNotes: manifest?.releaseNotes || "",
      releaseUrl: manifest?.releaseUrl || DEFAULT_RELEASES_PAGE_URL,
      updateAvailable,
      alreadyUpToDate: Boolean(currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) >= 0),
      dbMode: kv.AA_DB_MODE || "embedded",
      diskFreeMb: Number(kv.AA_DISK_FREE_MB || 0) || 0,
      pgDataMb: Number(kv.AA_PG_MB || 0) || 0,
      activeSessionsCount: Number(kv.AA_ACTIVE_SESSIONS || 0) || 0,
      backupCount: Number(kv.AA_BACKUP_COUNT || 0) || 0,
      coreStatus: kv.AA_CORE_STATUS || "unknown",
      chiefStatus: kv.AA_CHIEF_STATUS || "unknown",
      hasChief: kv.AA_HAS_CHIEF === "1",
      healthOk: kv.AA_HEALTH_OK === "1",
      currentMigrations,
      targetMigrationCount,
      hasNewMigrations,
      bundleAsset: serverAsset
        ? {
            filename: serverAsset.filename,
            url: serverAsset.url,
            size: serverAsset.size || 0,
            sha256: serverAsset.sha256 || null,
          }
        : null,
    };
  }

  async function upgradeServer(rawInput = {}) {
    if (upgrading) {
      const err = new Error("E_SERVER_UPGRADE_IN_PROGRESS");
      err.code = "E_SERVER_UPGRADE_IN_PROGRESS";
      throw err;
    }
    if (rawInput?.confirmed !== true) {
      const err = new Error("E_CONFIRMATION_REQUIRED");
      err.code = "E_CONFIRMATION_REQUIRED";
      throw err;
    }

    const input = resolveSshInput(rawInput);
    const homeDir = hooks.homeDir || app?.getPath?.("home") || os.homedir();
    const scriptPath =
      hooks.upgradeScriptPath ||
      resolveBundledUpgradeScriptPath({
        isPackaged: Boolean(app?.isPackaged),
        resourcesPath: process.resourcesPath || "",
      });
    if (!scriptPath || !fs.existsSync(scriptPath)) {
      const err = new Error("E_UPGRADE_SCRIPT_MISSING");
      err.code = "E_UPGRADE_SCRIPT_MISSING";
      err.detail = "Bundled ops/upgrade-server.sh not found.";
      throw err;
    }

    upgrading = true;
    const ctl = new AbortController();
    activeUpgradeAbort = ctl;

    try {
      emitProgress({ phase: "preflight", percent: 3, message: "Connecting to server and verifying SSH host..." });

      const manifest = await ensureLatestServerManifest(input.mirror);
      const targetVersion = String(input.targetVersion || manifest?.version || "").trim();
      const targetArch = input.serverArch === "linux-arm64" ? "linux-arm64" : "linux-x64";
      const asset = manifest?.server?.[targetArch] || null;
      const bundleUrl = String(input.bundleUrl || asset?.url || "").trim();
      const bundleSha256 = String(input.bundleSha256 || asset?.sha256 || "").trim();

      // Upload verified local upgrade-server.sh to a unique remote temp file
      const runId = crypto.randomBytes(6).toString("hex");
      const remoteScript = `/tmp/aa-upgrade-${runId}.sh`;
      const uploadFn = hooks.uploadFileToServer || uploadFileToServer;
      await uploadFn(
        { ...input, localPath: scriptPath, remotePath: remoteScript, timeoutSec: 60 },
        { ...hooks, homeDir, signal: ctl.signal },
      );

      // Build safe CLI args (all quoted via shellQuote; zero secrets in argv!)
      const flagParts = ["--print-json"];
      if (bundleUrl) flagParts.push("--bundle", shellQuote(bundleUrl));
      if (bundleSha256) flagParts.push("--sha256", shellQuote(bundleSha256));
      if (targetVersion) flagParts.push("--version", shellQuote(targetVersion));
      if (input.mirror) flagParts.push("--mirror", shellQuote(String(input.mirror).trim()));
      if (input.force === true) flagParts.push("--force");

      const remoteExec = `chmod 700 ${shellQuote(remoteScript)} && bash ${shellQuote(remoteScript)} ${flagParts.join(" ")}; RC=$?; rm -f ${shellQuote(remoteScript)} >/dev/null 2>&1 || true; exit $RC`;

      // Run with live stderr progress streaming when using real SSH (or hooks.runUpgradeCommand for tests)
      let result;
      if (typeof hooks.runUpgradeCommand === "function") {
        result = await hooks.runUpgradeCommand(
          { input, remoteScript, remoteExec, emitProgress },
          { signal: ctl.signal },
        );
      } else {
        result = await runStreamingSshUpgrade(input, remoteExec, {
          homeDir,
          signal: ctl.signal,
          onProgressLine: (line) => {
            const parsed = parseUpgradeProgressLine(line);
            if (parsed) {
              emitProgress(parsed);
            } else if (line.trim()) {
              emitProgress({
                phase: "log",
                percent: -1,
                message: scrubSecrets(line.trim(), []).slice(0, 300),
              });
            }
          },
        });
      }

      const parsedJson = parseUpgradeResultJson(result.stdout);
      if (parsedJson) {
        if (parsedJson.ok) {
          emitProgress({
            phase: "done",
            percent: 100,
            message: `Upgraded server from v${parsedJson.fromVersion} to v${parsedJson.toVersion}`,
          });
        } else {
          emitProgress({
            phase: "error",
            percent: 100,
            message: parsedJson.message || parsedJson.code || "Server upgrade failed",
          });
        }
        return parsedJson;
      }

      // Non-JSON exit (e.g. SSH dropped mid-upgrade)
      const errCode = classifySshError(result.stderr, result.stdout, "E_SERVER_UPGRADE_FAILED");
      return {
        ok: false,
        code: errCode,
        message: "Server upgrade did not return a completion status",
        detail: scrubSecrets((result.stderr || result.stdout || "").slice(-800)),
        rolledBack: false,
        rollbackHealthy: false,
      };
    } finally {
      upgrading = false;
      if (activeUpgradeAbort === ctl) activeUpgradeAbort = null;
    }
  }

  function cancelUpgrade() {
    if (activeUpgradeAbort) {
      activeUpgradeAbort.abort();
      activeUpgradeAbort = null;
      return { canceled: true };
    }
    return { canceled: false };
  }

  return {
    getServerContext,
    inspectServer,
    upgradeServer,
    cancelUpgrade,
  };
}

/**
 * Execute the remote upgrade command over SSH while streaming stderr lines live for UI progress.
 * Uses the exact same input validation, host-key check, and ephemeral askpass security model as
 * `server-provisioner.cjs`.
 */
async function runStreamingSshUpgrade(input, remoteExec, opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const cfg = validateServerInput(input, homeDir);
  const hostCheck = await checkHostKeyFingerprint(cfg, opts);
  if (hostCheck.status === "changed") {
    const err = new Error("E_SSH_HOST_KEY_CHANGED");
    err.code = "E_SSH_HOST_KEY_CHANGED";
    err.detail = hostCheck.resetCommand;
    throw err;
  }

  // Build ephemeral SSH context identically to server-provisioner (no secrets in argv or persistent files)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ssh-upd-"), { mode: 0o700 });
  fs.chmodSync(tmpDir, 0o700);
  const sshArgs = [
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=4",
  ];
  const env = { ...process.env };
  let keyFileToWipe = null;

  try {
    if (cfg.authMode === "alias") {
      const cfgPath = path.join(homeDir, ".ssh", "config");
      if (fs.existsSync(cfgPath)) sshArgs.push("-F", cfgPath);
    } else {
      if (cfg.port && cfg.port !== 22) sshArgs.push("-p", String(cfg.port));
      if (cfg.user) sshArgs.push("-l", cfg.user);
    }

    if (cfg.authMode === "keyFile" && cfg.keyPath) {
      sshArgs.push("-i", cfg.keyPath, "-o", "IdentitiesOnly=yes");
    } else if (cfg.authMode === "keyPaste" && cfg.keyContent) {
      keyFileToWipe = path.join(tmpDir, "id_ephemeral");
      fs.writeFileSync(keyFileToWipe, cfg.keyContent.endsWith("\n") ? cfg.keyContent : cfg.keyContent + "\n", { mode: 0o600 });
      sshArgs.push("-i", keyFileToWipe, "-o", "IdentitiesOnly=yes");
    }

    const askSecret = cfg.authMode === "password" ? cfg.password : cfg.passphrase;
    let detached = false;
    if (askSecret) {
      const askpass = path.join(tmpDir, "askpass.sh");
      fs.writeFileSync(askpass, "#!/bin/sh\nprintf '%s\\n' \"$AA_SSH_ASKPASS_SECRET\"\n", { mode: 0o700 });
      env.SSH_ASKPASS = askpass;
      env.SSH_ASKPASS_REQUIRE = "force";
      env.DISPLAY = env.DISPLAY || "anywhereai:0";
      env.AA_SSH_ASKPASS_SECRET = askSecret;
      detached = true;
    } else {
      sshArgs.push("-o", "BatchMode=yes");
    }

    const { cmd, stdinData } = buildSshContextCommand(cfg, remoteExec, { useSudo: true });

    return await new Promise((resolve, reject) => {
      const child = spawn(opts.sshBin || "ssh", [...sshArgs, cfg.target, cmd], {
        env,
        detached,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let stderrLineBuf = "";
      const timeoutMs = 12 * 60 * 1000;
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      };
      opts.signal?.addEventListener?.("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
        if (stdout.length > 128_000) stdout = stdout.slice(-128_000);
      });
      child.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stderr += text;
        if (stderr.length > 128_000) stderr = stderr.slice(-128_000);
        stderrLineBuf += text;
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() || "";
        for (const l of lines) {
          try {
            opts.onProgressLine?.(scrubSecrets(l, cfg.secrets));
          } catch {
            /* ignore */
          }
        }
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener?.("abort", onAbort);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener?.("abort", onAbort);
        if (stderrLineBuf.trim()) {
          try {
            opts.onProgressLine?.(scrubSecrets(stderrLineBuf.trim(), cfg.secrets));
          } catch {
            /* ignore */
          }
        }
        resolve({
          code: typeof code === "number" ? code : 1,
          stdout: scrubSecrets(stdout, cfg.secrets),
          stderr: scrubSecrets(stderr, cfg.secrets),
        });
      });

      if (stdinData) {
        child.stdin.write(stdinData);
      }
      child.stdin.end();
    });
  } finally {
    if (keyFileToWipe) {
      try {
        const len = fs.statSync(keyFileToWipe).size;
        fs.writeFileSync(keyFileToWipe, Buffer.alloc(len, 0));
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

module.exports = {
  parseKeyValueOutput,
  parseUpgradeProgressLine,
  parseUpgradeResultJson,
  resolveBundledUpgradeScriptPath,
  buildSshContextCommand,
  createServerUpdater,
};
