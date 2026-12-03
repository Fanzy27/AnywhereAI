"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  scrubSecrets,
  validateServerInput,
  checkHostKeyFingerprint,
  diagnoseServer,
  runSshCommand,
  uploadFileToServer,
} = require("../src/server-provisioner.cjs");
const { scanSshHosts } = require("../src/ssh-config.cjs");

function writeExecutableScript(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

test("Bug A: runSshCommand and uploadFileToServer reject changed host keys BEFORE invoking ssh/scp", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-hostkey-block-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const spawnedLog = path.join(tmpDir, "spawned.txt");
  const sampleFile = path.join(tmpDir, "bundle.tgz");
  fs.writeFileSync(sampleFile, "payload");

  const fakeSsh = path.join(tmpDir, "fake-ssh.cjs");
  const fakeScp = path.join(tmpDir, "fake-scp.cjs");
  const fakeKeyscan = path.join(tmpDir, "fake-keyscan.cjs");
  const fakeKeygen = path.join(tmpDir, "fake-keygen.cjs");

  writeExecutableScript(fakeSsh, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(spawnedLog)}, "ssh\\n");\n`);
  writeExecutableScript(fakeScp, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(spawnedLog)}, "scp\\n");\n`);
  writeExecutableScript(fakeKeyscan, `#!${process.execPath}\nconsole.log("203.0.113.77 ssh-ed25519 AAAAC3NewKey");\n`);
  writeExecutableScript(
    fakeKeygen,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "-F") console.log("256 SHA256:OldFingerprintAAA 203.0.113.77 (ED25519)");
else console.log("256 SHA256:NewFingerprintBBB 203.0.113.77 (ED25519)");
`,
  );

  const hooks = {
    homeDir: tmpDir,
    sshBin: fakeSsh,
    scpBin: fakeScp,
    keyscanBin: fakeKeyscan,
    keygenBin: fakeKeygen,
  };

  await assert.rejects(
    () => runSshCommand({ host: "203.0.113.77", user: "root", command: "id" }, hooks),
    (err) => err?.code === "E_SSH_HOST_KEY_CHANGED" && String(err?.detail || "").includes("ssh-keygen -R"),
    "runSshCommand must throw E_SSH_HOST_KEY_CHANGED with ssh-keygen -R detail",
  );

  await assert.rejects(
    () => uploadFileToServer({ host: "203.0.113.77", user: "root", localPath: sampleFile, remotePath: "/tmp/bundle.tgz" }, hooks),
    (err) => err?.code === "E_SSH_HOST_KEY_CHANGED" && String(err?.detail || "").includes("ssh-keygen -R"),
    "uploadFileToServer must throw E_SSH_HOST_KEY_CHANGED with ssh-keygen -R detail",
  );

  assert.equal(fs.existsSync(spawnedLog), false, "Neither ssh nor scp may be spawned when host key changed");
});

test("Bug B: alias authMode with password enables SSH_ASKPASS and sudoPassword fallback", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-alias-pwd-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpDir, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, ".ssh", "config"), "Host corp-vps\n  HostName 203.0.113.88\n  User ubuntu\n");

  const SECRET = "AliasPass#2026!";
  const cfg = validateServerInput({ sshAlias: "corp-vps", password: SECRET }, tmpDir);
  assert.equal(cfg.authMode, "alias");
  assert.equal(cfg.sudoPassword, SECRET, "sudoPassword should fall back to password for alias mode too");

  const fakeSsh = path.join(tmpDir, "fake-ssh.cjs");
  const fakeKeyscan = path.join(tmpDir, "fake-ks.cjs");
  writeExecutableScript(fakeKeyscan, `#!${process.execPath}\nprocess.exit(1);\n`);
  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("-G")) {
  console.log("hostname 203.0.113.88\\nport 22\\nuser ubuntu");
  process.exit(0);
}
const hasBatchYes = args.some((a) => a === "BatchMode=yes");
const askOut = process.env.SSH_ASKPASS ? execFileSync(process.env.SSH_ASKPASS, ["Password:"], { env: process.env, encoding: "utf8" }).trim() : "";
console.log(JSON.stringify({ hasBatchYes, askpassMatched: askOut === ${JSON.stringify(SECRET)}, hasAskpassForce: process.env.SSH_ASKPASS_REQUIRE === "force" }));
`,
  );

  const res = await runSshCommand(
    { sshAlias: "corp-vps", password: SECRET, command: "whoami" },
    { homeDir: tmpDir, sshBin: fakeSsh, keyscanBin: fakeKeyscan },
  );
  assert.equal(res.ok, true);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.hasBatchYes, false, "alias + password must NOT force BatchMode=yes");
  assert.equal(parsed.hasAskpassForce, true, "alias + password must enable SSH_ASKPASS_REQUIRE=force");
  assert.equal(parsed.askpassMatched, true, "alias + password must deliver password via SSH_ASKPASS");
});

test("Bug C: runSshCommand(sudo:true) does NOT leak sudoPassword into stdin for root or NOPASSWD users", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-sudo-stdin-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const SECRET = "RootSecretPwd!77";
  const fakeSsh = path.join(tmpDir, "fake-ssh.cjs");
  const fakeKeyscan = path.join(tmpDir, "fake-ks.cjs");
  writeExecutableScript(fakeKeyscan, `#!${process.execPath}\nprocess.exit(1);\n`);
  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const args = process.argv.slice(2);
