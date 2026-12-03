"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createBootstrapAgentManager } = require("../src/bootstrap-agent.cjs");

test("BootstrapAgent: keeps SSH password out of LLM payloads, enforces install confirmation, and auto-connects + syncs Chief", async () => {
  const SECRET_PASS = "TopSecretVpsPass#2026!";
  const llmRequests = [];
  const events = [];
  const calls = [];

  const mockSetup = {
    getModelConfigInternal: () => ({
      protocol: "openai",
      url: "https://mock-llm.local/v1",
      key: "sk-test-1234567890",
      model: "deepseek-chat",
    }),
    status: async () => ({
      mode: undefined,
      sshHosts: [{ alias: "hk-vps", hostName: "203.0.113.10", user: "root", port: 22, source: "config" }],
      sshKeys: ["~/.ssh/id_ed25519"],
      model: { configured: true, model: "deepseek-chat" },
    }),
    probeServer: async (input) => {
      calls.push({ op: "probeServer", passwordReceived: input.password === SECRET_PASS, host: input.host });
      return {
        ok: true,
        target: `${input.user}@${input.host}`,
        system: { distro: "Ubuntu 24.04", arch: "x86_64", memMb: 2048, diskFreeMb: 24000 },
        blockers: [],
        warnings: [],
      };
    },
    provisionServer: async (input) => {
      calls.push({ op: "provisionServer", confirmed: input.confirmed, passwordReceived: input.password === SECRET_PASS });
      return {
        ok: true,
        url: "https://203.0.113.10",
        deviceCode: "DEV1-AAAA",
        clientCode: "MOB1-BBBB",
        deepLink: "anywhereai://connect?url=https%3A%2F%2F203.0.113.10&code=DEV1-AAAA",
        tlsMode: "ip-https",
        chiefInstalled: true,
        healthCheck: { reachable: true, remoteHealthy: true, checkedUrl: "https://203.0.113.10/healthz", latencyMs: 18 },
      };
    },
    joinRemote: async (input) => {
      calls.push({ op: "joinRemote", url: input.url, code: input.code });
      return { hub: { url: input.url, token: "tok_123" }, deviceId: "dev_99" };
    },
    syncModelToServer: async () => {
      calls.push({ op: "syncModelToServer" });
      return { synced: true };
    },
    startLocal: async () => ({ hub: { url: "http://127.0.0.1:8787", token: "local_tok" }, deviceId: "dev_local" }),
  };

  let turn = 0;
  const mockFetch = async (_url, opts) => {
    const bodyText = String(opts.body || "");
    llmRequests.push(bodyText);
    assert.ok(!bodyText.includes(SECRET_PASS), "SSH password must NEVER appear in LLM request body");

    turn++;
    const reply = (content, toolCall) => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content,
            ...(toolCall ? {
              tool_calls: [{
                id: `tc_${turn}`,
                type: "function",
                function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args || {}) },
              }],
            } : {}),
          },
        }],
      }),
    });

    if (turn === 1) return reply(null, { name: "scan_local_env", args: {} });
    if (turn === 2) return reply("请提供密码以探测服务器", { name: "request_secret_card", args: { hostLabel: "203.0.113.10", user: "root", fields: ["password"] } });
    if (turn === 3) {
      // Attempt install BEFORE confirmation -> must be rejected by confirmation gate!
      return reply(null, { name: "install_remote_server", args: { host: "203.0.113.10", user: "root", credentialRef: "cred_1" } });
    }
    if (turn === 4) {
      assert.ok(bodyText.includes("E_CONFIRMATION_REQUIRED"), "Must reject install without explicit confirmation");
      return reply(null, { name: "probe_server", args: { host: "203.0.113.10", user: "root", credentialRef: "cred_1" } });
    }
    if (turn === 5) {
      return reply("探测通过，请确认改动清单", { name: "request_install_confirm", args: { target: "root@203.0.113.10", tlsSummary: "自动公网 IP HTTPS", actions: ["安装 /opt/anywhereai", "启用 core + chief"] } });
    }
    if (turn === 6) {
      return reply(null, { name: "install_remote_server", args: { host: "203.0.113.10", user: "root", credentialRef: "cred_1" } });
    }
    if (turn === 7) {
      return reply(null, { name: "connect_client_and_sync", args: { url: "https://203.0.113.10", deviceCode: "DEV1-AAAA", clientCode: "MOB1-BBBB", tlsMode: "ip-https" } });
    }
    return reply("服务器已装好并自动连上本机，手机扫码即可使用！");
  };

  let manager;
  let connectedResolve;
  const connectedDone = new Promise((r) => { connectedResolve = r; });

  manager = createBootstrapAgentManager({
    setup: mockSetup,
    fetchImpl: mockFetch,
    emitEvent: (evt) => {
      events.push(evt);
      if (evt.type === "secret_card") {
        void manager.submitSecret({ sessionId: evt.sessionId, requestId: evt.requestId, secrets: { password: SECRET_PASS } });
      } else if (evt.type === "confirm_card") {
        void manager.submitConfirm({ sessionId: evt.sessionId, requestId: evt.requestId, approved: true });
      } else if (evt.type === "thinking" && evt.active === false) {
        connectedResolve();
      }
    },
  });

  const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "api" });
  await connectedDone;

  // Verify every single stage succeeded & secrets never leaked into events or LLM payloads.
  assert.ok(calls.some((c) => c.op === "probeServer" && c.passwordReceived === true));
  assert.ok(calls.some((c) => c.op === "provisionServer" && c.confirmed === true && c.passwordReceived === true));
  assert.ok(calls.some((c) => c.op === "joinRemote" && c.url === "https://203.0.113.10"));
  assert.ok(calls.some((c) => c.op === "syncModelToServer"));
  const connectedEvt = events.find((e) => e.type === "connected_card");
  assert.ok(connectedEvt && connectedEvt.chiefSynced === true && connectedEvt.clientCode === "MOB1-BBBB");
  assert.ok(!JSON.stringify(events).includes(SECRET_PASS), "Secret must never appear in UI events");

  await manager.close({ sessionId });
});

