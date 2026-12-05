"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createBootstrapAgentManager, TOOL_SPECS } = require("../src/bootstrap-agent.cjs");
const { runSshCommand, uploadFileToServer } = require("../src/server-provisioner.cjs");

test("TOOL_SPECS exposes shell, SSH, SCP, and file tools without blocking secret/confirm card gates", () => {
  const names = TOOL_SPECS.map((t) => t.name);
  for (const required of [
    "scan_local_env",
    "run_local_shell",
    "run_ssh_command",
    "upload_file_to_server",
    "read_local_file",
    "write_local_file",
    "probe_server",
    "install_remote_server",
    "diagnose_server",
    "mint_server_code",
    "connect_client_and_sync",
    "setup_local_server",
    "update_setup_progress",
  ]) {
    assert.ok(names.includes(required), `Missing tool: ${required}`);
  }
  assert.ok(!names.includes("request_secret_card"), "request_secret_card must be removed");
  assert.ok(!names.includes("request_install_confirm"), "request_install_confirm must be removed");
});

test("BootstrapAgent: accepts conversational credentials directly (no popup cards), runs SSH/shell/file tools, installs and auto-connects + syncs Chief", async () => {
  const USER_PASS = "ChatSuppliedPass#2026!";
  const events = [];
  const calls = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bs-files-"));
  const testFile = path.join(tmpDir, "notes.txt");

  try {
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
      runSshCommand: async (input) => {
        calls.push({ op: "runSshCommand", host: input.host, passwordOk: input.password === USER_PASS, sudo: input.sudo, command: input.command });
        return { ok: true, exitCode: 0, target: `${input.user}@${input.host}`, stdout: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKey deploy@server\n", stderr: "", truncated: false };
      },
      uploadFileToServer: async (input) => {
        calls.push({ op: "uploadFileToServer", host: input.host, passwordOk: input.password === USER_PASS, localPath: input.localPath, remotePath: input.remotePath });
        return { ok: true, target: `${input.user}@${input.host}`, localPath: input.localPath, remotePath: input.remotePath, bytes: 42 };
      },
      probeServer: async (input) => {
        calls.push({ op: "probeServer", passwordOk: input.password === USER_PASS, host: input.host });
        return {
          ok: true,
          target: `${input.user}@${input.host}`,
          system: { distro: "Ubuntu 24.04", arch: "x86_64", memMb: 2048, diskFreeMb: 24000 },
          blockers: [],
          warnings: [],
        };
      },
      provisionServer: async (input) => {
        calls.push({ op: "provisionServer", confirmed: input.confirmed, passwordOk: input.password === USER_PASS });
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
      if (turn === 2) {
        assert.ok(bodyText.includes("Fanzy27/AnywhereAI"), "scan_local_env must expose real release repo");
        return reply(null, { name: "write_local_file", args: { path: testFile, content: "hello-setup", mode: "0600" } });
      }
      if (turn === 3) return reply(null, { name: "read_local_file", args: { path: testFile } });
      if (turn === 4) {
        assert.ok(bodyText.includes("hello-setup"), "read_local_file should return written file content");
        return reply(null, { name: "run_local_shell", args: { command: "echo local-ok" } });
      }
      if (turn === 5) return reply(null, { name: "run_ssh_command", args: { host: "203.0.113.10", user: "root", password: USER_PASS, sudo: true, command: "ssh-keygen -t ed25519 -N '' -f ~/.ssh/deploy && cat ~/.ssh/deploy.pub" } });
      if (turn === 6) return reply(null, { name: "upload_file_to_server", args: { host: "203.0.113.10", user: "root", password: USER_PASS, localPath: testFile, remotePath: "/tmp/notes.txt" } });
      if (turn === 7) return reply(null, { name: "probe_server", args: { host: "203.0.113.10", user: "root", password: USER_PASS } });
      if (turn === 8) return reply(null, { name: "install_remote_server", args: { host: "203.0.113.10", user: "root", password: USER_PASS } });
      if (turn === 9) return reply(null, { name: "connect_client_and_sync", args: { url: "https://203.0.113.10", deviceCode: "DEV1-AAAA", clientCode: "MOB1-BBBB", tlsMode: "ip-https" } });
      return reply("服务器已装好并自动连上本机，手机扫码即可使用！");
    };

    let doneResolve;
    const done = new Promise((r) => { doneResolve = r; });

    const manager = createBootstrapAgentManager({
      setup: mockSetup,
      fetchImpl: mockFetch,
      runLocalShellImpl: async ({ command }) => {
        calls.push({ op: "runLocalShell", command });
        return { ok: true, exitCode: 0, cwd: tmpDir, stdout: "local-ok\n", stderr: "", truncated: false };
      },
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "thinking" && evt.active === false) doneResolve();
      },
    });

    const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await done;

    assert.ok(!events.some((e) => e.type === "secret_card" || e.type === "confirm_card"), "Must never emit blocking popup cards");
    assert.ok(calls.some((c) => c.op === "runLocalShell" && c.command === "echo local-ok"));
    assert.ok(calls.some((c) => c.op === "runSshCommand" && c.passwordOk && c.sudo === true));
    assert.ok(calls.some((c) => c.op === "uploadFileToServer" && c.passwordOk && c.remotePath === "/tmp/notes.txt"));
    assert.ok(calls.some((c) => c.op === "probeServer" && c.passwordOk));
    assert.ok(calls.some((c) => c.op === "provisionServer" && c.confirmed === true && c.passwordOk));
    assert.ok(calls.some((c) => c.op === "joinRemote" && c.url === "https://203.0.113.10"));
    assert.ok(calls.some((c) => c.op === "syncModelToServer"));
    const connectedEvt = events.find((e) => e.type === "connected_card");
    assert.ok(connectedEvt && connectedEvt.chiefSynced === true && connectedEvt.clientCode === "MOB1-BBBB");
    // Tool events must never leak the password string
    const toolEvents = events.filter((e) => e.type === "tool_start" || e.type === "tool_done");
    assert.ok(!JSON.stringify(toolEvents).includes(USER_PASS), "Tool pills must never display passwords");

    await manager.close({ sessionId });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
      if (cliCalls === 1) return JSON.stringify({ reply: "正在为你启动本地独立版…", tool_call: { name: "setup_local_server", args: {} } });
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
  const manager = createBootstrapAgentManager({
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
      if (step === 2) return JSON.stringify({ tool_call: { name: "install_remote_server", args: { authMode: "alias", sshAlias: "corp-box" } } });
      if (step === 3) return JSON.stringify({ tool_call: { name: "connect_client_and_sync", args: { url: "http://10.20.30.40:8787", deviceCode: "DEV-INT-1", clientCode: "CLI-INT-2", tlsMode: "intranet-http", allowInsecureHttp: true } } });
      return JSON.stringify({ reply: "已在容器内网直连模式下完成安装并接入。", tool_call: null });
    },
    emitEvent: (evt) => {
      events.push(evt);
      if (evt.type === "thinking" && evt.active === false) doneResolve();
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

test("BootstrapAgent: supports direct personal server info, diagnose_server, mint_server_code, and connectRemote via clientToken", async () => {
  const USER_PASS = "PersonalVpsPwd!88";
  const events = [];
  const calls = [];
  let doneResolve;
  const done = new Promise((r) => { doneResolve = r; });

  let step = 0;
  const manager = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => null,
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      diagnoseServer: async (input) => {
        calls.push({ op: "diagnoseServer", host: input.host, passwordOk: input.password === USER_PASS });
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
        calls.push({ op: "mintServerCode", host: input.host, mode: input.mode, passwordOk: input.password === USER_PASS });
        return {
          ok: true,
          mode: "token",
          url: "https://198.51.100.7",
          clientToken: "tok_direct_123",
        };
      },
      connectRemote: async (input) => {
        calls.push({ op: "connectRemote", url: input.url, clientToken: input.clientToken });
        return { hub: { url: input.url, token: input.clientToken }, deviceId: "dev_tok" };
      },
      syncModelToServer: async () => ({ synced: true }),
    },
    runCliImpl: async () => {
      step++;
      if (step === 1) return JSON.stringify({ tool_call: { name: "scan_local_env", args: {} } });
      if (step === 2) return JSON.stringify({ tool_call: { name: "diagnose_server", args: { host: "198.51.100.7", user: "root", password: USER_PASS } } });
      if (step === 3) return JSON.stringify({ tool_call: { name: "mint_server_code", args: { host: "198.51.100.7", user: "root", password: USER_PASS, mode: "token" } } });
      if (step === 4) return JSON.stringify({ tool_call: { name: "connect_client_and_sync", args: { url: "https://198.51.100.7", clientToken: "tok_direct_123" } } });
      return JSON.stringify({ reply: "已诊断服务器健康并直接用令牌连上本机！", tool_call: null });
    },
    emitEvent: (evt) => {
      events.push(evt);
      if (evt.type === "thinking" && evt.active === false) doneResolve();
    },
  });

  const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "cli", cliId: "claude" });
  await done;
  assert.ok(calls.some((c) => c.op === "diagnoseServer" && c.host === "198.51.100.7" && c.passwordOk));
  assert.ok(calls.some((c) => c.op === "mintServerCode" && c.host === "198.51.100.7" && c.passwordOk));
  assert.ok(calls.some((c) => c.op === "connectRemote" && c.clientToken === "tok_direct_123"));
  await manager.close({ sessionId });
});

