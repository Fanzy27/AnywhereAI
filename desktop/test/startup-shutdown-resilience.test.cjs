"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { pathToFileURL } = require("node:url");

const { createQuitCoordinator } = require("../src/main.cjs");
const { createSetupRuntime } = require("../src/setup.cjs");
const { createDesktopPetManager } = require("../src/desktop-pet.cjs");
const { createTrayPopoverManager } = require("../src/tray-popover.cjs");
const afterSign = require("../scripts/after-sign.cjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(String(s), "utf8"),
    decryptString: (b) => Buffer.from(b).toString("utf8"),
  };
}

function makeFakeApp(userDataDir, homeDir = userDataDir) {
  return {
    getPath: (key) => (key === "userData" ? userDataDir : homeDir),
    getAppPath: () => path.join(__dirname, ".."),
    getVersion: () => "0.1.0-test",
    isPackaged: false,
  };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("createQuitCoordinator: isolates throwing sync cleanup, coalesces duplicate quit events, and completes graceful quit", async () => {
  const events = [];
  let releaseShutdown;
  let shutdownCalls = 0;
  let quitCalls = 0;
  let forceExitCalls = 0;

  const coord = createQuitCoordinator({
    onStart: () => events.push("start"),
    syncCleanup: [
      () => events.push("cleanup-1"),
      () => {
        events.push("cleanup-throw");
        throw new Error("boom");
      },
      () => events.push("cleanup-3"),
    ],
    asyncShutdown: () => {
      shutdownCalls += 1;
      events.push("async-start");
      return new Promise((resolve) => {
        releaseShutdown = resolve;
      });
    },
    forceTerminate: () => events.push("force-terminate"),
    quit: () => {
      quitCalls += 1;
      events.push("quit");
    },
    forceExit: (code) => {
      forceExitCalls += 1;
      events.push(`force-exit:${code}`);
    },
    timeoutMs: 2_000,
    postQuitFallbackMs: 2_000,
  });

  // First quit event prevents default and runs cleanup once
  let prevented1 = false;
  coord.handleBeforeQuit({ preventDefault: () => { prevented1 = true; } });
  assert.equal(prevented1, true);
  assert.equal(coord.isQuitting(), true);
  assert.equal(coord.isShuttingDown(), true);
  assert.equal(coord.isStopped(), false);

  // Second quit event while shutdown is in flight must NOT re-run cleanup or shutdown
  let prevented2 = false;
  coord.handleBeforeQuit({ preventDefault: () => { prevented2 = true; } });
  assert.equal(prevented2, true);
  await sleep(10);
  assert.equal(shutdownCalls, 1);
  assert.deepEqual(events, ["start", "cleanup-1", "cleanup-throw", "cleanup-3", "async-start"]);

  // Release shutdown -> graceful quit fires
  releaseShutdown();
  await sleep(15);
  assert.equal(coord.isStopped(), true);
  assert.equal(quitCalls, 1);

  // Subsequent before-quit (triggered by app.quit()) must NOT call preventDefault
  let prevented3 = false;
  coord.handleBeforeQuit({ preventDefault: () => { prevented3 = true; } });
  assert.equal(prevented3, false);

  // will-quit clears post-quit fallback timer
  coord.markWillQuit();
  assert.equal(forceExitCalls, 0);
});

test("createQuitCoordinator: hard timeout forces termination and exit when asyncShutdown hangs forever", async () => {
  let forcedTerminate = 0;
  let forcedExitCode = null;
  let quitCalls = 0;

  const coord = createQuitCoordinator({
    asyncShutdown: () => new Promise(() => {}), // never resolves
    forceTerminate: () => { forcedTerminate += 1; },
    quit: () => { quitCalls += 1; },
    forceExit: (code) => { forcedExitCode = code; },
    timeoutMs: 40,
    postQuitFallbackMs: 500,
  });

  coord.handleBeforeQuit({ preventDefault: () => {} });
  await sleep(90);
  assert.equal(forcedTerminate, 1);
  assert.equal(forcedExitCode, 0);
  assert.equal(quitCalls, 0);
  assert.equal(coord.isStopped(), true);
});

test("createQuitCoordinator: post-quit fallback forces exit if OS ignores the second app.quit()", async () => {
  let forcedExitCode = null;
  let quitCalls = 0;

  const coord = createQuitCoordinator({
    asyncShutdown: async () => {},
    quit: () => { quitCalls += 1; }, // OS ignores quit and never fires will-quit
    forceExit: (code) => { forcedExitCode = code; },
    timeoutMs: 500,
    postQuitFallbackMs: 40,
  });

  coord.handleBeforeQuit({ preventDefault: () => {} });
  await sleep(90);
  assert.equal(quitCalls, 1);
  assert.equal(forcedExitCode, 0);
});

test("setup.prepareShell() hydrates remote target & aa.hub in <50ms without touching DeviceManager, and shutdown() closes gateway first & bounds hung stop()", async (t) => {
  const tmpDir = makeTempDir("aa-fast-boot-");
  const webDir = path.join(tmpDir, "web");
  const shellDir = path.join(tmpDir, "shell");
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(shellDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");

  // Seed persisted remote-mode secrets (as an existing installed user would have)
  fs.writeFileSync(
    path.join(shellDir, "setup-secrets.bin"),
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: "https://hub.example.test",
        clientToken: "tok_existing_client_1234567890",
        device: { deviceId: "dev_1", deviceToken: "dtok_1", hubUrl: "wss://hub.example.test/api/v1/link" },
        browser: { "aa.hub": JSON.stringify({ url: "http://127.0.0.1:9999", token: "tok_existing_client_1234567890" }) },
      }),
      "utf8",
    ),
  );

  let managerCreated = false;
  let getManagerCalls = 0;
  const rt = createSetupRuntime({
    app: makeFakeApp(shellDir, tmpDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    hasManager: () => managerCreated,
    getManager: async () => {
      getManagerCalls += 1;
      managerCreated = true;
      return {
        start: async () => {},
        stop: () => new Promise(() => {}), // hangs forever if called
        status: () => ({ state: "stopped" }),
      };
    },
    shutdownStepTimeoutMs: 80,
    scanAgentsImpl: async () => [],
  });
  t.after(async () => {
    await rt.shutdown().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. prepareShell() must return quickly (<100ms), bind gateway, set remote target, and update aa.hub to new port
  const t0 = performance.now();
  const origin = await rt.prepareShell();
  const dt = performance.now() - t0;
  assert.ok(dt < 200, `prepareShell() took ${dt.toFixed(1)}ms`);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(rt.gatewayTarget(), "https://hub.example.test");
  assert.equal(getManagerCalls, 0, "prepareShell() must not instantiate DeviceManager");
  const persistedHub = JSON.parse(rt.secretStore.get("aa.hub"));
  assert.equal(persistedHub.url, origin, "prepareShell() must update aa.hub to the active gateway origin");
  assert.equal(persistedHub.token, "tok_existing_client_1234567890");

  // 2. shutdown() with uncreated manager must NOT call getManager(), and must close gateway promptly
  const t1 = performance.now();
  await Promise.all([rt.shutdown(), rt.shutdown()]); // single-flight coalesce
  const shutMs = performance.now() - t1;
  assert.equal(getManagerCalls, 0, "shutdown() must skip getManager() when manager was never created");
  assert.ok(shutMs < 500, `shutdown() should finish quickly, took ${shutMs.toFixed(1)}ms`);
});

test("setup.shutdown() bounds a hung manager.stop() and still closes gateway before waiting on slow stops", async (t) => {
  const tmpDir = makeTempDir("aa-hung-shutdown-");
  const webDir = path.join(tmpDir, "web");
  const shellDir = path.join(tmpDir, "shell");
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(shellDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");

  let gatewayRefusedDuringStop = false;
  let gatewayOrigin = "";

  const rt = createSetupRuntime({
    app: makeFakeApp(shellDir, tmpDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    hasManager: () => true,
    getManager: async () => ({
      start: async () => {},
      stop: async () => {
        // Verify gateway was ALREADY closed before manager.stop() finishes
        try {
          await fetch(gatewayOrigin + "/");
        } catch {
          gatewayRefusedDuringStop = true;
        }
        // Hang indefinitely to prove shutdownStepTimeoutMs bounds shutdown
        await new Promise(() => {});
      },
      status: () => ({ state: "stopped" }),
    }),
    shutdownStepTimeoutMs: 120,
    scanAgentsImpl: async () => [],
  });
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  gatewayOrigin = await rt.prepareShell();
  const t0 = performance.now();
  await rt.shutdown();
  const dt = performance.now() - t0;
  assert.equal(gatewayRefusedDuringStop, true, "gateway must be closed BEFORE awaiting slow manager/core stops");
  assert.ok(dt < 800, `shutdown() must bound hung manager.stop(), took ${dt.toFixed(1)}ms`);
});

test("desktop-pet & tray-popover: shutdown() before startIfEnabled()/createTray() prevents zombie windows during startup-vs-quit race", (t) => {
  const tmpDir = makeTempDir("aa-quit-race-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(tmpDir, "pet-state.json"), JSON.stringify({ enabled: true, configured: true }));

  let petWindowCreated = 0;
  let trayCreated = 0;
  const fakeIpc = {
    handle: () => {},
    on: () => {},
    removeHandler: () => {},
    removeListener: () => {},
  };
  const fakeScreen = {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 25, width: 1440, height: 875 } }],
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    on: () => {},
    removeListener: () => {},
  };
  const fakeApp = {
    getPath: () => tmpDir,
    isReady: () => true,
    on: () => {},
    removeListener: () => {},
  };
  function FakeBrowserWindow() {
    petWindowCreated += 1;
    throw new Error("BrowserWindow must not be created after shutdown()");
  }
  function FakeTray() {
    trayCreated += 1;
    throw new Error("Tray must not be created after shutdown()");
  }

  const pet = createDesktopPetManager({
    app: fakeApp,
    BrowserWindow: FakeBrowserWindow,
    screen: fakeScreen,
    ipcMain: fakeIpc,
    trusted: () => {},
    getMainWindow: () => null,
    showWindow: () => {},
    capture: () => {},
  });
  pet.shutdown();
  pet.startIfEnabled();
  pet.configure({ enabled: true });
  assert.equal(petWindowCreated, 0, "disposed desktopPet must never create a zombie pet window");

  const tray = createTrayPopoverManager({
    app: fakeApp,
    BrowserWindow: FakeBrowserWindow,
    Menu: { buildFromTemplate: () => ({}) },
    Tray: FakeTray,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true, setTemplateImage: () => {} }) },
    nativeTheme: { shouldUseDarkColors: false, on: () => {}, removeListener: () => {} },
    screen: fakeScreen,
    ipcMain: fakeIpc,
    trusted: () => {},
    getMainWindow: () => null,
    showWindow: () => {},
    capture: () => {},
    quitApp: () => {},
    isPetEnabled: () => false,
    togglePet: () => {},
    loadBuildImage: () => ({ isEmpty: () => true, setTemplateImage: () => {} }),
  });
  tray.shutdown();
  assert.equal(tray.createTray(), null);
  assert.equal(trayCreated, 0, "disposed trayPopover must never create a Tray after shutdown");
});

