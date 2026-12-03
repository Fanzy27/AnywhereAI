"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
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

function makeFakeApp(userDataDir) {
  return {
    getPath: (key) => (key === "userData" ? userDataDir : os.homedir()),
    getVersion: () => "0.1.0-test",
    isPackaged: false,
  };
}

test("setup.cjs remote sync uses remote clientToken (never stale local adminToken) and surfaces HTTP 500 errors", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-chief-sync-"));
  const userDataDir = path.join(tmpDir, "userdata");
  fs.mkdirSync(userDataDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let failWith500 = false;
  const seenAuth = [];
  const server = http.createServer((req, res) => {
    seenAuth.push({ method: req.method, url: req.url, auth: req.headers.authorization || "" });
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.headers.authorization !== "Bearer aat_remote_client_token_valid") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "E_UNAUTHENTICATED", message: "invalid token" } }));
        return;
      }
      if (req.url === "/api/v1/server/chief-model") {
        if (failWith500) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "E_INTERNAL", message: 'column "revoked" does not exist' } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          configured: true,
          protocol: "openai",
          wireApi: "openai-completions",
          baseUrl: "https://api.deepseek.com/v1",
          primaryModel: "deepseek-chat",
          models: ["deepseek-chat"],
          hasApiKey: true,
          updatedAt: Date.now(),
          chiefOnline: true,
        }));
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

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const remoteBase = `http://127.0.0.1:${server.address().port}`;

  // Seed persisted setup state simulating a user who previously used Local Edition (so local adminToken exists)
  // and later switched to a Remote Server (mode: "remote", target: remoteBase, clientToken: remote token).
  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: remoteBase,
        adminToken: "aa-admin-stale-local-token-must-not-be-sent",
        clientToken: "aat_remote_client_token_valid",
        model: {
          protocol: "openai",
          wireApi: "openai-completions",
          url: "https://api.deepseek.com/v1",
          key: "sk-deepseek-test-12345678",
          model: "deepseek-chat",
          models: ["deepseek-chat"],
        },
      }),
      "utf8",
    ),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Remote sync & status MUST send clientToken, NOT stale local adminToken
  const okSync = await rt.syncModelToServer();
  assert.equal(okSync.synced, true);
  assert.equal(okSync.chief?.chiefOnline, true);

  const okStatus = await rt.getChiefModelStatus();
  assert.equal(okStatus.ok, true);
  assert.equal(okStatus.chiefOnline, true);

  assert.ok(seenAuth.length >= 3);
  for (const hit of seenAuth) {
    assert.equal(hit.auth, "Bearer aat_remote_client_token_valid", `Expected remote clientToken on ${hit.method} ${hit.url}, got ${hit.auth}`);
  }

  // 2. HTTP 500 from hub is surfaced cleanly instead of silently lost
  failWith500 = true;
  const badSync = await rt.syncModelToServer();
  assert.equal(badSync.synced, false);
  assert.equal(badSync.status, 500);
  assert.equal(badSync.error, "E_INTERNAL");
  assert.match(badSync.detail || "", /revoked/);
});

test("setup.cjs joinRemote & connectRemote classify HTTP 502 HTML as E_CONNECTION_FAILED (never false E_PAIRING_INVALID) and preflight /healthz", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-join-502-"));
  const userDataDir = path.join(tmpDir, "userdata");
  fs.mkdirSync(userDataDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let mode = "healthz_502";
  let joinHits = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/healthz") {
        if (mode === "healthz_502") {
          res.writeHead(502, { "content-type": "text/html" });
          res.end("<html><body>502 Bad Gateway</body></html>");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/v1/join") {
        joinHits += 1;
        if (mode === "join_502") {
          res.writeHead(502, { "content-type": "text/html" });
          res.end("<html><body>502 Bad Gateway</body></html>");
          return;
        }
        if (mode === "join_mobile_role") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ role: "client", deviceId: "mob_1", deviceToken: "tok_mob" }));
          return;
        }
        if (mode === "join_server_invalid") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "E_PAIRING_INVALID", message: "pairing code expired or already used" } }));
          return;
        }
      }
      res.writeHead(502, { "content-type": "text/html" });
      res.end("<html><body>502 Bad Gateway</body></html>");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const remoteBase = `http://127.0.0.1:${server.address().port}`;

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Blocked/502 gateway fails on /healthz with E_CONNECTION_FAILED and NEVER calls /api/v1/join (does not waste one-time code)
  mode = "healthz_502";
  await assert.rejects(
    rt.joinRemote({ url: remoteBase, code: "AAAAA-BBBBB", allowInsecureHttp: true }),
    (err) => err?.message === "E_CONNECTION_FAILED" && err?.code === "E_CONNECTION_FAILED" && err?.status === 502,
  );
  assert.equal(joinHits, 0, "joinRemote must NOT consume the one-time pairing code when /healthz fails");

  // 2. /healthz OK but /api/v1/join returns HTML 502 → still E_CONNECTION_FAILED, NEVER E_PAIRING_INVALID
  mode = "join_502";
  await assert.rejects(
    rt.joinRemote({ url: remoteBase, code: "AAAAA-BBBBB", allowInsecureHttp: true }),
    (err) => err?.message === "E_CONNECTION_FAILED" && err?.code === "E_CONNECTION_FAILED" && err?.status === 502,
  );
  assert.equal(joinHits, 1);

  // 3. Mobile code (role: "client") pasted into desktop joinRemote → E_PAIRING_INVALID with clear detail
  mode = "join_mobile_role";
  await assert.rejects(
    rt.joinRemote({ url: remoteBase, code: "MOBIL-ECODE", allowInsecureHttp: true }),
    (err) => err?.message === "E_PAIRING_INVALID" && /mobile/i.test(err?.detail || ""),
  );

  // 4. Genuine server E_PAIRING_INVALID JSON error is preserved accurately
  mode = "join_server_invalid";
  await assert.rejects(
    rt.joinRemote({ url: remoteBase, code: "USED1-CODE2", allowInsecureHttp: true }),
    (err) => err?.message === "E_PAIRING_INVALID" && /expired or already used/i.test(err?.detail || ""),
  );

  // 5. connectRemote against HTML 502 throws clean E_CONNECTION_FAILED (not raw SyntaxError)
  mode = "healthz_502";
  await assert.rejects(
    rt.connectRemote({ url: remoteBase, clientToken: "aat_any_valid_length_token_1234", allowInsecureHttp: true }),
    (err) => err?.message === "E_CONNECTION_FAILED" && err?.code === "E_CONNECTION_FAILED",
  );
});