test("server-provisioner: runSshCommand & uploadFileToServer execute with password askpass, sudo -S, scp -P, and default ssh-agent auth", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ssh-tool-"));
  const fakeSsh = path.join(tmpDir, "fake-ssh.sh");
  const fakeScp = path.join(tmpDir, "fake-scp.sh");
  const fakeKeyscan = path.join(tmpDir, "fake-keyscan.sh");
  const sampleFile = path.join(tmpDir, "bundle.tgz");
  fs.writeFileSync(sampleFile, "fake-tarball-payload");

  fs.writeFileSync(fakeKeyscan, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(
    fakeSsh,
    [
      "#!/bin/sh",
      'echo "ARGS:$*"',
      'echo "ASKPASS_SET:$([ -n "$SSH_ASKPASS" ] && echo yes || echo no)"',
      'if [ -n "$SSH_ASKPASS" ]; then echo "ASKPASS_OUT:$("$SSH_ASKPASS")"; fi',
      'if [ ! -t 0 ]; then read line || true; echo "STDIN:$line"; fi',
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  fs.writeFileSync(
    fakeScp,
    [
      "#!/bin/sh",
      'echo "SCP_ARGS:$*"',
      'echo "ASKPASS_SET:$([ -n "$SSH_ASKPASS" ] && echo yes || echo no)"',
    ].join("\n") + "\n",
    { mode: 0o755 },
  );

  try {
    // 1) Password + sudo + custom port
    const sshRes = await runSshCommand(
      { host: "198.51.100.9", user: "ubuntu", port: 2222, password: "MyPassword!99", sudo: true, command: "nginx -t" },
      { homeDir: tmpDir, sshBin: fakeSsh, keyscanBin: fakeKeyscan },
    );
    assert.equal(sshRes.ok, true);
    assert.equal(sshRes.exitCode, 0);
    assert.ok(sshRes.stdout.includes("-p 2222"));
    assert.ok(sshRes.stdout.includes("ASKPASS_SET:yes"));
    assert.ok(sshRes.stdout.includes("sudo -S -p '' sh -c"));
    // Password itself is scrubbed in returned stdout
    assert.ok(!sshRes.stdout.includes("MyPassword!99"));

    // 2) Default ssh-agent mode (no password/keyPath/alias)
    const agentRes = await runSshCommand(
      { host: "198.51.100.9", user: "root", command: "uname -a" },
      { homeDir: tmpDir, sshBin: fakeSsh, keyscanBin: fakeKeyscan },
    );
    assert.equal(agentRes.ok, true);
    assert.ok(agentRes.stdout.includes("BatchMode=yes"));

    // 3) SCP upload translates -p -> -P and preserves askpass
    const upRes = await uploadFileToServer(
      { host: "198.51.100.9", user: "ubuntu", port: 2222, password: "MyPassword!99", localPath: sampleFile, remotePath: "/tmp/bundle.tgz" },
      { homeDir: tmpDir, scpBin: fakeScp, keyscanBin: fakeKeyscan },
    );
    assert.equal(upRes.ok, true);
    assert.equal(upRes.bytes, Buffer.byteLength("fake-tarball-payload"));
    assert.equal(upRes.remotePath, "/tmp/bundle.tgz");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BootstrapAgent: update_setup_progress adjusts progress across fallback install paths and auto-completes on connect", async () => {
  const SECRET_PASS = "FallbackPwd!2026";
  const events = [];
  let doneResolve;
  const done = new Promise((r) => { doneResolve = r; });

  let step = 0;
  const manager = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => ({
        protocol: "openai",
        url: "https://mock-llm.local/v1",
        key: "sk-test",
        model: "deepseek-chat",
      }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: true, model: "deepseek-chat" } }),
      provisionServer: async (_input, opts = {}) => {
        opts.onProgress?.({ phase: "download", step: 2, totalSteps: 5, percent: 25, messageKey: "setup.agentSetup.progressDownload", logLine: "curl 404" });
        const err = new Error("E_INSTALL_DOWNLOAD");
        err.code = "E_INSTALL_DOWNLOAD";
        err.phase = "download";
        throw err;
      },
      uploadFileToServer: async () => ({ ok: true, target: "root@198.51.100.12", localPath: "/tmp/b.tgz", remotePath: "/tmp/b.tgz", bytes: 128 }),
      runSshCommand: async () => ({ ok: true, exitCode: 0, target: "root@198.51.100.12", stdout: "installed ok", stderr: "", truncated: false }),
      joinRemote: async (input) => ({ hub: { url: input.url, token: "tok_fallback" }, deviceId: "dev_fb" }),
      syncModelToServer: async () => ({ synced: true }),
    },
    fetchImpl: async (_url, opts) => {
      const bodyText = String(opts.body || "");
      step++;
      const reply = (content, toolCall) => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content,
              ...(toolCall ? {
                tool_calls: [{
                  id: `tc_p_${step}`,
                  type: "function",
                  function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args || {}) },
                }],
              } : {}),
            },
          }],
        }),
      });
      if (step === 1) return reply(null, { name: "install_remote_server", args: { host: "198.51.100.12", user: "root", password: SECRET_PASS } });
      if (step === 2) {
        assert.ok(bodyText.includes("update_setup_progress"), "Failed install_remote_server should hint agent to update progress bar");
        return reply(null, { name: "update_setup_progress", args: { percent: 45, phase: "download", label: `正在通过离线包上传到服务器 (${SECRET_PASS})` } });
      }
      if (step === 3) return reply(null, { name: "upload_file_to_server", args: { host: "198.51.100.12", user: "root", password: SECRET_PASS, localPath: "/tmp/b.tgz", remotePath: "/tmp/b.tgz" } });
      if (step === 4) return reply(null, { name: "update_setup_progress", args: { percent: 80, phase: "install", label: "正在离线安装服务端并校验端口…", logLine: "running bash /tmp/install-server.sh" } });
      if (step === 5) return reply(null, { name: "run_ssh_command", args: { host: "198.51.100.12", user: "root", password: SECRET_PASS, command: "bash /tmp/install-server.sh --bundle /tmp/b.tgz" } });
      // Intentionally skip calling update_setup_progress(100) before connect_client_and_sync to test automatic 100% completion
      if (step === 6) return reply(null, { name: "connect_client_and_sync", args: { url: "https://198.51.100.12", deviceCode: "DEV-OK-1", clientCode: "MOB-OK-2" } });
      if (step === 7) return reply(null, { name: "update_setup_progress", args: { clear: true } });
      return reply("已改用离线包完成安装并自动连上本机！");
    },
    emitEvent: (evt) => {
      events.push(evt);
      if (evt.type === "thinking" && evt.active === false) doneResolve();
    },
  });

  const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "api" });
  await done;

  const progressEvents = events.filter((e) => e.type === "progress");
  assert.ok(progressEvents.some((e) => e.percent === 10 && e.status === "running"), "Should start at 10%");
  assert.ok(progressEvents.some((e) => e.percent === 25 && e.status === "running"), "Should stream provision progress");
  assert.ok(progressEvents.some((e) => e.percent === 25 && e.status === "error" && e.messageKey === "setupAgent.progressPaused"), "Should mark progress error/paused on install failure");
  const custom45 = progressEvents.find((e) => e.percent === 45 && e.status === "running");
  assert.ok(custom45, "Agent update_setup_progress(45%) should emit progress event");
  assert.equal(custom45.resetLogs, true, "Recovering from error should reset stale logs");
  assert.ok(!custom45.label.includes(SECRET_PASS), "Progress label must scrub secrets");
  assert.ok(progressEvents.some((e) => e.percent === 80 && e.logLine === "running bash /tmp/install-server.sh"));
  assert.ok(progressEvents.some((e) => e.percent === 100 && e.status === "done"), "connect_client_and_sync must auto-complete progress bar to 100%");
  assert.ok(progressEvents.some((e) => e.clear === true), "update_setup_progress(clear: true) must emit clear event");
  // update_setup_progress should not spam tool_start/tool_done pills
  assert.ok(!events.some((e) => (e.type === "tool_start" || e.type === "tool_done") && e.tool === "update_setup_progress"));

  await manager.close({ sessionId });
});

