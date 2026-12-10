"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createSetupRuntime } = require("../src/setup.cjs");

function makeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(String(s), "utf8"),
    decryptString: (b) => Buffer.from(b).toString("utf8"),
  };
}

function makeFakeApp(userDataDir) {
  return {
    getPath: (key) => (key === "userData" ? userDataDir : os.homedir()),
    getVersion: () => "0.1.0-test",
    isPackaged: false,
  };
}

test("setup.cjs remote sync uses remote clientToken (never stale local adminToken) and surfaces HTTP 500 errors", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-chief-sync-"));
  const userDataDir = path.join(tmpDir, "userdata");
  fs.mkdirSync(userDataDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let failWith500 = false;
  const seenAuth = [];
  const server = http.createServer((req, res) => {
    seenAuth.push({ method: req.method, url: req.url, auth: req.headers.authorization || "" });
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.headers.authorization !== "Bearer aat_remote_client_token_valid") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "E_UNAUTHENTICATED", message: "invalid token" } }));
        return;
      }
      if (req.url === "/api/v1/server/chief-model") {
        if (failWith500) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "E_INTERNAL", message: 'column "revoked" does not exist' } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          configured: true,
          protocol: "openai",
          wireApi: "openai-completions",
          baseUrl: "https://api.deepseek.com/v1",
          primaryModel: "deepseek-chat",
          models: ["deepseek-chat"],
          hasApiKey: true,
          updatedAt: Date.now(),
          chiefOnline: true,
        }));
        return;
      }
      if (req.url === "/api/v1/digest/settings/gateway-sync") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "E_NOT_FOUND", message: "not found" } }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const remoteBase = `http://127.0.0.1:${server.address().port}`;

  // Seed persisted setup state simulating a user who previously used Local Edition (so local adminToken exists)
  // and later switched to a Remote Server (mode: "remote", target: remoteBase, clientToken: remote token).
  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: remoteBase,
        adminToken: "aa-admin-stale-local-token-must-not-be-sent",
        clientToken: "aat_remote_client_token_valid",
        model: {
          protocol: "openai",
          wireApi: "openai-completions",
          url: "https://api.deepseek.com/v1",
          key: "sk-deepseek-test-12345678",
          model: "deepseek-chat",
          models: ["deepseek-chat"],
        },
      }),
      "utf8",
    ),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Remote sync & status MUST send clientToken, NOT stale local adminToken
  const okSync = await rt.syncModelToServer();
  assert.equal(okSync.synced, true);
  assert.equal(okSync.chief?.chiefOnline, true);

  const okStatus = await rt.getChiefModelStatus();
  assert.equal(okStatus.ok, true);
  assert.equal(okStatus.chiefOnline, true);

  assert.ok(seenAuth.length >= 3);
  for (const hit of seenAuth) {
    assert.equal(hit.auth, "Bearer aat_remote_client_token_valid", `Expected remote clientToken on ${hit.method} ${hit.url}, got ${hit.auth}`);
  }

  // 2. HTTP 500 from hub is surfaced cleanly instead of silently lost
  failWith500 = true;
  const badSync = await rt.syncModelToServer();
  assert.equal(badSync.synced, false);
  assert.equal(badSync.status, 500);
  assert.equal(badSync.error, "E_INTERNAL");
  assert.match(badSync.detail || "", /revoked/);
});

