"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  scrubSecrets,
  inspectKeyContent,
  inspectLocalKeyFile,
  probeServer,
  provisionServer,
  diagnoseServer,
  mintServerCode,
} = require("../src/server-provisioner.cjs");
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

function makeFakeManager() {
  const calls = [];
  let online = false;
  return {
    calls,
    storage: {
      resolve: () => ({
        home: { path: os.tmpdir() },
        workspace: { path: os.tmpdir() },
      }),
    },
    adoptDevice: async (args) => {
      calls.push({ op: "adoptDevice", args });
    },
    pair: async (args) => {
      calls.push({ op: "pair", args });
    },
    start: async () => {
      calls.push({ op: "start" });
      online = true;
    },
    stop: async () => {
      calls.push({ op: "stop" });
      online = false;
    },
    status: () => ({ state: online ? "online" : "stopped" }),
  };
}

async function startMockHub() {
  const validDeviceCode = "DEV1-2345";
  const validClientCode = "CLI9-8765";
  const issuedClientToken = "aa-client-token-verified-1234567890";
  const issuedDeviceToken = "aa-device-token-verified-1234567890";
  const requests = [];

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || "" });
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/healthz" && req.method === "GET") {
        return send(200, { ok: true });
      }
      if (req.url === "/api/v1/join" && req.method === "POST") {
        const parsed = JSON.parse(body || "{}");
        if (parsed.code === validDeviceCode) {
          return send(200, {
            role: "device",
            deviceId: "dev-installed-01",
            deviceToken: issuedDeviceToken,
            clientToken: issuedClientToken,
            scope: "full",
          });
        }
        return send(401, { error: { code: "E_PAIRING_INVALID" } });
      }
      if (req.headers.authorization !== `Bearer ${issuedClientToken}`) {
        return send(401, { error: { code: "E_UNAUTHORIZED" } });
      }
      if (req.url === "/api/v1/devices" && req.method === "GET") {
        return send(200, { devices: [{ id: "dev-installed-01", state: "online" }] });
      }
      if (req.url === "/api/v1/docs" && req.method === "GET") {
        return send(200, { docs: [{ path: "system/home" }] });
      }
      if (req.url === "/api/v1/docs/approvals" && req.method === "POST") {
        return send(200, { token: "approval-once" });
      }
      send(404, { error: { code: "E_NOT_FOUND" } });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    validDeviceCode,
    validClientCode,
    issuedClientToken,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function writeExecutableScript(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

test("Path 1 (not installed -> read-only probe -> confirm -> password SSH install -> auto-join & verify)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-prov-e2e-"));
  const hub = await startMockHub();
  const fakeSsh = path.join(tmpDir, "fake-ssh.cjs");
  const fakeKeyscan = path.join(tmpDir, "fake-keyscan.cjs");
  const fakeKeygen = path.join(tmpDir, "fake-keygen.cjs");
  const auditFile = path.join(tmpDir, "ssh-audit.jsonl");

  t.after(async () => {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const secretSshPass = "SuperSecretSshPass!9876";
  const secretSudoPass = "SuperSecretSudoPass!4321";

  // Fake ssh-keyscan returns a deterministic key line
  writeExecutableScript(
    fakeKeyscan,
    `#!${process.execPath}\nconsole.log("203.0.113.42 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForUnitTestOnly");\n`,
  );
  // Fake ssh-keygen: -F returns empty (new host), -lf - prints SHA256 fingerprint
  writeExecutableScript(
    fakeKeygen,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "-F") { process.exit(1); }
console.log("256 SHA256:TestFingerprintABC1234567890 203.0.113.42 (ED25519)");
`,
  );
  // Fake ssh: exercises real SSH_ASKPASS helper, verifies no secret in argv, handles probe/sudo/install
  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const remoteCmd = args[args.length - 1] || "";

// Security check: secrets must never appear in CLI argv
const argvStr = args.join(" ");
if (argvStr.includes(${JSON.stringify(secretSshPass)}) || argvStr.includes(${JSON.stringify(secretSudoPass)})) {
  console.error("SECRET_LEAKED_IN_ARGV");
  process.exit(99);
}

// Execute real SSH_ASKPASS helper just like OpenSSH does
let askpassOut = "";
if (process.env.SSH_ASKPASS && process.env.SSH_ASKPASS_REQUIRE === "force") {
  const helperBody = fs.readFileSync(process.env.SSH_ASKPASS, "utf8");
  if (helperBody.includes(${JSON.stringify(secretSshPass)})) {
    console.error("SECRET_HARDCODED_IN_ASKPASS_FILE");
    process.exit(98);
  }
  askpassOut = execFileSync(process.env.SSH_ASKPASS, ["Password:"], { env: process.env, encoding: "utf8" }).trim();
}
if (askpassOut !== ${JSON.stringify(secretSshPass)}) {
  console.error("Permission denied (publickey,password).");
  process.exit(255);
}

let stdinText = "";
if (!process.stdin.isTTY) {
  try { stdinText = fs.readFileSync(0, "utf8"); } catch {}
}

fs.appendFileSync(${JSON.stringify(auditFile)}, JSON.stringify({
  askpassDir: process.env.SSH_ASKPASS ? require("node:path").dirname(process.env.SSH_ASKPASS) : null,
  cmdHead: remoteCmd.slice(0, 48),
  hadStdin: stdinText.length > 0,
}) + "\\n");

if (remoteCmd.includes("AA_OS=")) {
  console.log([
    "AA_OS=Linux",
    "AA_ARCH=x86_64",
    "AA_DISTRO=Ubuntu 24.04.1 LTS",
    "AA_MEM_MB=2048",
    "AA_DISK_MB=18400",
    "AA_USER=ubuntu",
    "AA_UID=1000",
    "AA_HAS_SYSTEMD=1",
    "AA_HAS_CURL=1",
    "AA_HAS_TAR=1",
    "AA_HAS_XZ=1",
    "AA_HAS_SUDO=1",
    "AA_SUDO_NOPASS=0",
    "AA_INSTALLED=0",
    "AA_HAS_SERVICE=0",
    "AA_SERVICE_ACTIVE=inactive",
    "AA_HAS_DATA=0",
    "AA_HAS_CADDY=0",
    "AA_HAS_CADDYFILE=0",
    "AA_FW=ufw",
    "AA_FW_ACTIVE=1",
  ].join("\\n"));
  process.exit(0);
}

if (remoteCmd.includes("sudo -S -k -p '' true")) {
  if (stdinText.trim() !== ${JSON.stringify(secretSudoPass)}) {
    console.error("sudo: 1 incorrect password attempt");
    process.exit(1);
  }
  process.exit(0);
}

if (remoteCmd.includes("SUDO_NP=")) {
  console.log("UID=1000\\nSUDO_NP=0");
  process.exit(0);
}

if (remoteCmd.includes("aa-install.sh")) {
  if (stdinText.trim() !== ${JSON.stringify(secretSudoPass)}) {
    console.error("sudo: a password is required");
    process.exit(1);
  }
  console.log("[aa-progress:download] Downloading server installer...");
  console.log("[aa-progress:install] Installing anywhereai-core systemd unit...");
  console.error("debug trace accidentally echoing " + ${JSON.stringify(secretSshPass)} + " and " + ${JSON.stringify(secretSudoPass)});
  console.log("[anywhereai] Caddy configured for https://hub.example.test");
  console.log(JSON.stringify({
    ok: true,
    url: ${JSON.stringify(hub.url)},
    deviceCode: ${JSON.stringify(hub.validDeviceCode)},
    clientCode: ${JSON.stringify(hub.validClientCode)},
    dataDir: "/var/lib/anywhereai/data",
    installRoot: "/opt/anywhereai",
  }));
  process.exit(0);
}

process.exit(0);
`,
  );

  const hooks = {
    homeDir: tmpDir,
    sshBin: fakeSsh,
    keyscanBin: fakeKeyscan,
    keygenBin: fakeKeygen,
  };

  // 1. Read-only preflight probe with IP + SSH password + sudo password
  const probe = await probeServer(
    {
      authMode: "password",
      host: "203.0.113.42",
      user: "ubuntu",
      port: 22,
      password: secretSshPass,
      sudoPassword: secretSudoPass,
      domain: "hub.example.test",
    },
    hooks,
  );
  assert.equal(probe.ok, true);
  assert.equal(probe.system.distro, "Ubuntu 24.04.1 LTS");
  assert.equal(probe.system.archSupported, true);
  assert.equal(probe.access.sudoMode, "password_verified");
  assert.equal(probe.hostKey.status, "new");
  assert.equal(probe.hostKey.fingerprint, "SHA256:TestFingerprintABC1234567890");
  assert.deepEqual(probe.blockers, []);
  assert.ok(probe.warnings.includes("W_FIREWALL_ACTIVE"));
  assert.ok(probe.warnings.includes("W_HOST_KEY_NEW"));
  assert.ok(probe.plannedActions.some((a) => a.id === "install_caddy" && a.severity === "destructive"));

  // 2. Provisioning MUST be rejected without explicit confirmation
  await assert.rejects(
    () =>
      provisionServer(
        {
          authMode: "password",
          host: "203.0.113.42",
          user: "ubuntu",
          password: secretSshPass,
          sudoPassword: secretSudoPass,
          confirmed: false,
        },
        hooks,
      ),
    (err) => err.code === "E_CONFIRMATION_REQUIRED",
  );

  // 3. Provisioning WITH confirmation streams real progress, scrubs secrets, and verifies /healthz
  const progressEvents = [];
  const provisioned = await provisionServer(
    {
      authMode: "password",
      host: "203.0.113.42",
      user: "ubuntu",
      password: secretSshPass,
      sudoPassword: secretSudoPass,
      domain: "hub.example.test",
      confirmed: true,
    },
    {
      ...hooks,
      onProgress: (evt) => progressEvents.push(evt),
    },
  );

  assert.equal(provisioned.ok, true);
  assert.equal(provisioned.url, hub.url);
  assert.equal(provisioned.deviceCode, hub.validDeviceCode);
  assert.equal(provisioned.clientCode, hub.validClientCode);
  assert.equal(provisioned.healthCheck.reachable, true);
  assert.ok(provisioned.healthCheck.latencyMs >= 1);

  // Verify real progress phases were emitted and NO secret leaked into any progress event
  const phases = new Set(progressEvents.map((e) => e.phase));
  assert.ok(phases.has("ssh"));
  assert.ok(phases.has("download"));
  assert.ok(phases.has("install"));
  assert.ok(phases.has("verify"));
  const serializedEvents = JSON.stringify(progressEvents);
  assert.ok(!serializedEvents.includes(secretSshPass), "SSH password leaked into progress events");
  assert.ok(!serializedEvents.includes(secretSudoPass), "sudo password leaked into progress events");
  assert.ok(serializedEvents.includes("[REDACTED]"), "Expected redacted marker in scrubbed stderr log");

  // Verify ephemeral askpass directories were completely cleaned up
  const auditLines = fs
    .readFileSync(auditFile, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.ok(auditLines.length >= 3);
  for (const row of auditLines) {
    if (row.askpassDir) {
      assert.equal(fs.existsSync(row.askpassDir), false, `Temp dir not cleaned: ${row.askpassDir}`);
    }
  }

  // 4. Complete the path by joining Desktop to the newly provisioned Hub using the returned install card
  const manager = makeFakeManager();
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");
  const rt = createSetupRuntime({
    app: makeFakeApp(path.join(tmpDir, "shell"), tmpDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => manager,
  });
  t.after(async () => rt.shutdown());

  const joined = await rt.joinRemote({ url: provisioned.url, code: provisioned.deviceCode });
  assert.equal(joined.deviceId, "dev-installed-01");
  assert.ok(manager.calls.some((c) => c.op === "adoptDevice"));
  assert.ok(manager.calls.some((c) => c.op === "start"));
});

test("Private key validation, pasted-key ephemeral 0600 cleanup, and changed host-key protection", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-key-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Reject .pub public key, .ppk PuTTY key, and garbage
  assert.equal(inspectKeyContent("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA user@host").code, "E_SSH_KEY_PUBLIC");
  assert.equal(inspectKeyContent("PuTTY-User-Key-File-2: ssh-rsa\n").code, "E_SSH_KEY_PPK");
  assert.equal(inspectKeyContent("not a key").code, "E_SSH_KEY_FORMAT");

  // Reject overly permissive key file (0644)
  const openKeyPath = path.join(tmpDir, "id_open");
  const samplePrivateKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----\n";
  fs.writeFileSync(openKeyPath, samplePrivateKey, { mode: 0o644 });
  fs.chmodSync(openKeyPath, 0o644);
  const inspectedOpen = inspectLocalKeyFile(openKeyPath, tmpDir);
  assert.equal(inspectedOpen.ok, true);
  assert.equal(inspectedOpen.permissionsTooOpen, true);

  await assert.rejects(
    () => probeServer({ authMode: "keyFile", host: "203.0.113.10", user: "root", keyPath: openKeyPath }, { homeDir: tmpDir }),
    (err) => err.code === "E_SSH_KEY_PERMS",
  );

  // Pasted private key creates a 0600 temp file during SSH and wipes/deletes it immediately after
  const fakeSsh = path.join(tmpDir, "fake-ssh-keypaste.cjs");
  const recordedPathFile = path.join(tmpDir, "key-path.txt");
  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const iIdx = args.indexOf("-i");
const keyFile = iIdx >= 0 ? args[iIdx + 1] : "";
const stat = fs.statSync(keyFile);
fs.writeFileSync(${JSON.stringify(recordedPathFile)}, JSON.stringify({ keyFile, mode: stat.mode & 0o777 }));
console.log("AA_OS=Linux\\nAA_ARCH=arm64\\nAA_DISTRO=Debian 12\\nAA_MEM_MB=1024\\nAA_DISK_MB=8000\\nAA_USER=root\\nAA_UID=0\\nAA_HAS_SYSTEMD=1\\nAA_HAS_CURL=1\\nAA_HAS_TAR=1\\nAA_HAS_XZ=1\\nAA_HAS_SUDO=1\\nAA_SUDO_NOPASS=1\\nAA_INSTALLED=1\\nAA_HAS_SERVICE=1\\nAA_SERVICE_ACTIVE=active\\nAA_HAS_DATA=1\\nAA_HAS_CADDY=0\\nAA_HAS_CADDYFILE=0\\nAA_FW=none\\nAA_FW_ACTIVE=0");
`,
  );
  const fakeKeyscan = path.join(tmpDir, "fake-ks.cjs");
  writeExecutableScript(fakeKeyscan, `#!${process.execPath}\n`);
  const fakeKeygen = path.join(tmpDir, "fake-kg.cjs");
  writeExecutableScript(fakeKeygen, `#!${process.execPath}\nprocess.exit(1);\n`);

  const probe = await probeServer(
    {
      authMode: "keyPaste",
      host: "203.0.113.55",
      user: "root",
      keyContent: samplePrivateKey,
    },
    { homeDir: tmpDir, sshBin: fakeSsh, keyscanBin: fakeKeyscan, keygenBin: fakeKeygen },
  );
  assert.equal(probe.existingInstall.installed, true);
  assert.ok(probe.warnings.includes("W_EXISTING_INSTALL"));
  assert.ok(probe.plannedActions.some((a) => a.id === "install_runtime" && a.severity === "destructive"));

  const rec = JSON.parse(fs.readFileSync(recordedPathFile, "utf8"));
  assert.equal(rec.mode, 0o600);
  assert.equal(fs.existsSync(rec.keyFile), false, "Pasted private key temp file must be wiped & deleted");

  // Changed host key fingerprint blocks connection with E_SSH_HOST_KEY_CHANGED + ssh-keygen -R hint
  const changedKeyscan = path.join(tmpDir, "fake-ks-changed.cjs");
  const changedKeygen = path.join(tmpDir, "fake-kg-changed.cjs");
  writeExecutableScript(changedKeyscan, `#!${process.execPath}\nconsole.log("203.0.113.55 ssh-ed25519 AAAAC3NewKey");\n`);
  writeExecutableScript(
    changedKeygen,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "-F") console.log("256 SHA256:OldFingerprint111 203.0.113.55 (ED25519)");
else console.log("256 SHA256:NewFingerprint999 203.0.113.55 (ED25519)");
`,
  );
  await assert.rejects(
    () =>
      probeServer(
        { authMode: "keyPaste", host: "203.0.113.55", user: "root", keyContent: samplePrivateKey },
        { homeDir: tmpDir, sshBin: fakeSsh, keyscanBin: changedKeyscan, keygenBin: changedKeygen },
      ),
    (err) => err.code === "E_SSH_HOST_KEY_CHANGED" && String(err.detail).includes("ssh-keygen -R"),
  );

  // Secret scrubbing always redacts raw secrets, PEM blocks, and Bearer tokens
  const scrubbed = scrubSecrets(
    `err ${samplePrivateKey} Bearer abcdef1234567890 AA_ADMIN_TOKEN=tok123 mypass`,
    ["mypass"],
  );
  assert.ok(!scrubbed.includes("b3BlbnNzaC1rZXktdjE"));
  assert.ok(!scrubbed.includes("abcdef1234567890"));
  assert.ok(!scrubbed.includes("tok123"));
  assert.ok(!scrubbed.includes("mypass"));
});

test("Path 2 (already installed -> direct connect via code, manual URL+token, and HTTPS guard)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-direct-e2e-"));
  const hub = await startMockHub();
  t.after(async () => {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const manager = makeFakeManager();
  const rt = createSetupRuntime({
    app: makeFakeApp(path.join(tmpDir, "shell"), tmpDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => manager,
  });
  t.after(async () => rt.shutdown());

  // 2a. Direct connect via connection code
  const viaCode = await rt.joinRemote({ url: hub.url, code: hub.validDeviceCode });
  assert.equal(viaCode.deviceId, "dev-installed-01");

  // 2b. Invalid connection code returns E_PAIRING_INVALID
  await assert.rejects(
    () => rt.joinRemote({ url: hub.url, code: "WRONG-CODE" }),
    (err) => err.message === "E_PAIRING_INVALID",
  );

  // 2c. Direct connect via manual URL + client token
  const viaManual = await rt.connectRemote({
    url: hub.url,
    clientToken: hub.issuedClientToken,
  });
  assert.equal(viaManual.deviceId, "dev-installed-01");

  // 2d. Non-loopback HTTP is rejected by default (E_HTTPS_REQUIRED)
  await assert.rejects(
    () => rt.connectRemote({ url: "http://192.0.2.10:8787", clientToken: hub.issuedClientToken }),
    (err) => err.message === "E_HTTPS_REQUIRED",
  );
  await assert.rejects(
    () => rt.joinRemote({ url: "http://192.0.2.10:8787", code: hub.validDeviceCode }),
    (err) => err.message === "E_HTTPS_REQUIRED",
  );
});

test("Path 3 (non-systemd Docker container on corporate intranet -> auto-detect, 0 blockers, direct HTTP, zero SSH -L)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-container-intranet-"));
  const fakeSsh = path.join(tmpDir, "fake-ssh.cjs");
  const fakeKeyscan = path.join(tmpDir, "fake-keyscan.cjs");
  const fakeKeygen = path.join(tmpDir, "fake-keygen.cjs");
  const cmdLog = path.join(tmpDir, "cmds.jsonl");

  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmpDir, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, ".ssh", "config"), "Host corp-box\n  HostName devbox.internal.example\n  User devuser\n");

  writeExecutableScript(fakeKeyscan, `#!${process.execPath}\nconsole.log("devbox.internal.example ssh-ed25519 AAAAC3Test");\n`);
  writeExecutableScript(
    fakeKeygen,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "-F") process.exit(1);
console.log("256 SHA256:CorpContainerFp123456 devbox.internal.example (ED25519)");
`,
  );

  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("-G")) {
  console.log("hostname devbox.internal.example\\nport 22\\nuser devuser\\nproxyjump none");
  process.exit(0);
}
const remoteCmd = args[args.length - 1] || "";
fs.appendFileSync(${JSON.stringify(cmdLog)}, JSON.stringify({ remoteCmd }) + "\\n");

if (remoteCmd.includes("AA_OS=")) {
  console.log([
    "AA_OS=Linux",
    "AA_ARCH=x86_64",
    "AA_DISTRO=TencentOS Server 3.2 (Final)",
    "AA_MEM_MB=65536",
    "AA_DISK_MB=34000",
    "AA_USER=devuser",
    "AA_UID=1000",
    "AA_HAS_SYSTEMD=0",
    "AA_CONTAINER=docker",
    "AA_PID1=run",
    "AA_HOSTNAME=devbox.internal.example",
    "AA_LOCAL_IPS=10.20.30.40",
    "AA_HAS_CURL=1",
    "AA_HAS_TAR=1",
    "AA_HAS_XZ=1",
    "AA_HAS_SUDO=1",
    "AA_SUDO_NOPASS=1",
    "AA_INSTALLED=0",
    "AA_HAS_SERVICE=0",
    "AA_SERVICE_ACTIVE=inactive",
    "AA_HAS_DATA=0",
    "AA_HAS_CADDY=0",
    "AA_HAS_CADDYFILE=0",
    "AA_FW=none",
    "AA_FW_ACTIVE=0",
  ].join("\\n"));
  process.exit(0);
}

if (remoteCmd.includes("SUDO_NP=")) {
  console.log("UID=1000\\nSUDO_NP=1\\nHAS_SYSTEMD=0\\nCONTAINER=docker\\nLOCAL_IPS=10.20.30.40");
  process.exit(0);
}

if (remoteCmd.includes("aa-install.sh")) {
  console.log("[aa-progress:download] Downloading server installer...");
  console.log("[aa-progress:install] starting anywhereai-core via lightweight supervisor...");
  console.log(JSON.stringify({
    ok: true,
    url: "http://devbox.internal.example:8080",
    deviceCode: "DEV-INTRANET-1",
    clientCode: "CLI-INTRANET-2",
    tlsMode: "intranet-http",
    chiefInstalled: true,
    serviceManager: "supervisor",
    containerType: "docker",
    isIntranet: true,
    listenHost: "0.0.0.0",
    listenPort: 8080,
    manageCommand: "/opt/anywhereai/bin/anywhereai-ctl status",
    logPath: "/var/log/anywhereai/core.log",
    notices: ["container_supervisor_mode", "intranet_direct_http_mode"],
    dataDir: "/var/lib/anywhereai/data",
    installRoot: "/opt/anywhereai",
  }));
  process.exit(0);
}
process.exit(0);
`,
  );

  const hooks = {
    homeDir: tmpDir,
    sshBin: fakeSsh,
    keyscanBin: fakeKeyscan,
    keygenBin: fakeKeygen,
    dnsLookup: async () => "10.20.30.40",
  };

  // 1. Probe detects Docker container + corporate intranet with ZERO blockers
  const probe = await probeServer(
    { authMode: "alias", sshAlias: "corp-box", servicePort: 8080 },
    hooks,
  );
  assert.deepEqual(probe.blockers, []);
  assert.equal(probe.system.hasSystemd, false);
  assert.equal(probe.system.serviceManager, "supervisor");
  assert.equal(probe.system.isContainer, true);
  assert.equal(probe.system.containerType, "docker");
  assert.equal(probe.network.isIntranet, true);
  assert.equal(probe.network.recommendedAccessMode, "intranet-http");
  assert.deepEqual(probe.firewall.portsNeeded, [22, 8080]);
  assert.ok(probe.warnings.includes("W_NO_SYSTEMD_CONTAINER"));
  assert.ok(probe.warnings.includes("W_INTRANET_HOST"));
  assert.ok(!probe.warnings.includes("W_NO_DOMAIN"));
  assert.ok(probe.plannedActions.some((a) => a.id === "supervisor_service"));
  assert.ok(!probe.plannedActions.some((a) => a.id === "systemd_service"));
  assert.ok(probe.plannedActions.some((a) => a.id === "intranet_http" && a.target === "0.0.0.0:8080"));

  // 2. Provision uses POSIX `set -eu`, passes --intranet --port 8080 --advertise-host, and NEVER emits ssh -N -L when blocked
  const result = await provisionServer(
    { authMode: "alias", sshAlias: "corp-box", servicePort: 8080, confirmed: true },
    {
      ...hooks,
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.serviceManager, "supervisor");
  assert.equal(result.containerType, "docker");
  assert.equal(result.isIntranet, true);
  assert.equal(result.listenPort, 8080);
  assert.equal(result.manageCommand, "/opt/anywhereai/bin/anywhereai-ctl status");
  assert.equal(result.healthCheck.reachable, false);
  assert.equal(result.healthCheck.intranetPortBlocked, true);
  assert.equal(result.healthCheck.tunnelCommand, undefined, "Must NEVER suggest ssh -N -L on intranet host");
  assert.ok(result.notices.includes("container_supervisor_mode"));
  assert.ok(result.notices.includes("intranet_direct_http_mode"));
  assert.ok(result.notices.includes("intranet_port_blocked"));

  const recordedCmds = fs.readFileSync(cmdLog, "utf8").trim().split("\n").map((l) => JSON.parse(l).remoteCmd);
  const installCmd = recordedCmds.find((c) => c.includes("aa-install.sh")) || "";
  assert.ok(installCmd.startsWith("set -eu &&"), "Install command must be POSIX /bin/sh safe (no set -o pipefail)");
  assert.ok(installCmd.includes("--intranet"));
  assert.ok(installCmd.includes("--port 8080"));
  assert.ok(installCmd.includes("--advertise-host 'devbox.internal.example'"));
});

