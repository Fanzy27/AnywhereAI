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

test("setup.cjs local gateway reuses upstream keep-alive connections across REST requests and cleans up aborted SSE streams", async (t) => {
  let upstreamSockets = 0;
  let sseAbortedOnUpstream = false;
  let activeSseRes = null;

  const upstream = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.write(": ok\n\n");
      activeSseRes = res;
      req.on("close", () => { sseAbortedOnUpstream = true; });
      return;
    }
    if (req.url === "/api/v1/ping") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pong: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstream.keepAliveTimeout = 60_000;
  upstream.on("connection", () => { upstreamSockets++; });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-gw-ka-"));
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");
  const shellDir = path.join(tmpDir, "shell");
  fs.mkdirSync(shellDir, { recursive: true });
  // Pre-seed remote target so status() binds gateway target to our local upstream server
  fs.writeFileSync(
    path.join(shellDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({ mode: "remote", target: upstreamUrl, clientToken: "tok-test" }), "utf8"),
  );

  let secretChangeCalls = 0;
  const rt = createSetupRuntime({
    app: makeFakeApp(shellDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: async () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "online" }), wake: () => {} }),
    onSecretsChanged: () => { secretChangeCalls++; },
  });

  t.after(async () => {
    try { activeSseRes?.end(); } catch {}
    await rt.shutdown();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const gwUrl = await rt.startGateway();
  await rt.status();
  const initialSecretChanges = secretChangeCalls;
  // Calling status() again when aa.hub did not change must NOT rewrite secrets or invalidate renderer secretCache
  await rt.status();
  assert.equal(secretChangeCalls, initialSecretChanges, "redundant status() must not trigger notifySecretsChanged");

  // 1) Three sequential REST requests must reuse a single upstream keep-alive TCP socket
  upstreamSockets = 0;
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${gwUrl}/api/v1/ping`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { pong: true });
  }
  assert.equal(upstreamSockets, 1, `expected upstream keep-alive socket reuse (saw ${upstreamSockets} TCP connections for 3 sequential REST requests)`);

  // 2) Aborting an SSE client on /api/v1/stream cleans up the upstream proxy request cleanly
  const ac = new AbortController();
  const sseRes = await fetch(`${gwUrl}/api/v1/stream`, { headers: { accept: "text/event-stream" }, signal: ac.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const first = await reader.read();
  assert.ok(new TextDecoder().decode(first.value).includes(": ok"));
  ac.abort();
  await reader.cancel().catch(() => {});
  for (let i = 0; i < 30 && !sseAbortedOnUpstream; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(sseAbortedOnUpstream, true, "client abort on /api/v1/stream must propagate to upstream");
});
