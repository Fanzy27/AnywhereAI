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
