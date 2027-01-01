"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createBootstrapAgentManager,
  resolveBootstrapCliLaunch,
  buildBootstrapCliEnv,
  extractRejectedCliFlag,
  LEGACY_CLAUDE_BUILTIN_TOOLS,
  UNKNOWN_FLAG_RE,
} = require("../src/bootstrap-agent.cjs");
const { buildLocalTerminalEnv, fallbackAgentSearchDirs } = require("../src/local-terminal.cjs");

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
    getVersion: () => "0.2.0-test",
    isPackaged: false,
  };
}

function writeExecutableScript(filePath, jsBody) {
  if (process.platform === "win32") {
    const jsPath = `${filePath}.js`;
    fs.writeFileSync(jsPath, jsBody, "utf8");
    const cmdContent = `@ECHO off\r\n"${process.execPath}" "%~dp0\\${path.basename(jsPath)}" %*\r\n`;
    const cmdPath = `${filePath}.cmd`;
    fs.writeFileSync(cmdPath, cmdContent, "utf8");
    return cmdPath;
  }
  const content = `#!${process.execPath}\n${jsBody}`;
  fs.writeFileSync(filePath, content, "utf8");
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

async function waitForEvent(events, pred, timeoutMs = 10_000, label = "event") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}; saw ${JSON.stringify(events)}`);
}

test("resolveBootstrapCliLaunch unwraps Windows npm .cmd shims to node.exe and rejects unsafe metacharacters on unwrappable .cmd", () => {
  const npmShim = [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ")",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
  ].join("\r\n");

  const unwrapped = resolveBootstrapCliLaunch(
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd",
    ["-p", "--output-format", "text", "--tools", ""],
    {
      platform: "win32",
      readFile: () => npmShim,
      exists: (p) =>
        p.toLowerCase() === "c:\\users\\alice\\appdata\\roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"
        || p.toLowerCase() === "c:\\program files\\nodejs\\node.exe",
      find: (prog) => (prog === "node" ? "C:\\Program Files\\nodejs\\node.exe" : undefined),
    },
  );
  assert.equal(unwrapped.file, "C:\\Program Files\\nodejs\\node.exe");
  assert.equal(
    unwrapped.args[0],
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js",
  );
  assert.deepEqual(unwrapped.args.slice(1), ["-p", "--output-format", "text", "--tools", ""]);
  assert.equal(unwrapped.options, undefined);

  // Non-unwrappable .cmd with shell metacharacters MUST throw fail-closed (no cmd.exe RCE!)
  for (const dangerous of [
    "hello & calc.exe",
    "%COMSPEC%",
    "a | b",
    "a > out.txt",
    "line1\nline2",
    'quote"arg',
  ]) {
    assert.throws(
      () =>
        resolveBootstrapCliLaunch("C:\\tools\\custom-cli.cmd", ["-p", dangerous], {
          platform: "win32",
          readFile: () => "@echo off\r\nset FOO=1\r\ncustom.exe %*\r\n",
          exists: () => false,
          find: () => undefined,
        }),
      /cannot be started safely/i,
      `Must reject dangerous arg: ${dangerous}`,
    );
  }

  // Non-unwrappable .cmd with safe static flags uses verbatim cmd.exe framing
  const safeFallback = resolveBootstrapCliLaunch(
    "C:\\tools\\custom-cli.cmd",
    ["exec", "--sandbox", "read-only", "-o", "C:\\Temp\\aa-codex-1.txt", "-"],
    {
      platform: "win32",
      readFile: () => "@echo off\r\nset FOO=1\r\ncustom.exe %*\r\n",
      exists: () => false,
      find: () => undefined,
      comSpec: "C:\\Windows\\System32\\cmd.exe",
    },
  );
  assert.equal(safeFallback.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(safeFallback.options?.windowsVerbatimArguments, true);
  assert.deepEqual(safeFallback.args.slice(0, 3), ["/d", "/s", "/c"]);
});

test("UNKNOWN_FLAG_RE matches all CLI unknown/invalid flag error phrasings", () => {
  for (const sample of [
    "error: unknown option '--no-session-persistence'",
    "unrecognized option: --tools",
    "error: unexpected argument '--skip-git-repo-check' found",
    "Error: unknown flag: --tools",
    "invalid option -- 'x'",
    "unknown argument: --foo",
  ]) {
    assert.ok(UNKNOWN_FLAG_RE.test(sample), `Should match: ${sample}`);
  }
});

test("BootstrapAgent callLocalCli delivers multi-line metacharacter & >10KB prompts strictly via stdin (never argv) for both claude and codex, and retries on unknown flags", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bs-cli-stdin-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const claudeLog = path.join(tmpDir, "claude-calls.json");
  const codexLog = path.join(tmpDir, "codex-calls.json");

  const fakeClaude = writeExecutableScript(
    path.join(tmpDir, "fake-claude"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  const logFile = ${JSON.stringify(claudeLog)};
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
  prev.push({ args, stdin });
  fs.writeFileSync(logFile, JSON.stringify(prev), "utf8");
  if (args.includes("--no-session-persistence")) {
    process.stderr.write("Error: unknown flag: --no-session-persistence\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ reply: "CLAUDE_STDIN_LEN=" + stdin.length, tool_call: null }));
});
`,
  );

  const fakeCodex = writeExecutableScript(
    path.join(tmpDir, "fake-codex"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  const logFile = ${JSON.stringify(codexLog)};
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
  prev.push({ args, stdin });
  fs.writeFileSync(logFile, JSON.stringify(prev), "utf8");
  if (args.includes("--skip-git-repo-check")) {
    process.stderr.write("error: unexpected argument '--skip-git-repo-check' found\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ reply: "CODEX_STDIN_LEN=" + stdin.length, tool_call: null }));
});
`,
  );

  const events = [];
  const mockSetup = {
    scanAgents: async () => [
      { id: "claude", name: "Claude Code", installed: true, path: fakeClaude },
      { id: "codex", name: "Codex", installed: true, path: fakeCodex },
    ],
    status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
  };

  const mgr = createBootstrapAgentManager({
    setup: mockSetup,
    emitEvent: (ev) => events.push(ev),
  });
  t.after(() => mgr.closeAll());

  const dangerousPayload = [
    "Dangerous Windows shell chars: & echo PWNED | calc > nul ^ %COMSPEC% !PATH! \"quoted\" 'single'",
    "Large padding:",
    "A".repeat(11_000),
  ].join("\n");

  // 1. Test Claude: initial kickoff + user message with metacharacters & >11KB payload + unknown-flag retry
  const s1 = await mgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(events, (e) => e.sessionId === s1.sessionId && e.type === "thinking" && e.active === false, 15_000, "claude kickoff done");

  events.length = 0;
  await mgr.send({ sessionId: s1.sessionId, text: dangerousPayload });
  await waitForEvent(events, (e) => e.sessionId === s1.sessionId && e.type === "thinking" && e.active === false, 15_000, "claude payload done");
  const claudeText = events.find((e) => e.sessionId === s1.sessionId && e.type === "assistant_message");
  assert.match(claudeText?.text || "", /CLAUDE_STDIN_LEN=\d+/);

  const claudeCalls = JSON.parse(fs.readFileSync(claudeLog, "utf8"));
  assert.ok(claudeCalls.length >= 4, "expected primary + retry on unknown flag for kickoff and payload turns");
  const lastClaudePrimary = claudeCalls[claudeCalls.length - 2];
  const lastClaudeFallback = claudeCalls[claudeCalls.length - 1];
  assert.deepEqual(lastClaudePrimary.args, [
    "-p",
    "--output-format",
    "text",
    "--tools",
    "",
    "--strict-mcp-config",
    "--settings",
    '{"disableAllHooks":true}',
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
  ]);
  // Dropping --no-session-persistence MUST preserve --tools "" (never drop down to bare `-p --output-format text`)!
  assert.ok(!lastClaudeFallback.args.includes("--no-session-persistence"));
  assert.ok(lastClaudeFallback.args.includes("--tools"), "Claude fallback MUST keep --tools");
  assert.equal(lastClaudeFallback.args[lastClaudeFallback.args.indexOf("--tools") + 1], "");
  assert.ok(!lastClaudePrimary.args.some((a) => a.includes("PWNED") || a.includes("%COMSPEC%")), "prompt must NEVER appear in claude argv");
  assert.ok(lastClaudeFallback.stdin.includes("& echo PWNED | calc > nul ^ %COMSPEC% !PATH!"), "metacharacters must arrive verbatim via stdin");
  assert.ok(lastClaudeFallback.stdin.length > 11_000, ">10KB prompt must arrive intact via stdin");

  // 2. Test Codex: same metacharacters + >11KB payload + unexpected-argument retry, reading stdin via trailing `-`
  events.length = 0;
  const s2 = await mgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "codex" });
  await waitForEvent(events, (e) => e.sessionId === s2.sessionId && e.type === "thinking" && e.active === false, 15_000, "codex kickoff done");

  events.length = 0;
  await mgr.send({ sessionId: s2.sessionId, text: dangerousPayload });
  await waitForEvent(events, (e) => e.sessionId === s2.sessionId && e.type === "thinking" && e.active === false, 15_000, "codex payload done");
  const codexText = events.find((e) => e.sessionId === s2.sessionId && e.type === "assistant_message");
  assert.match(codexText?.text || "", /CODEX_STDIN_LEN=\d+/);

  const codexCalls = JSON.parse(fs.readFileSync(codexLog, "utf8"));
  assert.ok(codexCalls.length >= 4, "expected primary + retry on unexpected argument for codex");
  const lastCodexPrimary = codexCalls[codexCalls.length - 2];
  const lastCodexFallback = codexCalls[codexCalls.length - 1];
  assert.equal(lastCodexPrimary.args[0], "exec");
  assert.equal(lastCodexPrimary.args[lastCodexPrimary.args.length - 1], "-", "codex primary args must end with '-' to read stdin");
  assert.ok(lastCodexFallback.args.includes("--sandbox") && lastCodexFallback.args.includes("read-only"));
  assert.ok(!lastCodexFallback.args.includes("--skip-git-repo-check"), "explicitly rejected --skip-git-repo-check is dropped");
  assert.ok(!lastCodexPrimary.args.some((a) => a.includes("PWNED") || a.includes("%COMSPEC%")), "prompt must NEVER appear in codex argv");
  assert.ok(lastCodexFallback.stdin.includes("& echo PWNED | calc > nul ^ %COMSPEC% !PATH!"), "metacharacters must arrive verbatim via codex stdin");
  assert.ok(lastCodexFallback.stdin.length > 11_000, ">10KB prompt must arrive intact via codex stdin");
});

test("setup.cjs scanAgents survives single broken built-in probe, applies outdatedBelow 2.0.0 for claude, iterates commands[] for custom profiles, and preserves profile name & ANTHROPIC_MODEL (no --model in args) in managed-model fallback", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-mv-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const fakeClaudePath = path.join(binDir, "claude-alt");
  const fakeCodexPath = path.join(binDir, "codex");
  const fakeExtraClaudePath = path.join(binDir, "claude-canary-2");
  for (const p of [fakeClaudePath, fakeCodexPath, fakeExtraClaudePath]) {
    fs.writeFileSync(p, "#!/bin/sh\necho ok\n");
    if (process.platform !== "win32") fs.chmodSync(p, 0o755);
  }

  // Intercept dsh-host.cjs so setup.cjs uses a controlled mock @anywhereai/node package
  const dshHostPath = require.resolve("../src/dsh-host.cjs");
  const setupPath = require.resolve("../src/setup.cjs");
  const origDshHost = require.cache[dshHostPath];
  const origSetup = require.cache[setupPath];

  let throwClaudeProbe = true;
  const evalCompatCalls = [];
  const registeredAdapterCalls = [];
  const refreshSearchDirsCalls = [];
  let clearVersionCachesCount = 0;
  let clearProfilesCacheCount = 0;
  const profiles = [
    {
      id: "claude",
      name: "Claude Custom Name",
      commands: ["missing-claude-bin", fakeClaudePath],
      env: { PROFILE_BASE: "1" },
    },
    {
      id: "claude-canary",
      name: "Claude Canary",
      extends: "claude",
      commands: ["missing-canary-1", fakeExtraClaudePath],
    },
  ];

  const fakeNodeMod = {
    CODEX_MINIMUM_VERSION: "0.136.0",
    refreshSearchDirs: async (opts) => {
      refreshSearchDirsCalls.push(opts);
      return [];
    },
    clearCliVersionCaches: () => {
      clearVersionCachesCount++;
    },
    clearAgentProfilesCache: () => {
      clearProfilesCacheCount++;
    },
    getSearchDirs: () => [binDir],
    findExecutable: (cmd) => {
      if (cmd === fakeClaudePath) return fakeClaudePath;
      if (cmd === "codex" || cmd === fakeCodexPath) return fakeCodexPath;
      if (cmd === fakeExtraClaudePath) return fakeExtraClaudePath;
      return undefined;
    },
    loadAgentProfilesFile: () => profiles,
    resolveStructuredProfile: (id, list) => {
      const p = (list || profiles).find((x) => x.id === id);
      if (!p) return undefined;
      return {
        id: p.id,
        baseRuntime: p.extends || p.id,
        name: p.name,
        command: p.commands?.[0],
        commands: p.commands,
        env: p.env,
        profile: p,
      };
    },
    listCustomStructuredProfiles: (list) =>
      (list || profiles)
        .filter((p) => p.id !== "claude" && p.id !== "codex")
        .map((p) => ({
          id: p.id,
          baseRuntime: p.extends || "claude",
          name: p.name,
          command: p.commands?.[0],
          commands: p.commands,
          profile: p,
        })),
    probeCliVersion: async ({ agentId, executable }) => {
      if (agentId === "claude" && executable === fakeClaudePath && throwClaudeProbe) {
        throw new Error("simulated probeCliVersion crash");
      }
      if (agentId === "claude") {
        return { ok: true, status: "ok", parsedVersion: "1.9.0", rawVersion: "1.9.0" };
      }
      return { ok: true, status: "ok", parsedVersion: "0.175.0", rawVersion: "0.175.0" };
    },
    evaluateCliVersionCompat: (ver, opts) => {
      evalCompatCalls.push({ ver, opts });
      if (opts.outdatedBelow && ver === "1.9.0") {
        return { status: "outdated", installedVersion: ver, warning: `older than ${opts.outdatedBelow}` };
      }
      return { status: "supported", installedVersion: ver };
    },
    scanInstalledAcpAgents: async () => [],
    getAcpAgentSpec: () => undefined,
    isKnownAgentId: (id) => ["claude", "codex", "claude-canary"].includes(id),
    createRegisteredAdapter: (id, opts) => {
      registeredAdapterCalls.push({ id, opts });
      return {
        kind: id,
        detect: async () => ({ found: true, signedIn: "yes", version: "1.9.0" }),
        listModels: async () => [],
        capabilities: () => ({ fork: "native", ask: ["fork"], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
        open: async () => { throw new Error("unused"); },
        dispose: async () => {},
      };
    },
  };

  require.cache[dshHostPath] = {
    id: dshHostPath,
    filename: dshHostPath,
    loaded: true,
    exports: {
      nodeDist: () => tmpDir,
      loadNodePackage: async () => fakeNodeMod,
      dshDir: () => tmpDir,
    },
  };
  delete require.cache[setupPath];

  t.after(() => {
    if (origDshHost) require.cache[dshHostPath] = origDshHost;
    else delete require.cache[dshHostPath];
    if (origSetup) require.cache[setupPath] = origSetup;
    else delete require.cache[setupPath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const { createSetupRuntime } = require("../src/setup.cjs");

  // Seed remote mode + Anthropic managed model + selected 'claude' so managed-model fallback branch runs
  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: "http://127.0.0.1:19999",
        agentIds: ["claude"],
        model: {
          protocol: "anthropic",
          wireApi: "anthropic-messages",
          url: "https://api.anthropic.com",
          key: "sk-ant-test-key-1234567890",
          model: "claude-sonnet-4-5",
          models: ["claude-sonnet-4-5"],
        },
      }),
      "utf8",
    ),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ status: () => ({ state: "stopped", node: false }), stop: async () => {}, start: async () => {} }),
    agentScanTtlMs: 0,
  });
  t.after(async () => {
    await rt.shutdown();
  });

  // 1. Even when claude probeCliVersion rejects, scanAgents MUST NOT reject Promise.all and codex + claude-canary succeed!
  //    Also verify force:true clears CLI version & profiles caches and passes { force: true } to refreshSearchDirs!
  const scan1 = await rt.scanAgents({ force: true });
  assert.equal(clearVersionCachesCount, 1, "force:true must call clearCliVersionCaches()");
  assert.equal(clearProfilesCacheCount, 1, "force:true must call clearAgentProfilesCache()");
  assert.deepEqual(refreshSearchDirsCalls.at(-1), { force: true }, "force:true must pass { force: true } to refreshSearchDirs");
  const claude1 = scan1.find((a) => a.id === "claude");
  const codex1 = scan1.find((a) => a.id === "codex");
  const canary1 = scan1.find((a) => a.id === "claude-canary");
  assert.equal(claude1?.installed, false, "failed claude probe degrades cleanly to installed:false");
  assert.equal(codex1?.installed, true, "codex still succeeds despite claude probe rejection");
  assert.equal(canary1?.installed, true, "custom structured profile iterates commands[] to find second candidate");
  assert.equal(canary1?.path, fakeExtraClaudePath);
  assert.equal(canary1?.compatStatus, "outdated", "custom claude profile receives outdatedBelow 2.0.0");

  // 2. When claude probe succeeds at 1.9.0, setup.cjs passes outdatedBelow: '2.0.0' -> compatStatus 'outdated'
  throwClaudeProbe = false;
  evalCompatCalls.length = 0;
  const scan2 = await rt.scanAgents({ force: false });
  assert.equal(clearVersionCachesCount, 1, "force:false must not clear CLI version cache");
  assert.equal(clearProfilesCacheCount, 1, "force:false must not clear profiles cache");
  assert.equal(refreshSearchDirsCalls.at(-1), undefined, "force:false calls refreshSearchDirs without force");
  const claude2 = scan2.find((a) => a.id === "claude");
  assert.equal(claude2?.installed, true);
  assert.equal(claude2?.name, "Claude Custom Name");
  assert.equal(claude2?.compatStatus, "outdated");
  const claudeEvalCall = evalCompatCalls.find((c) => c.opts?.agentId === "claude" && c.opts?.agentName === "Claude Custom Name");
  assert.equal(claudeEvalCall?.opts?.outdatedBelow, "2.0.0");

  // 3. Managed-model fallback branch preserves profile display name, uses createRegisteredAdapter,
  //    passes ANTHROPIC_MODEL in env (NEVER --model in args!), and does NOT pre-bake profile.env
  const prevCfgDir = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    await rt.restoreAdapters();
  } finally {
    if (prevCfgDir !== undefined) process.env.CLAUDE_CONFIG_DIR = prevCfgDir;
  }
  const configured = rt.configuredAgents();
  const claudeEntry = configured.find((a) => a.id === "claude");
  assert.ok(claudeEntry, "claude adapter should be configured");
  assert.equal(claudeEntry.name, "Claude Custom Name", "must preserve structuredProfile display name");
  const regCall = registeredAdapterCalls.find((c) => c.id === "claude");
  assert.ok(regCall, "managed-model fallback must wrap structured profile via createRegisteredAdapter");
  assert.equal(regCall.opts.command, fakeClaudePath, "must resolve command from structuredProfile.commands[]");
  assert.equal(regCall.opts.args, undefined, "must NOT pass --model in spec.args (which breaks claude --version)");
  assert.equal(regCall.opts.env?.ANTHROPIC_MODEL, "claude-sonnet-4-5", "must pass managed model via ANTHROPIC_MODEL env");
  assert.equal(regCall.opts.env?.PROFILE_BASE, undefined, "must NOT pre-bake structuredProfile.env into caller opts.env");
});

test("Windows .cmd unwrapping sets ELECTRON_RUN_AS_NODE=1 when falling back to Electron AnywhereAI.exe, prefers PROGRAMFILES\\nodejs\\node.exe, and buildLocalTerminalEnv adds standard Windows Node dirs", () => {
  const npmShim = [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ")",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
  ].join("\r\n");

  const cliJs = "c:\\users\\alice\\appdata\\roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";

  // 1. No system node.exe anywhere + Electron execPath = AnywhereAI.exe -> MUST set ELECTRON_RUN_AS_NODE: "1" (never bare GUI exe!)
  const electronFallback = resolveBootstrapCliLaunch(
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd",
    ["-p", "--output-format", "text"],
    {
      platform: "win32",
      env: {
        PATH: "C:\\Windows\\System32",
        PROGRAMFILES: "C:\\Program Files",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      },
      execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
      versions: { electron: "44.7.0", node: "22.14.0" },
      readFile: () => npmShim,
      exists: (p) => p.toLowerCase() === cliJs,
    },
  );
  assert.equal(electronFallback.file, "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe");
  assert.equal(electronFallback.env?.ELECTRON_RUN_AS_NODE, "1", "Electron fallback MUST set ELECTRON_RUN_AS_NODE=1");
  assert.equal(electronFallback.args[0].toLowerCase(), cliJs);

  // 2. System node.exe exists in PROGRAMFILES\nodejs (missing from PATH) -> prefers real node.exe without ELECTRON_RUN_AS_NODE!
  const progFilesNode = "c:\\program files\\nodejs\\node.exe";
  const systemNodeLaunch = resolveBootstrapCliLaunch(
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd",
    ["-p", "--output-format", "text"],
    {
      platform: "win32",
      env: {
        PATH: "C:\\Windows\\System32",
        PROGRAMFILES: "C:\\Program Files",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      },
      execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
      versions: { electron: "44.7.0", node: "22.14.0" },
      readFile: () => npmShim,
      exists: (p) => p.toLowerCase() === cliJs || p.toLowerCase() === progFilesNode,
    },
  );
  assert.equal(systemNodeLaunch.file, "C:\\Program Files\\nodejs\\node.exe");
  assert.equal(systemNodeLaunch.env, undefined, "real node.exe should not set ELECTRON_RUN_AS_NODE");

  // 3. System node.exe exists only in PROGRAMFILES(X86)\nodejs -> still preferred over Electron execPath!
  const progFilesX86Node = "c:\\program files (x86)\\nodejs\\node.exe";
  const x86NodeLaunch = resolveBootstrapCliLaunch(
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd",
    ["-p", "--output-format", "text"],
    {
      platform: "win32",
      env: {
        PATH: "C:\\Windows\\System32",
        PROGRAMFILES: "C:\\Program Files",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      },
      execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
      versions: { electron: "44.7.0", node: "22.14.0" },
      readFile: () => npmShim,
      exists: (p) => p.toLowerCase() === cliJs || p.toLowerCase() === progFilesX86Node,
    },
  );
  assert.equal(x86NodeLaunch.file, "C:\\Program Files (x86)\\nodejs\\node.exe");
  assert.equal(x86NodeLaunch.env, undefined);

  // 4. local-terminal.cjs buildLocalTerminalEnv adds Windows standard Node dirs on win32
  const termEnv = buildLocalTerminalEnv({
    baseEnv: {
      PATH: "C:\\Windows\\System32",
      PROGRAMFILES: "C:\\Program Files",
      "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    },
    home: "C:\\Users\\Alice",
    platform: "win32",
    exists: () => true,
  });
  const winPathEntries = termEnv.PATH.split(";");
  assert.ok(
    winPathEntries.includes(path.join("C:\\Program Files", "nodejs")),
    `expected PROGRAMFILES nodejs dir in PATH: ${termEnv.PATH}`,
  );
  assert.ok(
    winPathEntries.includes(path.join("C:\\Program Files (x86)", "nodejs")),
    `expected PROGRAMFILES(X86) nodejs dir in PATH: ${termEnv.PATH}`,
  );
});

test("BootstrapAgent callLocalCli triggers unknown-flag fallback when error is written to stdout (empty stderr)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bs-stdout-flag-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const claudeStdoutOnly = writeExecutableScript(
    path.join(tmpDir, "claude-stdout-flag"),
    `
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  if (args.includes("--no-session-persistence")) {
    process.stdout.write("Error: unknown option '--no-session-persistence'\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ reply: "STDOUT_FALLBACK_OK", tool_call: null }));
});
`,
  );

  const codexStdoutOnly = writeExecutableScript(
    path.join(tmpDir, "codex-stdout-flag"),
    `
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  if (args.includes("--skip-git-repo-check")) {
    process.stdout.write("error: unexpected argument '--skip-git-repo-check' found\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ reply: "CODEX_STDOUT_FALLBACK_OK", tool_call: null }));
});
`,
  );

  const events = [];
  const mgr = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [
        { id: "claude", name: "Claude Code", installed: true, path: claudeStdoutOnly },
        { id: "codex", name: "Codex", installed: true, path: codexStdoutOnly },
      ],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => events.push(ev),
  });
  t.after(() => mgr.closeAll());

  const s1 = await mgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(events, (e) => e.sessionId === s1.sessionId && e.type === "thinking" && e.active === false, 15_000, "claude stdout fallback");
  const claudeMsg = events.find((e) => e.sessionId === s1.sessionId && e.type === "assistant_message");
  assert.equal(claudeMsg?.text, "STDOUT_FALLBACK_OK");

  events.length = 0;
  const s2 = await mgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "codex" });
  await waitForEvent(events, (e) => e.sessionId === s2.sessionId && e.type === "thinking" && e.active === false, 15_000, "codex stdout fallback");
  const codexMsg = events.find((e) => e.sessionId === s2.sessionId && e.type === "assistant_message");
  assert.equal(codexMsg?.text, "CODEX_STDOUT_FALLBACK_OK");
});

test("BootstrapAgent Claude stepwise fallback keeps --tools '' / --disallowedTools across enterprise MCP, legacy 2.0, and legacy 1.x rejections (never bare -p)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bs-claude-ladder-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const enterpriseLog = path.join(tmpDir, "enterprise-calls.json");
  const legacyLog = path.join(tmpDir, "legacy-calls.json");

  // 1. Enterprise MCP rejects --strict-mcp-config -> must drop --strict-mcp-config, add --disallowedTools mcp__*, and KEEP --tools ""
  const fakeEnterpriseClaude = writeExecutableScript(
    path.join(tmpDir, "claude-enterprise"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  const logFile = ${JSON.stringify(enterpriseLog)};
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
  prev.push(args);
  fs.writeFileSync(logFile, JSON.stringify(prev), "utf8");
  if (args.includes("--strict-mcp-config")) {
    process.stderr.write("Error: --strict-mcp-config is disabled by managed-mcp enterprise policy\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ reply: "ENTERPRISE_SAFE_OK", tool_call: null }));
});
`,
  );

  // 2. Older Claude 1.x/2.0.42 rejects --tools and --permission-mode dontAsk -> must switch to legacy --disallowedTools <LEGACY_CLAUDE_BUILTIN_TOOLS> --permission-mode default
  const fakeLegacyClaude = writeExecutableScript(
    path.join(tmpDir, "claude-legacy"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  const logFile = ${JSON.stringify(legacyLog)};
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
  prev.push(args);
  fs.writeFileSync(logFile, JSON.stringify(prev), "utf8");
  if (args.includes("--tools")) {
    process.stderr.write("error: unknown option '--tools'\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ reply: "LEGACY_SAFE_OK", tool_call: null }));
});
`,
  );

  const events = [];
  let activeBin = fakeEnterpriseClaude;
  const mgr = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [{ id: "claude", name: "Claude Code", installed: true, path: activeBin }],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => events.push(ev),
  });
  t.after(() => mgr.closeAll());

  // Enterprise MCP case
  const s1 = await mgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(events, (e) => e.sessionId === s1.sessionId && e.type === "thinking" && e.active === false, 15_000, "enterprise claude done");
  assert.equal(events.find((e) => e.sessionId === s1.sessionId && e.type === "assistant_message")?.text, "ENTERPRISE_SAFE_OK");
  const entCalls = JSON.parse(fs.readFileSync(enterpriseLog, "utf8"));
  assert.equal(entCalls.length, 2);
  const entFallback = entCalls[1];
  assert.ok(!entFallback.includes("--strict-mcp-config"), "must drop --strict-mcp-config");
  assert.ok(entFallback.includes("--tools") && entFallback[entFallback.indexOf("--tools") + 1] === "", "must KEEP --tools ''");
  assert.ok(entFallback.includes("--disallowedTools"), "must add --disallowedTools");
  const entDenied = String(entFallback[entFallback.indexOf("--disallowedTools") + 1] || "").split(",");
  for (const tool of ["mcp__*", "ListMcpResourcesTool", "ReadMcpResourceTool", "ReadMcpResourceDirTool"]) {
    assert.ok(entDenied.includes(tool), `must block enterprise managed-MCP tool ${tool}, got: ${entDenied.join(",")}`);
  }

  // Legacy Claude 1.x–2.0.42 case
  activeBin = fakeLegacyClaude;
  events.length = 0;
  const s2 = await mgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(events, (e) => e.sessionId === s2.sessionId && e.type === "thinking" && e.active === false, 15_000, "legacy claude done");
  assert.equal(events.find((e) => e.sessionId === s2.sessionId && e.type === "assistant_message")?.text, "LEGACY_SAFE_OK");
  const legCalls = JSON.parse(fs.readFileSync(legacyLog, "utf8"));
  assert.equal(legCalls.length, 2);
  assert.deepEqual(legCalls[1], [
    "-p",
    "--output-format",
    "text",
    "--disallowedTools",
    LEGACY_CLAUDE_BUILTIN_TOOLS,
    "--permission-mode",
    "default",
  ]);
  // Verify NO attempt ever ran bare ["-p", "--output-format", "text"]
  for (const call of [...entCalls, ...legCalls]) {
    const hasToolsZero = call.includes("--tools") && call[call.indexOf("--tools") + 1] === "";
    const hasDisallowed = call.includes("--disallowedTools");
    assert.ok(hasToolsZero || hasDisallowed, `Claude invocation MUST disable tools, got: ${JSON.stringify(call)}`);
  }
});

test("BootstrapAgent Codex fallback preserves --skip-git-repo-check when --ephemeral or -o is rejected and omits -o cleanly on Windows %TEMP% special chars", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bs-codex-safe-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const codexLog = path.join(tmpDir, "codex-ladder.json");
  const fakeCodex = writeExecutableScript(
    path.join(tmpDir, "codex-ladder"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  const logFile = ${JSON.stringify(codexLog)};
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
  prev.push(args);
  fs.writeFileSync(logFile, JSON.stringify(prev), "utf8");
  if (args.includes("--ephemeral")) {
    process.stderr.write("error: unexpected argument '--ephemeral' found\\n");
    process.exit(2);
  }
  if (args.includes("-o")) {
    process.stderr.write("error: unknown option '-o'\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ reply: "CODEX_KEEP_SKIP_GIT_OK", tool_call: null }));
});
`,
  );

  const events = [];
  const mgr = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [{ id: "codex", name: "Codex", installed: true, path: fakeCodex }],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => events.push(ev),
  });
  t.after(() => mgr.closeAll());

  const s1 = await mgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "codex" });
  await waitForEvent(events, (e) => e.sessionId === s1.sessionId && e.type === "thinking" && e.active === false, 15_000, "codex ladder done");
  assert.equal(events.find((e) => e.sessionId === s1.sessionId && e.type === "assistant_message")?.text, "CODEX_KEEP_SKIP_GIT_OK");

  const calls = JSON.parse(fs.readFileSync(codexLog, "utf8"));
  assert.equal(calls.length, 3, `expected 3 attempts (primary -> drop --ephemeral -> drop -o), got ${JSON.stringify(calls)}`);
  assert.ok(calls[0].includes("--skip-git-repo-check") && calls[0].includes("--ephemeral") && calls[0].includes("-o"));
  assert.ok(calls[1].includes("--skip-git-repo-check") && !calls[1].includes("--ephemeral") && calls[1].includes("-o"), "dropping --ephemeral MUST keep --skip-git-repo-check and -o");
  assert.deepEqual(calls[2], ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-"], "dropping -o MUST keep --skip-git-repo-check and --sandbox read-only");

  // Windows %TEMP% containing `'` and `&` on an un-unwrappable `.cmd`:
  // Verify resolveBootstrapCliLaunch rejects the unsafe -o path with E_UNSAFE_BATCH_ARGS,
  // and BootstrapAgent automatically omits -o while preserving --skip-git-repo-check & parsing stdout JSON cleanly.
  assert.throws(
    () =>
      resolveBootstrapCliLaunch(
        "C:\\tools\\custom-codex.cmd",
        ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-o", "C:\\Users\\O'Brien&Co\\Temp\\aa-codex-1.txt", "-"],
        {
          platform: "win32",
          readFile: () => "@echo off\r\nset FOO=1\r\ncustom-codex.exe %*\r\n",
          exists: () => false,
          find: () => undefined,
        },
      ),
    (err) => err?.code === "E_UNSAFE_BATCH_ARGS",
  );

  const winTempLog = path.join(tmpDir, "codex-wintemp.json");
  const fakeWinCodex = writeExecutableScript(
    path.join(tmpDir, "codex-wintemp"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(winTempLog)}, JSON.stringify(args), "utf8");
  process.stdout.write(JSON.stringify({ reply: "WIN_TEMP_OMIT_O_OK", tool_call: null }));
});
`,
  );
  const winEvents = [];
  const winMgr = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [{ id: "codex", name: "Codex", installed: true, path: fakeWinCodex }],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => winEvents.push(ev),
    resolveCliLaunchImpl: (bin, cliArgs, deps) => {
      // Simulate un-unwrappable .cmd failing CMD_SAFE_ARG_RE on `%TEMP%` with `'` / `&` when `-o` is present
      if (cliArgs.includes("-o")) {
        const err = new Error("custom-codex.cmd is a batch file that cannot be started safely with these arguments.");
        err.code = "E_UNSAFE_BATCH_ARGS";
        throw err;
      }
      return resolveBootstrapCliLaunch(bin, cliArgs, deps);
    },
  });
  t.after(() => winMgr.closeAll());

  const s2 = await winMgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "codex" });
  await waitForEvent(winEvents, (e) => e.sessionId === s2.sessionId && e.type === "thinking" && e.active === false, 15_000, "win temp fallback done");
  assert.equal(winEvents.find((e) => e.sessionId === s2.sessionId && e.type === "assistant_message")?.text, "WIN_TEMP_OMIT_O_OK");
  const finalArgs = JSON.parse(fs.readFileSync(winTempLog, "utf8"));
  assert.ok(!finalArgs.includes("-o"), "must omit -o when %TEMP% has cmd.exe metacharacters");
  assert.ok(finalArgs.includes("--skip-git-repo-check") && finalArgs.includes("--sandbox"), "must keep --skip-git-repo-check and --sandbox read-only");
});

