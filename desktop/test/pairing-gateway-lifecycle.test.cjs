"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const { createSetupRuntime } = require("../src/setup.cjs");
const { registerDeviceIpc } = require("../src/device-node.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CORE_MAIN = path.join(REPO_ROOT, "server", "core", "dist", "main.js");
const NODE_DIST = path.join(REPO_ROOT, "node", "dist", "index.js");

function makeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(String(s), "utf8"),
    decryptString: (b) => Buffer.from(b).toString("utf8"),
  };
}

function makeFakeApp(userDataDir, homeDir) {
  return {
    getPath: (key) => (key === "userData" ? userDataDir : homeDir),
    getAppPath: () => path.resolve(__dirname, ".."),
    getVersion: () => "0.1.0-test",
    isPackaged: false,
  };
}

function makeFakeManager(initialState = "stopped") {
  let state = initialState;
  const calls = [];
  let pairHandler = async (input) => {
    calls.push({ op: "pair", ...input });
    return { deviceId: "dev_paired_new", deviceToken: "tok_new" };
  };
  return {
    calls,
    setPairHandler: (fn) => { pairHandler = fn; },
    status: () => ({ state }),
    stop: async () => { calls.push("stop"); state = "stopped"; },
    start: async () => { calls.push("start"); state = "online"; },
    adoptDevice: async (input) => { calls.push({ op: "adoptDevice", ...input }); },
    pair: async (input) => pairHandler(input),
    resetDiscoveryAgent: () => {},
  };
}

async function waitFor(predicate, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startIsolatedCore({ port, rootDir }) {
  const listenPort = port || (await getFreePort());
  const dataDir = path.join(rootDir, "core-data");
  const vaultDir = path.join(rootDir, "vault");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const adminToken = "aa-admin-qa-pairing-local-only-0123456789";

  const child = spawn(process.execPath, [CORE_MAIN], {
    cwd: REPO_ROOT,
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      AA_HOST: "127.0.0.1",
      AA_PORT: String(listenPort),
      AA_DATA_DIR: dataDir,
      AA_VAULT: vaultDir,
      AA_ADMIN_TOKEN: adminToken,
      AA_CONNECTORS_AUTOSTART: "false",
      AA_EXTRACT_ENABLED: "false",
      // Short offline grace so live disconnect -> offline transition is fast & deterministic in tests
      AA_DEVICE_OFFLINE_GRACE_MS: "150",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const killGroup = (sig) => {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch { /* already gone */ }
  };

  let stderrTail = "";
  let stdoutTail = "";
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-4000);
  });
  child.stdout.on("data", (chunk) => {
    stdoutTail = (stdoutTail + String(chunk)).slice(-4000);
  });

  const baseUrl = `http://127.0.0.1:${listenPort}`;
  const wsUrl = `ws://127.0.0.1:${listenPort}/api/v1/link`;

  try {
    await waitFor(async () => {
      if (child.exitCode !== null) {
        throw new Error(`server/core exited prematurely (${child.exitCode}): ${stderrTail || stdoutTail}`);
      }
      try {
        const r = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(1000) });
        if (!r.ok) return false;
        const j = await r.json().catch(() => null);
        return j?.ok === true;
      } catch {
        return false;
      }
    }, 240_000, `server/core /healthz on ${baseUrl}`);
  } catch (err) {
    killGroup("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    killGroup("SIGKILL");
    throw new Error(`${err.message}\nstdout: ${stdoutTail}\nstderr: ${stderrTail}`);
  }

  const stop = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try { child.kill("SIGTERM"); } catch {}
    await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => {
        killGroup("SIGKILL");
        resolve();
      }, 10_000)),
    ]);
    // Ensure any lingering children in the process group (e.g. initdb/postgres) are cleaned up too
    killGroup("SIGKILL");
  };

  const api = async (method, route, body, token = adminToken) => {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const parsed = await res.json().catch(() => null);
    return { status: res.status, body: parsed };
  };

  return { baseUrl, wsUrl, adminToken, api, stop };
}

