import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, lstatSync, realpathSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SessionEventDraft } from '@anywhereai/protocol'
import {
  buildScrubbedBotEnv,
  deriveHubHttpBase,
  isAllowedAcpBotMcpTool,
  isAllowedBotMcpTool,
  materializeBotExecutorSandbox,
  probeLiveMcpServerTools,
} from '../src/bot-executor-isolation.ts'
import { formatContextEnvelope, stripContextEnvelopePrefix } from '../src/bot-runtime-client.ts'
import { detectAntigravityErrorText } from '../src/adapters/acp.ts'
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
