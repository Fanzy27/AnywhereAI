"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createSetupRuntime } = require("../src/setup.cjs");
const { createBootstrapAgentManager } = require("../src/bootstrap-agent.cjs");
const { prepareVaultForHubSwitch } = require("../src/migration.cjs");

function makeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(String(s), "utf8"),
    decryptString: (b) => Buffer.from(b).toString("utf8"),
  };
}

function makeFakeApp(userDataDir, homeDir) {
  return {
    getPath: (key) => (key === "userData" ? userDataDir : homeDir || os.homedir()),
    getVersion: () => "0.1.0-test",
    isPackaged: false,
  };
}

test("prepareVaultForHubSwitch snapshots local Vault, isolates remote Vault, and restores local Vault cleanly on round-trip", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-vault-switch-"));
  const homeDir = path.join(dir, "home");
  const vaultDir = path.join(dir, "vault");
  fs.mkdirSync(path.join(vaultDir, "notes"), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, "notes", "local-note.md"), "# Local Only\n");
  fs.writeFileSync(path.join(vaultDir, ".anywhereai-vault-state.json"), '{"notes/local-note":{"revision":1}}');

  try {
    // 1. Local -> Remote: creates local backup snapshot, parks local Vault, clears active Vault for clean remote sync
    const toRemote = prepareVaultForHubSwitch({
      vaultDir,
      homeDir,
      prevMode: "local",
      prevHubUrl: "http://127.0.0.1:47921",
      nextMode: "remote",
      nextHubUrl: "https://srv.example.com",
      preserveLocalBackup: true,
    });
    assert.equal(toRemote.switched, true);
    assert.equal(toRemote.fromKey, "local");
    assert.match(toRemote.toKey, /^remote-[0-9a-f]{16}$/);
    assert.ok(toRemote.backupDir && fs.existsSync(path.join(toRemote.backupDir, "notes", "local-note.md")));
    assert.equal(fs.existsSync(path.join(vaultDir, "notes", "local-note.md")), false, "active Vault must be cleared before remote VaultReplica starts");

    // Simulate remote VaultReplica writing a remote file into active Vault
    fs.mkdirSync(path.join(vaultDir, "remote"), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, "remote", "cloud-doc.md"), "# From Server\n");

    // 2. Remote -> Local: parks remote file and restores local file cleanly (no reverse contamination!)
    const toLocal = prepareVaultForHubSwitch({
      vaultDir,
      homeDir,
      prevMode: "remote",
      prevHubUrl: "https://srv.example.com",
      nextMode: "local",
      nextHubUrl: null,
      preserveLocalBackup: false,
    });
    assert.equal(toLocal.switched, true);
    assert.equal(toLocal.toKey, "local");
    assert.equal(fs.existsSync(path.join(vaultDir, "notes", "local-note.md")), true, "local Vault must be restored");
    assert.equal(fs.existsSync(path.join(vaultDir, "remote", "cloud-doc.md")), false, "remote docs must NOT contaminate local Vault");

    // 3. Back to the same Remote: restores remote cache cleanly
    const backRemote = prepareVaultForHubSwitch({
      vaultDir,
      homeDir,
      prevMode: "local",
      prevHubUrl: null,
      nextMode: "remote",
      nextHubUrl: "https://srv.example.com",
      preserveLocalBackup: false,
    });
    assert.equal(backRemote.switched, true);
    assert.equal(fs.existsSync(path.join(vaultDir, "remote", "cloud-doc.md")), true);
    assert.equal(fs.existsSync(path.join(vaultDir, "notes", "local-note.md")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("setup.cjs inspectMigration -> cancelPendingRemoteSwitch revokes temp device without disturbing Local Mode", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-mig-cancel-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const homeDir = path.join(tmpDir, "home");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let joinCalls = 0;
  const revokedIds = [];
  const remoteSrv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/v1/join" && req.method === "POST") {
        joinCalls++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          role: "device",
          deviceId: "dev_temp_inspect_1",
          deviceToken: "devtok_1234567890123456",
          clientToken: "clitok_1234567890123456",
        }));
        return;
      }
      if (req.url === "/api/v1/migration/summary") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          summary: {
            version: 1,
            hubId: "hub_remote_1",
            generatedAt: Date.now(),
            hasUserData: true,
            docs: { total: 4, userDocs: 4, memoryDocs: 1, folders: 1, assets: 0, lastUpdatedAt: Date.now(), samplePaths: ["notes/srv"] },
            chief: { hasSession: true, sessionCount: 1, turnCount: 5, messageCount: 10, lastAt: Date.now(), memoryChars: 120, modelConfigured: true, modelName: "claude-sonnet-4", protocol: "anthropic", subordinateBotsCount: 0, subordinateBotNames: [] },
            sessions: { total: 1, chiefSessions: 1, botSessions: 0, cliSessions: 0, archivedSessions: 0, lastAt: Date.now() },
            structured: { projects: 1, tasks: 2, sources: 0, rules: 0, watchers: 0, reminders: 0, mcpServers: 0, builtinBotRules: 0, calendarAccounts: 0 },
            recentActivityAt: Date.now(),
          },
        }));
        return;
      }
      const revMatch = /^\/api\/v1\/devices\/([^/]+)\/revoke$/.exec(req.url || "");
      if (revMatch && req.method === "POST") {
        revokedIds.push(decodeURIComponent(revMatch[1]));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ revoked: true }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "E_NOT_FOUND", message: "not found" } }));
    });
  });

  await new Promise((r) => remoteSrv.listen(0, "127.0.0.1", r));
  const remoteBase = `http://127.0.0.1:${remoteSrv.address().port}`;

  // Put a local user doc on disk (disconnected state) so inspectMigration sees local data without needing PG
  fs.writeFileSync(path.join(vaultDir, "local-doc.md"), "# Local\n");

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, homeDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({
      storage: { resolve: () => ({ home: { path: homeDir }, vault: { path: vaultDir }, workspace: { path: tmpDir } }) },
      stop: async () => {},
      start: async () => {},
      adoptDevice: async () => {},
      status: () => ({ state: "online" }),
    }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((r) => remoteSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const inspected = await rt.inspectMigration({
    url: remoteBase,
    code: "JOIN1-2345",
    allowInsecureHttp: true,
  });
  assert.equal(joinCalls, 1);
  assert.equal(inspected.scenario, "both_have_data");
  assert.equal(inspected.needsChoice, true);
  assert.equal(inspected.remoteSummary.chief.modelName, "claude-sonnet-4");

  const cancelled = await rt.cancelPendingRemoteSwitch({ pendingJoinId: inspected.pendingJoinId });
  assert.equal(cancelled.canceled, true);
  assert.deepEqual(revokedIds, ["dev_temp_inspect_1"]);

  // Re-using cancelled pendingJoinId must fail cleanly with E_MIGRATION_EXPIRED
  await assert.rejects(
    () => rt.completeRemoteSwitch({ pendingJoinId: inspected.pendingJoinId, plan: { strategy: "server_only" } }),
    (err) => err?.code === "E_MIGRATION_EXPIRED",
  );
});