test("built-in dsh protection blocks ds-bot & bundled runtime paths/symlinks, reserved IDs, stale agentIds, and device-node non-super dsh entries while allowing local user dsh CLI", async (t) => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aa-dsh-hardening-")));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  const fakeBinDir = path.join(tmpDir, "bin");
  const bundledBinDir = path.join(tmpDir, "runtime", "node_modules", ".bin");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeBinDir, { recursive: true });
  fs.mkdirSync(bundledBinDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  // Create user-installed `dsh`, bundled runtime `dsh`, `ds-bot`, and symlinks
  const realUserDsh = path.join(fakeBinDir, "dsh");
  const realBundledDsh = path.join(bundledBinDir, "dsh");
  const realDsBot = path.join(fakeBinDir, "ds-bot");
  const symlinkToBundledDsh = path.join(fakeBinDir, "innocent-bundled-cli");
  const symlinkToDsBot = path.join(fakeBinDir, "my-helper");
  fs.writeFileSync(realUserDsh, "#!/bin/sh\necho 0.2.2\n", { mode: 0o755 });
  fs.writeFileSync(realBundledDsh, "#!/bin/sh\necho 0.2.2\n", { mode: 0o755 });
  fs.writeFileSync(realDsBot, "#!/bin/sh\necho 0.3.8\n", { mode: 0o755 });
  fs.symlinkSync(realBundledDsh, symlinkToBundledDsh);
  fs.symlinkSync(realDsBot, symlinkToDsBot);

  const prevPath = process.env.PATH;
  process.env.PATH = fakeBinDir;

  const mgr = makeFakeManager("stopped");
  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => mgr,
    machineFingerprint: "fp-dsh-test",
  });

  t.after(async () => {
    process.env.PATH = prevPath;
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1a. saveCustomAcp must reject reserved IDs (`dsh`, `DSH`, `ds-bot`, `dsh-acp`)
  for (const badId of ["dsh", "DSH", "ds-bot", "dsh-acp"]) {
    await assert.rejects(
      rt.saveCustomAcp({ id: badId, name: "Reserved", command: realUserDsh, args: ["--profile", "acp"] }),
      (err) => err?.message === "E_VALIDATION" || err?.code === "E_VALIDATION",
      `saveCustomAcp MUST reject reserved id: ${badId}`,
    );
  }

  // 1b. saveCustomAcp must reject ALL ds-bot and bundled runtime command variants (bare, abs path, symlink, PATH-resolved symlink!)
  for (const badCmd of [
    "ds-bot",
    "DS-BOT",
    "ds-bot.exe",
    "ds-bot.cmd",
    realDsBot,
    realBundledDsh,
    symlinkToBundledDsh,
    symlinkToDsBot,
    "innocent-bundled-cli", // resolves via PATH to symlink -> bundled runtime dsh!
    "my-helper",            // resolves via PATH to symlink -> ds-bot!
  ]) {
    await assert.rejects(
      rt.saveCustomAcp({ id: "custom-wrapper", name: "Wrapper", command: badCmd, args: [] }),
      (err) => err?.message === "E_VALIDATION" || err?.code === "E_VALIDATION",
      `saveCustomAcp MUST reject built-in ds-bot/bundled dsh command variant: ${badCmd}`,
    );
  }

  // 1c. saveCustomAcp allows a user-installed standalone `dsh` CLI under a non-reserved custom id (issue #16)
  const savedUserDsh = await rt.saveCustomAcp({
    id: "user-dsh-custom",
    name: "User DSH",
    command: realUserDsh,
    args: ["--profile", "acp"],
  });
  assert.ok(savedUserDsh.customAcpAgents.some((a) => a.id === "user-dsh-custom" && a.command === realUserDsh));

  // 2. Tampered / legacy setup-secrets.bin containing case-variant agentIds ("DSH", " dsh "), unknown ids ("ghost-cli"),
  //    or a customAcpAgents entry pointing to bundled runtime / ds-bot symlink MUST NEVER expose reserved dsh or tampered entries
  //    in scanAgents() or fall through to Codex in adapters()!
  const secretsFile = path.join(userDataDir, "setup-secrets.bin");
  fs.writeFileSync(
    secretsFile,
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: "https://hub.example.test",
        clientToken: "aat_remote_token_1234567890",
        device: { deviceId: "dev_1", deviceToken: "aat_dev_1", hubUrl: "wss://hub.example.test/api/v1/link" },
        agentIds: ["dsh", "DSH", " dsh ", "ds-bot", "sneaky-dsh", "unknown-deleted-agent"],
        customAcpAgents: [
          { id: "sneaky-dsh", name: "Sneaky", command: symlinkToBundledDsh, args: [] },
        ],
      }),
      "utf8",
    ),
  );

  const scanned = await rt.scanAgents({ force: true });
  assert.equal(
    scanned.some((a) => /^dsh$|^ds-bot$/i.test(a.id) || a.id === "sneaky-dsh"),
    false,
    "scanAgents must never expose reserved dsh/ds-bot or tampered custom ACP entries pointing to bundled runtime",
  );
  assert.equal(
    scanned.some((a) => a.id === "dsh-acp" && a.installed === true && a.path === realUserDsh),
    true,
    "scanAgents must detect user-installed local dsh via built-in dsh-acp dialect",
  );

  await rt.restoreAdapters();
  assert.deepEqual(
    rt.configuredAgents(),
    [],
    "adapters() must NEVER register case-variant DSH, bundled-runtime custom ACP dsh, or fall through to Codex for unknown agentIds",
  );

  // 3. enableAgents strips case-variant DSH cleanly instead of failing or registering
  await rt.enableAgents({ ids: ["dsh", "DSH", " dsh "] });
  assert.deepEqual(rt.configuredAgents(), []);

  // 4. device-node.cjs defense-in-depth: strips non-super dsh entries while keeping Local Edition kind:'super' dsh and built-in dsh-acp
  const fakeIpcMain = { handle: () => {} };
  const fakeSuperAdapter = { kind: "dsh", detect: async () => ({ found: true }), listModels: async () => [], capabilities: () => ({}), dispose: async () => {}, open: async () => {} };
  const fakeCliAdapter = { kind: "dsh", detect: async () => ({ found: true }), listModels: async () => [], capabilities: () => ({}), dispose: async () => {}, open: async () => {} };
  const fakeAcpAdapter = { kind: "acp:dsh-acp", detect: async () => ({ found: true }), listModels: async () => [], capabilities: () => ({}), dispose: async () => {}, open: async () => {} };
  let configuredList = [
    { id: "dsh", name: "Bogus CLI DSH", kind: "cli", adapter: fakeCliAdapter },
    { id: "DSH", name: "Uppercase DSH", adapter: fakeCliAdapter },
    { id: "dsh", name: "Anywhere", kind: "super", adapter: fakeSuperAdapter },
    { id: "dsh-acp", name: "DeepSeek Harness", kind: "cli", adapter: fakeAcpAdapter },
  ];
  const deviceIpc = registerDeviceIpc({
    app: makeFakeApp(userDataDir, fakeHome),
    ipcMain: fakeIpcMain,
    dialog: {},
    shell: {},
    getWindow: () => null,
    isAppUrl: () => true,
    setup: {
      managerEnv: { ...process.env, AA_HUB_URL: "wss://hub.example.test/api/v1/link" },
      credentials: { load: () => ({ deviceId: "dev_guard", deviceToken: "tok", hubUrl: "wss://hub.example.test/api/v1/link" }), save: () => {}, clear: () => {} },
      configuredAgents: () => configuredList,
    },
  });
  const realMgr = await deviceIpc.manager();
  // Inspect what DeviceNode receives when building node.hello by starting against a stub? Even simpler:
  // registerDeviceIpc wraps configuredAgents before passing it into createDeviceManager!
  // Verify via sanitizeConfiguredAgents export on device-node.cjs AND via live manager build.
  const { sanitizeConfiguredAgents } = require("../src/device-node.cjs");
  assert.equal(typeof sanitizeConfiguredAgents, "function");
  const sanitized = sanitizeConfiguredAgents(configuredList);
  assert.deepEqual(sanitized.map((a) => `${a.id}:${a.kind}`), ["dsh:super", "dsh-acp:cli"]);
  await deviceIpc.shutdown();
});

