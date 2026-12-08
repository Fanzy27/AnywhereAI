"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const updater = require("../src/updater.cjs");
const releaseCfg = require("../src/release-config.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

test("updater: semver parsing, comparison, prerelease ordering, and downgrade rejection", () => {
  assert.equal(updater.compareSemver("0.1.2", "0.1.1"), 1);
  assert.equal(updater.compareSemver("v0.2.0", "0.1.9"), 1);
  assert.equal(updater.compareSemver("0.1.1", "0.1.1"), 0);
  assert.equal(updater.compareSemver("0.1.0", "0.1.1"), -1);
  assert.equal(updater.compareSemver("1.0.0", "1.0.0-rc.1"), 1);
  assert.equal(updater.compareSemver("1.0.0-rc.2", "1.0.0-rc.1"), 1);
  assert.equal(updater.compareSemver("1.0.0-beta.1", "1.0.0-alpha.9"), 1);

  assert.equal(updater.isNewerVersion("0.1.2", "0.1.1"), true);
  assert.equal(updater.isNewerVersion("0.1.1", "0.1.1"), false);
  assert.equal(updater.isNewerVersion("0.1.0", "0.1.1"), false);
  assert.equal(updater.isNewerVersion("not-a-version", "0.1.1"), false);
});

test("updater: detectInstallCapability enforces Windows unsigned boundary, Linux AppImage vs .deb, and macOS translocated/read-only guards", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-cap-"));
  try {
    // 1. Windows MUST ALWAYS stay in remind mode (never silent self-update while unsigned)
    const winCap = updater.detectInstallCapability({
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
    });
    assert.equal(winCap.mode, "remind");
    assert.equal(winCap.canInstallInApp, false);
    assert.equal(winCap.reason, "windows_unsigned");
    assert.equal(winCap.platformKey, "win32-x64");

    // 2. macOS writable packaged .app -> in-app update enabled!
    const fakeApp = path.join(tmp, "AnywhereAI.app");
    const fakeExec = path.join(fakeApp, "Contents", "MacOS", "AnywhereAI");
    fs.mkdirSync(path.dirname(fakeExec), { recursive: true });
    fs.writeFileSync(fakeExec, "#!/bin/sh\n", { mode: 0o755 });
    const macWritable = updater.detectInstallCapability({
      platform: "darwin",
      arch: "arm64",
      isPackaged: true,
      execPath: fakeExec,
    });
    assert.equal(macWritable.mode, "in-app");
    assert.equal(macWritable.canInstallInApp, true);
    assert.equal(macWritable.platformKey, "darwin-arm64");
    assert.equal(macWritable.targetPath, fakeApp);

    // 3. macOS AppTranslocation & mounted DMG (/Volumes/...) -> remind mode with clear reason
    const macTransloc = updater.detectInstallCapability({
      platform: "darwin",
      arch: "arm64",
      isPackaged: true,
      execPath: "/private/var/folders/xx/AppTranslocation/ABCD/d/AnywhereAI.app/Contents/MacOS/AnywhereAI",
    });
    assert.equal(macTransloc.mode, "remind");
    assert.equal(macTransloc.canInstallInApp, false);
    assert.equal(macTransloc.reason, "app_translocated");

    const macDmg = updater.detectInstallCapability({
      platform: "darwin",
      arch: "x64",
      isPackaged: true,
      execPath: "/Volumes/AnywhereAI/AnywhereAI.app/Contents/MacOS/AnywhereAI",
    });
    assert.equal(macDmg.mode, "remind");
    assert.equal(macDmg.canInstallInApp, false);
    assert.equal(macDmg.reason, "read_only_volume");
    assert.equal(macDmg.platformKey, "darwin-x64");

    // 4. Linux AppImage (writable) -> in-app update enabled!
    const fakeAppImage = path.join(tmp, "AnywhereAI-linux-x64.AppImage");
    fs.writeFileSync(fakeAppImage, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]), { mode: 0o755 });
    const linAppImg = updater.detectInstallCapability({
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: "/tmp/.mount_Anywhere/anywhereai",
      env: { APPIMAGE: fakeAppImage },
    });
    assert.equal(linAppImg.mode, "in-app");
    assert.equal(linAppImg.canInstallInApp, true);
    assert.equal(linAppImg.platformKey, "linux-x64-appimage");
    assert.equal(linAppImg.targetPath, fakeAppImage);

    // 5. Linux .deb (no APPIMAGE) -> remind mode (system_package)
    const linDeb = updater.detectInstallCapability({
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: "/opt/AnywhereAI/anywhereai",
      env: {},
    });
    assert.equal(linDeb.mode, "remind");
    assert.equal(linDeb.canInstallInApp, false);
    assert.equal(linDeb.platformKey, "linux-x64-deb");
    assert.equal(linDeb.reason, "system_package");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updater: paced reminder cadence backs off 24h -> 72h -> 7d, respects skipVersion, and clears automatically once updated", () => {
  const t0 = 1_760_000_000_000;
  // First sight of v0.1.2 on v0.1.1 -> should prompt
  const r0 = updater.evaluateReminderCadence({}, "0.1.2", "0.1.1", t0);
  assert.equal(r0.shouldPrompt, true);
  assert.equal(r0.isSkipped, false);

  // 1st snooze -> 24h cooldown
  const p1 = updater.nextSnoozeState({}, "later", "0.1.2", t0);
  assert.equal(p1.snoozeCount, 1);
  assert.equal(p1.snoozeUntil, t0 + 24 * 3600 * 1000);
  assert.equal(updater.evaluateReminderCadence(p1, "0.1.2", "0.1.1", t0 + 1000).shouldPrompt, false);
  assert.equal(updater.evaluateReminderCadence(p1, "0.1.2", "0.1.1", t0 + 24 * 3600 * 1000 + 1).shouldPrompt, true);

  // 2nd snooze -> 72h cooldown
  const p2 = updater.nextSnoozeState(p1, "later", "0.1.2", t0 + 25 * 3600 * 1000);
  assert.equal(p2.snoozeCount, 2);
  assert.equal(p2.snoozeUntil, t0 + (25 + 72) * 3600 * 1000);

  // 3rd snooze -> 7d cooldown
  const p3 = updater.nextSnoozeState(p2, "later", "0.1.2", t0 + 100 * 3600 * 1000);
  assert.equal(p3.snoozeCount, 3);
  assert.equal(p3.snoozeUntil, t0 + (100 + 7 * 24) * 3600 * 1000);

  // Skip v0.1.2 -> suppressed for v0.1.2, re-enabled for v0.1.3!
  const pSkip = updater.nextSnoozeState(p3, "skip", "0.1.2", t0 + 200 * 3600 * 1000);
  assert.equal(updater.evaluateReminderCadence(pSkip, "0.1.2", "0.1.1", t0 + 300 * 3600 * 1000).shouldPrompt, false);
  assert.equal(updater.evaluateReminderCadence(pSkip, "0.1.3", "0.1.1", t0 + 300 * 3600 * 1000).shouldPrompt, true);

  // After upgrading to v0.1.2 -> prompt disappears automatically
  assert.equal(updater.evaluateReminderCadence({}, "0.1.2", "0.1.2", t0).shouldPrompt, false);
});

