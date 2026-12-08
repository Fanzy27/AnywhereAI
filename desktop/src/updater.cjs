"use strict";

/**
 * AnywhereAI Desktop In-App Updater & Atomic Restart Engine.
 *
 * Capabilities by platform:
 * - macOS (.app bundle, signed & notarized .zip):
 *     Check -> top-right tag -> release notes & progress -> stream download (with GitHub mirror
 *     fallback) -> SHA-256 verification -> `ditto` extract -> Info.plist bundle ID & version
 *     verification -> `codesign --verify --deep --strict` + TeamIdentifier parity check ->
 *     graceful quit (flushing stores, DeviceNode, Core, embedded PG) -> detached atomic swap
 *     (with automatic rollback if swap fails) -> in-app relaunch!
 * - Linux AppImage (`process.env.APPIMAGE` writable):
 *     Same full in-app flow: stream download -> SHA-256 + ELF verification -> chmod +x ->
 *     graceful quit -> detached atomic AppImage swap (with rollback) -> relaunch!
 * - Linux .deb / system package, Windows (unsigned — intentionally NO silent self-update),
 *   or macOS running from read-only DMG / AppTranslocation:
 *     Check -> paced non-nagging reminder cadence (24h -> 72h -> 7d backoff, skippable) +
 *     1-click jump to download installer / release page.
 *
 * Security invariants:
 * - Never writes secrets or tokens into logs, state files, or updater helper env.
 * - Never interpolates untrusted filenames/URLs into shell commands (helper receives paths via env).
 * - Never installs an update without verified SHA-256 (and codesign + TeamID parity on macOS).
 * - Never silently downgrades (strict semver comparison: target must be > current).
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { Readable } = require("node:stream");
const { execFileSync, spawn } = require("node:child_process");

const {
  GITHUB_REPO,
  DEFAULT_UPDATE_MANIFEST_URL,
  DEFAULT_GITHUB_RELEASES_API_URL,
  DEFAULT_RELEASES_PAGE_URL,
  DEFAULT_IOS_TESTFLIGHT_URL,
  buildMirrorCandidateUrls,
} = require("./release-config.cjs");

const EXPECTED_MAC_BUNDLE_ID = "app.anywhereai.desktop";
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const INITIAL_CHECK_DELAY_MS = 12_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const MANIFEST_TIMEOUT_MS = 15_000;
const REMINDER_BACKOFF_MS = [
  24 * 60 * 60 * 1000, // 1st snooze: 24h
  72 * 60 * 60 * 1000, // 2nd snooze: 72h
  7 * 24 * 60 * 60 * 1000, // 3rd+ snooze: 7d
];

// =========================================================================
// Pure helpers (exported for exhaustive unit testing)
// =========================================================================

function parseSemver(raw) {
  const s = String(raw ?? "").trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
    raw: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? "-" + m[4] : ""}`,
  };
}

function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1; // release > prerelease
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = typeof ai === "number";
    const bNum = typeof bi === "number";
    if (aNum && bNum) return ai > bi ? 1 : -1;
    if (aNum !== bNum) return aNum ? -1 : 1; // numeric identifiers have lower precedence
    return String(ai).localeCompare(String(bi)) > 0 ? 1 : -1;
  }
  return 0;
}

function isNewerVersion(candidate, current) {
  const c = parseSemver(candidate);
  const cur = parseSemver(current);
  if (!c || !cur) return false;
  return compareSemver(c.raw, cur.raw) > 0;
}

function isSafeDownloadUrl(rawUrl, { allowLoopbackHttp = false } = {}) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return false;
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (allowLoopbackHttp && u.protocol === "http:") {
    const host = u.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  }
  return false;
}

function parseSha256Sums(text) {
  const map = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^\s*([0-9a-fA-F]{64})\s+\*?([^\s].*?)\s*$/.exec(line);
    if (m) {
      map.set(path.basename(m[2].trim()), m[1].toLowerCase());
    }
  }
  return map;
}

function extractReleaseNotesBody(markdown, maxChars = 12_000) {
  const raw = String(markdown || "").replace(/\r\n/g, "\n").trim();
  if (!raw) return "";
  const cutRe = /\n---\s*\n+###\s+(?:Downloads|安装包下载|1-Line)/i;
  const m = cutRe.exec(raw);
  const trimmed = (m ? raw.slice(0, m.index) : raw).trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars).trimEnd()}\n…` : trimmed;
}

function resolveMacAppBundlePath(execPath) {
  if (typeof execPath !== "string" || !execPath) return null;
  const normalized = path.resolve(execPath);
  const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`;
  const idx = normalized.indexOf(marker);
  if (idx <= 0) return null;
  const bundle = normalized.slice(0, idx);
  return bundle.endsWith(".app") ? bundle : null;
}

function isWritablePath(targetPath, fsImpl = fs) {
  try {
    fsImpl.accessSync(targetPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine whether the running desktop client supports verified in-app install + restart,
 * or should operate in paced reminder + download-link mode.
 */
function detectInstallCapability(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const isPackaged = opts.isPackaged === true;
  const execPath = opts.execPath ?? process.execPath;
  const env = opts.env ?? process.env;
  const fsImpl = opts.fs ?? fs;

  if (platform === "win32") {
    // Explicit security boundary: Windows stays in reminder + installer download mode
    // until Authenticode code signing is configured.
    return {
      platform,
      arch,
      platformKey: "win32-x64",
      mode: "remind",
      canInstallInApp: false,
      reason: "windows_unsigned",
      targetPath: null,
    };
  }

  if (platform === "darwin") {
    const platformKey = arch === "arm64" ? "darwin-arm64" : "darwin-x64";
    if (!isPackaged) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        reason: "unpackaged",
        targetPath: null,
      };
    }
    const appPath = resolveMacAppBundlePath(execPath);
    if (!appPath) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        reason: "unpackaged",
        targetPath: null,
      };
    }
    if (appPath.includes("/AppTranslocation/")) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        reason: "app_translocated",
        targetPath: appPath,
      };
    }
    if (appPath.startsWith("/Volumes/")) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        reason: "read_only_volume",
        targetPath: appPath,
      };
    }
    const parentDir = path.dirname(appPath);
    if (!isWritablePath(parentDir, fsImpl) || !isWritablePath(appPath, fsImpl)) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        reason: "permission_denied",
        targetPath: appPath,
      };
    }
    return {
      platform,
      arch,
      platformKey,
      mode: "in-app",
      canInstallInApp: true,
      reason: null,
      targetPath: appPath,
    };
  }

  if (platform === "linux") {
    const appImagePath = typeof env.APPIMAGE === "string" ? env.APPIMAGE.trim() : "";
    if (isPackaged && appImagePath && fsImpl.existsSync(appImagePath)) {
      const parentDir = path.dirname(appImagePath);
      if (isWritablePath(parentDir, fsImpl) && isWritablePath(appImagePath, fsImpl)) {
        return {
          platform,
          arch,
          platformKey: "linux-x64-appimage",
          mode: "in-app",
          canInstallInApp: true,
          reason: null,
          targetPath: appImagePath,
        };
      }
      return {
        platform,
        arch,
        platformKey: "linux-x64-appimage",
        mode: "remind",
        canInstallInApp: false,
        reason: "permission_denied",
        targetPath: appImagePath,
      };
    }
    return {
      platform,
      arch,
      platformKey: "linux-x64-deb",
      mode: "remind",
      canInstallInApp: false,
      reason: isPackaged ? "system_package" : "unpackaged",
      targetPath: null,
    };
  }

  return {
    platform,
    arch,
    platformKey: `${platform}-${arch}`,
    mode: "remind",
    canInstallInApp: false,
    reason: "unsupported_platform",
    targetPath: null,
  };
}