test("buildBootstrapCliEnv strips ambient API keys/CLAUDECODE/ELECTRON_RUN_AS_NODE, merges node search dirs & profile env, and local-terminal includes tool-manager dirs", () => {
  assert.equal(extractRejectedCliFlag("flag provided but not defined: -foo"), "--foo");
  assert.equal(extractRejectedCliFlag("no such option: `--bar`"), "--bar");
  assert.equal(extractRejectedCliFlag("error: unexpected argument '--ephemeral' found"), "--ephemeral");

  const env = buildBootstrapCliEnv({
    baseEnv: {
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-ant-ambient-leak",
      CLAUDECODE: "1",
      ELECTRON_RUN_AS_NODE: "1",
      AA_INTERNAL: "secret",
      HOME: "/tmp/h",
    },
    home: "/tmp/h",
    platform: "linux",
    nodeMod: {
      getSearchDirs: () => ["/tmp/h/.nvm/versions/node/v22.14.0/bin", "/tmp/h/.local/share/mise/shims"],
    },
    profileEnv: {
      CUSTOM_PROFILE_VAR: "hello",
      CLAUDE_CONFIG_DIR: "/tmp/h/.claude-custom",
    },
  });
  assert.equal(env.ANTHROPIC_API_KEY, undefined, "must strip ambient ANTHROPIC_API_KEY");
  assert.equal(env.CLAUDECODE, undefined, "must strip ambient CLAUDECODE");
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined, "must strip ambient ELECTRON_RUN_AS_NODE");
  assert.equal(env.AA_INTERNAL, undefined, "must strip ambient AA_*");
  assert.equal(env.CUSTOM_PROFILE_VAR, "hello", "must apply agent-profiles.json env overrides");
  assert.equal(env.CLAUDE_CONFIG_DIR, "/tmp/h/.claude-custom");
  assert.ok(env.PATH.includes("/tmp/h/.nvm/versions/node/v22.14.0/bin"), "must include node search dirs in PATH");
  assert.ok(env.PATH.includes("/tmp/h/.local/share/mise/shims"), "must include mise shims in PATH");

  const linuxDirs = fallbackAgentSearchDirs("/home/alice", {}, "linux");
  for (const expected of [
    "/home/alice/.local/share/pnpm",
    "/home/alice/.yarn/bin",
    "/home/alice/.local/share/fnm/aliases/default/bin",
    "/home/alice/.asdf/shims",
    "/home/alice/.local/share/mise/shims",
    "/home/linuxbrew/.linuxbrew/bin",
    "/home/alice/.nix-profile/bin",
  ]) {
    assert.ok(linuxDirs.includes(expected), `local-terminal fallbackAgentSearchDirs missing ${expected}`);
  }
});

