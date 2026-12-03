"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createBootstrapAgentManager } = require("../src/bootstrap-agent.cjs");

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

async function waitForThinkingFalse(events, afterIndex = 0, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let i = afterIndex; i < events.length; i++) {
      if (events[i].type === "thinking" && events[i].active === false) return i;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for thinking:false");
}

test("Bug H: install_remote_server forwards publicIp through resolveSshArgs to provisionServer", async () => {
  const events = [];
  let capturedProvisionInput = null;
  let step = 0;

  const manager = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => ({
        protocol: "openai",
        url: "https://mock-llm.local/v1",
        key: "sk-test-key-12345",
        model: "gpt-test",
      }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      provisionServer: async (input) => {
        capturedProvisionInput = input;
        return {
          ok: true,
          url: "https://203.0.113.44",
          deviceCode: "DEV-PUB-1",
          clientCode: "MOB-PUB-1",
          tlsMode: "ip-https",
          chiefInstalled: true,
          healthCheck: { reachable: true, remoteHealthy: true, checkedUrl: "https://203.0.113.44/healthz", latencyMs: 12 },
        };
      },
    },
    fetchImpl: async () => {
      step++;
      if (step === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: "tc_pub_1",
                  type: "function",
                  function: {
                    name: "install_remote_server",
                    arguments: JSON.stringify({ host: "10.0.0.5", user: "root", publicIp: "203.0.113.44" }),
                  },
                }],
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "done" } }] }),
      };
    },
    emitEvent: (evt) => events.push(evt),
  });

  const { sessionId } = await manager.start({ mode: "install-remote", lang: "en", engine: "api" });
  await waitForThinkingFalse(events);
  await manager.close({ sessionId });

  assert.ok(capturedProvisionInput, "provisionServer must be called");
  assert.equal(capturedProvisionInput.publicIp, "203.0.113.44", "publicIp must be forwarded from install_remote_server");
});

test("Bug I1: HTTP 429/500 LLM errors leave strictly valid alternating history so follow-up send() succeeds on Anthropic and OpenAI", async () => {
  for (const protocol of ["anthropic", "openai"]) {
    const events = [];
    const seenBodies = [];
    let callNum = 0;

    const manager = createBootstrapAgentManager({
      setup: {
        getModelConfigInternal: () => ({
          protocol,
          url: "https://mock-llm.local/v1",
          key: "sk-secret-model-key-999999",
          model: protocol === "anthropic" ? "claude-sonnet-4-5" : "gpt-test",
        }),
        status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      },
      fetchImpl: async (_url, opts) => {
        const parsed = JSON.parse(String(opts.body || "{}"));
        seenBodies.push(parsed);
        callNum++;
        // Call 1: return 500 on first turn (before any assistant message)
        if (callNum === 1) {
          return {
            ok: false,
            status: 500,
            text: async () => "upstream error echoing key sk-secret-model-key-999999",
          };
        }
        // Call 2: after user retries, request scan_local_env tool
        if (callNum === 2) {
          if (protocol === "anthropic") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                content: [{ type: "tool_use", id: "tu_scan_1", name: "scan_local_env", input: {} }],
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{
                message: {
                  content: null,
                  tool_calls: [{ id: "tc_scan_1", type: "function", function: { name: "scan_local_env", arguments: "{}" } }],
                },
              }],
            }),
          };
        }
        // Call 3: right after tool_result, return HTTP 429 rate limit!
        if (callNum === 3) {
          return {
            ok: false,
            status: 429,
            text: async () => "rate limit exceeded",
          };
        }
        // Call 4: user sends "continue" -> succeeds
        if (protocol === "anthropic") {
          return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "Recovered cleanly!" }] }) };
        }
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "Recovered cleanly!" } }] }) };
      },
      emitEvent: (evt) => events.push(evt),
    });

    const { sessionId } = await manager.start({ mode: "install-remote", lang: "en", engine: "api" });
    const idx1 = await waitForThinkingFalse(events, 0);

    // Error event must scrub modelCfg.key!
    const err1 = events.find((e) => e.type === "error");
    assert.ok(err1, `${protocol}: expected error event on HTTP 500`);
    assert.ok(!err1.message.includes("sk-secret-model-key-999999"), `${protocol}: model API key must be scrubbed from error message`);

    // Retry after turn-1 500
    await manager.send({ sessionId, text: "please retry" });
    const idx2 = await waitForThinkingFalse(events, idx1 + 1);

    // Check Call 2 messages: must NOT have consecutive user messages
    const call2Msgs = seenBodies[1].messages.filter((m) => m.role !== "system");
    for (let i = 1; i < call2Msgs.length; i++) {
      assert.notEqual(
        `${call2Msgs[i - 1].role}:${call2Msgs[i].role}`,
        "user:user",
        `${protocol}: must never have consecutive user messages after 500 error`,
      );
    }

    // Retry after post-tool 429
    await manager.send({ sessionId, text: "continue please" });
    await waitForThinkingFalse(events, idx2 + 1);

    const call4Msgs = seenBodies[3].messages.filter((m) => m.role !== "system");
    // Before the final user message ("continue please"), there MUST be an assistant message (never raw tool_result -> user)
    assert.equal(call4Msgs[call4Msgs.length - 1].role, "user");
    assert.equal(call4Msgs[call4Msgs.length - 2].role, "assistant", `${protocol}: must place assistant turn after tool error before next user turn`);
    assert.ok(events.some((e) => e.type === "assistant_message" && e.text === "Recovered cleanly!"));

    await manager.close({ sessionId });
  }
});

