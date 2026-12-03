"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  normalizeGatewayBaseUrl,
  buildModelListCandidates,
  listGatewayModels,
  verifyGatewayModel,
} = require("../src/model-gateway.cjs");
const { createSetupRuntime } = require("../src/setup.cjs");
const { createBootstrapAgentManager } = require("../src/bootstrap-agent.cjs");

test("normalizeGatewayBaseUrl strips accidentally pasted endpoint suffixes cleanly", () => {
  assert.equal(normalizeGatewayBaseUrl("https://api.deepseek.com/v1/chat/completions/"), "https://api.deepseek.com/v1");
  assert.equal(normalizeGatewayBaseUrl("https://api.openai.com/v1/responses"), "https://api.openai.com/v1");
  assert.equal(normalizeGatewayBaseUrl("https://api.anthropic.com/v1/messages"), "https://api.anthropic.com/v1");
  assert.equal(normalizeGatewayBaseUrl("https://openrouter.ai/api/v1/models"), "https://openrouter.ai/api/v1");
  assert.equal(normalizeGatewayBaseUrl("https://open.bigmodel.cn/api/paas/v4/"), "https://open.bigmodel.cn/api/paas/v4");
});

test("buildModelListCandidates covers all major gateway URL patterns without duplicate /v1/v1", () => {
  assert.deepEqual(
    buildModelListCandidates("https://api.anthropic.com", "anthropic").slice(0, 2),
    ["https://api.anthropic.com/v1/models", "https://api.anthropic.com/models"],
  );
  const anthV1 = buildModelListCandidates("https://api.anthropic.com/v1", "anthropic");
  assert.equal(anthV1[0], "https://api.anthropic.com/v1/models");
  assert.ok(!anthV1.some((u) => u.includes("/v1/v1")), "Must never generate /v1/v1/models");

  const dsAnthV1 = buildModelListCandidates("https://api.deepseek.com/anthropic/v1", "anthropic");
  assert.equal(dsAnthV1[0], "https://api.deepseek.com/anthropic/v1/models");
  assert.ok(dsAnthV1.includes("https://api.deepseek.com/v1/models"), "Multi-segment /anthropic/v1 must strip down to root /v1/models");

  const qwen = buildModelListCandidates("https://dashscope.aliyuncs.com/compatible-mode/v1", "openai");
  assert.equal(qwen[0], "https://dashscope.aliyuncs.com/compatible-mode/v1/models");

  const zhipu = buildModelListCandidates("https://open.bigmodel.cn/api/paas/v4", "openai");
  assert.equal(zhipu[0], "https://open.bigmodel.cn/api/paas/v4/models");

  const gemini = buildModelListCandidates("https://generativelanguage.googleapis.com/v1beta/openai", "openai");
  assert.equal(gemini[0], "https://generativelanguage.googleapis.com/v1beta/openai/models");

  const customPrefix = buildModelListCandidates("https://gw.example.com/tenant", "openai");
  assert.deepEqual(customPrefix.slice(0, 2), [
    "https://gw.example.com/tenant/models",
    "https://gw.example.com/tenant/v1/models",
  ]);

  const ollama = buildModelListCandidates("http://127.0.0.1:11434", "openai");
  assert.equal(ollama[0], "http://127.0.0.1:11434/v1/models");
  assert.ok(ollama.includes("http://127.0.0.1:11434/api/tags"));
});