/**
 * Normalize either `update-manifest.json` (schema v1) or a GitHub Releases API payload
 * into a single canonical release descriptor.
 */
function normalizeReleaseManifest(raw, opts = {}) {
  if (!raw || typeof raw !== "object") return null;

  // Format 1: update-manifest.json
  if (raw.schemaVersion === 1 && typeof raw.version === "string" && raw.platforms && typeof raw.platforms === "object") {
    const parsed = parseSemver(raw.version);
    if (!parsed) return null;
    const tag = typeof raw.tag === "string" && raw.tag.trim() ? raw.tag.trim() : `v${parsed.raw}`;
    return {
      schemaVersion: 1,
      version: parsed.raw,
      tag,
      publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : null,
      releaseUrl: typeof raw.releaseUrl === "string" && raw.releaseUrl ? raw.releaseUrl : DEFAULT_RELEASES_PAGE_URL,
      releaseNotes: extractReleaseNotesBody(raw.releaseNotes || ""),
      platforms: raw.platforms,
      server: raw.server && typeof raw.server === "object" ? raw.server : null,
    };
  }

  // Format 2: GitHub Releases API (`/repos/.../releases/latest`)
  if (typeof raw.tag_name === "string" && Array.isArray(raw.assets)) {
    const parsed = parseSemver(raw.tag_name);
    if (!parsed) return null;
    const checksums = opts.checksums instanceof Map ? opts.checksums : new Map();
    const byName = new Map();
    for (const asset of raw.assets) {
      if (asset && typeof asset.name === "string" && typeof asset.browser_download_url === "string") {
        byName.set(asset.name, {
          filename: asset.name,
          url: asset.browser_download_url,
          size: typeof asset.size === "number" ? asset.size : 0,
          sha256: checksums.get(asset.name) || null,
        });
      }
    }
    const pick = (name, extra = {}) => {
      const a = byName.get(name);
      return a ? { ...a, ...extra } : null;
    };
    const platforms = {};
    const macArmDmg = pick("AnywhereAI-mac-arm64.dmg");
    const macX64Dmg = pick("AnywhereAI-mac-x64.dmg");
    const macArmZip = pick("AnywhereAI-mac-arm64.zip", {
      strategy: "in-app",
      ...(macArmDmg ? { fallbackUrl: macArmDmg.url, fallbackFilename: macArmDmg.filename } : {}),
    });
    const macX64Zip = pick("AnywhereAI-mac-x64.zip", {
      strategy: "in-app",
      ...(macX64Dmg ? { fallbackUrl: macX64Dmg.url, fallbackFilename: macX64Dmg.filename } : {}),
    });
    if (macArmZip) platforms["darwin-arm64"] = macArmZip;
    else if (macArmDmg) platforms["darwin-arm64"] = { ...macArmDmg, strategy: "remind" };
    if (macX64Zip) platforms["darwin-x64"] = macX64Zip;
    else if (macX64Dmg) platforms["darwin-x64"] = { ...macX64Dmg, strategy: "remind" };

    const appImg = pick("AnywhereAI-linux-x64.AppImage", { strategy: "in-app" });
    if (appImg) platforms["linux-x64-appimage"] = appImg;
    const deb = pick("AnywhereAI-linux-x64.deb", { strategy: "remind" });
    if (deb) platforms["linux-x64-deb"] = deb;
    const exe = pick("AnywhereAI-win-x64.exe", { strategy: "remind", signed: false });
    if (exe) platforms["win32-x64"] = exe;
    const apk = pick("AnywhereAI-android.apk", { strategy: "remind" });
    if (apk) platforms["android"] = apk;
    platforms["ios"] = {
      strategy: "remind",
      url: DEFAULT_IOS_TESTFLIGHT_URL || raw.html_url || DEFAULT_RELEASES_PAGE_URL,
      releaseUrl: raw.html_url || DEFAULT_RELEASES_PAGE_URL,
    };

    const serverX64 = pick("anywhereai-server-linux-x64.tar.gz");
    const serverArm64 = pick("anywhereai-server-linux-arm64.tar.gz");
    const upgradeScript = pick("upgrade-server.sh");
    const installScript = pick("install-server.sh");
    const server =
      serverX64 || serverArm64 || upgradeScript || installScript
        ? {
            ...(serverX64 ? { "linux-x64": serverX64 } : {}),
            ...(serverArm64 ? { "linux-arm64": serverArm64 } : {}),
            ...(upgradeScript ? { upgradeScript } : {}),
            ...(installScript ? { installScript } : {}),
          }
        : null;

    return {
      schemaVersion: 1,
      version: parsed.raw,
      tag: raw.tag_name,
      publishedAt: typeof raw.published_at === "string" ? raw.published_at : null,
      releaseUrl: typeof raw.html_url === "string" ? raw.html_url : DEFAULT_RELEASES_PAGE_URL,
      releaseNotes: extractReleaseNotesBody(raw.body || ""),
      platforms,
      server,
    };
  }

  return null;
}

function parseCodesignInfo(stderrText) {
  const out = { identifier: null, teamId: null, authorities: [] };
  for (const rawLine of String(stderrText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("Identifier=")) {
      out.identifier = line.slice("Identifier=".length).trim() || null;
    } else if (line.startsWith("TeamIdentifier=")) {
      const val = line.slice("TeamIdentifier=".length).trim();
      out.teamId = val && val.toLowerCase() !== "not set" ? val : null;
    } else if (line.startsWith("Authority=")) {
      const val = line.slice("Authority=".length).trim();
      if (val) out.authorities.push(val);
    }
  }
  return out;
}