test("diagnoseServer & mintServerCode: read-only log/port diagnostics with secret scrubbing and fresh code/token minting", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-diag-mint-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fakeSsh = path.join(tmpDir, "fake-ssh-diag.cjs");
  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const remoteCmd = process.argv[process.argv.length - 1] || "";
if (remoteCmd.includes("AA_SERVICE_MANAGER=")) {
  console.log([
    "AA_SERVICE_MANAGER=systemd",
    "AA_CONTAINER=none",
    "AA_INSTALLED=1",
    "AA_HAS_CODE_CLI=1",
    "AA_MEM_AVAIL_MB=1500",
    "AA_DISK_MB=12000",
    "AA_ENV_HOST=127.0.0.1",
    "AA_ENV_PORT=8787",
    "AA_ENV_PUBLIC_URL=https://203.0.113.20",
    "AA_ENV_ADVERTISE_URL=https://203.0.113.20",
    "AA_CORE_STATUS=active",
    "AA_CHIEF_STATUS=active",
    "AA_CADDY_STATUS=active",
    "AA_LOCAL_HEALTH={\\"ok\\":true}|OK",
    "AA_GITHUB_OK=1",
    "---AA_PORTS_START---",
    "LISTEN 0 511 127.0.0.1:8787 0.0.0.0:*",
    "---AA_PORTS_END---",
    "---AA_CORE_LOGS_START---",
    "info: boot ok Authorization: Bearer secret_bearer_token_123456 AA_ADMIN_TOKEN=aa-admin-topsecret999999",
    "---AA_CORE_LOGS_END---",
    "---AA_CHIEF_LOGS_START---",
    "info: chief online",
    "---AA_CHIEF_LOGS_END---",
    "---AA_CADDY_LOGS_START---",
    "info: tls ready",
    "---AA_CADDY_LOGS_END---",
  ].join("\\n"));
  process.exit(0);
}
if (remoteCmd.includes("UID=$(id -u)")) {
  console.log("UID=0\\nSUDO_NP=1");
  process.exit(0);
}
if (remoteCmd.includes("anywhereai-code")) {
  if (remoteCmd.includes("token --json")) {
    console.log(JSON.stringify({
      ok: true,
      mode: "token",
      url: "https://203.0.113.20",
      clientToken: "aa-client-fresh-token-xyz",
      deviceId: "cli-01",
    }));
  } else {
    console.log(JSON.stringify({
      ok: true,
      mode: "both",
      url: "https://203.0.113.20",
      deviceCode: "DEV2-MINT",
      clientCode: "MOB2-MINT",
      deepLink: "anywhereai://connect?url=https%3A%2F%2F203.0.113.20&code=DEV2-MINT",
    }));
  }
  process.exit(0);
}
process.exit(1);
`,
  );

  // 1. Diagnose direct personal server IP + password (no ~/.ssh/config required) and verify secret scrubbing
  const diag = await diagnoseServer(
    { authMode: "password", host: "203.0.113.20", user: "root", password: "MyDirectPass!42" },
    { homeDir: tmpDir, sshBin: fakeSsh },
  );
  assert.equal(diag.ok, true);
  assert.equal(diag.installed, true);
  assert.equal(diag.hasCodeCli, true);
  assert.equal(diag.services.core, "active");
  assert.equal(diag.localHealth.ok, true);
  assert.equal(diag.config.publicUrl, "https://203.0.113.20");
  assert.ok(diag.listeningPorts.includes("127.0.0.1:8787"));
  assert.ok(!diag.logs.core.includes("secret_bearer_token_123456"), "Bearer token must be scrubbed from logs");
  assert.ok(!diag.logs.core.includes("aa-admin-topsecret999999"), "AA_ADMIN_TOKEN must be scrubbed from logs");
  assert.ok(!diag.logs.core.includes("MyDirectPass!42"), "SSH password must never appear in diagnostic output");

  // 2. Mint fresh desktop + mobile connection codes
  const mintedBoth = await mintServerCode(
    { authMode: "password", host: "203.0.113.20", user: "root", password: "MyDirectPass!42", mode: "both" },
    { homeDir: tmpDir, sshBin: fakeSsh },
  );
  assert.equal(mintedBoth.ok, true);
  assert.equal(mintedBoth.deviceCode, "DEV2-MINT");
  assert.equal(mintedBoth.clientCode, "MOB2-MINT");

  // 3. Mint fresh long-lived client token
  const mintedTok = await mintServerCode(
    { authMode: "password", host: "203.0.113.20", user: "root", password: "MyDirectPass!42", mode: "token" },
    { homeDir: tmpDir, sshBin: fakeSsh },
  );
  assert.equal(mintedTok.ok, true);
  assert.equal(mintedTok.clientToken, "aa-client-fresh-token-xyz");
});

test("provisionServer fails with E_INSTALL_CHIEF_FAILED when Chief is not installed, and diagnoseServer reports Chief pitfalls", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-chief-gate-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fakeSsh = path.join(tmpDir, "fake-ssh-chief.cjs");
  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const remoteCmd = process.argv[process.argv.length - 1] || "";
if (remoteCmd.includes("AA_SERVICE_MANAGER=")) {
  console.log([
    "AA_SERVICE_MANAGER=systemd",
    "AA_CONTAINER=none",
    "AA_INSTALLED=1",
    "AA_HAS_CODE_CLI=1",
    "AA_MEM_AVAIL_MB=800",
    "AA_DISK_MB=10000",
    "AA_ENV_HOST=127.0.0.1",
    "AA_ENV_PORT=8787",
    "AA_ENV_PUBLIC_URL=https://203.0.113.99",
    "AA_ENV_ADVERTISE_URL=https://203.0.113.99",
    "AA_CORE_STATUS=active",
    "AA_CHIEF_STATUS=activating",
    "AA_CADDY_STATUS=active",
    "AA_LOCAL_HEALTH={\\"ok\\":true}|OK",
    "AA_CHIEF_ENV_EXISTS=1",
    "AA_CHIEF_HAS_DEVICE_TOKEN=0",
    "AA_CHIEF_STALE_PAIR_CODE=1",
    "AA_CHIEF_NODE_BIN=/root/.nvm/versions/node/v24.10.0/bin/node",
    "AA_CHIEF_NATIVE_BINDING=0",
    "AA_NGINX_SNIPPET=1",
    "AA_NGINX_STALE_ACME=1",
    "AA_CHIEF_STATUS_JSON={\\"state\\":\\"error\\",\\"code\\":\\"E_PAIRING_INVALID\\",\\"error\\":\\"expired\\"}",
    "AA_CHIEF_MODEL_API=http=500 body={\\"error\\":{\\"code\\":\\"E_INTERNAL\\"}}",
    "AA_GITHUB_OK=1",
    "---AA_PORTS_START---",
    "LISTEN 0 511 127.0.0.1:8787 0.0.0.0:*",
    "---AA_PORTS_END---",
    "---AA_CORE_LOGS_START---",
    "column revoked does not exist",
    "---AA_CORE_LOGS_END---",
    "---AA_CHIEF_LOGS_START---",
    "E_PAIRING_INVALID",
    "---AA_CHIEF_LOGS_END---",
    "---AA_CADDY_LOGS_START---",
    "ok",
    "---AA_CADDY_LOGS_END---",
  ].join("\\n"));
  process.exit(0);
}
if (remoteCmd.includes("aa-install.sh")) {
  console.log(JSON.stringify({
    ok: true,
    url: "https://203.0.113.99",
    deviceCode: "DEV-1",
    clientCode: "MOB-1",
    chiefInstalled: false,
    chiefStatus: "error",
  }));
  process.exit(0);
}
console.log("UID=0\\nSUDO_NP=1");
process.exit(0);
`,
  );

  // 1. diagnoseServer surfaces Chief pitfalls cleanly
  const diag = await diagnoseServer(
    { authMode: "password", host: "203.0.113.99", user: "root", password: "SecretPassword!1" },
    { homeDir: tmpDir, sshBin: fakeSsh },
  );
  assert.equal(diag.ok, true);
  assert.equal(diag.chief.envExists, true);
  assert.equal(diag.chief.hasDeviceToken, false);
  assert.equal(diag.chief.hasStalePairCode, true);
  assert.equal(diag.chief.hasNativeBinding, false);
  assert.equal(diag.chief.nodeBinBlockedByProtectHome, true);
  assert.equal(diag.chief.runtimeState, "error");
  assert.equal(diag.chief.runtimeError, "expired");
  assert.equal(diag.chief.modelApiHttpStatus, 500);
  assert.equal(diag.nginx.hasSnippet, true);
  assert.equal(diag.nginx.hasStaleAcmeConf, true);

  // 2. provisionServer refuses to report success if chiefInstalled is false / chiefStatus is error
  await assert.rejects(
    provisionServer(
      { authMode: "password", host: "203.0.113.99", user: "root", password: "SecretPassword!1", confirmed: true },
      { homeDir: tmpDir, sshBin: fakeSsh, fetch: async () => ({ ok: true, status: 200 }) },
    ),
    (err) => err?.code === "E_INSTALL_CHIEF_FAILED",
  );
});