test("listGatewayModels handles Anthropic x-api-key + cursor pagination, Bearer proxy fallback, and large OpenRouter catalogs", async () => {
  // 1. Official Anthropic: sends x-api-key WITHOUT conflicting Authorization header and follows has_more pagination
  const anthSeen = [];
  const anthRes = await listGatewayModels({
    protocol: "anthropic",
    url: "https://api.anthropic.com",
    key: "sk-ant-test-123456",
    fetchImpl: async (url, opts) => {
      anthSeen.push({ url, headers: opts.headers });
      assert.equal(opts.headers["x-api-key"], "sk-ant-test-123456");
      assert.equal(opts.headers["anthropic-version"], "2023-06-01");
      assert.equal(opts.headers.authorization, undefined, "Must not send conflicting Authorization header on primary Anthropic attempt");
      if (!url.includes("after_id=")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }],
            has_more: true,
            last_id: "claude-sonnet-4-5",
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "claude-opus-4-5", display_name: "Claude Opus 4.5" }],
          has_more: false,
        }),
      };
    },
  });
  assert.deepEqual(anthRes.models, [
    { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
    { id: "claude-opus-4-5", name: "Claude Opus 4.5" },
  ]);
  assert.equal(anthSeen.length, 2);

  // 2. Bearer-only Anthropic proxy / DeepSeek /anthropic fallback retries with Authorization: Bearer on 401
  const proxyRes = await listGatewayModels({
    protocol: "anthropic",
    url: "https://api.deepseek.com/anthropic",
    key: "sk-ds-test-123456",
    fetchImpl: async (url, opts) => {
      if (url.includes("/anthropic/")) {
        return { ok: false, status: 404, body: { cancel: async () => {} } };
      }
      if (!opts.headers.authorization) {
        return { ok: false, status: 401, body: { cancel: async () => {} } };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
        }),
      };
    },
  });
  assert.deepEqual(proxyRes.models.map((m) => m.id), ["deepseek-chat", "deepseek-reasoner"]);

  // 3. Large OpenRouter-style catalog (> 200 models) is NOT prematurely truncated at 200
  const bigRows = Array.from({ length: 260 }, (_, idx) => ({ id: `vendor/model-${idx}`, name: `Model ${idx}` }));
  const openRouterRes = await listGatewayModels({
    protocol: "openai",
    url: "https://openrouter.ai/api/v1",
    key: "sk-or-test-123456",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: bigRows }) }),
  });
  assert.equal(openRouterRes.models.length, 260);

  // 4. Ollama /api/tags fallback (`{ models: [{ name, model }] }`)
  const ollamaRes = await listGatewayModels({
    protocol: "openai",
    url: "http://127.0.0.1:11434",
    key: "ollama-local-key",
    fetchImpl: async (url) => {
      if (!url.endsWith("/api/tags")) return { ok: false, status: 404, body: { cancel: async () => {} } };
      return { ok: true, status: 200, json: async () => ({ models: [{ name: "qwen2.5:14b", model: "qwen2.5:14b" }] }) };
    },
  });
  assert.deepEqual(ollamaRes.models, [{ id: "qwen2.5:14b" }]);
});

test("verifyGatewayModel handles OpenAI missing /v1, GPT-5 max_completion_tokens retry, Responses-only gateways, and Anthropic Bearer fallback", async () => {
  // 1. OpenAI missing /v1 auto-recovers /v1/responses and returns canonical effectiveUrl
  const oaiRes = await verifyGatewayModel({
    protocol: "openai",
    url: "https://api.openai.com",
    key: "sk-openai-123456",
    model: "gpt-5",
    fetchImpl: async (url) => {
      if (url === "https://api.openai.com/v1/responses") {
        return { ok: true, status: 200, json: async () => ({ object: "response", output: [] }) };
      }
      return { ok: false, status: 404, body: { cancel: async () => {} } };
    },
  });
  assert.equal(oaiRes.wireApi, "openai-responses");
  assert.equal(oaiRes.effectiveUrl, "https://api.openai.com/v1");

  // 2. Third-party proxy serving GPT-5/o3 rejecting `max_tokens` retries with `max_completion_tokens`
  const seenBodies = [];
  const o3Res = await verifyGatewayModel({
    protocol: "openai",
    url: "https://proxy.example.test/v1",
    key: "sk-proxy-123456",
    model: "o3",
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      seenBodies.push(body);
      if ("max_tokens" in body) {
        return { ok: false, status: 400, body: { cancel: async () => {} } };
      }
      assert.ok("max_completion_tokens" in body);
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "OK" } }] }) };
    },
  });
  assert.equal(o3Res.wireApi, "openai-completions");
  assert.equal(seenBodies.length, 2);

  // 3. Anthropic Bearer-only proxy retries with Authorization: Bearer on 401
  const anthProxy = await verifyGatewayModel({
    protocol: "anthropic",
    url: "https://anth-proxy.example.test",
    key: "sk-anth-proxy-1234",
    model: "claude-sonnet-4-5",
    fetchImpl: async (_url, opts) => {
      if (!opts.headers.authorization) return { ok: false, status: 401, body: { cancel: async () => {} } };
      return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "OK" }] }) };
    },
  });
  assert.equal(anthProxy.wireApi, "anthropic-messages");
});