function verifyStagedMacApp({
  stagedAppPath,
  currentAppPath,
  expectedVersion,
  expectedBundleId = EXPECTED_MAC_BUNDLE_ID,
  execFn = execFileSync,
  fsImpl = fs,
}) {
  if (!stagedAppPath || !fsImpl.existsSync(stagedAppPath)) {
    return { ok: false, code: "E_UPDATE_BUNDLE_MISSING", message: "Staged .app bundle not found" };
  }
  const plistPath = path.join(stagedAppPath, "Contents", "Info.plist");
  if (!fsImpl.existsSync(plistPath)) {
    return { ok: false, code: "E_UPDATE_BUNDLE_INVALID", message: "Staged .app is missing Contents/Info.plist" };
  }

  let plist;
  try {
    const raw = execFn("plutil", ["-convert", "json", "-o", "-", plistPath], { encoding: "utf8", stdio: "pipe" });
    plist = JSON.parse(raw);
  } catch (err) {
    return { ok: false, code: "E_UPDATE_BUNDLE_INVALID", message: `Failed to read staged Info.plist: ${err.message}` };
  }

  const bundleId = typeof plist?.CFBundleIdentifier === "string" ? plist.CFBundleIdentifier.trim() : "";
  if (expectedBundleId && bundleId !== expectedBundleId) {
    return {
      ok: false,
      code: "E_UPDATE_BUNDLE_ID_MISMATCH",
      message: `Bundle identifier mismatch: got ${bundleId || "empty"}, expected ${expectedBundleId}`,
    };
  }

  const bundleVer = typeof plist?.CFBundleShortVersionString === "string" ? plist.CFBundleShortVersionString.trim() : "";
  if (expectedVersion && compareSemver(bundleVer, expectedVersion) !== 0) {
    return {
      ok: false,
      code: "E_UPDATE_VERSION_MISMATCH",
      message: `Version mismatch in staged bundle: got ${bundleVer || "empty"}, expected ${expectedVersion}`,
    };
  }

  // Strict deep signature verification on staged .app
  try {
    execFn("codesign", ["--verify", "--deep", "--strict", "--verbose=1", stagedAppPath], { stdio: "pipe" });
  } catch (err) {
    const detail = (err.stderr?.toString?.() || err.message || "codesign verification failed").trim().split("\n")[0];
    return { ok: false, code: "E_UPDATE_SIGNATURE_INVALID", message: `Code signature verification failed: ${detail}` };
  }

  // TeamIdentifier parity: if the running app has an Apple Developer Team ID, the update MUST have the exact same Team ID.
  const currentInfo =
    currentAppPath && fsImpl.existsSync(currentAppPath)
      ? readCodesignMetadata(currentAppPath, execFn)
      : { teamId: null, identifier: null, authorities: [] };
  const stagedInfo = readCodesignMetadata(stagedAppPath, execFn);

  if (currentInfo.teamId && stagedInfo.teamId !== currentInfo.teamId) {
    return {
      ok: false,
      code: "E_UPDATE_TEAM_MISMATCH",
      message: `Signing Team ID mismatch: running app is signed by ${currentInfo.teamId}, update is signed by ${stagedInfo.teamId || "none"}`,
    };
  }

  return {
    ok: true,
    bundleId,
    version: bundleVer,
    teamId: stagedInfo.teamId,
  };
}

function readCodesignMetadata(appPath, execFn = execFileSync) {
  try {
    // Capture both stdout and stderr via sh -c? No, avoid shell! Use spawnSync when using real child_process.
    if (execFn === execFileSync) {
      const { spawnSync } = require("node:child_process");
      const r = spawnSync("codesign", ["-dvv", appPath], { encoding: "utf8" });
      return parseCodesignInfo(`${r.stdout || ""}\n${r.stderr || ""}`);
    }
    const res = execFn("codesign", ["-dvv", appPath], { encoding: "utf8", stdio: "pipe" });
    return parseCodesignInfo(res);
  } catch (err) {
    return parseCodesignInfo(`${err.stdout?.toString?.() || ""}\n${err.stderr?.toString?.() || ""}`);
  }
}

function evaluateReminderCadence(prefs = {}, latestVersion, currentVersion, nowMs = Date.now()) {
  const skippedVersion = typeof prefs.skippedVersion === "string" ? prefs.skippedVersion : null;
  const snoozeUntil = typeof prefs.snoozeUntil === "number" && Number.isFinite(prefs.snoozeUntil) ? prefs.snoozeUntil : 0;
  const snoozeCount = typeof prefs.snoozeCount === "number" && Number.isFinite(prefs.snoozeCount) ? Math.max(0, Math.floor(prefs.snoozeCount)) : 0;

  if (!latestVersion || !isNewerVersion(latestVersion, currentVersion)) {
    return {
      skippedVersion,
      snoozeUntil: 0,
      snoozeCount: 0,
      shouldPrompt: false,
      isSkipped: false,
    };
  }

  const isSkipped = Boolean(skippedVersion && compareSemver(latestVersion, skippedVersion) <= 0);
  if (isSkipped) {
    return {
      skippedVersion,
      snoozeUntil,
      snoozeCount,
      shouldPrompt: false,
      isSkipped: true,
    };
  }

  const inSnooze = snoozeUntil > nowMs;
  return {
    skippedVersion,
    snoozeUntil,
    snoozeCount,
    shouldPrompt: !inSnooze,
    isSkipped: false,
  };
}

function nextSnoozeState(prevPrefs = {}, action = "later", latestVersion = null, nowMs = Date.now()) {
  if (action === "skip" && latestVersion) {
    return {
      ...prevPrefs,
      skippedVersion: latestVersion,
      snoozeUntil: 0,
    };
  }
  const sameVersion = prevPrefs.lastSnoozedVersion === latestVersion;
  const count = sameVersion ? (Number(prevPrefs.snoozeCount) || 0) + 1 : 1;
  const idx = Math.min(count - 1, REMINDER_BACKOFF_MS.length - 1);
  const durationMs = REMINDER_BACKOFF_MS[idx];
  return {
    ...prevPrefs,
    snoozeCount: count,
    snoozeUntil: nowMs + durationMs,
    lastSnoozedVersion: latestVersion || prevPrefs.lastSnoozedVersion || null,
  };
}

/**
 * Generates the detached POSIX helper script for macOS `.app` atomic swap & relaunch.
 * All paths arrive through environment variables (never interpolated into script text).
 */