const remoteCmd = args[args.length - 1] || "";
console.log(remoteCmd);
`,
  );

  const res = await runSshCommand(
    { host: "203.0.113.10", user: "root", password: SECRET, sudo: true, command: "cat" },
    { homeDir: tmpDir, sshBin: fakeSsh, keyscanBin: fakeKeyscan },
  );
  assert.equal(res.ok, true);
  assert.ok(res.stdout.includes("</dev/null"), "root/NOPASSWD branches must redirect </dev/null so command never reads sudoPassword from stdin");
  assert.ok(res.stdout.includes("sudo -n true"), "must check passwordless sudo before piping password into sudo -S");
  assert.ok(res.stdout.includes("sudo -S -p '' sh -c"), "must retain sudo -S -p '' fallback for passworded sudo");
});

test("Bug D: diagnoseServer refreshes passworded sudo via stdin so RUN_PRIV can read protected files", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-diag-sudo-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const SECRET = "SudoDiagPass#44";
  const fakeSsh = path.join(tmpDir, "fake-ssh.cjs");
  writeExecutableScript(
    fakeSsh,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const remoteCmd = args[args.length - 1] || "";
let stdinText = "";
try { stdinText = fs.readFileSync(0, "utf8"); } catch {}
const hasSudoRefresh = /sudo -S -p (?:\"\"|'') -v/.test(remoteCmd);
const gotSudoPwd = stdinText.trim() === ${JSON.stringify(SECRET)};
console.log([
  "AA_SERVICE_MANAGER=systemd",
  "AA_CONTAINER=none",
  "AA_INSTALLED=1",
  "AA_HAS_CODE_CLI=1",
  "AA_MEM_AVAIL_MB=2048",
  "AA_DISK_MB=20000",
  "AA_CORE_STATUS=active",
  "AA_CHIEF_STATUS=active",
  "AA_CADDY_STATUS=active",
  "AA_LOCAL_HEALTH={\\"ok\\":true}|OK",
  "AA_CHIEF_ENV_EXISTS=" + (hasSudoRefresh && gotSudoPwd ? "1" : "0"),
  "AA_CHIEF_HAS_DEVICE_TOKEN=" + (hasSudoRefresh && gotSudoPwd ? "1" : "0"),
  "AA_GITHUB_OK=1",
].join("\\n"));
`,
  );

  const diag = await diagnoseServer(
    { host: "203.0.113.11", user: "ubuntu", password: SECRET, sudoPassword: SECRET },
    { homeDir: tmpDir, sshBin: fakeSsh },
  );
  assert.equal(diag.ok, true);
  assert.equal(diag.chief.envExists, true, "diagnoseServer must authenticate sudo -S via stdin for non-root users");
  assert.equal(diag.chief.hasDeviceToken, true);
  assert.ok(!JSON.stringify(diag).includes(SECRET), "sudo password must never appear in diagnostic output");
});