test("setup.cjs listModels + configureModel persists ALL selected models and syncs full list to server Chief", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-models-e2e-"));
  const userDataDir = path.join(tmpDir, "userdata");
  fs.mkdirSync(userDataDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let syncedChiefBody = null;
  const mockServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/v1/models" && req.method === "GET") {
        return send(200, {
          data: [
            { id: "deepseek-chat", name: "DeepSeek Chat" },
            { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
          ],
        });
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        return send(200, { choices: [{ message: { content: "OK" } }] });
      }
      if (req.url === "/api/v1/server/chief-model" && req.method === "PUT") {
        syncedChiefBody = JSON.parse(raw || "{}");
        return send(200, {
          configured: true,
          protocol: syncedChiefBody.protocol,
          wireApi: syncedChiefBody.wireApi,
          baseUrl: syncedChiefBody.baseUrl,
          primaryModel: syncedChiefBody.primaryModel,
          models: syncedChiefBody.models,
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

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${mockServer.address().port}`;

  // Seed remote mode coordinates in setup-secrets BEFORE configuring model via QuickApiModal (`skipAutoLocal: true`)
  const rt = createSetupRuntime({
    app: {
      getPath: (key) => (key === "userData" ? userDataDir : os.homedir()),
      getVersion: () => "0.1.0-test",
      isPackaged: false,
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(String(s), "utf8"),
      decryptString: (b) => Buffer.from(b).toString("utf8"),
    },
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => mockServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Fetch models from gateway
  const listed = await rt.listModels({ protocol: "openai", url: `${base}/v1`, key: "sk-deepseek-12345678" });
  assert.deepEqual(listed.models.map((m) => m.id), ["deepseek-chat", "deepseek-reasoner"]);

  // 2. Configure with ALL fetched models (QuickApiModal path: `skipAutoLocal: true`)
  const saved = await rt.configureModel({
    protocol: "openai",
    url: `${base}/v1`,
    key: "sk-deepseek-12345678",
    model: "deepseek-reasoner",
    models: ["deepseek-reasoner", "deepseek-chat"],
    skipAutoLocal: true,
  });
  assert.deepEqual(saved.models, ["deepseek-reasoner", "deepseek-chat"]);

  // 3. Subsequent listModels with key omitted reuses saved key
  const relisted = await rt.listModels({ protocol: "openai", url: `${base}/v1` });
  assert.deepEqual(relisted.models.map((m) => m.id), ["deepseek-chat", "deepseek-reasoner"]);

  // 4. Once connected to remote server, syncModelToServer pushes the FULL selected model list to Chief (never truncated to 1)
  const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, "setup-secrets.bin"), "utf8"));
  persisted.mode = "remote";
  persisted.target = base;
  persisted.clientToken = "aat_remote_valid_token_123456";
  fs.writeFileSync(path.join(userDataDir, "setup-secrets.bin"), Buffer.from(JSON.stringify(persisted), "utf8"));

  const syncRes = await rt.syncModelToServer();
  assert.equal(syncRes.synced, true);
  assert.ok(syncedChiefBody, "Chief model sync should have been called");
  assert.equal(syncedChiefBody.primaryModel, "deepseek-reasoner");
  assert.deepEqual(syncedChiefBody.models, ["deepseek-reasoner", "deepseek-chat"]);
});

test("bootstrap-agent supports OpenAI Responses API wireApi and tool calls", async () => {
  const events = [];
  const seenUrls = [];
  let turn = 0;

  const manager = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => ({
        protocol: "openai",
        wireApi: "openai-responses",
        url: "https://api.openai.com/v1",
        key: "sk-openai-responses-123456",
        model: "gpt-5",
      }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: true, model: "gpt-5" } }),
    },
    emitEvent: (evt) => events.push(evt),
    fetchImpl: async (url, opts) => {
      seenUrls.push(url);
      turn += 1;
      const body = JSON.parse(opts.body);
      assert.ok(Array.isArray(body.input), "Responses API must send input array");
      if (turn === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: "response",
            output: [{ type: "function_call", call_id: "call_1", name: "scan_local_env", arguments: "{}" }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: "response",
          output: [{ type: "message", content: [{ type: "output_text", text: "你好，已扫描完成！" }] }],
        }),
      };
    },
  });

  const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "api" });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (events.some((e) => e.type === "assistant_message" && e.text.includes("已扫描完成"))) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  manager.close({ sessionId });

  assert.ok(seenUrls.every((u) => u === "https://api.openai.com/v1/responses"));
  assert.ok(events.some((e) => e.type === "tool_done" && e.tool === "scan_local_env" && e.ok === true));
  assert.ok(events.some((e) => e.type === "assistant_message" && e.text.includes("已扫描完成")));
});