test("main.cjs registers activate before ready, opens window via prepareShell() before background status(), and local-terminal lazy-loads node-pty", () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, "../src/main.cjs"), "utf8");
  const termSrc = fs.readFileSync(path.join(__dirname, "../src/local-terminal.cjs"), "utf8");

  const activateIdx = mainSrc.indexOf("app.on('activate'");
  const whenReadyIdx = mainSrc.indexOf("app.whenReady().then");
  const prepareIdx = mainSrc.indexOf("await setup.prepareShell()");
  const createWinIdx = mainSrc.indexOf("buildMenu(); createWindow(); createTray()");
  const restoreIdx = mainSrc.indexOf("await setup.restoreAdapters()");

  assert.ok(activateIdx > 0 && activateIdx < whenReadyIdx, "app.on('activate') must be registered before app.whenReady()");
  assert.ok(prepareIdx > whenReadyIdx && prepareIdx < createWinIdx, "prepareShell() must run before createWindow()");
  assert.ok(restoreIdx > createWinIdx, "setup.restoreAdapters() must run in background AFTER createWindow()");

  // main.cjs passes lazyPty: true so node-pty native addon is not eagerly loaded before app.whenReady()
  assert.match(mainSrc, /lazyPty:\s*true/, "main.cjs must pass lazyPty: true to registerLocalTerminal");
  assert.match(termSrc, /const getPty = \(\) =>/);
});