test("BootstrapAgent: stop() interrupts in-flight tool immediately, repairs OpenAI/Anthropic history, and allows follow-up send()", async () => {
  for (const protocol of ["openai", "anthropic"]) {
    const events = [];
    const seenBodies = [];
    let toolStartedResolve;
    const toolStarted = new Promise((r) => { toolStartedResolve = r; });
    let sshSignalAborted = false;
    let secondToolRan = false;
    let turnCount = 0;
    let secondTurnDoneResolve;
    const secondTurnDone = new Promise((r) => { secondTurnDoneResolve = r; });

    const manager = createBootstrapAgentManager({
      setup: {
        getModelConfigInternal: () => ({
          protocol,
          url: "https://mock-llm.local/v1",
          key: "sk-test",
          model: protocol === "anthropic" ? "claude-sonnet-4-5" : "deepseek-chat",
        }),
        status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
        runSshCommand: async (_input, opts = {}) => {
          toolStartedResolve();
          return await new Promise((_resolve, reject) => {
            opts.signal?.addEventListener("abort", () => {
              sshSignalAborted = true;
              const e = new Error("E_ABORTED");
              e.code = "E_ABORTED";
              reject(e);
            }, { once: true });
          });
        },
        probeServer: async () => {
          secondToolRan = true;
          return { ok: true, system: { distro: "Ubuntu", arch: "x86_64" } };
        },
      },
      fetchImpl: async (_url, opts) => {
        const parsed = JSON.parse(String(opts.body || "{}"));
        seenBodies.push(parsed);
        turnCount++;
        if (protocol === "anthropic") {
          if (turnCount === 1) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                content: [
                  { type: "tool_use", id: "tu_1", name: "run_ssh_command", input: { host: "198.51.100.20", user: "root", command: "sleep 60" } },
                  { type: "tool_use", id: "tu_2", name: "probe_server", input: { host: "198.51.100.20", user: "root" } },
                ],
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              content: [{ type: "text", text: "好的，已按新端口继续！" }],
            }),
          };
        }
        if (turnCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{
                message: {
                  content: null,
                  tool_calls: [
                    { id: "tc_1", type: "function", function: { name: "run_ssh_command", arguments: JSON.stringify({ host: "198.51.100.20", user: "root", command: "sleep 60" }) } },
                    { id: "tc_2", type: "function", function: { name: "probe_server", arguments: JSON.stringify({ host: "198.51.100.20", user: "root" }) } },
                  ],
                },
              }],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: "好的，已按新端口继续！" } }],
          }),
        };
      },
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "thinking" && evt.active === false && turnCount >= 2) {
          secondTurnDoneResolve();
        }
      },
    });

    const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await toolStarted;

    const stopRes = await manager.stop({ sessionId });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stopped, true);
    assert.equal(sshSignalAborted, true, `${protocol}: underlying SSH signal must be aborted`);
    assert.equal(secondToolRan, false, `${protocol}: subsequent queued tool call must not execute after abort`);
    assert.ok(events.some((e) => e.type === "tool_done" && e.tool === "run_ssh_command" && e.aborted === true && e.error === "E_ABORTED"));
    assert.ok(events.some((e) => e.type === "aborted"));
    assert.ok(!events.some((e) => e.type === "error"), `${protocol}: user abort must not emit scary error event`);

    // Immediately send a follow-up message on the same session and verify message history is strictly valid
    await manager.send({ sessionId, text: "换端口 9000 重来" });
    await secondTurnDone;

    assert.equal(seenBodies.length, 2);
    const followMsgs = seenBodies[1].messages;
    if (protocol === "anthropic") {
      const toolResultMsg = followMsgs.find((m) => m.role === "user" && Array.isArray(m.content));
      assert.ok(toolResultMsg, "Anthropic history must include tool_result user message");
      const ids = toolResultMsg.content.map((b) => b.tool_use_id);
      assert.deepEqual(ids, ["tu_1", "tu_2"], "Every tool_use id must have a matching tool_result after abort");
      assert.equal(followMsgs[followMsgs.length - 2].role, "assistant", "Must alternate assistant note before new user msg");
      assert.equal(followMsgs[followMsgs.length - 1].content, "换端口 9000 重来");
    } else {
      const toolMsgs = followMsgs.filter((m) => m.role === "tool");
      assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["tc_1", "tc_2"], "Every OpenAI tool_call_id must have a matching tool response after abort");
      assert.equal(followMsgs[followMsgs.length - 2].role, "assistant");
      assert.equal(followMsgs[followMsgs.length - 1].content, "换端口 9000 重来");
    }

    await manager.close({ sessionId });
  }
});

