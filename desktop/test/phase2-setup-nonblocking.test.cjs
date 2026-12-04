"use strict";

/**
 * Phase 2 WS-3 desktop regression tests:
 *  - RP-2.6: setup.status() never blocks on slow scanAgents() (<50ms), single-flight coalescing,
 *    TTL cache hit, force refresh, aa:setup:agents-updated push, and shutdown abort cleanup.
 *  - CUX-06: smoke.mjs window.aaNative allow-list stays strictly aligned with preload.cjs (21 keys)
 *    and excludes tray.html / pet.html / snip.html auxiliary windows.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createSetupRuntime } = require("../src/setup.cjs");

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

function makeTempSetupDirs(prefix) {
  const base = path.join(os.tmpdir(), "aa-p2-desktop-ui");
  fs.mkdirSync(base, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(base, prefix));
  const webDir = path.join(tmpDir, "web");
  const shellDir = path.join(tmpDir, "shell");
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(shellDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");
  return { tmpDir, shellDir, webIndex };
}

test("RP-2.6: setup.status() returns in <50ms while slow scanAgents() runs in background and pushes agents-updated", async (t) => {
  const { tmpDir, shellDir, webIndex } = makeTempSetupDirs("nonblocking-");
  let scanCalls = 0;
  let releaseScan;
  const pushed = [];

  const rt = createSetupRuntime({
    app: makeFakeApp(shellDir, tmpDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: async () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
    agentScanTtlMs: 30_000,
    onAgentsUpdated: (payload) => { pushed.push(payload); },
    scanAgentsImpl: async ({ signal }) => {
      scanCalls += 1;
      await new Promise((resolve) => {
        releaseScan = resolve;
        signal?.addEventListener?.("abort", resolve, { once: true });
      });
      if (signal?.aborted) return [];
      return [
        { id: "claude", name: "Claude Code", installed: true, readiness: "ready", configured: true, selected: false },
        { id: "codex", name: "Codex", installed: false },
      ];
    },
  });
  t.after(async () => {
    releaseScan?.();
    await rt.shutdown().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Pre-warm gateway so we measure status() overhead directly
  await rt.startGateway();

  // 2. Cold status() MUST return immediately (<50ms) without awaiting slow scanAgents()
  const t0 = performance.now();
  const cold = await rt.status();
  const coldMs = performance.now() - t0;
  assert.ok(coldMs < 50, `expected cold status() < 50ms, took ${coldMs.toFixed(1)}ms`);
  assert.deepEqual(cold.agents, []);
  assert.equal(cold.agentsScanning, true);
  assert.equal(cold.agentsScannedAt, null);
  assert.equal(scanCalls, 1);

  // 3. Concurrent status() and scanAgents() calls MUST coalesce onto the single in-flight scan
  const [stDuring, scanA, scanB] = await Promise.all([
    rt.status(),
    (async () => {
      const p = rt.scanAgents();
      // Let scanB attach while still in flight, then release
      await sleep(5);
      releaseScan();
      return p;
    })(),
    rt.scanAgents(),
  ]);
  assert.equal(stDuring.agentsScanning, true);
  assert.equal(scanCalls, 1, `concurrent status() + scanAgents() must coalesce to 1 scan, saw ${scanCalls}`);
  assert.equal(scanA.length, 2);
  assert.equal(scanB.length, 2);
  assert.equal(pushed.length, 1, "onAgentsUpdated must fire once when background scan completes");
  assert.equal(pushed[0].scanning, false);
  assert.equal(typeof pushed[0].scannedAt, "number");
  assert.equal(pushed[0].agents[0].id, "claude");

  // 4. Warm status() within TTL returns cached agents in <50ms without rescanning
  const t1 = performance.now();
  const warm = await rt.status();
  const warmMs = performance.now() - t1;
  assert.ok(warmMs < 50, `expected warm status() < 50ms, took ${warmMs.toFixed(1)}ms`);
  assert.equal(warm.agents.length, 2);
  assert.equal(warm.agentsScanning, false);
  assert.equal(typeof warm.agentsScannedAt, "number");
  assert.equal(scanCalls, 1, "warm status() within TTL must not re-run scanAgents");

  // 5. Explicit scanAgents({ force: true }) bypasses TTL and pushes a fresh update
  const forcePromise = rt.scanAgents({ force: true });
  await sleep(5);
  assert.equal(scanCalls, 2);
  releaseScan();
  const forced = await forcePromise;
  assert.equal(forced.length, 2);
  assert.equal(pushed.length, 2);
});

test("RP-2.6: stale TTL status() returns cached agents immediately while refreshing in background; shutdown aborts in-flight scan", async (t) => {
  const { tmpDir, shellDir, webIndex } = makeTempSetupDirs("stale-ttl-");
  let scanCalls = 0;
  let abortedSignals = 0;
  let releaseSecond;
  const pushed = [];

  const rt = createSetupRuntime({
    app: makeFakeApp(shellDir, tmpDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: async () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
    agentScanTtlMs: 25,
    onAgentsUpdated: (payload) => { pushed.push(payload); },
    scanAgentsImpl: async ({ signal }) => {
      scanCalls += 1;
      if (scanCalls === 1) {
        return [{ id: "claude", name: "Claude Code", installed: true, version: "1.0.0", selected: false }];
      }
      await new Promise((resolve) => {
        releaseSecond = resolve;
        signal?.addEventListener?.("abort", () => {
          abortedSignals += 1;
          resolve();
        }, { once: true });
      });
      return [{ id: "claude", name: "Claude Code", installed: true, version: "2.0.0", selected: false }];
    },
  });
  t.after(async () => {
    releaseSecond?.();
    await rt.shutdown().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await rt.startGateway();
  const first = await rt.scanAgents();
  assert.equal(first[0].version, "1.0.0");
  assert.equal(pushed.length, 1);

  // Wait past TTL
  await sleep(35);

  // status() returns cached v1.0.0 immediately (<50ms) and triggers scan #2 in background
  const t0 = performance.now();
  const stale = await rt.status();
  const dt = performance.now() - t0;
  assert.ok(dt < 50, `stale status() must still return <50ms, took ${dt.toFixed(1)}ms`);
  assert.equal(stale.agents[0].version, "1.0.0");
  assert.equal(stale.agentsScanning, true);
  assert.equal(scanCalls, 2);

  // shutdown() aborts the in-flight scan and suppresses any post-shutdown onAgentsUpdated
  await rt.shutdown();
  assert.equal(abortedSignals, 1, "shutdown() must abort active agent scan");
  assert.equal(pushed.length, 1, "aborted post-shutdown scan must not emit onAgentsUpdated");
});

test("RP-2.6 & CUX-06: preload/main wire aa:setup:agents-updated and smoke.mjs matches preload aaNative keys + excludes aux windows", () => {
  const preloadSrc = fs.readFileSync(path.join(__dirname, "../src/preload.cjs"), "utf8");
  const mainSrc = fs.readFileSync(path.join(__dirname, "../src/main.cjs"), "utf8");
  const smokeSrc = fs.readFileSync(path.join(__dirname, "../scripts/smoke.mjs"), "utf8");

  // RP-2.6 IPC wiring
  assert.match(mainSrc, /onAgentsUpdated:[\s\S]*?'aa:setup:agents-updated'/);
  assert.match(preloadSrc, /onAgentsUpdated:\s*\(cb\)\s*=>\s*sub\('aa:setup:agents-updated',\s*cb\)/);

  // Extract keys exposed on window.aaNative in preload.cjs
  const nativeMatch = preloadSrc.match(/contextBridge\.exposeInMainWorld\('aaNative',\s*\{([\s\S]*?)\n\}\)/);
  assert.ok(nativeMatch, "preload.cjs must expose window.aaNative");
  const preloadNativeKeys = [...nativeMatch[1].matchAll(/^  ([a-zA-Z0-9_]+)\s*:/gm)]
    .map((m) => m[1])
    .sort();
  assert.equal(preloadNativeKeys.length, 21, `expected 21 aaNative keys in preload.cjs, got ${preloadNativeKeys.length}: ${preloadNativeKeys.join(",")}`);

  // Extract EXPECTED_NATIVE_KEYS from smoke.mjs
  const smokeMatch = smokeSrc.match(/const EXPECTED_NATIVE_KEYS = \[([\s\S]*?)\]/);
  assert.ok(smokeMatch, "smoke.mjs must declare EXPECTED_NATIVE_KEYS");
  const smokeNativeKeys = [...smokeMatch[1].matchAll(/'([a-zA-Z0-9_]+)'/g)]
    .map((m) => m[1])
    .sort();
  assert.deepEqual(smokeNativeKeys, preloadNativeKeys, "smoke.mjs aaNative allow-list must exactly match preload.cjs");

  // CUX-06 findMainWindow excludes tray.html, pet.html, snip.html
  assert.match(smokeSrc, /async function findMainWindow\(/);
  assert.match(smokeSrc, /tray\|pet\|snip/);
  assert.equal(smokeSrc.includes("BrowserWindow.getAllWindows()[0]"), false, "smoke.mjs must not blindly index BrowserWindow.getAllWindows()[0]");
});
