"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const DESKTOP_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_DIR, "..");

test("repo-wide package, lockfile, Android, iOS, and release-notes versions stay aligned", () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const expected = rootPkg.version;
  assert.match(expected, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, `root version must be semver: ${expected}`);

  const manifests = [
    "package.json",
    "desktop/package.json",
    "desktop/runtime-package.json",
    "ops/runtime-package.json",
    "ops/server-runtime-package.json",
    "packages/protocol/package.json",
    "packages/docs/package.json",
    "server/core/package.json",
    "node/package.json",
    "agents/package.json",
    "web/package.json",
    "mobile/package.json",
    "e2e/package.json",
  ];
  for (const rel of manifests) {
    const full = path.join(REPO_ROOT, rel);
    const pkg = JSON.parse(fs.readFileSync(full, "utf8"));
    assert.equal(pkg.version, expected, `${rel} version (${pkg.version}) drifted from root (${expected})`);
    for (const [dep, ver] of Object.entries(pkg.dependencies || {})) {
      if (dep.startsWith("@anywhereai/") && !String(ver).startsWith("file:")) {
        assert.equal(ver, expected, `${rel} dependency ${dep} (${ver}) drifted from ${expected}`);
      }
    }
  }

  const lockfiles = [
    "package-lock.json",
    "web/package-lock.json",
    "desktop/package-lock.json",
    "mobile/package-lock.json",
    "desktop/runtime-package-lock.json",
    "ops/runtime-package-lock.json",
  ];
  for (const rel of lockfiles) {
    const full = path.join(REPO_ROOT, rel);
    const lock = JSON.parse(fs.readFileSync(full, "utf8"));
    assert.equal(lock.version, expected, `${rel} top-level version drifted from ${expected}`);
    if (lock.packages && lock.packages[""]) {
      assert.equal(lock.packages[""].version, expected, `${rel} root package entry drifted from ${expected}`);
    }
  }

  // Android fallback versionName in mobile/android/app/build.gradle
  const gradle = fs.readFileSync(path.join(REPO_ROOT, "mobile/android/app/build.gradle"), "utf8");
  const mGradle = /versionName\s+\([^\n]*:\s*"([^"]+)"\)/.exec(gradle);
  assert.ok(mGradle, "mobile/android/app/build.gradle must declare fallback versionName");
  assert.equal(mGradle[1], expected, `Android fallback versionName (${mGradle[1]}) drifted from ${expected}`);

  // iOS MARKETING_VERSION across all build configs in project.pbxproj (Xcode requires numeric X.Y.Z without prerelease suffix)
  const expectedIos = expected.split("-")[0];
  const pbx = fs.readFileSync(path.join(REPO_ROOT, "mobile/ios/App/App.xcodeproj/project.pbxproj"), "utf8");
  const iosVersions = [...pbx.matchAll(/MARKETING_VERSION\s*=\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(iosVersions.length >= 2, "iOS project.pbxproj must declare MARKETING_VERSION");
  for (const v of iosVersions) {
    assert.equal(v, expectedIos, `iOS MARKETING_VERSION (${v}) drifted from ${expectedIos}`);
  }

  // Release notes header matches v<expected>
  const notes = fs.readFileSync(path.join(REPO_ROOT, "ops/release-notes.md"), "utf8");
  assert.match(notes, new RegExp(`^##\\s+AnywhereAI\\s+v${expected.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b`, "m"));
});

test("desktop/runtime-package.json, desktop/runtime-package-lock.json, and desktop/package.json packaging invariants hold", () => {
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, "package.json"), "utf8"));
  const rtPkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, "runtime-package.json"), "utf8"));
  const rtLock = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, "runtime-package-lock.json"), "utf8"));

  // Desktop build config must ship web + runtime extraResources, beforePack, afterPack, mac sign, anywhereai protocol
  assert.ok(desktopPkg.build.extraResources.some((r) => r.from === "runtime" && r.to === "runtime"));
  assert.ok(desktopPkg.build.extraResources.some((r) => r.from === "../web/dist" && r.to === "web"));
  assert.equal(desktopPkg.build.beforePack, "scripts/check-runtime.cjs");
  assert.equal(desktopPkg.build.afterPack, "scripts/after-pack.cjs");
  assert.equal(desktopPkg.build.afterSign, "scripts/after-sign.cjs");
  assert.equal(desktopPkg.build.mac.sign, "scripts/sign-mac.cjs");
  assert.ok(desktopPkg.build.protocols.some((p) => Array.isArray(p.schemes) && p.schemes.includes("anywhereai")));

  // runtime-package.json dependencies and optionalDependencies match runtime-package-lock.json root entry
  const lockRoot = rtLock.packages[""];
  assert.deepEqual(lockRoot.dependencies, rtPkg.dependencies);
  assert.deepEqual(lockRoot.optionalDependencies, rtPkg.optionalDependencies);

  // Every workspace package's runtime dependencies match what's pinned in desktop/runtime-package-lock.json
  for (const [name, rel] of [
    ["core", "server/core"],
    ["node", "node"],
    ["docs", "packages/docs"],
    ["protocol", "packages/protocol"],
    ["agents", "agents"],
  ]) {
    const realPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel, "package.json"), "utf8"));
    const lockPkg = rtLock.packages[`packages/${name}`];
    assert.ok(lockPkg, `desktop/runtime-package-lock.json missing packages/${name}`);
    assert.deepEqual(lockPkg.dependencies || {}, realPkg.dependencies || {}, `packages/${name} deps drifted from lockfile`);
  }

  // Critical platform binaries for macOS/Linux/Windows must be present in desktop/runtime-package-lock.json
  for (const expectedKey of [
    "node_modules/@embedded-postgres/darwin-arm64",
    "node_modules/@embedded-postgres/darwin-x64",
    "node_modules/@embedded-postgres/linux-x64",
    "node_modules/@embedded-postgres/linux-arm64",
    "node_modules/@embedded-postgres/windows-x64",
    "node_modules/@deepseek-ai/dsh-win32-process",
    "node_modules/@deepseek-ai/dsh-sandbox-windows-acl",
    "node_modules/@deepseek-ai/dsh-client-store",
    "node_modules/@deepseek-ai/libreoffice-kit",
    "node_modules/@xmldom/xmldom",
    "node_modules/playwright-core",
    "node_modules/node-pty",
  ]) {
    assert.ok(rtLock.packages[expectedKey], `desktop/runtime-package-lock.json missing ${expectedKey}`);
  }
});