test("joinRemote default modelPolicy='if_unconfigured' preserves already-configured server Chief model (never blindly overwrites)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-model-policy-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const homeDir = path.join(tmpDir, "home");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let serverModelConfigured = true;
  const putModelBodies = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/v1/join" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          role: "device",
          deviceId: "dev_new_1",
          deviceToken: "devtok_1234567890123456",
          clientToken: "clitok_1234567890123456",
        }));
        return;
      }
      if (req.url === "/api/v1/devices") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ devices: [] }));
        return;
      }
      if (req.url === "/api/v1/server/chief-model" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          configured: serverModelConfigured,
          protocol: "anthropic",
          primaryModel: serverModelConfigured ? "claude-sonnet-4" : "",
          chiefOnline: serverModelConfigured,
        }));
        return;
      }
      if (req.url === "/api/v1/server/chief-model" && req.method === "PUT") {
        putModelBodies.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ configured: true, chiefOnline: true }));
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

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const remoteBase = `http://127.0.0.1:${srv.address().port}`;

  // Pre-seed local desktop Model API
  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({
      model: {
        protocol: "openai",
        wireApi: "openai-completions",
        url: "https://api.openai.com/v1",
        key: "sk-local-1234567890",
        model: "gpt-4.1",
        models: ["gpt-4.1"],
      },
    })),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, homeDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({
      storage: { resolve: () => ({ home: { path: homeDir }, vault: { path: vaultDir }, workspace: { path: tmpDir } }) },
      stop: async () => {},
      start: async () => {},
      adoptDevice: async () => {},
      status: () => ({ state: "online" }),
    }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Server already configured -> default joinRemote must NOT overwrite it!
  await rt.joinRemote({ url: remoteBase, code: "CODE1-2345", allowInsecureHttp: true });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(putModelBodies.length, 0, "must NOT overwrite an already-configured server's Chief model by default");

  // 2. Explicit modelPolicy: 'use_local' -> pushes local model
  await rt.joinRemote({ url: remoteBase, code: "CODE2-2345", allowInsecureHttp: true, modelPolicy: "use_local" });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(putModelBodies.length, 1);
  assert.equal(putModelBodies[0].primaryModel, "gpt-4.1");

  // 3. Unconfigured fresh server -> default 'if_unconfigured' DOES push local model
  serverModelConfigured = false;
  await rt.joinRemote({ url: remoteBase, code: "CODE3-2345", allowInsecureHttp: true });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(putModelBodies.length, 2);
});

test("BootstrapAgent connect_client_and_sync emits migration_conflict_card when inspectMigration reports needsChoice=true", async () => {
  const events = [];
  let completeCalled = 0;

  let turn = 0;
  const fakeLlmFetch = async () => {
    turn++;
    if (turn === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{
                id: "call_connect_1",
                type: "function",
                function: {
                  name: "connect_client_and_sync",
                  arguments: JSON.stringify({
                    url: "https://203.0.113.10",
                    deviceCode: "DEV1-2345",
                    clientCode: "MOB1-2345",
                  }),
                },
              }],
            },
          }],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            role: "assistant",
            content: "检测到本机和服务器都有数据，请先在弹窗里选择合并策略。",
          },
        }],
      }),
    };
  };

  const fakeInspection = {
    pendingJoinId: "mig_abc123",
    url: "https://203.0.113.10",
    scenario: "both_have_data",
    needsChoice: true,
    supportsMigrationApi: true,
    localLive: true,
    localSummary: { hasUserData: true, docs: { userDocs: 3 }, chief: { turnCount: 4 } },
    remoteSummary: { hasUserData: true, docs: { userDocs: 5 }, chief: { turnCount: 7 } },
    preview: null,
    localModel: null,
  };

  const mgr = createBootstrapAgentManager({
    setup: {
      status: async () => ({ mode: "local", sshHosts: [], sshKeys: [], agents: [] }),
      getModelConfigInternal: () => ({
        protocol: "openai",
        wireApi: "openai-completions",
        url: "https://api.example.com/v1",
        key: "sk-test-12345678",
        model: "gpt-4.1",
      }),
      getManagedServer: () => null,
      inspectMigration: async () => fakeInspection,
      completeRemoteSwitch: async () => {
        completeCalled++;
        return { hub: { url: "http://127.0.0.1:47921", token: "tok" } };
      },
      syncModelToServer: async () => ({ synced: true }),
    },
    emitEvent: (evt) => events.push(evt),
    fetchImpl: fakeLlmFetch,
  });

  const started = await mgr.start({ mode: "install-remote", lang: "zh", engine: "api" });
  await new Promise((r) => setTimeout(r, 80));
  await mgr.close({ sessionId: started.sessionId });

  const migCard = events.find((e) => e.type === "migration_conflict_card");
  assert.ok(migCard, "must emit migration_conflict_card instead of silently overwriting/switching");
  assert.equal(migCard.pendingJoinId, "mig_abc123");
  assert.equal(migCard.clientCode, "MOB1-2345");
  assert.equal(completeCalled, 0, "must wait for user choice before calling completeRemoteSwitch");
});

