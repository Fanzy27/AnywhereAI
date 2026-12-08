import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  buildScrubbedBotEnv,
  deriveHubHttpBase,
  isAllowedAcpBotMcpTool,
  isAllowedBotMcpTool,
  materializeBotExecutorSandbox,
  probeLiveMcpServerTools,
} from '../src/bot-executor-isolation.ts'
import { detectAntigravityErrorText } from '../src/adapters/acp.ts'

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
    assert.ok(toml.includes('sandbox_mode = "read-only"'))
    assert.ok(toml.includes('approval_policy = "on-request"'))
    assert.ok(!toml.includes('PERSONAL-MUST-NOT-LEAK'))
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