test("Bug I2 & I3: malformed tool JSON args do NOT execute tool, missing tool_call.id stays consistent, and OpenAI Responses API full tool loop works", async () => {
  // Part A: OpenAI Chat Completions with malformed JSON args + missing tool_call.id
  let localShellCalled = false;
  const seenChatBodies = [];
  let chatStep = 0;
  const chatEvents = [];

  const mgrChat = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => ({
        protocol: "openai",
        url: "https://mock-llm.local/v1",
        key: "sk-chat-key",
        model: "gpt-test",
      }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
    },
    runLocalShellImpl: async () => {
      localShellCalled = true;
      return { ok: true, exitCode: 0, cwd: "/tmp", stdout: "ran", stderr: "", truncated: false };
    },
    fetchImpl: async (_url, opts) => {
      seenChatBodies.push(JSON.parse(String(opts.body || "{}")));
      chatStep++;
      if (chatStep === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  // Intentionally omit `id` AND supply broken JSON arguments
                  type: "function",
                  function: { name: "run_local_shell", arguments: '{"command": "echo oops' },
                }],
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "Fixed arguments." } }] }),
      };
    },
    emitEvent: (evt) => chatEvents.push(evt),
  });

  const sChat = await mgrChat.start({ mode: "install-remote", lang: "en", engine: "api" });
  await waitForThinkingFalse(chatEvents);
  await mgrChat.close({ sessionId: sChat.sessionId });

  assert.equal(localShellCalled, false, "Tool must NOT execute when JSON arguments are malformed");
  assert.equal(seenChatBodies.length, 2);
  const step2Msgs = seenChatBodies[1].messages;
  const asstMsg = step2Msgs.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
  const toolMsg = step2Msgs.find((m) => m.role === "tool");
  assert.ok(asstMsg && toolMsg);
  assert.ok(asstMsg.tool_calls[0].id, "Generated tool_call id must be written back onto rawAssistantMessage");
  assert.equal(asstMsg.tool_calls[0].id, toolMsg.tool_call_id, "Assistant tool_call.id must match tool.tool_call_id");
  assert.doesNotThrow(() => JSON.parse(asstMsg.tool_calls[0].function.arguments), "Stored tool_call arguments in history must be valid JSON");
  assert.equal(JSON.parse(toolMsg.content).error, "E_INVALID_TOOL_ARGS");

  // Part B: OpenAI Responses API with malformed JSON args + valid follow-up tool call + /v1 fallback
  const seenRespEndpoints = [];
  const seenRespBodies = [];
  let respStep = 0;
  const respEvents = [];
  let setupLocalCalled = false;

  const mgrResp = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => ({
        protocol: "openai",
        wireApi: "openai-responses",
        url: "https://mock-resp.local", // intentionally omit /v1 to test /v1 fallback
        key: "sk-resp-key",
        model: "gpt-5",
      }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
      startLocal: async () => {
        setupLocalCalled = true;
        return { hub: { url: "http://127.0.0.1:8787", token: "tok" }, deviceId: "dev1" };
      },
    },
    fetchImpl: async (url, opts) => {
      seenRespEndpoints.push(url);
      if (url === "https://mock-resp.local/responses") {
        return { ok: false, status: 404, text: async () => "not found", body: { cancel: async () => {} } };
      }
      seenRespBodies.push(JSON.parse(String(opts.body || "{}")));
      respStep++;
      if (respStep === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            output: [{
              type: "function_call",
              call_id: "fc_bad_1",
              name: "setup_local_server",
              arguments: "{broken json",
            }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ output_text: "Responses API ok" }),
      };
    },
    emitEvent: (evt) => respEvents.push(evt),
  });

  const sResp = await mgrResp.start({ mode: "setup-local", lang: "en", engine: "api" });
  await waitForThinkingFalse(respEvents);
  await mgrResp.close({ sessionId: sResp.sessionId });

  assert.equal(setupLocalCalled, false, "setup_local_server must NOT execute when Responses API JSON arguments are malformed");
  assert.ok(seenRespEndpoints.includes("https://mock-resp.local/v1/responses"), "Responses API should fall back to /v1/responses on 404");
  const fcOut = seenRespBodies[1].input.find((x) => x.type === "function_call_output" && x.call_id === "fc_bad_1");
  assert.ok(fcOut);
  assert.equal(JSON.parse(fcOut.output).error, "E_INVALID_TOOL_ARGS");
  const fcCall = seenRespBodies[1].input.find((x) => x.type === "function_call" && x.call_id === "fc_bad_1");
  assert.doesNotThrow(() => JSON.parse(fcCall.arguments), "Responses API function_call.arguments in history must be valid JSON");
});