test("setup.cjs joinRemote/connectRemote start gateway automatically, rollback on invalid pairingCode, protect server-bot/chief/client rows, and survive partial revoke errors", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-edge-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const revokedIds = [];
  const devices = [
    // Protected: Chief standing by with capabilities: ["chief", "dsh-host"] and empty agents (before Model API)
    { id: "dev_chief_standby", name: "AnywhereAI Super Agent", platform: "linux", role: "device", revoked: false, online: false, agents: [], meta: { capabilities: ["chief", "dsh-host"], machineFingerprint: "fp-edge-mac" } },
    // Protected: Server bot host with kind: "server-bot"
    { id: "dev_bot_host", name: "Bot Host", platform: "linux", role: "device", revoked: false, online: false, agents: [{ id: "bot_1", kind: "server-bot" }], meta: { machineFingerprint: "fp-edge-mac" } },
    // Protected: Mobile client row (role: "client")
    { id: "dev_mobile_client", name: "iPhone", platform: "ios", role: "client", revoked: false, online: false, agents: [], meta: { machineFingerprint: "fp-edge-mac" } },
    // Protected: Legacy device without fingerprint (even with same device name!)
    { id: "dev_legacy_no_fp", name: "MacBook-Pro", platform: "macos", role: "device", revoked: false, online: false, agents: [] },
    // Protected: Different fingerprint (even with identical name!)
    { id: "dev_name_collision_other_mac", name: "MacBook-Pro", platform: "macos", role: "device", revoked: false, online: false, agents: [], meta: { machineFingerprint: "fp-other-mac" } },
    // Protected: Currently online device on same machine
    { id: "dev_online_same_mac", name: "MacBook-Pro", platform: "macos", role: "device", revoked: false, online: true, agents: [], meta: { machineFingerprint: "fp-edge-mac" } },
    // Eligible duplicates (first returns 500 to test partial API failure resilience; second succeeds!)
    { id: "dev_dup_500", name: "MacBook-Pro", platform: "macos", role: "device", revoked: false, online: false, agents: [], meta: { machineFingerprint: "fp-edge-mac" } },
    { id: "dev_dup_ok", name: "MacBook-Pro", platform: "macos", role: "device", revoked: false, online: false, agents: [], meta: { machineFingerprint: "fp-edge-mac" } },
  ];

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/healthz") return send(200, { ok: true });
      if (req.url === "/api/v1/join" && req.method === "POST") {
        return send(200, {
          role: "device",
          deviceId: "dev_new_joined",
          deviceToken: "aat_dev_new_12345678",
          clientToken: "aat_cli_new_12345678",
          scope: "full",
        });
      }
      if (req.url === "/api/v1/devices" && req.method === "GET") {
        return send(200, { devices });
      }
      if (req.url === "/api/v1/docs/approvals" && req.method === "POST") {
        return send(200, { token: "apr_ok" });
      }
      const m = /^\/api\/v1\/devices\/([^/]+)\/revoke$/.exec(req.url || "");
      if (m && req.method === "POST") {
        const id = decodeURIComponent(m[1]);
        if (id === "dev_dup_500") {
          return send(500, { error: { code: "E_INTERNAL", message: "transient failure" } });
        }
        revokedIds.push(id);
        return send(200, { revoked: true });
      }
      if (req.url === "/api/v1/server/chief-model" || req.url === "/api/v1/digest/settings/gateway-sync") {
        return send(200, { ok: true, configured: true });
      }
      send(404, { error: { code: "E_NOT_FOUND" } });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const mgr = makeFakeManager("stopped");
  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => mgr,
    machineFingerprint: "fp-edge-mac",
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Calling joinRemote BEFORE startGateway() MUST still return a real http://127.0.0.1:<port> hub.url (never undefined!)
  const joined = await rt.joinRemote({ url: baseUrl, code: "EDGE1-2345", deviceName: "MacBook-Pro" });
  assert.equal(joined.deviceId, "dev_new_joined");
  assert.match(String(joined.hub?.url || ""), /^http:\/\/127\.0\.0\.1:\d+$/, "joinRemote must auto-start local gateway so hub.url is valid");

  // Must ONLY revoke dev_dup_ok (dev_dup_500 errored cleanly without blocking dev_dup_ok),
  // and NEVER touch chief standby, server-bot host, mobile client, legacy no-fp, name-collision other-mac, or online device!
  assert.deepEqual(revokedIds, ["dev_dup_ok"]);

  // 2. connectRemote with an INVALID pairingCode MUST roll back persisted state and NOT wipe existing working device credentials!
  mgr.setPairHandler(async () => {
    const err = new Error("pairing code invalid or expired");
    err.code = "E_PAIRING_INVALID";
    throw err;
  });
  await assert.rejects(
    rt.connectRemote({ url: baseUrl, clientToken: "aat_different_client_token_9999", pairingCode: "BADCD-EXPRD" }),
    (err) => err?.code === "E_PAIRING_INVALID",
  );
  // Previous valid credentials must remain intact!
  const persistedAfterFail = JSON.parse(fs.readFileSync(path.join(userDataDir, "setup-secrets.bin"), "utf8"));
  assert.equal(persistedAfterFail.device?.deviceId, "dev_new_joined", "Failed connectRemote(pairingCode) must NOT wipe previous device credentials");
  assert.equal(persistedAfterFail.clientToken, "aat_cli_new_12345678", "Failed connectRemote(pairingCode) must NOT overwrite previous clientToken");
});

