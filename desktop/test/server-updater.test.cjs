"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");

const serverUpdater = require("../src/server-updater.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const UPGRADE_SCRIPT = path.join(REPO_ROOT, "ops", "upgrade-server.sh");

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeTarball(stageDir, outTarball) {
  const tarArgs =
    process.platform === "darwin"
      ? ["--no-xattrs", "--no-mac-metadata", "-czf", outTarball, "-C", stageDir, "."]
      : ["-czf", outTarball, "-C", stageDir, "."];
  execFileSync("tar", tarArgs, { stdio: "pipe", env: { ...process.env, COPYFILE_DISABLE: "1" } });
}

function createServerBundleTarball(tmpDir, { version, migrations = {}, behavior = "healthy" }) {
  const stage = path.join(tmpDir, `stage-${version}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(path.join(stage, "packages", "core", "dist"), { recursive: true });
  fs.mkdirSync(path.join(stage, "packages", "core", "migrations"), { recursive: true });
  fs.writeFileSync(
    path.join(stage, "RELEASE_MANIFEST.json"),
    JSON.stringify({ name: "anywhereai-server", version, platform: "linux", arch: "x64" }, null, 2),
  );
  fs.writeFileSync(path.join(stage, "packages", "core", "package.json"), JSON.stringify({ name: "@anywhereai/core", version }));
  fs.writeFileSync(path.join(stage, "packages", "core", "dist", "main.js"), `// behavior=${behavior}\n`);
  fs.writeFileSync(path.join(stage, "behavior.txt"), behavior);
  for (const [name, sql] of Object.entries(migrations)) {
    fs.writeFileSync(path.join(stage, "packages", "core", "migrations", name), sql);
  }
  const tarPath = path.join(tmpDir, `bundle-${version}-${behavior}.tar.gz`);
  makeTarball(stage, tarPath);
  return { tarPath, sha256: sha256File(tarPath) };
}

/**
 * Sets up a realistic isolated server layout (ROOT/current -> releases/v0.1.0, STATE_DIR/core.env,
 * DATA_DIR/pg/data with sentinel data, and an executable service-control hook backed by a real HTTP server)
 * so we can exercise `ops/upgrade-server.sh` end-to-end across success, migration failure rollback,
 * health timeout rollback, checksum failure, and active-session guard scenarios.
 */
async function createMockServerFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-srv-upd-"));
  const rootDir = path.join(tmp, "opt");
  const stateDir = path.join(tmp, "etc");
  const dataDir = path.join(tmp, "data");
  const backupDir = path.join(tmp, "backups");
  const logDir = path.join(tmp, "logs");

  const relOld = path.join(rootDir, "releases", "20261201T000000Z-v0.1.0");
  fs.mkdirSync(path.join(relOld, "packages", "core", "dist"), { recursive: true });
  fs.mkdirSync(path.join(relOld, "packages", "core", "migrations"), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, "pg", "data"), { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  fs.writeFileSync(path.join(relOld, "RELEASE_MANIFEST.json"), JSON.stringify({ version: "0.1.0" }));
  fs.writeFileSync(path.join(relOld, "packages", "core", "dist", "main.js"), "// v0.1.0\n");
  fs.writeFileSync(path.join(relOld, "packages", "core", "migrations", "0001_init.sql"), "SELECT 1;\n");
  fs.writeFileSync(path.join(relOld, "behavior.txt"), "healthy");
  fs.symlinkSync(relOld, path.join(rootDir, "current"));

  // Embedded PG fixture data with sentinel row/file that MUST survive rollback untouched!
  fs.writeFileSync(path.join(dataDir, "pg", "data", "PG_VERSION"), "16\n");
  fs.writeFileSync(path.join(dataDir, "pg", "data", "sentinel.dat"), "USER_DATA_INTACT_V010\n");

  let coreRunning = true;
  let activeSessionsCount = 0;

  const mockHttp = http.createServer((req, res) => {
    if (!coreRunning) {
      res.destroy();
      return;
    }
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url.startsWith("/api/v1/sessions")) {
      const sessions = Array.from({ length: activeSessionsCount }, (_, i) => ({ id: `ses_${i + 1}`, state: "running" }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sessions }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Tiny control HTTP endpoint so the shell service hook can flip coreRunning & simulate DB mutation/crash
  let coreLogText = "";
  const ctlHttp = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const action = u.searchParams.get("action");
    if (action === "stop") {
      coreRunning = false;
      res.writeHead(200);
      res.end("stopped");
      return;
    }
    if (action === "is-active") {
      res.writeHead(coreRunning ? 200 : 503);
      res.end(coreRunning ? "active" : "inactive");
      return;
    }
    if (action === "logs") {
      res.writeHead(200);
      res.end(coreLogText);
      return;
    }
    if (action === "start") {
      const curTarget = fs.realpathSync(path.join(rootDir, "current"));
      const behavior = fs.existsSync(path.join(curTarget, "behavior.txt"))
        ? fs.readFileSync(path.join(curTarget, "behavior.txt"), "utf8").trim()
        : "healthy";
      if (behavior === "migration_fail") {
        // Simulate partial/corrupt DB mutation during failed migration + crash!
        fs.writeFileSync(path.join(dataDir, "pg", "data", "sentinel.dat"), "CORRUPTED_HALF_MIGRATED_STATE\n");
        fs.writeFileSync(path.join(dataDir, "pg", "data", "partial_table.dat"), "LEFTOVER\n");
        coreLogText = "2026-12-07 ERROR migration 0078_bad.sql failed: syntax error at or near BROKEN\nAA_ADMIN_TOKEN=secret-token-should-be-scrubbed\n";
        coreRunning = false;
        res.writeHead(200); // systemd accepts start, process crashes right after
        res.end("started-then-crashed");
        return;
      }
      if (behavior === "health_timeout") {
        coreLogText = "2026-12-07 WARN core hanging on startup\n";
        coreRunning = false;
        res.writeHead(200);
        res.end("hung");
        return;
      }
      coreLogText = "2026-12-07 INFO core listening\n";
      coreRunning = true;
      res.writeHead(200);
      res.end("started");
      return;
    }
    res.writeHead(400);
    res.end();
  });

  await new Promise((r) => mockHttp.listen(0, "127.0.0.1", r));
  await new Promise((r) => ctlHttp.listen(0, "127.0.0.1", r));
  const corePort = mockHttp.address().port;
  const ctlPort = ctlHttp.address().port;

  fs.writeFileSync(path.join(stateDir, "core.env"), `AA_PORT=${corePort}\nAA_ADMIN_TOKEN=aa-admin-test-token-123456\n`);

  const hookScript = path.join(tmp, "mock-svc-ctl.sh");
  fs.writeFileSync(
    hookScript,
    `#!/bin/sh
ACTION=$1
SVC=$2
if [ "$SVC" != "core" ]; then exit 0; fi
curl -fsS --max-time 3 "http://127.0.0.1:${ctlPort}/?action=$ACTION"
`,
    { mode: 0o755 },
  );

  const runUpgrade = (extraArgs = []) =>
    new Promise((resolve) => {
      const child = spawn(
        "bash",
        [
          UPGRADE_SCRIPT,
          "--root", rootDir,
          "--state-dir", stateDir,
          "--data-dir", dataDir,
          "--backup-dir", backupDir,
          "--log-dir", logDir,
          "--health-timeout", "3",
          "--skip-native-check",
          ...extraArgs,
        ],
        {
          env: { ...process.env, AA_SERVICE_CTL_HOOK: hookScript },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  return {
    tmp,
    rootDir,
    stateDir,
    dataDir,
    backupDir,
    relOld,
    setActiveSessions: (n) => {
      activeSessionsCount = n;
    },
    isCoreRunning: () => coreRunning,
    runUpgrade,
    close: () => {
      mockHttp.close();
      ctlHttp.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test("server-updater: pure parsers extract progress events, JSON result, and locate bundled upgrade-server.sh", () => {
  assert.deepEqual(
    serverUpdater.parseUpgradeProgressLine("AA_UPGRADE_PROGRESS phase=backup pct=54 msg=Backing up database..."),
    { phase: "backup", percent: 54, message: "Backing up database..." },
  );
  assert.equal(serverUpdater.parseUpgradeProgressLine("plain log line"), null);

  const parsed = serverUpdater.parseUpgradeResultJson('noise\n{"ok":true,"fromVersion":"0.1.0","toVersion":"0.1.2"}\n');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.toVersion, "0.1.2");

  const script = serverUpdater.resolveBundledUpgradeScriptPath({ isPackaged: false });
  assert.ok(script && script.endsWith(path.join("ops", "upgrade-server.sh")));
});

test("ops/upgrade-server.sh: real happy-path upgrade backs up DB, switches release, detects new migrations, and reports progress", async () => {
  const fx = await createMockServerFixture();
  try {
    const bundle = createServerBundleTarball(fx.tmp, {
      version: "0.1.2",
      migrations: { "0001_init.sql": "SELECT 1;\n", "0078_new_feature.sql": "SELECT 2;\n" },
      behavior: "healthy",
    });

    const res = await fx.runUpgrade(["--bundle", bundle.tarPath, "--sha256", bundle.sha256, "--version", "0.1.2"]);
    assert.equal(res.code, 0, res.stderr + "\n" + res.stdout);

    const json = serverUpdater.parseUpgradeResultJson(res.stdout);
    assert.ok(json && json.ok === true, res.stdout);
    assert.equal(json.fromVersion, "0.1.0");
    assert.equal(json.toVersion, "0.1.2");
    assert.equal(json.backedUp, true);
    assert.equal(json.hasMigrations, true);
    assert.equal(json.newMigrationsCount, 1);
    assert.ok(fs.existsSync(path.join(json.backupPath, "pg-backup.tar.gz")), "pre-upgrade PG backup must exist");
    assert.ok(fs.existsSync(path.join(json.backupPath, "metadata.json")), "backup metadata must exist");

    // Verify progress lines emitted across all phases
    const phases = res.stderr
      .split(/\r?\n/)
      .map((l) => serverUpdater.parseUpgradeProgressLine(l))
      .filter(Boolean)
      .map((p) => p.phase);
    assert.ok(phases.includes("preflight"));
    assert.ok(phases.includes("download"));
    assert.ok(phases.includes("backup"));
    assert.ok(phases.includes("switch"));
    assert.ok(phases.includes("verify"));
    assert.ok(phases.includes("done"));

    // Current symlink now points at v0.1.2
    const manifest = JSON.parse(fs.readFileSync(path.join(fx.rootDir, "current", "RELEASE_MANIFEST.json"), "utf8"));
    assert.equal(manifest.version, "0.1.2");
    assert.equal(fx.isCoreRunning(), true);
  } finally {
    fx.close();
  }
});

test("ops/upgrade-server.sh: migration failure AUTOMATICALLY restores pre-upgrade DB backup, rolls back symlink, scrubs tokens, and restores healthy old version", async () => {
  const fx = await createMockServerFixture();
  try {
    const badBundle = createServerBundleTarball(fx.tmp, {
      version: "0.1.2",
      migrations: { "0001_init.sql": "SELECT 1;\n", "0078_bad.sql": "BROKEN SQL;\n" },
      behavior: "migration_fail",
    });

    const res = await fx.runUpgrade(["--bundle", badBundle.tarPath, "--sha256", badBundle.sha256, "--version", "0.1.2"]);
    assert.equal(res.code, 1);

    const json = serverUpdater.parseUpgradeResultJson(res.stdout);
    assert.ok(json && json.ok === false, res.stdout);
    assert.equal(json.code, "E_SERVER_MIGRATION_FAILED");
    assert.equal(json.rolledBack, true);
    assert.equal(json.rollbackHealthy, true);
    assert.equal(json.restoredVersion, "0.1.0");
    assert.ok(!json.logTail.includes("secret-token-should-be-scrubbed"), "secrets MUST be scrubbed from logTail");

    // Database MUST be restored to exact pre-upgrade snapshot (no corrupt mutation, no leftover partial table!)
    const sentinel = fs.readFileSync(path.join(fx.dataDir, "pg", "data", "sentinel.dat"), "utf8").trim();
    assert.equal(sentinel, "USER_DATA_INTACT_V010");
    assert.equal(fs.existsSync(path.join(fx.dataDir, "pg", "data", "partial_table.dat")), false);

    // Symlink MUST point back to v0.1.0 and service MUST be healthy again!
    assert.equal(fs.realpathSync(path.join(fx.rootDir, "current")), fs.realpathSync(fx.relOld));
    assert.equal(fx.isCoreRunning(), true);
  } finally {
    fx.close();
  }
});

test("ops/upgrade-server.sh: health timeout rolls back cleanly; checksum mismatch and active sessions abort BEFORE mutating running server", async () => {
  const fx = await createMockServerFixture();
  try {
    // 1. Active sessions guard refuses before touching anything
    fx.setActiveSessions(2);
    const healthyBundle = createServerBundleTarball(fx.tmp, { version: "0.1.2", behavior: "healthy" });
    const activeRes = await fx.runUpgrade(["--bundle", healthyBundle.tarPath, "--sha256", healthyBundle.sha256]);
    assert.equal(activeRes.code, 1);
    const activeJson = serverUpdater.parseUpgradeResultJson(activeRes.stdout);
    assert.equal(activeJson.code, "E_SERVER_ACTIVE_SESSIONS");
    assert.equal(fx.isCoreRunning(), true);
    fx.setActiveSessions(0);

    // 2. Checksum mismatch aborts BEFORE stopping service or creating backup
    const badShaRes = await fx.runUpgrade([
      "--bundle", healthyBundle.tarPath,
      "--sha256", "0".repeat(64),
    ]);
    assert.equal(badShaRes.code, 1);
    const badShaJson = serverUpdater.parseUpgradeResultJson(badShaRes.stdout);
    assert.equal(badShaJson.code, "E_SERVER_CHECKSUM_MISMATCH");
    assert.equal(fs.realpathSync(path.join(fx.rootDir, "current")), fs.realpathSync(fx.relOld));
    assert.equal(fx.isCoreRunning(), true);

    // 3. Health timeout rolls back cleanly to v0.1.0
    const timeoutBundle = createServerBundleTarball(fx.tmp, { version: "0.1.2", behavior: "health_timeout" });
    const toRes = await fx.runUpgrade(["--bundle", timeoutBundle.tarPath, "--sha256", timeoutBundle.sha256]);
    assert.equal(toRes.code, 1);
    const toJson = serverUpdater.parseUpgradeResultJson(toRes.stdout);
    assert.ok(toJson.code === "E_SERVER_HEALTH_TIMEOUT" || toJson.code === "E_SERVER_START_FAILED");
    assert.equal(toJson.rolledBack, true);
    assert.equal(toJson.rollbackHealthy, true);
    assert.equal(fs.realpathSync(path.join(fx.rootDir, "current")), fs.realpathSync(fx.relOld));
    assert.equal(fx.isCoreRunning(), true);
  } finally {
    fx.close();
  }
});

test("createServerUpdater: enforces confirmation guard, inspects remote version/migrations, and forwards streaming progress", async () => {
  const progressEvents = [];
  const fakeAppUpdater = {
    getState: () => ({ latestVersion: "0.2.0", serverManifest: { version: "0.2.0", tag: "v0.2.0", migrationCount: 78 } }),
    getLatestManifest: () => ({
      version: "0.2.0",
      tag: "v0.2.0",
      releaseNotes: "notes",
      releaseUrl: "https://github.com/Fanzy27/AnywhereAI/releases/tag/v0.2.0",
      server: {
        "linux-x64": { filename: "anywhereai-server-linux-x64.tar.gz", url: "https://github.com/Fanzy27/AnywhereAI/releases/download/v0.2.0/anywhereai-server-linux-x64.tar.gz", sha256: "a".repeat(64) },
        migrationCount: 78,
        latestMigration: "0078_new.sql",
      },
    }),
    check: async () => ({}),
  };

  const su = serverUpdater.createServerUpdater({
    setup: {
      getManagedServer: () => ({ authMode: "keyFile", host: "203.0.113.10", user: "root", port: 22, keyPath: "~/.ssh/id_ed25519" }),
      status: async () => ({ mode: "remote", hub: { url: "https://hub.example.com" }, sshHosts: [], sshKeys: [] }),
    },
    appUpdater: fakeAppUpdater,
    onProgress: (ev) => progressEvents.push(ev),
    hooks: {
      runSshCommand: async () => ({
        ok: true,
        exitCode: 0,
        target: "root@203.0.113.10",
        stdout: [
          "AA_OS=Linux",
          "AA_ARCH=x86_64",
          "AA_INSTALLED=1",
          "AA_SERVICE_MANAGER=systemd",
          "AA_VERSION=0.1.1",
          "AA_MIGRATION_COUNT=75",
          "AA_LATEST_MIGRATION=0075_old.sql",
          "AA_DISK_FREE_MB=4200",
          "AA_PG_MB=120",
          "AA_DB_MODE=embedded",
          "AA_ACTIVE_SESSIONS=0",
          "AA_CORE_STATUS=active",
          "AA_CHIEF_STATUS=active",
          "AA_HEALTH_OK=1",
        ].join("\n"),
        stderr: "",
      }),
      uploadFileToServer: async () => ({ ok: true }),
      runUpgradeCommand: async ({ emitProgress }) => {
        emitProgress({ phase: "backup", percent: 50, message: "Backing up DB" });
        return {
          code: 0,
          stdout: '{"ok":true,"fromVersion":"0.1.1","toVersion":"0.2.0","backedUp":true,"backupPath":"/var/lib/anywhereai/backups/u1"}\n',
          stderr: "",
        };
      },
    },
  });

  // 1. Inspect detects outdated server + pending migrations
  const insp = await su.inspectServer({});
  assert.equal(insp.ok, true);
  assert.equal(insp.currentVersion, "0.1.1");
  assert.equal(insp.latestVersion, "0.2.0");
  assert.equal(insp.updateAvailable, true);
  assert.equal(insp.hasNewMigrations, true);

  // 2. Upgrade refuses without confirmed: true
  await assert.rejects(() => su.upgradeServer({}), /E_CONFIRMATION_REQUIRED/);

  // 3. Confirmed upgrade runs and emits progress
  const res = await su.upgradeServer({ confirmed: true, serverArch: "linux-x64" });
  assert.equal(res.ok, true);
  assert.equal(res.toVersion, "0.2.0");
  assert.ok(progressEvents.some((e) => e.phase === "backup"));
  assert.ok(progressEvents.some((e) => e.phase === "done"));
});