test("updater: build-update-manifest.mjs produces verified multi-platform manifest and release-config builds mirror fallbacks", async () => {
  const mod = await import(pathToFileURL(path.join(REPO_ROOT, "ops", "build-update-manifest.mjs")).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-manifest-"));
  try {
    const files = {
      "AnywhereAI-mac-arm64.zip": Buffer.from("mac-arm64-zip-data"),
      "AnywhereAI-mac-arm64.dmg": Buffer.from("mac-arm64-dmg-data"),
      "AnywhereAI-linux-x64.AppImage": Buffer.from("appimage-data"),
      "AnywhereAI-linux-x64.deb": Buffer.from("deb-data"),
      "AnywhereAI-win-x64.exe": Buffer.from("win-exe-data"),
      "AnywhereAI-android.apk": Buffer.from("apk-data"),
      "anywhereai-server-linux-x64.tar.gz": Buffer.from("srv-x64-data"),
      "upgrade-server.sh": Buffer.from("#!/bin/bash\n"),
    };
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmp, name), content);
    }

    const manifest = mod.buildUpdateManifest({
      dir: tmp,
      tag: "v0.2.0",
      repo: "Fanzy27/AnywhereAI",
      releaseNotes: "## AnywhereAI v0.2.0\n\n- **In-app updates**: Added seamless updates.\n\n---\n\n### Downloads\n| a | b |\n",
      migrationsDir: path.join(REPO_ROOT, "server/core/migrations"),
    });

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.version, "0.2.0");
    assert.equal(manifest.tag, "v0.2.0");
    assert.ok(!manifest.releaseNotes.includes("### Downloads"), "download table should be stripped from in-app release notes");
    assert.equal(manifest.platforms["darwin-arm64"].strategy, "in-app");
    assert.equal(manifest.platforms["darwin-arm64"].sha256, sha256(files["AnywhereAI-mac-arm64.zip"]));
    assert.equal(manifest.platforms["linux-x64-appimage"].strategy, "in-app");
    assert.equal(manifest.platforms["linux-x64-deb"].strategy, "remind");
    assert.equal(manifest.platforms["win32-x64"].strategy, "remind");
    assert.equal(manifest.platforms["win32-x64"].signed, false);
    assert.equal(manifest.platforms["android"].strategy, "remind");
    assert.equal(manifest.platforms["ios"].strategy, "remind");
    assert.equal(manifest.server["linux-x64"].sha256, sha256(files["anywhereai-server-linux-x64.tar.gz"]));
    assert.ok(manifest.server.migrationCount > 0);

    // Mirror candidate ordering
    const cands = releaseCfg.buildMirrorCandidateUrls(
      "https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json",
      { mirrorPrefix: "", mirrorFallbacks: ["https://ghfast.top/", "https://gh-proxy.com/"] },
    );
    assert.deepEqual(cands, [
      "https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json",
      "https://ghfast.top/https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json",
      "https://gh-proxy.com/https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json",
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updater: verifyStagedMacApp enforces bundle ID, version, codesign validity, and TeamIdentifier parity", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-verify-mac-"));
  try {
    const curApp = path.join(tmp, "Current.app");
    const stgApp = path.join(tmp, "Staged.app");
    fs.mkdirSync(path.join(curApp, "Contents"), { recursive: true });
    fs.mkdirSync(path.join(stgApp, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(stgApp, "Contents", "Info.plist"), "<plist/>");

    const makeExec = ({ bundleId = "app.anywhereai.desktop", version = "0.2.0", curTeam = "TEAM123456", stgTeam = "TEAM123456", verifyFail = false } = {}) =>
      (cmd, args) => {
        if (cmd === "plutil") {
          return JSON.stringify({ CFBundleIdentifier: bundleId, CFBundleShortVersionString: version });
        }
        if (cmd === "codesign" && args[0] === "--verify") {
          if (verifyFail) throw Object.assign(new Error("invalid sig"), { stderr: "code object is not signed at all" });
          return "";
        }
        if (cmd === "codesign" && args[0] === "-dvv") {
          const target = args[1];
          const team = target === curApp ? curTeam : stgTeam;
          return `Identifier=app.anywhereai.desktop\nTeamIdentifier=${team}\n`;
        }
        throw new Error(`unexpected cmd: ${cmd}`);
      };

    // Matching Developer ID Team passes
    const ok = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: makeExec(),
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.teamId, "TEAM123456");

    // Different Developer Team MUST be rejected!
    const badTeam = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: makeExec({ curTeam: "TEAM123456", stgTeam: "EVIL999999" }),
    });
    assert.equal(badTeam.ok, false);
    assert.equal(badTeam.code, "E_UPDATE_TEAM_MISMATCH");

    // Wrong bundle ID MUST be rejected!
    const badId = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: makeExec({ bundleId: "com.evil.spoof" }),
    });
    assert.equal(badId.ok, false);
    assert.equal(badId.code, "E_UPDATE_BUNDLE_ID_MISMATCH");

    // Broken codesign MUST be rejected!
    const badSig = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: makeExec({ verifyFail: true }),
    });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.code, "E_UPDATE_SIGNATURE_INVALID");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updater: end-to-end check -> download -> SHA-256 tamper rejection -> valid verify -> post-restart reconciliation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-e2e-"));
  const userData = path.join(tmp, "userData");
  fs.mkdirSync(userData, { recursive: true });

  // Build a real ad-hoc signed dummy macOS .app bundle + zip (or Linux AppImage on non-macOS)
  const isMac = process.platform === "darwin";
  let payloadBuf;
  let assetName;
  let targetPath;
  let execPath;
  let platformKey;

  if (isMac) {
    platformKey = process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
    assetName = `AnywhereAI-mac-${process.arch === "arm64" ? "arm64" : "x64"}.zip`;
    // Create old .app (v0.1.0)
    const oldApp = path.join(tmp, "install", "AnywhereAI.app");
    const oldExec = path.join(oldApp, "Contents", "MacOS", "AnywhereAI");
    fs.mkdirSync(path.dirname(oldExec), { recursive: true });
    fs.copyFileSync("/bin/echo", oldExec);
    fs.chmodSync(oldExec, 0o755);
    fs.writeFileSync(
      path.join(oldApp, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.anywhereai.desktop</string>
  <key>CFBundleExecutable</key><string>AnywhereAI</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
</dict></plist>`,
    );
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", oldApp], { stdio: "pipe" });
    targetPath = oldApp;
    execPath = oldExec;

    // Create new .app (v0.1.2) and zip it with ditto
    const newStage = path.join(tmp, "new-stage");
    const newApp = path.join(newStage, "AnywhereAI.app");
    const newExec = path.join(newApp, "Contents", "MacOS", "AnywhereAI");
    fs.mkdirSync(path.dirname(newExec), { recursive: true });
    fs.copyFileSync("/bin/echo", newExec);
    fs.chmodSync(newExec, 0o755);
    fs.writeFileSync(
      path.join(newApp, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.anywhereai.desktop</string>
  <key>CFBundleExecutable</key><string>AnywhereAI</string>
  <key>CFBundleShortVersionString</key><string>0.1.2</string>
</dict></plist>`,
    );
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", newApp], { stdio: "pipe" });
    const zipFile = path.join(tmp, assetName);
    execFileSync("ditto", ["-c", "-k", "--keepParent", newApp, zipFile], { stdio: "pipe" });
    payloadBuf = fs.readFileSync(zipFile);
  } else {
    platformKey = "linux-x64-appimage";
    assetName = "AnywhereAI-linux-x64.AppImage";
    targetPath = path.join(tmp, "AnywhereAI.AppImage");
    fs.writeFileSync(targetPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1]), { mode: 0o755 });
    execPath = "/tmp/.mount_a/anywhereai";
    payloadBuf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 3, 4]);
  }

  let serveCorrupt = false;
  const goodSha = sha256(payloadBuf);
  let serverPort = 0;

  const srv = http.createServer((req, res) => {
    if (req.url === "/update-manifest.json") {
      const manifest = {
        schemaVersion: 1,
        version: "0.1.2",
        tag: "v0.1.2",
        publishedAt: "2026-12-07T00:00:00Z",
        releaseUrl: `http://127.0.0.1:${serverPort}/releases/v0.1.2`,
        releaseNotes: "## What's New\n- **Fast Update**: Verified atomic swap.\n",
        platforms: {
          [platformKey]: {
            filename: assetName,
            url: `http://127.0.0.1:${serverPort}/${assetName}`,
            size: payloadBuf.length,
            sha256: goodSha,
            strategy: "in-app",
          },
        },
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (req.url === `/${assetName}`) {
      const body = serveCorrupt ? Buffer.from("tampered-bytes") : payloadBuf;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(body.length) });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  serverPort = srv.address().port;

  try {
    const transitions = [];
    let quitRequested = false;
    let spawnedHelper = null;

    const u = updater.createAppUpdater({
      userDataDir: userData,
      currentVersion: "0.1.0",
      platform: process.platform,
      arch: process.arch,
      isPackaged: true,
      execPath,
      env: {
        AA_UPDATE_FEED_URL: `http://127.0.0.1:${serverPort}/update-manifest.json`,
        ...(isMac ? {} : { APPIMAGE: targetPath }),
      },
      spawnImpl: (cmd, args, opts) => {
        spawnedHelper = { cmd, args, env: opts.env };
        return { unref() {} };
      },
      requestGracefulQuit: () => {
        quitRequested = true;
      },
      onStateChange: (st) => transitions.push(st.phase),
    });

    // 1. Check finds v0.1.2
    const checked = await u.check({ silent: false });
    assert.equal(checked.phase, "available");
    assert.equal(checked.latestVersion, "0.1.2");
    assert.equal(checked.canInstallInApp, true);

    // 2. Tampered download MUST fail SHA-256 verification and never enter `downloaded`!
    serveCorrupt = true;
    const badDl = await u.download();
    assert.equal(badDl.phase, "error");
    assert.equal(badDl.error.code, "E_UPDATE_CHECKSUM_MISMATCH");

    // 3. Clean download passes SHA-256 + ditto + Info.plist + codesign --verify --deep --strict!
    serveCorrupt = false;
    const okDl = await u.download();
    assert.equal(okDl.phase, "downloaded", JSON.stringify(okDl.error));
    assert.ok(transitions.includes("downloading"));
    assert.ok(transitions.includes("verifying"));
    assert.ok(transitions.includes("downloaded"));

    // 4. installAndRestart writes pending-update.json, spawns detached helper, and triggers graceful quit
    const inst = await u.installAndRestart();
    assert.equal(inst.phase, "installing");
    assert.ok(spawnedHelper && fs.existsSync(spawnedHelper.args[0]));
    assert.equal(spawnedHelper.env.AA_UPD_TARGET, targetPath);
    assert.ok(fs.existsSync(path.join(userData, "updates", "pending-update.json")));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(quitRequested, true);
    fs.unlinkSync(spawnedHelper.args[0]);

    // 5. Simulate next launch on v0.1.2 -> reconciles pending-update.json, sets justUpdated, cleans up downloads!
    const uAfter = updater.createAppUpdater({
      userDataDir: userData,
      currentVersion: "0.1.2",
      platform: process.platform,
      arch: process.arch,
      isPackaged: true,
      execPath,
      env: { AA_UPDATE_FEED_URL: `http://127.0.0.1:${serverPort}/update-manifest.json` },
    });
    const afterSt = uAfter.getState();
    assert.deepEqual(
      { from: afterSt.justUpdated?.fromVersion, to: afterSt.justUpdated?.toVersion },
      { from: "0.1.0", to: "0.1.2" },
    );
    assert.equal(fs.existsSync(path.join(userData, "updates", "pending-update.json")), false);

    // Checking on v0.1.2 -> up-to-date, badge hidden!
    const afterCheck = await uAfter.check({ silent: false });
    assert.equal(afterCheck.phase, "up-to-date");
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