test("BootstrapAgent: supports local authenticated CLI engine without Model API key for local setup", async () => {
  const events = [];
  let doneResolve;
  const done = new Promise((r) => { doneResolve = r; });

  let cliCalls = 0;
  const manager = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => null,
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      startLocal: async () => ({ hub: { url: "http://127.0.0.1:8787", token: "tok" }, deviceId: "local-1" }),
    },
    runCliImpl: async (cliId) => {
      assert.equal(cliId, "claude");
      cliCalls++;
      if (cliCalls === 1) return JSON.stringify({ reply: "正在为你启动本地一体版…", tool_call: { name: "setup_local_server", args: {} } });
      return JSON.stringify({ reply: "本地版已就绪！", tool_call: null });
    },
    emitEvent: (evt) => {
      events.push(evt);
      if (evt.type === "thinking" && evt.active === false) doneResolve();
    },
  });

  const { sessionId } = await manager.start({ mode: "setup-local", lang: "zh", engine: "cli", cliId: "claude" });
  await done;
  assert.ok(events.some((e) => e.type === "connected_card" && e.mode === "local"));
  await manager.close({ sessionId });
});

test("BootstrapAgent: propagates container supervisor & intranet notices onto connected_card automatically", async () => {
  const events = [];
  let doneResolve;
  const done = new Promise((r) => { doneResolve = r; });

  let step = 0;
  let manager;
  manager = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => null,
      status: async () => ({ mode: undefined, sshHosts: [{ alias: "corp-box", hostName: "10.20.30.40", user: "devuser", port: 22, source: "config" }], sshKeys: [] }),
      probeServer: async () => ({
        ok: true,
        target: "corp-box",
        system: { distro: "Linux", arch: "x86_64", hasSystemd: false, serviceManager: "supervisor", containerType: "docker", isContainer: true },
        network: { isIntranet: true, recommendedAccessMode: "intranet-http", listenPort: 8787 },
        blockers: [],
        warnings: ["W_NO_SYSTEMD_CONTAINER", "W_INTRANET_HOST"],
      }),
      provisionServer: async () => ({
        ok: true,
        url: "http://10.20.30.40:8787",
        deviceCode: "DEV-INT-1",
        clientCode: "CLI-INT-2",
        tlsMode: "intranet-http",
        serviceManager: "supervisor",
        containerType: "docker",
        isIntranet: true,
        listenHost: "0.0.0.0",
        listenPort: 8787,
        manageCommand: "/opt/anywhereai/bin/anywhereai-ctl status",
        logPath: "/var/log/anywhereai/core.log",
        notices: ["container_supervisor_mode", "intranet_direct_http_mode"],
        healthCheck: { reachable: true, remoteHealthy: true, checkedUrl: "http://10.20.30.40:8787/healthz", latencyMs: 5 },
      }),
      joinRemote: async (input) => {
        assert.equal(input.allowInsecureHttp, true);
        return { hub: { url: input.url, token: "tok_intranet" }, deviceId: "dev_int_1" };
      },
      syncModelToServer: async () => ({ synced: false }),
    },
    runCliImpl: async () => {
      step++;
      if (step === 1) return JSON.stringify({ tool_call: { name: "probe_server", args: { authMode: "alias", sshAlias: "corp-box" } } });
      if (step === 2) return JSON.stringify({ tool_call: { name: "request_install_confirm", args: { target: "corp-box", tlsSummary: "内网直连 HTTP", actions: ["轻量守护托管", "监听 0.0.0.0:8787"] } } });
      if (step === 3) return JSON.stringify({ tool_call: { name: "install_remote_server", args: { authMode: "alias", sshAlias: "corp-box" } } });
      if (step === 4) return JSON.stringify({ tool_call: { name: "connect_client_and_sync", args: { url: "http://10.20.30.40:8787", deviceCode: "DEV-INT-1", clientCode: "CLI-INT-2", tlsMode: "intranet-http", allowInsecureHttp: true } } });
      return JSON.stringify({ reply: "已在容器内网直连模式下完成安装并接入。", tool_call: null });
    },
    emitEvent: (evt) => {
      events.push(evt);
      if (evt.type === "confirm_card") {
        void manager.submitConfirm({ sessionId: evt.sessionId, requestId: evt.requestId, approved: true });
      } else if (evt.type === "thinking" && evt.active === false) {
        doneResolve();
      }
    },
  });

  const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "cli", cliId: "claude" });
  await done;
  const connected = events.find((e) => e.type === "connected_card");
  assert.ok(connected, "Expected connected_card event");
  assert.equal(connected.serviceManager, "supervisor");
  assert.equal(connected.containerType, "docker");
  assert.equal(connected.isIntranet, true);
  assert.equal(connected.manageCommand, "/opt/anywhereai/bin/anywhereai-ctl status");
  assert.deepEqual(connected.notices, ["container_supervisor_mode", "intranet_direct_http_mode"]);
  await manager.close({ sessionId });
});