test("REAL live server/core E2E: pairing single-use & concurrent race, scope/TTL checks, machineFingerprint dedupe, live WS revocation kick without hot-loop, and Chief model sync", async (t) => {
  const qaRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pairing-e2e-"));

  const core = await startIsolatedCore({ rootDir: qaRoot });
  const nodeMod = await import(pathToFileURL(NODE_DIST).href);
  const cleanupHandles = [];

  t.after(async () => {
    for (const fn of cleanupHandles.reverse()) {
      await fn().catch(() => undefined);
    }
    await core.stop();
    fs.rmSync(qaRoot, { recursive: true, force: true });
  });

  // ── 1. Pairing codes: roles, scopes, TTL, single-use & concurrent race ──────────────────────────────────
  const devCode = await core.api("POST", "/api/v1/pairing", { role: "device", scope: "full", ttlSeconds: 120, label: "qa-desktop" });
  assert.equal(devCode.status, 200);
  assert.equal(devCode.body.scope, "full");
  assert.ok(devCode.body.expiresAt > Date.now() + 60_000);

  // Concurrent double-claim race (5 simultaneous POST /api/v1/join on the same pairing code) -> EXACTLY 1 succeeds!
  // (Keep total bad attempts <= 6 during this section so 127.0.0.1 stays below AuthService's 8-failure IP lock until we test rate limiting at the end.)
  const raceResults = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      core.api("POST", "/api/v1/join", { code: devCode.body.pairingCode, deviceName: `race-${idx}`, platform: "macos" }, null),
    ),
  );
  const winners = raceResults.filter((r) => r.status === 200);
  const losers = raceResults.filter((r) => r.status !== 200);
  assert.equal(winners.length, 1, `Expected exactly 1 winner in concurrent /join race, got ${winners.length}`);
  assert.equal(losers.length, 4);
  assert.ok(losers.every((r) => r.body?.error?.code === "E_PAIRING_INVALID"), "All race losers must get E_PAIRING_INVALID");
  const raceWinner = winners[0].body;
  assert.equal(raceWinner.role, "device");
  assert.ok(raceWinner.deviceToken && raceWinner.clientToken);

  // Second claim after consumption -> E_PAIRING_INVALID
  const replay = await core.api("POST", "/api/v1/join", { code: devCode.body.pairingCode, deviceName: "late", platform: "macos" }, null);
  assert.equal(replay.status, 401);
  assert.equal(replay.body?.error?.code, "E_PAIRING_INVALID");

  // Invalid code rejection
  const invalid = await core.api("POST", "/api/v1/join", { code: "ZZZZZ-YYYYY", deviceName: "bad", platform: "macos" }, null);
  assert.equal(invalid.status, 401);
  assert.equal(invalid.body?.error?.code, "E_PAIRING_INVALID");

  // Client role with `read` and `write` scopes cannot mint new pairing codes (requires `full`)
  for (const restrictedScope of ["read", "write"]) {
    const minted = await core.api("POST", "/api/v1/pairing", { role: "client", scope: restrictedScope, ttlSeconds: 60 });
    assert.equal(minted.status, 200);
    assert.equal(minted.body.scope, restrictedScope);
    const joined = await core.api("POST", "/api/v1/join", { code: minted.body.pairingCode, deviceName: `cli-${restrictedScope}`, platform: "ios" }, null);
    assert.equal(joined.status, 200);
    assert.equal(joined.body.role, "client");
    assert.equal(joined.body.clientToken, undefined, "Client code should not issue an extra clientToken");
    const tryMint = await core.api("POST", "/api/v1/pairing", { role: "device", scope: "full" }, joined.body.deviceToken);
    assert.equal(tryMint.status, 403, `Scope ${restrictedScope} must be forbidden from minting pairing codes`);
    assert.equal(tryMint.body?.error?.code, "E_FORBIDDEN");
  }

  // Invalid TTL (<30s or >3600s) rejected by Zod validation
  const badTtl = await core.api("POST", "/api/v1/pairing", { role: "device", scope: "full", ttlSeconds: 5 });
  assert.equal(badTtl.status, 400);
  assert.equal(badTtl.body?.error?.code, "E_VALIDATION");

  // Revoke raceWinner so device list stays clean for dedupe test
  await core.api("POST", `/api/v1/devices/${encodeURIComponent(raceWinner.deviceId)}/revoke`, {});

  // ── 2. Real DeviceNode + setup.cjs machineFingerprint same-machine offline duplicate cleanup ────────────
  const makeDesktopInstance = (name, fp) => {
    const instDir = path.join(qaRoot, name);
    const userDataDir = path.join(instDir, "shell-data");
    const homeDir = path.join(instDir, "home");
    const webIndex = path.join(instDir, "index.html");
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(webIndex, "<!doctype html><html></html>");

    let deviceIpc;
    const rt = createSetupRuntime({
      app: makeFakeApp(userDataDir, homeDir),
      safeStorage: makeSafeStorage(),
      webIndex,
      getManager: () => deviceIpc.manager(),
      machineFingerprint: fp,
    });
    deviceIpc = registerDeviceIpc({
      app: makeFakeApp(userDataDir, homeDir),
      ipcMain: { handle: () => {} },
      dialog: {},
      shell: {},
      getWindow: () => null,
      isAppUrl: () => true,
      setup: rt,
    });
    cleanupHandles.push(async () => {
      await deviceIpc.shutdown();
      await rt.shutdown();
    });
    return { rt, deviceIpc, userDataDir, homeDir };
  };

  // Instance A (Mac #1, first install) joins and comes online with fp-mac-alpha
  const instA = makeDesktopInstance("inst-a", "fp-mac-alpha");
  const codeA = (await core.api("POST", "/api/v1/pairing", { role: "device", scope: "full" })).body.pairingCode;
  const joinedA = await instA.rt.joinRemote({ url: core.baseUrl, code: codeA, deviceName: "My-MacBook", allowInsecureHttp: true });
  const devA = joinedA.deviceId;

  // Instance OtherMac (different machine, same hostname "My-MacBook") joins, comes online, then goes offline
  const instOther = makeDesktopInstance("inst-other", "fp-mac-beta");
  const codeOther = (await core.api("POST", "/api/v1/pairing", { role: "device", scope: "full" })).body.pairingCode;
  const joinedOther = await instOther.rt.joinRemote({ url: core.baseUrl, code: codeOther, deviceName: "My-MacBook", allowInsecureHttp: true });
  const devOther = joinedOther.deviceId;

  // Instance OnlineSibling (same machine fp-mac-alpha, stays ONLINE during Instance B's join!)
  const instOnline = makeDesktopInstance("inst-online-sibling", "fp-mac-alpha");
  const codeOnline = (await core.api("POST", "/api/v1/pairing", { role: "device", scope: "full" })).body.pairingCode;
  // Note: instA is STILL online when instOnline joins, so instA is NOT revoked yet
  const joinedOnline = await instOnline.rt.joinRemote({ url: core.baseUrl, code: codeOnline, deviceName: "My-MacBook-Live", allowInsecureHttp: true });
  const devOnline = joinedOnline.deviceId;

  // Wait until all 3 real DeviceNodes have completed node.hello (persisting meta.machineFingerprint on server/core)
  await waitFor(async () => {
    const list = (await core.api("GET", "/api/v1/devices")).body.devices;
    const a = list.find((d) => d.id === devA);
    const o = list.find((d) => d.id === devOther);
    const s = list.find((d) => d.id === devOnline);
    return (
      a?.online === true && a?.meta?.machineFingerprint === "fp-mac-alpha" &&
      o?.online === true && o?.meta?.machineFingerprint === "fp-mac-beta" &&
      s?.online === true && s?.meta?.machineFingerprint === "fp-mac-alpha"
    );
  }, 10_000, "devA, devOther, and devOnline online with machineFingerprint");

  // Now stop Instance A and Instance OtherMac so BOTH are genuinely offline on real server/core
  await (await instA.deviceIpc.manager()).stop();
  await (await instOther.deviceIpc.manager()).stop();
  await waitFor(async () => {
    const list = (await core.api("GET", "/api/v1/devices")).body.devices;
    const a = list.find((d) => d.id === devA);
    const o = list.find((d) => d.id === devOther);
    const s = list.find((d) => d.id === devOnline);
    return a?.online === false && o?.online === false && s?.online === true;
  }, 10_000, "devA and devOther offline while devOnline stays online");

  // Instance B: fresh AA_SHELL_DATA dir on the SAME machine (fp-mac-alpha) joins!
  const instB = makeDesktopInstance("inst-b-fresh", "fp-mac-alpha");
  const codeB = (await core.api("POST", "/api/v1/pairing", { role: "device", scope: "full" })).body.pairingCode;
  const joinedB = await instB.rt.joinRemote({ url: core.baseUrl, code: codeB, deviceName: "My-MacBook", allowInsecureHttp: true });
  const devB = joinedB.deviceId;

  // Wait briefly for newly paired devB's WebSocket node.hello to settle online
  await waitFor(async () => {
    const list = (await core.api("GET", "/api/v1/devices")).body.devices;
    return list.find((d) => d.id === devB)?.online === true;
  }, 8_000, "devB online");

  const devsAfterB = (await core.api("GET", "/api/v1/devices")).body.devices;
  const byId = new Map(devsAfterB.map((d) => [d.id, d]));
  assert.equal(byId.get(devA)?.revoked, true, "Offline duplicate on same machineFingerprint MUST be revoked");
  assert.equal(byId.get(devB)?.revoked, false, "Newly paired device MUST remain active");
  assert.equal(byId.get(devB)?.online, true, "Newly paired device MUST be online");
  assert.equal(byId.get(devOnline)?.revoked, false, "Currently ONLINE device on same machineFingerprint MUST NOT be revoked");
  assert.equal(byId.get(devOther)?.revoked, false, "Offline device with DIFFERENT machineFingerprint (even with same name) MUST NOT be revoked");

  // ── 3. Device revocation kicks active WebSocket immediately & reconnect with revoked token does NOT hot-loop ──
  const revCode = (await core.api("POST", "/api/v1/pairing", { role: "device", scope: "full" })).body.pairingCode;
  const revJoin = (await core.api("POST", "/api/v1/join", { code: revCode, deviceName: "Revoke-Target", platform: "macos" }, null)).body;
  const revToken = revJoin.deviceToken;
  const revDevId = revJoin.deviceId;

  const revDir = path.join(qaRoot, "revoke-node");
  fs.mkdirSync(path.join(revDir, "home"), { recursive: true });
  fs.mkdirSync(path.join(revDir, "vault"), { recursive: true });
  fs.mkdirSync(path.join(revDir, "workspace"), { recursive: true });
  fs.mkdirSync(path.join(revDir, "shell"), { recursive: true });
  let liveCreds = { deviceId: revDevId, deviceToken: revToken, hubUrl: core.wsUrl };
  let revokedCallbackCount = 0;
  const states = [];
  const makeNodeLocations = (base) => ({
    home: { path: path.join(base, "home"), source: "env" },
    vault: { path: path.join(base, "vault"), source: "env" },
    workspace: { path: path.join(base, "workspace"), source: "env" },
    shellData: { path: path.join(base, "shell"), source: "env" },
  });
  const liveNode = new nodeMod.DeviceNode({
    hubUrl: core.wsUrl,
    stateDir: path.join(revDir, "node"),
    homeDir: path.join(revDir, "home"),
    locations: makeNodeLocations(revDir),
    store: {
      load: () => liveCreds,
      save: (c) => { liveCreds = c; },
      clear: () => { liveCreds = undefined; },
    },
    device: { name: "Revoke-Target", platform: "macos", os: { name: "darwin" }, app: { name: "AnywhereAI", version: "0.1.0" } },
    agents: [],
    onRevoked: () => { revokedCallbackCount += 1; },
    backoff: { baseMs: 50, capMs: 100 },
  });
  cleanupHandles.push(() => liveNode.stop());
  await liveNode.start();
  await waitFor(() => liveNode.link.state() === "online", 8_000, "liveNode online");
  assert.equal((await core.api("GET", "/api/v1/devices")).body.devices.find((d) => d.id === revDevId)?.online, true);

  // Revoke while live WS is connected
  const revResp = await core.api("POST", `/api/v1/devices/${encodeURIComponent(revDevId)}/revoke`, {});
  assert.equal(revResp.status, 200);
  assert.equal(revResp.body?.revoked, true);

  // Active WS must be kicked immediately, node transitions to 'revoked', credentials cleared, no reconnect!
  await waitFor(() => liveNode.link.state() === "revoked", 5_000, "liveNode kicked to revoked");
  assert.equal(revokedCallbackCount, 1);
  assert.equal(liveCreds, undefined, "Revoked node must clear stored credentials");
  await waitFor(async () => {
    const row = (await core.api("GET", "/api/v1/devices")).body.devices.find((d) => d.id === revDevId);
    return row?.revoked === true && row?.online === false;
  }, 5_000, "hub marks revoked device offline");

  // Starting a NEW DeviceNode with the stale revoked token must hit E_TOKEN_REVOKED once, stop cleanly, and NOT hot-loop!
  let staleCreds = { deviceId: revDevId, deviceToken: revToken, hubUrl: core.wsUrl };
  let staleRevokedEvents = 0;
  const staleNode = new nodeMod.DeviceNode({
    hubUrl: core.wsUrl,
    stateDir: path.join(revDir, "node-stale"),
    homeDir: path.join(revDir, "home"),
    locations: makeNodeLocations(revDir),
    store: {
      load: () => staleCreds,
      save: (c) => { staleCreds = c; },
      clear: () => { staleCreds = undefined; },
    },
    device: { name: "Revoke-Target", platform: "macos", os: { name: "darwin" }, app: { name: "AnywhereAI", version: "0.1.0" } },
    agents: [],
    onRevoked: () => { staleRevokedEvents += 1; },
    backoff: { baseMs: 25, capMs: 50 },
    log: (_lvl, msg) => { states.push(msg); },
  });
  cleanupHandles.push(() => staleNode.stop());
  await staleNode.start();
  await waitFor(() => staleNode.link.state() === "revoked", 5_000, "staleNode rejected with E_TOKEN_REVOKED");
  assert.equal(staleRevokedEvents, 1);
  assert.equal(staleCreds, undefined);
  // Wait 350ms (> 7x max backoff) and verify BOTH local logs AND real server/core metrics show ZERO hot-loop reconnects!
  const logCountAtRevoke = states.length;
  const connectsBeforeWait = (await core.api("GET", "/api/v1/metrics")).body.deviceConnects;
  await new Promise((r) => setTimeout(r, 350));
  const connectsAfterWait = (await core.api("GET", "/api/v1/metrics")).body.deviceConnects;
  assert.equal(staleNode.link.state(), "revoked");
  assert.equal(connectsAfterWait, connectsBeforeWait, "Revoked node must NOT reconnect to hub");
  assert.equal(states.length, logCountAtRevoke, "Revoked node must NOT continue reconnecting in a hot loop");

  // ── 4. End-to-end Chief Model Sync against REAL server/core (Anthropic /v1 -> canonical + OpenAI + Responses) ─
  // Spin up a local mock LLM gateway on an ephemeral port
  let responsesOnlyMode = false;
  const llmMock = http.createServer((req, res) => {
    if (req.url === "/v1/messages") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: "OK" }] }));
      return;
    }
    if (req.url === "/v1/responses") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "response", output: [] }));
      return;
    }
    if (req.url === "/v1/chat/completions" && !responsesOnlyMode) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => llmMock.listen(0, "127.0.0.1", resolve));
  cleanupHandles.push(() => new Promise((resolve) => llmMock.close(resolve)));
  const llmBase = `http://127.0.0.1:${llmMock.address().port}`;

  // Mint an agent-scoped Chief token to read GET /api/v1/chief/runtime-model
  const chiefAgentPair = (await core.api("POST", "/api/v1/pairing", { role: "client", scope: "write", agent: true })).body.pairingCode;
  const chiefAgentTok = (await core.api("POST", "/api/v1/pair", {
    protocolVersions: ["1.0"],
    pairingCode: chiefAgentPair,
    device: { id: "qa-chief", name: "QA Chief", platform: "linux", os: { name: "linux" }, app: { name: "AnywhereAI Chief", version: "0.1.0" } },
    client: { kind: "node", version: "0.1.0" },
  }, null)).body.deviceToken;

  // Desktop instB configures Anthropic with pasted `/v1/messages` URL -> canonicalized & synced to real server/core!
  const cfgAnth = await instB.rt.configureModel({
    protocol: "anthropic",
    url: `${llmBase}/v1/messages`,
    key: "sk-ant-real-e2e-secret-key-999",
    model: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-5"],
  });
  assert.equal(cfgAnth.url, llmBase, "Anthropic /v1/messages must canonicalize to bare URL without /v1");
  assert.equal(cfgAnth.chiefSync?.synced, true);

  const rtAnth = await core.api("GET", "/api/v1/chief/runtime-model", undefined, chiefAgentTok);
  assert.equal(rtAnth.status, 200);
  assert.equal(rtAnth.body.configured, true);
  assert.equal(rtAnth.body.protocol, "anthropic");
  assert.equal(rtAnth.body.wireApi, "anthropic-messages");
  assert.equal(rtAnth.body.baseUrl, llmBase);
  assert.equal(rtAnth.body.apiKey, "sk-ant-real-e2e-secret-key-999");
  assert.equal(rtAnth.body.primaryModel, "claude-sonnet-4-5");
  assert.deepEqual(rtAnth.body.models, ["claude-sonnet-4-5", "claude-opus-4-5"]);

  // Switch gateway to OpenAI (bare host without /v1 -> auto-recovered to /v1) and verify Chief runtime-model updates!
  const cfgOai = await instB.rt.configureModel({
    protocol: "openai",
    url: llmBase,
    key: "sk-openai-real-e2e-secret-key-888",
    model: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4o"],
  });
  assert.equal(cfgOai.url, `${llmBase}/v1`);
  assert.equal(cfgOai.wireApi, "openai-completions");
  assert.equal(cfgOai.chiefSync?.synced, true);

  const rtOai = await core.api("GET", "/api/v1/chief/runtime-model", undefined, chiefAgentTok);
  assert.equal(rtOai.status, 200);
  assert.equal(rtOai.body.protocol, "openai");
  assert.equal(rtOai.body.wireApi, "openai-completions");
  assert.equal(rtOai.body.baseUrl, `${llmBase}/v1`);
  assert.equal(rtOai.body.apiKey, "sk-openai-real-e2e-secret-key-888");
  assert.equal(rtOai.body.primaryModel, "gpt-4.1");
  assert.deepEqual(rtOai.body.models, ["gpt-4.1", "gpt-4o"]);
  assert.ok(rtOai.body.updatedAt >= rtAnth.body.updatedAt);

  // Switch to Responses-only endpoint (pasted /v1/responses URL) -> wireApi='openai-responses' synced to Chief!
  responsesOnlyMode = true;
  const cfgResp = await instB.rt.configureModel({
    protocol: "openai",
    url: `${llmBase}/v1/responses`,
    key: "sk-resp-real-e2e-secret-key-777",
    model: "o3-mini",
    models: ["o3-mini"],
  });
  assert.equal(cfgResp.url, `${llmBase}/v1`);
  assert.equal(cfgResp.wireApi, "openai-responses");
  assert.equal(cfgResp.chiefSync?.synced, true);
  const rtResp = await core.api("GET", "/api/v1/chief/runtime-model", undefined, chiefAgentTok);
  assert.equal(rtResp.status, 200);
  assert.equal(rtResp.body.wireApi, "openai-responses");
  assert.equal(rtResp.body.baseUrl, `${llmBase}/v1`);
  assert.equal(rtResp.body.primaryModel, "o3-mini");

  // Finally verify per-IP brute-force lockout kicks in (429) after exceeding AuthService's 8-failure window
  // (prior successful pairings reset the failure window, so try up to 10 invalid claims).
  let sawRateLimit = false;
  for (let i = 0; i < 10; i += 1) {
    const r = await core.api("POST", "/api/v1/join", { code: `BAD00-CODE${i}`, deviceName: "brute", platform: "macos" }, null);
    if (r.status === 429) {
      sawRateLimit = true;
      break;
    }
  }
  assert.equal(sawRateLimit, true, "Repeated invalid pairing claims must trigger 429 rate-limit lockout");
});