test("Bug E & ControlMaster: disables SSH ControlMaster mux, isolates homeDir known_hosts, brackets IPv6 in SCP, and accepts valid POSIX/LDAP usernames", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ssh-hygiene-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpDir, ".ssh"), { recursive: true });
  const khFile = path.join(tmpDir, ".ssh", "known_hosts");
  fs.writeFileSync(khFile, "");

  // Valid dotted & mixed-case POSIX/LDAP SSH usernames should pass validation, while shell metachars & leading dash fail
  const ldapCfg = validateServerInput({ host: "203.0.113.12", user: "john.doe" }, tmpDir);
  assert.equal(ldapCfg.user, "john.doe");
  const mixedCfg = validateServerInput({ host: "203.0.113.12", user: "Admin_01" }, tmpDir);
  assert.equal(mixedCfg.user, "Admin_01");
  assert.throws(() => validateServerInput({ host: "203.0.113.12", user: "-oProxyCommand=id" }, tmpDir), (e) => e.code === "E_SSH_USER");
  assert.throws(() => validateServerInput({ host: "203.0.113.12", user: "root;id" }, tmpDir), (e) => e.code === "E_SSH_USER");

  // checkHostKeyFingerprint passes -f <homeDir>/.ssh/known_hosts and does not double-bracket IPv6
  const recordedKeygenArgs = [];
  const fakeKeygen = path.join(tmpDir, "fake-kg.cjs");
  const fakeKeyscan = path.join(tmpDir, "fake-ks.cjs");
  const kgLog = path.join(tmpDir, "kg-args.jsonl");
  writeExecutableScript(fakeKeyscan, `#!${process.execPath}\nprocess.exit(1);\n`);
  writeExecutableScript(
    fakeKeygen,
    `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(kgLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.exit(1);
`,
  );
  const ipv6Cfg = validateServerInput({ host: "[2001:db8::1]", user: "root", port: 2222 }, tmpDir);
  await checkHostKeyFingerprint(ipv6Cfg, { homeDir: tmpDir, keygenBin: fakeKeygen, keyscanBin: fakeKeyscan });
  const kgCalls = fs.readFileSync(kgLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(kgCalls.length >= 1);
  assert.equal(kgCalls[0][0], "-F");
  assert.equal(kgCalls[0][1], "[2001:db8::1]:2222", "IPv6 host must not be double-bracketed");
  const fIdx = kgCalls[0].indexOf("-f");
  assert.ok(fIdx > 0 && kgCalls[0][fIdx + 1] === khFile, "ssh-keygen -F must check cfg.homeDir/.ssh/known_hosts");
  void recordedKeygenArgs;

  // runSshCommand & uploadFileToServer disable ControlMaster/ControlPath/ControlPersist and bracket bare IPv6 in SCP
  const sampleFile = path.join(tmpDir, "data.bin");
  fs.writeFileSync(sampleFile, "abc");
  const fakeSsh = path.join(tmpDir, "fake-ssh.cjs");
  const fakeScp = path.join(tmpDir, "fake-scp.cjs");
  const scpArgsFile = path.join(tmpDir, "scp-args.json");
  writeExecutableScript(fakeSsh, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`);
  writeExecutableScript(fakeScp, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(scpArgsFile)}, JSON.stringify(process.argv.slice(2)));\n`);

  const sshOut = await runSshCommand(
    { host: "203.0.113.12", user: "root", command: "true" },
    { homeDir: tmpDir, sshBin: fakeSsh, keyscanBin: fakeKeyscan, keygenBin: fakeKeygen },
  );
  const sshArgv = JSON.parse(sshOut.stdout);
  assert.ok(sshArgv.includes("ControlMaster=no"), "SSH must disable ControlMaster");
  assert.ok(sshArgv.includes("ControlPath=none"), "SSH must disable ControlPath");
  assert.ok(sshArgv.includes("ControlPersist=no"), "SSH must disable ControlPersist");
  assert.ok(sshArgv.some((a) => a.startsWith("UserKnownHostsFile=") && a.includes(khFile)), "SSH must isolate UserKnownHostsFile for custom homeDir");

  await uploadFileToServer(
    { host: "2001:db8::1", user: "root", localPath: sampleFile, remotePath: "/tmp/data.bin" },
    { homeDir: tmpDir, scpBin: fakeScp, keyscanBin: fakeKeyscan, keygenBin: fakeKeygen },
  );
  const scpArgv = JSON.parse(fs.readFileSync(scpArgsFile, "utf8"));
  assert.ok(scpArgv.includes("ControlMaster=no"), "SCP must disable ControlMaster");
  assert.equal(scpArgv[scpArgv.length - 1], "root@[2001:db8::1]:/tmp/data.bin", "SCP must bracket bare IPv6 address");
});

