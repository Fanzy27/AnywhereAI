/**
 * Phase 1 (0.2.0) Ordinary User Session Incremental MCP Mounting Tests (Spikes S1 / S2 / S3):
 *  - Claude SDK: preserves `settingSources: ['user','project','local']` + `strictMcpConfig: false` while attaching `aa`.
 *  - Codex: `supportsCodexThreadMcp` version/env gate + `buildCodexThreadMcpConfig` (zero CODEX_HOME mutation!).
 *  - ACP: ordinary session `session/new` attaches `aa` ONLY when `initialize` advertises `mcpCapabilities.http === true`,
 *    and NEVER attaches plugin MCP to `session/load` / NEVER replays `session/load`.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { buildCodexThreadMcpConfig, createCodexAdapter, supportsCodexThreadMcp } from '../src/adapters/codex.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { deriveHubHttpBase, isAllowedBotMcpTool, materializeBotExecutorSandbox } from '../src/bot-executor-isolation.ts'

describe('Phase 1 Ordinary Session Incremental MCP Mounting (S1 / S2 / S3)', () => {
  test('S1 Claude SDK: ordinary session keeps user/project/local settings & strictMcpConfig=false while mounting `aa`', async () => {
    let capturedOptions: Record<string, unknown> | undefined
    const fakeQuery = ((args: { options: Record<string, unknown> }) => {
      capturedOptions = args.options
      async function* emptyStream() {
        // yield nothing
      }
      const iter = emptyStream() as AsyncGenerator<unknown, void, unknown> & {
        interrupt?: () => Promise<void>
        supportedCommands?: () => Promise<unknown[]>
      }
      iter.interrupt = async () => {}
      iter.supportedCommands = async () => []
      return iter
    }) as unknown as NonNullable<Parameters<typeof createClaudeAdapter>[1]>['queryImpl']

    const adapter = createClaudeAdapter(
      { command: 'claude' },
      { transport: 'sdk', queryImpl: fakeQuery },
    )
    const dir = mkdtempSync(join(tmpdir(), 'aa-s1-sdk-'))
    try {
      const sess = await adapter.open({
        sessionId: 'ses_s1_sdk',
        cwd: dir,
        mode: 'write',
        pluginMcp: {
          serverName: 'aa',
          url: 'http://127.0.0.1:4100/api/v1/mcp/gateway',
          token: 'tok_sess_abc123',
          epochId: 'ep_1',
        },
      })
      assert.ok(capturedOptions, 'Claude SDK queryImpl should be called')
      assert.deepEqual(capturedOptions!['settingSources'], ['user', 'project', 'local'])
      assert.equal(capturedOptions!['strictMcpConfig'], false, 'must NOT enable strictMcpConfig for ordinary sessions')
      assert.deepEqual(capturedOptions!['mcpServers'], {
        aa: {
          type: 'http',
          url: 'http://127.0.0.1:4100/api/v1/mcp/gateway',
          headers: { Authorization: 'Bearer tok_sess_abc123' },
        },
      })
      await sess.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('S2 Codex: version/env gating & fail-open thread/start config.mcp_servers without touching CODEX_HOME', async () => {
    assert.equal(supportsCodexThreadMcp('codex-cli 0.179.0-alpha.5.1', {}), true)
    assert.equal(supportsCodexThreadMcp('codex-cli 0.42.0', {}), false)
    assert.equal(supportsCodexThreadMcp('codex-cli 0.179.0', { AA_CODEX_THREAD_MCP: '0' }), false)
    assert.equal(supportsCodexThreadMcp('codex-cli 0.42.0', { AA_CODEX_THREAD_MCP: '1' }), true)
    assert.deepEqual(
      buildCodexThreadMcpConfig({
        serverName: 'aa',
        url: 'http://127.0.0.1:4100/api/v1/mcp/gateway',
        token: 'tok_sess_codex',
      }),
      {
        mcp_servers: {
          aa: {
            url: 'http://127.0.0.1:4100/api/v1/mcp/gateway',
            http_headers: { Authorization: 'Bearer tok_sess_codex' },
          },
        },
      },
    )

    // Mock `codex app-server` script: first rejects `config` in `thread/start` with -32602, verifying fail-open fallback!
    const dir = mkdtempSync(join(tmpdir(), 'aa-s2-codex-'))
    const fakeBin = join(dir, 'fake-codex.mjs')
    const logPath = join(dir, 'calls.jsonl')
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(msg) + '\\n')
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-fake/0.179.0' } }) + '\\n')
  } else if (msg.method === 'thread/start') {
    if (msg.params && msg.params.config) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown field config' } }) + '\\n')
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_failopen_1' } } }) + '\\n')
    }
  }
})
`,
    )
    chmodSync(fakeBin, 0o755)
    try {
      const adapter = createCodexAdapter({ command: fakeBin, args: [] })
      const sess = await adapter.open({
        sessionId: 'ses_s2_failopen',
        cwd: dir,
        mode: 'write',
        system: 'KEEP_DEV_INSTRUCTIONS',
        pluginMcp: {
          serverName: 'aa',
          url: 'http://127.0.0.1:4100/api/v1/mcp/gateway',
          token: 'tok_sess_s2',
        },
      })
      assert.equal(sess.engineRef(), 'thr_failopen_1')
      const { readFileSync } = await import('node:fs')
      const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const startCalls = calls.filter((c) => c.method === 'thread/start')
      assert.ok(startCalls.length >= 2, 'should attempt config.mcp_servers first and fail-open to baseline')
      assert.ok(startCalls[0].params.config?.mcp_servers?.aa, 'first attempt must pass thread-scoped config.mcp_servers.aa')
      const finalStart = startCalls[startCalls.length - 1]
      assert.equal(finalStart.params.config, undefined, 'fail-open retry must drop config')
      assert.equal(finalStart.params.developerInstructions, 'KEEP_DEV_INSTRUCTIONS', 'developerInstructions baseline preserved')
      await sess.close()
      await adapter.dispose?.()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('S3 ACP: gates ordinary session `session/new` HTTP mcpServers on mcpCapabilities.http===true and NEVER injects into session/load', async () => {
    const runAcpCase = async (advertiseHttp: boolean, engineRef?: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'aa-s3-acp-'))
      const fakeBin = join(dir, 'fake-acp.mjs')
      const logPath = join(dir, 'acp-calls.jsonl')
      writeFileSync(
        fakeBin,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(msg) + '\\n')
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: ${advertiseHttp ? 'true' : 'false'} },
        },
      },
    }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_new_1' } }) + '\\n')
  } else if (msg.method === 'session/load') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } }) + '\\n')
  }
})
`,
      )
      chmodSync(fakeBin, 0o755)
      try {
        const adapter = createAcpAdapter({ command: fakeBin, args: [] }, { dialectId: 'acp-test' })
        const sess = await adapter.open({
          sessionId: `ses_s3_${advertiseHttp ? 'on' : 'off'}`,
          cwd: dir,
          mode: 'write',
          ...(engineRef ? { engineRef } : {}),
          pluginMcp: {
            serverName: 'aa',
            url: 'http://127.0.0.1:4100/api/v1/mcp/gateway',
            token: 'tok_sess_acp',
          },
        })
        const { readFileSync } = await import('node:fs')
        const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
        await sess.close()
        await adapter.dispose?.()
        return calls
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    // 1) Dialect advertises mcpCapabilities.http === true -> session/new includes `aa`
    const callsHttpOn = await runAcpCase(true)
    const newOn = callsHttpOn.find((c) => c.method === 'session/new')
    assert.ok(newOn)
    assert.equal(newOn.params.mcpServers.length, 1)
    assert.equal(newOn.params.mcpServers[0].name, 'aa')
    assert.equal(newOn.params.mcpServers[0].headers[0].value, 'Bearer tok_sess_acp')

    // 2) Dialect advertises mcpCapabilities.http === false -> session/new MUST NOT attach HTTP mcpServers
    const callsHttpOff = await runAcpCase(false)
    const newOff = callsHttpOff.find((c) => c.method === 'session/new')
    assert.ok(newOff)
    assert.deepEqual(newOff.params.mcpServers, [])

    // 3) Existing session loaded via session/load -> MUST NOT attach plugin MCP to session/load!
    const callsLoad = await runAcpCase(true, 'acp_existing_99')
    const loadCall = callsLoad.find((c) => c.method === 'session/load')
    assert.ok(loadCall)
    assert.deepEqual(loadCall.params.mcpServers, [], 'ordinary session/load must never inject plugin MCP')
  })

  test('Adversarial mounting guards: ws->http URL derivation, Bot aa MCP allowlist, Claude temp-file cleanup on spawn failure & Codex MCP timeout fail-open', async () => {
    // 1) ws:// and wss:// Hub URLs derive clean http:// and https:// gateway URLs (never ws://!)
    assert.equal(
      `${deriveHubHttpBase('ws://127.0.0.1:4100/api/v1/link')}/api/v1/mcp/gateway`,
      'http://127.0.0.1:4100/api/v1/mcp/gateway',
    )
    assert.equal(
      `${deriveHubHttpBase('wss://hub.example.com/prefix/api/v1/link')}/api/v1/mcp/gateway`,
      'https://hub.example.com/prefix/api/v1/mcp/gateway',
    )

    // 2) Isolated Bot sandbox allows `mcp__aa__*` ONLY when Core explicitly grants `pluginMcpServerName`
    const sandboxDir = mkdtempSync(join(tmpdir(), 'aa-bot-aa-'))
    try {
      const rtWithPlugin = materializeBotExecutorSandbox({
        dataDir: sandboxDir,
        hubUrl: 'ws://127.0.0.1:4100/api/v1/link',
        pluginMcpServerName: 'aa',
        runtime: {
          botId: 'bot_test_aa',
          botKind: 'custom',
          executorEngine: 'claude',
          botToken: 'tok_bot_1',
          mcpPath: '/api/v1/mcp',
          memoryMcpPath: '/api/v1/bots/bot_test_aa/mcp',
          expectedTools: [],
          expectedMemoryTools: [],
          isolated: true,
          strictMcp: true,
        },
      })
      assert.equal(isAllowedBotMcpTool('mcp__aa__demo_search', rtWithPlugin.allowedMcpServerNames), true)
      assert.equal(isAllowedBotMcpTool('mcp__rogue__evil', rtWithPlugin.allowedMcpServerNames), false)

      const rtWithoutPlugin = materializeBotExecutorSandbox({
        dataDir: sandboxDir,
        hubUrl: 'ws://127.0.0.1:4100/api/v1/link',
        runtime: {
          botId: 'bot_test_noaa',
          botKind: 'custom',
          executorEngine: 'claude',
          botToken: 'tok_bot_2',
          mcpPath: '/api/v1/mcp',
          memoryMcpPath: '/api/v1/bots/bot_test_noaa/mcp',
          expectedTools: [],
          expectedMemoryTools: [],
          isolated: true,
          strictMcp: true,
        },
      })
      assert.equal(isAllowedBotMcpTool('mcp__aa__demo_search', rtWithoutPlugin.allowedMcpServerNames), false)
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true })
    }

    // 3) Claude CLI adapter cleans up temporary `aa-plugin-mcp-*.json` immediately if binary lookup fails!
    const beforeTmp = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('aa-plugin-mcp-')))
    const claudeDir = mkdtempSync(join(tmpdir(), 'aa-claude-clean-'))
    try {
      const badClaude = createClaudeAdapter({ command: 'definitely-nonexistent-claude-bin-xyz-020' }, { transport: 'stream-json' })
      await assert.rejects(
        () => badClaude.open({
          sessionId: 'ses_claude_clean',
          cwd: claudeDir,
          mode: 'write',
          pluginMcp: {
            serverName: 'aa',
            url: 'http://127.0.0.1:4100/api/v1/mcp/gateway',
            token: 'tok_sess_secret_must_not_leak',
          },
        }),
        /not found/,
      )
      const afterTmp = readdirSync(tmpdir()).filter((f) => f.startsWith('aa-plugin-mcp-') && !beforeTmp.has(f))
      assert.deepEqual(afterTmp, [], 'failed Claude spawn must not leak aa-plugin-mcp-*.json credential files')
    } finally {
      rmSync(claudeDir, { recursive: true, force: true })
    }

    // 4) Codex fails open cleanly when thread/start hits an MCP startup timeout while preserving threadSource & developerInstructions
    const codexDir = mkdtempSync(join(tmpdir(), 'aa-s2-timeout-'))
    const fakeCodex = join(codexDir, 'fake-codex-timeout.mjs')
    const logPath = join(codexDir, 'calls.jsonl')
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(msg) + '\\n')
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-fake/0.179.0' } }) + '\\n')
  } else if (msg.method === 'thread/start') {
    if (msg.params && msg.params.config) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'MCP server aa timed out' } }) + '\\n')
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_timeout_ok' } } }) + '\\n')
    }
  }
})
`,
    )
    chmodSync(fakeCodex, 0o755)
    try {
      const adapter = createCodexAdapter({ command: fakeCodex, args: [] })
      const sess = await adapter.open({
        sessionId: 'ses_s2_timeout',
        cwd: codexDir,
        mode: 'write',
        system: 'KEEP_INSTRUCTIONS_TIMEOUT',
        pluginMcp: {
          serverName: 'aa',
          url: 'http://127.0.0.1:4100/api/v1/mcp/gateway',
          token: 'tok_sess_timeout',
        },
      })
      assert.equal(sess.engineRef(), 'thr_timeout_ok')
      const { readFileSync } = await import('node:fs')
      const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const starts = calls.filter((c) => c.method === 'thread/start')
      assert.equal(starts.length, 2)
      assert.equal(starts[1].params.config, undefined)
      assert.equal(starts[1].params.threadSource, 'user')
      assert.equal(starts[1].params.developerInstructions, 'KEEP_INSTRUCTIONS_TIMEOUT')
      await sess.close()
      await adapter.dispose?.()
    } finally {
      rmSync(codexDir, { recursive: true, force: true })
    }
  })
})