test("completeRemoteSwitch executes full export -> apply -> omitted asset stream -> vault park -> switch -> modelPolicy", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-mig-complete-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const homeDir = path.join(tmpDir, "home");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(path.join(vaultDir, "notes"), { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(vaultDir, "notes", "local-note.md"), "# Local Vault File\n");
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const BIG_ASSET = Buffer.from("PNG_BINARY_PAYLOAD_LARGE_OMITTED");
  const localSrv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/api/v1/migration/summary") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          summary: {
            version: 1, hubId: "hub_local", generatedAt: Date.now(), hasUserData: true,
            docs: { total: 2, userDocs: 2, memoryDocs: 1, folders: 1, assets: 1, lastUpdatedAt: Date.now(), samplePaths: ["notes/local-only"] },
            chief: { hasSession: true, sessionCount: 1, turnCount: 4, messageCount: 8, lastAt: Date.now(), memoryChars: 120, modelConfigured: true, modelName: "gpt-4.1", protocol: "openai", subordinateBotsCount: 0, subordinateBotNames: [] },
            sessions: { total: 1, chiefSessions: 1, botSessions: 0, cliSessions: 0, archivedSessions: 0, lastAt: Date.now() },
            structured: { projects: 1, tasks: 1, sources: 0, rules: 0, watchers: 0, reminders: 0, mcpServers: 0, builtinBotRules: 0, calendarAccounts: 0 },
            recentActivityAt: Date.now(),
          },
        }));
        return;
      }
      if (req.url === "/api/v1/migration/export" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          bundle: {
            version: 1,
            sourceHubId: "hub_local",
            exportedAt: Date.now(),
            docs: [{ path: "notes/local-only", body: "# Local\n", lang: "zh", session: "ui", updatedAt: Date.now() }],
            folders: ["notes"],
            assets: [{ path: "notes/assets/big.png", mediaType: "image/png", sizeBytes: BIG_ASSET.length, sha256: "abc", omittedReason: "too_large" }],
            chiefSessions: [],
            projects: [], tasks: [], sources: [], rules: [], watchers: [], reminders: [], mcpServers: [],
            builtinBotRules: {}, proactivity: null, dailyDigest: null,
            modelMeta: { configured: true, protocol: "openai", primaryModel: "gpt-4.1", models: ["gpt-4.1"] },
          },
        }));
        return;
      }
      if (req.url && req.url.startsWith("/api/v1/docs/assets/notes/assets/big.png")) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(BIG_ASSET);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  let appliedBody = null;
  let uploadedAssetPath = null;
  let modelPutCount = 0;
  const remoteSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      const raw = buf.toString("utf8");
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/v1/join" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ role: "device", deviceId: "dev_remote_mig_1", deviceToken: "devtok_mig_1234567890", clientToken: "clitok_mig_1234567890" }));
        return;
      }
      if (req.url === "/api/v1/devices") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ devices: [] }));
        return;
      }
      if (req.url === "/api/v1/migration/summary") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          summary: {
            version: 1, hubId: "hub_remote", generatedAt: Date.now(), hasUserData: true,
            docs: { total: 3, userDocs: 3, memoryDocs: 1, folders: 1, assets: 0, lastUpdatedAt: Date.now(), samplePaths: ["notes/remote"] },
            chief: { hasSession: true, sessionCount: 1, turnCount: 9, messageCount: 18, lastAt: Date.now(), memoryChars: 240, modelConfigured: true, modelName: "claude-sonnet-4", protocol: "anthropic", subordinateBotsCount: 0, subordinateBotNames: [] },
            sessions: { total: 1, chiefSessions: 1, botSessions: 0, cliSessions: 0, archivedSessions: 0, lastAt: Date.now() },
            structured: { projects: 1, tasks: 0, sources: 0, rules: 0, watchers: 0, reminders: 0, mcpServers: 0, builtinBotRules: 0, calendarAccounts: 0 },
            recentActivityAt: Date.now(),
          },
        }));
        return;
      }
      if (req.url === "/api/v1/migration/preview" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          preview: {
            docs: { localOnly: ["notes/local-only"], remoteOnly: ["notes/remote"], identical: [], conflicts: [] },
            assets: { localOnly: 1, conflicts: 0, identical: 0 },
            projects: { localOnly: [], overlapping: [] },
            tasks: { localOnly: 0, overlapping: 0 },
            sources: { localOnly: [], overlapping: [] },
            rules: { localOnly: 0, overlapping: 0 },
            watchers: { localOnly: 0, overlapping: 0 },
            reminders: { localOnly: 0, overlapping: 0 },
            mcpServers: { localOnly: [], overlapping: [] },
            chief: { localTurns: 4, localMessages: 8, localLastAt: Date.now(), remoteTurns: 9, remoteMessages: 18, remoteLastAt: Date.now(), hasConflict: true },
            model: { localConfigured: true, localModel: "gpt-4.1", remoteConfigured: true, remoteModel: "claude-sonnet-4", differs: true },
          },
        }));
        return;
      }
      if (req.url === "/api/v1/migration/apply" && req.method === "POST") {
        appliedBody = JSON.parse(raw);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          report: {
            strategy: appliedBody.options.strategy,
            docs: { imported: 1, updated: 0, merged: 0, skipped: 0, archivedRemoteOnly: 0, assetsImported: 0, conflictCopies: [] },
            structured: { projectsImported: 0, projectsSkipped: 0, tasksImported: 0, tasksSkipped: 0, sourcesImported: 0, sourcesSkipped: 0, rulesImported: 0, rulesSkipped: 0, watchersImported: 0, watchersSkipped: 0, remindersImported: 0, remindersSkipped: 0, mcpImported: 0, mcpSkipped: 0, settingsUpdated: false },
            chief: { policy: appliedBody.options.chiefPolicy, archivedSessionIds: [], memoryMerged: true, wakeEnqueued: true },
            warnings: [],
          },
        }));
        return;
      }
      if (req.url === "/api/v1/docs/assets" && req.method === "POST") {
        uploadedAssetPath = decodeURIComponent(String(req.headers["x-asset-path"] || ""));
        assert.deepEqual(buf, BIG_ASSET);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ asset: { path: uploadedAssetPath } }));
        return;
      }
      if (req.url === "/api/v1/server/chief-model" && req.method === "PUT") {
        modelPutCount++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ configured: true }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "E_NOT_FOUND", message: "not found" } }));
    });
  });

  await Promise.all([
    new Promise((r) => localSrv.listen(0, "127.0.0.1", r)),
    new Promise((r) => remoteSrv.listen(0, "127.0.0.1", r)),
  ]);
  const localBase = `http://127.0.0.1:${localSrv.address().port}`;
  const remoteBase = `http://127.0.0.1:${remoteSrv.address().port}`;

  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({
      mode: "local",
      target: localBase,
      adminToken: "admtok_local_1234567890",
      clientToken: "clitok_local_1234567890",
      model: { protocol: "openai", wireApi: "openai-completions", url: "https://api.openai.com/v1", key: "sk-local-12345678", model: "gpt-4.1", models: ["gpt-4.1"] },
    })),
  );

  const progressSteps = [];
  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, homeDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    onMigrationProgress: (ev) => progressSteps.push(ev.step),
    getManager: () => ({
      storage: { resolve: () => ({ home: { path: homeDir }, vault: { path: vaultDir }, workspace: { path: tmpDir } }) },
      stop: async () => {},
      start: async () => {},
      adoptDevice: async () => {},
      status: () => ({ state: "online" }),
    }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((r) => localSrv.close(r));
    await new Promise((r) => remoteSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const inspected = await rt.inspectMigration({ url: remoteBase, code: "JOIN-E2E1", allowInsecureHttp: true });
  assert.equal(inspected.scenario, "both_have_data");
  assert.equal(inspected.localLive, true);
  assert.equal(inspected.supportsMigrationApi, true);
  assert.deepEqual(inspected.preview.docs.localOnly, ["notes/local-only"]);

  const done = await rt.completeRemoteSwitch({
    pendingJoinId: inspected.pendingJoinId,
    plan: { strategy: "merge", docConflictPolicy: "keep_both", chiefPolicy: "keep_server_handoff", modelPolicy: "keep_server" },
  });

  assert.equal(done.deviceId, "dev_remote_mig_1");
  assert.ok(appliedBody && appliedBody.options.strategy === "merge");
  assert.equal(uploadedAssetPath, "notes/assets/big.png", "large omitted asset must be streamed to remote Hub");
  assert.equal(done.report.docs.assetsImported, 1);
  assert.equal(modelPutCount, 0, "modelPolicy='keep_server' must NOT push local model");
  assert.equal(done.chiefSync.reason, "kept_server");
  assert.ok(done.vaultBackupDir && fs.existsSync(path.join(done.vaultBackupDir, "notes", "local-note.md")));
  assert.equal(fs.existsSync(path.join(vaultDir, "notes", "local-note.md")), false, "local Vault file must be parked before remote sync");
  assert.deepEqual(progressSteps, ["export", "apply", "assets", "switch", "connect", "model", "done"]);
});

