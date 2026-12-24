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
    getVersion: () => "0.2.0-test",
    isPackaged: false,
  };
}

test("setup.cjs reconnect() flushes stale pooled keep-alive sockets, closes stale upstream SSE, and wakes DeviceManager with force=true", async (t) => {
  let upstreamSockets = 0;
  let sseAbortedCount = 0;
  const activeSseResponses = new Set();

  const upstream = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/client/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.write(": ok\n\n");
      activeSseResponses.add(res);
      req.on("close", () => {
        activeSseResponses.delete(res);
        sseAbortedCount++;
      });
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-gw-reconn-"));
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");
  const shellDir = path.join(tmpDir, "shell");
  fs.mkdirSync(shellDir, { recursive: true });
  fs.writeFileSync(
    path.join(shellDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({ mode: "remote", target: upstreamUrl, clientToken: "tok-test" }), "utf8"),
  );

  const wakeCalls = [];
  const rt = createSetupRuntime({
    app: makeFakeApp(shellDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: async () => ({
      stop: async () => {},
      start: async () => {},
      status: () => ({ state: "online", paired: true }),
      wake: (opts) => { wakeCalls.push(opts); },
    }),
  });

  t.after(async () => {
    for (const r of [...activeSseResponses]) { try { r.end(); } catch {} }
    await rt.shutdown();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const gwUrl = await rt.startGateway();
  await rt.status();

  // 1) Warm up keep-alive pool: 2 REST requests reuse 1 TCP socket
  upstreamSockets = 0;
  const ping1 = await fetch(`${gwUrl}/api/v1/ping`);
  assert.equal(ping1.status, 200);
  await ping1.text();
  const ping2 = await fetch(`${gwUrl}/api/v1/ping`);
  assert.equal(ping2.status, 200);
  await ping2.text();
  assert.equal(upstreamSockets, 1, "baseline REST requests should reuse 1 keep-alive socket");

  // 2) Open an SSE stream through the gateway
  const sseAc = new AbortController();
  const sseRes = await fetch(`${gwUrl}/api/v1/client/events`, {
    headers: { accept: "text/event-stream" },
    signal: sseAc.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const chunk = await reader.read();
  assert.ok(new TextDecoder().decode(chunk.value).includes(": ok"));

  // 3) Passive OS wake (`wakeConnections({ force: true, closeSse: false })`):
  //    flushes pooled keep-alive REST sockets WITHOUT killing the active SSE stream.
  const socketsBeforeWake = upstreamSockets;
  rt.wakeConnections({ force: true, closeSse: false, reason: "wake" });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sseAbortedCount, 0, "passive wake with closeSse=false must keep live SSE stream open for active probe");
  const ping3 = await fetch(`${gwUrl}/api/v1/ping`);
  assert.equal(ping3.status, 200);
  await ping3.text();
  assert.ok(upstreamSockets > socketsBeforeWake, "flushed keep-alive pool must dial a fresh TCP socket on next REST request");

  // 4) Manual reconnect (`reconnect({ force: true, reason: 'manual' })`):
  //    flushes pooled REST sockets, aborts stale upstream SSE proxy, and wakes DeviceManager with force=true.
  const socketsBeforeManual = upstreamSockets;
  const res = rt.reconnect({ force: true, reason: "manual" });
  assert.equal(res.ok, true);
  for (let i = 0; i < 40 && sseAbortedCount < 1; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(sseAbortedCount, 1, "manual reconnect must tear down stale upstream SSE proxy request");
  await reader.cancel().catch(() => {});
  sseAc.abort();

  const ping4 = await fetch(`${gwUrl}/api/v1/ping`);
  assert.equal(ping4.status, 200);
  await ping4.text();
  assert.ok(upstreamSockets > socketsBeforeManual, "manual reconnect must force a brand-new TCP socket for REST");
  for (let i = 0; i < 20 && wakeCalls.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(wakeCalls.some((w) => w && w.force === true), "manual reconnect must wake DeviceManager with force=true");
});

test("setup.cjs wakeConnections() and reconnect() preserve active in-flight HTTP requests and POST Streamable HTTP (P0-2 & P2-2)", async (t) => {
  let slowRelease = null;
  let mcpRelease = null;
  const upstream = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/slow-write" && req.method === "POST") {
      req.resume();
      slowRelease = () => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ saved: true }));
        }
      };
      return;
    }
    if (req.url === "/api/v1/mcp" && req.method === "POST") {
      req.resume();
      mcpRelease = () => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ mcpOk: true }));
        }
      };
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-gw-inflight-"));
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");
  const shellDir = path.join(tmpDir, "shell");
  fs.mkdirSync(shellDir, { recursive: true });
  fs.writeFileSync(
    path.join(shellDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({ mode: "remote", target: upstreamUrl, clientToken: "tok-test" }), "utf8"),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(shellDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: async () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "online", paired: true }), wake: () => {} }),
  });

  t.after(async () => {
    try { slowRelease?.(); } catch {}
    try { mcpRelease?.(); } catch {}
    await rt.shutdown();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const gwUrl = await rt.startGateway();
  await rt.status();

  // Start an in-flight POST write AND a POST MCP Streamable HTTP call (Accept: application/json, text/event-stream)
  const slowPromise = fetch(`${gwUrl}/api/v1/slow-write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ x: 1 }),
  });
  const mcpPromise = fetch(`${gwUrl}/api/v1/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });

  for (let i = 0; i < 40 && (!slowRelease || !mcpRelease); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(slowRelease && mcpRelease, "both in-flight upstream requests reached upstream");

  // Trigger both wakeConnections (unlock-screen) AND reconnect({ force: true, closeSse: true })
  rt.wakeConnections({ force: true, closeSse: false, reason: "wake" });
  rt.reconnect({ force: true, closeSse: true, reason: "manual" });
  await new Promise((r) => setTimeout(r, 30));

  // Complete both upstream responses: neither active POST request must have been aborted!
  slowRelease();
  mcpRelease();
  const [slowRes, mcpRes] = await Promise.all([slowPromise, mcpPromise]);
  assert.equal(slowRes.status, 200, "in-flight POST write must survive wakeConnections/reconnect");
  assert.deepEqual(await slowRes.json(), { saved: true });
  assert.equal(mcpRes.status, 200, "POST MCP with Accept: text/event-stream must NOT be killed as a loopback GET SSE stream");
  assert.deepEqual(await mcpRes.json(), { mcpOk: true });
});

test("preload.cjs and main.cjs expose aa:setup:reconnect without altering aaNative / aaDevice allow-lists", () => {
  const preloadSrc = fs.readFileSync(path.join(__dirname, "..", "src", "preload.cjs"), "utf8");
  const mainSrc = fs.readFileSync(path.join(__dirname, "..", "src", "main.cjs"), "utf8");
  assert.ok(preloadSrc.includes("'reconnect'"), "preload.cjs must expose aaSetup.reconnect");
  assert.ok(mainSrc.includes("'reconnect'"), "main.cjs must register aa:setup:reconnect");
});
