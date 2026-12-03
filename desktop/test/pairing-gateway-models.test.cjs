"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  normalizeGatewayBaseUrl,
  sameGatewayUrl,
  buildModelListCandidates,
  listGatewayModels,
  verifyGatewayModel,
} = require("../src/model-gateway.cjs");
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

test("normalizeGatewayBaseUrl & sameGatewayUrl handle pasted endpoints, query/hash, double slashes, casing, and Anthropic /v1 canonicalization", () => {
  // Backward-compatible 1-arg behavior preserved
  assert.equal(normalizeGatewayBaseUrl("https://api.anthropic.com/v1/messages"), "https://api.anthropic.com/v1");
  // Query strings / hash fragments on pasted full endpoint URLs & double slashes
  assert.equal(normalizeGatewayBaseUrl("https://api.openai.com/v1//chat/completions?foo=bar#top"), "https://api.openai.com/v1");
  assert.equal(normalizeGatewayBaseUrl("https://api.anthropic.com/v1/messages?beta=true"), "https://api.anthropic.com/v1");
  assert.equal(normalizeGatewayBaseUrl("https://openrouter.ai/api/v1/chat/completions#section"), "https://openrouter.ai/api/v1");
  assert.equal(normalizeGatewayBaseUrl("  https://generativelanguage.googleapis.com/v1beta/openai/chat/completions/  "), "https://generativelanguage.googleapis.com/v1beta/openai");

  // Protocol-aware canonicalization: Anthropic strips trailing /v1 so @anthropic-ai/sdk never hits /v1/v1/messages
  assert.equal(normalizeGatewayBaseUrl("https://api.anthropic.com/v1/messages", "anthropic"), "https://api.anthropic.com");
  assert.equal(normalizeGatewayBaseUrl("https://api.anthropic.com/v1/", "anthropic"), "https://api.anthropic.com");
  assert.equal(normalizeGatewayBaseUrl("https://api.deepseek.com/anthropic/v1/messages", "anthropic"), "https://api.deepseek.com/anthropic");
  // Non-v1 Anthropic version paths (e.g. /v2) are preserved
  assert.equal(normalizeGatewayBaseUrl("https://proxy.example.test/v2/messages", "anthropic"), "https://proxy.example.test/v2");

  // Canonical URL equality (case-insensitive origin, default port, Anthropic /v1 equivalence)
  assert.equal(typeof sameGatewayUrl, "function");
  assert.equal(sameGatewayUrl("HTTPS://API.OPENAI.COM:443/v1/", "https://api.openai.com/v1/chat/completions", "openai"), true);
  assert.equal(sameGatewayUrl("https://api.anthropic.com/v1/messages", "https://api.anthropic.com", "anthropic"), true);
  assert.equal(sameGatewayUrl("https://api.openai.com/v1", "https://api.deepseek.com/v1", "openai"), false);
});

