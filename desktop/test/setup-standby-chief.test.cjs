"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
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

function makeFakeApp(userDataDir, homeDir) {
  return {
    getPath: (key) => (key === "userData" ? userDataDir : homeDir),
    getVersion: () => "0.1.0-test",
    isPackaged: false,
  };
}

function makeFakeManager(initialState = "stopped") {
  let state = initialState;
  return {
    status: () => ({ state }),
    stop: async () => { state = "stopped"; },
    start: async () => { state = "online"; },
    resetDiscoveryAgent: () => {},
  };
}

test("Local Edition without Model API activates standby Chief (Anywhere) with awaitingModel capability and gateway/model prompt", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-standby-chief-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(
      JSON.stringify({
        mode: "local",
        target: "http://127.0.0.1:43123",
        adminToken: "aa-admin-local-test-token",
        clientToken: "aat_local_client_token_123456",
        device: { deviceId: "dev_local_1", deviceToken: "aat_dev_local_1", hubUrl: "ws://127.0.0.1:43123/api/v1/link" },
        agentIds: [],
      }),
      "utf8",
    ),
  );

  const mgr = makeFakeManager("stopped");
  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => mgr,
  });

  t.after(async () => {
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await rt.restoreAdapters();
  const agents = rt.configuredAgents();
  assert.equal(agents.length, 1, "local mode without Model API must still register standby Chief");
  const chief = agents[0];
  assert.equal(chief.id, "dsh");
  assert.equal(chief.name, "Anywhere");
  assert.equal(chief.kind, "super");
  assert.equal(chief.eagerResume, false);

  // Device-level dsh-host capabilities stay disabled until real DSH boots with a Model API.
  assert.deepEqual(rt.capabilities(), []);

  // Adapter declares ready + awaitingModel=true, empty catalog, and does not spawn host.mjs.
  const det = await chief.adapter.detect();
  assert.deepEqual(det, { found: true, signedIn: "yes" });
  const caps = chief.adapter.capabilities();
  assert.equal(caps.awaitingModel, true);
  assert.equal(caps.queue?.unifiedWakes, false);
  const cat = await chief.adapter.catalog();
  assert.deepEqual(cat.models, []);
  assert.equal(cat.canSwitch, false);

  // Opening a session succeeds immediately and sending a message replies with gateway & model setup guidance.
  const session = await chief.adapter.open({ sessionId: "ses_standby_test_1", cwd: fakeHome, mode: "write" });
  assert.equal(session.sessionId, "ses_standby_test_1");
  assert.equal(session.engineRef(), undefined);
  assert.equal(await session.whenEngineRef(), undefined);
  assert.equal(session.state(), "idle");

  const drafts = [];
  session.onEvent((d) => drafts.push(d));
  await session.prompt("in_1", "你好");

  assert.deepEqual(
    drafts.map((d) => d.kind),
    ["user_message", "turn_started", "text_delta", "turn_ended"],
  );
  assert.equal(drafts[0].sessionId, "ses_standby_test_1");
  assert.match(drafts[2].text, /网关.*模型/);
  assert.deepEqual(drafts[3].outcome, { kind: "completed" });

  await session.close();
  assert.equal(session.state(), "closed");

  // Calling enableAgents([]) in local mode without Model API must keep standby Chief registered.
  await rt.enableAgents({ ids: [] });
  assert.equal(rt.configuredAgents().some((a) => a.id === "dsh" && a.kind === "super" && a.adapter.capabilities().awaitingModel === true), true);
});

test("Remote mode without Model API never registers local standby Chief", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-remote-no-standby-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: "https://hub.example.test",
        clientToken: "aat_remote_client_token_123456",
        device: { deviceId: "dev_remote_1", deviceToken: "aat_dev_remote_1", hubUrl: "wss://hub.example.test/api/v1/link" },
        agentIds: [],
      }),
      "utf8",
    ),
  );

  const mgr = makeFakeManager("stopped");
  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => mgr,
  });

  t.after(async () => {
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await rt.restoreAdapters();
  assert.deepEqual(rt.configuredAgents(), []);
});