test("Bug F: abort kills SIGTERM-ignoring grandchild in process group AND scrubSecrets redacts truncated/unclosed PEM blocks", async (t) => {
  // 1. Truncated/unclosed PEM key redaction
  const truncatedPem = "err loading key -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ";
  const scrubbed = scrubSecrets(truncatedPem, []);
  assert.ok(!scrubbed.includes("b3BlbnNzaC1rZXktdjE"), "Truncated PEM body without END header must still be redacted");
  assert.ok(scrubbed.includes("[REDACTED_PRIVATE_KEY]"));

  // 2. Real process group SIGKILL fallback when leader exits on SIGTERM but grandchild ignores SIGTERM
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pg-kill-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const pidFile = path.join(tmpDir, "grandchild.pid");
  const fakeKeyscan = path.join(tmpDir, "fake-ks.sh");
  const stubbornSsh = path.join(tmpDir, "stubborn-ssh.sh");
  writeExecutableScript(fakeKeyscan, "#!/bin/sh\nexit 1\n");
  // Leader spawns a grandchild that traps SIGTERM, records grandchild PID, and exits on SIGTERM
  writeExecutableScript(
    stubbornSsh,
    [
      "#!/bin/sh",
      `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; sleep 30' &`,
      "trap 'exit 0' TERM",
      "sleep 30",
    ].join("\n") + "\n",
  );

  const ac = new AbortController();
  const runP = runSshCommand(
    { host: "203.0.113.99", user: "root", command: "sleep 30" },
    { homeDir: tmpDir, sshBin: stubbornSsh, keyscanBin: fakeKeyscan, signal: ac.signal },
  );

  // Wait for grandchild PID file to appear
  let grandchildPid = 0;
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(pidFile)) {
      grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (grandchildPid > 0) break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(grandchildPid > 0, "Grandchild PID must be recorded");
  assert.equal(isPidAlive(grandchildPid), true, "Grandchild should be alive before abort");

  ac.abort();
  await assert.rejects(runP, (e) => e?.code === "E_ABORTED");

  // Wait past the 1200ms SIGKILL fallback window and verify grandchild is ACTUALLY DEAD (not leaked!)
  for (let i = 0; i < 30 && isPidAlive(grandchildPid); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const stillAlive = isPidAlive(grandchildPid);
  if (stillAlive) {
    try { process.kill(grandchildPid, "SIGKILL"); } catch { /* cleanup on test failure */ }
  }
  assert.equal(stillAlive, false, "SIGTERM-ignoring grandchild in process group must be killed by SIGKILL fallback");
});

test("Bug G: scanSshHosts supports Host * / wildcard inheritance, negation, Match all Include, quoted spaces, ProxyJump none, and %h expansion", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-sshcfg-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const sshDir = path.join(tmpDir, ".ssh");
  const spacesDir = path.join(sshDir, "conf with spaces");
  const extraDir = path.join(sshDir, "extra.d");
  fs.mkdirSync(spacesDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });

  // Cycle test: inc-a includes inc-b which includes inc-a
  fs.writeFileSync(
    path.join(spacesDir, "inc-a.conf"),
    [
      'Include "conf with spaces/inc-b.conf"',
      "Host prod-api",
      "  HostName %h.corp.example",
      "Host prod-bastion",
      "  HostName 198.51.100.1",
      "  User bastionuser",
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(spacesDir, "inc-b.conf"),
    [
      'Include "conf with spaces/inc-a.conf"',
      "Host direct-box",
      "  HostName 198.51.100.2",
      "  ProxyJump none",
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(extraDir, "tail.conf"),
    [
      "Host tail-box",
      "  HostName 198.51.100.9",
    ].join("\n") + "\n",
  );

  fs.writeFileSync(
    path.join(sshDir, "config"),
    [
      'Include "conf with spaces/inc-a.conf"',
      "",
      "Host my-vps",
      "  HostName 203.0.113.50",
      "  Port=2222",
      '  IdentityFile "~/My Keys/id_ed25519"',
      "",
      "Host github.com",
      "  User git",
      "",
      "Host prod-* !prod-bastion",
      "  User deploy",
      "  Port 2200",
      "  ProxyJump prod-bastion",
      "",
      "Host *",
      "  User defaultuser",
      "  Port 2229",
      '  IdentityFile "~/My Keys/default_key"',
      "",
      "Match all",
      "  Include extra.d/*.conf",
    ].join("\n") + "\n",
  );

  const hosts = scanSshHosts(tmpDir);
  const byAlias = Object.fromEntries(hosts.map((h) => [h.alias, h]));

  // Primary config host comes first and inherits User from `Host *`, while keeping its own Port & quoted IdentityFile
  assert.equal(hosts[0].alias, "my-vps");
  assert.equal(byAlias["my-vps"].hostName, "203.0.113.50");
  assert.equal(byAlias["my-vps"].port, 2222);
  assert.equal(byAlias["my-vps"].user, "defaultuser", "my-vps must inherit User from Host *");
  assert.equal(byAlias["my-vps"].identityFile, "~/My Keys/id_ed25519");

  // Wildcard `Host prod-* !prod-bastion` applies to prod-api (with %h expansion), NOT to prod-bastion
  assert.ok(byAlias["prod-api"], "Included host prod-api must be discovered");
  assert.equal(byAlias["prod-api"].hostName, "prod-api.corp.example", "%h in HostName should expand to alias");
  assert.equal(byAlias["prod-api"].user, "deploy", "prod-api must inherit User from Host prod-*");
  assert.equal(byAlias["prod-api"].port, 2200, "prod-api must inherit Port from Host prod-*");
  assert.equal(byAlias["prod-api"].hasProxy, true, "prod-api must inherit ProxyJump from Host prod-*");
  assert.equal(byAlias["prod-api"].identityFile, "~/My Keys/default_key", "prod-api must inherit IdentityFile from Host *");

  assert.ok(byAlias["prod-bastion"], "prod-bastion must be discovered");
  assert.equal(byAlias["prod-bastion"].user, "bastionuser", "prod-bastion keeps its own User");
  assert.equal(byAlias["prod-bastion"].port, 2229, "negated !prod-bastion must skip prod-* Port 2200 and inherit Host * Port 2229");
  assert.equal(byAlias["prod-bastion"].hasProxy, undefined, "negated !prod-bastion must NOT inherit ProxyJump from prod-*");

  // ProxyJump none must not mark hasProxy
  assert.ok(byAlias["direct-box"]);
  assert.equal(byAlias["direct-box"].hasProxy, undefined);

  // Match all + Include at bottom must be followed
  assert.ok(byAlias["tail-box"], "Include under Match all must be discovered");
  assert.equal(byAlias["tail-box"].hostName, "198.51.100.9");
  assert.equal(byAlias["tail-box"].user, "defaultuser");

  // Git hosts still excluded
  assert.equal(byAlias["github.com"], undefined);
});