test("legacy remote server (404 on /api/v1/migration/*) falls back cleanly to standard REST inspection and doc commit", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-mig-legacy-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const homeDir = path.join(tmpDir, "home");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const localSrv = http.createServer((req, res) => {
    if (req.url === "/api/v1/migration/summary") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        summary: {
          version: 1, hubId: "hub_local_leg", generatedAt: Date.now(), hasUserData: true,
          docs: { total: 1, userDocs: 1, memoryDocs: 0, folders: 0, assets: 0, lastUpdatedAt: Date.now(), samplePaths: ["notes/from-local"] },
          chief: { hasSession: false, sessionCount: 0, turnCount: 0, messageCount: 0, lastAt: null, memoryChars: 0, modelConfigured: false, modelName: null, protocol: null, subordinateBotsCount: 0, subordinateBotNames: [] },
          sessions: { total: 0, chiefSessions: 0, botSessions: 0, cliSessions: 0, archivedSessions: 0, lastAt: null },
          structured: { projects: 0, tasks: 0, sources: 0, rules: 0, watchers: 0, reminders: 0, mcpServers: 0, builtinBotRules: 0, calendarAccounts: 0 },
          recentActivityAt: Date.now(),
        },
      }));
      return;
    }
    if (req.url === "/api/v1/migration/export" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        bundle: {
          version: 1, sourceHubId: "hub_local_leg", exportedAt: Date.now(),
          docs: [{ path: "notes/from-local", body: "---\ntype: note\n---\n# Local\n", lang: "zh", session: "ui", updatedAt: Date.now() }],
          folders: [], assets: [], chiefSessions: [], projects: [], tasks: [], sources: [], rules: [], watchers: [], reminders: [], mcpServers: [],
          builtinBotRules: {}, proactivity: null, dailyDigest: null, modelMeta: { configured: false },
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const committedPaths = [];
  const legacyRemoteSrv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/v1/join" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ role: "device", deviceId: "dev_leg_1", deviceToken: "devtok_leg_1234567890", clientToken: "clitok_leg_1234567890" }));
        return;
      }
      if (req.url === "/api/v1/devices") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ devices: [] }));
        return;
      }
      // Legacy server has NO /api/v1/migration/* endpoints -> 404
      if (req.url && req.url.startsWith("/api/v1/migration/")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "E_NOT_FOUND", message: "route not found" } }));
        return;
      }
      if (req.url === "/api/v1/docs" || req.url === "/api/v1/docs/sync") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ docs: [{ path: "notes/cloud-existing", body: "# Cloud\n", session: "ui", updatedAt: Date.now() }] }));
        return;
      }
      if (req.url && req.url.startsWith("/api/v1/sessions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sessions: [{ id: "s1", agentId: "dsh", turnCount: 3, lastAt: Date.now() }] }));
        return;
      }
      if (req.url === "/api/v1/projects") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ projects: [] }));
        return;
      }
      if (req.url === "/api/v1/server/chief-model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ configured: true, protocol: "anthropic", primaryModel: "claude-sonnet-4" }));
        return;
      }
      if (req.url === "/api/v1/docs/commit" && req.method === "POST") {
        const parsed = JSON.parse(raw);
        for (const w of parsed.writes || []) committedPaths.push(w.path);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, written: (parsed.writes || []).map((w) => w.path) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await Promise.all([
    new Promise((r) => localSrv.listen(0, "127.0.0.1", r)),
    new Promise((r) => legacyRemoteSrv.listen(0, "127.0.0.1", r)),
  ]);
  const localBase = `http://127.0.0.1:${localSrv.address().port}`;
  const remoteBase = `http://127.0.0.1:${legacyRemoteSrv.address().port}`;

  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({ mode: "local", target: localBase, adminToken: "admtok_local_1234567890" })),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, homeDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({
      storage: { resolve: () => ({ home: { path: homeDir }, vault: { path: vaultDir }, workspace: { path: tmpDir } }) },
      stop: async () => {},
      start: async () => {},
      adoptDevice: async () => {},
      status: () => ({ state: "online" }),
    }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((r) => localSrv.close(r));
    await new Promise((r) => legacyRemoteSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const inspected = await rt.inspectMigration({ url: remoteBase, code: "LEG1-2345", allowInsecureHttp: true });
  assert.equal(inspected.supportsMigrationApi, false, "must detect legacy remote server cleanly");
  assert.equal(inspected.scenario, "both_have_data");
  assert.equal(inspected.remoteSummary.docs.userDocs, 1);
  assert.equal(inspected.remoteSummary.chief.turnCount, 3);
  assert.deepEqual(inspected.preview.docs.localOnly, ["notes/from-local"]);

  const done = await rt.completeRemoteSwitch({
    pendingJoinId: inspected.pendingJoinId,
    plan: { strategy: "merge", docConflictPolicy: "keep_both", chiefPolicy: "keep_server_archive_only", modelPolicy: "keep_server" },
  });
  assert.deepEqual(committedPaths, ["notes/from-local"]);
  assert.equal(done.report.docs.imported, 1);
});