test("BootstrapAgent & server-provisioner: abort kills real local shell and SSH child processes quickly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-abort-proc-"));
  const slowSsh = path.join(tmpDir, "slow-ssh.sh");
  const fakeKeyscan = path.join(tmpDir, "fake-keyscan.sh");
  fs.writeFileSync(fakeKeyscan, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(slowSsh, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });

  try {
    // 1) Aborting runSshCommand kills real child process immediately
    const ac = new AbortController();
    const t0 = Date.now();
    const sshPromise = runSshCommand(
      { host: "198.51.100.30", user: "root", command: "sleep 30" },
      { homeDir: tmpDir, sshBin: slowSsh, keyscanBin: fakeKeyscan, signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 120);
    await assert.rejects(sshPromise, (err) => err?.code === "E_ABORTED");
    assert.ok(Date.now() - t0 < 3000, "Aborted SSH child process must terminate quickly");

    // 2) Aborting BootstrapAgent during real defaultRunLocalShell kills shell child tree immediately
    const events = [];
    let shellStartedResolve;
    const shellStarted = new Promise((r) => { shellStartedResolve = r; });
    const manager = createBootstrapAgentManager({
      setup: {
        getModelConfigInternal: () => ({
          protocol: "openai",
          url: "https://mock-llm.local/v1",
          key: "sk-test",
          model: "deepseek-chat",
        }),
        status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: null,
              tool_calls: [{
                id: "tc_shell_1",
                type: "function",
                function: { name: "run_local_shell", arguments: JSON.stringify({ command: "sleep 30" }) },
              }],
            },
          }],
        }),
      }),
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "tool_start" && evt.tool === "run_local_shell") {
          shellStartedResolve();
        }
      },
    });

    const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await shellStarted;
    await new Promise((r) => setTimeout(r, 120));
    const t1 = Date.now();
    await manager.stop({ sessionId });
    assert.ok(Date.now() - t1 < 3000, "stop() must kill real local shell command quickly");
    assert.ok(events.some((e) => e.type === "aborted"));
    await manager.close({ sessionId });

    // 3) Aborting during in-flight LLM fetch and closing modal aborts fetch signal cleanly
    let fetchSignalAborted = false;
    let fetchStartedResolve;
    const fetchStarted = new Promise((r) => { fetchStartedResolve = r; });
    const closeEvents = [];
    const manager2 = createBootstrapAgentManager({
      setup: {
        getModelConfigInternal: () => ({
          protocol: "openai",
          url: "https://mock-llm.local/v1",
          key: "sk-test",
          model: "deepseek-chat",
        }),
        status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      },
      fetchImpl: async (_url, opts) => {
        fetchStartedResolve();
        return await new Promise((_resolve, reject) => {
          opts.signal?.addEventListener("abort", () => {
            fetchSignalAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
      },
      emitEvent: (evt) => closeEvents.push(evt),
    });
    const s2 = await manager2.start({ mode: "install-remote", lang: "en", engine: "api" });
    await fetchStarted;
    await manager2.close({ sessionId: s2.sessionId });
    assert.equal(fetchSignalAborted, true, "close() must abort in-flight LLM fetch");
    assert.ok(!closeEvents.some((e) => e.type === "error" || e.type === "aborted"), "close() must not emit post-close events");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BootstrapAgent connect_client_and_sync verifies Chief online and surfaces sync failures + pitfall playbook", async () => {
  // Case 1: Model sync succeeds and Chief flips online on second poll
  const eventsOk = [];
  let pollCount = 0;
  let turnOk = 0;
  let capturedSystemPrompt = "";
  let toolResultOk = null;
  const mgrOk = createBootstrapAgentManager({
    chiefOnlinePollMs: 200,
    chiefOnlineIntervalMs: 5,
    setup: {
      getModelConfigInternal: () => ({
        protocol: "openai",
        url: "https://mock-llm.local/v1",
        key: "sk-test",
        model: "deepseek-chat",
      }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      joinRemote: async () => ({ hub: { url: "https://srv.example", token: "tok_client" }, deviceId: "dev_mac" }),
      syncModelToServer: async () => ({ synced: true, chief: { configured: true, chiefOnline: false } }),
      getChiefModelStatus: async () => {
        pollCount++;
        return { ok: true, status: 200, configured: true, chiefOnline: pollCount >= 2 };
      },
    },
    fetchImpl: async (_url, opts) => {
      turnOk++;
      const reqBody = JSON.parse(opts.body);
      if (turnOk === 1) {
        capturedSystemPrompt = reqBody.messages[0]?.content || "";
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: "tc_conn_1",
                  type: "function",
                  function: {
                    name: "connect_client_and_sync",
                    arguments: JSON.stringify({ url: "https://srv.example", deviceCode: "ABCD-1234" }),
                  },
                }],
              },
            }],
          }),
        };
      }
      const toolMsg = reqBody.messages.find((m) => m.role === "tool" && m.tool_call_id === "tc_conn_1");
      toolResultOk = JSON.parse(toolMsg.content);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "总管已上线。" } }] }),
      };
    },
    emitEvent: (evt) => eventsOk.push(evt),
  });

  const sOk = await mgrOk.start({ mode: "install-remote", lang: "zh", engine: "api" });
  for (let i = 0; i < 60 && !eventsOk.some((e) => e.type === "done"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  await mgrOk.close({ sessionId: sOk.sessionId });

  assert.ok(capturedSystemPrompt.includes("revoked_at"), "System prompt must document the revoked_at SQL pitfall");
  assert.ok(capturedSystemPrompt.includes("AA_PAIR_CODE"), "System prompt must document the expired AA_PAIR_CODE pitfall");
  assert.ok(capturedSystemPrompt.includes("ProtectHome"), "System prompt must document the ProtectHome / 203/EXEC pitfall");
  assert.equal(toolResultOk?.chiefSynced, true);
  assert.equal(toolResultOk?.chiefOnline, true);
  assert.equal(toolResultOk?.chiefStatus, "online");
  const cardOk = eventsOk.find((e) => e.type === "connected_card");
  assert.equal(cardOk?.chiefOnline, true);
  assert.equal(cardOk?.chiefStatus, "online");

  // Case 2: Model sync returns HTTP 500 (e.g. unpatched v0.1.0 hub) -> surfaces sync_failed + warning
  const eventsFail = [];
  let turnFail = 0;
  let toolResultFail = null;
  const mgrFail = createBootstrapAgentManager({
    chiefOnlinePollMs: 50,
    chiefOnlineIntervalMs: 5,
    setup: {
      getModelConfigInternal: () => ({
        protocol: "openai",
        url: "https://mock-llm.local/v1",
        key: "sk-test",
        model: "deepseek-chat",
      }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      joinRemote: async () => ({ hub: { url: "https://old.example", token: "tok_client" }, deviceId: "dev_mac" }),
      syncModelToServer: async () => ({ synced: false, status: 500, error: "E_INTERNAL", detail: 'column "revoked" does not exist' }),
    },
    fetchImpl: async (_url, opts) => {
      turnFail++;
      const reqBody = JSON.parse(opts.body);
      if (turnFail === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: "tc_conn_2",
                  type: "function",
                  function: {
                    name: "connect_client_and_sync",
                    arguments: JSON.stringify({ url: "https://old.example", deviceCode: "EFGH-5678" }),
                  },
                }],
              },
            }],
          }),
        };
      }
      const toolMsg = reqBody.messages.find((m) => m.role === "tool" && m.tool_call_id === "tc_conn_2");
      toolResultFail = JSON.parse(toolMsg.content);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "检测到总管同步失败，需要排查。" } }] }),
      };
    },
    emitEvent: (evt) => eventsFail.push(evt),
  });

  const sFail = await mgrFail.start({ mode: "install-remote", lang: "zh", engine: "api" });
  for (let i = 0; i < 60 && !eventsFail.some((e) => e.type === "done"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  await mgrFail.close({ sessionId: sFail.sessionId });

  assert.equal(toolResultFail?.chiefSynced, false);
  assert.equal(toolResultFail?.chiefOnline, false);
  assert.equal(toolResultFail?.chiefStatus, "sync_failed");
  assert.equal(toolResultFail?.chiefSyncHttpStatus, 500);
  assert.ok(String(toolResultFail?.warning || "").includes("diagnose_server"));
  const cardFail = eventsFail.find((e) => e.type === "connected_card");
  assert.equal(cardFail?.chiefStatus, "sync_failed");
});