test("setup.cjs fixes Bug 12a-12e: missing profile command returns undefined, scanAgents clamps + reports upgradeHint/probeStatus/installHint + wires onWarn, profile env beats baseManagedEnv, and managed fallback detect() checks managed CLAUDE_CONFIG_DIR instead of personal ~/.claude", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-b12-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  // Put personal Claude credentials in ~/.claude/settings.json and ~/.claude/.credentials.json!
  const personalClaudeDir = path.join(fakeHome, ".claude");
  fs.mkdirSync(personalClaudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(personalClaudeDir, "settings.json"),
    JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-personal-only-key" } }),
  );
  fs.writeFileSync(path.join(personalClaudeDir, ".credentials.json"), JSON.stringify({ token: "personal-oauth" }));

  const fakeClaudeBin = writeExecutableScript(
    path.join(binDir, "claude-managed"),
    `process.stdout.write(JSON.stringify({ loggedIn: false }));`,
  );

  const dshHostPath = require.resolve("../src/dsh-host.cjs");
  const setupPath = require.resolve("../src/setup.cjs");
  const origDshHost = require.cache[dshHostPath];
  const origSetup = require.cache[setupPath];

  const findExecutableCalls = [];
  const loadProfileOpts = [];
  const evalCompatCalls = [];
  const createClaudeCalls = [];
  const createCodexCalls = [];

  const customClaudeDir = path.join(tmpDir, "custom-claude-profile-dir");
  let activeProfiles = [
    {
      id: "codex",
      name: "Missing Codex Profile",
      command: "definitely-missing-codex-binary",
      env: { PATH: "/custom/profile/path" },
    },
    {
      id: "claude",
      name: "Managed Claude",
      command: fakeClaudeBin,
      env: { PATH: binDir },
      minimumVersion: `9.9.9-${"x".repeat(130)}`,
    },
  ];

  const fakeNodeMod = {
    STRUCTURED_CLI_SPECS: {
      claude: { id: "claude", name: "Claude Code", outdatedBelow: "2.0.0", installHint: "npm install -g @anthropic-ai/claude-code" },
      codex: { id: "codex", name: "Codex", minimumVersions: ["0.136.0"], installHint: "npm install -g @openai/codex" },
    },
    getStructuredCliSpec: (id) =>
      id === "claude"
        ? { id: "claude", name: "Claude Code", outdatedBelow: "2.0.0", installHint: "npm install -g @anthropic-ai/claude-code" }
        : id === "codex"
          ? { id: "codex", name: "Codex", minimumVersions: ["0.136.0"], installHint: "npm install -g @openai/codex" }
          : undefined,
    refreshSearchDirs: async () => [],
    getSearchDirs: () => [binDir],
    findExecutable: (cmd, searchPath) => {
      findExecutableCalls.push({ cmd, searchPath });
      if (cmd === fakeClaudeBin) return fakeClaudeBin;
      return undefined;
    },
    loadAgentProfilesFile: (opts) => {
      loadProfileOpts.push(opts);
      return activeProfiles;
    },
    resolveStructuredProfile: (id, list) => {
      const p = (list || activeProfiles).find((x) => x.id === id);
      if (!p) return undefined;
      return {
        id: p.id,
        baseRuntime: p.extends || p.id,
        name: p.name,
        command: p.command,
        commands: p.commands,
        env: p.env,
        minimumVersion: p.minimumVersion,
        profile: p,
      };
    },
    listCustomStructuredProfiles: () => [],
    probeCliVersion: async () => ({ ok: true, status: "ok", parsedVersion: "1.9.0", rawVersion: "1.9.0" }),
    evaluateCliVersionCompat: (ver, opts) => {
      evalCompatCalls.push({ ver, opts });
      return {
        status: "too_old",
        installedVersion: ver,
        minimumVersion: opts.minimumVersions?.[0] || "2.0.0",
        warning: `W_${"A".repeat(650)}`,
        upgradeHint: opts.installHint,
      };
    },
    scanInstalledAcpAgents: async () => [],
    getAcpAgentSpec: () => undefined,
    isKnownAgentId: (id) => ["claude", "codex"].includes(id),
    // Intentionally OMIT `createRegisteredAdapter` to also verify Bug 12e fallback `createClaudeAdapter(..., { profile, profileId })`!
    createClaudeAdapter: (spec, opts) => {
      createClaudeCalls.push({ spec, opts });
      return {
        kind: "claude",
        detect: async () => ({ found: true, signedIn: "unknown", version: "1.9.0" }),
        listModels: async () => [],
        capabilities: () => ({ fork: "native", ask: ["fork"], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
        open: async () => { throw new Error("unused"); },
        dispose: async () => {},
      };
    },
    createCodexAdapter: (spec, opts) => {
      createCodexCalls.push({ spec, opts });
      return {
        kind: "codex",
        detect: async () => ({ found: false, signedIn: "unknown" }),
        listModels: async () => [],
        capabilities: () => ({ fork: "native", ask: ["fork"], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
        open: async () => { throw new Error("unused"); },
        dispose: async () => {},
      };
    },
  };

  require.cache[dshHostPath] = {
    id: dshHostPath,
    filename: dshHostPath,
    loaded: true,
    exports: {
      nodeDist: () => tmpDir,
      loadNodePackage: async () => fakeNodeMod,
      dshDir: () => tmpDir,
    },
  };
  delete require.cache[setupPath];

  t.after(() => {
    if (origDshHost) require.cache[dshHostPath] = origDshHost;
    else delete require.cache[dshHostPath];
    if (origSetup) require.cache[setupPath] = origSetup;
    else delete require.cache[setupPath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const { createSetupRuntime } = require("../src/setup.cjs");

  // Seed remote mode selecting both `codex` (missing custom command) and `claude`, with NO managed model
  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: "http://127.0.0.1:19999",
        agentIds: ["codex", "claude"],
      }),
      "utf8",
    ),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ status: () => ({ state: "stopped", node: false }), stop: async () => {}, start: async () => {} }),
    agentScanTtlMs: 0,
  });
  t.after(async () => {
    await rt.shutdown();
  });

  // 1. Verify scanAgents passes profile.env.PATH (not ""), wires onWarn, passes installHint, returns upgradeHint/probeStatus, and clamps minimumVersion & compatWarning
  const scanned = await rt.scanAgents({ force: true });
  assert.ok(loadProfileOpts.some((o) => typeof o?.onWarn === "function"), "must wire onWarn into loadAgentProfilesFile");
  assert.ok(
    findExecutableCalls.some((c) => c.cmd === "definitely-missing-codex-binary" && c.searchPath === "/custom/profile/path"),
    `must pass profile.env.PATH to findExecutable instead of "", saw: ${JSON.stringify(findExecutableCalls)}`,
  );
  const codexCard = scanned.find((a) => a.id === "codex");
  assert.equal(codexCard?.installed, false);
  assert.equal(codexCard?.probeStatus, "missing");
  assert.equal(codexCard?.upgradeHint, "npm install -g @openai/codex");

  const claudeCard = scanned.find((a) => a.id === "claude");
  assert.equal(claudeCard?.installed, true);
  assert.equal(claudeCard?.probeStatus, "ok");
  assert.equal(claudeCard?.upgradeHint, "npm install -g @anthropic-ai/claude-code");
  assert.ok(claudeCard?.minimumVersion && claudeCard.minimumVersion.length <= 100, `minimumVersion must be <= 100, got ${claudeCard?.minimumVersion?.length}`);
  assert.ok(claudeCard?.compatWarning && claudeCard.compatWarning.length <= 500, `compatWarning must be <= 500, got ${claudeCard?.compatWarning?.length}`);
  assert.equal(evalCompatCalls[0]?.opts?.installHint, "npm install -g @anthropic-ai/claude-code");

  // 2. Verify Bug 12a (missing codex profile command -> resolveStructuredLauncher returns undefined, NOT treated as real user launcher)
  //    AND Bug 12c (managed fallback claude detect() checks managed <dir>/agents/claude, NOT personal ~/.claude!)
  //    AND Bug 12e (fallback createClaudeAdapter receives { profile, profileId })!
  const prevCfgDir = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    // First remove personal credentials temporarily only during user-launcher check? No — wait:
    // For managed fallback test, keep claude missing from user-launcher check OR use a separate profile!
    // Here personal ~/.claude has settings.json, so user-launcher path runs for claude -> verify Bug 12e first!
    await rt.restoreAdapters();
    const codexConfigured = rt.configuredAgents().find((a) => a.id === "codex");
    assert.equal(codexConfigured?.realCli, undefined, "Bug 12a: missing custom codex command MUST NOT be treated as an installed user launcher");
    assert.equal(createClaudeCalls.length, 1);
    assert.equal(createClaudeCalls[0]?.opts?.profileId, "claude", "Bug 12e: fallback createClaudeAdapter must pass profileId");
    assert.ok(createClaudeCalls[0]?.opts?.profile, "Bug 12e: fallback createClaudeAdapter must pass profile");

    // Now test Bug 12c & 12d on managed fallback:
    // Configure claude profile with explicit `CLAUDE_CONFIG_DIR: customClaudeDir` (empty initially -> not ready during user-launcher check,
    // wait: profileClaudeConfigDir is set -> user-launcher checks customClaudeDir; to hit managed fallback, use profile without CLAUDE_CONFIG_DIR
    // and remove personal creds during adapters() setup, then ADD personal creds afterward and verify managed detect() ignores personal ~/.claude!)
    fs.rmSync(personalClaudeDir, { recursive: true, force: true });
    createClaudeCalls.length = 0;
    const rt2 = createSetupRuntime({
      app: makeFakeApp(userDataDir, fakeHome),
      safeStorage: makeSafeStorage(),
      webIndex,
      getManager: () => ({ status: () => ({ state: "stopped", node: false }), stop: async () => {}, start: async () => {} }),
      agentScanTtlMs: 0,
    });
    t.after(async () => { await rt2.shutdown(); });

    await rt2.restoreAdapters();
    const managedClaude = rt2.configuredAgents().find((a) => a.id === "claude");
    assert.ok(managedClaude && !managedClaude.realCli, "should enter managed fallback when claude is not signed in");

    // Now create credentials ONLY in personal ~/.claude — managed fallback detect() MUST STILL return signedIn: 'no'!
    fs.mkdirSync(personalClaudeDir, { recursive: true });
    fs.writeFileSync(path.join(personalClaudeDir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-personal-only" } }));
    fs.writeFileSync(path.join(personalClaudeDir, ".credentials.json"), JSON.stringify({ token: "personal-only" }));
    const detPersonalOnly = await managedClaude.adapter.detect();
    assert.equal(detPersonalOnly.signedIn, "no", "Bug 12c: managed fallback detect() MUST NOT read personal ~/.claude");

    // Now place credentials in managed <userDataDir>/agents/claude/settings.json -> detect() MUST return signedIn: 'yes'!
    const managedClaudeDir = path.join(userDataDir, "agents", "claude");
    fs.mkdirSync(managedClaudeDir, { recursive: true });
    fs.writeFileSync(path.join(managedClaudeDir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-managed-ok" } }));
    const detManaged = await managedClaude.adapter.detect();
    assert.equal(detManaged.signedIn, "yes", "Bug 12c: managed fallback detect() MUST check managed <dir>/agents/claude");

    // Test Bug 12d: explicit agent-profiles.json env overrides (`CODEX_HOME`, `HOME`) beat `baseManagedEnv` defaults!
    const customCodexHome = path.join(tmpDir, "profile-codex-home");
    const customProfileHome = path.join(tmpDir, "profile-home");
    activeProfiles = [
      {
        id: "codex",
        name: "Profiled Managed Codex",
        command: "definitely-missing-codex-binary",
        env: { CODEX_HOME: customCodexHome, HOME: customProfileHome, CLAUDE_CONFIG_DIR: customClaudeDir },
      },
    ];
    createCodexCalls.length = 0;
    const rt3 = createSetupRuntime({
      app: makeFakeApp(userDataDir, fakeHome),
      safeStorage: makeSafeStorage(),
      webIndex,
      getManager: () => ({ status: () => ({ state: "stopped", node: false }), stop: async () => {}, start: async () => {} }),
      agentScanTtlMs: 0,
    });
    t.after(async () => { await rt3.shutdown(); });
    await rt3.restoreAdapters();
    assert.equal(createCodexCalls.length, 1);
    assert.equal(createCodexCalls[0].spec.env.CODEX_HOME, customCodexHome, "Bug 12d: profile CODEX_HOME must beat baseManagedEnv");
    assert.equal(createCodexCalls[0].spec.env.HOME, customProfileHome, "Bug 12d: profile HOME must beat baseManagedEnv");
    assert.equal(createCodexCalls[0].spec.env.CLAUDE_CONFIG_DIR, customClaudeDir, "Bug 12d: profile CLAUDE_CONFIG_DIR must beat baseManagedEnv");
  } finally {
    if (prevCfgDir !== undefined) process.env.CLAUDE_CONFIG_DIR = prevCfgDir;
  }
});

test("Round 1 Fix #6: bootstrap-agent includes ReadMcpResourceDirTool, omits mcp__* wildcard on Windows .cmd E_UNSAFE_BATCH_ARGS, throws lastErr on exhausted retries, delegates to nodeMod, and prepends structuredProfile.args/extraArgs", async (t) => {
  assert.ok(
    LEGACY_CLAUDE_BUILTIN_TOOLS.includes("ReadMcpResourceDirTool"),
    "LEGACY_CLAUDE_BUILTIN_TOOLS must include ReadMcpResourceDirTool",
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bs-r1-fix6-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Windows .cmd Claude fallback: --settings triggers E_UNSAFE_BATCH_ARGS -> drops --settings ->
  //    enterprise rejects --strict-mcp-config -> adds --disallowedTools mcp__* -> triggers E_UNSAFE_BATCH_ARGS on '*' ->
  //    sets omitWildcardDisallowed=true (keeps --tools "" and non-wildcard MCP resource exclusions) -> SUCCEEDS!
  const winClaudeLog = path.join(tmpDir, "win-claude-calls.json");
  const fakeWinClaude = writeExecutableScript(
    path.join(tmpDir, "win-claude"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  const logFile = ${JSON.stringify(winClaudeLog)};
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
  prev.push(args);
  fs.writeFileSync(logFile, JSON.stringify(prev), "utf8");
  if (args.includes("--strict-mcp-config")) {
    process.stderr.write("Error: --strict-mcp-config is blocked by managed-mcp enterprise policy\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ reply: "WIN_WILDCARD_OMIT_OK", tool_call: null }));
});
`,
  );

  const winEvents = [];
  const winMgr = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [{ id: "claude", name: "Claude Code", installed: true, path: fakeWinClaude, version: "2.1.50" }],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => winEvents.push(ev),
    loadNodeModImpl: async () => null,
    resolveCliLaunchImpl: (bin, cliArgs, deps) => {
      // Simulate un-unwrappable Windows .cmd rejecting `{` / `"` (--settings) AND `*` (mcp__*)
      if (cliArgs.some((a) => /[{"*]/.test(String(a)))) {
        const err = new Error("claude.cmd is a batch file that cannot be started safely with these arguments.");
        err.code = "E_UNSAFE_BATCH_ARGS";
        throw err;
      }
      return resolveBootstrapCliLaunch(bin, cliArgs, deps);
    },
  });
  t.after(() => winMgr.closeAll());

  const s1 = await winMgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(winEvents, (e) => e.sessionId === s1.sessionId && e.type === "thinking" && e.active === false, 15_000, "win wildcard omit done");
  assert.equal(winEvents.find((e) => e.sessionId === s1.sessionId && e.type === "assistant_message")?.text, "WIN_WILDCARD_OMIT_OK");
  const winCalls = JSON.parse(fs.readFileSync(winClaudeLog, "utf8"));
  const finalWinArgs = winCalls[winCalls.length - 1];
  assert.ok(finalWinArgs.includes("--tools") && finalWinArgs[finalWinArgs.indexOf("--tools") + 1] === "", "must preserve --tools ''");
  assert.ok(!finalWinArgs.some((a) => String(a).includes("*")), `must omit '*' wildcard on Windows .cmd fallback: ${JSON.stringify(finalWinArgs)}`);
  assert.ok(finalWinArgs.includes("--disallowedTools"), "must keep non-wildcard MCP resource tool exclusions");

  // 2. Exhausted retry loop MUST throw lastErr (emitting an error event) instead of silently returning ""!
  const alwaysFailClaude = writeExecutableScript(
    path.join(tmpDir, "claude-always-unknown"),
    `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write("error: unknown option '--always-bad-claude'\\n");
  process.exit(2);
});
`,
  );
  const failEvents = [];
  const failMgr = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [{ id: "claude", name: "Claude Code", installed: true, path: alwaysFailClaude }],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => failEvents.push(ev),
    loadNodeModImpl: async () => null,
  });
  t.after(() => failMgr.closeAll());

  const sFail = await failMgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(failEvents, (e) => e.sessionId === sFail.sessionId && e.type === "thinking" && e.active === false, 15_000, "exhausted retry done");
  const errEv = failEvents.find((e) => e.sessionId === sFail.sessionId && e.type === "error");
  assert.ok(errEv, `exhausted Claude retry loop MUST surface error instead of empty reply; events=${JSON.stringify(failEvents)}`);
  assert.match(String(errEv.message || ""), /always-bad-claude|unknown option/i);

  // 3. Delegates resolveSpawnLaunch / UNKNOWN_CLI_FLAG_RE / extractRejectedCliFlag to nodeMod,
  //    passes detected version to resolveStructuredProfile, and prepends structuredProfile.args + extraArgs!
  const profileArgsLog = path.join(tmpDir, "profile-args.json");
  const fakeProfileCodex = writeExecutableScript(
    path.join(tmpDir, "profile-codex"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(profileArgsLog)}, JSON.stringify(args), "utf8");
  process.stdout.write(JSON.stringify({ reply: "PROFILE_ARGS_OK", tool_call: null }));
});
`,
  );
  let resolveSpawnCalls = 0;
  let passedVersionToProfile;
  const mockNodeMod = {
    resolveSpawnLaunch: (exe, args) => {
      resolveSpawnCalls++;
      return { file: exe, args: [...args] };
    },
    UNKNOWN_CLI_FLAG_RE: UNKNOWN_FLAG_RE,
    extractRejectedCliFlag: (s) => extractRejectedCliFlag(s),
    loadAgentProfilesFile: () => [{ id: "codex", args: ["--profile", "corp"], extraArgs: ["-c", "foo=1"] }],
    resolveStructuredProfile: (_id, _list, version) => {
      passedVersionToProfile = version;
      return {
        id: "codex",
        baseRuntime: "codex",
        args: ["--profile", "corp"],
        extraArgs: ["-c", "foo=1"],
        profile: { id: "codex" },
      };
    },
  };
  const profEvents = [];
  const profMgr = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [{ id: "codex", name: "Codex", installed: true, path: fakeProfileCodex, version: "0.179.0" }],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => profEvents.push(ev),
    loadNodeModImpl: async () => mockNodeMod,
  });
  t.after(() => profMgr.closeAll());

  const sProf = await profMgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "codex" });
  await waitForEvent(profEvents, (e) => e.sessionId === sProf.sessionId && e.type === "thinking" && e.active === false, 15_000, "profile args done");
  assert.equal(profEvents.find((e) => e.sessionId === sProf.sessionId && e.type === "assistant_message")?.text, "PROFILE_ARGS_OK");
  assert.equal(passedVersionToProfile, "0.179.0", "must pass detected version to resolveStructuredProfile");
  assert.ok(resolveSpawnCalls >= 1, "must delegate CLI launch resolution to nodeMod.resolveSpawnLaunch");
  const recordedCodexArgs = JSON.parse(fs.readFileSync(profileArgsLog, "utf8"));
  assert.deepEqual(
    recordedCodexArgs.slice(0, 5),
    ["--profile", "corp", "-c", "foo=1", "exec"],
    `must prepend structuredProfile.args & extraArgs before exec; saw ${JSON.stringify(recordedCodexArgs)}`,
  );
});

test("Round 1 Fix #4 & #7: setup.cjs ignores unmatched versionRules[].env, rejects ambient process.env.ANTHROPIC_API_KEY fake login, does not fake signedIn:yes on empty CLAUDE_CONFIG_DIR, wires authCheck, surfaces diagnostics, and clamps cards", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-r1-fix7-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  const binDir = path.join(tmpDir, "bin");
  const emptyClaudeCfgDir = path.join(tmpDir, "empty-claude-cfg");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(emptyClaudeCfgDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const fakeClaudeBin = writeExecutableScript(
    path.join(binDir, "claude"),
    `
if (process.argv.includes("auth")) {
  process.stdout.write(JSON.stringify({ loggedIn: false }));
  process.exit(0);
}
process.stdout.write("2.1.50 (Claude Code)\\n");
`,
  );
  const fakeBrokenCodex = writeExecutableScript(
    path.join(binDir, "codex"),
    `process.stderr.write("broken codex\\n"); process.exit(2);`,
  );
  const fakeCorpBin = writeExecutableScript(
    path.join(binDir, "claude-corp"),
    `process.stdout.write("2.1.80 (Claude Code)\\n");`,
  );

  const dshHostPath = require.resolve("../src/dsh-host.cjs");
  const setupPath = require.resolve("../src/setup.cjs");
  const origDshHost = require.cache[dshHostPath];
  const origSetup = require.cache[setupPath];

  const createRegisteredCalls = [];
  const authCheckCalls = [];
  const profiles = [
    {
      id: "claude",
      name: `Claude_${"X".repeat(260)}`,
      command: fakeClaudeBin,
      // Unmatched >=3.0.0 rule defining CLAUDE_CONFIG_DIR must NOT strip managed CLAUDE_CONFIG_DIR on 2.1.50!
      versionRules: [
        { whenVersion: ">=3.0.0", env: { CLAUDE_CONFIG_DIR: "/future/v3/claude" } },
      ],
    },
    {
      id: "claude-corp",
      name: "Claude Corp",
      extends: "claude",
      command: fakeCorpBin,
      authCheck: { args: ["whoami"], signedOutPattern: "not logged in" },
    },
  ];

  const fakeNodeMod = {
    STRUCTURED_CLI_SPECS: {
      claude: { id: "claude", name: "Claude Code", outdatedBelow: "2.0.0", installHint: "npm install -g @anthropic-ai/claude-code" },
      codex: { id: "codex", name: "Codex", minimumVersions: ["0.136.0"], installHint: "npm install -g @openai/codex" },
    },
    getStructuredCliSpec: (id) =>
      id === "claude"
        ? { id: "claude", name: "Claude Code", outdatedBelow: "2.0.0", installHint: "npm install -g @anthropic-ai/claude-code" }
        : id === "codex"
          ? { id: "codex", name: "Codex", minimumVersions: ["0.136.0"], installHint: "npm install -g @openai/codex" }
          : undefined,
    refreshSearchDirs: async () => [],
    getSearchDirs: () => [binDir],
    findExecutable: (cmd) => {
      if (cmd === fakeClaudeBin || cmd === "claude") return fakeClaudeBin;
      if (cmd === fakeBrokenCodex || cmd === "codex") return fakeBrokenCodex;
      if (cmd === fakeCorpBin) return fakeCorpBin;
      return undefined;
    },
    cleanEnv: (env) => {
      const out = { ...env };
      delete out.ANTHROPIC_API_KEY;
      delete out.ANTHROPIC_AUTH_TOKEN;
      delete out.CLAUDE_CODE_OAUTH_TOKEN;
      return out;
    },
    loadAgentProfilesFile: () => profiles,
    resolveStructuredProfile: (id, list, version) => {
      const p = (list || profiles).find((x) => x.id === id);
      if (!p) return undefined;
      // Only apply >=3.0.0 rule when version starts with "3."
      const matchedV3 = typeof version === "string" && version.startsWith("3.");
      return {
        id: p.id,
        baseRuntime: p.extends || p.id,
        name: p.name,
        command: p.command,
        authCheck: p.authCheck,
        ...(matchedV3 && p.versionRules?.[0]?.env ? { env: p.versionRules[0].env } : {}),
        profile: p,
      };
    },
    listCustomStructuredProfiles: () => [
      {
        id: "claude-corp",
        baseRuntime: "claude",
        name: "Claude Corp",
        command: fakeCorpBin,
        authCheck: { args: ["whoami"], signedOutPattern: "not logged in" },
        profile: profiles[1],
      },
    ],
    probeCliVersion: async ({ agentId, executable }) => {
      if (agentId === "codex") return { ok: false, status: "refused", exitCode: 2 };
      if (executable === fakeCorpBin) return { ok: true, status: "ok", parsedVersion: "2.1.80", rawVersion: "2.1.80" };
      return { ok: true, status: "ok", parsedVersion: "2.1.50", rawVersion: "2.1.50" };
    },
    evaluateCliVersionCompat: (ver) => ({ status: "supported", installedVersion: ver }),
    buildDeclarativeAuthParser: (check) => () => (check ? "no" : "unknown"),
    probeAcpAuthStatus: async (spec) => {
      authCheckCalls.push({ id: spec.id, args: spec.authCheckArgs });
      return "no";
    },
    scanInstalledAcpAgents: async () => [
      {
        id: "broken-acp",
        name: `BrokenACP_${"B".repeat(250)}`,
        command: `cmd_${"C".repeat(450)}`,
        args: Array.from({ length: 45 }, () => "A".repeat(450)),
        installed: false,
        path: "/usr/local/bin/broken-acp",
        probeStatus: "timeout",
        installHint: "I".repeat(550),
      },
    ],
    getAcpAgentSpec: () => undefined,
    isKnownAgentId: (id) => ["claude", "codex", "claude-corp"].includes(id),
    createRegisteredAdapter: (id, opts) => {
      createRegisteredCalls.push({ id, opts });
      return {
        kind: id,
        detect: async () => ({ found: true, signedIn: "unknown", version: "2.1.50" }),
        listModels: async () => [],
        capabilities: () => ({ fork: "native", ask: ["fork"], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
        open: async () => { throw new Error("unused"); },
        dispose: async () => {},
      };
    },
  };

  require.cache[dshHostPath] = {
    id: dshHostPath,
    filename: dshHostPath,
    loaded: true,
    exports: {
      nodeDist: () => tmpDir,
      loadNodePackage: async () => fakeNodeMod,
      dshDir: () => tmpDir,
    },
  };
  delete require.cache[setupPath];

  const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
  const prevClaudeCfgDir = process.env.CLAUDE_CONFIG_DIR;

  t.after(() => {
    if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
    if (prevClaudeCfgDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeCfgDir;
    if (origDshHost) require.cache[dshHostPath] = origDshHost;
    else delete require.cache[dshHostPath];
    if (origSetup) require.cache[setupPath] = origSetup;
    else delete require.cache[setupPath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const { createSetupRuntime } = require("../src/setup.cjs");

  // Seed remote mode with selected 'claude' and NO model API configured
  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({ mode: "remote", target: "http://127.0.0.1:19999", agentIds: ["claude"] }), "utf8"),
  );

  // Set ambient ANTHROPIC_API_KEY (which cleanEnv() strips at runtime!) and empty CLAUDE_CONFIG_DIR
  process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-must-not-fake-login";
  delete process.env.CLAUDE_CONFIG_DIR;

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ status: () => ({ state: "stopped", node: false }), stop: async () => {}, start: async () => {} }),
    agentScanTtlMs: 0,
  });
  t.after(async () => { await rt.shutdown(); });

  // 1. scanAgents:
  //    - ambient ANTHROPIC_API_KEY MUST NOT produce signedIn: 'yes' or readiness: 'ready' for claude!
  //    - supported claude MUST omit upgradeHint!
  //    - failed codex probe and failed ACP probe MUST surface diagnostics!
  //    - claude-corp authCheck MUST be invoked and set signedIn: 'no', readiness: 'needs_login'!
  //    - oversized fields MUST be clamped!
  const scanned = await rt.scanAgents({ force: true });
  const claudeCard = scanned.find((a) => a.id === "claude");
  assert.ok(claudeCard);
  assert.notEqual(claudeCard.signedIn, "yes", "ambient process.env.ANTHROPIC_API_KEY must NOT produce fake signedIn:'yes'");
  assert.equal(claudeCard.readiness, "needs_login", "ambient ANTHROPIC_API_KEY must NOT mark claude ready");
  assert.equal(claudeCard.upgradeHint, undefined, "supported claude must omit upgradeHint");
  assert.ok(claudeCard.name.length <= 200, "claude name must be clamped to <= 200");

  const codexCard = scanned.find((a) => a.id === "codex");
  assert.equal(codexCard?.installed, false);
  assert.ok(
    codexCard?.diagnostics?.some((d) => d.code === "cli_probe_refused"),
    `failed codex probe must surface diagnostics; got ${JSON.stringify(codexCard?.diagnostics)}`,
  );

  const corpCard = scanned.find((a) => a.id === "claude-corp");
  assert.ok(authCheckCalls.some((c) => c.id === "claude-corp"), "structured profile authCheck must run via probeAcpAuthStatus");
  assert.equal(corpCard?.signedIn, "no");
  assert.equal(corpCard?.readiness, "needs_login");

  const acpCard = scanned.find((a) => a.id === "broken-acp");
  assert.ok(acpCard);
  assert.ok(acpCard.name.length <= 200);
  assert.ok((acpCard.command?.length ?? 0) <= 400);
  assert.ok((acpCard.args?.length ?? 0) <= 40 && acpCard.args.every((a) => a.length <= 400));
  assert.ok((acpCard.installHint?.length ?? 0) <= 500);
  assert.ok(
    acpCard.diagnostics?.some((d) => d.code === "cli_probe_timeout"),
    `failed ACP scan entry must surface diagnostics; got ${JSON.stringify(acpCard.diagnostics)}`,
  );

  // 2. Unmatched >=3.0.0 versionRules[].env MUST NOT strip managed CLAUDE_CONFIG_DIR on Claude 2.1.50!
  createRegisteredCalls.length = 0;
  await rt.restoreAdapters();
  const managedCall = createRegisteredCalls.find((c) => c.id === "claude");
  assert.ok(managedCall, "unauthenticated claude (with only ambient API key) must enter managed fallback");
  assert.equal(
    managedCall.opts.env?.CLAUDE_CONFIG_DIR,
    path.join(userDataDir, "agents", "claude"),
    "unmatched versionRules[].env MUST NOT strip managed CLAUDE_CONFIG_DIR on Claude 2.1.50",
  );

  // 3. Setting empty CLAUDE_CONFIG_DIR without credentials MUST NOT hardcode signedIn:'yes' on adapters() detect()!
  process.env.CLAUDE_CONFIG_DIR = emptyClaudeCfgDir;
  const rtEmptyCfg = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ status: () => ({ state: "stopped", node: false }), stop: async () => {}, start: async () => {} }),
    agentScanTtlMs: 0,
  });
  t.after(async () => { await rtEmptyCfg.shutdown(); });
  await rtEmptyCfg.restoreAdapters();
  const emptyCfgClaude = rtEmptyCfg.configuredAgents().find((a) => a.id === "claude");
  assert.ok(emptyCfgClaude, "claude should configure against custom CLAUDE_CONFIG_DIR");
  const detEmpty = await emptyCfgClaude.adapter.detect();
  assert.notEqual(detEmpty.signedIn, "yes", "empty CLAUDE_CONFIG_DIR without credentials MUST NOT hardcode signedIn:'yes'");
  assert.equal(detEmpty.signedIn, "no");
});

test("Round 2: Claude bootstrap injects DISABLE_AUTOUPDATER=1 (respecting explicit profile '0'), honors hasEnterpriseManagedMcpFile, retries fallbackArgs for Claude & Codex, and honors versionPattern", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bs-r2-"));
  const prevDisableAuto = process.env.DISABLE_AUTOUPDATER;
  delete process.env.DISABLE_AUTOUPDATER;
  t.after(() => {
    if (prevDisableAuto === undefined) delete process.env.DISABLE_AUTOUPDATER;
    else process.env.DISABLE_AUTOUPDATER = prevDisableAuto;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Claude DISABLE_AUTOUPDATER=1 default + explicit structuredProfile.env.DISABLE_AUTOUPDATER='0' + enterprise managed-mcp.json skip
  const claudeEnvLog = path.join(tmpDir, "claude-env.json");
  const fakeClaudeEnv = writeExecutableScript(
    path.join(tmpDir, "claude-env"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  const logFile = ${JSON.stringify(claudeEnvLog)};
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
  prev.push({ args, disableAutoupdater: process.env.DISABLE_AUTOUPDATER ?? null });
  fs.writeFileSync(logFile, JSON.stringify(prev), "utf8");
  process.stdout.write(JSON.stringify({ reply: "CLAUDE_ENV_OK", tool_call: null }));
});
`,
  );

  // 1a. Default Claude bootstrap (no DISABLE_AUTOUPDATER in profile.env) -> injects DISABLE_AUTOUPDATER='1'
  let events = [];
  let mgr = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [{ id: "claude", name: "Claude Code", installed: true, path: fakeClaudeEnv, version: "2.1.50" }],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => events.push(ev),
    loadNodeModImpl: async () => ({
      hasEnterpriseManagedMcpFile: () => true,
      loadAgentProfilesFile: () => [{ id: "claude" }],
      resolveStructuredProfile: () => ({ id: "claude", baseRuntime: "claude", profile: { id: "claude" } }),
    }),
  });
  t.after(() => mgr.closeAll());

  const s1 = await mgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(events, (e) => e.sessionId === s1.sessionId && e.type === "thinking" && e.active === false, 15_000, "claude default env done");
  let recorded = JSON.parse(fs.readFileSync(claudeEnvLog, "utf8"));
  assert.equal(recorded[0].disableAutoupdater, "1", "Claude bootstrap MUST inject DISABLE_AUTOUPDATER=1 by default");
  assert.ok(!recorded[0].args.includes("--strict-mcp-config"), "hasEnterpriseManagedMcpFile()=true must skip --strict-mcp-config on first attempt");
  assert.ok(
    recorded[0].args.includes("--disallowedTools")
    && recorded[0].args[recorded[0].args.indexOf("--disallowedTools") + 1] === "mcp__*,ListMcpResourcesTool,ReadMcpResourceTool,ReadMcpResourceDirTool",
    "Enterprise managed-mcp.json isolation must block wildcard mcp__* AND all 3 MCP resource read tools",
  );

  // 1b. Explicit structuredProfile.env.DISABLE_AUTOUPDATER='0' MUST be respected!
  events = [];
  const mgrOverride = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [{ id: "claude", name: "Claude Code", installed: true, path: fakeClaudeEnv, version: "2.1.50" }],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => events.push(ev),
    loadNodeModImpl: async () => ({
      hasEnterpriseManagedMcpFile: () => false,
      loadAgentProfilesFile: () => [{ id: "claude", env: { DISABLE_AUTOUPDATER: "0" } }],
      resolveStructuredProfile: () => ({
        id: "claude",
        baseRuntime: "claude",
        env: { DISABLE_AUTOUPDATER: "0" },
        profile: { id: "claude", env: { DISABLE_AUTOUPDATER: "0" } },
      }),
    }),
  });
  t.after(() => mgrOverride.closeAll());

  const s2 = await mgrOverride.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(events, (e) => e.sessionId === s2.sessionId && e.type === "thinking" && e.active === false, 15_000, "claude override env done");
  recorded = JSON.parse(fs.readFileSync(claudeEnvLog, "utf8"));
  assert.equal(recorded[1].disableAutoupdater, "0", "Claude bootstrap MUST respect explicit structuredProfile.env.DISABLE_AUTOUPDATER='0'");

  // 2. Claude & Codex one-shot fallbackArgs retry on unknown-flag startup failure
  const claudeFbLog = path.join(tmpDir, "claude-fb.json");
  const fakeClaudeFb = writeExecutableScript(
    path.join(tmpDir, "claude-fb"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  const logFile = ${JSON.stringify(claudeFbLog)};
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
  prev.push(args);
  fs.writeFileSync(logFile, JSON.stringify(prev), "utf8");
  if (args.includes("--claude-primary-unknown")) {
    process.stderr.write("error: unknown option '--claude-primary-unknown'\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ reply: "CLAUDE_FALLBACK_ARGS_OK", tool_call: null }));
});
`,
  );

  const codexFbLog = path.join(tmpDir, "codex-fb.json");
  const fakeCodexFb = writeExecutableScript(
    path.join(tmpDir, "codex-fb"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  const logFile = ${JSON.stringify(codexFbLog)};
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : [];
  prev.push(args);
  fs.writeFileSync(logFile, JSON.stringify(prev), "utf8");
  if (args.includes("--codex-primary-unknown")) {
    process.stderr.write("error: unexpected argument '--codex-primary-unknown' found\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ reply: "CODEX_FALLBACK_ARGS_OK", tool_call: null }));
});
`,
  );

  const fbEvents = [];
  const fbMgr = createBootstrapAgentManager({
    setup: {
      scanAgents: async () => [
        { id: "claude", name: "Claude Code", installed: true, path: fakeClaudeFb, version: "2.1.50" },
        { id: "codex", name: "Codex", installed: true, path: fakeCodexFb, version: "0.175.0" },
      ],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => fbEvents.push(ev),
    loadNodeModImpl: async () => ({
      hasEnterpriseManagedMcpFile: () => false,
      loadAgentProfilesFile: () => [],
      resolveStructuredProfile: (id) =>
        id === "claude"
          ? {
              id: "claude",
              baseRuntime: "claude",
              args: ["--claude-primary-unknown"],
              fallbackArgs: ["--claude-legacy-ok"],
              profile: { id: "claude" },
            }
          : {
              id: "codex",
              baseRuntime: "codex",
              args: ["--codex-primary-unknown"],
              fallbackArgs: ["--codex-legacy-ok"],
              profile: { id: "codex" },
            },
    }),
  });
  t.after(() => fbMgr.closeAll());

  const sClaudeFb = await fbMgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(fbEvents, (e) => e.sessionId === sClaudeFb.sessionId && e.type === "thinking" && e.active === false, 15_000, "claude fallbackArgs done");
  assert.equal(fbEvents.find((e) => e.sessionId === sClaudeFb.sessionId && e.type === "assistant_message")?.text, "CLAUDE_FALLBACK_ARGS_OK");
  const claudeFbCalls = JSON.parse(fs.readFileSync(claudeFbLog, "utf8"));
  assert.equal(claudeFbCalls.length, 2, `expected primary + fallbackArgs retry for Claude; saw ${JSON.stringify(claudeFbCalls)}`);
  assert.equal(claudeFbCalls[0][0], "--claude-primary-unknown");
  assert.equal(claudeFbCalls[1][0], "--claude-legacy-ok");
  assert.ok(claudeFbCalls[1].includes("--tools") && claudeFbCalls[1].includes("--strict-mcp-config"), "fallbackArgs retry must keep built-in Claude security flags intact");

  fbEvents.length = 0;
  const sCodexFb = await fbMgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "codex" });
  await waitForEvent(fbEvents, (e) => e.sessionId === sCodexFb.sessionId && e.type === "thinking" && e.active === false, 15_000, "codex fallbackArgs done");
  assert.equal(fbEvents.find((e) => e.sessionId === sCodexFb.sessionId && e.type === "assistant_message")?.text, "CODEX_FALLBACK_ARGS_OK");
  const codexFbCalls = JSON.parse(fs.readFileSync(codexFbLog, "utf8"));
  assert.equal(codexFbCalls.length, 2, `expected primary + fallbackArgs retry for Codex; saw ${JSON.stringify(codexFbCalls)}`);
  assert.equal(codexFbCalls[0][0], "--codex-primary-unknown");
  assert.equal(codexFbCalls[1][0], "--codex-legacy-ok");
  assert.ok(codexFbCalls[1].includes("--skip-git-repo-check") && codexFbCalls[1].includes("--sandbox"), "fallbackArgs retry must keep built-in Codex safety flags intact");

  // 3. bootstrap-agent.cjs honors structuredProfile.versionPattern when probing CLI version
  const verPatLog = path.join(tmpDir, "ver-pat-args.json");
  const fakeVerPatClaude = writeExecutableScript(
    path.join(tmpDir, "claude-ver-pat"),
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(verPatLog)}, JSON.stringify(args), "utf8");
  process.stdout.write(JSON.stringify({ reply: "VERSION_PATTERN_OK", tool_call: null }));
});
`,
  );
  let receivedCustomParser;
  const vpEvents = [];
  const vpMgr = createBootstrapAgentManager({
    setup: {
      // Omit `version` so bootstrap probes via nodeMod.probeCliVersion
      scanAgents: async () => [{ id: "claude", name: "Claude Code", installed: true, path: fakeVerPatClaude }],
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: false } }),
    },
    emitEvent: (ev) => vpEvents.push(ev),
    loadNodeModImpl: async () => ({
      hasEnterpriseManagedMcpFile: () => false,
      loadAgentProfilesFile: () => [
        {
          id: "claude",
          versionPattern: "corp-claude-v(\\d+\\.\\d+\\.\\d+)",
          versionRules: [{ whenVersion: ">=3.0.0", args: ["--matched-v3"] }],
        },
      ],
      resolveStructuredProfile: (_id, _list, version) => ({
        id: "claude",
        baseRuntime: "claude",
        versionPattern: "corp-claude-v(\\d+\\.\\d+\\.\\d+)",
        ...(version === "3.2.0" ? { args: ["--matched-v3"] } : {}),
        profile: {
          id: "claude",
          versionPattern: "corp-claude-v(\\d+\\.\\d+\\.\\d+)",
          versionRules: [{ whenVersion: ">=3.0.0", args: ["--matched-v3"] }],
        },
      }),
      probeCliVersion: async (opts) => {
        receivedCustomParser = opts.customParser;
        const raw = "corp-claude-v3.2.0 (internal)";
        const parsed = typeof opts.customParser === "function" ? opts.customParser(raw) : undefined;
        return { ok: true, status: "ok", rawOutput: raw, rawVersion: raw, ...(parsed ? { parsedVersion: parsed } : {}) };
      },
    }),
  });
  t.after(() => vpMgr.closeAll());

  const sVp = await vpMgr.start({ mode: "deploy-server", lang: "en", engine: "cli", cliId: "claude" });
  await waitForEvent(vpEvents, (e) => e.sessionId === sVp.sessionId && e.type === "thinking" && e.active === false, 15_000, "versionPattern probe done");
  assert.equal(vpEvents.find((e) => e.sessionId === sVp.sessionId && e.type === "assistant_message")?.text, "VERSION_PATTERN_OK");
  assert.equal(typeof receivedCustomParser, "function", "bootstrap-agent must pass compiled versionPattern customParser to probeCliVersion");
  const vpArgs = JSON.parse(fs.readFileSync(verPatLog, "utf8"));
  assert.equal(vpArgs[0], "--matched-v3", `versionPattern-extracted 3.2.0 must match >=3.0.0 rule; saw ${JSON.stringify(vpArgs)}`);
});

test("Round 2: setup.cjs claudeLoggedIn cache is not poisoned by explicit ANTHROPIC_API_KEY, scanAgents honors minimumVersions[]/versionPattern, and adapters() honors authCheck", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-r2-cache-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  // Unauthenticated default claude CLI
  const fakeClaudeBin = writeExecutableScript(
    path.join(binDir, "claude"),
    `