test("BootstrapAgent: supports direct personal server info (empty sshHosts), runs diagnose_server and mint_server_code", async () => {
  const SECRET_PASS = "PersonalVpsPwd!88";
  const events = [];
  const calls = [];
  let doneResolve;
  const done = new Promise((r) => { doneResolve = r; });

  let step = 0;
  let manager;
  manager = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => null,
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      diagnoseServer: async (input) => {
        calls.push({ op: "diagnoseServer", host: input.host, passwordOk: input.password === SECRET_PASS });
        return {
          ok: true,
          installed: true,
          hasCodeCli: true,
          serviceManager: "systemd",
          services: { core: "active", chief: "active", caddy: "active" },
          localHealth: { ok: true, summary: '{"ok":true}' },
          config: { host: "127.0.0.1", port: 8787, publicUrl: "https://198.51.100.7" },
        };
      },
      mintServerCode: async (input) => {
        calls.push({ op: "mintServerCode", host: input.host, mode: input.mode, passwordOk: input.password === SECRET_PASS });
        return {
          ok: true,
          mode: "both",
          url: "https://198.51.100.7",
          deviceCode: "DEV-FRESH-1",
          clientCode: "MOB-FRESH-2",
          deepLink: "anywhereai://connect?url=https%3A%2F%2F198.51.100.7&code=DEV-FRESH-1",
        };
      },
      joinRemote: async (input) => {
        calls.push({ op: "joinRemote", url: input.url, code: input.code });
        return { hub: { url: input.url, token: "tok_fresh" }, deviceId: "dev_fresh" };
      },
      syncModelToServer: async () => ({ synced: true }),
    },
    runCliImpl: async (_cliId, prompt) => {
      assert.ok(!prompt.includes(SECRET_PASS), "Password must never enter CLI prompt");
      step++;
      if (step === 1) return JSON.stringify({ tool_call: { name: "scan_local_env", args: {} } });
      if (step === 2) return JSON.stringify({ reply: "收到你的服务器 IP，请通过安全卡片输入密码。", tool_call: { name: "request_secret_card", args: { hostLabel: "198.51.100.7", user: "root", fields: ["password"] } } });
      if (step === 3) return JSON.stringify({ tool_call: { name: "diagnose_server", args: { host: "198.51.100.7", user: "root", credentialRef: "cred_1" } } });
      if (step === 4) return JSON.stringify({ tool_call: { name: "mint_server_code", args: { host: "198.51.100.7", user: "root", credentialRef: "cred_1", mode: "both" } } });
      if (step === 5) return JSON.stringify({ tool_call: { name: "connect_client_and_sync", args: { url: "https://198.51.100.7", deviceCode: "DEV-FRESH-1", clientCode: "MOB-FRESH-2" } } });
      return JSON.stringify({ reply: "已诊断服务器健康并直接签发新连接码连上本机！", tool_call: null });
    },
    emitEvent: (evt) => {
      events.push(evt);
      if (evt.type === "secret_card") {
        void manager.submitSecret({ sessionId: evt.sessionId, requestId: evt.requestId, secrets: { password: SECRET_PASS } });
      } else if (evt.type === "thinking" && evt.active === false) {
        doneResolve();
      }
    },
  });

  const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "cli", cliId: "claude" });
  await done;
  assert.ok(calls.some((c) => c.op === "diagnoseServer" && c.host === "198.51.100.7" && c.passwordOk));
  assert.ok(calls.some((c) => c.op === "mintServerCode" && c.host === "198.51.100.7" && c.passwordOk));
  assert.ok(calls.some((c) => c.op === "joinRemote" && c.code === "DEV-FRESH-1"));
  assert.ok(!JSON.stringify(events).includes(SECRET_PASS));
  await manager.close({ sessionId });
});