test("connectRemoteWithMigrationCheck connects Desktop to Remote immediately, persists encrypted pendingMigration across restart, and resolves cleanly via resolvePendingMigration", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-mig-connect-first-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const homeDir = path.join(tmpDir, "home");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(path.join(vaultDir, "notes"), { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(vaultDir, "notes", "local-note.md"), "# Local Note\n");
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const BIG_ASSET = Buffer.from("STAGED_ENCRYPTED_ASSET_BYTES_2026");
  const localSrv = http.createServer((req, res) => {
    if (req.url === "/api/v1/migration/summary") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        summary: {
          version: 1, hubId: "hub_local_cf", generatedAt: Date.now(), hasUserData: true,
          docs: { total: 1, userDocs: 1, memoryDocs: 0, folders: 1, assets: 1, lastUpdatedAt: Date.now(), samplePaths: ["notes/local-only"] },
          chief: { hasSession: true, sessionCount: 1, turnCount: 2, messageCount: 4, lastAt: Date.now(), memoryChars: 64, modelConfigured: true, modelName: "gpt-4.1", protocol: "openai", subordinateBotsCount: 0, subordinateBotNames: [] },
          sessions: { total: 1, chiefSessions: 1, botSessions: 0, cliSessions: 0, archivedSessions: 0, lastAt: Date.now() },
          structured: { projects: 0, tasks: 0, sources: 0, rules: 0, watchers: 0, reminders: 0, mcpServers: 0, builtinBotRules: 0, calendarAccounts: 0 },
          recentActivityAt: Date.now(),
        },
      }));
      return;
    }
    if (req.url === "/api/v1/migration/export" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        bundle: {
          version: 1, sourceHubId: "hub_local_cf", exportedAt: Date.now(),
          docs: [{ path: "notes/local-only", body: "# Local\n", lang: "zh", session: "ui", updatedAt: Date.now() }],
          folders: ["notes"],
          assets: [{ path: "notes/assets/staged.png", mediaType: "image/png", sizeBytes: BIG_ASSET.length, sha256: "deadbeef", omittedReason: "too_large" }],
          chiefSessions: [], projects: [], tasks: [], sources: [], rules: [], watchers: [], reminders: [], mcpServers: [],
          builtinBotRules: {}, proactivity: null, dailyDigest: null,
          modelMeta: { configured: true, protocol: "openai", primaryModel: "gpt-4.1", models: ["gpt-4.1"] },
        },
      }));
      return;
    }
    if (req.url && req.url.startsWith("/api/v1/docs/assets/notes/assets/staged.png")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(BIG_ASSET);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let appliedBody = null;
  let uploadedAssetPath = null;
  let revokedCount = 0;
  const remoteSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      const raw = buf.toString("utf8");
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/v1/join" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ role: "device", deviceId: "dev_cf_1", deviceToken: "devtok_cf_1234567890", clientToken: "clitok_cf_1234567890" }));
        return;
      }
      if (req.url === "/api/v1/devices") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ devices: [] }));
        return;
      }
      if (/^\/api\/v1\/devices\/[^/]+\/revoke$/.test(req.url || "")) {
        revokedCount++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ revoked: true }));
        return;
      }
      if (req.url === "/api/v1/migration/summary") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          summary: {
            version: 1, hubId: "hub_remote_cf", generatedAt: Date.now(), hasUserData: true,
            docs: { total: 2, userDocs: 2, memoryDocs: 1, folders: 1, assets: 0, lastUpdatedAt: Date.now(), samplePaths: ["notes/remote"] },
            chief: { hasSession: true, sessionCount: 1, turnCount: 5, messageCount: 10, lastAt: Date.now(), memoryChars: 180, modelConfigured: true, modelName: "claude-sonnet-4", protocol: "anthropic", subordinateBotsCount: 0, subordinateBotNames: [] },
            sessions: { total: 1, chiefSessions: 1, botSessions: 0, cliSessions: 0, archivedSessions: 0, lastAt: Date.now() },
            structured: { projects: 1, tasks: 0, sources: 0, rules: 0, watchers: 0, reminders: 0, mcpServers: 0, builtinBotRules: 0, calendarAccounts: 0 },
            recentActivityAt: Date.now(),
          },
        }));
        return;
      }
      if (req.url === "/api/v1/migration/preview" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          preview: {
            docs: { localOnly: ["notes/local-only"], remoteOnly: ["notes/remote"], identical: [], conflicts: [] },
            assets: { localOnly: 1, conflicts: 0, identical: 0 },
            projects: { localOnly: [], overlapping: [] }, tasks: { localOnly: 0, overlapping: 0 },
            sources: { localOnly: [], overlapping: [] }, rules: { localOnly: 0, overlapping: 0 },
            watchers: { localOnly: 0, overlapping: 0 }, reminders: { localOnly: 0, overlapping: 0 },
            mcpServers: { localOnly: [], overlapping: [] },
            chief: { localTurns: 2, localMessages: 4, localLastAt: Date.now(), remoteTurns: 5, remoteMessages: 10, remoteLastAt: Date.now(), hasConflict: true },
            model: { localConfigured: true, localModel: "gpt-4.1", remoteConfigured: true, remoteModel: "claude-sonnet-4", differs: true },
          },
        }));
        return;
      }
      if (req.url === "/api/v1/server/chief-model" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ configured: true, protocol: "anthropic", primaryModel: "claude-sonnet-4", chiefOnline: true }));
        return;
      }
      if (req.url === "/api/v1/migration/apply" && req.method === "POST") {
        appliedBody = JSON.parse(raw);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          report: {
            strategy: appliedBody.options.strategy,
            docs: { imported: 1, updated: 0, merged: 0, skipped: 0, archivedRemoteOnly: 0, assetsImported: 0, conflictCopies: [] },
            structured: { projectsImported: 0, projectsSkipped: 0, tasksImported: 0, tasksSkipped: 0, sourcesImported: 0, sourcesSkipped: 0, rulesImported: 0, rulesSkipped: 0, watchersImported: 0, watchersSkipped: 0, remindersImported: 0, remindersSkipped: 0, mcpImported: 0, mcpSkipped: 0, settingsUpdated: false },
            chief: { policy: appliedBody.options.chiefPolicy, archivedSessionIds: [], memoryMerged: true, wakeEnqueued: true },
            warnings: [],
          },
        }));
        return;
      }
      if (req.url === "/api/v1/docs/assets" && req.method === "POST") {
        uploadedAssetPath = decodeURIComponent(String(req.headers["x-asset-path"] || ""));
        assert.deepEqual(buf, BIG_ASSET);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ asset: { path: uploadedAssetPath } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await Promise.all([
    new Promise((r) => localSrv.listen(0, "127.0.0.1", r)),
    new Promise((r) => remoteSrv.listen(0, "127.0.0.1", r)),
  ]);
  const localBase = `http://127.0.0.1:${localSrv.address().port}`;
  const remoteBase = `http://127.0.0.1:${remoteSrv.address().port}`;

  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({
      mode: "local",
      target: localBase,
      adminToken: "admtok_cf_1234567890",
      clientToken: "clitok_cf_1234567890",
      model: { protocol: "openai", wireApi: "openai-completions", url: "https://api.openai.com/v1", key: "sk-cf-12345678", model: "gpt-4.1", models: ["gpt-4.1"] },
    })),
  );

  const makeManager = () => ({
    storage: { resolve: () => ({ home: { path: homeDir }, vault: { path: vaultDir }, workspace: { path: tmpDir } }) },
    stop: async () => {},
    start: async () => {},
    adoptDevice: async () => {},
    status: () => ({ state: "online" }),
  });

  const pendingEvents1 = [];
  const rt1 = createSetupRuntime({
    app: makeFakeApp(userDataDir, homeDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    onPendingMigrationChanged: (ev) => pendingEvents1.push(ev),
    getManager: makeManager,
  });

  let rt2 = null;
  t.after(async () => {
    await rt1.shutdown();
    if (rt2) await rt2.shutdown();
    await new Promise((r) => localSrv.close(r));
    await new Promise((r) => remoteSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Connect immediately switches Desktop to Remote Mode AND stages encrypted local migration snapshot
  const conn = await rt1.connectRemoteWithMigrationCheck({ url: remoteBase, code: "CF01-2345", allowInsecureHttp: true });
  assert.equal(conn.deviceId, "dev_cf_1");
  assert.ok(conn.pendingMigration && conn.pendingMigration.alreadyConnected === true);
  assert.equal(conn.pendingMigration.scenario, "both_have_data");
  assert.equal(pendingEvents1.length, 1);
  assert.equal(pendingEvents1[0].pendingJoinId, conn.pendingMigration.pendingJoinId);

  const st1 = await rt1.status();
  assert.equal(st1.mode, "remote", "Desktop must already be in Remote Mode immediately after connect");
  assert.equal(st1.serverUrl, remoteBase);
  assert.equal(st1.pendingMigration?.pendingJoinId, conn.pendingMigration.pendingJoinId);

  // 2. Deferring/canceling modal while already connected must NOT revoke device or disconnect remote
  const defer = await rt1.cancelPendingRemoteSwitch({ pendingJoinId: conn.pendingMigration.pendingJoinId });
  assert.equal(defer.alreadyConnected, true);
  assert.equal(defer.deferred, true);
  assert.equal(revokedCount, 0);

  // 3. Simulate local Core stopped + Desktop app restart: pendingMigration survives on disk!
  await rt1.shutdown();
  await new Promise((r) => localSrv.close(r));

  const pendingEvents2 = [];
  rt2 = createSetupRuntime({
    app: makeFakeApp(userDataDir, homeDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    onPendingMigrationChanged: (ev) => pendingEvents2.push(ev),
    getManager: makeManager,
  });
  const st2 = await rt2.status();
  assert.equal(st2.mode, "remote");
  assert.equal(st2.pendingMigration?.pendingJoinId, conn.pendingMigration.pendingJoinId, "Unresolved migration conflict must persist across app restarts");

  // 4. Resolve via resolvePendingMigration after local Core is already gone: applies decrypted staged snapshot & large asset!
  const resolved = await rt2.resolvePendingMigration({
    strategy: "merge",
    docConflictPolicy: "keep_both",
    chiefPolicy: "keep_server_handoff",
    modelPolicy: "keep_server",
  });
  assert.equal(resolved.alreadyConnected, true);
  assert.equal(appliedBody?.options?.strategy, "merge");
  assert.equal(uploadedAssetPath, "notes/assets/staged.png");
  assert.equal(resolved.report?.docs?.assetsImported, 1);
  assert.equal(pendingEvents2[pendingEvents2.length - 1], null, "Resolving must notify renderer to clear pendingMigration");

  const st3 = await rt2.status();
  assert.equal(st3.mode, "remote");
  assert.equal(st3.pendingMigration, undefined, "Resolved migration must be cleared from status");
  const stagedPath = path.join(userDataDir, "pending-migrations", conn.pendingMigration.pendingJoinId);
  assert.equal(fs.existsSync(stagedPath), false, "Staged encrypted snapshot directory must be cleaned up after resolution");
});

test("BootstrapAgent connect_client_and_sync emits connected_card + 100% progress + migration_conflict_card immediately and resolves choice via resolve_pending_migration", async () => {
  const events = [];
  let resolveCalls = [];
  let turn = 0;
  let idleCount = 0;
  let idle1Resolve;
  let idle2Resolve;
  const idle1 = new Promise((r) => { idle1Resolve = r; });
  const idle2 = new Promise((r) => { idle2Resolve = r; });

  const mgr = createBootstrapAgentManager({
    chiefOnlinePollMs: 0,
    setup: {
      status: async () => ({ mode: "local", sshHosts: [], sshKeys: [], agents: [] }),
      getModelConfigInternal: () => ({
        protocol: "openai",
        wireApi: "openai-completions",
        url: "https://api.example.com/v1",
        key: "sk-test-12345678",
        model: "gpt-4.1",
      }),
      connectRemoteWithMigrationCheck: async () => ({
        hub: { url: "http://127.0.0.1:47921", token: "tok_remote" },
        deviceId: "dev_cf_agent_1",
        chiefSync: { synced: true, chief: { chiefOnline: true, configured: true } },
        pendingMigration: {
          pendingJoinId: "mig_cf_agent_1",
          url: "https://203.0.113.10",
          scenario: "both_have_data",
          needsChoice: true,
          alreadyConnected: true,
          supportsMigrationApi: true,
          localLive: true,
          localSummary: { hasUserData: true },
          remoteSummary: { hasUserData: true },
          preview: null,
          localModel: null,
        },
      }),
      resolvePendingMigration: async (input) => {
        resolveCalls.push(input);
        return { hub: { url: "http://127.0.0.1:47921", token: "tok_remote" }, report: null, alreadyConnected: true };
      },
    },
    emitEvent: (evt) => {
      events.push(evt);
      if (evt.type === "thinking" && evt.active === false) {
        idleCount++;
        if (idleCount === 1) idle1Resolve();
        if (idleCount === 2) idle2Resolve();
      }
    },
    fetchImpl: async () => {
      turn++;
      if (turn === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              finish_reason: "tool_calls",
              message: {
                content: null,
                tool_calls: [{
                  id: "tc_prog",
                  type: "function",
                  function: { name: "update_setup_progress", arguments: JSON.stringify({ percent: 88, label: "正在接入本机…" }) },
                }],
              },
            }],
          }),
        };
      }
      if (turn === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              finish_reason: "tool_calls",
              message: {
                content: null,
                tool_calls: [{
                  id: "tc_conn",
                  type: "function",
                  function: {
                    name: "connect_client_and_sync",
                    arguments: JSON.stringify({ url: "https://203.0.113.10", deviceCode: "DEV-1", clientCode: "MOB-1" }),
                  },
                }],
              },
            }],
          }),
        };
      }
      if (turn === 3) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ finish_reason: "stop", message: { content: "已经连上服务器！请选择迁移策略。" } }] }),
        };
      }
      if (turn === 4) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              finish_reason: "tool_calls",
              message: {
                content: null,
                tool_calls: [{
                  id: "tc_res",
                  type: "function",
                  function: { name: "resolve_pending_migration", arguments: JSON.stringify({ strategy: "server_only" }) },
                }],
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ finish_reason: "stop", message: { content: "已按「保留服务器」完成处理！" } }] }),
      };
    },
  });

  const { sessionId } = await mgr.start({ mode: "install-remote", lang: "zh", engine: "api" });
  await idle1;

  // Turn 1: Progress reached 100% done, connected_card emitted immediately, AND migration_conflict_card emitted with alreadyConnected=true
  assert.ok(events.some((e) => e.type === "progress" && e.percent === 100 && e.status === "done"), "Progress must reach 100% done immediately once connected");
  const connCard = events.find((e) => e.type === "connected_card");
  assert.ok(connCard, "connected_card must be emitted immediately so Finish & Continue + mobile QR appear");
  assert.equal(connCard.clientCode, "MOB-1");
  const migCard = events.find((e) => e.type === "migration_conflict_card");
  assert.ok(migCard && migCard.alreadyConnected === true && migCard.pendingJoinId === "mig_cf_agent_1");

  // Turn 2: User picks option 1 in chat -> agent invokes resolve_pending_migration cleanly
  await mgr.send({ sessionId, text: "1直接用服务器的，我这台是新机器" });
  await idle2;
  await mgr.close({ sessionId });

  assert.equal(resolveCalls.length, 1);
  assert.equal(resolveCalls[0].plan.strategy, "server_only");
  assert.ok(events.some((e) => e.type === "tool_done" && e.tool === "resolve_pending_migration" && e.ok === true));
});