if (process.argv.includes("auth")) {
  process.stdout.write(JSON.stringify({ loggedIn: false }));
  process.exit(0);
}
process.stdout.write("corp-claude-build 1.4.2\\n");
`,
  );
  const fakeCodexBin = writeExecutableScript(
    path.join(binDir, "codex"),
    `process.stdout.write("codex-cli 0.175.0\\n");`,
  );

  // Seed ~/.codex/auth.json so Codex looks locally configured — authCheck MUST still override it in adapters()!
  const codexHome = path.join(fakeHome, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "stale" } }));

  const dshHostPath = require.resolve("../src/dsh-host.cjs");
  const setupPath = require.resolve("../src/setup.cjs");
  const origDshHost = require.cache[dshHostPath];
  const origSetup = require.cache[setupPath];

  let activeProfiles = [
    {
      id: "claude",
      name: "Claude Explicit Key",
      command: fakeClaudeBin,
      env: { ANTHROPIC_API_KEY: "sk-ant-explicit-profile-key" },
      versionPattern: "corp-claude-build\\s+(\\d+\\.\\d+\\.\\d+)",
      minimumVersions: ["1.5.0", "2.1.0"],
    },
  ];
  const probeCalls = [];
  const evalCalls = [];
  const authProbeCalls = [];

  const fakeNodeMod = {
    STRUCTURED_CLI_SPECS: {
      claude: { id: "claude", name: "Claude Code", outdatedBelow: "2.0.0", installHint: "npm install -g @anthropic-ai/claude-code" },
      codex: { id: "codex", name: "Codex", minimumVersions: ["0.136.0"], installHint: "npm install -g @openai/codex" },
    },
    getStructuredCliSpec: (id) =>
      id === "claude"
        ? { id: "claude", name: "Claude Code", outdatedBelow: "2.0.0", installHint: "npm install -g @anthropic-ai/claude-code" }
        : id === "codex"
          ? { id: "codex", name: "Codex", minimumVersions: ["0.136.0"], installHint: "npm install -g @openai/codex" }
          : undefined,
    refreshSearchDirs: async () => [],
    getSearchDirs: () => [binDir],
    findExecutable: (cmd) => {
      if (cmd === fakeClaudeBin || cmd === "claude") return fakeClaudeBin;
      if (cmd === fakeCodexBin || cmd === "codex") return fakeCodexBin;
      return undefined;
    },
    loadAgentProfilesFile: () => activeProfiles,
    resolveStructuredProfile: (id, list) => {
      const p = (list || activeProfiles).find((x) => x.id === id);
      if (!p) return undefined;
      return {
        id: p.id,
        baseRuntime: p.extends || p.id,
        name: p.name,
        command: p.command,
        env: p.env,
        authCheck: p.authCheck,
        versionPattern: p.versionPattern,
        minimumVersions: p.minimumVersions,
        profile: p,
      };
    },
    listCustomStructuredProfiles: () => [],
    probeCliVersion: async (opts) => {
      probeCalls.push(opts);
      if (opts.agentId === "claude") {
        const raw = "corp-claude-build 1.4.2";
        const parsed = typeof opts.customParser === "function" ? opts.customParser(raw) : undefined;
        return { ok: true, status: "ok", rawOutput: raw, rawVersion: raw, ...(parsed ? { parsedVersion: parsed } : {}) };
      }
      return { ok: true, status: "ok", parsedVersion: "0.175.0", rawVersion: "0.175.0" };
    },
    evaluateCliVersionCompat: (ver, opts) => {
      evalCalls.push({ ver, opts });
      return {
        status: opts.minimumVersions?.[0] === "1.5.0" ? "too_old" : "supported",
        installedVersion: ver,
        minimumVersion: opts.minimumVersions?.[0],
      };
    },
    probeStructuredProfileAuth: async (profile, bin) => {
      authProbeCalls.push({ id: profile?.id, bin });
      return "no";
    },
    scanInstalledAcpAgents: async () => [],
    getAcpAgentSpec: () => undefined,
    isKnownAgentId: (id) => ["claude", "codex"].includes(id),
    createRegisteredAdapter: (id) => ({
      kind: id,
      detect: async () => ({ found: true, signedIn: "unknown", version: id === "claude" ? "1.4.2" : "0.175.0", path: id === "claude" ? fakeClaudeBin : fakeCodexBin }),
      listModels: async () => [],
      capabilities: () => ({ fork: "native", ask: ["fork"], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
      open: async () => { throw new Error("unused"); },
      dispose: async () => {},
    }),
  };

  require.cache[dshHostPath] = {
    id: dshHostPath,
    filename: dshHostPath,
    loaded: true,
    exports: {
      nodeDist: () => tmpDir,
      loadNodePackage: async () => fakeNodeMod,
      dshDir: () => tmpDir,
    },
  };
  delete require.cache[setupPath];

  const prevClaudeCfgDir = process.env.CLAUDE_CONFIG_DIR;
  const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.ANTHROPIC_API_KEY;

  t.after(() => {
    if (prevClaudeCfgDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeCfgDir;
    if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
    if (origDshHost) require.cache[dshHostPath] = origDshHost;
    else delete require.cache[dshHostPath];
    if (origSetup) require.cache[setupPath] = origSetup;
    else delete require.cache[setupPath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const { createSetupRuntime } = require("../src/setup.cjs");
  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({ mode: "remote", target: "http://127.0.0.1:19999", agentIds: ["claude", "codex"] }), "utf8"),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ status: () => ({ state: "stopped", node: false }), stop: async () => {}, start: async () => {} }),
    agentScanTtlMs: 0,
  });
  t.after(async () => { await rt.shutdown(); });

  // 1. First scan WITH explicit ANTHROPIC_API_KEY in profile.env + versionPattern + minimumVersions[]
  const scan1 = await rt.scanAgents({ force: false });
  const c1 = scan1.find((a) => a.id === "claude");
  assert.equal(c1?.signedIn, "yes", "explicit profile ANTHROPIC_API_KEY authenticates first scan");
  assert.equal(c1?.readiness, "ready");
  assert.equal(c1?.version, "1.4.2", "setup.cjs must pass versionPattern customParser into probeCliVersion");
  assert.equal(c1?.compatStatus, "too_old", "setup.cjs must pass profile.minimumVersions[] into evaluateCliVersionCompat");
  assert.deepEqual(evalCalls.find((e) => e.opts?.agentId === "claude")?.opts?.minimumVersions, ["1.5.0", "2.1.0"]);

  // 2. Second scan (force: false, SAME runtime & claudeAuthCache) WITHOUT explicit ANTHROPIC_API_KEY!
  //    MUST NOT return cached false-positive signedIn:'yes' from the previous explicit-key probe!
  activeProfiles = [
    {
      id: "claude",
      name: "Claude Default Unauthed",
      command: fakeClaudeBin,
    },
  ];
  const scan2 = await rt.scanAgents({ force: false });
  const c2 = scan2.find((a) => a.id === "claude");
  assert.notEqual(c2?.signedIn, "yes", "explicit ANTHROPIC_API_KEY probe MUST NOT poison claudeAuthCache for unauthenticated default CLI");
  assert.equal(c2?.readiness, "needs_login");

  // 3. adapters() built-in claude & codex detect() overrides honor structuredProfile.authCheck
  activeProfiles = [
    {
      id: "claude",
      name: "Claude Corp Auth",
      command: fakeClaudeBin,
      authCheck: { args: ["whoami"], signedOutPattern: "not signed in" },
    },
    {
      id: "codex",
      name: "Codex Corp Auth",
      command: fakeCodexBin,
      authCheck: { args: ["login", "status"], signedOutPattern: "not signed in" },
    },
  ];
  authProbeCalls.length = 0;
  await rt.restoreAdapters();
  const configuredClaude = rt.configuredAgents().find((a) => a.id === "claude");
  const configuredCodex = rt.configuredAgents().find((a) => a.id === "codex");
  assert.ok(configuredClaude && configuredCodex);

  const detClaude = await configuredClaude.adapter.detect();
  const detCodex = await configuredCodex.adapter.detect();
  assert.equal(detClaude.signedIn, "no", "adapters() built-in claude detect() must honor structuredProfile.authCheck");
  assert.equal(detCodex.signedIn, "no", "adapters() built-in codex detect() must honor structuredProfile.authCheck over local ~/.codex/auth.json");
  assert.ok(authProbeCalls.some((c) => c.id === "claude"));
  assert.ok(authProbeCalls.some((c) => c.id === "codex"));
});

test("[Final Audit] setup.cjs redacts diagnostic secrets, force:true bypasses passive in-flight scan, invalidateAgentScanCache clears auth cache, and adapter.detect() reflects logout", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-final-audit-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  const webIndex = path.join(tmpDir, "index.html");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let authLoggedIn = true;
  const fakeClaudeBin = writeExecutableScript(
    path.join(tmpDir, "claude-logout-test"),
    `
