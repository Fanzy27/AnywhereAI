"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { registerDeviceIpc } = require("../src/device-node.cjs");
const { createSetupRuntime } = require("../src/setup.cjs");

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

function makeFakeAdapter(model, DraftEmitter, opens) {
  return {
    kind: "dsh",
    detect: async () => ({ found: true, signedIn: "yes" }),
    listModels: async () => [],
    catalog: async () => ({
      models: [{ id: model, name: model }],
      model,
      source: "runtime",
      canSwitch: true,
    }),
    capabilities: () => ({
      fork: "none",
      ask: ["digest"],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: false,
    }),
    dispose: async () => undefined,
    async open(o) {
      opens.push(o);
      const emitter = new DraftEmitter(o.sessionId);
      return {
        sessionId: o.sessionId,
        engineRef: () => o.engineRef || `eng-${o.sessionId}`,
        whenEngineRef: async () => o.engineRef || `eng-${o.sessionId}`,
        state: () => "idle",
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async () => undefined,
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
      };
    },
  };
}

async function waitFor(predicate, timeoutMs = 8000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("Local Edition end-to-end: registerDeviceIpc wires botHost so POST /api/v1/projects (enableBot: true) and bot disable succeed on real embedded Core", async (t) => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aa-local-bot-e2e-")));
  const userDataDir = path.join(tmpDir, "userdata");
  const homeDir = path.join(tmpDir, "home");
  const vaultDir = path.join(tmpDir, "vault");
  const workspaceDir = path.join(tmpDir, "workspace");
  const projRoot = path.join(workspaceDir, "demo-app");
  for (const d of [userDataDir, homeDir, vaultDir, workspaceDir, projRoot]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const coreRoot = path.resolve(__dirname, "..", "..", "server", "core", "dist");
  const nodeDistEntry = path.resolve(__dirname, "..", "..", "node", "dist", "index.js");
  const [B, E, D, C, L, nodeMod] = await Promise.all([
    import(pathToFileURL(path.join(coreRoot, "boot.js")).href),
    import(pathToFileURL(path.join(coreRoot, "db", "embedded.js")).href),
    import(pathToFileURL(path.join(coreRoot, "db", "pool.js")).href),
    import(pathToFileURL(path.join(coreRoot, "config.js")).href),
    import(pathToFileURL(path.join(coreRoot, "util", "logger.js")).href),
    import(pathToFileURL(nodeDistEntry).href),
  ]);

  const adminToken = "aa-admin-local-bot-test-0123456789abcdef";
  const pg = await E.startEmbedded({ dir: path.join(tmpDir, "pg"), keep: false });
  const log = L.createRootLogger({ level: "silent" });
  const core = await B.bootCore(
    C.loadConfig({
      AA_DATA_DIR: path.join(tmpDir, "core-data"),
      AA_ADMIN_TOKEN: adminToken,
      AA_VAULT: vaultDir,
      AA_PORT: "0",
    }),
    log,
    new D.Db(pg.url, log),
    { tokenizer: false },
  );

  let deviceIpc;
  t.after(async () => {
    await deviceIpc?.shutdown().catch(() => undefined);
    await core.stop().catch(() => undefined);
    await pg.stop().catch(() => undefined);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${core.app.server.address().port}`;
  const wsUrl = `ws://127.0.0.1:${core.app.server.address().port}/api/v1/link`;

  const api = async (method, route, body, token = adminToken) => {
    const res = await fetch(baseUrl + route, {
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

  // Pair local desktop device the exact way setup.cjs local() does via /api/v1/join
  const pairRes = await api("POST", "/api/v1/pairing", { role: "device", scope: "full" });
  assert.equal(pairRes.status, 200);
  const joinRes = await api("POST", "/api/v1/join", {
    code: pairRes.body.pairingCode,
    deviceName: "Local MacBook",
    platform: "macos",
    appVersion: "0.1.0-test",
  }, null);
  assert.equal(joinRes.status, 200);
  const { deviceId, deviceToken, clientToken } = joinRes.body;

  const opens = [];
  const createdInputs = [];
  const deletedBotIds = [];
  const mcpPayloads = [];
  const provisionedDuringOpen = [];
  let botSeq = 0;

  // Pair a real Chief agent token just like desktop/src/setup.cjs local() does (`ANYWHERE_AGENT_TOKEN`)
  const agentPairRes = await api("POST", "/api/v1/pairing", { role: "client", scope: "write", agent: true });
  assert.equal(agentPairRes.status, 200);
  const agentTokenRes = await api("POST", "/api/v1/pair", {
    protocolVersions: ["1.0"],
    pairingCode: agentPairRes.body.pairingCode,
    device: { id: "local-chief-test", name: "Local Chief", platform: "macos", os: { name: "darwin" }, app: { name: "AnywhereAI", version: "0.1.0-test" } },
    client: { kind: "node", version: "0.1.0-test" },
  }, null);
  assert.equal(agentTokenRes.status, 200);
  const chiefAgentToken = agentTokenRes.body.deviceToken;

  let codexDetectCount = 0;
  let codexCatalogCount = 0;
  const codexAdapter = makeFakeAdapter("gpt-5", nodeMod.DraftEmitter, opens);
  const origCodexDetect = codexAdapter.detect;
  const origCodexCatalog = codexAdapter.catalog;
  codexAdapter.detect = async () => {
    codexDetectCount++;
    if (codexDetectCount > 1) {
      // Simulate slow local CLI re-probe that previously stalled Local Edition node.bot.create
      await new Promise((r) => setTimeout(r, 12_000));
    }
    return origCodexDetect();
  };
  codexAdapter.catalog = async () => {
    codexCatalogCount++;
    if (codexCatalogCount > 1) {
      await new Promise((r) => setTimeout(r, 12_000));
    }
    return origCodexCatalog();
  };

  const currentAgents = [
    {
      id: "dsh",
      name: "Anywhere",
      kind: "super",
      model: "deepseek-chat",
      eagerResume: true,
      adapter: makeFakeAdapter("deepseek-chat", nodeMod.DraftEmitter, opens),
    },
    {
      id: "codex",
      name: "Codex",
      adapter: codexAdapter,
    },
  ];

  let storedCreds = { deviceId, deviceToken, hubUrl: wsUrl };
  const fakeIpcMain = { handle: () => {} };
  const fakeSetup = {
    managerEnv: { ...process.env, AA_HUB_URL: wsUrl },
    credentials: {
      load: () => storedCreds,
      save: (c) => { storedCreds = c; },
      clear: () => { storedCreds = undefined; },
    },
    configuredAgents: () => currentAgents,
    capabilities: () => ["chief", "dsh-host"],
    onMcpSync: async (payload) => { mcpPayloads.push(payload); },
    botHost: () => ({
      async create(input) {
        createdInputs.push(input);
        botSeq++;
        const id = `bot_local_${botSeq}`;
        const botAdapter = makeFakeAdapter(input.model || "deepseek-chat", nodeMod.DraftEmitter, opens);
        const origBotOpen = botAdapter.open;
        botAdapter.open = async (o) => {
          // Mirror real `agents/runtime/host.mjs` `open` -> `pinBotTools`:
          // query `/api/v1/chief/project-bots` and provision `/api/v1/chief/project-bot` synchronously during open.
          const botsRes = await fetch(baseUrl + "/api/v1/chief/project-bots", {
            headers: { authorization: `Bearer ${chiefAgentToken}` },
            signal: AbortSignal.timeout(3_000),
          });
          assert.equal(botsRes.status, 200);
          const botsBody = await botsRes.json();
          const hit = (botsBody.projectBots || []).find((b) => b.botAgentId === id);
          assert.ok(hit?.projectId, `project bot ${id} must appear in /api/v1/chief/project-bots before open`);
          const provRes = await fetch(baseUrl + "/api/v1/chief/project-bot", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${chiefAgentToken}`,
            },
            body: JSON.stringify({ agentId: id, projectId: hit.projectId }),
            signal: AbortSignal.timeout(3_000),
          });
          assert.equal(provRes.status, 200);
          const provBody = await provRes.json();
          assert.ok(typeof provBody.token === "string" && provBody.token.length > 0);
          provisionedDuringOpen.push({ agentId: id, projectId: hit.projectId, token: provBody.token });
          return origBotOpen(o);
        };
        return {
          agent: {
            id,
            name: input.name,
            kind: "server-bot",
            model: input.model || "deepseek-chat",
            eagerResume: true,
            adapter: botAdapter,
          },
        };
      },
      async delete(input) {
        deletedBotIds.push(input.agentId);
        return { deleted: true };
      },
    }),
  };

  deviceIpc = registerDeviceIpc({
    app: makeFakeApp(userDataDir, homeDir),
    ipcMain: fakeIpcMain,
    dialog: {},
    shell: {},
    getWindow: () => null,
    isAppUrl: () => true,
    setup: fakeSetup,
  });

  const mgr = await deviceIpc.manager();
  fs.mkdirSync(mgr.storage.resolve().workspace.path, { recursive: true });
  await mgr.adoptDevice({ hubUrl: wsUrl, deviceId, deviceToken });
  await mgr.start();
  await waitFor(() => mgr.status().state === "online", 8000, "desktop device online");
  assert.equal(codexDetectCount, 1);
  assert.equal(codexCatalogCount, 1);

  // 1. Create a project with enableBot: true (the exact default action in ProjectModal)
  const tStart = Date.now();
  const createProj = await api("POST", "/api/v1/projects", {
    name: "Demo App",
    deviceId,
    rootPath: projRoot,
    enableBot: true,
    defaultAgentId: "codex",
    botName: "Demo App 管家",
    docMode: "create_template",
  }, clientToken);
  const elapsedMs = Date.now() - tStart;
  assert.equal(createProj.status, 201, `expected 201 creating project, got ${createProj.status}: ${JSON.stringify(createProj.body)}`);
  assert.ok(elapsedMs < 5_000, `Local Edition project creation must not stall/timeout (took ${elapsedMs}ms)`);
  assert.equal(createProj.body.project.hasBot, true);
  assert.equal(createProj.body.project.botAgentId, "bot_local_1");
  assert.equal(createProj.body.project.botDeviceId, deviceId);
  assert.ok(createProj.body.project.botSessionId, "project bot permanent session must be opened");
  assert.equal(createdInputs.length, 1);
  assert.equal(createdInputs[0].projectMeta.projectId, createProj.body.project.id);
  assert.equal(createdInputs[0].projectMeta.rootPath, projRoot);
  assert.equal(provisionedDuringOpen.length, 1, "project bot token must be provisioned synchronously during open without deadlocking");
  assert.equal(codexDetectCount, 1, "local CLI adapter must not be re-detected during project bot creation");
  assert.equal(codexCatalogCount, 1, "local CLI adapter must not be re-cataloged during project bot creation");
  assert.ok(currentAgents.some((a) => a.id === "bot_local_1"), "shared configuredAgents array must reflect the newly created local bot");

  // 2. Disable the Project Bot -> invokes node.bot.delete cleanly (never E_UNSUPPORTED_METHOD)
  const disableBot = await api("POST", `/api/v1/projects/${encodeURIComponent(createProj.body.project.id)}/bot`, {
    enabled: false,
  }, clientToken);
  assert.equal(disableBot.status, 200, `expected 200 disabling project bot, got ${disableBot.status}: ${JSON.stringify(disableBot.body)}`);
  assert.equal(disableBot.body.project.hasBot, false);
  assert.deepEqual(deletedBotIds, ["bot_local_1"]);
  assert.equal(codexDetectCount, 1, "local CLI adapter must not be re-detected during project bot deletion");
  assert.equal(codexCatalogCount, 1, "local CLI adapter must not be re-cataloged during project bot deletion");
  assert.ok(!currentAgents.some((a) => a.id === "bot_local_1"), "shared configuredAgents array must drop the deleted local bot");
});

test("createSetupRuntime exposes botHost/capabilities/onMcpSync safely (returns undefined/empty in remote mode)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-bot-host-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const secretsFile = path.join(userDataDir, "setup-secrets.bin");
  fs.writeFileSync(
    secretsFile,
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: "http://127.0.0.1:19999",
        clientToken: "aat_remote_client_token_123456",
        device: { deviceId: "dev_remote_1", deviceToken: "aat_dev_1", hubUrl: "ws://127.0.0.1:19999/api/v1/link" },
      }),
      "utf8",
    ),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ status: () => ({ state: "stopped" }), stop: async () => {}, start: async () => {} }),
    machineFingerprint: "fp-test",
  });

  t.after(async () => {
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  assert.equal(typeof rt.botHost, "function");
  assert.equal(typeof rt.onMcpSync, "function");
  assert.equal(typeof rt.capabilities, "function");

  await rt.restoreAdapters();
  assert.equal(rt.botHost(), undefined, "remote mode must not advertise a local botHost");
  assert.deepEqual(rt.capabilities(), [], "remote mode must not advertise local chief capabilities");
  await assert.doesNotReject(() => rt.onMcpSync({ revision: "1", agents: {} }));
});
