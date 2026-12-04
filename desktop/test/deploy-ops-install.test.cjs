"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "ops", "install-server.sh");

function writeExec(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function runDryJson(args, envOverrides = {}) {
  const res = spawnSync("bash", [INSTALL_SCRIPT, "--dry-run", "--print-json", ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...envOverrides },
    encoding: "utf8",
  });
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    json: res.status === 0 && (res.stdout || "").trim() ? JSON.parse(res.stdout.trim()) : null,
  };
}

/**
 * Create a realistic fake server bundle directory whose `core` HTTP server serves `/healthz`,
 * `/api/v1/pairing`, `/api/v1/pair`, `/api/v1/join`, `/api/v1/chief/runtime-model`, and
 * whose `chief` writes `status.json` (`awaiting_model`) while keeping alive.
 * Also includes a `preflight.mjs` that can be toggled to succeed or fail.
 */
function createFakeBundle(dir, { version = "1.0.0", failPreflight = false, failCore = false, spawnGrandchild = false } = {}) {
  fs.mkdirSync(path.join(dir, "packages", "core", "dist"), { recursive: true });
  fs.mkdirSync(path.join(dir, "packages", "agents", "runtime"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "@embedded-postgres", "linux-x64", "native", "bin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "web"), { recursive: true });
  fs.writeFileSync(path.join(dir, "web", "index.html"), `<!doctype html><title>${version}</title>`);

  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "anywhereai-server-bundle", version }, null, 2));

  // Satisfy ensure_chief_native_bindings required JS packages so zero npm network calls occur
  for (const pkg of [
    "@deepseek-ai/dsh-win32-process",
    "@deepseek-ai/dsh-sandbox-windows-acl",
    "@deepseek-ai/dsh-client-store",
    "immer",
    "zustand",
    "@deepseek-ai/libreoffice-kit",
    "@xmldom/xmldom",
  ]) {
    const pdir = path.join(dir, "node_modules", pkg);
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, "package.json"), JSON.stringify({ name: pkg, version: "1.0.0" }));
  }

  // Fake Core server (Node ESM)
  fs.writeFileSync(
    path.join(dir, "packages", "core", "dist", "main.js"),
    failCore
      ? `console.error("simulated broken core ${version}"); process.exit(1);\n`
      : `
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const port = Number(process.env.AA_PORT || 8787);
const host = process.env.AA_HOST || "127.0.0.1";
const adminToken = process.env.AA_ADMIN_TOKEN || "";
const dataDir = process.env.AA_DATA_DIR || "";
const version = ${JSON.stringify(version)};
const spawnGrandchild = ${JSON.stringify(spawnGrandchild)};

let seq = 0;
const validAgentTokens = new Set();
const stateFile = dataDir ? path.join(dataDir, "mock-core-state.json") : "";
if (stateFile && fs.existsSync(stateFile)) {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    for (const tok of saved.agentTokens || []) validAgentTokens.add(tok);
  } catch {}
}
function persist() {
  if (!stateFile) return;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ agentTokens: [...validAgentTokens], version }, null, 2));
}

let grandchild = null;
if (spawnGrandchild && dataDir) {
  // Simulate an embedded child process (e.g. postgres) that ignores parent death unless process group is signaled.
  grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
  fs.writeFileSync(path.join(dataDir, "grandchild.pid"), String(grandchild.pid));
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += String(c); });
  req.on("end", () => {
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.url === "/healthz" && req.method === "GET") {
      return send(200, { ok: true, version, pid: process.pid, advertiseUrl: process.env.AA_ADVERTISE_URL || "" });
    }
    if (req.url === "/api/v1/pairing" && req.method === "POST") {
      if (req.headers.authorization !== "Bearer " + adminToken) {
        return send(401, { error: { code: "E_UNAUTHORIZED" } });
      }
      const p = JSON.parse(body || "{}");
      seq += 1;
      return send(200, { pairingCode: (p.role || "dev").toUpperCase() + "-" + String(seq).padStart(4, "0") + "-ABCD" });
    }
    if (req.url === "/api/v1/pair" && req.method === "POST") {
      const p = JSON.parse(body || "{}");
      const tok = "aa-tok-" + (p.device?.id || "dev") + "-" + (++seq);
      if (p.device?.id === "server-chief-agent") {
        validAgentTokens.add(tok);
        persist();
      }
      return send(200, { deviceId: "dev_" + seq, deviceToken: tok, tokenId: "tid_" + seq });
    }
    if (req.url === "/api/v1/join" && req.method === "POST") {
      const tok = "aa-client-tok-" + (++seq);
      return send(200, { deviceId: "dev_join_" + seq, deviceToken: tok });
    }
    if (req.url === "/api/v1/chief/runtime-model" && req.method === "GET") {
      const auth = String(req.headers.authorization || "");
      const tok = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!validAgentTokens.has(tok)) return send(401, { error: { code: "E_UNAUTHORIZED" } });
      return send(200, { configured: false });
    }
    return send(404, { error: { code: "E_NOT_FOUND" } });
  });
});

server.listen(port, host, () => {});

// Intentionally only clean up on SIGTERM if NOT testing orphan grandchild kill
process.on("SIGTERM", () => {
  if (!spawnGrandchild) {
    server.close(() => process.exit(0));
  } else {
    // Exit immediately WITHOUT stopping grandchild, simulating a crash/wrapper exit
    process.exit(0);
  }
});
`,
  );

  // Fake Chief device.mjs
  fs.writeFileSync(
    path.join(dir, "packages", "agents", "runtime", "device.mjs"),
    `
import fs from "node:fs";
import path from "node:path";
const home = process.env.AA_HOME;
const nodeDir = path.join(home, "node");
fs.mkdirSync(nodeDir, { recursive: true });
const statusFile = path.join(nodeDir, "status.json");
const writeStatus = () => {
  fs.writeFileSync(statusFile, JSON.stringify({
    pid: process.pid,
    updatedAt: Date.now(),
    hubUrl: process.env.ANYWHERE_HUB_URL || "",
    state: "awaiting_model",
    version: ${JSON.stringify(version)},
  }, null, 2));
};
writeStatus();
const timer = setInterval(writeStatus, 2000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
`,
  );

  // Fake preflight.mjs
  fs.writeFileSync(
    path.join(dir, "packages", "agents", "runtime", "preflight.mjs"),
    failPreflight
      ? `console.error(JSON.stringify({ ok: false, code: "E_CHIEF_PREFLIGHT_FAILED", error: "simulated missing DSH plugin" })); process.exit(1);\n`
      : `console.log(JSON.stringify({ ok: true, chiefId: "chief-test", botCount: 1, version: ${JSON.stringify(version)} })); process.exit(0);\n`,
  );
}