test("setup.cjs joinRemote & connectRemote classify HTTP 502 HTML as E_CONNECTION_FAILED (never false E_PAIRING_INVALID) and preflight /healthz", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-join-502-"));
  const userDataDir = path.join(tmpDir, "userdata");
  fs.mkdirSync(userDataDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let mode = "healthz_502";
  let joinHits = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/healthz") {
        if (mode === "healthz_502") {
          res.writeHead(502, { "content-type": "text/html" });
          res.end("<html><body>502 Bad Gateway</body></html>");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/v1/join") {
        joinHits += 1;
        if (mode === "join_502") {
          res.writeHead(502, { "content-type": "text/html" });
          res.end("<html><body>502 Bad Gateway</body></html>");
          return;
        }
        if (mode === "join_mobile_role") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ role: "client", deviceId: "mob_1", deviceToken: "tok_mob" }));
          return;
        }
        if (mode === "join_server_invalid") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "E_PAIRING_INVALID", message: "pairing code expired or already used" } }));
          return;
        }
      }
      res.writeHead(502, { "content-type": "text/html" });
      res.end("<html><body>502 Bad Gateway</body></html>");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const remoteBase = `http://127.0.0.1:${server.address().port}`;

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Blocked/502 gateway fails on /healthz with E_CONNECTION_FAILED and NEVER calls /api/v1/join (does not waste one-time code)
  mode = "healthz_502";
  await assert.rejects(
    rt.joinRemote({ url: remoteBase, code: "AAAAA-BBBBB", allowInsecureHttp: true }),
    (err) => err?.message === "E_CONNECTION_FAILED" && err?.code === "E_CONNECTION_FAILED" && err?.status === 502,
  );
  assert.equal(joinHits, 0, "joinRemote must NOT consume the one-time pairing code when /healthz fails");

  // 2. /healthz OK but /api/v1/join returns HTML 502 → still E_CONNECTION_FAILED, NEVER E_PAIRING_INVALID
  mode = "join_502";
  await assert.rejects(
    rt.joinRemote({ url: remoteBase, code: "AAAAA-BBBBB", allowInsecureHttp: true }),
    (err) => err?.message === "E_CONNECTION_FAILED" && err?.code === "E_CONNECTION_FAILED" && err?.status === 502,
  );
  assert.equal(joinHits, 1);

  // 3. Mobile code (role: "client") pasted into desktop joinRemote → E_PAIRING_INVALID with clear detail
  mode = "join_mobile_role";
  await assert.rejects(
    rt.joinRemote({ url: remoteBase, code: "MOBIL-ECODE", allowInsecureHttp: true }),
    (err) => err?.message === "E_PAIRING_INVALID" && /mobile/i.test(err?.detail || ""),
  );

  // 4. Genuine server E_PAIRING_INVALID JSON error is preserved accurately
  mode = "join_server_invalid";
  await assert.rejects(
    rt.joinRemote({ url: remoteBase, code: "USED1-CODE2", allowInsecureHttp: true }),
    (err) => err?.message === "E_PAIRING_INVALID" && /expired or already used/i.test(err?.detail || ""),
  );

  // 5. connectRemote against HTML 502 throws clean E_CONNECTION_FAILED (not raw SyntaxError)
  mode = "healthz_502";
  await assert.rejects(
    rt.connectRemote({ url: remoteBase, clientToken: "aat_any_valid_length_token_1234", allowInsecureHttp: true }),
    (err) => err?.message === "E_CONNECTION_FAILED" && err?.code === "E_CONNECTION_FAILED",
  );
});

test("setup.cjs disconnect() stops manager, clears persisted hub/device credentials, preserves Model API, and prevents status() from reviving aa.hub", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-disconnect-"));
  const userDataDir = path.join(tmpDir, "userdata");
  fs.mkdirSync(userDataDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const secretPath = path.join(userDataDir, "setup-secrets.bin");
  fs.writeFileSync(
    secretPath,
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: "https://hub.example.test",
        adminToken: "aa-admin-local-preserve",
        clientToken: "aat_remote_client_token_valid",
        agentToken: "aat_agent_token_stale",
        device: { hubUrl: "wss://hub.example.test/ws/device", deviceId: "dev_old", deviceToken: "dt_old" },
        managedServer: { host: "203.0.113.10", user: "root", url: "https://hub.example.test" },
        browser: { "aa.hub": JSON.stringify({ url: "http://127.0.0.1:43210", token: "aat_remote_client_token_valid" }) },
        model: {
          protocol: "openai",
          wireApi: "openai-completions",
          url: "https://api.deepseek.com/v1",
          key: "sk-deepseek-keep-me",
          model: "deepseek-chat",
          models: ["deepseek-chat"],
        },
      }),
      "utf8",
    ),
  );

  let stopCalls = 0;
  let secretsChangedCalls = 0;
  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    onSecretsChanged: () => { secretsChangedCalls += 1; },
    getManager: () => ({
      stop: async () => { stopCalls += 1; },
      start: async () => {},
      status: () => ({ state: "stopped" }),
    }),
  });

  t.after(async () => {
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const res = await rt.disconnect();
  assert.deepEqual(res, { disconnected: true });
  assert.equal(stopCalls, 1, "disconnect() must stop the device-node manager");
  assert.ok(secretsChangedCalls >= 1, "disconnect() must notify renderer secret cache");
  assert.equal(rt.secretStore.get("aa.hub"), null, "browser aa.hub secret must be cleared");
  assert.equal(rt.credentials.load(), undefined, "device credentials must be cleared");
  assert.equal(rt.gatewayTarget(), undefined, "gateway target must be cleared");
  assert.equal(rt.getManagedServer(), null, "stale managedServer must be cleared");

  // Saved Model API and local adminToken must be preserved so reconnecting never loses API keys
  const savedModel = rt.getModelConfigInternal();
  assert.equal(savedModel?.model, "deepseek-chat");
  assert.equal(savedModel?.key, "sk-deepseek-keep-me");
  const persisted = JSON.parse(fs.readFileSync(secretPath, "utf8"));
  assert.equal(persisted.adminToken, "aa-admin-local-preserve");
  assert.equal(persisted.mode, undefined);
  assert.equal(persisted.target, undefined);
  assert.equal(persisted.clientToken, undefined);
  assert.equal(persisted.browser?.["aa.hub"], undefined);

  // Calling status() after disconnect MUST NOT resurrect aa.hub or return old serverUrl/hub
  const st = await rt.status();
  assert.equal(st.mode, undefined);
  assert.equal(st.hub, undefined);
  assert.equal(st.serverUrl, undefined);
  assert.equal(st.model?.configured, true);
  assert.equal(rt.secretStore.get("aa.hub"), null, "status() must never rewrite aa.hub after disconnect");
});

