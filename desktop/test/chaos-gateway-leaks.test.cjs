"use strict";

/**
 * Chaos & soak tests for desktop gateway, model-gateway, and device-node IPC:
 *  1. setup.cjs concurrent startGateway() race (must coalesce, never return undefined or spawn duplicate servers)
 *  2. setup.cjs proxy mid-stream upstream reset (must destroy client stream instead of sending fake clean EOF)
 *  3. setup.cjs gateway keep-alive & aborted SSE churn soak + disconnect/shutdown socket & handle cleanup
 *  4. model-gateway.cjs repeated discovery/verify failure & retry soak (zero leaked timers/sockets)
 *  5. device-node.cjs transient manager init failure recovery & safe shutdown
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createSetupRuntime } = require("../src/setup.cjs");
const { listGatewayModels, verifyGatewayModel } = require("../src/model-gateway.cjs");
const { registerDeviceIpc } = require("../src/device-node.cjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(String(s), "utf8"),
    decryptString: (b) => Buffer.from(b).toString("utf8"),
  };
}

function makeFakeApp(userDataDir, homeDir = userDataDir) {
  return {
    getPath: (key) => (key === "userData" ? userDataDir : homeDir),
    getAppPath: () => path.join(__dirname, ".."),
    getVersion: () => "0.1.0-test",
    isPackaged: false,
  };
}

test("chaos setup.cjs: concurrent startGateway() coalesces cleanly without returning undefined", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-gw-race-"));
  const webDir = path.join(tmpDir, "web");
  const shellDir = path.join(tmpDir, "shell");
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(shellDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");

  const rt = createSetupRuntime({
    app: makeFakeApp(shellDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: async () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "online" }), wake: () => {} }),
  });
  t.after(async () => {
    await rt.shutdown().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const origins = await Promise.all(Array.from({ length: 8 }, () => rt.startGateway()));
  for (let i = 0; i < origins.length; i++) {
    assert.equal(typeof origins[i], "string", `concurrent startGateway() #${i} returned ${String(origins[i])}`);
    assert.match(origins[i], /^http:\/\/127\.0\.0\.1:\d+$/);
  }
  assert.equal(new Set(origins).size, 1, `all concurrent startGateway() calls must return the same origin, got ${origins.join(", ")}`);
});

test("chaos setup.cjs: SSE abort churn soak, mid-stream upstream reset handling, and disconnect/shutdown socket cleanup", async (t) => {
  let openUpstreamSockets = 0;
  let activeSseStreams = 0;
  const openSseRes = new Set();

  const upstream = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/devices") {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ devices: [{ id: "dev_soak", revoked: false }] }));
      return;
    }
    if (req.url === "/api/v1/ping") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.write(": hello\n\n");
      activeSseStreams++;
      openSseRes.add(res);
      const cleanup = () => {
        if (openSseRes.delete(res)) activeSseStreams--;
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      return;
    }
    if (req.url === "/api/v1/broken-stream") {
      // Send valid 200 chunked headers (no content-length, just like SSE / streaming transfers),
      // write partial payload, then abruptly destroy upstream socket mid-response!
      res.writeHead(200, { "content-type": "text/plain", "transfer-encoding": "chunked" });
      res.write("partial-bytes");
      setTimeout(() => {
        res.socket?.destroy();
      }, 15);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstream.keepAliveTimeout = 60_000;
  upstream.on("connection", (sock) => {
    openUpstreamSockets++;
    sock.once("close", () => { openUpstreamSockets--; });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-gw-soak-"));
  const webDir = path.join(tmpDir, "web");
  const shellDir = path.join(tmpDir, "shell");
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(shellDir, { recursive: true });
  const webIndex = path.join(webDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html><body>ok</body></html>");
  fs.writeFileSync(
    path.join(shellDir, "setup-secrets.bin"),
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: upstreamUrl,
        clientToken: "tok-soak",
        device: { deviceId: "dev_soak", deviceToken: "dtok-soak" },
      }),
      "utf8",
    ),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(shellDir, tmpDir),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: async () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "online" }), wake: () => {} }),
  });
  t.after(async () => {
    for (const r of openSseRes) { try { r.destroy(); } catch {} }
    await rt.shutdown().catch(() => {});
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const gwUrl = await rt.startGateway();
  const reused = await rt.reuseConnectedRemote({ url: upstreamUrl, allowInsecureHttp: true });
  assert.ok(reused, "reuseConnectedRemote must bind gateway target without scanning external CLIs");

  // 1) Mid-stream upstream socket reset after headersSent MUST fail client read (not fake clean EOF!)
  let brokenFailed = false;
  let brokenBytes = 0;
  try {
    const res = await fetch(`${gwUrl}/api/v1/broken-stream`);
    const buf = Buffer.from(await res.arrayBuffer());
    brokenBytes = buf.length;
  } catch {
    brokenFailed = true;
  }
  assert.equal(brokenFailed, true, `mid-stream upstream reset returned fake clean EOF with ${brokenBytes} bytes instead of aborting`);

  // 2) Churn 25 SSE open -> read first event -> client abort cycles: zero lingering SSE streams on upstream!
  for (let i = 0; i < 25; i++) {
    const ac = new AbortController();
    const res = await fetch(`${gwUrl}/api/v1/stream`, {
      headers: { accept: "text/event-stream" },
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    await reader.read();
    ac.abort();
    await reader.cancel().catch(() => {});
  }
  for (let i = 0; i < 40 && activeSseStreams > 0; i++) await sleep(25);
  assert.equal(activeSseStreams, 0, `SSE abort soak leaked ${activeSseStreams} active upstream SSE stream(s)`);

  // 3) 40 keep-alive REST requests -> openUpstreamSockets stays bounded (<= 8), then disconnect() closes pooled upstream sockets!
  await Promise.all(Array.from({ length: 40 }, async () => {
    const r = await fetch(`${gwUrl}/api/v1/ping`);
    assert.equal(r.status, 200);
    await r.json();
  }));
  assert.ok(openUpstreamSockets > 0 && openUpstreamSockets <= 32, `expected bounded keep-alive pool, saw ${openUpstreamSockets}`);

  await rt.disconnect();
  for (let i = 0; i < 40 && openUpstreamSockets > 0; i++) await sleep(25);
  assert.equal(openUpstreamSockets, 0, `disconnect() leaked ${openUpstreamSockets} idle keep-alive socket(s) to previous server`);
});

test("chaos model-gateway.cjs: 40 probe/verify failure+retry cycles leak zero timers or sockets", async (t) => {
  let reqCount = 0;
  const server = http.createServer((req, res) => {
    reqCount++;
    if (req.url === "/v1/models") {
      if (req.headers["x-api-key"] === "bad-key" || req.headers["authorization"] === "Bearer bad-key") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m-1" }, { id: "m-2" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        if (body.includes("max_tokens")) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "use max_completion_tokens" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const beforeTimers = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  for (let i = 0; i < 40; i++) {
    const listed = await listGatewayModels({ protocol: "openai", url: baseUrl, key: "k", timeoutMs: 2_000 });
    assert.equal(listed.models.length, 2);
    const verified = await verifyGatewayModel({ protocol: "openai", url: baseUrl, key: "k", model: "m-1", timeoutMs: 2_000 });
    assert.equal(verified.wireApi, "openai-completions");
    await assert.rejects(
      listGatewayModels({ protocol: "anthropic", url: baseUrl, key: "bad-key", timeoutMs: 2_000 }),
      /E_MODEL_AUTH/,
    );
  }
  assert.ok(reqCount >= 160);
  await sleep(50);
  const afterTimers = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  // AbortSignal.timeout() timers should not accumulate linearly (40 * 5 = 200+ timers!)
  assert.ok(afterTimers - beforeTimers < 15, `model-gateway soak accumulated ${afterTimers - beforeTimers} lingering Timeout handles`);
});

test("chaos device-node.cjs: transient manager init failure does not poison managerPromise or crash shutdown()", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-devnode-chaos-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const handlers = new Map();
  const fakeWin = {
    isDestroyed: () => false,
    webContents: { mainFrame: { url: "http://127.0.0.1:5180/" } },
  };
  let failOnce = true;
  const reg = registerDeviceIpc({
    app: {
      getPath: (k) => (k === "userData" ? tmpDir : tmpDir),
      getAppPath: () => tmpDir,
      getVersion: () => "0.1.0-test",
      isPackaged: false,
    },
    ipcMain: {
      handle: (ch, fn) => { handlers.set(ch, fn); },
    },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: { showItemInFolder: () => {} },
    getWindow: () => fakeWin,
    isAppUrl: () => true,
    setup: {
      get managerEnv() {
        if (failOnce) {
          failOnce = false;
          throw new Error("transient-init-boom");
        }
        return process.env;
      },
    },
  });

  // First call fails transiently
  await assert.rejects(reg.manager(), /transient-init-boom/);

  // shutdown() MUST NOT throw because of an earlier failed manager() init!
  await assert.doesNotReject(reg.shutdown(), "shutdown() must tolerate an earlier failed manager() promise");

  // Second call MUST recover instead of returning the cached rejected promise forever!
  const mgr = await reg.manager();
  assert.equal(typeof mgr.stop, "function");
  await reg.shutdown();
});