/**
 * Create a mocked system bin directory so `ops/install-server.sh` runs end-to-end
 * as a non-root process on macOS or Linux in `--service-manager supervisor` mode.
 */
function createMockSystemBin(tmpDir, { ssOutput = "" } = {}) {
  const binDir = path.join(tmpDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });

  writeExec(
    path.join(binDir, "uname"),
    `#!/bin/sh
case "$1" in
  -s) echo "Linux" ;;
  -m) echo "x86_64" ;;
  *) /usr/bin/uname "$@" ;;
esac
`,
  );
  writeExec(
    path.join(binDir, "id"),
    `#!/bin/sh
if [ "$1" = "-u" ] && [ $# -eq 1 ]; then echo "0"; exit 0; fi
if [ "$1" = "-un" ] && [ $# -eq 1 ]; then echo "root"; exit 0; fi
if [ "$1" = "-u" ] && [ $# -eq 2 ]; then echo "0"; exit 0; fi
if [ "$1" = "-g" ] && [ $# -eq 2 ]; then echo "0"; exit 0; fi
/usr/bin/id "$@"
`,
  );
  writeExec(path.join(binDir, "chown"), "#!/bin/sh\nexit 0\n");
  writeExec(path.join(binDir, "useradd"), "#!/bin/sh\nexit 0\n");
  writeExec(path.join(binDir, "usermod"), "#!/bin/sh\nexit 0\n");
  writeExec(
    path.join(binDir, "install"),
    `#!/usr/bin/env bash
# Strip -o <owner> and -g <group> so non-root tests work on macOS/Linux
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-g) shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
exec /usr/bin/install "\${args[@]}"
`,
  );
  writeExec(
    path.join(binDir, "ss"),
    `#!/bin/sh
cat <<'SSOUT'
${ssOutput}
SSOUT
`,
  );
  // Offline guard: allow loopback calls to our local mock hub, fail fast on any accidental outbound URL
  writeExec(
    path.join(binDir, "curl"),
    `#!/bin/sh
for a in "$@"; do
  case "$a" in
    http://127.0.0.1*|http://localhost*) exec /usr/bin/curl "$@" ;;
  esac
done
echo "mock curl blocked non-loopback request: $*" >&2
exit 7
`,
  );
  // Guard against writing into real /usr/local/bin during unit tests
  writeExec(
    path.join(binDir, "ln"),
    `#!/bin/sh
for a in "$@"; do
  case "$a" in
    /usr/local/bin/*) echo "mock ln blocked host /usr/local/bin write: $*" >&2; exit 1 ;;
  esac
done
exec /bin/ln "$@"
`,
  );
  // Expose real node under a non-/home, non-/root path so node_ok accepts it
  fs.symlinkSync(process.execPath, path.join(binDir, "node"));

  return binDir;
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

test("install-server.sh --dry-run --print-json works even when system lacks Node 24 (fresh server)", () => {
  // Simulate a fresh server with only /usr/bin:/bin (no Node 24 installed yet)
  const r = runDryJson([], { PATH: "/usr/bin:/bin" });
  assert.equal(r.status, 0, `Expected exit 0 without system Node 24, got ${r.status}; stderr=${r.stderr}`);
  assert.ok(r.json, `Expected valid JSON output; stdout=${r.stdout}`);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.tlsMode, "ip-https");
  assert.equal(r.json.url, "https://203.0.113.10");
  assert.equal(r.json.deepLink, "anywhereai://connect?url=https%3A%2F%2F203.0.113.10&code=");
});