function buildMacSwapScript() {
  return `#!/bin/sh
set -u

log() {
  printf '[%s] %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$AA_UPD_LOG" 2>/dev/null || true
}

log "macOS atomic updater helper started (oldPid=$AA_UPD_OLD_PID target=$AA_UPD_TARGET)"

# 1. Wait cleanly for old Electron app process to exit (up to 35s)
i=0
while [ "$i" -lt 350 ]; do
  if ! kill -0 "$AA_UPD_OLD_PID" 2>/dev/null; then
    break
  fi
  sleep 0.1
  i=$((i + 1))
done

if kill -0 "$AA_UPD_OLD_PID" 2>/dev/null; then
  log "ERROR: old process $AA_UPD_OLD_PID did not exit within timeout; aborting swap"
  exit 1
fi

# Give OS/PG a brief moment to release remaining file handles
sleep 0.3

PARENT_DIR=$(dirname "$AA_UPD_TARGET")
STAGE_SIBLING="$PARENT_DIR/.AnywhereAI.new.$$.app"
BACKUP_SIBLING="$PARENT_DIR/.AnywhereAI.bak.$$.app"

rm -rf "$STAGE_SIBLING" "$BACKUP_SIBLING" 2>/dev/null || true

# 2. Place new bundle on the same filesystem beside target so final mv is atomic
log "staging new bundle to $STAGE_SIBLING"
if ! mv "$AA_UPD_STAGED" "$STAGE_SIBLING" 2>>"$AA_UPD_LOG"; then
  log "cross-device move detected; copying with ditto"
  if ! ditto "$AA_UPD_STAGED" "$STAGE_SIBLING" 2>>"$AA_UPD_LOG"; then
    log "ERROR: failed to stage new bundle"
    rm -rf "$STAGE_SIBLING" 2>/dev/null || true
    exit 1
  fi
fi

# 3. Atomic swap with immediate rollback if the second mv fails
log "swapping $AA_UPD_TARGET (backup -> $BACKUP_SIBLING)"
if ! mv "$AA_UPD_TARGET" "$BACKUP_SIBLING" 2>>"$AA_UPD_LOG"; then
  log "ERROR: failed to move existing bundle to backup"
  rm -rf "$STAGE_SIBLING" 2>/dev/null || true
  exit 1
fi

if ! mv "$STAGE_SIBLING" "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG"; then
  log "ERROR: swap failed; rolling back $BACKUP_SIBLING -> $AA_UPD_TARGET"
  mv "$BACKUP_SIBLING" "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG" || true
  rm -rf "$STAGE_SIBLING" 2>/dev/null || true
  exit 1
fi

# Refresh bundle mtime so LaunchServices picks up the updated Info.plist immediately
touch "$AA_UPD_TARGET" 2>/dev/null || true

# Clean up old backup and staging parent dir
rm -rf "$BACKUP_SIBLING" 2>/dev/null || true
if [ -n "\${AA_UPD_STAGING_ROOT:-}" ] && [ -d "$AA_UPD_STAGING_ROOT" ]; then
  rm -rf "$AA_UPD_STAGING_ROOT" 2>/dev/null || true
fi

# 4. Relaunch updated application
log "swap succeeded; relaunching $AA_UPD_TARGET (mode=\${AA_UPD_RELAUNCH_MODE:-open})"
if [ "\${AA_UPD_RELAUNCH_MODE:-open}" = "direct" ] && [ -x "$AA_UPD_TARGET/Contents/MacOS/\${AA_UPD_EXEC_NAME:-AnywhereAI}" ]; then
  set --
  [ -n "\${AA_UPD_DIRECT_DEBUG_ARG:-}" ] && set -- "$@" "$AA_UPD_DIRECT_DEBUG_ARG"
  [ "\${AA_UPD_DIRECT_MOCK_KEYCHAIN:-}" = "1" ] && set -- "$@" "--use-mock-keychain"
  "$AA_UPD_TARGET/Contents/MacOS/\${AA_UPD_EXEC_NAME:-AnywhereAI}" "$@" >/dev/null 2>&1 &
else
  if ! open -n "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG"; then
    log "open -n returned non-zero; falling back to direct binary launch"
    "$AA_UPD_TARGET/Contents/MacOS/\${AA_UPD_EXEC_NAME:-AnywhereAI}" >/dev/null 2>&1 &
  fi
fi

log "relaunch dispatched"
rm -f "$0" 2>/dev/null || true
exit 0
`;
}

/**
 * Generates the detached POSIX helper script for Linux `.AppImage` atomic swap & relaunch.
 */
function buildLinuxAppImageSwapScript() {
  return `#!/bin/sh
set -u

log() {
  printf '[%s] %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$AA_UPD_LOG" 2>/dev/null || true
}

log "Linux AppImage atomic updater helper started (oldPid=$AA_UPD_OLD_PID target=$AA_UPD_TARGET)"

i=0
while [ "$i" -lt 350 ]; do
  if ! kill -0 "$AA_UPD_OLD_PID" 2>/dev/null; then
    break
  fi
  sleep 0.1
  i=$((i + 1))
done

if kill -0 "$AA_UPD_OLD_PID" 2>/dev/null; then
  log "ERROR: old process $AA_UPD_OLD_PID did not exit within timeout"
  exit 1
fi

sleep 0.25

PARENT_DIR=$(dirname "$AA_UPD_TARGET")
STAGE_SIBLING="$PARENT_DIR/.AnywhereAI.new.$$.AppImage"
BACKUP_SIBLING="$PARENT_DIR/.AnywhereAI.bak.$$.AppImage"

rm -f "$STAGE_SIBLING" "$BACKUP_SIBLING" 2>/dev/null || true

if ! mv "$AA_UPD_STAGED" "$STAGE_SIBLING" 2>>"$AA_UPD_LOG"; then
  if ! cp -p "$AA_UPD_STAGED" "$STAGE_SIBLING" 2>>"$AA_UPD_LOG"; then
    log "ERROR: failed to stage new AppImage"
    rm -f "$STAGE_SIBLING" 2>/dev/null || true
    exit 1
  fi
fi
chmod 0755 "$STAGE_SIBLING" 2>>"$AA_UPD_LOG" || true

if ! mv "$AA_UPD_TARGET" "$BACKUP_SIBLING" 2>>"$AA_UPD_LOG"; then
  log "ERROR: failed to move existing AppImage to backup"
  rm -f "$STAGE_SIBLING" 2>/dev/null || true
  exit 1
fi

if ! mv "$STAGE_SIBLING" "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG"; then
  log "ERROR: swap failed; rolling back AppImage"
  mv "$BACKUP_SIBLING" "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG" || true
  rm -f "$STAGE_SIBLING" 2>/dev/null || true
  exit 1
fi

rm -f "$BACKUP_SIBLING" 2>/dev/null || true
log "swap succeeded; relaunching $AA_UPD_TARGET"
"$AA_UPD_TARGET" >/dev/null 2>&1 &
rm -f "$0" 2>/dev/null || true
exit 0
`;
}