const fs = require("node:fs");
const flagFile = ${JSON.stringify(path.join(tmpDir, "logged-in.flag"))};
if (process.argv.includes("--version")) {
  console.log("2.1.330 (Claude Code)");
  process.exit(0);
}
if (process.argv.includes("auth") && process.argv.includes("status")) {
  const ok = fs.existsSync(flagFile);
  console.log(JSON.stringify({ loggedIn: ok }));
  process.exit(0);
}
process.exit(0);
`,
  );
  const flagFile = path.join(tmpDir, "logged-in.flag");
  fs.writeFileSync(flagFile, "1");

  const dshHostPath = require.resolve("../src/dsh-host.cjs");
  const setupPath = require.resolve("../src/setup.cjs");
  const origDshHost = require.cache[dshHostPath];
  const origSetup = require.cache[setupPath];

  let scanCount = 0;
  let releaseFirstScan;
  const firstScanWaiting = new Promise((r) => { releaseFirstScan = r; });
  let firstScanEntered;
  const firstScanStarted = new Promise((r) => { firstScanEntered = r; });

  const sanitizeCalls = [];
  const fakeNodeMod = {
    getSearchDirs: () => [tmpDir],
    refreshSearchDirs: async () => [tmpDir],
    findExecutable: (name) => (name === "claude" || name === fakeClaudeBin ? fakeClaudeBin : undefined),
    resolveSpawnLaunch: (command, args) => ({ file: command, args, env: {} }),
    getClaudeRoot: () => path.join(fakeHome, ".claude"),
    sanitizeClaudeConfigDir: (envObj, homeArg, platArg) => {
      sanitizeCalls.push({ homeArgType: typeof homeArg, homeArg, platArg });
      assert.equal(typeof homeArg, "string", "setup.cjs MUST pass positional string homeDir to sanitizeClaudeConfigDir");
      assert.equal(typeof platArg, "string", "setup.cjs MUST pass positional string platform to sanitizeClaudeConfigDir");
      return { ...envObj };
    },
    loadAgentProfilesFile: () => [],
    resolveStructuredProfile: () => undefined,
    listCustomStructuredProfiles: () => [],
    STRUCTURED_CLI_SPECS: {
      claude: { id: "claude", name: "Claude Code", minimumVersion: "1.0.0", outdatedBelow: "2.0.0", installHint: "npm i -g @anthropic-ai/claude-code" },
      codex: { id: "codex", name: "Codex", minimumVersion: "0.136.0", installHint: "npm i -g @openai/codex" },
    },
    getStructuredCliSpec: (id) =>
      id === "claude"
        ? { id: "claude", name: "Claude Code", minimumVersion: "1.0.0", outdatedBelow: "2.0.0", installHint: "npm i -g @anthropic-ai/claude-code" }
        : id === "codex"
          ? { id: "codex", name: "Codex", minimumVersion: "0.136.0", installHint: "npm i -g @openai/codex" }
          : undefined,
    probeCliVersion: async () => {
      const idx = ++scanCount;
      if (idx === 1) {
        firstScanEntered();
        await firstScanWaiting;
      }
      return {
        ok: true,
        status: "ok",
        parsedVersion: "2.1.330",
        rawVersion: "2.1.330",
        diagnostics: [
          {
            code: "diag_secret_test",
            level: "warn",
            message: "Error Authorization: Bearer sk-ant-api03-SECRET99999999 and https://u:p4ssw0rd@host/x",
            at: 1700000000000,
            detail: { token: "tok_abc1234567890", raw: "api_key=MYSECRETVALUE" },
          },
        ],
      };
    },
    evaluateCliVersionCompat: (ver) => ({ status: "supported", installedVersion: ver, minimumVersion: "1.0.0" }),
    scanInstalledAcpAgents: async () => [
      {
        id: "cursor",
        name: "Cursor",
        installed: false,
        path: path.join(tmpDir, "cursor-agent"),
        probeStatus: "refused",
        diagnostics: [
          {
            code: "diag_secret_test",
            level: "warn",
            message: "Error Authorization: Bearer sk-ant-api03-SECRET99999999 and https://u:p4ssw0rd@host/x",
            at: 1700000000000,
            detail: { token: "tok_abc1234567890", raw: "api_key=MYSECRETVALUE" },
          },
        ],
      },
    ],
    getAcpAgentSpec: () => undefined,
    isKnownAgentId: (id) => id === "claude",
    createClaudeAdapter: () => ({
      kind: "claude",
      detect: async () => ({ found: true, signedIn: "unknown", version: "2.1.330", path: fakeClaudeBin }),
      listModels: async () => [],
      capabilities: () => ({ fork: "native", ask: ["fork"], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
      open: async () => { throw new Error("unused"); },
      dispose: async () => {},
    }),
    createRegisteredAdapter: () => ({
      kind: "claude",
      detect: async () => ({ found: true, signedIn: "unknown", version: "2.1.330", path: fakeClaudeBin }),
      listModels: async () => [],
      capabilities: () => ({ fork: "native", ask: ["fork"], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
      open: async () => { throw new Error("unused"); },
      dispose: async () => {},
    }),
  };

  require.cache[dshHostPath] = {
    id: dshHostPath,
    filename: dshHostPath,
    loaded: true,
    exports: {
      nodeDist: () => tmpDir,
      loadNodePackage: async () => fakeNodeMod,
      dshDir: () => tmpDir,
    },
  };
  delete require.cache[setupPath];

  t.after(() => {
    if (origDshHost) require.cache[dshHostPath] = origDshHost;
    else delete require.cache[dshHostPath];
    if (origSetup) require.cache[setupPath] = origSetup;
    else delete require.cache[setupPath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const { createSetupRuntime } = require("../src/setup.cjs");
  fs.writeFileSync(
    path.join(userDataDir, "setup-secrets.bin"),
    Buffer.from(JSON.stringify({ mode: "remote", target: "http://127.0.0.1:19999", agentIds: ["claude"] }), "utf8"),
  );

  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => ({ status: () => ({ state: "stopped", node: false }), stop: async () => {}, start: async () => {} }),
    agentScanTtlMs: 60_000,
  });
  t.after(async () => { await rt.shutdown(); });

  // 1. Passive scan starts and waits; concurrent force:true scan MUST NOT coalesce onto passive scan!
  const passiveP = rt.scanAgents({ force: false });
  await firstScanStarted;
  const forcedP = rt.scanAgents({ force: true });
  releaseFirstScan();
  const [passiveRes, forcedRes] = await Promise.all([passiveP, forcedP]);
  assert.ok(scanCount >= 2, `force:true scan must start a fresh probe instead of coalescing onto passive scan (scanCount=${scanCount})`);
  assert.ok(passiveRes.find((a) => a.id === "claude"));

  // 2. Non-vacuous diagnostic secret redaction check (on real non-empty diagnostics attached to scanned card)
  const cursorCard = forcedRes.find((a) => a.id === "cursor");
  assert.ok(Array.isArray(cursorCard?.diagnostics) && cursorCard.diagnostics.length > 0, "scanned card must retain non-empty diagnostics for redaction verification");
  const diagJson = JSON.stringify(cursorCard.diagnostics);
  assert.equal(diagJson.includes("SECRET99999999"), false, "setup.cjs diagnostics must redact Bearer/sk-ant secrets");
  assert.equal(diagJson.includes("p4ssw0rd"), false, "setup.cjs diagnostics must redact URL credentials");
  assert.equal(diagJson.includes("tok_abc1234567890"), false, "setup.cjs diagnostics must redact tok_* secrets");
  assert.equal(diagJson.includes("MYSECRETVALUE"), false, "setup.cjs diagnostics must redact api_key= secrets");
  assert.ok(sanitizeCalls.length >= 1, "claudeLoggedIn must invoke sanitizeClaudeConfigDir with positional string arguments");

  // 3. adapters() detect() reflects real logout after auth flag is removed (never stuck on frozen boot-time oauthReady!)
  await rt.restoreAdapters();
  const configuredClaude = rt.configuredAgents().find((a) => a.id === "claude");
  assert.ok(configuredClaude);
  const det1 = await configuredClaude.adapter.detect();
  assert.equal(det1.signedIn, "yes");

  fs.unlinkSync(flagFile);
  authLoggedIn = false;
  rt.invalidateAgentScanCache?.();
  await rt.scanAgents({ force: true });
  const det2 = await configuredClaude.adapter.detect();
  assert.equal(det2.signedIn, "no", `adapter.detect() must reflect real logout rather than frozen boot-time auth state (authLoggedIn=${authLoggedIn})`);
});