test("fresh Desktop auto-adopts offline Hub ssh-relay devices matching local ~/.ssh/config while ignoring online, unknown, and revoked entries", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-mig-adopt-relay-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const homeDir = path.join(tmpDir, "home");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  // Configure local ~/.ssh/config with synthetic non-routable aliases (never touch any real host in OS ~/.ssh/config).
  fs.writeFileSync(
    path.join(homeDir, ".ssh", "config"),
    [
      "Host aa-test-relay-box.invalid",
      "  HostName 127.0.0.1",
      "  User devuser",
      "  Port 36000",
      "",
      "Host aa-test-online-box.invalid",
      "  HostName 127.0.0.1",
      "  User alice",
      "  Port 22",
      "",
    ].join("\n"),
    "utf8",
  );

  const remoteSrv = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/join" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ role: "device", deviceId: "dev_new_mac", deviceToken: "devtok_newmac_123456", clientToken: "clitok_newmac_123456" }));
      return;
    }
    if (req.url === "/api/v1/devices") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        devices: [
          {
            id: "dev_old_relay",
            name: "aa-test-relay-box",
            online: false,
            revoked: false,
            agents: [
              { id: "claude", kind: "cli", name: "Claude Code" },
              { id: "codex", kind: "cli", name: "Codex" },
              { id: "cursor", kind: "cli", name: "Cursor Agent" },
            ],
            meta: {
              transport: "ssh-relay",
              sshHost: "aa-test-relay-box.invalid",
              sshUser: "devuser",
              remoteHostname: "test-host-1",
              remoteHome: "/home/devuser",
            },
          },
          {
            id: "dev_online_other",
            name: "aa-test-online-box",
            online: true,
            revoked: false,
            agents: [{ id: "claude", kind: "cli" }],
            meta: { transport: "ssh-relay", sshHost: "aa-test-online-box.invalid", sshUser: "alice" },
          },
          {
            id: "dev_unknown_host",
            name: "unknown-box",
            online: false,
            revoked: false,
            agents: [{ id: "claude", kind: "cli" }],
            meta: { transport: "ssh-relay", sshHost: "unknown-box.invalid", sshUser: "bob" },
          },
          {
            id: "dev_revoked_relay",
            name: "revoked-relay",
            online: false,
            revoked: true,
            agents: [{ id: "claude", kind: "cli" }],
            meta: { transport: "ssh-relay", sshHost: "aa-test-relay-box.invalid", sshUser: "other" },
          },
        ],
      }));
      return;
    }
    if (req.url === "/api/v1/server/chief-model") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ configured: true, primaryModel: "claude-sonnet-4" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => remoteSrv.listen(0, "127.0.0.1", r));
  const remoteBase = `http://127.0.0.1:${remoteSrv.address().port}`;
  let rt = null;
  t.after(async () => {
    if (rt) await rt.shutdown();
    remoteSrv.closeAllConnections?.();
    await new Promise((r) => remoteSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const fakeManager = {
    storage: { resolve: () => ({ home: { path: path.join(tmpDir, "home-aa") }, vault: { path: vaultDir }, workspace: { path: tmpDir } }) },
    adoptDevice: async () => {},
    start: async () => {},
    stop: async () => {},
    status: () => ({ state: "online" }),
    prepareVaultForHubSwitch: () => ({ switched: true }),
    replayMcpSync: async () => {},
  };

  rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, homeDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => fakeManager,
    hasManager: () => true,
  });

  await rt.joinRemote({ url: remoteBase, code: "ADPT-1234", allowInsecureHttp: true });

  const relaysFile = path.join(userDataDir, "ssh-relays", "ssh-relays.json");
  assert.ok(fs.existsSync(relaysFile), "ssh-relays.json must be created with adopted offline Hub relay");
  const saved = JSON.parse(fs.readFileSync(relaysFile, "utf8"));
  assert.equal(saved.relays.length, 1, `expected exactly 1 adopted relay, got: ${JSON.stringify(saved.relays)}`);
  const adopted = saved.relays[0];
  assert.equal(adopted.host, "aa-test-relay-box.invalid");
  assert.equal(adopted.displayName, "aa-test-relay-box");
  assert.equal(adopted.user, "devuser");
  assert.equal(adopted.port, 36000);
  assert.equal(adopted.autoConnect, true);
  assert.deepEqual(adopted.agents, ["claude", "codex", "cursor"]);
});
