"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createSetupRuntime } = require("../src/setup.cjs");
const { UI_CSP, HTML_SANDBOX_CSP, resolveDevOrigin, applyPackagedUiCsp } = require("../src/csp.cjs");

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

function parseCspDirectives(cspHeader) {
  const directives = {};
  for (const part of String(cspHeader || "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...values] = trimmed.split(/\s+/);
    directives[name.toLowerCase()] = values.join(" ");
  }
  return directives;
}

test("setup.cjs static gateway serves CSP with blob: in img-src, http: ws: in connect-src, and accurate MIME types", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-desktop-csp-"));
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(path.join(webDir, "assets"), { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");
  fs.writeFileSync(path.join(webDir, "manifest.webmanifest"), "{}");
  fs.writeFileSync(path.join(webDir, "assets", "font.woff2"), "wOF2");
  fs.writeFileSync(path.join(webDir, "assets", "photo.webp"), "RIFF");
  fs.writeFileSync(path.join(webDir, "assets", "pdf.worker.mjs"), "export default {}");
  fs.writeFileSync(path.join(webDir, "assets", "openjpeg.wasm"), "\x00asm");

  const rt = createSetupRuntime({
    app: makeFakeApp(path.join(tmpDir, "shell")),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });

  t.after(async () => {
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const gwUrl = await rt.startGateway();

  const indexRes = await fetch(`${gwUrl}/`);
  assert.equal(indexRes.status, 200);
  const csp = indexRes.headers.get("content-security-policy");
  assert.equal(csp, UI_CSP);

  const dirs = parseCspDirectives(csp);
  const scriptPolicy = dirs["script-src"] ?? dirs["default-src"] ?? "";
  assert.ok(scriptPolicy.includes("'self'"), `Expected 'self' in script/default policy: ${csp}`);
  assert.ok(!scriptPolicy.includes("'unsafe-inline'"), `Unexpected 'unsafe-inline' in script/default policy: ${csp}`);
  assert.match(dirs["img-src"] || "", /\bblob:/i);
  assert.match(dirs["img-src"] || "", /\bdata:/i);
  assert.match(dirs["media-src"] || "", /\bblob:/i);
  assert.match(dirs["worker-src"] || "", /\bblob:/i);
  assert.match(dirs["frame-src"] || "", /\bblob:/i);
  assert.ok((dirs["font-src"] || "").includes("'self'"));
  assert.match(dirs["font-src"] || "", /\bdata:/i);
  assert.match(dirs["connect-src"] || "", /\bhttps:/i);
  assert.match(dirs["connect-src"] || "", /\bwss:/i);
  assert.match(dirs["connect-src"] || "", /\bhttp:/i);
  assert.match(dirs["connect-src"] || "", /\bws:/i);

  const manifestRes = await fetch(`${gwUrl}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get("content-type"), "application/manifest+json");

  const woff2Res = await fetch(`${gwUrl}/assets/font.woff2`);
  assert.equal(woff2Res.status, 200);
  assert.equal(woff2Res.headers.get("content-type"), "font/woff2");

  const webpRes = await fetch(`${gwUrl}/assets/photo.webp`);
  assert.equal(webpRes.status, 200);
  assert.equal(webpRes.headers.get("content-type"), "image/webp");

  const mjsRes = await fetch(`${gwUrl}/assets/pdf.worker.mjs`);
  assert.equal(mjsRes.status, 200);
  assert.equal(mjsRes.headers.get("content-type"), "text/javascript");

  const wasmRes = await fetch(`${gwUrl}/assets/openjpeg.wasm`);
  assert.equal(wasmRes.status, 200);
  assert.equal(wasmRes.headers.get("content-type"), "application/wasm");
});

test("createSetupRuntime --dev origin guard allows same-origin and configured dev origin while rejecting evil and non-dev origins", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-desktop-dev-"));
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");

  // Ephemeral upstream HTTP target simulating Core Hub
  const targetServer = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/devices") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ devices: [] }));
      return;
    }
    if (req.url === "/api/v1/docs/approvals") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/agents/claude/commands") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ commands: [{ name: "plan" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
  const targetUrl = `http://127.0.0.1:${targetServer.address().port}`;

  t.after(async () => {
    targetServer.closeAllConnections();
    await new Promise((resolve) => targetServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const clientToken = "test-client-token-0123456789";

  // Case 1: dev: true with explicit devOrigin
  const rtDevExplicit = createSetupRuntime({
    app: makeFakeApp(path.join(tmpDir, "shell-1")),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "online" }) }),
    dev: true,
    devUrl: "http://127.0.0.1:5180/",
    devOrigin: "http://127.0.0.1:5180",
  });
  t.after(() => rtDevExplicit.shutdown());
  const gw1 = await rtDevExplicit.startGateway();
  await rtDevExplicit.connectRemote({ url: targetUrl, clientToken });

  const sameOriginRes = await fetch(`${gw1}/api/v1/agents/claude/commands`, {
    headers: { Origin: gw1 },
  });
  assert.equal(sameOriginRes.status, 200);

  const devAllowedRes = await fetch(`${gw1}/api/v1/agents/claude/commands`, {
    headers: { Origin: "http://127.0.0.1:5180" },
  });
  assert.equal(devAllowedRes.status, 200);
  const devBody = await devAllowedRes.json();
  assert.deepEqual(devBody.commands, [{ name: "plan" }]);

  const devHealthRes = await fetch(`${gw1}/healthz`, {
    headers: { Origin: "http://127.0.0.1:5180" },
  });
  assert.equal(devHealthRes.status, 200);

  const evilRes = await fetch(`${gw1}/api/v1/agents/claude/commands`, {
    headers: { Origin: "http://evil.example" },
  });
  assert.equal(evilRes.status, 403);

  // Case 2: dev: true with only devUrl (fallback)
  const rtDevUrlOnly = createSetupRuntime({
    app: makeFakeApp(path.join(tmpDir, "shell-2")),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "online" }) }),
    dev: true,
    devUrl: "http://127.0.0.1:5180/some/path",
  });
  t.after(() => rtDevUrlOnly.shutdown());
  const gw2 = await rtDevUrlOnly.startGateway();
  await rtDevUrlOnly.connectRemote({ url: targetUrl, clientToken });

  const devUrlFallbackRes = await fetch(`${gw2}/api/v1/agents/claude/commands`, {
    headers: { Origin: "http://127.0.0.1:5180" },
  });
  assert.equal(devUrlFallbackRes.status, 200);

  // Case 3: dev: false MUST reject devOrigin with 403
  const rtProd = createSetupRuntime({
    app: makeFakeApp(path.join(tmpDir, "shell-3")),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "online" }) }),
    dev: false,
    devUrl: "http://127.0.0.1:5180/",
    devOrigin: "http://127.0.0.1:5180",
  });
  t.after(() => rtProd.shutdown());
  const gw3 = await rtProd.startGateway();
  await rtProd.connectRemote({ url: targetUrl, clientToken });

  const prodRejectDevRes = await fetch(`${gw3}/api/v1/agents/claude/commands`, {
    headers: { Origin: "http://127.0.0.1:5180" },
  });
  assert.equal(prodRejectDevRes.status, 403);
});