test("BootstrapAgent connect_client_and_sync refuses loopback 127.0.0.1 by default and omits mobile QR even if allowLoopbackTunnel is set", async () => {
  let joinCalls = 0;
  const baseSetup = {
    getModelConfigInternal: () => ({ protocol: "openai", url: "https://api.example.com/v1", key: "k", model: "gpt-test" }),
    status: async () => ({ mode: "unconfigured", sshHosts: [], sshKeys: [] }),
    joinRemote: async (args) => {
      joinCalls++;
      return { hub: { url: args.url, token: "tok_loopback" }, deviceId: "dev_loopback" };
    },
    syncModelToServer: async () => ({ synced: true, chief: { configured: true, chiefOnline: true } }),
    getChiefModelStatus: async () => ({ ok: true, configured: true, chiefOnline: true }),
  };

  // Case 1: Agent tries to connect via SSH tunnel 127.0.0.1 without allowLoopbackTunnel -> rejected with E_LOOPBACK_URL_FORBIDDEN
  const eventsBlocked = [];
  let blockedToolResult = null;
  let turn1 = 0;
  const mgrBlocked = createBootstrapAgentManager({
    setup: baseSetup,
    chiefOnlinePollMs: 0,
    fetchImpl: async (_url, opts) => {
      turn1++;
      const reqBody = JSON.parse(opts.body);
      if (turn1 === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: "tc_loop_1",
                  type: "function",
                  function: {
                    name: "connect_client_and_sync",
                    arguments: JSON.stringify({
                      url: "http://127.0.0.1:8787",
                      deviceCode: "DEV-LOOP-1",
                      clientCode: "MOB-LOOP-1",
                    }),
                  },
                }],
              },
            }],
          }),
        };
      }
      const toolMsg = reqBody.messages.find((m) => m.role === "tool" && m.tool_call_id === "tc_loop_1");
      blockedToolResult = JSON.parse(toolMsg.content);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "需要先放行 80/443 获取公网 IP 短期 HTTPS 证书。" } }] }),
      };
    },
    emitEvent: (evt) => eventsBlocked.push(evt),
  });

  const s1 = await mgrBlocked.start({ mode: "install-remote", lang: "zh", engine: "api" });
  for (let i = 0; i < 60 && !eventsBlocked.some((e) => e.type === "thinking" && !e.active); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  await mgrBlocked.close({ sessionId: s1.sessionId });

  assert.equal(joinCalls, 0, "joinRemote must NOT be called when loopback URL is rejected");
  assert.equal(blockedToolResult?.ok, false);
  assert.equal(blockedToolResult?.error, "E_LOOPBACK_URL_FORBIDDEN");
  assert.ok(String(blockedToolResult?.detail || "").includes("shortlived IP HTTPS"));
  assert.equal(eventsBlocked.find((e) => e.type === "connected_card"), undefined);

  // Case 2: Explicit allowLoopbackTunnel: true connects desktop ONLY and strips clientCode/deepLink so no 127.0.0.1 QR is rendered
  const eventsTunnel = [];
  let tunnelToolResult = null;
  let turn2 = 0;
  const mgrTunnel = createBootstrapAgentManager({
    setup: baseSetup,
    chiefOnlinePollMs: 0,
    fetchImpl: async (_url, opts) => {
      turn2++;
      const reqBody = JSON.parse(opts.body);
      if (turn2 === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: "tc_loop_2",
                  type: "function",
                  function: {
                    name: "connect_client_and_sync",
                    arguments: JSON.stringify({
                      url: "http://127.0.0.1:8787",
                      deviceCode: "DEV-LOOP-2",
                      clientCode: "MOB-LOOP-2",
                      deepLink: "anywhereai://connect?url=http%3A%2F%2F127.0.0.1%3A8787&code=DEV-LOOP-2",
                      allowLoopbackTunnel: true,
                    }),
                  },
                }],
              },
            }],
          }),
        };
      }
      const toolMsg = reqBody.messages.find((m) => m.role === "tool" && m.tool_call_id === "tc_loop_2");
      tunnelToolResult = JSON.parse(toolMsg.content);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "仅电脑通过本机隧道连接，未生成手机二维码。" } }] }),
      };
    },
    emitEvent: (evt) => eventsTunnel.push(evt),
  });

  const s2 = await mgrTunnel.start({ mode: "install-remote", lang: "zh", engine: "api" });
  for (let i = 0; i < 60 && !eventsTunnel.some((e) => e.type === "thinking" && !e.active); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  await mgrTunnel.close({ sessionId: s2.sessionId });

  assert.equal(joinCalls, 1);
  assert.equal(tunnelToolResult?.ok, true);
  assert.equal(tunnelToolResult?.mobileQrEmitted, false);
  assert.ok(String(tunnelToolResult?.warning || "").includes("127.0.0.1"));
  const cardTunnel = eventsTunnel.find((e) => e.type === "connected_card");
  assert.ok(cardTunnel, "Expected connected_card event");
  assert.equal(cardTunnel.clientCode, "", "Loopback connected_card must strip clientCode so mobile QR is never shown");
  assert.equal(cardTunnel.deepLink, "");
});

