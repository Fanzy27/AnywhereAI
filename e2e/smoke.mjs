// Own E2E harness. See README.md for sources, isolation and controls.
import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { randomUUID, randomBytes } from "node:crypto";
import { get as httpGet, request as httpRequest } from "node:http";
import WebSocket from "ws";
import { bootCore } from "../server/core/src/boot.ts";
import { startEmbedded } from "../server/core/src/db/embedded.ts";
import { Db } from "../server/core/src/db/pool.ts";
import { loadConfig } from "../server/core/src/config.ts";
import { createRootLogger } from "../server/core/src/util/logger.ts";
import { defaultNavText, serializeWorkbench, DEFAULT_LAYOUT } from "@anywhereai/docs";
const { build } = createRequire(new URL("../web/package.json", import.meta.url))("esbuild");
const started = Date.now();
assert.ok(Number(process.versions.node.split(".")[0]) >= 24, "prepend standalone Node 24 bin to PATH");
const root = realpathSync(mkdtempSync(join(tmpdir(), "aa-real-e2e-")));
for (const dir of ["home", "dsh", "claude", "codex", "data", "pg", "node-state", "aa-home", "vault", "workspace", "shell"]) mkdirSync(join(root, dir), { recursive: true });
const logs = [], secrets = [], rows = [], facts = {}, drafts = [], wire = [], sources = [], streams = [], sockets = /* @__PURE__ */ new Set();
const secret = (value) => {
  if (typeof value === "string" && value) secrets.push(value);
  return value;
};
const safe = (value) => {
  let text = String(value);
  for (const s of secrets) text = text.replaceAll(s, "<secret>");
  if(remote?.remoteRoot) text = text.replaceAll(remote.remoteRoot, '<REMOTE_TMP>');
  return text.replaceAll(root, "<TMP>").replaceAll(fileURLToPath(new URL("../", import.meta.url)), "<PLATFORM>/").replace(/data:text\/javascript;base64,[A-Za-z0-9+/=]+/g, "<web-bundle>");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(pred, label, ms = 1e4) {
  const end = Date.now() + ms;
  while (!await pred()) {
    if (Date.now() > end) throw new Error("timeout: " + label);
    await sleep(20);
  }
}
async function check(name, fn) {
  const t = Date.now();
  try {
    const detail = await fn();
    rows.push({ name, status: "PASS", ms: Date.now() - t, detail: safe(detail ?? "") });
  } catch (e) {
    rows.push({ name, status: "FAIL", ms: Date.now() - t, detail: safe(e.stack ?? e) });
    process.exitCode = 1;
  }
  const r = rows.at(-1);
  console.log(r.status + " " + name + " (" + r.ms + "ms) " + r.detail.split("\n")[0]);
}
const load = async (rel) => {
  const out = await build({ entryPoints: [fileURLToPath(new URL(rel, import.meta.url))], bundle: true, format: "esm", write: false, platform: "node", logLevel: "silent" });
  return import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
};
const isRemote = !!process.env.AA_SSH_TARGET;
let remote;
let core, pg, child, base, web, admin, read, agent, device, proto, S, A, T, F, D, C, backend, main, mainId, recoveryId, stopped = false, n = 0;
const pending = /* @__PURE__ */ new Map(), tokens = /* @__PURE__ */ new Map();
async function control(command, payload = {}) {
  assert.ok(child?.connected, "device worker connected");
  const id = ++n;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("device IPC timeout: " + command));
    }, 15e3);
    pending.set(id, { resolve, reject, timer });
    child.send({ id, command, payload });
  });
}
const clientOf = (token) => {
  const c = new C.HubClient({ hub: () => ({ url: base, token }) });
  tokens.set(c, token);
  return c;
};
const adminToken = secret("aa-admin-" + randomBytes(24).toString("base64url"));
async function request(method, path, body, token = adminToken, headers = {}) {
  const r = await fetch(base + path, { method, headers: { authorization: "Bearer " + token, ...body === void 0 ? {} : { "content-type": "application/json" }, ...headers }, ...body === void 0 ? {} : { body: JSON.stringify(body) }, signal: AbortSignal.timeout(15e3) });
  const text = await r.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = text;
  }
  ;
  return { status: r.status, body: value };
}
const errCode = (v) => v.body?.error?.code ?? v.body?.code;
const expectCode = (v, code, status) => {
  assert.equal(errCode(v), code, safe(JSON.stringify(v)));
  if (status) assert.equal(v.status, status);
};
const pairParams = (code, name) => ({ protocolVersions: ["1.0"], pairingCode: code, device: { id: "local-" + name, name, platform: "linux", os: { name: "test" }, app: { name: "e2e", version: "0.1.0" } }, client: { kind: "web", version: "0.1.0" } });
async function pairClient(name, scope = "write", isAgent = false) {
  const code = await admin.post("/api/v1/pairing", { role: "client", scope, agent: isAgent, label: name });
  secret(code.pairingCode);
  const p = await admin.post("/api/v1/pair", pairParams(code.pairingCode, name), { auth: false });
  secret(p.deviceToken);
  return clientOf(p.deviceToken);
}
const sessionPath = (id, suffix) => "/api/v1/sessions/" + id + (suffix ? "/" + suffix : "");
async function snapshot(id) {
  return proto.SnapshotResponseSchema.parse(await web.get(sessionPath(id, "snapshot"), { query: { limit: 500 } }));
}
async function open(id, writes = false, cwd = join(root, "workspace")) {
  const r = await web.post("/api/v1/sessions", { deviceId: device.deviceId, agentId: "claude-e2e", sessionId: id, cwd, writes, title: id });
  assert.equal(r.session.id, id);
  return r;
}
async function send(id, text, key = randomUUID()) {
  return web.post(sessionPath(id, "messages"), { text, when: "now", inputId: key, clientMessageId: key }, { headers: { "idempotency-key": key } });
}
async function deviceOnline() {
  if (core) return core.hub.isOnline(device.deviceId);
  return (await web.get("/api/v1/devices")).devices.find(d=>d.id===device.deviceId)?.online === true;
}
async function metrics() { return web.get("/api/v1/metrics"); }
async function deliveryCount(id) { return remote ? remote.call("delivery-count",{sessionId:id}) : (await core.db.query("SELECT count(*)::int n FROM deliveries WHERE session_id=$1",[id])).rows[0].n; }
async function digest(id) {
  return web.get("/api/v1/digest", { query: { session: id, detail: "full" } });
}
async function awaitTurn(id, count = 1) {
  await waitFor(async () => (await snapshot(id)).events.filter((e) => e.kind === "turn_ended").length >= count, "turn end " + id);
  await waitFor(async () => (await control("status", { sessionId: id })).outbox === 0, "outbox drained");
  if (remote) await remote.call("idle"); else await core.chief.digest.idle();
}
async function subscribe(id, after = 0) {
  const raw = [], invalid = [], urls = [], states = [], timeline = new T.Timeline(proto);
  let source;
  const stream = new S.SessionStream({
    client: web,
    sessionId: id,
    after,
    validate: (value) => {
      const r = proto.StreamMsgSchema.safeParse(value);
      if (!r.success) invalid.push(r.error.message);
      return r.success ? r.data : null;
    },
    onMessage: (msg) => {
      if (msg.type === "event") {
        raw.push(msg.event);
        timeline.push(msg.event);
      }
    },
    onState: (s) => states.push(s),
    onSnapshotRequired: async () => {
      throw new Error("unexpected snapshot_required");
    },
    random: () => 0,
    makeSource: (url) => {
      const u = new URL(url);
      secret(u.searchParams.get("ticket"));
      urls.push(u);
      source = S.fetchSseSource(url);
      sources.push(source);
      return source;
    }
  });
  streams.push(stream);
  stream.start();
  await waitFor(() => stream.state === "live", "SSE live " + id);
  return { stream, raw, invalid, states, timeline, urls, get source() {
    return source;
  } };
}
function dense(events, after = 0) {
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + after + 1), "strictly increasing dense seq; no gaps/duplicates");
}
function compareExpected(id, events, from = 0) {
  const golden = id === "ses_e2e_main"
    ? ["user_message", "state_changed", "turn_started", "model", "usage", "text_delta", "tool_call_started", "tool_call_input", "app_request", "state_changed", "app_resolved", "state_changed", "tool_call_ended", "text_delta", "turn_ended", "state_changed"]
    : ["user_message", "state_changed", "turn_started", "model", "usage", "text_delta", "turn_ended", "state_changed"];
  assert.deepEqual(events.map(e => e.kind), golden, "independent golden event order");
  const expected = drafts.slice(from).filter((e) => e.sessionId === id);
  assert.deepEqual(events.map((e) => e.kind), expected.map((e) => e.kind), "exact device events in order");
  assert.deepEqual(events.map((e) => e.source), expected.map((e) => e.source), "exact source identities");
  facts[id] = events.map((e) => ({ seq: e.seq, kind: e.kind, ...e.text ? { text: e.text.slice(0, 100) } : {} }));
}
async function rpc(method, params, caller = agent) {
  const r = await caller.post("/api/v1/mcp", { jsonrpc: "2.0", id: randomUUID(), method, params });
  assert.ok(!r.error, JSON.stringify(r));
  return r.result;
}
async function tool(name, args = {}) {
  const r = await rpc("tools/call", { name, arguments: args });
  assert.equal(r.isError, r.structuredContent.ok === false);
  return r.structuredContent;
}
const note = (title) => "---\ntype: note\ncreated: 2026-11-20\n---\n# " + title + "\n";
const commitBody = (session, writes) => ({ session, lang: "en", writes });
const workerExit = () => child?.exitCode !== null || child?.signalCode !== null;
const ps = () => execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n").filter(Boolean).map((line) => {
  const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
  return m ? { pid: +m[1], parent: +m[2], cmd: m[3] } : null;
}).filter(Boolean);
let baselineProcesses = /* @__PURE__ */ new Set();
async function cleanup() {
  if (stopped) return;
  stopped = true;
  const owned = new Set(child ? [child.pid] : []);
  const processes = ps();
  for(let i=0;i<processes.length;i++) for(const p of processes) if(owned.has(p.parent)||p.cmd.includes(root))owned.add(p.pid);
  for (const s of streams) s.stop();
  for (const s of sources) s.close();
  for (const s of sockets) {
    s.destroy?.();
    s.terminate?.();
  }
  if (child && !workerExit()) {
    try {
      await control("shutdown");
    } catch {
      child.kill("SIGTERM");
    }
    try {
      await waitFor(workerExit, "worker exit", 8e3);
    } catch {
      child.kill("SIGKILL");
      await waitFor(workerExit, "worker killed", 3e3);
    }
  }
  await core?.stop();
  await pg?.stop();
  if (remote) assert.equal((await remote.stop()).clean,true,"remote PG/controller cleaned");
  await sleep(100);
  const remains = ps().filter((p) => !baselineProcesses.has(p.pid) && (owned.has(p.pid) || p.cmd.includes(root)));
  facts.processLeftovers = remains.map((p) => ({ pid: p.pid, command: safe(p.cmd) }));
  for (const p of remains) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
    }
  }
  rmSync(root, { recursive: true, force: true });
  assert.deepEqual(remains, [], "no postgres/fake-cli/worker process remains");
  assert.equal(existsSync(root), false);
  for (const line of logs) for (const value of secrets) assert.ok(!line.includes(value), "shutdown logs must also contain no issued secret");

}
function writeResults() {
  const totalMs = Date.now() - started;
  writeFileSync(new URL(isRemote ? "./results-remote.json" : "./results.json", import.meta.url), safe(JSON.stringify({ mode: isRemote ? "ssh-remote-core" : "local-core", node: process.version, totalMs, rows, facts, capturedLogLines: logs.length, unverified: ["\u771F\u5B9E Agent CLI/\u6A21\u578B\u4E0E pgvector", "DSH host/Cordis apply/DSH MCP transport\uFF1B\u6539\u7528\u771F\u5B9E agents hub-client/board/sse \u6A21\u5757"] }, null, 2)) + "\n");
  console.log("\n| CHECK | RESULT | ms |\n|---|---|---:|");
  for (const r of rows) console.log("| " + r.name + " | " + r.status + " | " + r.ms + " |");
  console.log("TOTAL " + totalMs + "ms; PASS " + rows.filter((r) => r.status === "PASS").length + "; FAIL " + rows.filter((r) => r.status === "FAIL").length + "; logs " + logs.length);
}
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]]) process.once(sig, () => {
  void cleanup().finally(() => {
    writeResults();
    process.exit(code);
  });
});
try {
  baselineProcesses = new Set(ps().map((p) => p.pid));
  await check("01 core + REST pairing + real DeviceNode hello", async () => {
    if (isRemote) {
      const { remoteCore } = await import("./remote.mjs");
      remote = await remoteCore({config:{AA_ADMIN_TOKEN:adminToken,AA_LOG_LEVEL:"trace",AA_HEARTBEAT_MS:"60000",AA_RPC_TIMEOUT_MS:"10000",AA_REST_RATE_PER_MIN:"100000",AA_DOC_WRITES_PER_MIN:"10000",AA_STREAM_MAX_BACKLOG:"65536"},logs,secret,waitFor});
      base = remote.base;
    } else {
    pg = await startEmbedded({ dir: join(root, "pg") });
    secret(new URL(pg.url).password);
    for (const [sig, code2] of [["SIGINT", 130], ["SIGTERM", 143]]) {
      process.removeAllListeners(sig);
      process.once(sig, () => {
        void cleanup().finally(() => {
          writeResults();
          process.exit(code2);
        });
      });
    }
    const log = createRootLogger({ level: "trace", destination: { write(line) {
      logs.push(line);
      return true;
    } } });
    const cfg = loadConfig({ AA_DATA_DIR: join(root, "data"), AA_ADMIN_TOKEN: adminToken, AA_PORT: "0", AA_HOST: "127.0.0.1", AA_LOG_LEVEL: "trace", AA_HEARTBEAT_MS: "60000", AA_RPC_TIMEOUT_MS: "4000", AA_REST_RATE_PER_MIN: "100000", AA_DOC_WRITES_PER_MIN: "10000", AA_STREAM_MAX_BACKLOG: "65536" });
    core = await bootCore(cfg, log, new Db(pg.url, log));
    base = "http://127.0.0.1:" + core.app.server.address().port;
    }
    [C, S, A, T, F, D] = await Promise.all(["client", "stream", "answers", "timeline"].map((name) => load("../web/src/lib/api/" + name + ".ts")).concat([load("../web/src/lib/agentEvents.ts"), load("../web/src/lib/api/docBackend.ts")]));
    const P = await load("../web/src/lib/api/protocol.ts");
    proto = await P.loadProtocol();
    admin = clientOf(adminToken);
    web = await pairClient("web-write");
    read = await pairClient("web-read", "read");
    agent = await pairClient("chief-agent", "read", true);
    backend = D.createHttpBackend(web);
    const code = await admin.post("/api/v1/pairing", { role: "device", scope: "write" });
    secret(code.pairingCode);
    child = fork(fileURLToPath(new URL("./device-worker.mjs", import.meta.url)), [], { cwd: root, execArgv: ["--experimental-strip-types"], env: { PATH: process.env.PATH, HOME: join(root, "home"), DSH_HOME: join(root, "dsh"), CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"), TMPDIR: root }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    child.stdout.on("data", (b) => logs.push(String(b)));
    child.stderr.on("data", (b) => logs.push(String(b)));
    child.on("message", (m) => {
      if (m.event === "draft") drafts.push(m.draft);
      else if (m.event === "wire") wire.push(m.frame);
      else if (m.event === "log") logs.push(m.line);
      else {
        const p = pending.get(m.id);
        if (p) {
          clearTimeout(p.timer);
          pending.delete(m.id);
          m.error ? p.reject(Object.assign(new Error(m.error.message), m.error)) : p.resolve(m.result);
        }
      }
    });
    device = await control("init", { root, hubUrl: base.replace("http:", "ws:") + "/api/v1/link", code: code.pairingCode });
    secret(device.deviceToken);
    await waitFor(async () => await deviceOnline(), "real hello");
    const row = (await web.get("/api/v1/devices")).devices.find((d) => d.id === device.deviceId);
    assert.equal(row.online, true);
    assert.equal(row.agents[0].id, "claude-e2e");
    assert.equal(row.agents[0].capabilities.fork, "none");
    assert.ok((await web.get("/api/v1/agents")).agents.some((a) => a.deviceId === device.deviceId && a.id === "claude-e2e"));
    return "PG16/bootCore; scope=write WS pairing; real agent capabilities visible";
  });
  if ((!core && !remote) || !device || !web) throw new Error("setup incomplete; dependent scenarios cannot run");
  await check("02 lease acquired on device BEFORE session open", async () => {
    mainId = "ses_e2e_main";
    await open(mainId, true);
    const calls = wire.filter((f) => f.type === "request" && f.params?.sessionId === mainId);
    assert.deepEqual(calls.slice(0, 2).map((f) => f.method), ["node.lease.acquire", "node.session.open"]);
    assert.equal((await control("status", { sessionId: mainId, cwd: join(root, "workspace") })).lease.sessionId, mainId);
    main = await subscribe(mainId);
    assert.ok(main.urls.every((u) => u.searchParams.has("ticket") && u.searchParams.get("after") === "seq:0"));
  });
  await check("03 text/tool/approval pending + late-client snapshot options", async () => {
    await send(mainId, "NEEDTOOL smoke");
    await waitFor(() => main.raw.some((e) => e.kind === "app_request"), "live approval");
    const req = main.raw.find((e) => e.kind === "app_request");
    assert.equal(req.type, "can_use_tool");
    assert.equal(req.requestKind, "approval");
    assert.deepEqual(req.options.map((o) => [o.id, o.kind]), [["allow", "allow_once"], ["deny", "deny"]]);
    assert.ok(main.raw.findIndex((e) => e.kind === "text_delta") < main.raw.findIndex((e) => e.kind === "tool_call_started"));
    const late = await pairClient("late-web"), snap = proto.SnapshotResponseSchema.parse(await late.get(sessionPath(mainId, "snapshot"))), cards = A.pendingCards(snap.pendingRequestDetails ?? [], /* @__PURE__ */ new Set());
    assert.equal(cards[0].id, req.requestId);
    assert.equal(cards[0].kind, "approval");
    assert.deepEqual(snap.pendingRequestDetails[0].options, req.options.map(({ id, kind, name }) => ({ id, kind, name })));
    facts.pendingRequest = snap.pendingRequestDetails;
  });
  let answerKey;
  await check("04 answers POST -> real CLI -> app_resolved", async () => {
    const req = main.raw.find((e) => e.kind === "app_request");
    assert.ok(req);
    answerKey = A.newAnswerKey();
    const before = wire.filter((f) => f.method === "node.session.answer").length;
    assert.equal((await A.submitAnswer(web, mainId, req.requestId, { decision: "allow_once", optionId: "allow" }, answerKey)).accepted, true);
    await awaitTurn(mainId);
    await waitFor(() => main.raw.some((e) => e.kind === "turn_ended"), "SSE turn end");
    const calls = wire.filter((f) => f.method === "node.session.answer");
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).params.requestId, req.requestId);
    assert.ok(main.raw.some((e) => e.kind === "app_resolved"));
    assert.ok(main.raw.some((e) => e.kind === "tool_call_ended" && e.result === "ok"));
    assert.ok(main.raw.some((e) => e.kind === "text_delta" && e.text === "final:approved"));
  });
  await check("05 SSE dense exact timeline + ONE final-only digest", async () => {
    const snap = await snapshot(mainId);
    await waitFor(() => main.raw.at(-1)?.seq === snap.asOfSeq, "SSE catchup");
    dense(main.raw);
    assert.equal(main.invalid.length, 0);
    assert.deepEqual(main.raw, snap.events);
    compareExpected(mainId, snap.events);
    assert.equal(snap.events.filter(e => e.kind === 'tool_call_input').length, 1, 'one settled tool input');
    assert.deepEqual(JSON.parse(snap.events.find(e => e.kind === 'tool_call_input').input), { command: 'rm -rf /tmp/x' }, 'real CLI tool arguments survive projection');
    const entries = (await digest(mainId)).items[0].entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].replyText, "final:approved");
    assert.equal(entries[0].queryText, "NEEDTOOL smoke");
    const local = await control("status", { sessionId: mainId });
    assert.equal(local.entries.length, 1);
    assert.equal(local.entries[0].replyText, "final:approved");
    assert.ok(F.foldEvents(main.timeline.events).nodes.some((n2) => n2.k === "assistant"));
  });
  await check("06 answer same-key replay: 202 + no second device call", async () => {
    const before = wire.filter((f) => f.method === "node.session.answer").length;
    const r = await request("POST", sessionPath(mainId, "answers"), { requestId: "req-1", decision: "allow_once", optionId: "allow", idempotencyKey: answerKey }, tokens.get(web));
    facts.answerReplay = r;
    assert.equal(wire.filter((f) => f.method === "node.session.answer").length, before);
    assert.equal(r.status, 202, JSON.stringify(r));
    assert.equal(r.body.accepted, true);
  });
  await check("07 double answer new key -> 409", async () => {
    expectCode(await request("POST", sessionPath(mainId, "answers"), { requestId: "req-1", decision: "allow_once", idempotencyKey: A.newAnswerKey() }, tokens.get(web)), "E_CONFLICT", 409);
  });
  await check("08 message idempotency: one device call/turn", async () => {
    const id = "ses_idem";
    await open(id);
    const key = randomUUID(), a = await send(id, "hello idem", key);
    await awaitTurn(id);
    const before = wire.filter((f) => f.method === "node.session.send" && f.params.sessionId === id).length;
    const b = await send(id, "hello idem", key);
    assert.equal(a.inputId, b.inputId);
    assert.equal(wire.filter((f) => f.method === "node.session.send" && f.params.sessionId === id).length, before);
    assert.equal((await snapshot(id)).events.filter((e) => e.kind === "turn_ended").length, 1);
  });
  await check("09 shared writable cwd + readonly + isolated archive release", async () => {
    const r = await request("POST", "/api/v1/sessions", { deviceId: device.deviceId, agentId: "claude-e2e", sessionId: "ses_conflict", writes: true, cwd: join(root, "workspace") }, tokens.get(web));
    assert.equal(r.status,201,JSON.stringify(r.body));assert.equal(r.body.session.writes,true);
    await open("ses_read_same_cwd", false);
    await web.post(sessionPath(mainId, "archive"), {});
    await open("ses_released", true);
    assert.equal((await snapshot("ses_conflict")).session.writes,true);assert.equal((await snapshot("ses_released")).session.writes,true);
  });
  await check("10 mid-stream WS drop/backoff/outbox/SSE cursor recovery", async () => {
    recoveryId = "ses_recovery";
    await open(recoveryId);
    const live = await subscribe(recoveryId), from = drafts.length, connects = (await metrics()).deviceConnects;
    await send(recoveryId, "SLOW reconnect");
    await waitFor(() => live.raw.some((e) => e.kind === "text_delta"), "mid-stream text");
    const cursor = live.stream.after;
    if (remote) await remote.call("drop",{deviceId:device.deviceId}); else {const link=core.hub.links.get(device.deviceId);assert.ok(link);link.ws.terminate();}
    await waitFor(async () => (await control("status", { sessionId: recoveryId })).state === "backoff", "backoff");
    const onerror = live.source.onerror;
    live.source.close();
    onerror?.({});
    await waitFor(async () => (await control("status", { sessionId: recoveryId })).outbox > 0, "offline durable outbox");
    await waitFor(async () => (await metrics()).deviceConnects > connects && await deviceOnline(), "reconnect hello");
    await awaitTurn(recoveryId);
    const snap = await snapshot(recoveryId);
    await waitFor(() => live.raw.at(-1)?.seq === snap.asOfSeq, "resumed SSE");
    dense(live.raw);
    assert.deepEqual(live.raw, snap.events);
    compareExpected(recoveryId, snap.events, from);
    assert.ok(live.urls.slice(1).some((u) => u.searchParams.get("after") === "seq:" + cursor));
    assert.ok(live.states.includes("reconnecting"));
    facts.recovery = { cursor, connections: live.urls.length, eventCount: live.raw.length };
    live.stream.stop();
  });
  await check("10b new RPC after reconnect cannot replay unrelated cached result", async () => {
    const id = "ses_after_reconnect", r = await request("POST", "/api/v1/sessions", { deviceId: device.deviceId, agentId: "claude-e2e", sessionId: id, writes: false, cwd: join(root, "workspace") }, tokens.get(web));
    facts.reconnectRpc = r;
    assert.equal(r.status, 201, JSON.stringify(r));
    assert.equal(r.body.session.id, id);
  });
  await control("stop");
  await waitFor(async () => !await deviceOnline(), "isolation stop");
  await control("restart");
  await waitFor(async () => await deviceOnline(), "isolation restart");
  await check("11 lost append ACK -> idempotent outbox reupload", async () => {
    const id = "ses_lost_ack";
    await open(id);
    const from = drafts.length; let dropped = false;
    if (remote) await remote.call("arm-ack-drop",{deviceId:device.deviceId}); else {
    const link = core.hub.links.get(device.deviceId), sendOk = link.sendOk.bind(link);

    link.sendOk = (rid, result) => {
      if (!dropped && result && "accepted" in result && "duplicates" in result) {
        dropped = true;
        link.ws.terminate();
        return;
      }
      return sendOk(rid, result);
    };
    }
    try {
      await send(id, "SLOW lost ack");
    } catch (e) {
      assert.equal(e.code, "E_OUTCOME_UNKNOWN");
    }
    await waitFor(() => remote ? remote.ackDrops > 0 : dropped, "append ACK dropped");
    await awaitTurn(id);
    const snap = await snapshot(id);
    dense(snap.events);
    compareExpected(id, snap.events, from);
    assert.equal((await control("status", { sessionId: id })).outbox, 0);
    facts.lostAck = { events: snap.events.length, sourceUnique: new Set(snap.events.map((e) => JSON.stringify(e.source))).size };
  });
  await control("stop");
  await waitFor(async () => !await deviceOnline(), "second isolation stop");
  await control("restart");
  await waitFor(async () => await deviceOnline(), "second isolation restart");
  await check("12 slow SSE server disconnect + after=seq:N replay", async () => {
    const id = "ses_slow_consumer";
    await open(id);
    const initial = await snapshot(id);
    let response;
    const req = httpGet(base + sessionPath(id, "stream") + "?after=seq:" + initial.asOfSeq, { headers: { authorization: "Bearer " + tokens.get(web) } }, (res) => {
      response = res;
      res.pause();
    });
    sockets.add(req);
    await waitFor(() => !!response, "paused SSE");
    await sleep(50);
    const old = (await metrics()).slowConsumers;
    await send(id, "SLOW " + "x".repeat(9e4));
    await awaitTurn(id);
    await waitFor(async () => (await metrics()).slowConsumers > old, "slow_consumer disconnect");
    req.destroy();
    const recovered = await subscribe(id, initial.asOfSeq), snap = await snapshot(id);
    await waitFor(() => recovered.raw.at(-1)?.seq === snap.asOfSeq, "slow consumer replay");
    dense(recovered.raw, initial.asOfSeq);
    assert.deepEqual(recovered.raw, snap.events.filter((e) => e.seq > initial.asOfSeq));
    recovered.stream.stop();
    facts.slowConsumer = { disconnects: (await metrics()).slowConsumers - old, replayed: recovered.raw.length };
  });
  await check("13 stop/offline send rejected, nothing queued, restart", async () => {
    const before = await snapshot(recoveryId), count = (await deliveryCount(recoveryId));
    await control("stop");
    await waitFor(async () => !await deviceOnline(), "offline");
    expectCode(await request("POST", sessionPath(recoveryId, "messages"), { text: "must not queue", inputId: randomUUID(), when: "now" }, tokens.get(web)), "E_DEVICE_OFFLINE", 503);
    assert.equal((await snapshot(recoveryId)).asOfSeq, before.asOfSeq);
    assert.equal((await deliveryCount(recoveryId)), count);
    await control("restart");
    await waitFor(async () => await deviceOnline(), "restart online");
    await send(recoveryId, "after restart");
    await awaitTurn(recoveryId, 2);
    assert.equal((await control("status", { sessionId: recoveryId })).outbox, 0);
  });
  await check("14 reconnect automatically triggers digest_pull catchup", async () => {
    const before = (await digest(recoveryId)).items[0].entries.length;
    await control("stop");
    await waitFor(async () => !await deviceOnline(), "offline ledger");
    await control("ledger-only", { sessionId: recoveryId, query: "offline-ledger-only", reply: "offline-final", outcome: "done" });
    const calls = wire.filter((f) => f.method === "node.session.digest_pull").length;
    await control("restart");
    await waitFor(async () => await deviceOnline(), "digest restart");
    await waitFor(async () => (await digest(recoveryId)).items[0].entries.length === before + 1, 'automatic digest catchup', 15000);
    if (remote) await remote.call("idle"); else await core.chief.digest.idle();
    const after = (await digest(recoveryId)).items[0].entries.length;
    facts.digestCatchup = { before, after, pullCalls: wire.filter((f) => f.method === "node.session.digest_pull").length - calls, deviceEntries: (await control("status", { sessionId: recoveryId })).entries.length };
    assert.ok(facts.digestCatchup.pullCalls > 0, "missing automatic digest_pull trigger after real reconnect");
    assert.equal(after, before + 1);
  });
  await check("14b explicit real digest_pull and manual hub catchup share a cursor", async () => {
    const raw = remote ? await remote.call("device-pull",{deviceId:device.deviceId,sessionId:recoveryId}) : await core.hub.callDevice(device.deviceId,"node.session.digest_pull",{sessionId:recoveryId,sinceSeq:0,limit:200});
    assert.ok(raw.entries.some((e) => e.queryText === "offline-ledger-only"), "device ledger must contain offline-only entry");
    const inserted = remote ? await remote.call("manual-pull",{sessionId:recoveryId}) : await core.chief.digest.pullFromDevice(recoveryId);
    const after = (await digest(recoveryId)).items[0].entries;
    facts.manualDigestPull = { deviceThroughSeq: raw.throughSeq, deviceTurns: raw.entries.length, inserted, hubTurns: after.length, offlineEntryPresent: after.some((e) => e.queryText === "offline-ledger-only") };
    assert.ok(facts.manualDigestPull.offlineEntryPresent, "manual pull skipped offline entry: timeline seq and digest seq cannot share watermark");
  });
  await check("15 HTTP docs commit/stale/validation/revert/multi-segment", async () => {
    const path = "projects/x/y", one = await backend.commit({ path, body: note("one"), lang: "en" });
    assert.equal(one.ok, true);
    assert.equal(one.revisions[0].revision, 1);
    const two = await backend.commit({ path, body: note("two"), baseRevision: 1, lang: "en" });
    assert.equal(two.ok, true);
    const stale = await backend.commit({ path, body: note("stale"), baseRevision: 1, lang: "en" });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "E_CONFLICT");
    assert.ok(stale.issues.flatMap((p) => p.issues).some((i) => i.code === "E_STALE_BASE"));
    const bad = await backend.commit({ path: "projects/bad", body: "invalid", lang: "en" });
    assert.equal(bad.ok, false);
    const issue = bad.issues.flatMap((p) => p.issues)[0];
    assert.ok(issue.code && Number.isInteger(issue.line) && issue.expected && issue.fix);
    assert.equal((await backend.get(path)).body, note("two"));
    assert.ok((await backend.list()).some((d) => d.path === path));
    assert.equal((await backend.revert(two.changesetId)).ok, true);
    assert.equal((await backend.get(path)).body, note("one"));
    facts.docsValidationIssue = issue;
  });
  await check("16 device-token journal guide chain + system/home locked", async () => {
    const guide = "---\ntype: guide\ncreated: 2026-11-20\n---\n# Rules\nRead before writing.\n";
    for (const path of ["AGENTS.md", "journal/AGENTS.md"]) {
      const r = await backend.commit({ path, body: guide, lang: "en" });
      assert.equal(r.ok, true, JSON.stringify(r));
    }
    const writes = [{ path: "journal/2026/11/2026-11-20", body: "---\ntype: daily\ncreated: 2026-11-20\n---\n# Smoke\n\n## Focus\n\n## Notes\n" }];
    expectCode(await request("POST", "/api/v1/docs/commit", commitBody(recoveryId, writes), device.deviceToken), "E_GUIDE_UNREAD", 428);
    for (const path of ["AGENTS.md", "journal/AGENTS.md"]) {
      assert.equal((await request("GET", "/api/v1/docs/" + path, void 0, device.deviceToken)).status, 200);
      assert.equal((await request("POST", "/api/v1/docs/guides/mark-read", { sessionId: recoveryId, session: recoveryId, guidePath: path }, device.deviceToken)).body.ok, true);
      if (path === "AGENTS.md") expectCode(await request("POST", "/api/v1/docs/commit", commitBody(recoveryId, writes), device.deviceToken), "E_GUIDE_UNREAD", 428);
    }
    const done = await request("POST", "/api/v1/docs/commit", commitBody(recoveryId, writes), device.deviceToken);
    assert.equal(done.status, 200, JSON.stringify(done));
    assert.equal(done.body.ok, true);
    expectCode(await request("POST", "/api/v1/docs/commit", commitBody(recoveryId, [{ path: "system/home", body: serializeWorkbench(DEFAULT_LAYOUT, void 0, "en") }]), device.deviceToken), "E_CORE_LOCKED", 403);
    assert.ok((await snapshot(recoveryId)).events.some((e) => e.kind === "doc_written" && e.path === writes[0].path));
  });
  await check("17 VALID defaultNavText -> approval -> mint -> commit", async () => {
    for (const dir of ["inbox", "calendar", "projects", "people"]) assert.equal((await backend.commit({ path: dir + "/AGENTS.md", body: "---\ntype: guide\ncreated: 2026-11-20\n---\n# Rules\n", lang: "en" })).ok, true);
    const body = defaultNavText("en"), r = await backend.commit({ path: "system/nav", body, lang: "en" });
    assert.equal(r.ok, false);
    assert.equal(r.code, "E_APPROVAL_REQUIRED", JSON.stringify(r));
    assert.deepEqual(r.approvalPaths, ["system/nav"]);
    const approval = await backend.approve([{ path: "system/nav", body }]);
    secret(approval.token);
    assert.equal((await backend.commit({ path: "system/nav", body, lang: "en", approvalToken: approval.token })).ok, true);
    assert.equal((await backend.get("system/nav")).body, body);
    facts.navApproval = { code: r.code, core: ["inbox", "journal", "calendar", "projects", "people"] };
  });
  await check("18 real docSync HTTP approval + undo", async () => {
    const memory = /* @__PURE__ */ new Map([["aa.hub", JSON.stringify({ url: base, token: tokens.get(web) })]]);
    globalThis.localStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: (k) => memory.delete(k) };
    globalThis.window = new EventTarget();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      if (String(input).endsWith("/api/v1/docs/approvals") && response.ok) secret((await response.clone().json()).token);
      return response;
    };
    try {
      const { docSync } = await load("../web/src/features/live/docSync.ts"), local = /* @__PURE__ */ new Map(), toasts = [];
      docSync.attach({ bodyOf: (p) => local.get(p), putLocal: (p, body2) => body2 === void 0 ? local.delete(p) : local.set(p, body2), lang: () => "en", toast: (text, opts) => toasts.push({ text, opts }), t: (key) => key });
      assert.ok(await docSync.hydrate() > 0);
      const before = local.get("system/nav"), body = defaultNavText("en").replace("# Navigation", "# E2E Navigation");
      local.set("system/nav", body);
      docSync.push("system/nav", body);
      await waitFor(() => !!docSync.state.approval || !!docSync.state.issues, "docSync approval");
      assert.equal(docSync.state.approval?.path, "system/nav", JSON.stringify(docSync.state));
      await docSync.approve();
      assert.equal((await backend.get("system/nav")).body, body);
      assert.ok(toasts.some((t) => typeof t.opts?.undo === "function"));
      assert.ok(docSync.changesetOf("system/nav"));
      assert.equal(await docSync.revert(docSync.changesetOf("system/nav"), "system/nav"), true);
      assert.equal((await backend.get("system/nav")).body, before);
      docSync.reset();
    } finally {
      globalThis.fetch = originalFetch;
      delete globalThis.localStorage;
      delete globalThis.window;
    }
  });
  await check("19 client system/home approval required then succeeds", async () => {
    const body = serializeWorkbench(DEFAULT_LAYOUT, void 0, "en"), r = await backend.commit({ path: "system/home", body, lang: "en" });
    assert.equal(r.code, "E_APPROVAL_REQUIRED", JSON.stringify(r));
    const approval = await backend.approve([{ path: "system/home", body }]);
    secret(approval.token);
    assert.equal((await backend.commit({ path: "system/home", body, lang: "en", approvalToken: approval.token })).ok, true);
  });
  await check("20 MCP initialize/list/agent_list/sessions/digest", async () => {
    assert.equal((await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "0" } })).protocolVersion, "2025-11-25");
    const list = await rpc("tools/list", {});
    for (const name of ["agent_list", "agent_sessions", "agent_digest", "agent_send", "agent_ask"]) assert.ok(list.tools.some((t) => t.name === name));
    const ag = await tool("agent_list");
    assert.equal(ag.ok, true);
    assert.ok(JSON.stringify(ag).includes("claude-e2e"));
    const sessions = await tool("agent_sessions", { agent: "claude-e2e", device: device.deviceId });
    assert.equal(sessions.ok, true);
    assert.ok(JSON.stringify(sessions).includes(recoveryId));
    const d = await tool("agent_digest", { session: recoveryId, detail: "full" });
    assert.equal(d.ok, true);
    assert.ok(JSON.stringify(d).includes("after restart"));
    facts.mcpTools = list.tools.map((t) => t.name);
  });
  await check("21 MCP digest/fork ask never changes timeline/lease", async () => {
    const before = await snapshot("ses_released"), lease = (await control("status", { sessionId: "ses_released", cwd: join(root, "workspace") })).lease;
    const d = await tool("agent_ask", { session: "ses_released", question: "status?", mode: "digest" });
    assert.equal(d.ok, true);
    assert.equal(d.mode_used, "digest");
    const f = await tool("agent_ask", { session: "ses_released", question: "status?", mode: "fork" });
    assert.equal(f.ok, false);
    assert.equal(f.code, "E_FORK_UNSUPPORTED");
    assert.deepEqual((await snapshot("ses_released")).events, before.events);
    assert.deepEqual((await control("status", { sessionId: "ses_released", cwd: join(root, "workspace") })).lease, lease);
  });
  await check("22 snapshot ask reports capability/degradation; target untouched", async () => {
    const before = await snapshot(recoveryId), lease = (await control("status", { sessionId: recoveryId, cwd: join(root, "workspace") })).lease;
    const r = await tool("agent_ask", { session: recoveryId, question: "status?", mode: "snapshot" });
    facts.snapshotAsk = r;
    assert.deepEqual((await snapshot(recoveryId)).events, before.events);
    assert.deepEqual((await control("status", { sessionId: recoveryId, cwd: join(root, "workspace") })).lease, lease);
    assert.equal(r.ok, true);
    assert.equal(r.requested_mode, "snapshot");
    assert.equal(r.mode_used, "digest");
    assert.equal(r.downgraded_from, "snapshot");
    assert.equal(r.tried[0].code, "E_FORK_UNSUPPORTED");
    assert.equal(r.answer_kind, "retrieved_entries");
    assert.equal(r.answer, null);
    return "Claude advertises no snapshot: explicit, reported digest fallback; model snapshot UNVERIFIED";
  });
  await check("23 MCP agent_send real CLI + board <=2500 + turn_done wake", async () => {
    const start = await agent.get("/api/v1/chief/events", { query: { wait: "false", after: 0 } }), r = await tool("agent_send", { session: recoveryId, message: "chief dispatch", request_id: "e2e-chief-send-1" });
    assert.equal(r.ok, true, JSON.stringify(r));
    await awaitTurn(recoveryId, 3);
    const entries = (await digest(recoveryId)).items[0].entries;
    assert.equal(entries.length, 4, 'offline ledger turn and next live turn must both survive');
    assert.deepEqual(entries.map(e => e.turn).sort((a,b)=>a-b), [0,1,2,3]);
    assert.equal(entries.filter(e => e.replyText === 'echo:chief dispatch').length, 1);
    assert.ok((await snapshot(recoveryId)).events.some((e) => e.kind === "text_delta" && e.text === "echo:chief dispatch"));
    const board = await agent.get("/api/v1/chief/board");
    assert.equal(typeof board.text, "string");
    assert.ok(Array.from(board.text).length <= 2500);
    const events = await agent.get("/api/v1/chief/events", { query: { wait: "false", after: start.lastId ?? 0 } });
    facts.chiefWake = events;
    assert.ok(events.events.some((e) => e.kind === "turn_done" && JSON.stringify(e).includes(recoveryId)), JSON.stringify(events));
  });
  await check("24 anywhere-bridge real hub-client/board/SSE/MCP descriptor", async () => {
    const B = await import("../agents/src/index.ts"), cfg = B.resolveConfig({ hubUrl: base, token: tokens.get(agent), sseBackoffInitialMs: 20, sseBackoffMaxMs: 100 }, {});
    const hub = B.createHubClient(cfg), board = new B.BoardInjector(hub, 2500), one = await board.next("chief-e2e");
    assert.equal(one.kind, "inject");
    assert.ok(one.text.length <= 2500);
    assert.equal((await board.next("chief-e2e")).kind, "skip");
    const descriptor = B.mcpServerConfig(cfg), r = await fetch(descriptor.url, { method: "POST", headers: { ...descriptor.headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_list", arguments: {} } }) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).result.structuredContent.ok, true);
    const abort = new AbortController(), received = [], states = [], done = B.subscribe({ hub, backoffInitialMs: 20, backoffMaxMs: 100, onMessage: (m) => received.push(m), onState: (s) => states.push(s) }, abort.signal);
    try {
      await waitFor(() => states.includes("open"), "bridge events");
      const r2 = await tool("agent_send", { session: recoveryId, message: "bridge wake", request_id: "e2e-bridge-wake" });
      assert.equal(r2.ok, true);
      await awaitTurn(recoveryId, 4);
      await waitFor(() => received.some((m) => m.event === "turn_done" && m.data.includes(recoveryId)), "bridge parsed wake");
      facts.bridge = { states, received: received.map((m) => ({ id: m.id, event: m.event })), host: "modules only" };
    } finally {
      abort.abort();
      await done;
    }
  });
  await check("32 agent catalogue + session model/effort configure", async () => {
    const cat = await web.get("/api/v1/agents/claude-e2e/catalog", { query: { deviceId: device.deviceId } });
    assert.ok(cat.catalog, JSON.stringify(cat));
    assert.equal(cat.catalog.agentId, "claude-e2e");
    assert.ok(cat.catalog.models.length >= 1, "device returned no models: " + JSON.stringify(cat.catalog));
    assert.equal(typeof cat.catalog.canSwitch, "boolean");
    facts.catalog = cat.catalog;
    const id = "ses_bugfix_model";
    await open(id);
    const first = cat.catalog.models[0], effort = first.efforts?.[0]?.id;
    const patched = await web.patch(sessionPath(id), { model: first.id, ...(effort ? { effort } : {}) });
    assert.equal(patched.session.model, first.id);
    if (effort) assert.equal(patched.session.effort, effort);
    const snap = await snapshot(id);
    assert.equal(snap.session.model, first.id);
    const told = wire.some((f) => (f.method === "node.session.configure" || f.method === "node.session.open") && JSON.stringify(f.params ?? {}).includes(first.id));
    assert.ok(told, "device was never told about the chosen model");
    const before = wire.filter((f) => f.method === "node.agent.catalog").length;
    const again = await web.get("/api/v1/agents/claude-e2e/catalog", { query: { deviceId: device.deviceId } });
    assert.deepEqual(again.catalog.models, cat.catalog.models);
    assert.equal(wire.filter((f) => f.method === "node.agent.catalog").length, before, "catalog must be cached, not a device roundtrip per view");
    expectCode(await request("GET", "/api/v1/agents/nope/catalog", void 0, tokens.get(web)), "E_NOT_FOUND", 404);
  });
  await check("33 engine-provided titles only; rename still persists", async () => {
    const id = "ses_bugfix_title";
    const created = await request("POST", "/api/v1/sessions", { deviceId: device.deviceId, agentId: "claude-e2e", sessionId: id, cwd: join(root, "workspace"), writes: false }, tokens.get(web));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const seed = created.body.session.title;
    assert.ok(seed === "" || seed === "New session", "unexpected seed title: " + JSON.stringify(seed));
    await send(id, "把 Q3 报告发给张三，并整理会议纪要");
    await awaitTurn(id);
    const snap = await snapshot(id);
    // Titles are engine-provided now (owner/titles round): the hub no longer derives one from the first user message.
    assert.equal(snap.session.title ?? "", "", "no first-message title: " + JSON.stringify(snap.session));
    assert.equal(snap.session.titleSource, "default");
    const renamed = await web.patch(sessionPath(id), { title: "Q3 报告与会议纪要" });
    assert.equal(renamed.session.title, "Q3 报告与会议纪要");
    assert.equal(renamed.session.titleSource, "user");
    const list = await web.get("/api/v1/sessions", { query: { limit: 100 } });
    assert.equal(list.sessions.find((s) => s.id === id).title, "Q3 报告与会议纪要");
  });
  await check("34 inbox lists another session's pending approval", async () => {
    const id = "ses_bugfix_inbox";
    await open(id);
    await send(id, "NEEDTOOL inbox");
    await waitFor(async () => (await web.get("/api/v1/inbox")).items.some((i) => i.sessionId === id), "inbox item", 15000);
    const item = (await web.get("/api/v1/inbox")).items.find((i) => i.sessionId === id);
    assert.equal(item.kind, "approval");
    assert.ok(item.requestId && item.askedAt > 0);
    assert.ok(Array.isArray(item.options) && item.options.length >= 2, JSON.stringify(item));
    assert.ok(item.title, "inbox item must carry the session title");
    assert.equal((await A.submitAnswer(web, id, item.requestId, { decision: "allow_once", optionId: item.options[0].id }, A.newAnswerKey())).accepted, true);
    await awaitTurn(id);
    await waitFor(async () => !(await web.get("/api/v1/inbox")).items.some((i) => i.sessionId === id), "answered item leaves the inbox");
  });
  await check("35 projected tool rows carry parsed arguments (no empty {})", async () => {
    const snap = await snapshot(mainId), projected = proto.toAgentEvents(snap.events);
    const settled = projected.filter((e) => e.t === "tool.update" && e.input !== undefined && e.inputPartial === false);
    assert.ok(settled.length >= 1, "no settled tool input projected");
    assert.deepEqual(settled[0].input, { command: "rm -rf /tmp/x" }, "tool input must be a parsed object");
    assert.ok(projected.some((e) => e.t === "info" && e.model), "model info was dropped");
    assert.ok(projected.some((e) => e.t === "usage"), "usage was dropped");
  });
  await check("36 device presence stays out of the Chief conversation", async () => {
    await control("stop");
    await waitFor(async () => !await deviceOnline(), "offline for presence");
    await sleep(300);
    const events = await agent.get("/api/v1/chief/events", { query: { wait: "false", after: 0 } });
    assert.ok(!events.events.some((e) => e.kind === "device_offline" || e.kind === "device_online"), "presence leaked into Chief wake events: " + JSON.stringify(events.events.map((e) => e.kind)));
    const devices = await web.get("/api/v1/devices"), row = devices.devices.find((d) => d.id === device.deviceId);
    assert.equal(row.online, false);
    assert.ok(row.presence, "presence must stay readable while offline");
    const dl = await tool("device_list");
    assert.equal(dl.ok, true, JSON.stringify(dl));
    assert.ok(JSON.stringify(dl).includes(device.deviceId), "device_list must carry the presence list");
    await control("restart");
    await waitFor(async () => await deviceOnline(), "online again");
  });
  await check("37 device tools: declared in hello, callable by the Chief with tier checks", async () => {
    const devices = await web.get("/api/v1/devices"), row = devices.devices.find((d) => d.id === device.deviceId);
    const names = (row.tools ?? []).map((t) => t.name);
    for (const n of ["fs.list", "fs.read", "fs.write"]) assert.ok(names.includes(n), "hello tools: " + JSON.stringify(names));
    assert.ok(!names.includes("shell.exec"), "shell.exec must stay opt-in");
    const listed = await tool("device_tools", { device: device.deviceId });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const setTier = async (tier) => {
      const r = await request("PUT", "/api/v1/devices/" + device.deviceId + "/chief-tier", { tier }, adminToken);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r;
    };
    const probe = join(root, "workspace", "probe.txt"), w = { device: device.deviceId, tool: "fs.write", args: { path: probe, content: "hello from the chief\n" }, request_id: "e2e-device-write" };
    await setTier("read");
    const denied = await tool("device_call", w);
    assert.equal(denied.ok, false, "read tier must not write: " + JSON.stringify(denied));
    assert.equal(denied.code, "E_FORBIDDEN");
    await setTier("act");
    const written = await tool("device_call", w);
    assert.equal(written.ok, true, JSON.stringify(written));
    const read = await tool("device_call", { device: device.deviceId, tool: "fs.read", args: { path: probe }, request_id: "e2e-device-read" });
    assert.equal(read.result.text, "hello from the chief\n", JSON.stringify(read));
    const unknown = await tool("device_call", { device: device.deviceId, tool: "fs.nope", args: {}, request_id: "e2e-device-unknown" });
    assert.equal(unknown.ok, false); assert.equal(unknown.code, "E_TOOL_NOT_DECLARED");
    const traversal = await tool("device_call", { device: device.deviceId, tool: "fs.read", args: { path: join(root, "workspace", "..", "..", "etc", "passwd") }, request_id: "e2e-device-traversal" });
    assert.equal(traversal.ok, false, "path traversal must be rejected");
  });
  await check("38 workspaces: device-local browse, new folder, session cwd switch", async () => {
    const ws = await web.get("/api/v1/devices/" + device.deviceId + "/workspaces");
    assert.ok(ws.defaultCwd && ws.home, JSON.stringify(ws));
    const browseRoot = await web.get("/api/v1/devices/" + device.deviceId + "/workspaces/browse");
    assert.equal(browseRoot.path, ws.defaultCwd, "browse defaults to the device workspace");
    assert.ok(Array.isArray(browseRoot.entries) && Array.isArray(browseRoot.crumbs), JSON.stringify(browseRoot));
    const name = "ws-qa-" + Date.now().toString(36);
    const made = await web.post("/api/v1/devices/" + device.deviceId + "/workspaces", { name, parent: ws.defaultCwd });
    assert.ok(made.cwd.endsWith(name), JSON.stringify(made));
    const sub = await web.get("/api/v1/devices/" + device.deviceId + "/workspaces/browse?path=" + encodeURIComponent(made.cwd));
    assert.equal(sub.path, made.cwd);
    assert.ok(sub.crumbs.some((c) => c.path === made.cwd), "crumbs must include the target");
    const again = await web.get("/api/v1/devices/" + device.deviceId + "/workspaces");
    assert.ok(again.recentProjects.some((p) => p.endsWith(name)), "created folder must become a recent workspace: " + JSON.stringify(again.recentProjects));
    const target = "ses_idem";
    const patched = await web.patch(sessionPath(target), { cwd: made.cwd });
    assert.ok(patched.session.cwd.endsWith(name), JSON.stringify(patched.session));
    assert.ok((await snapshot(target)).session.cwd.endsWith(name));
    const traversed = await web.raw("GET", "/api/v1/devices/" + device.deviceId + "/workspaces/browse?path=" + encodeURIComponent(ws.defaultCwd + "/../.."));
    assert.equal(traversed.ok, false, "device must refuse a literal .. segment: " + JSON.stringify(traversed.json));
  });
  await check("25 read scope cannot send/answer/commit", async () => {
    for (const [path, body] of [[sessionPath(recoveryId, "messages"), { text: "no", when: "now" }], [sessionPath(recoveryId, "answers"), { requestId: "req-1", decision: "deny" }], ["/api/v1/docs/commit", commitBody("ui", [{ path: "projects/read-no", body: note("no") }])]]) {
      const r = await read.raw("POST", path, { body });
      assert.equal(r.status, 403);
      assert.equal(r.json.error.code, "E_FORBIDDEN");
    }
  });
  await check("26 agent token refused on client APIs", async () => {
    for (const [method, path, body] of [["GET", "/api/v1/devices"], ["POST", sessionPath(recoveryId, "messages"), { text: "no" }], ["POST", sessionPath(recoveryId, "answers"), { requestId: "req-1", decision: "deny" }], ["POST", "/api/v1/docs/commit", commitBody("ui", [{ path: "projects/agent-no", body: note("no") }])]]) {
      const r = await agent.raw(method, path, { body });
      assert.equal(r.status, 403, JSON.stringify(r.json));
      assert.equal(r.json.error.code, "E_FORBIDDEN");
    }
  });
  await check("27 oversized HTTP body -> 413", async () => {
    const result = await new Promise((resolve,reject)=>{
      const body=JSON.stringify({text:'x'.repeat(21e5)});let responseSeen=false;
      const req=httpRequest(base+sessionPath(recoveryId,'messages'),{method:'POST',headers:{authorization:'Bearer '+tokens.get(web),'content-type':'application/json','content-length':Buffer.byteLength(body),connection:'close'}},res=>{
        responseSeen=true;let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}));res.on('error',reject);
      });req.on('error',e=>{if(!responseSeen)reject(e)});
      // Send headers first: server rejects Content-Length before we flood its closed socket.
      req.flushHeaders();const timer=setTimeout(()=>{if(!responseSeen)req.end(body)},250);timer.unref();
    });
    expectCode(result, 'E_PAYLOAD_TOO_LARGE', 413);
  });
  await check("28 oversized real device WS frame rejected", async () => {
    const from = wire.length;
    await control("raw-frame", JSON.stringify({ type: "request", id: "oversized", method: "core.ping", params: { text: "x".repeat(11e5) } }));
    await waitFor(() => wire.slice(from).some((f) => f.id === "oversized"), "oversize frame response");
    const r = wire.slice(from).find((f) => f.id === "oversized");
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "E_PAYLOAD_TOO_LARGE");
    assert.ok(await deviceOnline());
  });
  await check("29 revoke notification closes WS; reconnect refused", async () => {
    const r = await admin.post("/api/v1/devices/" + device.deviceId + "/revoke", {});
    assert.ok(r.revoked > 0);
    await waitFor(() => wire.some((f) => f.method === "node.auth.revoked"), "revoked notification");
    await waitFor(async () => (await control("status", { sessionId: recoveryId })).state === "revoked", "revoked state");
    assert.equal((await control("status", { sessionId: recoveryId })).credentials, false);
    await waitFor(async () => !await deviceOnline(), "revoked socket closed");
    const ws = new WebSocket(base.replace("http:", "ws:") + "/api/v1/link");
    sockets.add(ws);
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    const response = new Promise((resolve) => ws.once("message", (b) => resolve(JSON.parse(b.toString()))));
    ws.send(JSON.stringify({ type: "request", id: "revoked-hello", method: "core.hello", params: { protocolVersions: ["1.0"], deviceToken: device.deviceToken, client: { kind: "node", version: "0" }, node: { device: pairParams("unused", "revoked").device, presence: { state: "online" }, agents: [], tools: [], paths: { home: { path: join(root, "aa-home"), source: "arg" }, vault: { path: join(root, "vault"), source: "arg" }, workspace: { path: join(root, "workspace"), source: "arg" }, denied: ["~/.claude"] }, revision: 1 } } }));
    const denied = await response;
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, "E_TOKEN_REVOKED");
    ws.terminate();
  });
  await check("30 captured pino/node/CLI logs contain NO issued secret", async () => {
    await sleep(100);
    const leaks = [];
    for (let i = 0; i < logs.length; i++) for (let j = 0; j < secrets.length; j++) if (logs[i].includes(secrets[j])) leaks.push({ line: i + 1, secretIndex: j, excerpt: safe(logs[i]).slice(0, 450) });
    facts.secretScan = { captured: logs.length, issued: secrets.length, leaks };
    assert.deepEqual(leaks, [], "tokens/codes/tickets cannot appear in captured logs");
  });
} catch (e) {
  rows.push({ name: "HARNESS setup/continuation", status: "FAIL", ms: 0, detail: safe(e.stack ?? e) });
  process.exitCode = 1;
} finally {
  await check("31 cleanup no postgres/fake CLI/worker/temp directory", cleanup);
  writeResults();
}