test("verifyGatewayModel canonicalizes Anthropic /v1 URLs, supports custom Anthropic proxies, and recovers OpenAI /v1 behind HTML SPA catch-alls", async () => {
  // 1. Anthropic with /v1 or /v1/messages returns canonical effectiveUrl WITHOUT /v1 (prevents /v1/v1/messages in @anthropic-ai/sdk!)
  const anthHits = [];
  const anth = await verifyGatewayModel({
    protocol: "anthropic",
    url: "https://api.anthropic.com/v1/messages",
    key: "sk-ant-test-12345678",
    model: "claude-sonnet-4-5",
    fetchImpl: async (endpoint) => {
      anthHits.push(endpoint);
      if (endpoint === "https://api.anthropic.com/v1/messages") {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "OK" }] }) };
      }
      return { ok: false, status: 404, body: { cancel: async () => {} } };
    },
  });
  assert.deepEqual(anthHits, ["https://api.anthropic.com/v1/messages"]);
  assert.equal(anth.wireApi, "anthropic-messages");
  assert.equal(anth.effectiveUrl, "https://api.anthropic.com", "Anthropic effectiveUrl must strip trailing /v1 so SDKs do not double-prefix /v1/v1/messages");

  // 2. Custom Anthropic subpath proxy exposing /v1beta/messages (not just /v<digits>)
  const anthBetaHits = [];
  const anthBeta = await verifyGatewayModel({
    protocol: "anthropic",
    url: "https://proxy.example.test/v1beta",
    key: "sk-ant-beta-12345678",
    model: "claude-sonnet-4-5",
    fetchImpl: async (endpoint) => {
      anthBetaHits.push(endpoint);
      if (endpoint === "https://proxy.example.test/v1beta/messages") {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "OK" }] }) };
      }
      return { ok: false, status: 404, body: { cancel: async () => {} } };
    },
  });
  assert.equal(anthBetaHits[0], "https://proxy.example.test/v1beta/messages");
  assert.equal(anthBeta.effectiveUrl, "https://proxy.example.test/v1beta");

  // 3. Custom non-versioned Anthropic proxy serving /messages directly (404 on /v1/messages -> falls back to /messages)
  const anthDirect = await verifyGatewayModel({
    protocol: "anthropic",
    url: "https://proxy.example.test/claude",
    key: "sk-ant-direct-12345678",
    model: "claude-sonnet-4-5",
    fetchImpl: async (endpoint) => {
      if (endpoint === "https://proxy.example.test/claude/messages") {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "OK" }] }) };
      }
      return { ok: false, status: 404, body: { cancel: async () => {} } };
    },
  });
  assert.equal(anthDirect.wireApi, "anthropic-messages");
  assert.equal(anthDirect.effectiveUrl, "https://proxy.example.test/claude");

  // 4. OpenAI gateway missing /v1 behind an HTML SPA catch-all (200 text/html on bare /chat/completions) MUST still recover /v1
  const spaHits = [];
  const spaRes = await verifyGatewayModel({
    protocol: "openai",
    url: "https://openrouter.example.test/api",
    key: "sk-or-test-12345678",
    model: "openai/gpt-4.1",
    fetchImpl: async (endpoint) => {
      spaHits.push(endpoint);
      if (endpoint === "https://openrouter.example.test/api/v1/chat/completions") {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({ choices: [{ message: { content: "OK" } }] }),
        };
      }
      // SPA catch-all returns 200 HTML for unknown paths under /api
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        json: async () => { throw new SyntaxError("Unexpected token '<'"); },
      };
    },
  });
  assert.equal(spaRes.wireApi, "openai-completions");
  assert.equal(spaRes.effectiveUrl, "https://openrouter.example.test/api/v1");
  assert.ok(spaHits.includes("https://openrouter.example.test/api/v1/chat/completions"));

  // 5. Empty URL rejects cleanly with E_VALIDATION instead of calling fetch("/v1/messages")
  await assert.rejects(
    verifyGatewayModel({ protocol: "anthropic", url: "   ", key: "sk-ant-12345678", model: "claude-sonnet-4-5" }),
    (err) => err?.message === "E_VALIDATION",
  );
});