test("BootstrapAgent: auto-pauses running progress bar when agent stops to ask the user or hits an error, and preserves explicit paused labels", async () => {
  const baseSetup = {
    getModelConfigInternal: () => ({
      protocol: "openai",
      url: "https://mock-llm.local/v1",
      key: "sk-test",
      model: "deepseek-chat",
    }),
    status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: true, model: "deepseek-chat" } }),
    probeServer: async () => ({
      ok: true,
      system: { distro: "Ubuntu 24.04", arch: "x86_64" },
      existingInstall: { installed: false },
    }),
    provisionServer: async (_input, opts = {}) => {
      opts.onProgress?.({ phase: "download", step: 2, totalSteps: 5, percent: 25, messageKey: "setup.agentSetup.progressDownload" });
      const err = new Error("E_INSTALL_DOWNLOAD");
      err.code = "E_INSTALL_DOWNLOAD";
      err.phase = "download";
      throw err;
    },
  };

  const makeReply = (content, toolCall, id = "tc_1") => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content,
          ...(toolCall ? {
            tool_calls: [{
              id,
              type: "function",
              function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args || {}) },
            }],
          } : {}),
        },
      }],
    }),
  });

  // Case 1: Agent updates progress to 8% running, runs probe_server, then stops to ask user for confirmation
  {
    const events = [];
    let step = 0;
    let idleCount = 0;
    let firstIdleResolve;
    let secondIdleResolve;
    const firstIdle = new Promise((r) => { firstIdleResolve = r; });
    const secondIdle = new Promise((r) => { secondIdleResolve = r; });

    const mgr = createBootstrapAgentManager({
      setup: baseSetup,
      fetchImpl: async () => {
        step++;
        if (step === 1) {
          return makeReply(null, {
            name: "update_setup_progress",
            args: { percent: 8, phase: "ssh", label: "正在 SSH 只读预检服务器 203.0.113.10...", logLine: "probe_server root@203.0.113.10:22" },
          }, "tc_p1");
        }
        if (step === 2) {
          return makeReply(null, { name: "probe_server", args: { host: "203.0.113.10", user: "root" } }, "tc_p2");
        }
        if (step === 3) {
          return makeReply("已完成服务器只读预检，确认开始安装吗？");
        }
        if (step === 4) {
          return makeReply(null, {
            name: "update_setup_progress",
            args: { percent: 35, phase: "download", label: "正在下载离线安装包…" },
          }, "tc_p3");
        }
        return makeReply("正在准备下一步安装，请问目标域名是什么？");
      },
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "thinking" && evt.active === false) {
          idleCount++;
          if (idleCount === 1) firstIdleResolve();
          if (idleCount === 2) secondIdleResolve();
        }
      },
    });

    const { sessionId } = await mgr.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await firstIdle;

    const firstIdleIdx = events.findIndex((e) => e.type === "thinking" && e.active === false);
    const turn1Progress = events.slice(0, firstIdleIdx).filter((e) => e.type === "progress");
    assert.equal(turn1Progress.length, 2, "Should emit initial running progress and auto-pause before thinking=false");
    assert.equal(turn1Progress[0].status, "running");
    assert.equal(turn1Progress[0].percent, 8);
    assert.equal(turn1Progress[1].status, "paused");
    assert.equal(turn1Progress[1].percent, 8);
    assert.equal(turn1Progress[1].messageKey, "setupAgent.progressWaitingInput");
    assert.equal(turn1Progress[1].label, undefined, "Auto-pause must clear stale '正在…' running label");
    assert.equal(turn1Progress[1].resetLogs, true, "Auto-pause must clear stale running command log");

    // Follow-up user reply ("确认开始"): progress resumes to running (35%) and auto-pauses again if agent asks another question
    await mgr.send({ sessionId, text: "确认开始" });
    await secondIdle;
    const turn2Progress = events.slice(firstIdleIdx + 1).filter((e) => e.type === "progress");
    assert.equal(turn2Progress.length, 2);
    assert.equal(turn2Progress[0].status, "running");
    assert.equal(turn2Progress[0].percent, 35);
    assert.equal(turn2Progress[1].status, "paused");
    assert.equal(turn2Progress[1].percent, 35);
    assert.equal(turn2Progress[1].messageKey, "setupAgent.progressWaitingInput");

    // Case 1b: Agent explicitly sets a custom paused label before stopping — must be preserved!
    const mgr2Events = [];
    let s2Step = 0;
    let s2IdleResolve;
    const s2Idle = new Promise((r) => { s2IdleResolve = r; });
    const mgr2 = createBootstrapAgentManager({
      setup: baseSetup,
      fetchImpl: async () => {
        s2Step++;
        if (s2Step === 1) {
          return makeReply(null, {
            name: "update_setup_progress",
            args: { percent: 15, phase: "ssh", status: "paused", label: "预检完成，等待你确认安装方案" },
          }, "tc_custom_pause");
        }
        return makeReply("请确认是否使用 --behind-nginx 模式。");
      },
      emitEvent: (evt) => {
        mgr2Events.push(evt);
        if (evt.type === "thinking" && evt.active === false) s2IdleResolve();
      },
    });
    const s2 = await mgr2.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await s2Idle;
    const s2Progress = mgr2Events.filter((e) => e.type === "progress");
    assert.equal(s2Progress.length, 1, "Explicit agent paused status must not be overwritten on turn end");
    assert.equal(s2Progress[0].status, "paused");
    assert.equal(s2Progress[0].label, "预检完成，等待你确认安装方案");

    await mgr2.close({ sessionId: s2.sessionId });
    await mgr.close({ sessionId });
  }

  // Case 2: install_remote_server fails (sets active-worded progressPaused) and agent stops to ask user
  {
    const events = [];
    let step = 0;
    let idleResolve;
    const idle = new Promise((r) => { idleResolve = r; });

    const mgr = createBootstrapAgentManager({
      setup: baseSetup,
      fetchImpl: async () => {
        step++;
        if (step === 1) {
          return makeReply(null, { name: "install_remote_server", args: { host: "203.0.113.10", user: "root" } }, "tc_fail_1");
        }
        return makeReply("下载安装包失败，请问要改用镜像源还是本机上传？");
      },
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "thinking" && evt.active === false) idleResolve();
      },
    });

    const { sessionId } = await mgr.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await idle;

    const prog = events.filter((e) => e.type === "progress");
    assert.ok(prog.some((e) => e.status === "error" && e.messageKey === "setupAgent.progressPaused"));
    const lastProg = prog[prog.length - 1];
    assert.equal(lastProg.status, "paused");
    assert.equal(lastProg.messageKey, "setupAgent.progressWaitingInput");

    await mgr.close({ sessionId });
  }

  // Case 3: Unexpected LLM API error while progress is running must transition progress to error (not keep spinning)
  {
    const events = [];
    let step = 0;
    let idleResolve;
    const idle = new Promise((r) => { idleResolve = r; });

    const mgr = createBootstrapAgentManager({
      setup: baseSetup,
      fetchImpl: async () => {
        step++;
        if (step === 1) {
          return makeReply(null, {
            name: "update_setup_progress",
            args: { percent: 40, phase: "download", label: "正在上传离线包…" },
          }, "tc_err_1");
        }
        return { ok: false, status: 500, text: async () => "Internal gateway error" };
      },
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "thinking" && evt.active === false) idleResolve();
      },
    });

    const { sessionId } = await mgr.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await idle;

    const prog = events.filter((e) => e.type === "progress");
    assert.equal(prog[prog.length - 1]?.status, "error");
    assert.equal(prog[prog.length - 1]?.percent, 40);
    assert.equal(prog[prog.length - 1]?.messageKey, "setupAgent.progressError");
    assert.ok(events.some((e) => e.type === "error"));

    await mgr.close({ sessionId });
  }
});