// =========================================================================
// Main-process App Updater controller
// =========================================================================

function createAppUpdater(deps = {}) {
  const {
    app,
    userDataDir: explicitUserDataDir,
    currentVersion: explicitVersion,
    platform = process.platform,
    arch = process.arch,
    isPackaged: explicitPackaged,
    execPath = process.execPath,
    env = process.env,
    fetchImpl = globalThis.fetch,
    execFileSyncImpl = execFileSync,
    spawnImpl = spawn,
    openExternal,
    requestGracefulQuit,
    onStateChange,
    nowFn = () => Date.now(),
  } = deps;

  const currentVersion = String(explicitVersion || app?.getVersion?.() || "0.1.1").trim();
  const isPackaged = typeof explicitPackaged === "boolean" ? explicitPackaged : Boolean(app?.isPackaged);
  const getUserDataDir = () => explicitUserDataDir || app?.getPath?.("userData") || os.tmpdir();
  const updatesDir = () => path.join(getUserDataDir(), "updates");
  const prefsFile = () => path.join(updatesDir(), "update-prefs.json");
  const pendingFile = () => path.join(updatesDir(), "pending-update.json");
  const helperLogFile = () => path.join(updatesDir(), "updater.log");

  const capability = detectInstallCapability({ platform, arch, isPackaged, execPath, env });
  const customFeedUrl = typeof env.AA_UPDATE_FEED_URL === "string" ? env.AA_UPDATE_FEED_URL.trim() : "";
  const allowLoopbackHttp = Boolean(customFeedUrl);

  const readJsonSafe = (file, fallback) => {
    try {
      const raw = fs.readFileSync(file, "utf8");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : fallback;
    } catch {
      return fallback;
    }
  };
  const writeJsonAtomic = (file, obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  };

  let prefs = readJsonSafe(prefsFile(), {});
  let latestManifest = null;
  let activeDownloadAbort = null;
  let activeCheckPromise = null;
  let checkTimer = null;
  let initialTimer = null;

  const state = {
    phase: "idle",
    currentVersion,
    platform,
    arch,
    platformKey: capability.platformKey,
    mode: capability.mode,
    canInstallInApp: capability.canInstallInApp,
    inAppUnavailableReason: capability.reason,
    latestVersion: null,
    tag: null,
    publishedAt: null,
    releaseNotes: "",
    releaseUrl: DEFAULT_RELEASES_PAGE_URL,
    downloadUrl: null,
    downloadFilename: null,
    downloadSize: 0,
    downloadSha256: null,
    checkedAt: null,
    progress: null,
    downloadedFile: null,
    stagedPath: null,
    stagingRoot: null,
    error: null,
    justUpdated: null,
    reminder: evaluateReminderCadence(prefs, null, currentVersion, nowFn()),
    serverManifest: null,
  };

  const getPublicState = () => ({
    phase: state.phase,
    currentVersion: state.currentVersion,
    platform: state.platform,
    arch: state.arch,
    platformKey: state.platformKey,
    mode: state.mode,
    canInstallInApp: state.canInstallInApp,
    inAppUnavailableReason: state.inAppUnavailableReason,
    latestVersion: state.latestVersion,
    tag: state.tag,
    publishedAt: state.publishedAt,
    releaseNotes: state.releaseNotes,
    releaseUrl: state.releaseUrl,
    downloadUrl: state.downloadUrl,
    downloadFilename: state.downloadFilename,
    downloadSize: state.downloadSize,
    downloadSha256: state.downloadSha256,
    checkedAt: state.checkedAt,
    progress: state.progress ? { ...state.progress } : null,
    error: state.error ? { ...state.error } : null,
    justUpdated: state.justUpdated ? { ...state.justUpdated } : null,
    reminder: evaluateReminderCadence(prefs, state.latestVersion, state.currentVersion, nowFn()),
    serverManifest: state.serverManifest,
  });

  const emit = () => {
    try {
      onStateChange?.(getPublicState());
    } catch {
      /* ignore listener errors */
    }
  };

  // Reconcile any pending-update.json left from an in-app restart
  function reconcilePendingUpdate() {
    const pending = readJsonSafe(pendingFile(), null);
    if (!pending || typeof pending.toVersion !== "string") return;
    try {
      fs.unlinkSync(pendingFile());
    } catch {
      /* ignore */
    }
    if (compareSemver(currentVersion, pending.toVersion) >= 0) {
      state.justUpdated = {
        fromVersion: String(pending.fromVersion || ""),
        toVersion: currentVersion,
        completedAt: nowFn(),
      };
      // Clean up downloaded archives & staging directories after successful upgrade
      try {
        const dlDir = path.join(updatesDir(), "downloads");
        if (fs.existsSync(dlDir)) fs.rmSync(dlDir, { recursive: true, force: true });
        for (const ent of fs.readdirSync(updatesDir())) {
          if (ent.startsWith("staging-")) {
            fs.rmSync(path.join(updatesDir(), ent), { recursive: true, force: true });
          }
        }
      } catch {
        /* best effort cleanup */
      }
    } else {
      let logTail = "";
      try {
        if (fs.existsSync(helperLogFile())) {
          logTail = fs.readFileSync(helperLogFile(), "utf8").trim().split(/\r?\n/).slice(-8).join("\n");
        }
      } catch {
        /* ignore */
      }
      state.phase = "error";
      state.error = {
        code: "E_UPDATE_INSTALL_ROLLBACK",
        message: `Previous update to v${pending.toVersion} did not complete; kept v${currentVersion}.`,
        detail: logTail || "The updater helper rolled back or exited before replacing the application bundle.",
      };
    }
  }

  reconcilePendingUpdate();

  async function fetchJsonWithTimeout(url, timeoutMs = MANIFEST_TIMEOUT_MS, headers = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers: {
          "user-agent": `AnywhereAI-Desktop/${currentVersion} (${platform}; ${arch})`,
          accept: "application/json",
          ...headers,
        },
        redirect: "follow",
        signal: ctl.signal,
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchTextWithTimeout(url, timeoutMs = MANIFEST_TIMEOUT_MS) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers: { "user-agent": `AnywhereAI-Desktop/${currentVersion}` },
        redirect: "follow",
        signal: ctl.signal,
      });
      if (!res.ok) return "";
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchLatestManifest(opts = {}) {
    const manifestBaseUrl = customFeedUrl || DEFAULT_UPDATE_MANIFEST_URL;
    const mirrorCandidates = buildMirrorCandidateUrls(manifestBaseUrl, {
      mirrorPrefix: opts.mirrorPrefix,
    });

    let lastErr = null;
    for (const candidateUrl of mirrorCandidates) {
      if (!isSafeDownloadUrl(candidateUrl, { allowLoopbackHttp })) continue;
      try {
        const raw = await fetchJsonWithTimeout(candidateUrl, MANIFEST_TIMEOUT_MS);
        const normalized = normalizeReleaseManifest(raw);
        if (normalized) return normalized;
      } catch (err) {
        lastErr = err;
      }
    }

    // Backwards-compatible fallback when a release has not published `update-manifest.json` yet
    if (!customFeedUrl) {
      try {
        const ghRaw = await fetchJsonWithTimeout(DEFAULT_GITHUB_RELEASES_API_URL, MANIFEST_TIMEOUT_MS, {
          accept: "application/vnd.github+json",
        });
        let checksums = new Map();
        const shaAsset = Array.isArray(ghRaw?.assets)
          ? ghRaw.assets.find((a) => a?.name === "SHA256SUMS.txt" && typeof a.browser_download_url === "string")
          : null;
        if (shaAsset) {
          for (const shaUrl of buildMirrorCandidateUrls(shaAsset.browser_download_url, { mirrorPrefix: opts.mirrorPrefix })) {
            if (!isSafeDownloadUrl(shaUrl, { allowLoopbackHttp: false })) continue;
            try {
              const txt = await fetchTextWithTimeout(shaUrl, 10_000);
              if (txt) {
                checksums = parseSha256Sums(txt);
                break;
              }
            } catch {
              /* try next mirror */
            }
          }
        }
        const normalized = normalizeReleaseManifest(ghRaw, { checksums });
        if (normalized) return normalized;
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr || new Error("Unable to fetch update metadata");
  }

  function applyManifestToState(manifest) {
    latestManifest = manifest;
    state.checkedAt = nowFn();
    state.latestVersion = manifest.version;
    state.tag = manifest.tag;
    state.publishedAt = manifest.publishedAt;
    state.releaseNotes = manifest.releaseNotes;
    state.releaseUrl = manifest.releaseUrl || DEFAULT_RELEASES_PAGE_URL;
    state.serverManifest = manifest.server
      ? {
          version: manifest.version,
          tag: manifest.tag,
          releaseNotes: manifest.releaseNotes,
          releaseUrl: manifest.releaseUrl,
          migrationCount: manifest.server.migrationCount ?? null,
          latestMigration: manifest.server.latestMigration ?? null,
          assets: {
            ...(manifest.server["linux-x64"] ? { "linux-x64": manifest.server["linux-x64"] } : {}),
            ...(manifest.server["linux-arm64"] ? { "linux-arm64": manifest.server["linux-arm64"] } : {}),
          },
          upgradeScript: manifest.server.upgradeScript || null,
        }
      : null;

    const platformAsset = manifest.platforms?.[capability.platformKey] || null;
    state.downloadUrl = platformAsset?.url || manifest.releaseUrl || DEFAULT_RELEASES_PAGE_URL;
    state.downloadFilename = platformAsset?.filename || null;
    state.downloadSize = Number(platformAsset?.size) || 0;
    state.downloadSha256 = typeof platformAsset?.sha256 === "string" ? platformAsset.sha256.toLowerCase() : null;

    // In-app install requires BOTH platform capability AND an in-app strategy asset with a valid SHA-256!
    const assetSupportsInApp = Boolean(
      capability.canInstallInApp &&
        platformAsset &&
        platformAsset.strategy === "in-app" &&
        typeof platformAsset.url === "string" &&
        typeof platformAsset.sha256 === "string" &&
        /^[0-9a-f]{64}$/i.test(platformAsset.sha256),
    );

    if (capability.canInstallInApp && !assetSupportsInApp && platformAsset) {
      state.mode = "remind";
      state.canInstallInApp = false;
      state.inAppUnavailableReason = platformAsset.strategy !== "in-app" ? "asset_not_in_app" : "missing_checksum";
    } else {
      state.mode = capability.mode;
      state.canInstallInApp = capability.canInstallInApp && (!platformAsset || assetSupportsInApp);
      state.inAppUnavailableReason = capability.reason;
    }

    if (!isNewerVersion(manifest.version, currentVersion)) {
      state.phase = "up-to-date";
      state.error = null;
      return;
    }

    // Preserve downloaded/installing state if we already downloaded this exact target version
    if (
      (state.phase === "downloaded" || state.phase === "installing") &&
      state.stagedPath &&
      fs.existsSync(state.stagedPath)
    ) {
      return;
    }

    state.phase = "available";
    state.error = null;
  }

  async function check(opts = {}) {
    if (state.phase === "downloading" || state.phase === "verifying" || state.phase === "installing") {
      return getPublicState();
    }
    if (activeCheckPromise) return activeCheckPromise;

    const prevPhase = state.phase;
    const isSilent = opts.silent === true;
    if (!isSilent && prevPhase !== "downloaded") {
      state.phase = "checking";
      state.error = null;
      emit();
    }

    activeCheckPromise = (async () => {
      try {
        const manifest = await fetchLatestManifest(opts);
        applyManifestToState(manifest);
        emit();
        return getPublicState();
      } catch (err) {
        if (isSilent && (prevPhase === "idle" || prevPhase === "up-to-date")) {
          // Silent background check failures must not disrupt the user with noisy errors
          state.phase = prevPhase;
        } else {
          state.phase = "error";
          state.error = {
            code: "E_UPDATE_CHECK_FAILED",
            message: "Failed to check for updates",
            detail: String(err?.message || err).slice(0, 300),
          };
        }
        emit();
        return getPublicState();
      } finally {
        activeCheckPromise = null;
      }
    })();

    return activeCheckPromise;
  }

  async function download(opts = {}) {
    if (state.phase === "downloading" || state.phase === "verifying" || state.phase === "installing") {
      return getPublicState();
    }
    if (!state.latestVersion || !isNewerVersion(state.latestVersion, currentVersion)) {
      await check({ silent: false, mirrorPrefix: opts.mirrorPrefix });
    }
    if (!state.latestVersion || !isNewerVersion(state.latestVersion, currentVersion)) {
      return getPublicState();
    }
    if (!state.canInstallInApp || !state.downloadUrl || !state.downloadSha256) {
      state.phase = "error";
      state.error = {
        code: "E_UPDATE_INAPP_UNSUPPORTED",
        message: "In-app download is unavailable for this installation; please download from the release page.",
        detail: state.inAppUnavailableReason || "unsupported",
      };
      emit();
      return getPublicState();
    }

    const ctl = new AbortController();
    activeDownloadAbort = ctl;
    state.phase = "downloading";
    state.error = null;
    state.progress = {
      percent: 0,
      receivedBytes: 0,
      totalBytes: state.downloadSize || 0,
      bytesPerSecond: 0,
      source: "",
    };
    emit();

    const dlDir = path.join(updatesDir(), "downloads");
    fs.mkdirSync(dlDir, { recursive: true });
    const safeFileName = path.basename(state.downloadFilename || `AnywhereAI-${state.latestVersion}.bin`).replace(/[^A-Za-z0-9._-]/g, "_");
    const finalPath = path.join(dlDir, `${state.latestVersion}-${safeFileName}`);
    const partPath = `${finalPath}.${process.pid}.part`;

    try {
      const candidates = buildMirrorCandidateUrls(state.downloadUrl, { mirrorPrefix: opts.mirrorPrefix })
        .filter((u) => isSafeDownloadUrl(u, { allowLoopbackHttp }));
      if (candidates.length === 0) {
        throw Object.assign(new Error("No valid download URL"), { code: "E_UPDATE_URL_INVALID" });
      }

      let downloadedOk = false;
      let actualSha256 = "";
      let lastErr = null;

      for (const candidateUrl of candidates) {
        if (ctl.signal.aborted) break;
        const sourceHost = (() => {
          try {
            return new URL(candidateUrl).host;
          } catch {
            return "";
          }
        })();
        const timeoutTimer = setTimeout(() => ctl.abort(), DOWNLOAD_TIMEOUT_MS);
        timeoutTimer.unref?.();
        try {
          try {
            fs.unlinkSync(partPath);
          } catch {
            /* ignore */
          }
          const res = await fetchImpl(candidateUrl, {
            method: "GET",
            headers: { "user-agent": `AnywhereAI-Desktop/${currentVersion}` },
            redirect: "follow",
            signal: ctl.signal,
          });
          if (!res.ok || !res.body) {
            throw Object.assign(new Error(`HTTP ${res.status}`), { code: "E_UPDATE_DOWNLOAD_HTTP" });
          }

          const contentLength = Number(res.headers.get("content-length")) || state.downloadSize || 0;
          const hasher = crypto.createHash("sha256");
          const writer = fs.createWriteStream(partPath, { mode: 0o600 });
          let receivedBytes = 0;
          let lastEmitAt = 0;
          const startedAt = nowFn();

          const bodyStream = Readable.fromWeb(res.body);
          bodyStream.on("data", (chunk) => {
            hasher.update(chunk);
            receivedBytes += chunk.length;
            const now = nowFn();
            if (now - lastEmitAt >= 120 || (contentLength > 0 && receivedBytes >= contentLength)) {
              lastEmitAt = now;
              const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
              state.progress = {
                percent: contentLength > 0 ? Math.min(99, Math.round((receivedBytes / contentLength) * 100)) : 0,
                receivedBytes,
                totalBytes: contentLength,
                bytesPerSecond: Math.round(receivedBytes / elapsedSec),
                source: sourceHost,
              };
              emit();
            }
          });

          await pipeline(bodyStream, writer);
          actualSha256 = hasher.digest("hex").toLowerCase();
          downloadedOk = true;
          break;
        } catch (err) {
          lastErr = err;
          try {
            fs.unlinkSync(partPath);
          } catch {
            /* ignore */
          }
          if (ctl.signal.aborted) break;
        } finally {
          clearTimeout(timeoutTimer);
        }
      }

      if (ctl.signal.aborted) {
        state.phase = "available";
        state.progress = null;
        state.error = null;
        emit();
        return getPublicState();
      }

      if (!downloadedOk) {
        throw lastErr || Object.assign(new Error("Download failed"), { code: "E_UPDATE_DOWNLOAD_FAILED" });
      }

      // 1. Verify SHA-256 integrity
      state.phase = "verifying";
      state.progress = {
        ...(state.progress || {}),
        percent: 100,
      };
      emit();

      if (actualSha256 !== state.downloadSha256) {
        try {
          fs.unlinkSync(partPath);
        } catch {
          /* ignore */
        }
        throw Object.assign(
          new Error(`SHA-256 mismatch (expected ${state.downloadSha256.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}…)`),
          { code: "E_UPDATE_CHECKSUM_MISMATCH" },
        );
      }

      fs.renameSync(partPath, finalPath);
      state.downloadedFile = finalPath;

      // 2. Stage & verify platform package
      if (platform === "darwin") {
        const stagingRoot = fs.mkdtempSync(path.join(updatesDir(), `staging-${state.latestVersion}-`));
        try {
          execFileSyncImpl("ditto", ["-x", "-k", finalPath, stagingRoot], { stdio: "pipe" });
        } catch (err) {
          fs.rmSync(stagingRoot, { recursive: true, force: true });
          throw Object.assign(
            new Error(`Failed to extract update archive: ${err.stderr?.toString?.() || err.message}`),
            { code: "E_UPDATE_EXTRACT_FAILED" },
          );
        }

        const appEntries = fs.readdirSync(stagingRoot).filter((f) => f.endsWith(".app"));
        if (appEntries.length !== 1) {
          fs.rmSync(stagingRoot, { recursive: true, force: true });
          throw Object.assign(new Error(`Expected exactly one .app bundle inside zip, found ${appEntries.length}`), {
            code: "E_UPDATE_BUNDLE_INVALID",
          });
        }
        const stagedAppPath = path.join(stagingRoot, appEntries[0]);
        const verified = verifyStagedMacApp({
          stagedAppPath,
          currentAppPath: capability.targetPath,
          expectedVersion: state.latestVersion,
          expectedBundleId: EXPECTED_MAC_BUNDLE_ID,
          execFn: execFileSyncImpl,
        });
        if (!verified.ok) {
          fs.rmSync(stagingRoot, { recursive: true, force: true });
          throw Object.assign(new Error(verified.message), { code: verified.code });
        }

        // Clean up any older staging dir
        if (state.stagingRoot && state.stagingRoot !== stagingRoot) {
          try {
            fs.rmSync(state.stagingRoot, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
        state.stagedPath = stagedAppPath;
        state.stagingRoot = stagingRoot;
      } else if (platform === "linux" && capability.platformKey === "linux-x64-appimage") {
        // Verify ELF magic header
        const fd = fs.openSync(finalPath, "r");
        try {
          const header = Buffer.alloc(4);
          fs.readSync(fd, header, 0, 4, 0);
          if (header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46) {
            throw Object.assign(new Error("Downloaded AppImage is not a valid ELF executable"), {
              code: "E_UPDATE_BUNDLE_INVALID",
            });
          }
        } finally {
          fs.closeSync(fd);
        }
        fs.chmodSync(finalPath, 0o755);
        state.stagedPath = finalPath;
        state.stagingRoot = null;
      }

      state.phase = "downloaded";
      state.error = null;
      emit();
      return getPublicState();
    } catch (err) {
      try {
        fs.unlinkSync(partPath);
      } catch {
        /* ignore */
      }
      state.phase = "error";
      state.progress = null;
      state.error = {
        code: typeof err?.code === "string" && /^E_/.test(err.code) ? err.code : "E_UPDATE_DOWNLOAD_FAILED",
        message: String(err?.message || "Update download failed").slice(0, 300),
      };
      emit();
      return getPublicState();
    } finally {
      if (activeDownloadAbort === ctl) activeDownloadAbort = null;
    }
  }

  function cancelDownload() {
    if (activeDownloadAbort) {
      activeDownloadAbort.abort();
      activeDownloadAbort = null;
    }
    return getPublicState();
  }

  async function installAndRestart() {
    if (state.phase === "installing") return getPublicState();
    if (state.phase !== "downloaded" || !state.stagedPath || !fs.existsSync(state.stagedPath)) {
      throw Object.assign(new Error("No verified update ready to install"), { code: "E_UPDATE_NOT_READY" });
    }
    if (!capability.canInstallInApp || !capability.targetPath) {
      throw Object.assign(new Error("In-app installation is not supported for this package"), {
        code: "E_UPDATE_INAPP_UNSUPPORTED",
      });
    }

    state.phase = "installing";
    state.error = null;
    emit();

    fs.mkdirSync(updatesDir(), { recursive: true });
    writeJsonAtomic(pendingFile(), {
      fromVersion: currentVersion,
      toVersion: state.latestVersion,
      startedAt: nowFn(),
      targetPath: capability.targetPath,
    });

    const helperPath = path.join(os.tmpdir(), `anywhereai-updater-${process.pid}-${Date.now()}.sh`);
    const scriptBody = platform === "darwin" ? buildMacSwapScript() : buildLinuxAppImageSwapScript();
    fs.writeFileSync(helperPath, scriptBody, { mode: 0o700 });

    const execName = path.basename(execPath);
    const relaunchMode = env.AA_UPDATER_RELAUNCH_MODE === "direct" ? "direct" : "open";
    const directDebugArg =
      relaunchMode === "direct"
        ? (process.argv.find((a) => /^--remote-debugging-port=\d{4,5}$/.test(a)) || "")
        : "";
    const directMockKeychain =
      relaunchMode === "direct" && process.argv.includes("--use-mock-keychain") ? "1" : "";
    const childEnv = {
      ...env,
      AA_UPD_OLD_PID: String(process.pid),
      AA_UPD_TARGET: capability.targetPath,
      AA_UPD_STAGED: state.stagedPath,
      AA_UPD_STAGING_ROOT: state.stagingRoot || "",
      AA_UPD_LOG: helperLogFile(),
      AA_UPD_EXEC_NAME: execName,
      AA_UPD_RELAUNCH_MODE: relaunchMode,
      ...(directDebugArg ? { AA_UPD_DIRECT_DEBUG_ARG: directDebugArg } : {}),
      ...(directMockKeychain ? { AA_UPD_DIRECT_MOCK_KEYCHAIN: directMockKeychain } : {}),
    };

    const child = spawnImpl("/bin/sh", [helperPath], {
      detached: true,
      stdio: "ignore",
      env: childEnv,
    });
    child.unref?.();

    // Hand off to the main process graceful quit coordinator (flushes stores, DeviceNode, Core, embedded PG)
    setTimeout(() => {
      try {
        if (typeof requestGracefulQuit === "function") {
          requestGracefulQuit();
        } else {
          app?.quit?.();
        }
      } catch {
        app?.quit?.();
      }
    }, 80);

    return getPublicState();
  }

  function dismissReminder(opts = {}) {
    const action = opts?.action === "skip" ? "skip" : "later";
    prefs = nextSnoozeState(prefs, action, state.latestVersion, nowFn());
    try {
      writeJsonAtomic(prefsFile(), prefs);
    } catch {
      /* non-fatal */
    }
    emit();
    return getPublicState();
  }

  function clearJustUpdated() {
    state.justUpdated = null;
    emit();
    return getPublicState();
  }

  function openDownload(opts = {}) {
    const targetUrl =
      (opts?.preferReleasePage ? state.releaseUrl : state.downloadUrl) ||
      state.releaseUrl ||
      DEFAULT_RELEASES_PAGE_URL;
    if (isSafeDownloadUrl(targetUrl, { allowLoopbackHttp })) {
      openExternal?.(targetUrl);
      return { opened: true, url: targetUrl };
    }
    return { opened: false, url: null };
  }

  function startAutoCheck() {
    if (env.AA_DISABLE_AUTO_UPDATE_CHECK === "1") return;
    stopAutoCheck();
    const initialMs = Number(env.AA_UPDATE_INITIAL_DELAY_MS) > 0 ? Number(env.AA_UPDATE_INITIAL_DELAY_MS) : INITIAL_CHECK_DELAY_MS;
    initialTimer = setTimeout(() => {
      initialTimer = null;
      void check({ silent: true }).catch(() => undefined);
    }, initialMs);
    initialTimer.unref?.();
    checkTimer = setInterval(() => {
      void check({ silent: true }).catch(() => undefined);
    }, CHECK_INTERVAL_MS);
    checkTimer.unref?.();
  }

  function stopAutoCheck() {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (checkTimer) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
    if (activeDownloadAbort) {
      activeDownloadAbort.abort();
      activeDownloadAbort = null;
    }
  }

  return {
    getState: getPublicState,
    getLatestManifest: () => latestManifest,
    check,
    download,
    cancelDownload,
    installAndRestart,
    dismissReminder,
    clearJustUpdated,
    openDownload,
    startAutoCheck,
    stopAutoCheck,
  };
}

module.exports = {
  EXPECTED_MAC_BUNDLE_ID,
  REMINDER_BACKOFF_MS,
  parseSemver,
  compareSemver,
  isNewerVersion,
  isSafeDownloadUrl,
  parseSha256Sums,
  extractReleaseNotesBody,
  resolveMacAppBundlePath,
  detectInstallCapability,
  normalizeReleaseManifest,
  parseCodesignInfo,
  verifyStagedMacApp,
  evaluateReminderCadence,
  nextSnoozeState,
  buildMacSwapScript,
  buildLinuxAppImageSwapScript,
  createAppUpdater,
};
