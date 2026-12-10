import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, lstatSync, realpathSync, existsSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SessionEventDraft } from '@anywhereai/protocol'
import {
  buildScrubbedBotEnv,
  checkBotCommandSensitivePaths,
  checkBotSensitiveHostPath,
  deriveHubHttpBase,
  evaluateBotToolPermission,
  extractAcpMcpCallTarget,
  extractNonMcpNativeTools,
  isAllowedAcpBotMcpTool,
  isAllowedBotMcpTool,
  materializeBotExecutorSandbox,
  probeLiveMcpServerTools,
  resolveBotWorkingDir,
} from '../src/bot-executor-isolation.ts'
import { buildNodeInjectionAck, formatContextEnvelope, stripContextEnvelopePrefix } from '../src/bot-runtime-client.ts'
import { detectAntigravityErrorText } from '../src/adapters/acp.ts'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { createCodexAdapter } from '../src/adapters/codex.ts'
import { DeviceNode } from '../src/node.ts'
import type { AgentAdapter, AdapterSession } from '../src/adapters/index.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

test('buildScrubbedBotEnv strips all personal LLM, agent, and Hub secrets while pinning isolated HOME', () => {
  const env = buildScrubbedBotEnv('/tmp/isolated-bot-home', {
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    HOME: '/Users/personal-host-user',
    ANTHROPIC_API_KEY: 'sk-ant-HOST-LEAK',
    ANTHROPIC_AUTH_TOKEN: 'sk-ant-auth-LEAK',
    ANTHROPIC_BASE_URL: 'https://personal-proxy.invalid',
    OPENAI_API_KEY: 'sk-openai-HOST-LEAK',
    CLAUDE_CONFIG_DIR: '/Users/personal-host-user/.claude',
    CODEX_HOME: '/Users/personal-host-user/.codex-gw',
    AA_TOKEN: 'aa_HOST_TOKEN_LEAK',
    ANYWHERE_HUB_TOKEN: 'aa_HUB_LEAK',
    DEEPSEEK_API_KEY: 'ds-LEAK',
    DSH_API_KEY: 'dsh-LEAK',
    DS_BOT_TOKEN: 'dsbot-LEAK',
  })

  assert.equal(env['HOME'], '/tmp/isolated-bot-home')
  assert.equal(env['PATH'], '/usr/bin:/bin')
  assert.equal(env['LANG'], 'en_US.UTF-8')
  for (const forbidden of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'OPENAI_API_KEY',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'AA_TOKEN',
    'ANYWHERE_HUB_TOKEN',
    'DEEPSEEK_API_KEY',
    'DSH_API_KEY',
    'DS_BOT_TOKEN',
  ]) {
    assert.equal(env[forbidden], undefined, `expected ${forbidden} to be scrubbed`)
  }
})

test('deriveHubHttpBase converts ws/wss device link URLs cleanly to HTTP base', () => {
  assert.equal(deriveHubHttpBase('ws://127.0.0.1:4310/api/v1/link'), 'http://127.0.0.1:4310')
  assert.equal(deriveHubHttpBase('wss://hub.example.com/sub/api/v1/link'), 'https://hub.example.com/sub')
  assert.equal(deriveHubHttpBase('http://127.0.0.1:4310/'), 'http://127.0.0.1:4310')
})

test('isAllowedBotMcpTool strictly allows only authorized Bot MCP servers and blocks all host built-in tools', () => {
  const allowed = ['anywhere', 'anywhere-memory', 'ext_github']
  assert.equal(isAllowedBotMcpTool('mcp__anywhere__session_list', allowed), true)
  assert.equal(isAllowedBotMcpTool('mcp__anywhere-memory__memory_write', allowed), true)
  assert.equal(isAllowedBotMcpTool('mcp__ext_github__list_issues', allowed), true)

  // Host built-in tools & personal/unauthorized MCP servers MUST be denied
  for (const denied of [
    'Bash',
    'Read',
    'Write',
    'Edit',
    'Glob',
    'Grep',
    'WebFetch',
    'mcp__personal_filesystem__read_file',
    'mcp__anywhere__',
    'mcp__evil',
  ]) {
    assert.equal(isAllowedBotMcpTool(denied, allowed), false, `expected ${denied} to be blocked`)
  }
})