test("install-server.sh validates --code-ttl, strips tunnel trailing slashes, respects --domain --no-tls and private --public-ip in dry-run", () => {
  // Non-numeric and out-of-range --code-ttl must be rejected
  const badAlpha = runDryJson(["--code-ttl", "notanumber"]);
  assert.notEqual(badAlpha.status, 0);
  assert.match(badAlpha.stderr, /code-ttl/i);

  const badLow = runDryJson(["--code-ttl", "10"]);
  assert.notEqual(badLow.status, 0);
  assert.match(badLow.stderr, /code-ttl/i);

  const badHigh = runDryJson(["--code-ttl", "999999"]);
  assert.notEqual(badHigh.status, 0);
  assert.match(badHigh.stderr, /code-ttl/i);

  // Trailing slash stripped in cloudflare and tailscale tunnels
  const cf = runDryJson(["--tunnel", "cloudflare", "--public-url", "https://cf.example.test///"]);
  assert.equal(cf.status, 0, cf.stderr);
  assert.equal(cf.json.url, "https://cf.example.test");
  assert.equal(cf.json.tlsMode, "tunnel-cloudflare");

  const ts = runDryJson(["--tunnel", "tailscale", "--public-url", "https://node.tailnet.example.test/"]);
  assert.equal(ts.status, 0, ts.stderr);
  assert.equal(ts.json.url, "https://node.tailnet.example.test");

  // --domain with --no-tls should advertise the domain, not ignore it
  const domNoTls = runDryJson(["--domain", "hub.internal.test", "--no-tls", "--port", "9090"]);
  assert.equal(domNoTls.status, 0, domNoTls.stderr);
  assert.equal(domNoTls.json.url, "http://hub.internal.test:9090");

  // Private --public-ip in dry-run should detect intranet-http instead of ip-https
  const privIp = runDryJson(["--public-ip", "10.20.30.40", "--port", "8787"]);
  assert.equal(privIp.status, 0, privIp.stderr);
  assert.equal(privIp.json.tlsMode, "intranet-http");
  assert.equal(privIp.json.isIntranet, true);
});

test("is_stock_caddyfile does NOT misclassify a large multi-site Caddyfile with /usr/share/caddy comment as stock under pipefail", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-caddy-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Build a large (>128KB) existing Caddyfile that still has the Debian default comment mentioning /usr/share/caddy
  const lines = [
    "# Default Debian Caddyfile originally served /usr/share/caddy",
    "prod-site-1.example.test {",
    "  reverse_proxy 127.0.0.1:3000",
    "}",
  ];
  for (let i = 2; i <= 3500; i++) {
    lines.push(`site-${i}.example.test {\n  respond "ok ${i}"\n}`);
  }
  const prodCaddyfile = path.join(tmpDir, "Caddyfile");
  fs.writeFileSync(prodCaddyfile, lines.join("\n") + "\n");

  const stockCaddyfile = path.join(tmpDir, "StockCaddyfile");
  fs.writeFileSync(
    stockCaddyfile,
    ":80 {\n\troot * /usr/share/caddy\n\tfile_server\n}\n",
  );

  // Extract is_stock_caddyfile and write_caddy_site directly from ops/install-server.sh and run under set -euo pipefail
  const scriptSrc = fs.readFileSync(INSTALL_SCRIPT, "utf8");
  const fnBlock = scriptSrc.slice(
    scriptSrc.indexOf("write_caddy_site()"),
    scriptSrc.indexOf("apply_caddyfile()"),
  );
  const harness = `
set -euo pipefail
ROOT="/opt/anywhereai"
CORE_PORT=8787
${fnBlock}
if is_stock_caddyfile ${JSON.stringify(prodCaddyfile)}; then
  echo "MISCLASSIFIED_PROD_AS_STOCK"
  exit 1
fi
if ! is_stock_caddyfile ${JSON.stringify(stockCaddyfile)}; then
  echo "MISCLASSIFIED_STOCK_AS_CUSTOM"
  exit 1
fi
echo "OK"
`;
  const res = spawnSync("bash", ["-c", harness], { encoding: "utf8" });
  assert.equal(res.status, 0, `stdout=${res.stdout} stderr=${res.stderr}`);
  assert.equal(res.stdout.trim(), "OK");

  // Also verify --domain + --email wires `tls <email>` into write_caddy_site in install-server.sh
  assert.match(scriptSrc, /write_caddy_site\s+"\$DOMAIN"\s+"\$\{EMAIL:\+tls \$EMAIL\}"/);
});