test("main.cjs CSP guard preserves attachment default-src 'none' and skips /api/ while enforcing UI_CSP on UI responses", () => {
  // Preserves existing lowercase content-security-policy on /api/v1/attachments/:id
  const attHeaders = {
    "content-type": ["image/png"],
    "content-security-policy": ["default-src 'none'"],
    "x-content-type-options": ["nosniff"],
  };
  const attResult = applyPackagedUiCsp(attHeaders, "http://127.0.0.1:12345/api/v1/attachments/att_1");
  assert.deepEqual(attResult, attHeaders);
  assert.equal(Object.keys(attResult).filter((k) => k.toLowerCase() === "content-security-policy").length, 1);

  // Skips /api/ routes even if upstream didn't send a CSP header
  const apiHeaders = { "content-type": ["application/json"] };
  assert.deepEqual(applyPackagedUiCsp(apiHeaders, "http://127.0.0.1:12345/api/v1/sessions"), apiHeaders);

  // Preserves existing UI CSP from gateway without creating duplicate headers
  const gwUiHeaders = { "content-type": ["text/html"], "content-security-policy": [UI_CSP] };
  assert.deepEqual(applyPackagedUiCsp(gwUiHeaders, "http://127.0.0.1:12345/"), gwUiHeaders);

  // Applies UI_CSP with blob: in img-src on UI documents lacking a CSP header
  const bareUiHeaders = { "content-type": ["text/html"] };
  const applied = applyPackagedUiCsp(bareUiHeaders, "http://127.0.0.1:12345/index.html");
  assert.deepEqual(applied["Content-Security-Policy"], [UI_CSP]);
  assert.match(applied["Content-Security-Policy"][0], /\bimg-src\b[^;]*\bblob:/i);

  // Serves /html-sandbox.html with HTML_SANDBOX_CSP (allows inline interactive scripts while blocking all network/exfiltration)
  const sandboxApplied = applyPackagedUiCsp(bareUiHeaders, "http://127.0.0.1:12345/html-sandbox.html?sid=sb_1");
  assert.deepEqual(sandboxApplied["Content-Security-Policy"], [HTML_SANDBOX_CSP]);
  const sbDirs = parseCspDirectives(sandboxApplied["Content-Security-Policy"][0]);
  assert.equal(sbDirs["default-src"], "'none'");
  assert.equal(sbDirs["connect-src"], "'none'");
  assert.equal(sbDirs["frame-src"], "'none'");
  assert.equal(sbDirs["object-src"], "'none'");
  assert.equal(sbDirs["form-action"], "'none'");
  assert.match(sbDirs["script-src"] || "", /'unsafe-inline'/);
  assert.doesNotMatch(sbDirs["img-src"] || "", /https?:/i);

  // resolveDevOrigin only resolves when dev === true and scheme is http(s)
  assert.equal(resolveDevOrigin({ dev: false, devUrl: "http://127.0.0.1:5180/" }), undefined);
  assert.equal(resolveDevOrigin({ dev: true, devUrl: "http://127.0.0.1:5180/foo" }), "http://127.0.0.1:5180");
  assert.equal(resolveDevOrigin({ dev: true, devUrl: "http://127.0.0.1:5180/", devOrigin: "http://localhost:5180" }), "http://localhost:5180");
  assert.equal(resolveDevOrigin({ dev: true, devUrl: "not-a-url" }), undefined);
  assert.equal(resolveDevOrigin({ dev: true, devUrl: "file:///tmp/index.html" }), undefined);
  assert.equal(resolveDevOrigin({ dev: true, devUrl: "data:text/html,hi" }), undefined);
  assert.equal(resolveDevOrigin({ dev: true, devOrigin: "file:///tmp/index.html", devUrl: "http://127.0.0.1:5180/" }), undefined);
  assert.equal(resolveDevOrigin({ dev: true, devOrigin: "data:text/html,hi", devUrl: "http://127.0.0.1:5180/" }), undefined);
});