test("embedded PostgreSQL persistent start/restart, stale postmaster.pid recovery, and stop() after SIGKILL do not hang", { timeout: 120000 }, async (t) => {
  const embeddedJs = path.join(REPO_ROOT, "server/core/dist/db/embedded.js");
  if (!fs.existsSync(embeddedJs)) {
    t.skip("server/core/dist/db/embedded.js not built");
    return;
  }
  const { startEmbedded } = await import(pathToFileURL(embeddedJs).href);
  const { default: pgMod } = await import(pathToFileURL(path.join(REPO_ROOT, "node_modules/pg/esm/index.mjs")).href);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pg-lifecycle-"));
  const pgDir = path.join(tmp, "pg");
  const activeDbs = [];

  try {
    // 1. Cold persistent init & write sentinel row
    const db1 = await startEmbedded({ dir: pgDir, keep: true });
    activeDbs.push(db1);
    const c1 = new pgMod.Client({ connectionString: db1.url });
    await c1.connect();
    await c1.query("CREATE TABLE qa_sentinel (id INT PRIMARY KEY, body TEXT NOT NULL)");
    await c1.query("INSERT INTO qa_sentinel VALUES (1, 'alive-across-restart')");
    await c1.end();
    await db1.stop();
    activeDbs.pop();
    assert.equal(fs.existsSync(path.join(pgDir, "data", "postmaster.pid")), false, "clean stop must remove postmaster.pid");

    // 2. Restart against same directory -> verify sentinel persisted
    const db2 = await startEmbedded({ dir: pgDir, keep: true });
    activeDbs.push(db2);
    const c2 = new pgMod.Client({ connectionString: db2.url });
    await c2.connect();
    const r2 = await c2.query("SELECT body FROM qa_sentinel WHERE id = 1");
    assert.equal(r2.rows[0]?.body, "alive-across-restart");
    await c2.end();

    // 3. Simulate unclean crash (SIGKILL postgres) -> stale postmaster.pid remains, AND db2.stop() MUST resolve promptly (never hang!)
    const pidRaw = fs.readFileSync(path.join(pgDir, "data", "postmaster.pid"), "utf8").split(/\r?\n/, 1)[0].trim();
    const livePid = Number.parseInt(pidRaw, 10);
    assert.ok(Number.isInteger(livePid) && livePid > 1);
    process.kill(livePid, "SIGKILL");
    for (let i = 0; i < 40; i++) {
      try {
        process.kill(livePid, 0);
        await new Promise((r) => setTimeout(r, 100));
      } catch {
        break;
      }
    }
    assert.equal(fs.existsSync(path.join(pgDir, "data", "postmaster.pid")), true, "SIGKILL leaves stale postmaster.pid");

    await Promise.race([
      db2.stop(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("db.stop() hung after SIGKILL of postgres")), 5000)),
    ]);
    activeDbs.pop();

    // 4. Restart with stale postmaster.pid -> recovers cleanly & preserves sentinel data
    const db3 = await startEmbedded({ dir: pgDir, keep: true });
    activeDbs.push(db3);
    const c3 = new pgMod.Client({ connectionString: db3.url });
    await c3.connect();
    const r3 = await c3.query("SELECT body FROM qa_sentinel WHERE id = 1");
    assert.equal(r3.rows[0]?.body, "alive-across-restart");
    await c3.end();
    await db3.stop();
    activeDbs.pop();
    assert.equal(fs.existsSync(path.join(pgDir, "data", "postmaster.pid")), false);
  } finally {
    for (const db of activeDbs) {
      try {
        await Promise.race([db.stop(), new Promise((r) => setTimeout(r, 3000))]);
      } catch { /* best effort */ }
    }
    // Safety net: ensure no postgres tied to tmp survives
    try {
      const pidFile = path.join(pgDir, "data", "postmaster.pid");
      if (fs.existsSync(pidFile)) {
        const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").split(/\r?\n/, 1)[0].trim(), 10);
        if (Number.isInteger(pid) && pid > 1) {
          try { process.kill(pid, "SIGINT"); } catch {}
        }
      }
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