test("upsert_env preserves backslashes and file permissions cleanly", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upsert-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const envFile = path.join(tmpDir, "chief.env");
  fs.writeFileSync(envFile, "ANYWHERE_HUB_URL=http://127.0.0.1:8787\nCUSTOM_KEY=old\n", { mode: 0o600 });
  fs.chmodSync(envFile, 0o600);

  const scriptSrc = fs.readFileSync(INSTALL_SCRIPT, "utf8");
  const start = scriptSrc.indexOf("preserve_file_mode()");
  const end = scriptSrc.indexOf("\nENV_FILE=", start);
  const fnBlock = scriptSrc.slice(start, end);

  const valWithBackslash = "a\\nb\\tc\\\\d=e";
  const harness = `
set -euo pipefail
${fnBlock}
upsert_env ${JSON.stringify(envFile)} "CUSTOM_KEY" ${JSON.stringify(valWithBackslash)}
`;
  const res = spawnSync("bash", ["-c", harness], { encoding: "utf8" });
  assert.equal(res.status, 0, `stderr=${res.stderr}`);

  const content = fs.readFileSync(envFile, "utf8");
  assert.ok(
    content.includes(`CUSTOM_KEY=${valWithBackslash}\n`),
    `Expected exact backslash-preserved value, got:\n${content}`,
  );
  const mode = fs.statSync(envFile).mode & 0o777;
  assert.equal(mode, 0o600, `Expected 0600 permissions preserved on chief.env, got 0${mode.toString(8)}`);
});