test("probeServer & provisionServer: port-80 nginx detection and --behind-nginx flow", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-behind-nginx-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cmdLog = path.join(tmpDir, "cmds.log");
  const fakeSsh = path.join(tmpDir, "fake-ssh-nginx.cjs");
  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const fs = require("node:fs");
const remoteCmd = process.argv[process.argv.length - 1] || "";
fs.appendFileSync(${JSON.stringify(cmdLog)}, JSON.stringify({ remoteCmd }) + "\\n");
if (remoteCmd.includes("AA_OS=")) {
  console.log([
    "AA_OS=Linux",
    "AA_ARCH=x86_64",
    "AA_DISTRO=Alibaba Cloud Linux 3",
    "AA_MEM_MB=4096",
    "AA_DISK_MB=30000",
    "AA_USER=root",
    "AA_UID=0",
    "AA_HAS_SYSTEMD=1",
    "AA_CONTAINER=none",
    "AA_PID1=systemd",
    "AA_HOSTNAME=ecs-host",
    "AA_LOCAL_IPS=172.16.0.10",
    "AA_HAS_CURL=1",
    "AA_HAS_TAR=1",
    "AA_HAS_XZ=1",
    "AA_HAS_SUDO=1",
    "AA_SUDO_NOPASS=1",
    "AA_INSTALLED=0",
    "AA_HAS_SERVICE=0",
    "AA_SERVICE_ACTIVE=inactive",
    "AA_HAS_DATA=0",
    "AA_HAS_CADDY=0",
    "AA_HAS_CADDYFILE=0",
    "AA_PORT80_OWNER=nginx",
    "AA_FW=none",
    "AA_FW_ACTIVE=0",
  ].join("\\n"));
  process.exit(0);
}
if (remoteCmd.includes("aa-install.sh")) {
  console.log(JSON.stringify({
    ok: true,
    url: "http://203.0.113.55",
    deviceCode: "NGX1-DEV1",
    clientCode: "NGX1-MOB1",
    tlsMode: "behind-nginx",
    chiefInstalled: true,
    chiefStatus: "awaiting_model",
    nginxSnippetPath: "/etc/anywhereai/nginx-anywhereai.conf",
    port80Owner: "nginx",
    notices: ["behind_reverse_proxy_mode"],
  }));
  process.exit(0);
}
console.log("UID=0\\nSUDO_NP=1\\nHAS_SYSTEMD=1\\nCONTAINER=none\\nLOCAL_IPS=172.16.0.10");
process.exit(0);
`,
  );

  const hooks = {
    homeDir: tmpDir,
    sshBin: fakeSsh,
    keyscanBin: fakeSsh,
    keygenBin: fakeSsh,
    dnsLookup: async () => "203.0.113.55",
  };

  // 1. Default probe warns about W_PORT_80_OCCUPIED when nginx owns port 80
  const probeWarn = await probeServer(
    { authMode: "password", host: "203.0.113.55", user: "root", password: "SecretPassword!1" },
    hooks,
  );
  assert.equal(probeWarn.existingInstall.port80Owner, "nginx");
  assert.ok(probeWarn.warnings.includes("W_PORT_80_OCCUPIED"));

  // 2. Probe with behindNginx: true clears W_PORT_80_OCCUPIED and plans behind_nginx instead of Caddy
  const probeBehind = await probeServer(
    { authMode: "password", host: "203.0.113.55", user: "root", password: "SecretPassword!1", behindNginx: true },
    hooks,
  );
  assert.ok(!probeBehind.warnings.includes("W_PORT_80_OCCUPIED"));
  assert.ok(probeBehind.plannedActions.some((a) => a.id === "behind_nginx"));

  // 3. Provision with behindNginx: true passes --behind-nginx & --public-url and exposes nginxSnippetPath + pendingNginxConfig
  const res = await provisionServer(
    {
      authMode: "password",
      host: "203.0.113.55",
      user: "root",
      password: "SecretPassword!1",
      behindNginx: true,
      publicUrl: "http://203.0.113.55",
      confirmed: true,
    },
    {
      ...hooks,
      fetch: async () => ({ ok: false, status: 404 }),
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.tlsMode, "behind-nginx");
  assert.equal(res.nginxSnippetPath, "/etc/anywhereai/nginx-anywhereai.conf");
  assert.equal(res.port80Owner, "nginx");
  assert.equal(res.healthCheck.reachable, false);
  assert.equal(res.healthCheck.pendingNginxConfig, true);
  assert.equal(res.healthCheck.tunnelCommand, undefined);

  const recordedCmds = fs.readFileSync(cmdLog, "utf8").trim().split("\n").map((l) => JSON.parse(l).remoteCmd);
  const installCmd = recordedCmds.find((c) => c.includes("aa-install.sh")) || "";
  assert.ok(installCmd.includes("--behind-nginx"), `Expected --behind-nginx in ${installCmd}`);
  assert.ok(installCmd.includes("--public-url 'http://203.0.113.55'"), `Expected --public-url in ${installCmd}`);
});

test("provisionServer passes --public-ip for public-IP no-domain hosts and surfaces tlsError + httpsRemediation on http-local-only", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-prov-pubip-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cmdLog = path.join(tmpDir, "ssh-cmds.log");
  const fakeSsh = path.join(tmpDir, "fake-ssh-pubip.cjs");
  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const remoteCmd = args[args.length - 1] || "";
fs.appendFileSync(${JSON.stringify(cmdLog)}, JSON.stringify({ remoteCmd }) + "\\n");
if (remoteCmd.includes("aa-install.sh")) {
  console.log(JSON.stringify({
    ok: true,
    url: "http://203.0.113.88:8787",
    deviceCode: "IP11-DEV1",
    clientCode: "IP11-MOB1",
    tlsMode: "http-local-only",
    tlsWarning: "ip_https_unavailable_ports_80_443_or_private_ip",
    tlsError: "acme_issue_failed (exit 1): Timeout during connect (likely firewall problem)",
    chiefInstalled: true,
    chiefStatus: "awaiting_model",
    listenHost: "127.0.0.1",
    listenPort: 8787,
  }));
  process.exit(0);
}
console.log("UID=0\\nSUDO_NP=1\\nHAS_SYSTEMD=1\\nCONTAINER=none\\nLOCAL_IPS=172.16.0.10");
process.exit(0);
`,
  );

  const res = await provisionServer(
    {
      authMode: "password",
      host: "203.0.113.88",
      user: "root",
      password: "SecretPassword!1",
      confirmed: true,
    },
    {
      homeDir: tmpDir,
      sshBin: fakeSsh,
      keyscanBin: fakeSsh,
      keygenBin: fakeSsh,
      dnsLookup: async () => "203.0.113.88",
      fetch: async () => { throw new Error("ECONNREFUSED"); },
    },
  );

  const recordedCmds = fs.readFileSync(cmdLog, "utf8").trim().split("\n").map((l) => JSON.parse(l).remoteCmd);
  const installCmd = recordedCmds.find((c) => c.includes("aa-install.sh")) || "";
  assert.ok(installCmd.includes("--public-ip '203.0.113.88'"), `Expected --public-ip in ${installCmd}`);
  assert.ok(!installCmd.includes("--no-tls"), "Must not pass --no-tls on public-IP no-domain install");
  assert.equal(res.tlsMode, "http-local-only");
  assert.ok(res.tlsError.includes("Timeout during connect"));
  assert.ok(res.httpsRemediation.includes("127.0.0.1"));
  assert.equal(res.healthCheck.desktopOnlyTunnel, true);
});