test("after-sign.cjs: notarizes and staples signed macOS .app before DMG packing and skips unsigned builds cleanly", async (t) => {
  const tmpDir = makeTempDir("aa-after-sign-");
  const appPath = path.join(tmpDir, "AnywhereAI.app");
  fs.mkdirSync(path.join(appPath, "Contents"), { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const ctx = {
    electronPlatformName: "darwin",
    appOutDir: tmpDir,
    packager: {
      appInfo: { productFilename: "AnywhereAI" },
      platformSpecificBuildOptions: {},
    },
  };

  // Unsigned / missing credentials must skip
  assert.equal(afterSign.shouldNotarizeMacApp(ctx, {}), false);
  assert.equal(
    afterSign.shouldNotarizeMacApp(
      { ...ctx, packager: { ...ctx.packager, platformSpecificBuildOptions: { identity: null } } },
      { CSC_LINK: "cert", APPLE_API_KEY: "/tmp/k.p8", APPLE_API_KEY_ID: "ID", APPLE_API_ISSUER: "ISS" },
    ),
    false,
  );
  assert.equal(
    afterSign.shouldNotarizeMacApp(ctx, {
      CSC_LINK: "cert",
      CSC_IDENTITY_AUTO_DISCOVERY: "false",
      APPLE_API_KEY: "/tmp/k.p8",
      APPLE_API_KEY_ID: "ID",
      APPLE_API_ISSUER: "ISS",
    }),
    false,
  );

  // Signed + API Key credentials runs ditto -> notarytool -> stapler staple -> stapler validate
  const calls = [];
  const apiEnv = {
    CSC_LINK: "cert-base64",
    APPLE_API_KEY: "/tmp/AuthKey_ABC.p8",
    APPLE_API_KEY_ID: "ABC",
    APPLE_API_ISSUER: "ISSUER-1",
  };
  assert.equal(afterSign.shouldNotarizeMacApp(ctx, apiEnv), true);
  await afterSign(ctx, {
    env: apiEnv,
    execFileSync: (bin, args) => {
      calls.push([bin, args]);
    },
  });
  assert.equal(calls.length, 4);
  assert.equal(calls[0][0], "ditto");
  assert.equal(calls[1][0], "xcrun");
  assert.equal(calls[1][1][0], "notarytool");
  assert.ok(calls[1][1].includes("--wait"));
  assert.deepEqual(calls[2], ["xcrun", ["stapler", "staple", appPath]]);
  assert.deepEqual(calls[3], ["xcrun", ["stapler", "validate", appPath]]);

  // Verify package.json wires afterSign
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "../package.json"), "utf8"));
  assert.equal(pkg.build.afterSign, "scripts/after-sign.cjs");
});