test("End-to-end supervisor install, port 443 conflict detection, anywhereai-code, upgrade HTTPS preservation, failed-preflight protection, rollback, and clean teardown", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ops-e2e-"));
  const rootDir = path.join(tmpDir, "opt", "anywhereai");
  const stateDir = path.join(tmpDir, "etc", "anywhereai");
  const dataDir = path.join(tmpDir, "var", "lib", "anywhereai", "data");
  const runDir = path.join(tmpDir, "var", "lib", "anywhereai", "run");
  const logDir = path.join(tmpDir, "var", "log", "anywhereai");
  const chiefHome = path.join(tmpDir, "var", "lib", "anywhereai-chief");
  const binOutDir = path.join(tmpDir, "usr-local-bin");
  const bundleV1 = path.join(tmpDir, "bundle-v1");
  const bundleV2 = path.join(tmpDir, "bundle-v2");
  const bundleBadPreflight = path.join(tmpDir, "bundle-bad-preflight");
  const bundleBadCore = path.join(tmpDir, "bundle-bad-core");

  const ctlPath = path.join(rootDir, "bin", "anywhereai-ctl");
  t.after(() => {
    if (fs.existsSync(ctlPath)) {
      spawnSync("bash", [ctlPath, "stop", "all"], { encoding: "utf8" });
    }
    // Safety net: kill any leftover grandchild pid recorded in dataDir
    const gcFile = path.join(dataDir, "grandchild.pid");
    if (fs.existsSync(gcFile)) {
      const gcPid = Number(fs.readFileSync(gcFile, "utf8").trim());
      if (gcPid > 1) {
        try { process.kill(gcPid, "SIGKILL"); } catch {}
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  createFakeBundle(bundleV1, { version: "1.0.0" });
  createFakeBundle(bundleV2, { version: "2.0.0", spawnGrandchild: true });
  createFakeBundle(bundleBadPreflight, { version: "2.1.0-bad-preflight", failPreflight: true });
  createFakeBundle(bundleBadCore, { version: "2.2.0-bad-core", failCore: true });

  // Simulate port 443 (NOT port 80!) occupied by haproxy — verifies port 443 conflict detection
  const ssPort443Occupied = [
    "State   Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
    'LISTEN  0      511    0.0.0.0:443        0.0.0.0:*         users:(("haproxy",pid=4242,fd=7))',
  ].join("\n");
  const mockBin = createMockSystemBin(tmpDir, { ssOutput: ssPort443Occupied });
  const port = await getFreePort();

  const baseEnv = {
    ...process.env,
    PATH: `${mockBin}:/usr/bin:/bin`,
    AA_INSTALL_ROOT: rootDir,
    AA_STATE_DIR: stateDir,
    AA_DATA_DIR: dataDir,
    AA_RUN_DIR: runDir,
    AA_LOG_DIR: logDir,
    AA_CHIEF_HOME: chiefHome,
    AA_BIN_DIR: binOutDir,
    AA_SERVICE_USER: "root",
    AA_CHIEF_USER: "root",
  };

  // ── 1. Fresh install behind detected port 443 owner ──
  const res1 = spawnSync(
    "bash",
    [
      INSTALL_SCRIPT,
      "--bundle", bundleV1,
      "--public-ip", "203.0.113.42",
      "--public-url", "https://203.0.113.42",
      "--port", String(port),
      "--service-manager", "supervisor",
      "--print-json",
    ],
    { cwd: REPO_ROOT, env: baseEnv, encoding: "utf8" },
  );
  assert.equal(res1.status, 0, `Fresh install failed:\nstdout=${res1.stdout}\nstderr=${res1.stderr}`);
  const card1 = JSON.parse(res1.stdout.trim());
  assert.equal(card1.ok, true);
  assert.equal(card1.tlsMode, "behind-existing-proxy");
  assert.equal(card1.port80Owner, "haproxy");
  assert.equal(card1.url, "https://203.0.113.42");
  assert.equal(card1.chiefInstalled, true);
  assert.equal(card1.chiefStatus, "awaiting_model");
  assert.ok(fs.existsSync(path.join(binOutDir, "anywhereai-code")));

  const rel1 = fs.realpathSync(path.join(rootDir, "current"));
  const envAfterInstall = fs.readFileSync(path.join(stateDir, "core.env"), "utf8");
  const adminToken = envAfterInstall.match(/^AA_ADMIN_TOKEN=(.+)$/m)?.[1];
  assert.ok(adminToken && adminToken.startsWith("aa-admin-"));
  assert.match(envAfterInstall, /^AA_ADVERTISE_URL=https:\/\/203\.0\.113\.42$/m);
  assert.match(envAfterInstall, /^AA_PUBLIC_URL=https:\/\/203\.0\.113\.42$/m);

  // ── 2. Verify anywhereai-ctl with custom AA_STATE_DIR lists BOTH core and chief, handles reload/status/unknown ──
  const ctlStatus = execFileSync("bash", [ctlPath, "status"], { env: baseEnv, encoding: "utf8" });
  assert.match(ctlStatus, /anywhereai-core\s+active/);
  assert.match(ctlStatus, /anywhereai-chief\s+active/, `Expected chief in status with custom AA_STATE_DIR:\n${ctlStatus}`);

  const ctlStatusCore = execFileSync("bash", [ctlPath, "status", "core"], { env: baseEnv, encoding: "utf8" });
  assert.match(ctlStatusCore, /anywhereai-core\s+active/);
  assert.doesNotMatch(ctlStatusCore, /anywhereai-chief/);

  const ctlBogus = spawnSync("bash", [ctlPath, "start", "bogus-svc"], { env: baseEnv, encoding: "utf8" });
  assert.notEqual(ctlBogus.status, 0, "Unknown service must exit non-zero");
  assert.equal(fs.existsSync(path.join(runDir, "bogus-svc.sup.pid")), false, "Unknown service must not leave stale .sup.pid");

  // ── 3. Verify anywhereai-code CLI (options-before-mode, token, quoted env, --url validation, no AA_ADMIN_TOKEN leak, runtime/current-bin fallback) ──
  const codeBin = path.join(rootDir, "bin", "anywhereai-code");
  const codeOptFirst = execFileSync("bash", [codeBin, "--json", "--ttl", "120", "desktop", "--label", "my-mac"], {
    env: baseEnv,
    encoding: "utf8",
  });
  const codeJson = JSON.parse(codeOptFirst.trim());
  assert.equal(codeJson.ok, true);
  assert.equal(codeJson.mode, "desktop");
  assert.equal(codeJson.url, "https://203.0.113.42");
  assert.ok(codeJson.deviceCode);
  assert.ok(!codeOptFirst.includes(adminToken), "AA_ADMIN_TOKEN must never appear in anywhereai-code output");

  const codeTokenOut = execFileSync("bash", [codeBin, "--json", "token"], { env: baseEnv, encoding: "utf8" });
  const codeTokenJson = JSON.parse(codeTokenOut.trim());
  assert.equal(codeTokenJson.ok, true);
  assert.ok(codeTokenJson.clientToken.startsWith("aa-client-tok-"));
  assert.ok(!codeTokenOut.includes(adminToken));

  const badUrlRes = spawnSync("bash", [codeBin, "--url", "not-a-url", "--json", "desktop"], { env: baseEnv, encoding: "utf8" });
  assert.notEqual(badUrlRes.status, 0, "Schemeless --url must be rejected");

  // Check fallback path in generated anywhereai-code includes $ROOT/runtime/current-bin/node
  const codeScriptBody = fs.readFileSync(codeBin, "utf8");
  assert.match(codeScriptBody, /\$ROOT\/runtime\/current-bin\/node/);

  // Test anywhereai-code with quoted values in core.env (using a temporary copy)
  const quotedEnvFile = path.join(tmpDir, "quoted-core.env");
  fs.writeFileSync(
    quotedEnvFile,
    `AA_PORT="${port}"\nAA_ADMIN_TOKEN='${adminToken}'\nAA_PUBLIC_URL="https://quoted.example.test/"\n`,
    { mode: 0o600 },
  );
  const quotedCodeBin = path.join(tmpDir, "anywhereai-code-quoted");
  fs.writeFileSync(
    quotedCodeBin,
    codeScriptBody
      .replace(/^ENV_FILE=.*$/m, `ENV_FILE=${JSON.stringify(quotedEnvFile)}`)
      .replace(/^DEFAULT_NODE_BIN=.*$/m, `DEFAULT_NODE_BIN="/nonexistent/node-removed"`),
    { mode: 0o755 },
  );
  fs.chmodSync(quotedCodeBin, 0o755);
  const quotedOut = execFileSync("bash", [quotedCodeBin, "--json", "mobile"], {
    env: { ...baseEnv, PATH: "/usr/bin:/bin" }, // forces $ROOT/runtime/current-bin/node fallback!
    encoding: "utf8",
  });
  const quotedJson = JSON.parse(quotedOut.trim());
  assert.equal(quotedJson.ok, true);
  assert.equal(quotedJson.mode, "mobile");
  assert.equal(quotedJson.url, "https://quoted.example.test");
  assert.ok(quotedJson.clientCode);

  // Test anywhereai-ctl reload all and crash auto-restart
  const reloadAll = spawnSync("bash", [ctlPath, "reload", "all"], { env: baseEnv, encoding: "utf8" });
  assert.equal(reloadAll.status, 0, `reload all failed: ${reloadAll.stderr}`);
  let beforeCrashPid = 0;
  for (let i = 0; i < 20; i++) {
    try {
      const h = JSON.parse(execFileSync("curl", ["-fsS", `http://127.0.0.1:${port}/healthz`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      if (h.pid) { beforeCrashPid = h.pid; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(beforeCrashPid > 1, "Expected live core PID after reload all");
  process.kill(beforeCrashPid, "SIGKILL");
  let afterCrashPid = 0;
  for (let i = 0; i < 40; i++) {
    try {
      const h = JSON.parse(execFileSync("curl", ["-fsS", `http://127.0.0.1:${port}/healthz`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      if (h.pid && h.pid !== beforeCrashPid) { afterCrashPid = h.pid; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(afterCrashPid > 1 && afterCrashPid !== beforeCrashPid, "Expected supervisor to auto-restart core after SIGKILL");

  // ── 4. Failed upgrade (broken preflight) MUST NOT swap current or disrupt running v1 ──
  const resBadPre = spawnSync(
    "bash",
    [
      INSTALL_SCRIPT,
      "--bundle", bundleBadPreflight,
      "--public-ip", "203.0.113.42",
      "--port", String(port),
      "--service-manager", "supervisor",
      "--print-json",
    ],
    { cwd: REPO_ROOT, env: baseEnv, encoding: "utf8" },
  );
  assert.notEqual(resBadPre.status, 0, "Broken preflight bundle must fail upgrade");
  assert.equal(
    fs.realpathSync(path.join(rootDir, "current")),
    rel1,
    "Broken preflight MUST leave current symlink pointing to previous healthy release",
  );
  const hAfterBadPre = JSON.parse(execFileSync("curl", ["-fsS", `http://127.0.0.1:${port}/healthz`], { encoding: "utf8" }));
  assert.equal(hAfterBadPre.version, "1.0.0");

  // ── 5. Failed upgrade (broken core) MUST auto-rollback current back to v1 and keep Core healthy ──
  const resBadCore = spawnSync(
    "bash",
    [
      INSTALL_SCRIPT,
      "--bundle", bundleBadCore,
      "--public-ip", "203.0.113.42",
      "--port", String(port),
      "--service-manager", "supervisor",
      "--print-json",
    ],
    { cwd: REPO_ROOT, env: { ...baseEnv, AA_HEALTH_TIMEOUT_SECONDS: "4" }, encoding: "utf8" },
  );
  assert.notEqual(resBadCore.status, 0, "Broken core bundle must fail upgrade");
  assert.equal(
    fs.realpathSync(path.join(rootDir, "current")),
    rel1,
    "Failed core startup MUST auto-rollback current symlink to previous healthy release",
  );
  const hAfterBadCore = JSON.parse(execFileSync("curl", ["-fsS", `http://127.0.0.1:${port}/healthz`], { encoding: "utf8" }));
  assert.equal(hAfterBadCore.version, "1.0.0");

  // ── 6. Idempotent in-place upgrade (WITHOUT --public-url!) MUST preserve https:// AA_ADVERTISE_URL & AA_ADMIN_TOKEN ──
  const res2 = spawnSync(
    "bash",
    [
      INSTALL_SCRIPT,
      "--bundle", bundleV2,
      "--public-ip", "203.0.113.42",
      "--port", String(port),
      "--service-manager", "supervisor",
      "--print-json",
    ],
    { cwd: REPO_ROOT, env: baseEnv, encoding: "utf8" },
  );
  assert.equal(res2.status, 0, `Upgrade to v2 failed:\nstdout=${res2.stdout}\nstderr=${res2.stderr}`);
  const card2 = JSON.parse(res2.stdout.trim());
  assert.equal(card2.ok, true);
  assert.equal(
    card2.url,
    "https://203.0.113.42",
    "Upgrade behind existing proxy MUST preserve existing https:// AA_PUBLIC_URL/AA_ADVERTISE_URL instead of downgrading to http://",
  );
  const envAfterUpgrade = fs.readFileSync(path.join(stateDir, "core.env"), "utf8");
  assert.equal(envAfterUpgrade.match(/^AA_ADMIN_TOKEN=(.+)$/m)?.[1], adminToken, "AA_ADMIN_TOKEN must be preserved across upgrade");
  assert.match(envAfterUpgrade, /^AA_ADVERTISE_URL=https:\/\/203\.0\.113\.42$/m);

  const rel2 = fs.realpathSync(path.join(rootDir, "current"));
  assert.notEqual(rel2, rel1);
  const hV2 = JSON.parse(execFileSync("curl", ["-fsS", `http://127.0.0.1:${port}/healthz`], { encoding: "utf8" }));
  assert.equal(hV2.version, "2.0.0");

  // ── 7. Verify anywhereai-ctl rollback switches back to v1 and restarts services cleanly ──
  const rbRes = spawnSync("bash", [ctlPath, "rollback", path.basename(rel1)], { env: baseEnv, encoding: "utf8" });
  assert.equal(rbRes.status, 0, `anywhereai-ctl rollback failed: ${rbRes.stderr}`);
  assert.equal(fs.realpathSync(path.join(rootDir, "current")), rel1);
  // Wait briefly for core v1 to answer /healthz
  let rolledHealth = null;
  for (let i = 0; i < 20; i++) {
    try {
      rolledHealth = JSON.parse(execFileSync("curl", ["-fsS", `http://127.0.0.1:${port}/healthz`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      if (rolledHealth.version === "1.0.0") break;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(rolledHealth?.version, "1.0.0", "Expected Core v1.0.0 after rollback");

  // ── 8. Verify anywhereai-supervise reaps orphaned child groups on crash AND anywhereai-ctl stop kills everything cleanly ──
  const supScriptBody = fs.readFileSync(path.join(rootDir, "bin", "anywhereai-supervise"), "utf8");
  assert.match(supScriptBody, /reap_child_group "\$CHILD_PID"/, "Supervisor must reap child process group on crash/OOM before restart");

  // Switch back to v2 briefly so spawnGrandchild creates grandchild.pid
  const rbV2 = spawnSync("bash", [ctlPath, "rollback", path.basename(rel2)], { env: baseEnv, encoding: "utf8" });
  assert.equal(rbV2.status, 0, rbV2.stderr);
  const gcFile = path.join(dataDir, "grandchild.pid");
  for (let i = 0; i < 25 && !fs.existsSync(gcFile); i++) {
    await new Promise((r) => setTimeout(r, 200));
  }
  const gcPid = fs.existsSync(gcFile) ? Number(fs.readFileSync(gcFile, "utf8").trim()) : 0;

  const stopRes = spawnSync("bash", [ctlPath, "stop", "all"], { env: baseEnv, encoding: "utf8" });
  assert.equal(stopRes.status, 0, stopRes.stderr);
  const statusStopped = execFileSync("bash", [ctlPath, "status"], { env: baseEnv, encoding: "utf8" });
  assert.match(statusStopped, /anywhereai-core\s+inactive/);
  assert.match(statusStopped, /anywhereai-chief\s+inactive/);

  // On Linux (where `setsid` is available), grandchild MUST be dead after `anywhereai-ctl stop`!
  if (gcPid > 1 && process.platform === "linux") {
    let alive = true;
    try { process.kill(gcPid, 0); } catch { alive = false; }
    assert.equal(alive, false, `Grandchild PID ${gcPid} survived anywhereai-ctl stop`);
  }
});

test("ops/install-server.sh enables headless browser by default in dry-run and respects --without-browser", () => {
  const def = runDryJson(["--intranet", "--advertise-host", "10.0.0.8"]);
  assert.equal(def.status, 0, def.stderr);
  assert.equal(def.json.browserReady, true, "default install should enable headless Chromium");
  assert.match(def.stderr, /chromium-headless-shell/i);

  const skip = runDryJson(["--intranet", "--advertise-host", "10.0.0.8", "--without-browser"]);
  assert.equal(skip.status, 0, skip.stderr);
  assert.equal(skip.json.browserReady, false, "--without-browser should skip headless Chromium");
  assert.match(skip.stderr, /skip headless Chromium/i);
});

test("ops/install-server.sh installs chromium-headless-shell into CHIEF_HOME/browsers with mirror fallback and writes PLAYWRIGHT_BROWSERS_PATH to chief.env on fresh install and upgrade", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ops-browser-"));
  const rootDir = path.join(tmpDir, "opt", "anywhereai");
  const stateDir = path.join(tmpDir, "etc", "anywhereai");
  const dataDir = path.join(tmpDir, "var", "lib", "anywhereai", "data");
  const runDir = path.join(tmpDir, "var", "lib", "anywhereai", "run");
  const logDir = path.join(tmpDir, "var", "log", "anywhereai");
  const chiefHome = path.join(tmpDir, "var", "lib", "anywhereai-chief");
  const binDir = path.join(tmpDir, "usr", "local", "bin");
  const bundleV1 = path.join(tmpDir, "bundle-v1");
  const bundleV2 = path.join(tmpDir, "bundle-v2");

  createFakeBundle(bundleV1, { version: "1.0.0" });
  createFakeBundle(bundleV2, { version: "2.0.0" });

  // Attach a mock playwright-core/cli.js that simulates direct CDN failure followed by mirror success
  // and records invocations to verify idempotent reuse on upgrade.
  const pwLogFile = path.join(tmpDir, "pw-calls.jsonl");
  const mockPwCli = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const entry = {
  args,
  browsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH || "",
  downloadHost: process.env.PLAYWRIGHT_DOWNLOAD_HOST || "",
};
fs.appendFileSync(${JSON.stringify(pwLogFile)}, JSON.stringify(entry) + "\\n");
if (args[0] === "install") {
  if (!entry.downloadHost) {
    console.error("simulated direct CDN timeout");
    process.exit(1);
  }
  const exe = path.join(entry.browsersPath, "chromium_headless_shell-1248", "chrome-headless-shell-linux64", "chrome-headless-shell");
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
  fs.chmodSync(exe, 0o755);
  process.exit(0);
}
process.exit(0);
`;
  for (const b of [bundleV1, bundleV2]) {
    const cliPath = path.join(b, "node_modules", "playwright-core", "cli.js");
    fs.mkdirSync(path.dirname(cliPath), { recursive: true });
    fs.writeFileSync(cliPath, mockPwCli);
  }

  const mockBin = createMockSystemBin(tmpDir);
  const probeSrv = http.createServer();
  await new Promise((r) => probeSrv.listen(0, "127.0.0.1", r));
  const port = probeSrv.address().port;
  await new Promise((r) => probeSrv.close(r));

  const baseEnv = {
    ...process.env,
    PATH: `${mockBin}:/usr/bin:/bin`,
    AA_INSTALL_ROOT: rootDir,
    AA_STATE_DIR: stateDir,
    AA_DATA_DIR: dataDir,
    AA_RUN_DIR: runDir,
    AA_LOG_DIR: logDir,
    AA_CHIEF_HOME: chiefHome,
    AA_BIN_DIR: binDir,
    AA_SERVICE_USER: "root",
    AA_CHIEF_USER: "root",
  };

  t.after(() => {
    try {
      const ctl = path.join(rootDir, "bin", "anywhereai-ctl");
      if (fs.existsSync(ctl)) spawnSync("bash", [ctl, "stop", "all"], { env: baseEnv, timeout: 10000 });
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1) Fresh zero-flag install (no --with-browser needed!)
  const res1 = spawnSync(
    "bash",
    [
      INSTALL_SCRIPT,
      "--bundle", bundleV1,
      "--intranet",
      "--advertise-host", "10.0.0.9",
      "--port", String(port),
      "--service-manager", "supervisor",
      "--print-json",
    ],
    { cwd: REPO_ROOT, env: baseEnv, encoding: "utf8" },
  );
  assert.equal(res1.status, 0, `Fresh install failed:\nstdout=${res1.stdout}\nstderr=${res1.stderr}`);
  const card1 = JSON.parse(res1.stdout.trim());
  assert.equal(card1.ok, true);
  assert.equal(card1.browserReady, true, "browserReady must be true after mirror fallback install");
  const expectedExe = path.join(chiefHome, "browsers", "chromium_headless_shell-1248", "chrome-headless-shell-linux64", "chrome-headless-shell");
  assert.equal(card1.browserExecutable, expectedExe);

  const chiefEnv1 = fs.readFileSync(path.join(stateDir, "chief.env"), "utf8");
  assert.match(
    chiefEnv1,
    new RegExp(`^PLAYWRIGHT_BROWSERS_PATH=${chiefHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/browsers$`, "m"),
    "chief.env must set PLAYWRIGHT_BROWSERS_PATH to CHIEF_HOME/browsers",
  );

  const callsAfterFresh = fs.readFileSync(pwLogFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const installCalls1 = callsAfterFresh.filter((c) => c.args[0] === "install");
  assert.equal(installCalls1.length, 2, "expected 1 direct CDN attempt + 1 mirror fallback attempt");
  assert.equal(installCalls1[0].downloadHost, "");
  assert.match(installCalls1[1].downloadHost, /npmmirror\.com\/mirrors\/playwright/);
  assert.ok(installCalls1[0].args.includes("chromium-headless-shell"));

  // 2) Simulate legacy chief.env lacking PLAYWRIGHT_BROWSERS_PATH and run in-place upgrade
  const strippedChiefEnv = chiefEnv1.replace(/^PLAYWRIGHT_BROWSERS_PATH=.*\n?/m, "");
  fs.writeFileSync(path.join(stateDir, "chief.env"), strippedChiefEnv, { mode: 0o600 });

  const res2 = spawnSync(
    "bash",
    [
      INSTALL_SCRIPT,
      "--bundle", bundleV2,
      "--intranet",
      "--advertise-host", "10.0.0.9",
      "--port", String(port),
      "--service-manager", "supervisor",
      "--print-json",
    ],
    { cwd: REPO_ROOT, env: baseEnv, encoding: "utf8" },
  );
  assert.equal(res2.status, 0, `Upgrade failed:\nstdout=${res2.stdout}\nstderr=${res2.stderr}`);
  const card2 = JSON.parse(res2.stdout.trim());
  assert.equal(card2.browserReady, true);
  assert.equal(card2.browserExecutable, expectedExe);

  const chiefEnv2 = fs.readFileSync(path.join(stateDir, "chief.env"), "utf8");
  assert.match(
    chiefEnv2,
    new RegExp(`^PLAYWRIGHT_BROWSERS_PATH=${chiefHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/browsers$`, "m"),
    "in-place upgrade must upsert PLAYWRIGHT_BROWSERS_PATH into existing chief.env",
  );

  // Already-installed browser in CHIEF_HOME/browsers must be reused with zero re-downloads on upgrade
  const callsAfterUpgrade = fs.readFileSync(pwLogFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const installCalls2 = callsAfterUpgrade.filter((c) => c.args[0] === "install");
  assert.equal(installCalls2.length, 2, "upgrade must reuse existing chromium-headless-shell without re-downloading");
});