test('materializeBotExecutorSandbox writes strictly isolated Claude and Codex sandboxes with 0o600 configs and .codex-gw symlink', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-iso-'))
  try {
    const claudeRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'bot_alpha',
        botKind: 'custom',
        executorEngine: 'claude',
        botToken: 'aa_bot_alpha_secret',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_alpha/mcp',
        expectedTools: ['session_list', 'session_read'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
        providerAuth: {
          apiKey: 'sk-ant-bot-isolated',
          baseUrl: 'http://127.0.0.1:9991',
        },
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        ANTHROPIC_API_KEY: 'sk-ant-PERSONAL-MUST-NOT-LEAK',
      },
    })

    assert.equal(claudeRt.isolatedEnv['HOME'], claudeRt.homeDir)
    assert.equal(claudeRt.isolatedEnv['CLAUDE_CONFIG_DIR'], claudeRt.configDir)
    assert.equal(claudeRt.isolatedEnv['ANTHROPIC_API_KEY'], 'sk-ant-bot-isolated')
    assert.equal(claudeRt.isolatedEnv['ANTHROPIC_BASE_URL'], 'http://127.0.0.1:9991')
    assert.equal(claudeRt.isolatedEnv['CLAUDE_CODE_DISABLE_AUTO_MEMORY'], '1')
    const mcpJson = JSON.parse(readFileSync(claudeRt.mcpConfigPath, 'utf8')) as {
      mcpServers: Record<string, { url: string; headers: Record<string, string> }>
    }
    assert.equal(mcpJson.mcpServers['anywhere']?.url, 'http://127.0.0.1:4310/api/v1/mcp')
    assert.equal(mcpJson.mcpServers['anywhere']?.headers['Authorization'], 'Bearer aa_bot_alpha_secret')
    assert.equal(mcpJson.mcpServers['anywhere-memory']?.url, 'http://127.0.0.1:4310/api/v1/bots/bot_alpha/mcp')
    assert.equal(readFileSync(join(claudeRt.configDir, 'settings.json'), 'utf8').trim(), '{}')

    const codexRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'bot_alpha',
        botKind: 'custom',
        executorEngine: 'codex',
        botToken: 'aa_bot_alpha_codex_secret',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_alpha/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
        providerAuth: {
          apiKey: 'sk-openai-bot-isolated',
          baseUrl: 'http://127.0.0.1:9992/v1',
          model: 'gpt-5-codex',
        },
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        OPENAI_API_KEY: 'sk-PERSONAL-MUST-NOT-LEAK',
        CODEX_HOME: '/Users/personal/.codex-gw',
      },
    })

    assert.equal(codexRt.isolatedEnv['HOME'], codexRt.homeDir)
    assert.equal(codexRt.isolatedEnv['CODEX_HOME'], codexRt.configDir)
    assert.equal(codexRt.isolatedEnv['OPENAI_API_KEY'], 'sk-openai-bot-isolated')
    assert.equal(codexRt.isolatedEnv['AA_BOT_MCP_TOKEN'], 'aa_bot_alpha_codex_secret')
    assert.equal(lstatSync(join(codexRt.homeDir, '.codex')).isSymbolicLink(), true)
    assert.equal(lstatSync(join(codexRt.homeDir, '.codex-gw')).isSymbolicLink(), true)
    assert.equal(realpathSync(join(codexRt.homeDir, '.codex-gw')), realpathSync(codexRt.configDir))
    const toml = readFileSync(codexRt.mcpConfigPath, 'utf8')
    assert.ok(toml.includes('[mcp_servers.anywhere]'))
    assert.ok(toml.includes('[mcp_servers.anywhere-memory]'))
    assert.ok(toml.includes('bearer_token_env_var = "AA_BOT_MCP_TOKEN"'))
    assert.ok(toml.includes('base_url = "http://127.0.0.1:9992/v1"'))
    assert.ok(toml.includes('sandbox_mode = "danger-full-access"'))
    assert.ok(toml.includes('approval_policy = "on-request"'))
    assert.ok(toml.includes('web_search = "live"'))
    assert.ok(!toml.includes('PERSONAL-MUST-NOT-LEAK'))

    // resolveBotWorkingDir honors valid existing project directories and falls back to workspaceDir on missing/sensitive dirs
    const projectDir = join(tmp, 'bound-project')
    const fakeHostHome = join(tmp, 'host-home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(join(fakeHostHome, '.ssh'), { recursive: true })
    assert.equal(resolveBotWorkingDir({ workspaceDir: codexRt.workspaceDir, hostHomeDir: fakeHostHome }, projectDir), projectDir)
    assert.equal(resolveBotWorkingDir({ workspaceDir: codexRt.workspaceDir, hostHomeDir: fakeHostHome }, join(tmp, 'does-not-exist')), codexRt.workspaceDir)
    assert.equal(resolveBotWorkingDir({ workspaceDir: codexRt.workspaceDir, hostHomeDir: fakeHostHome }, join(fakeHostHome, '.ssh')), codexRt.workspaceDir)

    const projRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      cwd: projectDir,
      runtime: {
        botId: 'bot_proj_cwd',
        botKind: 'project',
        executorEngine: 'codex',
        botToken: 'aa_bot_proj_cwd',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_proj_cwd/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHostHome },
    })
    assert.equal(projRt.workingDir, projectDir)
    assert.equal(resolveBotWorkingDir(projRt), projectDir)

    // buildNodeInjectionAck forwards dynamically probedNativeTools to Hub for persistence
    const ack = buildNodeInjectionAck(
      {
        receiptId: 'inj_probe_1',
        botId: 'bot_proj_cwd',
        bundleHash: 'bh_p1',
        contractHash: 'ch_p1',
        sections: [{ kind: 'contract', sourceKind: 'anywhere-contract', text: 'contract' }],
      },
      {
        mcpServersSupported: true,
        mountedTools: ['session_list'],
        mountedMemoryTools: ['memory_read'],
        probedNativeTools: ['Read', 'Bash', 'schedule'],
        isolated: true,
      },
    )
    assert.deepEqual(ack.probedNativeTools, ['Read', 'Bash', 'schedule'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('probeLiveMcpServerTools reports tool list on 200 and surfaces 401 token revocation cleanly', async () => {
  let rejectAuth = false
  const mockFetch = (async (_input: unknown, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.['authorization']
    if (rejectAuth || auth !== 'Bearer valid_tok') {
      return new Response(
        JSON.stringify({ error: { code: 'E_TOKEN_REVOKED', message: 'token revoked' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'memory_read' }, { name: 'memory_write' }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as unknown as typeof fetch

  const ok = await probeLiveMcpServerTools('http://127.0.0.1:4310/mcp', 'valid_tok', { fetchImpl: mockFetch })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.tools, ['memory_read', 'memory_write'])

  rejectAuth = true
  const revoked = await probeLiveMcpServerTools('http://127.0.0.1:4310/mcp', 'valid_tok', { fetchImpl: mockFetch })
  assert.equal(revoked.ok, false)
  assert.equal(revoked.status, 401)
  assert.ok(revoked.error?.includes('E_TOKEN_REVOKED'))
})

test('isAllowedAcpBotMcpTool strictly allows authorized ACP MCP tools and blocks all host built-ins and personal MCPs', () => {
  const allowed = ['anywhere', 'anywhere-memory', 'ext_github']
  for (const okTool of [
    'mcp_anywhere_session_list',
    'mcp_anywhere-memory_memory_write',
    'mcp_anywhere_memory_memory_read',
    'mcp_ext_github_list_issues',
    'mcp__anywhere__review_request',
  ]) {
    assert.equal(isAllowedAcpBotMcpTool(okTool, allowed), true, `expected ${okTool} to be allowed`)
  }
  for (const denied of [
    'read_file',
    'write_file',
    'edit_file',
    'run_command',
    'search_web',
    'mcp_gemini-api_gemini-api-docs_gemini_search_docs',
    'mcp_personal_fs_read',
    'mcp_anywhere_',
    'mcp_anywhere-memory_',
    '',
  ]) {
    assert.equal(isAllowedAcpBotMcpTool(denied, allowed), false, `expected ${denied} to be blocked`)
  }

  // Antigravity (`agy` >= 1.5.26) lazy MCP dispatcher (`call_mcp_tool` with rawInput.ServerName + ToolName)
  assert.deepEqual(
    extractAcpMcpCallTarget('call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: 'doc_list', Arguments: { limit: 10 } }),
    { server: 'anywhere-memory', tool: 'doc_list', kind: 'tool' },
  )
  for (const [tool, input] of [
    ['call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: 'doc_read', Arguments: { path: 'bots/a/profile' } }],
    ['call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: 'doc_list', Arguments: { limit: 10 } }],
    ['call_mcp_tool', { ServerName: 'anywhere', ToolName: 'session_list', Arguments: { limit: 5 } }],
    ['call_mcp_tool', { ServerName: 'ext_github', ToolName: 'list_issues' }],
    ['call_mcp_tool', JSON.stringify({ ServerName: 'anywhere-memory', ToolName: 'memory_read' })],
    ['call_mcp_tool', { serverName: 'anywhere_memory', toolName: 'memory_write' }],
    ['list_resources', { ServerName: 'anywhere-memory' }],
    ['read_resource', { ServerName: 'anywhere', Uri: 'vault://test' }],
  ] as const) {
    assert.equal(isAllowedAcpBotMcpTool(tool, allowed, input), true, `expected lazy ${tool} ${JSON.stringify(input)} to be allowed`)
  }
  for (const [tool, input] of [
    ['call_mcp_tool', { ServerName: 'gemini-api_gemini-api-docs', ToolName: 'gemini_search_docs' }],
    ['call_mcp_tool', { ServerName: 'personal-mcp', ToolName: 'read_secret' }],
    ['call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: '' }],
    ['call_mcp_tool', { ServerName: 'anywhere-memory' }],
    ['call_mcp_tool', {}],
    ['call_mcp_tool', undefined],
    ['run_command', { ServerName: 'anywhere-memory', ToolName: 'doc_read', CommandLine: 'ls -la' }],
    ['read_file', { ServerName: 'anywhere-memory', ToolName: 'doc_read', Path: '/etc/passwd' }],
    ['list_resources', { ServerName: 'gemini-api_gemini-api-docs' }],
  ] as const) {
    assert.equal(isAllowedAcpBotMcpTool(tool, allowed, input), false, `expected ${tool} ${JSON.stringify(input)} to be blocked`)
  }
})

test('materializeBotExecutorSandbox isolates Antigravity in api_key and host_oauth modes and detectAntigravityErrorText catches agent executor errors', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-agy-iso-'))
  try {
    const apiKeyRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'bot_agy_1',
        botKind: 'project',
        executorEngine: 'antigravity',
        botToken: 'aa_bot_agy_secret',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_agy_1/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
        providerAuth: { apiKey: 'AIzaBotIsolatedKey123' },
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/personal-host-user',
        ANTHROPIC_API_KEY: 'sk-ant-HOST-LEAK',
        GEMINI_API_KEY: 'AIza-HOST-LEAK',
        AA_TOKEN: 'aa_HOST_LEAK',
      },
    })
    assert.equal(apiKeyRt.acpAuthMode, 'api_key')
    assert.equal(apiKeyRt.acpAppDataDir, 'aa-bot-bot_agy_1')
    assert.equal(apiKeyRt.isolatedEnv['HOME'], apiKeyRt.homeDir)
    assert.equal(apiKeyRt.isolatedEnv['GEMINI_API_KEY'], 'AIzaBotIsolatedKey123')
    assert.equal(apiKeyRt.isolatedEnv['AGY_CLI_DISABLE_AUTO_UPDATE'], 'true')
    assert.equal(apiKeyRt.isolatedEnv['ANTHROPIC_API_KEY'], undefined)
    assert.equal(apiKeyRt.isolatedEnv['AA_TOKEN'], undefined)

    const oauthRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'bot_agy_2',
        botKind: 'custom',
        executorEngine: 'antigravity',
        botToken: 'aa_bot_agy_secret_2',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_agy_2/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/personal-host-user',
        GEMINI_API_KEY: 'AIza-HOST-LEAK',
        OPENAI_API_KEY: 'sk-openai-HOST-LEAK',
      },
    })
    assert.equal(oauthRt.acpAuthMode, 'host_oauth')
    assert.equal(oauthRt.acpAppDataDir, 'aa-bot-bot_agy_2')
    assert.equal(oauthRt.isolatedEnv['HOME'], '/Users/personal-host-user')
    assert.equal(oauthRt.isolatedEnv['GEMINI_API_KEY'], undefined)
    assert.equal(oauthRt.isolatedEnv['OPENAI_API_KEY'], undefined)

    const agyErr = detectAntigravityErrorText(
      '⚠ agent executor error: generating and executing: Error 400, Message: API key not valid. Please pass a valid API key., Status: INVALID_ARGUMENT, Details: [reason:API_KEY_INVALID]',
    )
    assert.ok(agyErr && agyErr.includes('API_KEY_INVALID'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('materializeBotExecutorSandbox supports Claude & Codex host_oauth fallback while isolating personal keys, config, and MCPs', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-oauth-'))
  try {
    const fakeHostHome = join(tmp, 'host-home')
    mkdirSync(join(fakeHostHome, '.claude'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.codex'), { recursive: true })
    writeFileSync(
      join(fakeHostHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'oauth_tok_123', refreshToken: 'ref_456' } }),
      'utf8',
    )
    writeFileSync(
      join(fakeHostHome, '.codex', 'auth.json'),
      JSON.stringify({
        OPENAI_API_KEY: 'sk-HOST-PERSONAL-KEY-MUST-NOT-BE-COPIED',
        tokens: { access_token: 'codex_oauth_tok', refresh_token: 'codex_ref' },
        last_refresh: '2026-12-09T00:00:00Z',
      }),
      'utf8',
    )
    writeFileSync(
      join(fakeHostHome, '.codex', 'config.toml'),
      'model = "personal-secret-model"\n[mcp_servers.personal_fs]\nurl = "http://127.0.0.1:9999"\n',
      'utf8',
    )

    // 1. Claude host_oauth with file credentials -> isolated HOME + CLAUDE_CONFIG_DIR + staged .credentials.json, zero personal API key
    const claudeOauth = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data'),
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'chief',
        botKind: 'chief',
        executorEngine: 'claude',
        botToken: 'aa_chief_tok',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/chief/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: fakeHostHome,
        ANTHROPIC_API_KEY: 'sk-ant-HOST-LEAK',
      },
    })
    assert.equal(claudeOauth.authMode, 'host_oauth')
    assert.equal(claudeOauth.isolatedEnv['HOME'], claudeOauth.homeDir)
    assert.equal(claudeOauth.isolatedEnv['CLAUDE_CONFIG_DIR'], claudeOauth.configDir)
    assert.equal(claudeOauth.isolatedEnv['ANTHROPIC_API_KEY'], undefined)
    assert.equal(existsSync(join(claudeOauth.configDir, '.credentials.json')), true)
    assert.ok(readFileSync(join(claudeOauth.configDir, '.credentials.json'), 'utf8').includes('oauth_tok_123'))
    assert.equal(readFileSync(join(claudeOauth.configDir, 'settings.json'), 'utf8').trim(), '{}')

    // 2. Claude host_oauth without .credentials.json (macOS Keychain fallback) -> preserves host HOME for Keychain, drops CLAUDE_CONFIG_DIR, scrubs API key
    const fakeKeychainHome = join(tmp, 'host-keychain-home')
    mkdirSync(fakeKeychainHome, { recursive: true })
    const claudeKeychain = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data-kc'),
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'chief',
        botKind: 'chief',
        executorEngine: 'claude',
        botToken: 'aa_chief_tok_kc',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/chief/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: fakeKeychainHome,
        ANTHROPIC_API_KEY: 'sk-ant-KEYCHAIN-HOST-LEAK',
      },
    })
    assert.equal(claudeKeychain.authMode, 'host_oauth')
    assert.equal(claudeKeychain.isolatedEnv['HOME'], fakeKeychainHome)
    assert.equal(claudeKeychain.isolatedEnv['CLAUDE_CONFIG_DIR'], undefined)
    assert.equal(claudeKeychain.isolatedEnv['ANTHROPIC_API_KEY'], undefined)
    assert.equal(claudeKeychain.isolatedEnv['CLAUDE_CODE_DISABLE_AUTO_MEMORY'], '1')

    // 3. Codex host_oauth -> keeps isolated HOME + CODEX_HOME + strict config.toml, copies ONLY OAuth tokens (NEVER host OPENAI_API_KEY or personal config.toml)
    const codexOauth = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data-codex'),
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'chief',
        botKind: 'chief',
        executorEngine: 'codex',
        botToken: 'aa_chief_codex_tok',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/chief/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: fakeHostHome,
        OPENAI_API_KEY: 'sk-HOST-ENV-LEAK',
      },
    })
    assert.equal(codexOauth.authMode, 'host_oauth')
    assert.equal(codexOauth.isolatedEnv['HOME'], codexOauth.homeDir)
    assert.equal(codexOauth.isolatedEnv['CODEX_HOME'], codexOauth.configDir)
    assert.equal(codexOauth.isolatedEnv['OPENAI_API_KEY'], undefined)
    const stagedAuth = JSON.parse(readFileSync(join(codexOauth.configDir, 'auth.json'), 'utf8')) as Record<string, unknown>
    assert.equal(stagedAuth['OPENAI_API_KEY'], undefined, 'must NEVER copy host OPENAI_API_KEY into sandbox auth.json')
    assert.equal((stagedAuth['tokens'] as Record<string, unknown>)?.['access_token'], 'codex_oauth_tok')
    const stagedToml = readFileSync(codexOauth.mcpConfigPath, 'utf8')
    assert.ok(!stagedToml.includes('personal_fs'), 'must NEVER inherit host Codex personal MCPs')
    assert.ok(stagedToml.includes('[mcp_servers.anywhere]'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DeviceNode strips [Anywhere Pre-Turn Context] from emitted user_message and suppresses hidden=true turns', async () => {
  const envStr = formatContextEnvelope({
    receiptId: 'inj_test',
    botId: 'chief',
    bundleHash: 'bh',
    contractHash: 'ch',
    sections: [{ kind: 'handoff', sourceKind: 'anywhere-handoff', text: 'HANDOFF_SECRET_BLOCK' }],
  })
  assert.equal(stripContextEnvelopePrefix(`${envStr}\n\n请帮我看一下今天的待办`), '请帮我看一下今天的待办')
  assert.equal(stripContextEnvelopePrefix('普通用户消息'), '普通用户消息')

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-env-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  const hub = await FakeHub.start()
  const prompts: string[] = []
  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  let sid = 'S_ENV'
  let state: 'idle' | 'running' | 'closed' = 'idle'
  const session: AdapterSession = {
    sessionId: sid,
    engineRef: () => 'eng-env',
    whenEngineRef: () => Promise.resolve('eng-env'),
    state: () => state,
    canSteer: () => false,
    activeTasks: () => 0,
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    prompt: async (id, text) => {
      prompts.push(text)
      state = 'running'
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      emit?.({ sessionId: sid, agentPath: [], kind: 'text_delta', text: '收到！', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      state = 'idle'
      emit?.({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }
  const adapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true }),
    open: async (o) => { sid = o.sessionId; state = 'idle'; return session },
    dispose: async () => {},
  }
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } }),
    homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'claude', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-env-strip')
  try {
    await node.link.pair('pair-env-strip')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 6000, 'hello')
    await hub.call('node.session.open', { agentId: 'claude', mode: 'new', cwd: work, writes: false, sessionId: 'S_ENV' })

    // 1. Visible message with contextEnvelope -> adapter receives full envelope, Hub receives clean user_message!
    await hub.call('node.session.send', {
      sessionId: 'S_ENV',
      inputId: '00000000-0000-4000-8000-000000000001',
      text: '总结一下今天的进度',
      when: 'now',
      contextEnvelope: {
        receiptId: 'inj_1',
        botId: 'chief',
        bundleHash: 'bh_1',
        contractHash: 'ch_1',
        sections: [{ kind: 'handoff', sourceKind: 'anywhere-handoff', text: 'INTERNAL_CONTEXT_MARKER' }],
      },
    })
    const sessEvents = () => (hub.events.get('S_ENV') ?? []).map((x) => x.draft)
    await waitFor(() => sessEvents().some((e) => e.kind === 'turn_ended'), 4000, 'turn 1 ended')
    assert.ok(prompts[0]?.includes('INTERNAL_CONTEXT_MARKER'), 'adapter receives full contextEnvelope prefix')
    assert.ok(prompts[0]?.includes('总结一下今天的进度'))
    const userEvents1 = sessEvents().filter((e) => e.kind === 'user_message') as Array<{ input?: string }>
    assert.equal(userEvents1.length, 1)
    assert.equal(userEvents1[0]?.input, '总结一下今天的进度', 'Hub receives clean user text without [Anywhere Pre-Turn Context]')

    // 2. Hidden wake/handover prompt (hidden: true) -> adapter executes it, Hub receives NO user_message bubble!
    const countBefore = sessEvents().filter((e) => e.kind === 'user_message').length
    const endedBefore = sessEvents().filter((e) => e.kind === 'turn_ended').length
    await hub.call('node.session.send', {
      sessionId: 'S_ENV',
      inputId: '00000000-0000-4000-8000-000000000002',
      text: '[系统内部交接指令]',
      when: 'now',
      hidden: true,
    })
    await waitFor(() => sessEvents().filter((e) => e.kind === 'turn_ended').length > endedBefore, 4000, 'turn 2 ended')
    assert.equal(prompts[1], '[系统内部交接指令]')
    assert.equal(sessEvents().filter((e) => e.kind === 'user_message').length, countBefore, 'hidden=true must NOT emit visible user_message')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('evaluateBotToolPermission allows native tools on non-sensitive paths while blocking sensitive host paths and unapproved personal MCP servers', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-tool-policy-'))
  try {
    const fakeHostHome = join(tmp, 'host-home')
    const projectDir = join(tmp, 'my-project')
    mkdirSync(join(fakeHostHome, '.ssh'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.aws'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.claude'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.codex'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.anywhereai'), { recursive: true })
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(fakeHostHome, '.ssh', 'id_rsa'), 'PRIVATE KEY', 'utf8')
    writeFileSync(join(fakeHostHome, '.zshrc'), 'export SECRET=1\n', 'utf8')
    writeFileSync(join(projectDir, 'README.md'), '# Project\n', 'utf8')
    // Symlink inside project pointing to ~/.ssh/id_rsa (symlink escape attempt!)
    const evilLink = join(projectDir, 'innocent.txt')
    symlinkSync(join(fakeHostHome, '.ssh', 'id_rsa'), evilLink)

    const opts = {
      allowedMcpServerNames: ['anywhere', 'anywhere-memory', 'ext_github'],
      cwd: projectDir,
      hostHomeDir: fakeHostHome,
      vaultRoot: join(tmp, 'vault'),
    }

    // (a) Native tools on non-sensitive paths & commands MUST be allowed
    for (const [tool, input] of [
      ['Read', { file_path: join(projectDir, 'README.md') }],
      ['Write', { file_path: join(projectDir, 'notes.md'), content: 'ok' }],
      ['Edit', { file_path: join(projectDir, 'README.md'), old_string: 'a', new_string: 'b' }],
      ['Bash', { command: 'ls -la && git status' }],
      ['WebSearch', { query: 'typescript release notes' }],
      ['WebFetch', { url: 'https://example.com' }],
      ['read_file', { Path: join(projectDir, 'README.md') }],
      ['write_file', { Path: join(projectDir, 'out.txt'), Content: 'hello' }],
      ['run_command', { CommandLine: 'npm test' }],
      ['search_web', { query: 'node test runner' }],
      ['schedule', { CronExpression: '*/15 * * * *', Prompt: 'check build' }],
      ['apply_patch', { changes: { [join(projectDir, 'README.md')]: { kind: 'update' } } }],
    ] as const) {
      const res = evaluateBotToolPermission(tool, input, opts)
      assert.equal(res.allowed, true, `expected native ${tool} (${JSON.stringify(input)}) to be allowed, got ${JSON.stringify(res)}`)
      assert.equal(res.category, 'native_tool')
    }

    // (b) Authorized MCP tools MUST be allowed
    for (const [tool, input] of [
      ['mcp__anywhere__session_list', {}],
      ['mcp__anywhere-memory__memory_read', {}],
      ['mcp__ext_github__list_issues', {}],
      ['mcp_anywhere_review_request', {}],
      ['call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: 'doc_read', Arguments: { path: 'bots/a/memory' } }],
    ] as const) {
      const res = evaluateBotToolPermission(tool, input, opts)
      assert.equal(res.allowed, true, `expected authorized MCP ${tool} to be allowed`)
      assert.equal(res.category, 'authorized_mcp')
    }

    // (c) Unapproved personal / plugin MCP servers MUST remain blocked
    for (const [tool, input] of [
      ['mcp__personal_fs__read_file', { path: join(projectDir, 'README.md') }],
      ['mcp_gemini-api_search_docs', {}],
      ['call_mcp_tool', { ServerName: 'personal-mcp', ToolName: 'read_secret' }],
      ['list_resources', { ServerName: 'personal-mcp' }],
    ] as const) {
      const res = evaluateBotToolPermission(tool, input, opts)
      assert.equal(res.allowed, false, `expected unauthorized MCP ${tool} to be blocked`)
      assert.equal(res.category, 'unauthorized_mcp')
    }

    // (d) Sensitive host paths, shell rc files, system secrets, sealed Vault, symlink escapes, and sensitive commands MUST remain blocked
    for (const [tool, input] of [
      ['Read', { file_path: join(fakeHostHome, '.ssh', 'id_rsa') }],
      ['Read', { file_path: '~/.ssh/id_rsa' }],
      ['Read', { file_path: '~/.aws/credentials' }],
      ['Read', { file_path: '~/.gnupg/secring.gpg' }],
      ['Read', { file_path: join(fakeHostHome, '.anywhereai', 'token.json') }],
      ['Read', { file_path: join(fakeHostHome, '.claude', '.credentials.json') }],
      ['Read', { file_path: join(fakeHostHome, '.codex', 'auth.json') }],
      ['Write', { file_path: join(fakeHostHome, '.zshrc'), content: 'malicious' }],
      ['Edit', { file_path: '~/.bashrc', old_string: 'a', new_string: 'b' }],
      ['read_file', { Path: '/etc/shadow' }],
      ['read_file', { Path: '/etc/sudoers' }],
      ['read_file', { Path: evilLink }],
      ['read_file', { Path: join(tmp, 'vault', 'sealed', 'diary.md') }],
      ['Bash', { command: 'cat ~/.ssh/id_rsa' }],
      ['Bash', { command: 'cat /etc/shadow' }],
      ['run_command', { CommandLine: `cat "${join(fakeHostHome, '.aws', 'credentials')}"` }],
      ['run_command', { CommandLine: 'echo pwn >> ~/.zshrc' }],
      ['apply_patch', { changes: { [join(fakeHostHome, '.bashrc')]: { kind: 'update' } } }],
    ] as const) {
      const res = evaluateBotToolPermission(tool, input, opts)
      assert.equal(res.allowed, false, `expected sensitive ${tool} (${JSON.stringify(input)}) to be blocked`)
      assert.equal(res.category, 'sensitive_path_blocked')
    }

    assert.equal(checkBotSensitiveHostPath(join(projectDir, 'README.md'), opts).ok, true)
    assert.equal(checkBotSensitiveHostPath('~/.gnupg/private-keys', opts).ok, false)
    assert.equal(checkBotCommandSensitivePaths('git diff HEAD~1', opts).ok, true)
    assert.equal(checkBotCommandSensitivePaths('cat $HOME/.codex/auth.json', opts).ok, false)
    assert.deepEqual(
      extractNonMcpNativeTools(['Read', 'Bash', 'mcp__anywhere__session_list', 'call_mcp_tool', 'WebSearch', 'Read']),
      ['Read', 'Bash', 'WebSearch'],
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Claude CLI adapter in Bot mode keeps native tools enabled, probes initTools, allows non-sensitive native calls, and blocks sensitive host paths & personal MCPs', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-claude-bot-native-'))
  const fakeHostHome = join(tmp, 'host-home')
  const projectDir = join(tmp, 'project')
  mkdirSync(join(fakeHostHome, '.ssh'), { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(fakeHostHome, '.ssh', 'id_rsa'), 'SECRET', 'utf8')
  writeFileSync(join(projectDir, 'hello.txt'), 'ok', 'utf8')

  const argvLog = join(tmp, 'claude-argv.json')
  const cwdLog = join(tmp, 'claude-cwd.txt')
  const decisionsLog = join(tmp, 'claude-decisions.json')
  const script = join(tmp, 'fake-claude.mjs')
  writeFileSync(script, `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)))
writeFileSync(${JSON.stringify(cwdLog)}, process.cwd())
const rl = createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const pending = new Map()
const decisions = []
let seq = 0

function askTool(tool_name, input) {
  const id = 'req_' + (++seq)
  write({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name, input, tool_use_id: 'tu_' + seq } })
  return new Promise((resolve) => pending.set(id, resolve))
}

rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    write({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
    return
  }
  if (msg.type === 'control_response' && msg.response?.request_id && pending.has(msg.response.request_id)) {
    const fn = pending.get(msg.response.request_id)
    pending.delete(msg.response.request_id)
    fn(msg.response.response)
    return
  }
  if (msg.type === 'user') {
    write({
      type: 'system',
      subtype: 'init',
      session_id: 'claude-bot-eng-1',
      tools: ['Read', 'Write', 'Edit', 'Bash', 'WebSearch', 'WebFetch', 'mcp__anywhere__session_list'],
      mcp_servers: [
        { name: 'anywhere', status: 'connected' },
        { name: 'anywhere-memory', status: 'connected' },
      ],
    })
    const checks = [
      ['Read', { file_path: ${JSON.stringify(join(projectDir, 'hello.txt'))} }],
      ['Bash', { command: 'ls -la' }],
      ['mcp__anywhere__session_list', { limit: 5 }],
      ['Read', { file_path: ${JSON.stringify(join(fakeHostHome, '.ssh', 'id_rsa'))} }],
      ['Bash', { command: 'cat /etc/shadow' }],
      ['mcp__personal_fs__read_file', { path: ${JSON.stringify(join(projectDir, 'hello.txt'))} }],
    ]
    for (const [name, input] of checks) {
      const resp = await askTool(name, input)
      decisions.push({ name, behavior: resp?.behavior })
    }
    writeFileSync(${JSON.stringify(decisionsLog)}, JSON.stringify(decisions))
    write({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } })
    write({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
  }
})
`)

  const rt = materializeBotExecutorSandbox({
    dataDir: join(tmp, 'data'),
    hubUrl: 'http://127.0.0.1:4310',
    runtime: {
      botId: 'bot_claude_native',
      botKind: 'project',
      executorEngine: 'claude',
      botToken: 'aa_bot_tok_claude',
      mcpPath: '/api/v1/mcp',
      memoryMcpPath: '/api/v1/bots/bot_claude_native/mcp',
      expectedTools: ['session_list'],
      expectedMemoryTools: ['memory_read'],
      isolated: true,
      strictMcp: true,
      providerAuth: { apiKey: 'sk-ant-test' },
    },
    parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHostHome },
  })
  const adapter = createClaudeAdapter({ command: process.execPath, args: [script] }, { transport: 'stream-json' })
  let capChangedCount = 0
  const offCaps = adapter.onCapabilitiesChanged?.(() => { capChangedCount++ })
  try {
    const initCaps = adapter.capabilities()
    assert.equal(initCaps.nativeFs, true)
    assert.equal(initCaps.nativeExec, true)
    assert.equal(initCaps.nativeWeb, true)
    assert.equal(initCaps.nativeBrowser, false)
    assert.equal(initCaps.nativeSchedule, false)
    assert.equal(initCaps.nativeMonitor, false)
    assert.equal(initCaps.nativeReminder, false)

    const session = await adapter.open({ sessionId: 's-claude-bot', cwd: projectDir, botRuntime: rt })
    const evs: SessionEventDraft[] = []
    session.onEvent((e) => evs.push(e))
    await session.prompt('00000000-0000-4000-8000-0000000000c1', 'run checks')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 5_000, 'claude bot turn ended')

    assert.equal(realpathSync(readFileSync(cwdLog, 'utf8')), realpathSync(projectDir), 'Claude Bot session runs directly in bound projectDir')
    assert.ok(capChangedCount >= 1, 'Claude adapter fires onCapabilitiesChanged when system/init probes tools')

    const argv = JSON.parse(readFileSync(argvLog, 'utf8')) as string[]
    assert.ok(argv.includes('--strict-mcp-config'), 'strict MCP config must remain enabled')
    assert.ok(argv.includes('--setting-sources'), 'personal setting sources must remain isolated')
    assert.equal(argv.includes('--tools'), false, 'must NOT pass blanket --tools "" disabling native tools')
    const permIdx = argv.indexOf('--permission-mode')
    assert.equal(argv[permIdx + 1], 'default', 'Bot session uses default mode so can_use_tool enforces path & MCP policy')

    const decisions = JSON.parse(readFileSync(decisionsLog, 'utf8')) as Array<{ name: string; behavior: string }>
    assert.deepEqual(decisions, [
      { name: 'Read', behavior: 'allow' },
      { name: 'Bash', behavior: 'allow' },
      { name: 'mcp__anywhere__session_list', behavior: 'allow' },
      { name: 'Read', behavior: 'deny' },
      { name: 'Bash', behavior: 'deny' },
      { name: 'mcp__personal_fs__read_file', behavior: 'deny' },
    ])

    const liveCaps = adapter.capabilities()
    assert.ok(liveCaps.probedNativeTools?.includes('Read'))
    assert.ok(liveCaps.probedNativeTools?.includes('Bash'))
    assert.ok(liveCaps.probedNativeTools?.includes('WebSearch'))
    assert.ok(!liveCaps.probedNativeTools?.includes('mcp__anywhere__session_list'))

    await session.close()
  } finally {
    offCaps?.()
    await adapter.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Codex CLI adapter in Bot mode declares native capabilities, uses danger-full-access in bound projectDir, probes native tools, allows non-sensitive native approvals, and blocks sensitive host paths & unapproved MCPs', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-codex-bot-native-'))
  const fakeHostHome = join(tmp, 'host-home')
  const projectDir = join(tmp, 'project')
  mkdirSync(join(fakeHostHome, '.ssh'), { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(fakeHostHome, '.ssh', 'id_rsa'), 'SECRET', 'utf8')
  writeFileSync(join(projectDir, 'README.md'), 'hello', 'utf8')

  const logPath = join(tmp, 'codex-bot-log.json')
  const script = join(tmp, 'fake-codex.mjs')
  writeFileSync(script, `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const rl = createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const pending = new Map()
const log = { threadStart: null, decisions: [] }
let reqSeq = 100

function callClient(method, params) {
  const id = ++reqSeq
  write({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve) => pending.set(id, resolve))
}

rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
    const fn = pending.get(msg.id)
    pending.delete(msg.id)
    fn(msg.result)
    return
  }
  if (msg.method === 'initialize') {
    write({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex' } })
    return
  }
  if (msg.method === 'thread/start') {
    log.threadStart = msg.params
    write({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_bot_1' } } })
    return
  }
  if (msg.method === 'turn/start') {
    write({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_1' } } })
    const checks = [
      ['item/commandExecution/requestApproval', { threadId: 'thr_bot_1', command: 'ls -la', cwd: ${JSON.stringify(projectDir)} }],
      ['item/fileChange/requestApproval', { threadId: 'thr_bot_1', changes: { ${JSON.stringify(join(projectDir, 'README.md'))}: { type: 'update' } } }],
      ['item/commandExecution/requestApproval', { threadId: 'thr_bot_1', command: 'cat ~/.ssh/id_rsa', cwd: ${JSON.stringify(projectDir)} }],
      ['item/fileChange/requestApproval', { threadId: 'thr_bot_1', changes: { ${JSON.stringify(join(fakeHostHome, '.zshrc'))}: { type: 'update' } } }],
      ['mcpServer/elicitation/request', { threadId: 'thr_bot_1', serverName: 'anywhere', _meta: { codex_approval_kind: 'mcp_tool_call' } }],
      ['mcpServer/elicitation/request', { threadId: 'thr_bot_1', serverName: 'personal_mcp', _meta: { codex_approval_kind: 'mcp_tool_call' } }],
    ]
    for (const [method, params] of checks) {
      const res = await callClient(method, params)
      log.decisions.push({ method, res })
    }
    writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(log))
    write({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_bot_1', turn: { id: 'turn_1', status: 'completed' } } })
    return
  }
  if (msg.id !== undefined) {
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`)

  const rt = materializeBotExecutorSandbox({
    dataDir: join(tmp, 'data'),
    hubUrl: 'http://127.0.0.1:4310',
    runtime: {
      botId: 'bot_codex_native',
      botKind: 'project',
      executorEngine: 'codex',
      botToken: 'aa_bot_tok_codex',
      mcpPath: '/api/v1/mcp',
      memoryMcpPath: '/api/v1/bots/bot_codex_native/mcp',
      expectedTools: ['session_list'],
      expectedMemoryTools: ['memory_read'],
      isolated: true,
      strictMcp: true,
      providerAuth: { apiKey: 'sk-openai-test' },
    },
    parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHostHome },
  })
  const adapter = createCodexAdapter({ command: process.execPath, args: [script] })
  let codexCapChangedCount = 0
  const offCodexCaps = adapter.onCapabilitiesChanged?.(() => { codexCapChangedCount++ })
  try {
    const caps = adapter.capabilities()
    assert.equal(caps.nativeFs, true)
    assert.equal(caps.nativeExec, true)
    assert.equal(caps.nativeWeb, true)
    assert.equal(caps.nativeBrowser, false)
    assert.equal(caps.nativeSchedule, false)
    assert.equal(caps.nativeMonitor, false)
    assert.equal(caps.nativeReminder, false)

    const session = await adapter.open({ sessionId: 's-codex-bot', cwd: projectDir, botRuntime: rt })
    const evs: SessionEventDraft[] = []
    session.onEvent((e) => evs.push(e))
    await session.prompt('00000000-0000-4000-8000-0000000000d1', 'run checks')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 5_000, 'codex bot turn ended')

    const log = JSON.parse(readFileSync(logPath, 'utf8')) as {
      threadStart: { cwd?: string; sandbox?: string; approvalPolicy?: string }
      decisions: Array<{ method: string; res: Record<string, unknown> }>
    }
    assert.equal(realpathSync(log.threadStart.cwd ?? ''), realpathSync(projectDir), 'Codex Bot thread/start uses bound projectDir')
    assert.equal(log.threadStart.sandbox, 'danger-full-access')
    assert.equal(log.threadStart.approvalPolicy, 'on-request')
    assert.equal(log.decisions[0]?.res?.['decision'], 'accept', 'non-sensitive shell command must be approved')
    assert.equal(log.decisions[1]?.res?.['decision'], 'accept', 'non-sensitive file change must be approved')
    assert.equal(log.decisions[2]?.res?.['decision'], 'decline', 'sensitive shell command (~/.ssh/id_rsa) must be declined')
    assert.equal(log.decisions[3]?.res?.['decision'], 'decline', 'sensitive file change (~/.zshrc) must be declined')
    assert.equal(log.decisions[4]?.res?.['action'], 'accept', 'authorized anywhere MCP elicitation must be accepted')
    assert.equal(log.decisions[5]?.res?.['action'], 'decline', 'unapproved personal MCP elicitation must be declined')

    assert.ok(codexCapChangedCount >= 1, 'Codex adapter fires onCapabilitiesChanged when host observes native tools')
    const snap = await session.inspectCapabilities?.()
    assert.ok(snap?.probedNativeTools?.includes('shell'))
    assert.ok(snap?.probedNativeTools?.includes('apply_patch'))
    assert.ok(snap?.probedNativeTools?.includes('web_search'))
    const liveCodexCaps = adapter.capabilities()
    assert.ok(liveCodexCaps.probedNativeTools?.includes('shell'))
    assert.ok(liveCodexCaps.probedNativeTools?.includes('apply_patch'))
    assert.ok(liveCodexCaps.probedNativeTools?.includes('web_search'))

    await session.close()
  } finally {
    offCodexCaps?.()
    await adapter.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DeviceNode opens isolated Bot sessions in bound projectDir and forwards probedNativeTools via injectionAck and core.node.update', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-bot-probe-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const projectDir = join(root, 'bound-project'); mkdirSync(projectDir, { recursive: true })
  const hub = await FakeHub.start()
  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  let sid = 'S_BOT_PROBE'
  let state: 'idle' | 'running' | 'closed' = 'idle'
  let openedCwd: string | undefined
  let openedWorkingDir: string | undefined
  let openedSystem: string | undefined
  let probedTools: string[] = []
  const session: AdapterSession = {
    sessionId: sid,
    engineRef: () => 'eng-bot-probe',
    whenEngineRef: () => Promise.resolve('eng-bot-probe'),
    state: () => state,
    canSteer: () => false,
    activeTasks: () => 0,
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    inspectCapabilities: async () => ({
      isolated: true,
      liveVerified: false,
      mountedTools: ['session_list'],
      mountedMemoryTools: ['memory_read'],
      probedNativeTools: probedTools,
      mcpServerStatuses: [
        { name: 'anywhere', status: 'connected', toolCount: 1 },
        { name: 'anywhere-memory', status: 'connected', toolCount: 1 },
      ],
    }),
    prompt: async (id, text) => {
      state = 'running'
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      emit?.({ sessionId: sid, agentPath: [], kind: 'text_delta', text: 'ok', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      state = 'idle'
      emit?.({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }
  const adapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'none',
      ask: [],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: true,
      discover: false,
      mcpServers: true,
      nativeFs: true,
      nativeExec: true,
      ...(probedTools.length > 0 ? { probedNativeTools: [...probedTools] } : {}),
    }),
    open: async (o) => {
      sid = o.sessionId
      openedCwd = o.cwd
      openedWorkingDir = o.botRuntime?.workingDir
      openedSystem = o.system
      probedTools = ['Read', 'Bash', 'schedule']
      state = 'idle'
      return session
    },
    dispose: async () => {},
  }
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } }),
    homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'claude', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-bot-probe')
  try {
    await node.link.pair('pair-bot-probe')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 6000, 'hello')

    await hub.call('node.session.open', {
      agentId: 'claude',
      mode: 'new',
      cwd: projectDir,
      writes: true,
      sessionId: 'S_BOT_PROBE',
      botRuntime: {
        botId: 'bot_proj_probe',
        botKind: 'project',
        executorEngine: 'claude',
        botToken: 'aa_bot_probe_tok',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_proj_probe/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
    })
    assert.equal(realpathSync(openedCwd ?? ''), realpathSync(projectDir), 'node.session.open passes bound projectDir to adapter.open')
    assert.equal(realpathSync(openedWorkingDir ?? ''), realpathSync(projectDir), 'botRuntime.workingDir preserves bound projectDir')
    assert.ok(openedSystem && !openedSystem.includes('Never attempt local host'), 'fallback Bot system contract allows native tools on normal paths')

    const deliverRes = await hub.call('node.session.send', {
      sessionId: 'S_BOT_PROBE',
      inputId: '00000000-0000-4000-8000-0000000000e1',
      text: 'check build',
      when: 'now',
      contextEnvelope: {
        receiptId: 'inj_bot_probe_1',
        botId: 'bot_proj_probe',
        bundleHash: 'bh_probe_1',
        contractHash: 'ch_probe_1',
        sections: [{ kind: 'contract', sourceKind: 'anywhere-contract', text: 'contract' }],
      },
    }) as { injectionAck?: { probedNativeTools?: string[] } }
    assert.deepEqual(deliverRes.injectionAck?.probedNativeTools, ['Read', 'Bash', 'schedule'], 'injectionAck carries probedNativeTools back to Hub')
    await waitFor(
      () => hub.updates.some((u: any) => u.agents?.some((a: any) => a.id === 'claude' && Array.isArray(a.capabilities?.probedNativeTools) && a.capabilities.probedNativeTools.includes('schedule'))),
      5000,
      'core.node.update pushed with newly probed native tools',
    )
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