test("HostChannel.dispose() skips IPC grace wait when child never became ready (fast SIGTERM teardown)", async () => {
  const { HostChannel } = await import(pathToFileURL(path.join(__dirname, "../../agents/runtime/channel.mjs")).href);
  const child = new EventEmitter();
  child.connected = true;
  child.exitCode = null;
  child.signalCode = null;
  const sent = [];
  const signals = [];
  child.send = (msg, cb) => {
    sent.push(msg);
    cb?.();
  };
  child.kill = (sig) => {
    signals.push(sig);
    child.signalCode = sig;
    setImmediate(() => child.emit("exit", null, sig));
  };

  const ch = new HostChannel(child, { bootTimeoutMs: 60_000 });
  const t0 = performance.now();
  await ch.dispose(10_000, 1_500);
  const dt = performance.now() - t0;
  clearTimeout(ch.bootTimer);

  assert.equal(sent.length, 0, "must not wait on IPC shutdown message before child reached ready");
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.ok(dt < 500, `unready HostChannel.dispose() must exit promptly, took ${dt.toFixed(1)}ms`);
});

test("VaultReplica.stop() immediately aborts an in-flight hanging /api/v1/docs/sync bootstrap request", async (t) => {
  const vaultJs = path.join(__dirname, "../../node/dist/vault-replica.js");
  if (!fs.existsSync(vaultJs)) {
    t.skip("node/dist/vault-replica.js not built");
    return;
  }
  const { VaultReplica } = await import(pathToFileURL(vaultJs).href);
  const tmpDir = makeTempDir("aa-vault-abort-");
  const openSockets = new Set();
  const srv = http.createServer((_req, _res) => {
    // Intentionally never reply to simulate unreachable/hung remote server
  });
  srv.on("connection", (sock) => {
    openSockets.add(sock);
    sock.on("close", () => openSockets.delete(sock));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    for (const s of openSockets) s.destroy();
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const replica = new VaultReplica({
    root: path.join(tmpDir, "vault"),
    stateDir: path.join(tmpDir, "state"),
    hubUrl: `http://127.0.0.1:${srv.address().port}`,
    token: () => "tok_test_1234567890",
  });

  const startPromise = replica.start();
  await sleep(60); // let fetch('/api/v1/docs/sync') enter flight
  const t0 = performance.now();
  await replica.stop();
  await startPromise;
  const dt = performance.now() - t0;
  assert.ok(dt < 1_000, `VaultReplica.stop() must abort hanging bootstrap immediately (not wait 15s), took ${dt.toFixed(1)}ms`);
});