test("setup.cjs persists, preserves, clears, syncs (with 400 fallback), and passes/clears AA_MODEL_CAPABILITIES env to local DSH host", async (t) => {
  const { EventEmitter } = require("node:events");
  const childProcess = require("node:child_process");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-model-caps-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  const fakeWorkspace = path.join(tmpDir, "workspace");
  const fakeVault = path.join(tmpDir, "vault");
  for (const d of [userDataDir, fakeHome, fakeWorkspace, fakeVault]) fs.mkdirSync(d, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const putBodies = [];
  let rejectCaps = false;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        return send(200, { choices: [{ message: { content: "OK" } }] });
      }
      if (req.url === "/api/v1/server/chief-model" && req.method === "PUT") {
        const b = JSON.parse(raw || "{}");
        putBodies.push(b);
        if (rejectCaps && "modelCapabilities" in b) {
          return send(400, { error: { code: "E_VALIDATION", message: "Unrecognized key: modelCapabilities" } });
        }
        return send(200, { configured: true, ...b, hasApiKey: true, updatedAt: Date.now(), chiefOnline: true });
      }
      if (req.url === "/api/v1/digest/settings/gateway-sync") {
        return send(200, { ok: true });
      }
      send(404, { error: { code: "E_NOT_FOUND" } });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const forkedEnvs = [];
  const origFork = childProcess.fork;
  const prevInheritedCaps = process.env.AA_MODEL_CAPABILITIES;
  process.env.AA_MODEL_CAPABILITIES = JSON.stringify({ stale: { input: ["text", "image"] } });
  childProcess.fork = (modulePath, args, opts) => {
    forkedEnvs.push({ modulePath, env: { ...(opts?.env || {}) } });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.connected = true;
    child.pid = 99999;
    child.send = (msg) => {
      if (msg && msg.type === "shutdown") {
        child.connected = false;
        setImmediate(() => child.emit("exit", 0, null));
      }
    };
    child.kill = () => {
      child.connected = false;
      setImmediate(() => child.emit("exit", 0, "SIGTERM"));
    };
    child.disconnect = () => { child.connected = false; };
    setImmediate(() => child.emit("message", { type: "ready", provider: "user-configured", bots: [] }));
    return child;
  };

  const fakeManager = {
    storage: {
      resolve: () => ({
        home: { path: fakeHome },
        workspace: { path: fakeWorkspace },
        vault: { path: fakeVault },
      }),
    },
    stop: async () => {},
    start: async () => {},
    status: () => ({ state: "online" }),
    observeVault: async () => ({ ok: true }),
    refreshAgents: async () => {},
  };

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => fakeManager,
  });

  t.after(async () => {
    childProcess.fork = origFork;
    if (prevInheritedCaps === undefined) delete process.env.AA_MODEL_CAPABILITIES;
    else process.env.AA_MODEL_CAPABILITIES = prevInheritedCaps;
    await rt.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. configureModel persists & normalizes modelCapabilities and exposes them via return value & status()
  const saved1 = await rt.configureModel({
    protocol: "openai",
    url: `${base}/v1`,
    key: "sk-custom-caps-key-123456",
    model: "my-vl",
    models: ["my-vl", "my-text", "my-extra"],
    modelCapabilities: {
      "my-vl": { input: ["image"] },
      "my-text": { input: ["text"] },
      "my-extra": { input: ["text", "image"] },
    },
    skipAutoLocal: true,
  });
  assert.deepEqual(saved1.modelCapabilities, {
    "my-vl": { input: ["text", "image"] },
    "my-text": { input: ["text"] },
    "my-extra": { input: ["text", "image"] },
  });
  const st1 = await rt.status();
  assert.deepEqual(st1.model?.modelCapabilities, saved1.modelCapabilities);

  // 2. Subsequent configureModel omitting modelCapabilities on the same gateway preserves retained models & drops removed ones
  const saved2 = await rt.configureModel({
    protocol: "openai",
    url: `${base}/v1`,
    model: "my-vl",
    models: ["my-vl", "my-text"],
    skipAutoLocal: true,
  });
  assert.deepEqual(saved2.modelCapabilities, {
    "my-vl": { input: ["text", "image"] },
    "my-text": { input: ["text"] },
  });

  // 3. Remote sync forwards modelCapabilities in PUT /api/v1/server/chief-model AND falls back on HTTP 400 from older strict Core
  const secretFile = path.join(userDataDir, "setup-secrets.bin");
  const persisted = JSON.parse(fs.readFileSync(secretFile, "utf8"));
  persisted.mode = "remote";
  persisted.target = base;
  persisted.clientToken = "aat_remote_caps_token_123456";
  fs.writeFileSync(secretFile, Buffer.from(JSON.stringify(persisted), "utf8"));

  const syncNew = await rt.syncModelToServer();
  assert.equal(syncNew.synced, true);
  assert.deepEqual(putBodies.at(-1)?.modelCapabilities, {
    "my-vl": { input: ["text", "image"] },
    "my-text": { input: ["text"] },
  });

  rejectCaps = true;
  const syncLegacyFallback = await rt.syncModelToServer();
  assert.equal(syncLegacyFallback.synced, true);
  assert.equal("modelCapabilities" in (putBodies.at(-1) || {}), false, "400 fallback retry must omit modelCapabilities");

  // Initialize closure `target` via remote status(), then switch persisted mode to `local` to exercise makeDshAdapter() fork env.
  await rt.status();

  // 4. Local mode passes AA_MODEL_CAPABILITIES to forked host.mjs AND deletes inherited/stale AA_MODEL_CAPABILITIES when cleared (`{}`)
  rejectCaps = false;
  const localPersisted = JSON.parse(fs.readFileSync(secretFile, "utf8"));
  localPersisted.mode = "local";
  localPersisted.target = base;
  localPersisted.adminToken = "aa-local-admin-token-123456";
  localPersisted.agentToken = "aa-local-agent-token-123456";
  fs.writeFileSync(secretFile, Buffer.from(JSON.stringify(localPersisted), "utf8"));

  await rt.configureModel({
    protocol: "openai",
    url: `${base}/v1`,
    model: "my-vl",
    models: ["my-vl", "my-text"],
    modelCapabilities: { "my-vl": { input: ["text", "image"] } },
  });
  assert.equal(forkedEnvs.length, 1);
  assert.equal(forkedEnvs[0].env.AA_MODEL_CAPABILITIES, JSON.stringify({ "my-vl": { input: ["text", "image"] } }));

  const cleared = await rt.configureModel({
    protocol: "openai",
    url: `${base}/v1`,
    model: "my-vl",
    models: ["my-vl", "my-text"],
    modelCapabilities: {},
  });
  assert.deepEqual(cleared.modelCapabilities, {});
  assert.deepEqual(rt.getModelConfigInternal()?.modelCapabilities, {});
  assert.equal(forkedEnvs.length, 2, "clearing modelCapabilities must restart local DSH host");
  assert.equal("AA_MODEL_CAPABILITIES" in forkedEnvs[1].env, false, "clearing modelCapabilities must remove inherited AA_MODEL_CAPABILITIES from host env");

  // Switching back to remote mode also exposes cleared modelCapabilities via status()
  const afterClearPersisted = JSON.parse(fs.readFileSync(secretFile, "utf8"));
  afterClearPersisted.mode = "remote";
  fs.writeFileSync(secretFile, Buffer.from(JSON.stringify(afterClearPersisted), "utf8"));
  const stCleared = await rt.status();
  assert.deepEqual(stCleared.model?.modelCapabilities, {});
});