function sendRawHttp(gwUrl, rawRequest) {
  const { hostname, port } = new URL(gwUrl);
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sock = net.createConnection({ host: hostname, port: Number(port) }, () => {
      sock.write(rawRequest);
    });
    sock.setTimeout(5000);
    sock.on("timeout", () => {
      sock.destroy(new Error("raw socket timeout"));
    });
    sock.on("data", (d) => chunks.push(d));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", reject);
  });
}

test("setup.cjs gateway returns 400 without crashing on malformed request-targets and %00 null-byte paths, and normalizes uppercase extname", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-desktop-malformed-"));
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(path.join(webDir, "assets"), { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");
  fs.writeFileSync(path.join(webDir, "assets", "PHOTO.WEBP"), "RIFF");

  const rt = createSetupRuntime({
    app: makeFakeApp(path.join(tmpDir, "shell")),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });

  t.after(async () => {
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const gwUrl = await rt.startGateway();
  const hostHeader = new URL(gwUrl).host;

  // 1. Malformed request-target (setup.cjs:173 ERR_INVALID_URL)
  const invalidUrlResp = await sendRawHttp(
    gwUrl,
    `GET http://[invalid HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`,
  );
  assert.match(invalidUrlResp, /^HTTP\/1\.1 400\b/);

  // 2. Null-byte URL (setup.cjs:243 ERR_INVALID_ARG_VALUE)
  const nullByteResp = await sendRawHttp(
    gwUrl,
    `GET /index.html%00.js HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`,
  );
  assert.match(nullByteResp, /^HTTP\/1\.1 400\b/);

  // 3. Uppercase extension normalized via toLowerCase()
  const upperRes = await fetch(`${gwUrl}/assets/PHOTO.WEBP`);
  assert.equal(upperRes.status, 200);
  assert.equal(upperRes.headers.get("content-type"), "image/webp");

  // 4. Gateway remains healthy and responsive after malformed probes
  const okRes = await fetch(`${gwUrl}/`);
  assert.equal(okRes.status, 200);
});