test("Bug I4 & I5: tool_start scrubs secrets before 72-char truncation, non-user AbortError is not misreported as user abort, and callLocalCli parses fenced JSON", async (t) => {
  // 1. Secret spanning 72-char boundary in run_local_shell must never leak prefix in tool_start detail
  const events1 = [];
  const tokenSecret = "ghp_ABCDEF1234567890SECRETTOKEN999999";
  let turn1 = 0;
  const mgr1 = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => ({ protocol: "openai", url: "https://mock.local/v1", key: "sk-k", model: "m" }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
    },
    runLocalShellImpl: async () => ({ ok: true, exitCode: 0, cwd: "/tmp", stdout: "ok", stderr: "", truncated: false }),
    fetchImpl: async () => {
      turn1++;
      if (turn1 === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: "tc_tok_1",
                  type: "function",
                  function: {
                    name: "run_local_shell",
                    arguments: JSON.stringify({
                      command: `curl -fsSL -H "Accept: application/json" -H "Authorization: Bearer ${tokenSecret}" https://api.github.com/repos/x/y`,
                    }),
                  },
                }],
              },
            }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "ok" } }] }) };
    },
    emitEvent: (e) => events1.push(e),
  });
  const s1 = await mgr1.start({ mode: "install-remote", lang: "en", engine: "api" });
  await waitForThinkingFalse(events1);
  await mgr1.close({ sessionId: s1.sessionId });

  const startEvt = events1.find((e) => e.type === "tool_start" && e.tool === "run_local_shell");
  assert.ok(startEvt);
  assert.ok(!String(startEvt.detail || "").includes("ghp_"), `Token prefix leaked into tool_start detail: ${startEvt.detail}`);

  // 2. Fetch throwing AbortError when user did NOT click Stop -> emits error, NOT aborted
  const events2 = [];
  const mgr2 = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => ({ protocol: "openai", url: "https://mock.local/v1", key: "sk-k", model: "m" }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
    },
    fetchImpl: async () => {
      const e = new Error("The operation was aborted due to timeout");
      e.name = "AbortError";
      throw e;
    },
    emitEvent: (e) => events2.push(e),
  });
  const s2 = await mgr2.start({ mode: "install-remote", lang: "en", engine: "api" });
  await waitForThinkingFalse(events2);
  await mgr2.close({ sessionId: s2.sessionId });
  assert.ok(events2.some((e) => e.type === "error"), "Timeout AbortError without user stop must emit error");
  assert.ok(!events2.some((e) => e.type === "aborted"), "Timeout AbortError without user stop must NOT emit user aborted");

  // 3. callLocalCli extracts fenced JSON even when trailing prose has another JSON object
  const events3 = [];
  const mgr3 = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => null,
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
    },
    runCliImpl: async () => '```json\n{"reply": "Clean reply text", "tool_call": null}\n```\nNote: /healthz returns {"ok": true}',
    emitEvent: (e) => events3.push(e),
  });
  const s3 = await mgr3.start({ mode: "install-remote", lang: "en", engine: "cli", cliId: "claude" });
  await waitForThinkingFalse(events3);
  await mgr3.close({ sessionId: s3.sessionId });
  const msg3 = events3.find((e) => e.type === "assistant_message");
  assert.equal(msg3?.text, "Clean reply text");

  // 4. Real defaultRunLocalShell abort kills SIGTERM-ignoring grandchild
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bs-kill-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const pidFile = path.join(tmpDir, "gc.pid");
  const events4 = [];
  let shellStartedResolve;
  const shellStarted = new Promise((r) => { shellStartedResolve = r; });

  const mgr4 = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => ({ protocol: "openai", url: "https://mock.local/v1", key: "sk-k", model: "m" }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [] }),
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: "tc_gc_1",
              type: "function",
              function: {
                name: "run_local_shell",
                arguments: JSON.stringify({
                  command: `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; sleep 30' & trap 'exit 0' TERM; sleep 30`,
                }),
              },
            }],
          },
        }],
      }),
    }),
    emitEvent: (e) => {
      events4.push(e);
      if (e.type === "tool_start" && e.tool === "run_local_shell") shellStartedResolve();
    },
  });

  const s4 = await mgr4.start({ mode: "install-remote", lang: "en", engine: "api" });
  await shellStarted;
  let gcPid = 0;
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(pidFile)) {
      gcPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (gcPid > 0) break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(gcPid > 0, "Grandchild PID must be recorded");
  await mgr4.stop({ sessionId: s4.sessionId });
  await mgr4.close({ sessionId: s4.sessionId });

  for (let i = 0; i < 30 && isPidAlive(gcPid); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const gcAlive = isPidAlive(gcPid);
  if (gcAlive) {
    try { process.kill(gcPid, "SIGKILL"); } catch { /* cleanup on failure */ }
  }
  assert.equal(gcAlive, false, "defaultRunLocalShell abort must SIGKILL stubborn grandchild processes");
});