test("listGatewayModels supports real HTTP pagination (after_id, next_page, nextPageToken), rejects cross-origin next_page SSRF, and guards pagination cycles", async (t) => {
  let reqLog = [];
  let mode = "next_page_rel";

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    reqLog.push({ path: u.pathname + u.search, auth: req.headers.authorization || "", xApiKey: req.headers["x-api-key"] || "" });
    const send = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (mode === "next_page_rel") {
      if (u.pathname === "/v1/models" && !u.search) {
        return send(200, {
          data: [{ id: "m-1", name: "Model One" }, { id: "" }, { id: "m-1" }],
          next_page: "/v1/models?page=2",
        });
      }
      if (u.pathname === "/v1/models" && u.search === "?page=2") {
        return send(200, {
          data: [{ id: "m-2", name: "Model Two" }],
          next_page: null,
        });
      }
    }

    if (mode === "next_page_ssrf") {
      return send(200, {
        data: [{ id: "safe-m1" }],
        // Malicious cross-origin next_page attempting to exfiltrate Authorization header
        next_page: "http://evil.example.invalid/steal-key",
      });
    }

    if (mode === "gemini_token") {
      if (u.pathname === "/v1beta/models" && !u.searchParams.get("pageToken")) {
        return send(200, {
          models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro" }],
          nextPageToken: "tok_page_2",
        });
      }
      if (u.pathname === "/v1beta/models" && u.searchParams.get("pageToken") === "tok_page_2") {
        return send(200, {
          models: [{ name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash" }],
        });
      }
    }

    if (mode === "cursor_cycle") {
      const after = u.searchParams.get("after_id");
      if (!after) {
        return send(200, { data: [{ id: "c-1" }], has_more: true, last_id: "cur_a" });
      }
      if (after === "cur_a") {
        return send(200, { data: [{ id: "c-2" }], has_more: true, last_id: "cur_b" });
      }
      if (after === "cur_b") {
        // Cycles back to cur_a!
        return send(200, { data: [{ id: "c-3" }], has_more: true, last_id: "cur_a" });
      }
    }

    send(404, { error: "not found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  // 1. Relative next_page pagination + duplicate/empty filtering
  mode = "next_page_rel";
  reqLog = [];
  const r1 = await listGatewayModels({ protocol: "openai", url: `${base}/v1`, key: "sk-test-12345678" });
  assert.deepEqual(r1.models, [
    { id: "m-1", name: "Model One" },
    { id: "m-2", name: "Model Two" },
  ]);
  assert.equal(reqLog.length, 2);

  // 2. Cross-origin next_page MUST NOT be followed (prevents API key exfiltration!)
  mode = "next_page_ssrf";
  reqLog = [];
  const fetchedUrls = [];
  const r2 = await listGatewayModels({
    protocol: "openai",
    url: `${base}/v1`,
    key: "sk-secret-do-not-leak",
    fetchImpl: (u, init) => {
      fetchedUrls.push(String(u));
      return fetch(u, init);
    },
  });
  assert.deepEqual(r2.models, [{ id: "safe-m1" }]);
  assert.equal(fetchedUrls.some((u) => u.includes("evil.example.invalid")), false, "Must NEVER follow cross-origin next_page URLs");

  // 3. Gemini nextPageToken pagination
  mode = "gemini_token";
  reqLog = [];
  const r3 = await listGatewayModels({ protocol: "openai", url: `${base}/v1beta`, key: "AIzaTestKey123456" });
  assert.deepEqual(r3.models, [
    { id: "models/gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    { id: "models/gemini-2.5-flash", name: "Gemini 2.5 Flash" },
  ]);

  // 4. Cursor cycle guard stops immediately when a visited cursor/URL repeats (does not re-fetch cur_a)
  mode = "cursor_cycle";
  reqLog = [];
  const r4 = await listGatewayModels({ protocol: "anthropic", url: base, key: "sk-ant-cycle-1234" });
  assert.deepEqual(r4.models.map((m) => m.id), ["c-1", "c-2", "c-3"]);
  assert.equal(reqLog.length, 3, "Must stop immediately before re-requesting already-visited cursor cur_a");
});

test("listGatewayModels & verifyGatewayModel fast-fail on unreachable/timeout errors instead of repeating 4x-5x timeouts", async () => {
  let listCalls = 0;
  await assert.rejects(
    listGatewayModels({
      protocol: "anthropic",
      url: "https://unreachable.example.test/anthropic/v1",
      key: "sk-ant-12345678",
      fetchImpl: async () => {
        listCalls += 1;
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      },
    }),
    (err) => err?.message === "E_MODEL_UNREACHABLE",
  );
  assert.equal(listCalls, 1, `listGatewayModels should fast-fail on TimeoutError (called ${listCalls} times)`);

  let verifyCalls = 0;
  await assert.rejects(
    verifyGatewayModel({
      protocol: "openai",
      url: "https://unreachable.example.test",
      key: "sk-openai-12345678",
      model: "gpt-4o",
      fetchImpl: async () => {
        verifyCalls += 1;
        const err = new Error("connect ECONNREFUSED 127.0.0.1:1");
        err.cause = { code: "ECONNREFUSED" };
        throw err;
      },
    }),
    (err) => err?.message === "E_MODEL_UNREACHABLE",
  );
  assert.equal(verifyCalls, 1, `verifyGatewayModel should fast-fail on ECONNREFUSED (called ${verifyCalls} times)`);
});

test("setup.cjs configureModel in remote mode persists & syncs to Chief even when local WS is offline, surfaces partial chiefSync errors, and canonicalizes Anthropic /v1 URLs", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-model-remote-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let failChiefPut = false;
  let lastChiefPut = null;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/v1/messages" && req.method === "POST") {
        return send(200, { content: [{ type: "text", text: "OK" }] });
      }
      if (req.url === "/api/v1/server/chief-model" && req.method === "PUT") {
        lastChiefPut = JSON.parse(raw || "{}");
        if (failChiefPut) {
          return send(500, { error: { code: "E_INTERNAL", message: "db write failed" } });
        }
        return send(200, {
          configured: true,
          protocol: lastChiefPut.protocol,
          wireApi: lastChiefPut.wireApi,
          baseUrl: lastChiefPut.baseUrl,
          primaryModel: lastChiefPut.primaryModel,
          models: lastChiefPut.models,
          hasApiKey: true,
          updatedAt: Date.now(),
          chiefOnline: true,
        });
      }
      if (req.url === "/api/v1/digest/settings/gateway-sync") {
        return send(200, { ok: true });
      }
      send(404, { error: { code: "E_NOT_FOUND" } });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const srvPort = server.address().port;
  const base = `http://127.0.0.1:${srvPort}`;

  // Seed remote mode with a device whose WebSocket manager is currently OFFLINE (never reaches "online")!
  const secretsFile = path.join(userDataDir, "setup-secrets.bin");
  fs.writeFileSync(
    secretsFile,
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: base,
        clientToken: "aat_remote_client_token_12345678",
        device: { deviceId: "dev_mac_1", deviceToken: "aat_dev_1", hubUrl: `ws://127.0.0.1:${srvPort}/api/v1/link` },
        agentIds: [],
      }),
      "utf8",
    ),
  );

  // Manager whose WS stays "backoff" (offline) — simulating flaky WS while HTTP API works!
  let startCalls = 0;
  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({
      stop: async () => {},
      start: async () => { startCalls += 1; },
      status: () => ({ state: "backoff" }),
    }),
    machineFingerprint: "fp-test-mac",
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Even with manager WS offline, configureModel MUST NOT hang 15s and throw E_DEVICE_OFFLINE;
  //    it MUST save canonical Anthropic URL (no /v1), sync to Chief over HTTP, and report chiefSync.synced === true!
  const t0 = Date.now();
  const saved = await rt.configureModel({
    protocol: "anthropic",
    url: `${base}/v1/messages`,
    key: "sk-ant-valid-key-12345678",
    model: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-5"],
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 5000, `configureModel should not hang waiting 15s on offline remote WS (took ${elapsed}ms)`);
  assert.equal(saved.url, base, "Anthropic /v1/messages must canonicalize to bare base URL without /v1");
  assert.equal(saved.wireApi, "anthropic-messages");
  assert.equal(saved.chiefSync?.synced, true);
  assert.equal(lastChiefPut?.baseUrl, base, "Chief must receive canonical Anthropic baseUrl without /v1");
  assert.deepEqual(lastChiefPut?.models, ["claude-sonnet-4-5", "claude-opus-4-5"]);

  // 2. Subsequent configureModel with pasted /v1 suffix and omitted key MUST reuse saved key cleanly
  //    and surface partial chiefSync failure (HTTP 500) instead of swallowing it silently!
  failChiefPut = true;
  const saved2 = await rt.configureModel({
    protocol: "anthropic",
    url: `${base}/v1`,
    model: "claude-opus-4-5",
    models: ["claude-opus-4-5", "claude-sonnet-4-5"],
  });
  assert.equal(saved2.url, base);
  assert.equal(saved2.chiefSync?.synced, false);
  assert.equal(saved2.chiefSync?.status, 500);
  assert.equal(saved2.chiefSync?.error, "E_INTERNAL");
});

test("desktop model-gateway.cjs canonical URLs align with Chief runtime agents/runtime/models.mjs candidate discovery", async () => {
  const { pathToFileURL } = require("node:url");
  const chiefModels = await import(
    pathToFileURL(path.resolve(__dirname, "..", "..", "agents", "runtime", "models.mjs")).href
  );

  const pairs = [
    { raw: "https://api.anthropic.com/v1/messages", protocol: "anthropic", chiefProto: "anthropic-messages", expectedFirst: "https://api.anthropic.com/v1/models" },
    { raw: "https://api.deepseek.com/anthropic/v1", protocol: "anthropic", chiefProto: "anthropic-messages", expectedFirst: "https://api.deepseek.com/anthropic/v1/models" },
    { raw: "https://api.openai.com/v1/responses", protocol: "openai", chiefProto: "openai-responses", expectedFirst: "https://api.openai.com/v1/models" },
    { raw: "https://openrouter.ai/api/v1/chat/completions", protocol: "openai", chiefProto: "openai-completions", expectedFirst: "https://openrouter.ai/api/v1/models" },
    { raw: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", protocol: "openai", chiefProto: "openai-completions", expectedFirst: "https://generativelanguage.googleapis.com/v1beta/openai/models" },
    { raw: "https://litellm.example.test/tenant/v1/chat/completions", protocol: "openai", chiefProto: "openai-completions", expectedFirst: "https://litellm.example.test/tenant/v1/models" },
  ];

  for (const tc of pairs) {
    const canonical = normalizeGatewayBaseUrl(tc.raw, tc.protocol);
    const deskCands = buildModelListCandidates(canonical, tc.protocol);
    const chiefCands = chiefModels.modelListCandidates(canonical, tc.chiefProto);
    assert.equal(deskCands[0], tc.expectedFirst, `Desktop first candidate mismatch for ${tc.raw}`);
    assert.equal(chiefCands[0], tc.expectedFirst, `Chief runtime first candidate mismatch for ${tc.raw} (canonical=${canonical})`);
    assert.ok(!deskCands.some((u) => u.includes("/v1/v1")), `Desktop must not emit /v1/v1 for ${tc.raw}`);
    assert.ok(!chiefCands.some((u) => u.includes("/v1/v1")), `Chief runtime must not emit /v1/v1 for ${tc.raw}`);
  }
});