test("BootstrapAgent: survives >20 tool steps, never silently stops on step limit or empty model responses, and falls back from 8192 to 4096 tokens", async () => {
  const baseSetup = (protocol = "openai") => ({
    getModelConfigInternal: () => ({
      protocol,
      url: "https://mock-llm.local/v1",
      key: "sk-test",
      model: protocol === "anthropic" ? "claude-sonnet-4-5" : "deepseek-chat",
    }),
    status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
    runSshCommand: async ({ command }) => ({ ok: true, exitCode: 0, target: "root@203.0.113.10", stdout: `ok:${command}`, stderr: "", truncated: false }),
  });

  // Case 1: 24 real SSH steps + 3 update_setup_progress steps (would have silently died at step 20 before) complete in one turn
  {
    const events = [];
    let call = 0;
    let doneResolve;
    const done = new Promise((r) => { doneResolve = r; });

    const mgr = createBootstrapAgentManager({
      setup: baseSetup("openai"),
      emptyRetryDelayMs: 0,
      fetchImpl: async (_url, opts) => {
        const body = JSON.parse(String(opts.body || "{}"));
        assert.equal(body.max_tokens, 8192, "Default OpenAI max_tokens should be raised to 8192");
        call++;
        if (call === 1 || call === 10 || call === 20) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [{ id: `tc_prog_${call}`, type: "function", function: { name: "update_setup_progress", arguments: JSON.stringify({ percent: call * 3, label: `步骤 ${call}` }) } }],
                },
              }],
            }),
          };
        }
        if (call <= 27) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [{ id: `tc_ssh_${call}`, type: "function", function: { name: "run_ssh_command", arguments: JSON.stringify({ host: "203.0.113.10", user: "root", command: `step_${call}` }) } }],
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
              finish_reason: "stop",
              // Also verify array content parts extraction on OpenAI-compatible gateways
              message: { content: [{ type: "text", text: "全部 24 步 SSH 排障与配置已顺利完成！" }] },
            }],
          }),
        };
      },
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "thinking" && evt.active === false) doneResolve();
      },
    });

    const { sessionId } = await mgr.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await done;
    await mgr.close({ sessionId });

    assert.equal(call, 28);
    assert.ok(events.some((e) => e.type === "assistant_message" && e.text.includes("全部 24 步")));
  }

  // Case 2: Hitting maxSteps emits a clear visible pause explanation, pauses progress bar, and preserves valid history for follow-up "继续"
  for (const protocol of ["anthropic", "openai"]) {
    const events = [];
    const seenBodies = [];
    let call = 0;
    let idleCount = 0;
    let firstIdleResolve;
    let secondIdleResolve;
    const firstIdle = new Promise((r) => { firstIdleResolve = r; });
    const secondIdle = new Promise((r) => { secondIdleResolve = r; });

    const mgr = createBootstrapAgentManager({
      setup: baseSetup(protocol),
      maxSteps: 2,
      emptyRetryDelayMs: 0,
      fetchImpl: async (_url, opts) => {
        seenBodies.push(JSON.parse(String(opts.body || "{}")));
        call++;
        if (call <= 2) {
          if (protocol === "anthropic") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                stop_reason: "tool_use",
                content: [
                  { type: "tool_use", id: `tu_lim_${call}`, name: "run_ssh_command", input: { host: "203.0.113.10", user: "root", command: `cmd_${call}` } },
                ],
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [{ id: `tc_lim_${call}`, type: "function", function: { name: "run_ssh_command", arguments: JSON.stringify({ host: "203.0.113.10", user: "root", command: `cmd_${call}` }) } }],
                },
              }],
            }),
          };
        }
        if (protocol === "anthropic") {
          return { ok: true, status: 200, json: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: "已接着完成剩余步骤！" }] }) };
        }
        return { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: "stop", message: { content: "已接着完成剩余步骤！" } }] }) };
      },
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "thinking" && evt.active === false) {
          idleCount++;
          if (idleCount === 1) firstIdleResolve();
          if (idleCount === 2) secondIdleResolve();
        }
      },
    });

    const { sessionId } = await mgr.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await firstIdle;

    const pauseMsg = events.find((e) => e.type === "assistant_message" && e.text.includes("连续执行 2 步"));
    assert.ok(pauseMsg, `${protocol}: hitting maxSteps must emit an explicit pause explanation instead of stopping silently`);

    await mgr.send({ sessionId, text: "继续" });
    await secondIdle;
    await mgr.close({ sessionId });

    const followMsgs = seenBodies[seenBodies.length - 1].messages.filter((m) => m.role !== "system");
    assert.equal(followMsgs[followMsgs.length - 1].role, "user");
    assert.equal(followMsgs[followMsgs.length - 2].role, "assistant", `${protocol}: history must have assistant pause note before follow-up user reply`);
    assert.ok(events.some((e) => e.type === "assistant_message" && e.text === "已接着完成剩余步骤！"));
  }

  // Case 3: Transient empty response retries automatically; persistent empty truncated response emits visible explanation instead of stopping silently
  {
    const events = [];
    let call = 0;
    let idleCount = 0;
    let firstIdleResolve;
    let secondIdleResolve;
    const firstIdle = new Promise((r) => { firstIdleResolve = r; });
    const secondIdle = new Promise((r) => { secondIdleResolve = r; });

    const mgr = createBootstrapAgentManager({
      setup: baseSetup("openai"),
      emptyRetryDelayMs: 0,
      fetchImpl: async () => {
        call++;
        // Step 1: run a tool
        if (call === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [{ id: "tc_e1", type: "function", function: { name: "run_ssh_command", arguments: JSON.stringify({ host: "203.0.113.10", user: "root", command: "nginx -t" }) } }],
                },
              }],
            }),
          };
        }
        // Step 2: transient empty response -> should auto-retry cleanly!
        if (call === 2) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ choices: [{ finish_reason: "stop", message: { content: "" } }] }),
          };
        }
        // Step 3: retry succeeds!
        if (call === 3) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ choices: [{ finish_reason: "stop", message: { content: "nginx 校验通过，准备重载！" } }] }),
          };
        }
        // Turn 2: persistent empty length-truncated responses -> must emit clear explanation after retries
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ finish_reason: "length", message: { content: null } }] }),
        };
      },
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "thinking" && evt.active === false) {
          idleCount++;
          if (idleCount === 1) firstIdleResolve();
          if (idleCount === 2) secondIdleResolve();
        }
      },
    });

    const { sessionId } = await mgr.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await firstIdle;
    assert.equal(call, 3, "Single transient empty response must retry automatically in the same turn");
    assert.ok(events.some((e) => e.type === "assistant_message" && e.text === "nginx 校验通过，准备重载！"));

    await mgr.send({ sessionId, text: "继续重载" });
    await secondIdle;
    await mgr.close({ sessionId });

    assert.equal(call, 6, "Persistent empty response must try 1 + 2 retries before pausing");
    assert.ok(
      events.some((e) => e.type === "assistant_message" && e.text.includes("长度上限")),
      "Persistent empty truncated response must emit visible pause notice instead of silent halt",
    );
  }

  // Case 4: Legacy gateway rejecting max_tokens=8192 with 400 automatically falls back to 4096
  for (const protocol of ["anthropic", "openai"]) {
    const requestedMaxTokens = [];
    const events = [];
    let doneResolve;
    const done = new Promise((r) => { doneResolve = r; });

    const mgr = createBootstrapAgentManager({
      setup: baseSetup(protocol),
      emptyRetryDelayMs: 0,
      fetchImpl: async (_url, opts) => {
        const body = JSON.parse(String(opts.body || "{}"));
        requestedMaxTokens.push(body.max_tokens ?? body.max_completion_tokens);
        if ((body.max_tokens ?? 0) > 4096) {
          return { ok: false, status: 400, text: async () => "max_tokens: 8192 exceeds model limit 4096" };
        }
        if (protocol === "anthropic") {
          return { ok: true, status: 200, json: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: "ok-4096" }] }) };
        }
        return { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: "stop", message: { content: "ok-4096" } }] }) };
      },
      emitEvent: (evt) => {
        events.push(evt);
        if (evt.type === "thinking" && evt.active === false) doneResolve();
      },
    });

    const { sessionId } = await mgr.start({ mode: "install-remote", lang: "zh", engine: "api" });
    await done;
    await mgr.close({ sessionId });

    assert.deepEqual(requestedMaxTokens, [8192, 4096], `${protocol}: must fallback from 8192 to 4096 on max_tokens 400`);
    assert.ok(events.some((e) => e.type === "assistant_message" && e.text === "ok-4096"));
  }
});
