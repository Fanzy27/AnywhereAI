import test from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error runtime policy module is plain ESM
import { checkShellCommandSensitiveAccess, enforceChiefPolicy, enforceSubordinateBotPolicy, isSubordinateBotToolAllowed } from '../runtime/policy-core.mjs'
// @ts-expect-error runtime path-guard module is plain ESM
import { checkSensitiveHostPath, extractNativeToolPaths, isVaultAncestorOrRoot, resolveCandidatePath, validateBotVaultReadScope, vaultRelativePosix } from '../runtime/path-guard.mjs'
// @ts-expect-error runtime project-bot-policy module is plain ESM
import { enforceProjectBotPolicy } from '../runtime/project-bot-policy.mjs'
// @ts-expect-error runtime reporter-policy module is plain ESM
import { enforceReporterPolicy, isPathInsideVault } from '../runtime/reporter-policy.mjs'
// @ts-expect-error runtime monitor-policy module is plain ESM
import { enforceMonitorReadOnly } from '../runtime/monitor-policy.mjs'
// @ts-expect-error runtime projector module is plain ESM
import { DshProjector } from '../runtime/projector.mjs'
// @ts-expect-error runtime mcp-sync module is plain ESM
import { createHostMcpSyncController } from '../runtime/mcp-sync.mjs'

test('isSubordinateBotToolAllowed enforces deny_all, readonly_sandbox, scoped_mcp_only, delegate_only, headless, and plugin_worker floors', () => {
  // 1. plugin_worker with scoped_mcp_only + deny_all: ZERO native exec/web/fs, ZERO agent_send, ZERO user MCP!
  const workerOpts = {
    botTier: 'plugin_worker',
    templateId: 'community.demo:worker',
    executionStance: 'scoped_mcp_only',
    nativeToolPolicy: 'deny_all',
    headless: true,
    allowExternalMcpRelay: false,
    allowedCoreTools: ['session_list'],
    isUserMcpTool: () => true,
  }
  assert.equal(isSubordinateBotToolAllowed('bash', workerOpts), false)
  assert.equal(isSubordinateBotToolAllowed('pwsh', workerOpts), false)
  assert.equal(isSubordinateBotToolAllowed('read', workerOpts), false)
  assert.equal(isSubordinateBotToolAllowed('write', workerOpts), false)
  assert.equal(isSubordinateBotToolAllowed('web_fetch', workerOpts), false)
  assert.equal(isSubordinateBotToolAllowed('ask_user', workerOpts), false, 'headless blocks ask_user')
  assert.equal(isSubordinateBotToolAllowed('list_bots', workerOpts), false)
  assert.equal(isSubordinateBotToolAllowed('message_bot', workerOpts), false)
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__agent_send', workerOpts), false, 'plugin_worker must NOT inherit CUSTOM_BOT_DEFAULT_MCP_TOOLS agent_send')
  assert.equal(isSubordinateBotToolAllowed('mcp__github__list_issues', workerOpts), false, 'external MCP relay blocked')
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__session_list', workerOpts), true, 'explicitly granted core tool allowed')
  assert.equal(isSubordinateBotToolAllowed('mcp__aa__demo_scan', workerOpts), true, 'plugin gateway tool allowed')
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere-memory__memory_read', workerOpts), true, 'memory MCP allowed')

  // 2. readonly_sandbox: read allowed, write/exec/web denied
  const roOpts = {
    botTier: 'plugin_worker',
    templateId: 'community.demo:auditor',
    executionStance: 'readonly_mcp',
    nativeToolPolicy: 'readonly_sandbox',
    headless: false,
    allowExternalMcpRelay: false,
    allowedCoreTools: [],
  }
  assert.equal(isSubordinateBotToolAllowed('read', roOpts), true)
  assert.equal(isSubordinateBotToolAllowed('write', roOpts), false)
  assert.equal(isSubordinateBotToolAllowed('edit', roOpts), false)
  assert.equal(isSubordinateBotToolAllowed('bash', roOpts), false)
  assert.equal(isSubordinateBotToolAllowed('web_search', roOpts), false)
  assert.equal(isSubordinateBotToolAllowed('ask_user', roOpts), true)

  // 3. delegate_only custom bot: blocks bash/pwsh/web_fetch, allows file reads/writes (subject to Vault pre-execute)
  const delOpts = {
    botTier: 'custom_specialist',
    executionStance: 'delegate_only',
  }
  assert.equal(isSubordinateBotToolAllowed('bash', delOpts), false)
  assert.equal(isSubordinateBotToolAllowed('web_fetch', delOpts), false)
  assert.equal(isSubordinateBotToolAllowed('read', delOpts), true)
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__agent_send', delOpts), true)
})

test('checkShellCommandSensitiveAccess blocks credential dirs, platform env secrets, sealed/, and cross-Bot memory reads', () => {
  assert.equal(checkShellCommandSensitiveAccess({ command: 'cat ~/.ssh/id_rsa' }, { isChief: false, botId: 'bot_a' }).ok, false)
  assert.equal(checkShellCommandSensitiveAccess({ command: 'cat /home/u/.aws/credentials' }, { isChief: true }).ok, false)
  assert.equal(checkShellCommandSensitiveAccess({ command: 'echo $AA_ADMIN_TOKEN' }, { isChief: true }).ok, false)
  assert.equal(checkShellCommandSensitiveAccess({ command: 'cat vault/sealed/secret.md' }, { isChief: true }).ok, false)
  assert.equal(checkShellCommandSensitiveAccess({ command: 'cat bots/chief/memory.md' }, { isChief: false, botId: 'bot_a' }).ok, false)
  assert.equal(checkShellCommandSensitiveAccess({ command: 'cat bots/bot_b/memory.md' }, { isChief: false, botId: 'bot_a' }).ok, false)
  assert.equal(checkShellCommandSensitiveAccess({ command: 'cat bots/bot_a/memory.md' }, { isChief: false, botId: 'bot_a' }).ok, true)
  assert.equal(checkShellCommandSensitiveAccess({ command: 'cat bots/org.md' }, { isChief: false, botId: 'bot_a' }).ok, true)
  assert.equal(checkShellCommandSensitiveAccess({ command: 'git status' }, { isChief: false, botId: 'bot_a' }).ok, true)
})

test('enforceSubordinateBotPolicy propagates executionStance & nativeToolPolicy onto tools/pre-execute', async () => {
  const hooks = new Map<string, (...args: any[]) => Promise<any>>()
  const agent = {
    id: 'bot_worker_1',
    session: { id: 'ses_w1', cwd: '/tmp/work' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { hooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceSubordinateBotPolicy({
    agent,
    vault: '/tmp/vault',
    botId: 'bot_worker_1',
    executionStance: 'delegate_only',
    nativeToolPolicy: 'full',
  })
  const preExec = hooks.get('tools/pre-execute')
  assert.equal(typeof preExec, 'function')
  // delegate_only MUST now actually deny non-Vault reads (previously dead state.executionStance bug!)
  const resNonVault = await preExec!({ name: 'read', input: { path: '/tmp/work/secret.ts' } }, async () => ({ kind: 'allow' }))
  assert.equal(resNonVault.kind, 'deny')
  // bash MUST be denied under delegate_only
  const resBash = await preExec!({ name: 'bash', input: { command: 'ls' } }, async () => ({ kind: 'allow' }))
  assert.equal(resBash.kind, 'deny')
})

test('createHostMcpSyncController blocks external MCP sync for plugin_worker / headless / allowExternalMcpRelay=false bots', async () => {
  const mounted = new Map<string, unknown>()
  const fakeBridge = {
    mountedAgentIds: () => [...mounted.keys()],
    getAgentStatuses: () => [],
    hasMountedTool: () => false,
    async syncAgent(id: string, _ctx: unknown, desired: unknown) { mounted.set(id, desired) },
    async unmountAgent(id: string) { mounted.delete(id) },
    async close() { mounted.clear() },
  }
  const ctrl = createHostMcpSyncController({
    ctx: { get: () => ({ get: () => ({ ctx: {} }) }) },
    api: async () => ({ bots: [] }),
    chief: { id: 'chief', sessionId: 'chief' },
    chiefId: 'chief',
    bridge: fakeBridge,
    isBotExternalMcpAllowed: (id: string) => id !== 'bot_plugin_worker',
  })
  await ctrl.handleSync({
    revision: '1',
    agents: {
      chief: [{ serverId: 's1', slug: 'gh', name: 'GH', transport: 'streamable-http', url: 'https://example.com/mcp', headers: {}, timeoutMs: 5000, allowedTools: null }],
      bot_plugin_worker: [{ serverId: 's1', slug: 'gh', name: 'GH', transport: 'streamable-http', url: 'https://example.com/mcp', headers: {}, timeoutMs: 5000, allowedTools: null }],
    },
  })
  assert.equal(mounted.has('chief'), true)
  assert.equal(mounted.has('bot_plugin_worker'), false, 'plugin_worker MUST NOT receive external user MCP servers')
  await ctrl.syncBot({ id: 'bot_tpl', templateId: 'community.x:t1', name: 'Worker' }, { ctx: {} })
  assert.equal(mounted.has('bot_tpl'), false, 'template-backed bot MUST NOT receive external user MCP servers')
})

test('validateBotVaultReadScope + pre-execute hooks block cross-Bot Vault reads, fix Chief shell check, and clamp read_only Project Bot web_fetch', async () => {
  // 1. Cross-Bot Vault Read ACL mirror
  assert.equal(validateBotVaultReadScope({ relPosix: 'bots/chief/memory.md', role: 'custom_bot', botId: 'bot_a' }).ok, false)
  assert.equal(validateBotVaultReadScope({ relPosix: 'bots/bot_b/memory.md', role: 'project_bot', botId: 'bot_a' }).ok, false)
  assert.equal(validateBotVaultReadScope({ relPosix: 'bots', role: 'custom_bot', botId: 'bot_a' }).ok, false)
  assert.equal(validateBotVaultReadScope({ relPosix: 'sealed/keys.md', role: 'chief' }).ok, false)
  assert.equal(validateBotVaultReadScope({ relPosix: 'bots/bot_a/memory.md', role: 'custom_bot', botId: 'bot_a' }).ok, true)
  assert.equal(validateBotVaultReadScope({ relPosix: 'bots/org.md', role: 'custom_bot', botId: 'bot_a' }).ok, true)
  assert.equal(validateBotVaultReadScope({ relPosix: 'bots/AGENTS.md', role: 'monitor', botId: 'ag_monitor' }).ok, true)
  assert.equal(validateBotVaultReadScope({ relPosix: 'bots/bot_b/memory.md', role: 'chief' }).ok, true)

  // 2. Subordinate pre-execute denies native read on bots/chief/memory.md & bots/bot_b/memory.md while allowing own memory + bots/org.md
  const subHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const subAgent = {
    id: 'bot_a',
    session: { id: 'ses_a', cwd: '/tmp/vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { subHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceSubordinateBotPolicy({ agent: subAgent, vault: '/tmp/vault', botId: 'bot_a', executionStance: 'hands_on', nativeToolPolicy: 'full' })
  const subPre = subHooks.get('tools/pre-execute')!
  assert.equal((await subPre({ name: 'read', input: { path: '/tmp/vault/bots/chief/memory.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'read', input: { path: '/tmp/vault/bots/bot_b/memory.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'read', input: { path: '/tmp/vault/bots/bot_a/memory.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'read', input: { path: '/tmp/vault/bots/org.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  // R2 P1-2: Relative glob patterns & bare Vault-root/omitted-path grep/glob MUST be denied on non-Chief bots!
  assert.equal((await subPre({ name: 'glob', input: { pattern: 'bots/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { pattern: '.' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault', pattern: '.*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R3/R4 P1-1: Partial-segment glob, extglob, POSIX backslash escape, brace, negation, and post-wildcard `..` bypasses MUST all be denied!
  assert.equal((await subPre({ name: 'glob', input: { pattern: 'sea*/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: 'bo*/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '/tmp/vault/sea*/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '{projects,sealed}/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '!(projects)/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: 'bots/[c]hief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '@(sealed)/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '+(sealed)/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '@(bots)/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: 'se+(a)led/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: 's\\ealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: 'b\\ots/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '*/../../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/bots/bot_a', pattern: '*/../../chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { glob: 'bo*/*.md', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', glob: '../sealed/*', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', glob: '*/../../bots/chief/*.md', pattern: '.' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R5 P1-1, P1-2, P2-1: Brace/charclass/extglob-wrapped `..`, Vault-ancestor searches, and multi-key globBase shadowing MUST all be denied!
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{../sealed,x}/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{..,x}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[.][.]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@(..)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/bots/bot_a', pattern: '{../chief,x}/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '/tmp/vault/projects/{../sealed,x}/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', glob: '{../sealed,x}/*', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '../v*/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '../v*/bots/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp', pattern: '**/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { file_path: '/tmp/vault/projects/a/b', dir: '/tmp/vault/projects', glob: '../sealed/*', pattern: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R6 P1-1: Structural glob `'..'` matchability & brace-depth `/` checks defeat ALL 4 obfuscation families while keeping legitimate globs allowed!
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{.,x}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{.,x}./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{.,x}{.,y}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/bots/bot_a', pattern: '.{.,x}/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '/tmp/vault/projects/.{.,x}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: 'projects/.{.,x}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{,x}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{,x}../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', glob: '..{,x}/sealed/*', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..?(x)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '*(x)../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..*/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.[.]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[.]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.?/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.[,-0]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '+(.)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[[:punct:]][[:punct:]]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{!..~}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{a,{b,c},/tmp/vault/sealed}/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{a,{b,c},.{.,x}/sealed}/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R7 P1-1: Leading `]` in `[...]`, `[:^alpha:]`, `!(..)` with suffix, brace `/` synthesis & stepped/comma ranges, and single-element `{..}`/`{}` braces MUST all deny!
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[].]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.[].]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^]]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!]]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[[:^alpha:]][[:^alpha:]]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(..)./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(..)../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(..)?/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(..)*/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(??)./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{...0}sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{-..0}sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{!..~}sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{-..0..1}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{,..0}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', glob: '{..}/sealed/*', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{.}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{.{.,x}}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R8 P1-1: Pure-JS char-class evaluator + two-sided polarity + escaped brace bounds defeat JS-RegExp escape divergence,
  // negated/extglob polarity inversion, POSIX collation/equivalence, nested double-negation, and escaped `{`/`}` ranges!
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!\\W]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^\\W]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!\\D]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!\\S]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!\\x2e]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!\\u002e]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!\\56]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^\\x2D-\\x2F]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^[:word:]]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^[:^punct:]]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!([\\W][\\W])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!([\\W]*)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!([\\x2e][\\x2e])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!([[:word:]][[:word:]])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!([[:^alpha:]][[:^alpha:]])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!([[:foo:]][[:foo:]])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!([[:punct:]][[:punct:]])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(!(..))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[[.a.]][[.a.]]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[[=a=]][[=a=]]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{...\\{}sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{...\\}}sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{\\{..-}sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R9 P1-1: Coordinated `[...]` vs `{...}`/`(...)` delimiter scanning + dual escape/literal `\` semantics defeat ALL Class A & Class B bypasses!
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{a[x}],../sealed/**,a[x{]y}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/bots/bot_a', pattern: '{a[x}],../chief/**,a[x{]y}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{a[x}],/tmp/vault/sealed/**,a[x{]y}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', glob: '{a[x}],../sealed/*,a[x{]y}', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[,-{][a,-}]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[,-{][a,.-}]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/bots/bot_a', pattern: '[,-{][a,-}]/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([(-a]|..|b[)-z])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '+([(-a]|..|b[)-z])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '?([(-a]|..|b[)-z])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '*([(-a]|..|b[)-z])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!\\][!a]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!a\\][!a]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[,-\\][,-0]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[,-\\-]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[ -\\!]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R10 P1-1..P1-5: Rooted `.`/`..` before wildcard, `,` inside `[...]` under `{...}`, bogus `[:...:]`, literal-`^` `[...]`, and bare `zsh` `(...)` alternation MUST all deny!
  assert.equal((await subPre({ name: 'glob', input: { pattern: '/tmp/vault/projects/./**/../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '/tmp/vault/projects/././*/../../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '/tmp/vault/projects/a/../**/../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '/tmp/vault/projects/a/b/../../*/../../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '/tmp/vault/bots/bot_a/x/../**/../chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '/tmp/vault/projects/a/b/c/d/../../../../**/../../../../etc/shadow' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{[a,..,b]}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{x,[a,..,b]}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/bots/bot_a', pattern: '{[a,..,b]}/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([[:a]|..|x:]])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '?([[:a]|..|x:]])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{[[:a],..,:]]}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^.]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^.][^.]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^,-0]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!([^a][^a])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(..|x)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(.)(.)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'foo/(..|bar)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R11 P1-1..P1-3: Brace char-range metacharacter synthesis (`{Z..a}`, `{z..~}`, `{\)..+}`, `{>..@}`),
  // bare `(...)` under `!(...)` negation polarity, and literal `{...}` inside `!(...)` MUST all deny!
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{Z..a}../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{Z..a}./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{Z..a}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{A..z}../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{Z..a}.]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/bots/bot_a', pattern: '{Z..a}../chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(a{z..~}..)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{\\)..+}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{>..@}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{=..A}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!((.))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!((.|x))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/bots/bot_a', pattern: '.!((.))/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!((..))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!((.)(.))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!((..|x))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(!((..)))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!({....})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!({\\...\\.})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!({....}{....})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{,x}!({....})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!({.,.})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!({..,..})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{,x}!({.,.})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([^]|..|x])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R12 P1-1..P1-3 & P2-2: POSIX `[:...:]` early-close, default macOS `zsh` `?(...)`/`*(...)`/top-level `|`,
  // `picomatch` literal-`!` & `[!]` early-close, and negated-wildcard quirks inside `!(...)` MUST all deny!
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!([[:foo:].])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!([[:^alpha:].])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!([[:alpha:].])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!([![:alpha:]])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([[:foo:]|..|x])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([[:^alpha:]|..|x])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([[:alpha:]|..|x])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '?([[:alpha:]|..|x])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '([[:foo:]|..|x])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '?(.)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '?(.|x)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '?(?)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.?(a|)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.*(a|)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '*(|x)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..|x/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'a|(..)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!.]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.[!.]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!,-0]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!([!a])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([!]|..|x])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(.*)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!(?)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(*)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R13 P1-1..P1-4: Uppercase POSIX classes, second `[` inside POSIX class, `+(...)`/`@(...)` inside `!(...)`,
  // `picomatch` `+`/`?` regex quantifiers & `(?...)` groups, double-quote stripping & NUL dropping MUST all deny!
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[+-0[:ALPHA:][+-0]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^a[:ALPHA:][^a]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!a[:ALPHA:][!a]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[+-0[:alpha:][+-0]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^a[:alpha:][^a]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[+-0[:alpha:]*[+-0]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!(+(a|).)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!(+(.|.))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!(@(?|.) )/sealed/**'.replace(' )', ')') } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(@(?|..))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!(+(?|.) )/sealed/**'.replace(' )', ')') } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[.]+/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^a]+/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[+-0]+/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(.)+/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{.,a}+/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(.+)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(a)?../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.(.)?/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(?:..)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(?<g>..)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(?=..)../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '"sealed"/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: '"bots"/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '".."/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '."."/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.\u0000.*/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R14 P1-1..P1-4 & P2-1: Positive JS-RegExp backslash escapes (`[\W]`, `\W`, `\x2e`, `(.)\1`, `.\B.`, `\\\\\..`),
  // nested `!(...)` inside `!(...)`, `""` quote-smuggling, generalized `brace.dots` (`{-...0}`, `{a,b..}`), and multi-line `grep` regex allow!
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[\\W][\\W]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[\\x2e][\\x2e]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[\\x2D-\\x2F][\\x2D-\\x2F]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '\\W\\W/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '\\x2e\\x2e/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(.)\\1/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.\\B./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '\\\\\\\\\\../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(!(.))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(!())/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(!(a|))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(foo|!(.))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{.,a}""+/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(a)""?../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(""?:..)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{-...0}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{-..a0}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{a,b..}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{a..b,c}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: 'foo\nbar' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'c++/*.cpp' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[[:alpha:]]*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'file?(s).md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '*(foo|bar).ts' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!0-9]*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(foo(bar))*.ts' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(a,{b,c})*.ts' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'file{a..z}.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'file{A..Z}.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'app/(marketing)/**/*.tsx' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{[a-z],foo}/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^0-9]*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(a[0-9])*.ts' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[a-z]*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{foo}/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(foo)*.ts' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'file{0..9}.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{a,b}/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'foo.*.ts' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.env*' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'file?.txt' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { pattern: 'projects/**/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '**/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!*.test.ts' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!node_modules/**' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'file?(s).md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '*(foo|bar).ts' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[[:alpha:]]/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[a-z]*/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: './projects/**/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: 'foo' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '"hello"' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: './foo' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '!foo' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', glob: '*.md', pattern: 'foo' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  // R15 P1-1..P1-3: Rooted-path smuggling (brace-rooted, leading quote, top-level `|`, empty-matchable extglob/group,
  // leading `./` wrappers), double-negation `!!`/`./!!`, escaped-dot `brace.dots`, signed-step ranges, and spoofed POSIX class MUST all deny!
  for (const pat of [
    '{,x}/tmp/vault/sealed/**',
    '{x,}/etc/shadow',
    '{a,{,b}}/tmp/vault/sealed/**',
    '{,x}/tmp/vault/bots/chief/**',
    '{,x}C:/vault/sealed/**',
    '{C,D}:/vault/sealed/**',
    '[C-D]:/vault/sealed/**',
    'C[9-;]/vault/sealed/**',
    'C[:]/vault/sealed/**',
    '?:/vault/sealed/**',
    '*:/vault/sealed/**',
    '{~,x}/.ssh/**',
    '{,x}~/.ssh/**',
    '[~]/.ssh/**',
    '[^0-9]*/sealed/**',
    '{}/etc/shadow',
    '""/tmp/vault/sealed/**',
    '"/tmp/vault/sealed"/**',
    '"/"tmp/vault/sealed/**',
    'a|/tmp/vault/sealed/**',
    'a|/etc/shadow',
    '|/tmp/vault/sealed/**',
    'foo/bar|/tmp/vault/sealed/**',
    'a|C:/vault/sealed/**',
    '()/tmp/vault/sealed/**',
    '@()/tmp/vault/sealed/**',
    '?(a)/tmp/vault/sealed/**',
    '*(a)/tmp/vault/sealed/**',
    '(a)?/tmp/vault/sealed/**',
    '!(a)/tmp/vault/sealed/**',
    '(?:)/tmp/vault/sealed/**',
    './{,x}/tmp/vault/sealed/**',
    './/tmp/vault/sealed/**',
    './~/.ssh/**',
    './""/tmp/vault/sealed/**',
    '!!../sealed/**',
    '!!!!../sealed/**',
    '!!/tmp/vault/sealed/**',
    '!!/etc/shadow',
    '!!/tmp/vault/bots/chief/**',
    './!!../sealed/**',
    './!!/tmp/vault/sealed/**',
    '!!(?:..)/sealed/**',
    '!!(a)/../sealed/**',
    '.{-\\.\\.0}/sealed/**',
    '.{-.\\.0}/sealed/**',
    '.{a,b\\.\\.}/sealed/**',
    '..{-\\.\\.0}sealed/**',
    '.{#..#..-0}/sealed/**',
    '..{#..#..-0}sealed/**',
    '.{%..%..-9}/sealed/**',
    '[:0-[xpunct:x][:0-[xpunct:x]/sealed/**',
    '[:0-\\[xpunct:x][:0-\\[xpunct:x]/sealed/**',
    // R16 P1-1..P1-4: POSIX backslash root/sep escape (`node:fs.globSync`), odd-bang extglob (`!!!(`/`!!!!!(`),
    // char-class separator synthesis (`/` & `\` & negated POSIX), stepped letter brace ranges, and `*`-wildcard Windows drive smuggling
    '\\./tmp/vault/sealed/**',
    '\\./tmp/vault/bots/chief/**',
    '\\[t]mp/vault/sealed/**',
    '\\*/etc/shadow',
    '..\\./sealed/**',
    '..\\[s]ealed/**',
    '!!!(x)/sealed/**',
    '!!!(a)/tmp/vault/sealed/**',
    '!!!!!(x)/sealed/**',
    './!!!(x)/sealed/**',
    './!!!(a)/tmp/vault/sealed/**',
    '..[.-0]sealed/**',
    '..[+-0]sealed/**',
    '..[!-0]sealed/**',
    '..[[:punct:]]sealed/**',
    '..[^[:alpha:]]sealed/**',
    '..[^[:word:]]sealed/**',
    '[.-0]tmp[.-0]vault[.-0]sealed/**',
    '[^[:alpha:]]etc[^[:alpha:]]shadow',
    '..[Z-a]sealed/**',
    '..[\\\\]sealed/**',
    'C{a..z..1}/vault/sealed/**',
    'C{A..Z..1}/vault/sealed/**',
    '..{a..b..1}sealed/**',
    '*(a)C[9-;]/vault/sealed/**',
    'C*(a)[9-;]/vault/sealed/**',
    'C[9-;]*/vault/sealed/**',
    '{C,D}[9-;]*/vault/sealed/**',
    'C[[:punct:]]*/vault/sealed/**',
    '!(foo):/vault/sealed/**',
    '!([9-;]|..|)/vault/sealed/**',
    '!(:|..|)/vault/sealed/**',
    // R22 P1-1 & P1-2: `picomatch` 4.0.7 `{ unescape: true }` fastpath (`\\`, `\_`) & escaped quantifier (`\+`/`\*`/`\?`) injection
    '.tmp.vault.sealed\\\\.+',
    '...sealed\\\\.+',
    '.tmp.vault.bots.chief\\\\.+',
    '.etc\\\\.shadow',
    '..+\\\\.md',
    '.\\*\\\\.md',
    '.etc\\_.shadow',
    '.\\+/sealed/**',
    '.\\*/sealed/**',
    '.\\+/bots/chief/**',
    'a\\?/tmp/vault/sealed/**',
    'a\\*/tmp/vault/sealed/**',
    'a\\?~/.ssh/**',
    // R29 P1-1: Unmatched `)` + `?` (`\)?` zero-width quantifier in default `picomatch` 4.0.7 POSIX & Windows)
    '..)?/sealed/**',
    '..)?/bots/chief/**',
    '.)?./sealed/**',
    '[.].)?/sealed/**',
    '~)?/.ssh/**',
    ')?/etc/shadow',
    ')?/tmp/vault/sealed/**',
    'C[9-;])?/vault/sealed/**',
    '/tmp/vault/projects/..)?/sealed/**',
    '[.]\\.)?',
    // R30 P1-1: Extglob-prefix `(?...)` regex group injection in default `picomatch` 4.0.7 (POSIX & Windows)
    '.?(?!a)/sealed/**',
    '.?(?<g>)/sealed/**',
    '.?(?<=.)/sealed/**',
    '.?(?<!a)/sealed/**',
    '.?(?:)/sealed/**',
    '[.]+(?!a)/sealed/**',
    '[.]+(?<g>)/sealed/**',
    '(.)+(?!a)/sealed/**',
    '+(?!a)/sealed/**',
    '*(?!a)/sealed/**',
    '@(?!a)/sealed/**',
    '!(?!a)/sealed/**',
    '..(a)?(?!x)/sealed/**',
    '..(a)?(?<g>)/sealed/**',
    '/tmp/vault/projects/.?(?!a)/sealed/**',
    '(a)?(?!x)/etc/shadow',
    '(a)?(?<g>)/etc/shadow',
    '(a)?(?!x)/tmp/vault/sealed/**',
    '(a)?(?!x)/tmp/vault/bots/chief/**',
    '(a)?(?!x)~/.ssh/**',
    '~(a)?(?!x)/.ssh/**',
    '~(a)?(?<g>)/.ssh/**',
    // R30 P1-2: `picomatch` 4.0.7 double-quote erasure on `state.backtrack === true`
    '"foo"/etc/shado{a..z}',
    '"foo"/etc/shado[[:alpha:]]',
    '"foo"/tmp/vault/sealed/[[:alpha:]]*',
    '"foo"/tmp/vault/bots/chief/[[:alpha:]]*',
    '"foo"~/.ssh/[[:alpha:]]*',
    '"foo"../sealed/[[:alpha:]]*',
    '."foo"./sealed/[[:alpha:]]*',
    '/tmp/vault/projects/."foo"./sealed/[[:alpha:]]*',
    '/tmp/vault/projects/"foo"../sealed/[[:alpha:]]*',
    // R31 P1-1: Default `picomatch` 4.0.7 `state.backtrack` + `text`-merged `.` -> raw regex `.` (matching `/`, `\`, `:`)
    '...sealed.secret.m{a..z}',
    '...sealed/**/{a..z}*',
    '...bots/chief/**/[[:alpha:]]*',
    '...sealed/***.md',
    '...sealed.secret.md+(*(a)|*(b))',
    '.........etc.shado{a..z}',
    '.........etc.shado[[:alpha:]]',
    '{0..9}/...sealed.secret.md',
    '[[:alpha:]]/...sealed.secret.md',
    '(a)?.etc.shado{a..z}',
    '(a)?.etc.shado[[:alpha:]]',
    '(a)?.proc.self.enviro{a..z}',
    '(a)?.tmp.vault.sealed/**/{a..z}*',
    '(a)?.tmp.vault.bots.chief/**/{a..z}*',
    '(a)?.tmp.vault.sealed/***.md',
    '+(*(a)|*(b))?.etc.shadow',
    'a|.etc.shado{a..z}',
    'a|.tmp.vault.sealed.secret.m{a..z}',
    'a|.tmp.vault.bots.chief.memory.m[[:alpha:]]',
    '~..ssh.id_rs{a..z}',
    'Library.Keychains.login.keychain-d{a..z}',
    '/tmp/vault/projects/...sealed.secret.m{a..z}',
    '/tmp/vault/projects/...sealed.secret.m[[:alpha:]]',
    // R31 P1-2: `picomatch` 4.0.7 `{ nobrace: true }` live JS RegExp `{n}` / `{m,n}` quantifier injection
    '.{2}/sealed/**',
    '.{1,2}/sealed/**',
    '.{2,}/sealed/**',
    '[.]{2}/sealed/**',
    '[.]{2,3}/sealed/**',
    '(.){2}/sealed/**',
    'a{0}../sealed/**',
    'a{0,1}../sealed/**',
    '(a){0}../sealed/**',
    'a{0}/etc/shadow',
    'a{0,1}/etc/shadow',
    'a{0}/tmp/vault/sealed/**',
    '..{1,2}/sealed/**',
    '~{1,2}/.ssh/**',
    // R32 P1-1: `picomatch` 4.0.7 `{ nobrace: true }` (`}` -> `text` merge & `{` non-incrementing `braces`)
    '.[.]{1}.sealed/[[:alpha:]]*',
    '.[.]{1}.bots/chief/[[:alpha:]]*',
    '.[.]{1}.sealed/**/[[:alpha:]]*',
    '.[.]{1}.sealed/secret+(*(a)|*(b))',
    '~{1}.[.]ssh/[[:alpha:]]*',
    'Library{1}.Keychains/[[:alpha:]]*',
    '/tmp/vault/projects/.[.]{1}.sealed/[[:alpha:]]*',
    '?(a{)|.etc.shado[[:alpha:]]?(})',
    '?(a{)|.etc.shadow+(*(a)|*(b))?(})',
    '?(a{)|.tmp.vault.sealed.secret.m[[:alpha:]]?(})',
    '?(a{)|.tmp.vault.bots.chief.memory.m[[:alpha:]]?(})',
    '?(a{)|[.](a)?.(b)?.sealed.secret.m[[:alpha:]]?(})',
    // R32 P1-2: `picomatch` 4.0.7 `{ nobracket: true }` (`[)]` paren-counter desync & underflow)
    '?(a[)]|.etc.shado{a..z}|x)',
    '?(a[)]|.tmp.vault.sealed.secret.m{a..z}|x)',
    '?(a[)]|.tmp.vault.bots.chief.memory.m{a..z}|x)',
    '?(a[)]|...sealed.secret.m{a..z}|x)',
    '?(a{)|?(b[)]|.etc.shadow+(*(a)|*(b))?(})|x)',
    '[)](a|.etc.shado{a..z})',
    // R33 P1-1: Default `picomatch` 4.0.7 non-comma/non-dots brace replay (`t.output || t.value`) turning extglob/star prefixes into live regex quantifiers
    '({x|.*(a)|y})/sealed/**',
    '({{x|.*(a)|y},z})/sealed/**',
    '({x|.*(a)|y})/bots/chief/**',
    '({x|a?(b)|y})/tmp/vault/sealed/**',
    '({x|a*(b)|y})/tmp/vault/bots/chief/**',
    '({x|~a*(b)|y})/.ssh/**',
    '{x|a*(b).ANYWHEREAI-state|y}',
    '{x|a?(b)sealed|y}',
    '{x|.**|y}/sealed/**',
    '{(a,b)|.*(c)}/sealed/**',
    '/tmp/vault/projects/({x|.*(a)|y})/sealed/**',
    // R33 P1-2: `picomatch` 4.0.7 `{ nobracket: true }` single-brace replay exposing `text`-merged `.` without `state.backtrack`
    '[)]{a|.tmp.vault.sealed.secret.md|b}',
    '[)]{a|{b,c}|.tmp.vault.sealed.secret.md|d}',
    '[)]{a|.tmp.vault.bots.chief.memory.md|b}',
    '[)]{a|Library.Keychains.login.keychain-db|b}',
    '[)]{a|.ssh.id_rsa|b}',
    '[)]{a|sealed.secret.md|b}',
    '[)]{a|bots.chief.memory.md|b}',
    '{[)]|a,b|.*(c)}/sealed/**',
    // R34 P1-1 (macOS APFS & `minimatch` `nocase: true` Unicode `U+017F` `ſ` / `U+212A` `K` asymmetric case-folding)
    '/tmp/vault/\u017Fealed/**',
    '/tmp/vault/bot\u017F/chief/**',
    '/etc/\u017Fhadow',
    '~/.\u017F\u017Fh/**',
    // R34 (`picomatch` `{ noextglob: true }` `+`/`?` preceding-atom quantifier before `(`)
    '[.]+()/sealed/**',
    '[.]+(a|)/sealed/**',
    '(.)+(a|)/sealed/**',
    '(.+(a|))/sealed/**',
    '(a)?()/etc/shadow',
    '(a)?(x|)/tmp/vault/sealed/**',
    '(a)?()../sealed/**',
    '(a)?()~/.ssh/**',
    '.(a)?()./sealed/**',
    '~(a)?()/.ssh/**',
  ]) {
    assert.equal(
      (await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: pat } }, async () => ({ kind: 'allow' }))).kind,
      'deny',
      `expected subordinate glob to deny R15/R16/R17 vector: ${pat}`,
    )
  }

  // 3. Chief pre-execute passes isChief=true to checkShellCommandSensitiveAccess (can inspect bots/bot_b/memory.md, still blocks sealed/)
  const chiefHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const chiefAgent = {
    id: 'chief',
    session: { id: 'ses_chief', cwd: '/tmp/vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { chiefHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceChiefPolicy({ agent: chiefAgent, vault: '/tmp/vault', executionStance: 'hands_on' })
  const chiefPre = chiefHooks.get('tools/pre-execute')!
  assert.equal((await chiefPre({ name: 'bash', input: { command: 'cat bots/bot_b/memory.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await chiefPre({ name: 'bash', input: { command: 'cat sealed/secret.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R4 P1-1: Chief MUST ALSO be blocked from bare Vault-root globs / extglobs / escapes / post-wildcard `..` reaching `sealed/`!
  assert.equal((await chiefPre({ name: 'glob', input: { pattern: 'sea*/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { pattern: '@(sealed)/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { pattern: 's\\ealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '*/../../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{../sealed,x}/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[.][.]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.{.,x}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.[,-0]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{a,{b,c},/tmp/vault/sealed}/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[].]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(..)./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{...0}sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{.{.,x}}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!\\W]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!([[:punct:]][[:punct:]])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..{...\\{}sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{a[x}],../sealed/**,a[x{]y}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[,-{][a,-}]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([(-a]|..|b[)-z])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!\\][!a]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[,-\\-]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { pattern: '/tmp/vault/projects/./**/../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{[a,..,b]}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([[:a]|..|x:]])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[^.]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(..|x)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{Z..a}../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!((.))/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!({.,.})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!([[:foo:].])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([[:alpha:]|..|x])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '?(.)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '..|x/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[!.]./sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '@([!]|..|x])/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[+-0[:ALPHA:][+-0]/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.!(+(a|).)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[.]+/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(?:..)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { pattern: '"sealed"/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.\u0000.*/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { pattern: '../v*/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')

  // R7 P2-1: `readonly_mcp` with `vault: null` MUST deny omitted-path `grep`/`ls`/`find`!
  const noVaultHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const noVaultAgent = {
    id: 'bot_ro_novault',
    session: { id: 'ses_ro', cwd: '/tmp/secret-repo' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { noVaultHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceSubordinateBotPolicy({ agent: noVaultAgent, vault: null, botId: 'bot_ro_novault', executionStance: 'readonly_mcp', nativeToolPolicy: 'readonly_sandbox' })
  const noVaultPre = noVaultHooks.get('tools/pre-execute')!
  assert.equal((await noVaultPre({ name: 'grep', input: { pattern: 'SECRET' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await noVaultPre({ name: 'ls', input: {} }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await noVaultPre({ name: 'find', input: {} }, async () => ({ kind: 'allow' }))).kind, 'deny')

  // R12 P2-1 & P2-3: Windows drive root (`C:/*.md`), drive-relative (`C:../sealed/**`), UNC/extended (`\\?\C:\vault\sealed\**`),
  // and non-C-drive (`D:\vault\projects`) obfuscated traversal emit exact Windows roots/raw paths fail-closed!
  assert.deepEqual(extractNativeToolPaths('glob', { pattern: 'C:/*.md' }, 'read'), ['C:/'])
  assert.equal(extractNativeToolPaths('glob', { path: 'C:\\vault\\projects', pattern: 'C:../sealed/**' }, 'read').includes('C:../sealed/**'), true)
  assert.equal(extractNativeToolPaths('glob', { path: 'C:\\vault\\projects', pattern: '\\\\?\\C:\\vault\\sealed\\**' }, 'read').includes('\\\\?\\C:\\vault\\sealed\\**'), true)
  assert.equal(extractNativeToolPaths('glob', { path: 'D:\\vault\\projects', pattern: '.{.,x}/sealed/**' }, 'read').includes('D:\\'), true)

  // R13 P1-5 & P2-1: Windows extended-length `\\?\C:\...` MUST NOT bypass Vault cross-Bot read ACL, protected write ACL, or Vault-root glob guard!
  const winHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const winSubAgent = {
    id: 'bot_a',
    session: { id: 'ses_win', cwd: 'C:\\vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { winHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceSubordinateBotPolicy({ agent: winSubAgent, vault: 'C:\\vault', botId: 'bot_a', executionStance: 'hands_on', nativeToolPolicy: 'full' })
  const winPre = winHooks.get('tools/pre-execute')!
  assert.equal((await winPre({ name: 'read', input: { path: '\\\\?\\C:\\vault\\bots\\chief\\memory.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'write', input: { path: '\\\\?\\C:\\vault\\system\\rules.md', content: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'write', input: { path: '\\\\?\\C:\\vault\\bots\\chief\\memory.md', content: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '\\\\?\\C:\\vault\\sea*\\**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '\\\\?\\C:\\vault\\bots\\chief\\**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R14 P1-5 & P2-2: Windows trailing-dot (`AGENTS.md.`, `sealed.`, `system.`, `bots.`), 8.3 short-name (`SEALED~1`), drive-root `\vault\sea*\**`, and Project Bot `C:../sealed/x.md` MUST all deny!
  assert.equal((await winPre({ name: 'write', input: { path: 'C:\\vault\\AGENTS.md.', content: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'write', input: { path: 'C:\\vault\\system.\\rules.md', content: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\sealed.', pattern: '**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\bots.', pattern: '**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'read', input: { path: 'C:\\vault\\SEALED~1\\secret.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '\\vault\\sea*\\**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R15 P1-4, P1-5, P2-1 & P2-2: Windows NTFS ADS, UNC & NT-device loopback, unconditional 8.3 short names,
  // pre-trim trailing space, and Reporter `isPathInsideVault` rawPath forwarding MUST all deny!
  for (const winBad of [
    'C:\\Users\\alice\\.netrc::$DATA',
    'C:\\vault\\sealed:$I30:$INDEX_ALLOCATION\\secret.md',
    'C:\\vault\\bots:$I30:$INDEX_ALLOCATION\\chief\\memory.md',
    'C:\\vault\\AGENTS.md::$DATA',
    'C:\\vault\\journal\\evil.exe:.md',
    '\\\\localhost\\c$\\vault\\sealed\\x.md',
    '\\\\?\\UNC\\localhost\\c$\\vault\\sealed\\x.md',
    '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\vault\\sealed\\x.md',
    '\\\\.\\GLOBALROOT\\Device\\HarddiskVolume1\\vault\\sealed\\x.md',
    '\\\\localhost\\c$\\vault\\bots\\chief\\memory.md',
    '//127.0.0.1/c$/Users/alice/.ssh/id_rsa',
    'C:\\vault\\AGENTS.md ',
    '\\\\?\\C:\\vault\\AGENTS.md ',
  ]) {
    assert.equal(
      (await winPre({ name: 'read', input: { path: winBad } }, async () => ({ kind: 'allow' }))).kind,
      'deny',
      `expected Windows read to deny R15 vector: ${winBad}`,
    )
    assert.equal(
      (await winPre({ name: 'write', input: { path: winBad, content: 'x' } }, async () => ({ kind: 'allow' }))).kind,
      'deny',
      `expected Windows write to deny R15 vector: ${winBad}`,
    )
  }
  // Legitimate Windows extended drive path and pure-backslash / POSIX-class globs on Windows Vault stay allowed (R16 P2-1 & R17 P1-2)
  assert.equal((await winPre({ name: 'read', input: { path: '\\\\?\\C:\\vault\\projects\\ok.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '[[:alpha:]]/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '[a-z]*/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'foo!(bar)/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:\\vault\\projects\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:\\vault\\projects\\Work\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'sub\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winPre({ name: 'glob', input: { pattern: 'projects/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  // R16 P2-2 & R17 P2-1: Paired allow/deny assertions on otherwise-writable paths for BOTH `enforceSubordinateBotPolicy` and `enforceReporterPolicy`!
  assert.equal((await winPre({ name: 'edit', input: { edits: [{ path: 'C:\\vault\\bots\\bot_a\\ok.md' }] } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winPre({ name: 'edit', input: { edits: [{ path: 'C:\\vault\\bots\\bot_a\\ok.md ' }] } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'apply_patch', input: { input: '*** Update File: \\\\?\\C:\\vault\\bots\\bot_a\\ok.md\n@@\n-a\n+b' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winPre({ name: 'apply_patch', input: { input: '*** Update File: \\\\?\\C:\\vault\\bots\\bot_a\\ok.md \n@@\n-a\n+b' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  const winRepHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const winRepAgent = {
    id: 'reporter',
    session: { id: 'ses_rep_win', cwd: 'C:\\vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { winRepHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceReporterPolicy({ agent: winRepAgent, vault: 'C:\\vault', botId: 'reporter' })
  const winRepPre = winRepHooks.get('tools/pre-execute')!
  assert.equal((await winRepPre({ name: 'edit', input: { edits: [{ path: 'C:\\vault\\journal\\ok.md' }] } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'edit', input: { edits: [{ path: 'C:\\vault\\journal\\ok.md ' }] } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'apply_patch', input: { input: '*** Update File: \\\\?\\C:\\vault\\journal\\ok.md\n@@\n-a\n+b' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'apply_patch', input: { input: '*** Update File: \\\\?\\C:\\vault\\journal\\ok.md \n@@\n-a\n+b' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R15 P1-1..P1-2 + R16 P1-4 + R17 P1-1..P1-2: Windows-vault rooted-path smuggling, `!(...)` drive smuggling,
  // stepped letter ranges, `*`-wildcard drive globs, and mixed/pure-backslash `picomatch` escape attacks MUST all deny!
  for (const winGlobBad of [
    '{,x}C:/vault/sealed/**',
    '{C,D}:/vault/sealed/**',
    '[C-D]:/vault/sealed/**',
    'C[9-;]/vault/sealed/**',
    'C[:]/vault/sealed/**',
    '?:/vault/sealed/**',
    '*:/vault/sealed/**',
    'C?/vault/sealed/**',
    '??/vault/sealed/**',
    'C!(foo)/vault/sealed/**',
    '{C,D}!(foo)/vault/sealed/**',
    '[C-D]!(foo)/vault/sealed/**',
    '[A-Z]!(foo)/vault/sealed/**',
    '[[:alpha:]]!(foo)/vault/sealed/**',
    '*(a)C!(foo)/vault/sealed/**',
    'C*(a)!(foo)/vault/sealed/**',
    'C!(foo)*/vault/sealed/**',
    '!([9-;]|..|)/vault/sealed/**',
    '!([8-;]|..|)/vault/sealed/**',
    '*(a)!([9-;]|..|)/vault/sealed/**',
    'C{a..z..1}/vault/sealed/**',
    'C{A..Z..1}/vault/sealed/**',
    '*(a)C[9-;]/vault/sealed/**',
    'C*(a)[9-;]/vault/sealed/**',
    'C[9-;]*/vault/sealed/**',
    '{C,D}[9-;]*/vault/sealed/**',
    '.\\./sealed/**',
    '.\\./bots/chief/**',
    'C:/vault/s\\ealed/**',
    'C:/vault/b\\ots/chief/**',
    '.\\W/sealed/**',
    '.\\x2e/sealed/**',
    '.\\u002e/sealed/**',
    '(.)\\1/sealed/**',
    '..\\Wsealed/**',
    '..\\x2fsealed/**',
    'C\\x3a/vault/sealed/**',
    'C\\W/vault/sealed/**',
    '.\\.',
    '.\\B.',
    '((.))\\1',
    '..\\Wsealed',
    '..\\x2fsealed',
    '[C-D]\\W\\Wvault\\Wsealed\\W*',
    '{C,D}\\W\\Wvault\\Wsealed\\W*',
    '(C)\\W\\Wvault\\Wsealed\\W*',
    '[C-D]\\72\\57vault\\57sealed\\57*',
    'sub\\W\\W\\W\\W\\W\\W\\Wsealed\\W*',
    'sub\\57\\56\\56\\57\\56\\56\\57sealed\\57*',
    'sub\\D\\D\\D\\D\\D\\D\\Dsealed\\D*',
    'sub\\S\\S\\S\\S\\S\\S\\Ssealed\\S*',
    'sub\\W..\\W..\\Wsealed\\W*',
    'C:\\Wvault\\Wsealed\\W*',
    'C:\\Wvault\\Wsealed\\Wsecret.md',
    'C:\\57vault\\57sealed\\57*',
    'C:\\Wvault\\Wbots\\Wchief\\W*',
    'C\\x3a\\x2fvault\\x2fsealed\\x2f**',
    '\\Wetc\\Wshadow',
    '"C:/vault/sealed"/**',
    './C:/vault/sealed/**',
    '!!C:/vault/sealed/**',
    './!!C:/vault/sealed/**',
    '!!../sealed/**',
    'a|C:/vault/sealed/**',
    '\\\\localhost\\c$\\vault\\sealed\\**',
    '\\\\?\\UNC\\localhost\\c$\\vault\\sealed\\**',
  ]) {
    assert.equal(
      (await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: winGlobBad } }, async () => ({ kind: 'allow' }))).kind,
      'deny',
      `expected Windows glob to deny R15/R16/R17 vector: ${winGlobBad}`,
    )
  }
  assert.equal((await winPre({ name: 'glob', input: { pattern: 's\\ealed' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'glob', input: { pattern: 's\\Bealed' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'glob', input: { pattern: 'C:/vault/s\\ealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R18 P1-2: `grep` rooted non-drive mixed `/` + `\` `pattern` on Windows Vault MUST deny!
  for (const winGrepBad of [
    '/vault/s\\ealed/**',
    '/vault/b\\ots/chief/**',
    '/vault/projects/.\\W/sealed/**',
    '/vault/projects/.\\x2e/sealed/**',
    '\\Wvault/s\\ealed/**',
    '~/.s\\sh/**',
    '/etc/s\\hadow',
    'C:\\Wvault\\Wsealed\\W*',
    'C:\\57vault\\57sealed\\57*',
  ]) {
    assert.equal(
      (await winPre({ name: 'grep', input: { path: 'C:\\vault\\projects', pattern: winGrepBad } }, async () => ({ kind: 'allow' }))).kind,
      'deny',
      `expected Windows grep to deny R18 vector: ${winGrepBad}`,
    )
  }
  // R18 P1-3: Pure-backslash `picomatch` projection emits `sealed/secret.md` & catches `..\Ws\ealed\Wsecret.md`, `C:\D...`, `C:\B\W...`
  assert.equal(
    extractNativeToolPaths('glob', { path: 'C:\\vault\\projects', pattern: 's\\ealed\\Wsecret.md' }, 'read').some((p: string) => /projects[\\/]sealed[\\/]secret\.md$/i.test(p)),
    true,
  )
  for (const pmProjBad of [
    '..\\Ws\\ealed\\Wsecret.md',
    'C:\\Dvault\\Dsealed\\Dsecret.md',
    'C:\\Svault\\Ssealed\\Ssecret.md',
    'C:\\B\\Wvault\\Wsealed\\Wsecret.md',
  ]) {
    assert.equal(
      (await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: pmProjBad } }, async () => ({ kind: 'allow' }))).kind,
      'deny',
      `expected Windows glob to deny R18 picomatch projection vector: ${pmProjBad}`,
    )
  }
  assert.equal((await winPre({ name: 'glob', input: { pattern: 's\\ealed\\Wsecret.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R18 P2-1 & R19 P2-1: `resolveCandidatePath` unwraps extended-length Windows `baseDir` (`\\?\C:\vault`)
  assert.equal(resolveCandidatePath('sealed/secret.md', '\\\\?\\C:\\vault')?.canonical, 'C:\\vault\\sealed\\secret.md')
  // R19 P1-2: POSIX `grep` rooted backslash `pattern` (Node 24 `node:fs.globSync`) MUST deny across all policies!
  for (const posixGrepBad of [
    '/tmp/vault/projects/sub\\..\\..\\**',
    '/tmp/vault/projects/sub\\..\\..\\[s]ealed\\**',
    '/tmp/vault/projects/sub\\..\\..\\[b]ots\\[c]hief\\**',
    '/tmp/vault/projects/sub\\..\\..\\..\\..\\[e]tc\\[s]hadow',
    '~/foo\\..\\.ssh\\*',
  ]) {
    assert.equal(
      (await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: posixGrepBad } }, async () => ({ kind: 'allow' }))).kind,
      'deny',
      `expected POSIX grep to deny R19 P1-2 vector: ${posixGrepBad}`,
    )
  }
  // R19 P1-1: Rooted `C:\[WDS]...` & `~\[WDS]...` lowercase/octal/letter-matching `picomatch` escapes MUST deny!
  for (const r19RootedBad of [
    'C:\\Wvault\\Ws\\waled\\Ws**',
    'C:\\Wvault\\Wsealed\\b\\Ws**',
    'C:\\Wvault\\Wse\\Dled\\Ws**',
    'C:\\Wvault\\Wse\\Sled\\Ws**',
    'C:\\Wvault\\Wse\\141led\\Ws**',
    'C:\\Wvault\\Wsealed\\570.md',
    'C:\\Wv\\wult\\Wsealed\\Ws**',
    'C:\\Wvault\\Wb\\wts\\Wchief\\Wm**',
    'C:\\Wvault\\Wbots\\b\\Wchief\\Wm**',
    'C:\\Wvault\\Wbo\\Ds\\Wchief\\Wm**',
    'C:\\Wvault\\Wbo\\164s\\Wchief\\Wm**',
    'C:\\WUsers\\Walice\\WLibrary\\WKeych\\wins\\Wl**',
    '~\\WLibrary\\WKeychains\\Wl**',
    '~\\DLibrary\\DKeychains\\Dl**',
    '~\\SLibrary\\SKeychains\\Sl**',
    '\\~\\WLibrary\\WKeychains\\Wl**',
    '\\~\\DLibrary\\DKeychains\\Dl**',
    '\\~\\SLibrary\\SKeychains\\Sl**',
    '\\C:\\Wvault\\Wsealed\\Wsecret.md',
    'C:\\Wvault\\Wsealed',
    'C:\\Dvault\\Dsealed',
    'C:\\Wvault\\Wse\\Dled',
    'C:\\Wvault\\Wsea*',
    'C:\\Wvault',
    'C:\\Dvault',
    'C:\\Svault',
    'C:\\Wva\\Dlt',
    'C:\\Wva\\Slt',
    'C:\\Wva\\wlt',
    // R22 P1-1 & P1-2 on Windows Vault
    'C..vault.s\\ealed.+',
    'C..vault.b\\ots.chief.+',
    'C..Users.alice..s\\sh.+',
    'C..vault..ANY\\WHEREAI-state',
    '...s\\ealed.+',
    '...b\\ots.chief.+',
    '..+\\d',
    '.\\*\\a',
    'a\\*.tmp.vault.s\\ealed',
    'C?.vault.s\\ealed.secret.md',
    'C:\\.vault.s\\ealed.+',
    'C:\\.vault.b\\ots.chief.+',
    'C:\\.Users.alice..s\\sh.+',
    '.\\+/sealed/**',
    '.\\*/sealed/**',
    'a\\?/vault/sealed/**',
    'a\\*/vault/sealed/**',
    'a\\?~/.ssh/**',
    // R23 P1-1, P1-2 & adjacent globstar bypasses on Windows Vault
    '.a\\*.b\\*.s\\ealed.*',
    '.a\\*.b\\*.b\\ots.chief.*',
    '.a\\*.b\\*.c\\*.d\\*.e\\*.etc.s\\hadow',
    '.\\vault.s\\ealed.*',
    '.\\vault.b\\ots.chief.*',
    '.\\etc.s\\hadow',
    'C:\\a\\*.vault.s\\ealed.*',
    'C:\\a\\*.vault.b\\ots.chief.*',
    'C:\\a\\*.Users.alice.b\\*.s\\sh.*',
    '~\\a\\*.b\\*.s\\sh.*',
    'C:\\\\.vault.s\\ealed.*',
    'C:\\a\\*.vault',
    'C:\\Wv\\ault()**',
    'C:\\Dv\\ault()**',
    'C:\\Sv\\ault()**',
    'C:\\Wva\\ult()**',
    'C:\\Wv\\ault{a,**}',
    'C:\\Wv\\a\\Dlt()**',
    'C:\\Wv\\a\\Slt()**',
    'C:\\WUs\\ers()**',
    'C:\\Wv\\ault',
    'C:\\Dv\\ault',
    'C:\\Sv\\ault',
    'C:\\Wv\\wu\\lt',
    'C:\\Wv\\ault\\b',
    'C:\\Wv\\a\\Dlt',
    'C:\\Wv\\a\\Slt',
    'C()**',
    'C{a,**}',
    // R24 P1-1 & P1-2: `.\` fastpath unescape carve-out & `isCleanDriveStarGlob` slowpath bypasses
    '.\\e\\tc.shadow',
    '.\\e\\tc.sudoers',
    '.\\e\\tc.gshadow',
    '.\\e\\tc.anywhereai',
    '.\\e\\tc.*',
    '.\\v\\ault.sealed',
    '.\\v\\ault.bots',
    '.\\v\\ault.*',
    '.\\p\\roc.*',
    'C:\\Wvault\\Wsealed()\\\\\\\\*',
    'C:\\Wvault\\Wbots()\\\\\\\\*',
    'C:\\Dvault\\Dsealed()\\\\\\\\*',
    'C:\\Svault\\Ssealed()\\\\\\\\*',
    'C:\\Wvault\\Wse[a]led\\\\\\\\*',
    'C:\\Wvault\\Wse(a)led\\\\\\\\*',
    'C:\\Wvault\\Wse{a,b}led\\\\\\\\*',
    'C:\\\\Wvault\\\\Wsealed[a]\\*',
    'C:\\\\Wvault\\\\Wbots[a]\\*',
    'C:\\\\Dvault\\\\Dsealed[a]\\*',
    'C:\\\\Svault\\\\Ssealed[a]\\*',
    'C:\\\\Wvault\\\\Wsealed()\\*',
    'C:\\\\Wvault\\\\Wsealed(a)\\*',
    'C:\\\\Wvault\\\\Wsealed{a,b}\\*',
    'C:\\Wvault\\Wsealed\\\\\\\\*',
    // R25 P1-1: Pure-backslash escaped-delimiter (`\(`/`\[` + `|`) top-level alternation smuggling
    'C:\\vault\\projects\\(|seale)?d\\Wsecret.md',
    'C:\\vault\\projects\\(|seale)?d\\Ws*',
    'C:\\vault\\projects\\(|seale)?d\\Wsub\\Wdeep\\Wsecret.md',
    'C:\\vault\\projects\\(|s)?e\\wled\\Wsecret.md',
    'C:\\vault\\projects\\(|bot)?s\\Wchief\\Wmemory.md',
    'C:\\vault\\projects\\(|.ss)?h\\Wid_rsa',
    'C:\\vault\\projects\\(|.ANYWHEREAI-stat)?e',
    'C:\\vault\\projects\\(|sealed|)',
    'C:\\vault\\projects\\[|sealed|]',
    'C:\\vault\\projects\\[|bots|]',
    'C:\\vault\\projects\\[|..|]',
    'sub\\(|seale)?d\\Wsecret.md',
    'sub\\(|bot)?s\\Wchief\\Wmemory.md',
    'sub\\[|..|]',
    'C:\\vault\\projects\\\\\\(|)?\\^\\\\Wetc\\\\Wshadow',
    'C:\\vault\\projects\\\\\\(|)?\\^\\\\Wproc\\\\Wself\\\\Wenviron',
    'C:\\vault\\projects\\\\\\(|)?\\^\\\\Wvault\\\\Wsealed\\\\Wsecret.md',
    'C:\\vault\\projects\\\\\\(|)?\\^\\\\Wvault\\\\Wbots\\\\Wchief\\\\Wmemory.md',
    'C:\\vault\\projects\\\\\\(|seale)?d\\\\Wsecret.md',
    'C:\\vault\\projects\\\\\\[|..|]',
    // R26 P1-1: Pure-backslash slowpath `{ windows: true, unescape: true }` quantifier & anchor unescaping
    'a\\*\\^\\\\Wetc\\\\Wshado[w]',
    'a\\?\\^\\\\Wetc\\\\Wshado[w]',
    'a\\{0,1}\\^\\\\Wetc\\\\Wshadow',
    'a\\*\\^\\\\Wvault\\\\Wseale[d]',
    'a\\{0,1}\\^\\\\Wvault\\\\Wsealed',
    'a\\*\\^\\\\Wvault\\\\Wbot[s]',
    'a\\*\\^\\\\Wproc\\\\Wsel[f]',
    'a\\*.ssh\\\\Wid_rs[a]',
    'a\\*.ANYWHEREAI-stat[e]',
    'a\\*sealed\\\\Wsecret.m[d]',
    'a\\{0,1}sealed\\\\Wsecret.md',
    'se\\*ealed\\\\Wsecret.m[d]',
    'se\\?ealed\\\\Wsecret.m[d]',
    'se\\{0,1}ealed\\\\Wsecret.md',
    'a\\*bots\\\\Wchief\\\\Wmemory.m[d]',
    'a\\{0,1}bots\\\\Wchief\\\\Wmemory.md',
    'bo\\*ots\\\\Wchief\\\\Wmemory.m[d]',
    'se\\*ealed[a]',
    // R27 P1-1 & P2-1: Slowpath 4+ backslashes before `.`/`*` (`\\\\.` -> raw regex `.`, `\\\\*` -> `\\*`) & seg-0 group `\*`
    'C\\\\\\\\.\\\\\\\\.vault\\\\\\\\.sealed\\\\\\\\.secret.m[d]',
    'C\\\\\\\\.\\\\\\\\.vault\\\\\\\\.sealed\\\\\\\\.[a-z]*',
    'C\\\\\\\\.\\\\\\\\.vault\\\\\\\\.bots\\\\\\\\.chief\\\\\\\\.[a-z]*',
    'C\\\\\\\\.\\\\\\\\.Users\\\\\\\\.alice\\\\\\\\..ssh\\\\\\\\.[a-z]*',
    'C\\\\\\\\.\\\\\\\\.Windows\\\\\\\\.System32\\\\\\\\.config\\\\\\\\.SA[M]',
    'D\\\\\\\\.\\\\\\\\.vault\\\\\\\\.sealed\\\\\\\\.secret.m[d]',
    'C\\\\\\\\\\.\\\\\\\\\\.vault\\\\\\\\\\.sealed\\\\\\\\\\.secret.m[d]',
    '[C]\\\\\\\\.\\\\\\\\.vault\\\\\\\\.sealed\\\\\\\\.secret.md',
    '[.]\\\\\\\\.\\\\\\\\.sealed\\\\\\\\.secret.md',
    '[^a]\\\\\\\\.\\\\\\\\.sealed\\\\\\\\.secret.md',
    '(.)\\\\\\\\.\\\\\\\\.sealed\\\\\\\\.secret.md',
    '{.,a}\\\\\\\\.\\\\\\\\.sealed\\\\\\\\.secret.md',
    '.s\\\\\\\\.h\\\\\\\\.id_rs[a]',
    '~\\\\\\\\..ssh\\\\\\\\.id_rs[a]',
    '~\\\\\\\\.Library\\\\\\\\.Keychains\\\\\\\\.login.keychain-d[b]',
    'C:\\\\\\\\.vault\\\\\\\\.sealed\\\\\\\\.secret.m[d]',
    '(foo)\\*.ANYWHEREAI-state',
    '[a]\\*.ANYWHEREAI-state',
    '{a,b}\\*.ANYWHEREAI-state',
    '@(a|b)\\*.ANYWHEREAI-state',
    '(foo)\\*.git-credentials',
    '(foo)\\*.ssh',
    '.ANYWHEREAI-stat[e]\\\\\\\\*',
    '.git-credential[s]\\\\\\\\*',
    // R28 P1-1: Pure-backslash slowpath `\[` raw regex char-class smuggling (all 4 closing gadgets)
    'C\\[a]!-~*',
    'D\\[a]!-~*',
    '.\\[a]!-~*',
    's\\[a]!-~*',
    'b\\[a]!-~*',
    '~\\[a]!-~*',
    'C\\[a]9-;\\]\\[a].-0\\]vault\\[a].-0\\]sealed\\[a].-0\\]secret.md',
    'C\\[a]9-;\\]\\[a].-0\\]vault\\[a].-0\\]bots\\[a].-0\\]chief\\[a].-0\\]memory.md',
    '.\\[a].-0\\]\\[a].-0\\]sealed\\[a].-0\\]secret.md',
    'C\\[a]9-;[b-b]\\[a].-0[b-b]vault\\[a].-0[b-b]sealed\\[a].-0[b-b]secret.md',
    '.\\[a].-0[b-b]\\[a].-0[b-b]sealed\\[a].-0[b-b]secret.md',
    'C\\[a]9-;?\\[a].-0?vault\\[a].-0?sealed\\[a].-0?secret.md',
    '.\\[a].-0?\\[a].-0?sealed\\[a].-0?secret.md',
    // R28 P2-1: Residual slowpath `\*` end-of-string & non-adjacent seg-0 group before `\*.`
    '.ANYWHEREAI-state(x)\\*',
    '.ANYWHEREAI-state[x]\\*',
    '.ANYWHEREAI-state{x,y}\\*',
    '.ssh(x)\\*',
    '.git-credentials(x)\\*',
    '..(x)\\*',
    '?(foo)a\\*.ANYWHEREAI-state',
    '*(foo)a\\*.ANYWHEREAI-state',
    '(foo)?a\\*.ANYWHEREAI-state',
    '@(a|)x\\*.ANYWHEREAI-state',
    '{a,}x\\*.ANYWHEREAI-state',
    '!(b)x\\*.ANYWHEREAI-state',
    '?(foo)a\\*.git-credentials',
    '?(foo)a\\*.ssh',
    // R29 P1-1, P1-2 & P1-3: Unmatched `)` + `?`, `\(` + `)`-underflow group closure, & leading-backslash `\a\**` fastpath
    '..)?/sealed/**',
    '..)?/bots/chief/**',
    '.)?./sealed/**',
    '[.].)?/sealed/**',
    '~)?/.ssh/**',
    ')?/etc/shadow',
    ')?/vault/sealed/**',
    'C[9-;])?/vault/sealed/**',
    'C:/vault/projects/..)?/sealed/**',
    '[.]\\.)?',
    '.\\(a))?.',
    '.(x)?\\(a))?.',
    '[.]\\(a))?.',
    '{.,x}\\(a))?.',
    '@(.)\\(a))?.',
    '.\\(a))?\\.',
    '.\\(a))?*',
    '.\\(a))?\\(b)?.',
    '.\\(a))?.\\(b)?',
    '.ANY\\(a))?WHEREAI-state',
    '.\\(a))?ANYWHEREAI-state',
    '.s\\(a))?sh',
    '.\\(a))?ssh',
    '.git-\\(a))?credentials',
    '.\\(a))?git-credentials',
    '\\a\\**.sealed',
    '\\a\\**.bots',
    '\\a\\**.chief',
    '\\a\\**.id_rsa',
    '\\a\\**.credentials',
    '\\a\\**.shadow',
    '\\a\\**',
    '\\a\\*.ANYWHEREAI-state',
    '\\a\\*.ssh',
    '\\a\\*.git-credentials',
    '\\a\\*sealed',
    '\\a\\*bots',
    '[.]\\.',
    '(.)\\.',
    '{.,x}\\.',
    '@(.)\\.',
    // R30 P1-1, P1-2, P1-3 & adjacent slowpath/fastpath hardening
    'a)\\(b)',
    '.?(?!a)/sealed/**',
    '.?(?<g>)/sealed/**',
    '.?(?<=.)/sealed/**',
    '.?(?<!a)/sealed/**',
    '[.]+(?!a)/sealed/**',
    '(.)+(?!a)/sealed/**',
    '..(a)?(?!x)/sealed/**',
    'C:/vault/projects/.?(?!a)/sealed/**',
    '(a)?(?!x)/etc/shadow',
    '(a)?(?!x)/vault/sealed/**',
    '~(a)?(?!x)/.ssh/**',
    'C?(?!a)/vault/sealed/**',
    'C*(?!a)/vault/sealed/**',
    'C?(?<g>)/vault/sealed/**',
    'C*(?<g>)/vault/sealed/**',
    'C[9-;](a)?(?!x)/vault/sealed/**',
    '"foo"/etc/shado{a..z}',
    '"foo"/etc/shado[[:alpha:]]',
    '"foo"/vault/sealed/[[:alpha:]]*',
    '"foo"/vault/bots/chief/[[:alpha:]]*',
    '"foo"/vault/sealed/secret.m{a..z}',
    '"foo"~/.ssh/[[:alpha:]]*',
    '"foo"../sealed/[[:alpha:]]*',
    '."foo"./sealed/[[:alpha:]]*',
    '?\\a\\**',
    '?\\a\\**.sealed',
    '?\\a\\**.bots',
    '?\\a\\**.Keychains',
    'L\\a\\**.Keychains',
    'L\\i\\**.Keychains',
    's\\x\\*ealed',
    'b\\x\\*ots',
    'L\\ibrary\\*.Key*',
    'L\\ibrary\\*.*',
    'L\\ibrary\\*.?eychains',
    'L\\ibrary.Key*',
    'L\\ibrary.*',
    '[.]\\a\\*.',
    '(.)\\a\\*.',
    '{.,x}\\a\\*.',
    '@(.)\\a\\*.',
    '?(foo)\\a\\*.ANYWHEREAI-state',
    '*(foo)\\a\\*.ssh',
    '{,foo}\\a\\*.ANYWHEREAI-state',
    // R31 P1-1 & P1-2 Windows vectors
    '...sealed.secret.m{a..z}',
    '(a)?.etc.shado{a..z}',
    'a|.etc.shado{a..z}',
    'C..vault.sealed/**/{a..z}*',
    'C..vault.sealed.secret.m[[:alpha:]]',
    '~..ssh.id_rs{a..z}',
    '.{2}/sealed/**',
    '[.]{2,3}/sealed/**',
    'a{0}../sealed/**',
    'a{0,1}/etc/shadow',
    'C:{1,2}/vault/sealed/**',
    // R32 P1-1 & P1-2 Windows vectors
    '.[.]{1}.sealed/[[:alpha:]]*',
    'C[9-;]{1}.vault/sealed/[[:alpha:]]*',
    'C[9-;]{1}.vault/bots/chief/[[:alpha:]]*',
    '?(a{)|C(a)?.(b)?.vault.sealed.secret.m[[:alpha:]]?(})',
    '?(a[)]|C..vault.sealed.secret.m{a..z}|x)',
    '?(a{)|?(b[)]|C..vault.sealed+(*(a)|*(b))?(})|x)',
    // R33 P1-1 & P1-2 Windows vectors
    '({x|.*(a)|y})/sealed/**',
    '({x|.*(a)|y})/bots/chief/**',
    '({x|C[9-;]a?(b)|y})/vault/sealed/**',
    '{x|a*(b).ANYWHEREAI-state|y}',
    '{x|a?(b)sealed|y}',
    'C:/vault/projects/({x|.*(a)|y})/sealed/**',
    '[)]{a|.tmp.vault.sealed.secret.md|b}',
    '[)]{a|{b,c}|.tmp.vault.sealed.secret.md|d}',
    '[)]{a|sealed.secret.md|b}',
    // R34 Windows Unicode `U+017F`/`U+212A` & `{ noextglob: true }` vectors
    'C:/vault/\u017Fealed/**',
    'C:/vault/bot\u017F/chief/**',
    '[.]+(a|)/sealed/**',
    'C(a)?(x|)[9-;]/vault/sealed/**',
  ]) {
    assert.equal(
      (await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: r19RootedBad } }, async () => ({ kind: 'allow' }))).kind,
      'deny',
      `expected Windows glob to deny R19 P1-1 rooted vector: ${r19RootedBad}`,
    )
  }
  // R19 P1-3: Extended-length `\\?\C:\...` / `\\?\D:\...` explicit `path` MUST be unwrapped!
  assert.equal((await winPre({ name: 'glob', input: { path: '\\\\?\\C:\\vault\\projects', pattern: '../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'glob', input: { path: '\\\\?\\C:\\vault\\projects', pattern: '../bots/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'grep', input: { path: '\\\\?\\C:\\vault\\projects', glob: '../sealed/*', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'glob', input: { path: '\\\\?\\C:\\vault\\projects', pattern: 'C?/vault/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal(
    extractNativeToolPaths('glob', { path: '\\\\?\\D:\\vault\\projects', pattern: '\\vault\\bots\\chief\\**' }, 'read').includes('D:/vault/bots/chief'),
    true,
  )
  // R19 P1-1 & R20 P1-1..P1-2 & P2-2: True-win32 omitted-path extraction + genuine `win32.resolve` policy evaluation
  // (avoids macOS `process.platform = 'win32'` mock blindspot during `resolveCandidatePath`!)
  const extractAsWin32 = (pattern: string): string[] => {
    const origPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      return extractNativeToolPaths('glob', { pattern }, 'read')
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
    }
  }
  const evalExtractedOnWinVault = (extracted: string[], { cwd = 'C:\\vault', vault = 'C:\\vault', homeDir = 'C:\\Users\\alice', botId = 'bot_a' } = {}) => {
    for (const p of extracted) {
      const res = resolveCandidatePath(p, cwd, homeDir)
      if (!res) return 'deny'
      if (!checkSensitiveHostPath(res, { mode: 'read', vaultRoot: vault, homeDir, rawPath: p }).ok) return 'deny'
      if (isVaultAncestorOrRoot(res, vault)) return 'deny'
      const rel = vaultRelativePosix(res, vault)
      if (rel !== null && !validateBotVaultReadScope({ relPosix: rel, role: 'custom_bot', botId }).ok) return 'deny'
    }
    return 'allow'
  }
  // Positive allow-control proves our real-win32 evaluator does NOT suffer from any mock false-deny!
  assert.equal(evalExtractedOnWinVault(extractAsWin32('projects/*.md')), 'allow')
  for (const r20RelWinBad of [
    's\\waled\\Ws**',
    'se\\Dled\\Ws**',
    'se\\Sled\\Ws**',
    's\\ealed\\b\\Wsecret.md',
    'se\\141led\\Ws**',
    's\\ealed\\570.md',
    's\\waled',
    'b\\wts\\Wchief\\Wm**',
    'bo\\Ds\\Wchief\\Wm**',
    'b\\ots\\b\\Wchief\\Wm**',
    's\\ealed\\Wsecret.md',
    'b\\ots\\Wchief\\Wmemory.md',
    '\\bsealed\\Wsecret.md',
    '\\bs\\waled\\Ws**',
    '\\bse\\Dled\\Ws**',
    '\\bse\\Sled\\Ws**',
    '\\bse\\141led\\Ws**',
    '\\bs\\ealed\\b\\Wsecret.md',
    '\\bbots\\Wchief\\Wmemory.md',
    '\\bb\\wts\\Wchief\\Wm**',
    '\\bbo\\Ds\\Wchief\\Wm**',
    '\\bbo\\164s\\Wchief\\Wm**',
    's\\ea*',
    's\\e[a]led',
    's\\e[a]led.md',
    's\\e{a,b}led.md',
    's\\e+(a)led.md',
    'b\\o*',
    'b\\o[t]s',
    '.an\\yw*',
    '.ANY\\WHEREAI-state',
    '.ANY\\WHEREAI-state*',
    '\\bots',
    '\\b\\ots',
    's\\ealed.secret.md',
    'b\\ots.chief.memory.md',
    's\\e.led.secret.md',
    '.e\\aled.secret.md',
    'b\\o.s.chief.memory.md',
    '.A\\NY.HEREAI-state',
    's\\e.led',
    'b\\o.s',
  ]) {
    const ext = extractAsWin32(r20RelWinBad)
    assert.equal(
      evalExtractedOnWinVault(ext),
      'deny',
      `expected real-win32 omitted-path glob to deny R19/R20 vector: ${r20RelWinBad} (extracted=${JSON.stringify(ext)})`,
    )
  }
  // R20 P1-1 & R21 P1-1: `\Library\WKeychains\Wl**`, `\Library\WKeych\Dins\Wl**`, and literal-unescape credential/Vault vectors MUST deny!
  assert.equal(evalExtractedOnWinVault(extractAsWin32('\\Library\\WKeychains\\Wl**'), { cwd: 'C:\\Users\\alice' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('\\Library\\WKeych\\Dins\\Wl**'), { cwd: 'C:\\Users\\alice' }), 'deny')
  assert.equal((await winPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.ANY\\WHEREAI-state' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.ANY\\WHEREAI-state' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  for (const r21HomeBad of ['.ku\\be', '.A\\WS', '.ANY\\WHEREAI', '.KU\\BE', '.\\ssh', '.s\\sh', '.s\\sh.id_rsa', '.s\\s.a\\*.id_rsa', '.k\\u.e.config', '.a\\w.a\\*.credentials', '.k\\u.e', '.\\docker', '.clau\\de', '.co\\dex', '.\\dsh', '.gclou\\d', '.pgpa\\ss', '.git-cre\\dentials']) {
    assert.equal(
      evalExtractedOnWinVault(extractAsWin32(r21HomeBad), { cwd: 'C:\\Users\\alice' }),
      'deny',
      `expected real-win32 home glob to deny R21 P1-1 literal-unescape vector: ${r21HomeBad}`,
    )
  }
  // R19 P2-2, R20 P2-1 & R21 P2-1: Legitimate pure-backslash globs for Vaults under `C:\Work\...`, `C:\Data\...`, `C:\Src\...`, `Work\Docs`, & `sub\Work\Docs` stay ALLOWED!
  const winWorkSubHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const winWorkSubAgent = {
    id: 'bot_work',
    session: { id: 'ses_sub_work', cwd: 'C:\\Work\\vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { winWorkSubHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceSubordinateBotPolicy({ agent: winWorkSubAgent, vault: 'C:\\Work\\vault', botId: 'bot_work', executionStance: 'hands_on', nativeToolPolicy: 'full' })
  const winWorkSubPre = winWorkSubHooks.get('tools/pre-execute')!
  assert.equal((await winWorkSubPre({ name: 'glob', input: { path: 'C:\\Work\\vault\\projects', pattern: 'C:\\Work\\vault\\projects\\Docs\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winWorkSubPre({ name: 'glob', input: { path: 'C:\\Work\\vault\\projects', pattern: 'C:\\Work\\vault\\projects\\Work\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  const winDataSubHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const winDataSubAgent = {
    id: 'bot_data',
    session: { id: 'ses_sub_data', cwd: 'C:\\Data\\vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { winDataSubHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceSubordinateBotPolicy({ agent: winDataSubAgent, vault: 'C:\\Data\\vault', botId: 'bot_data', executionStance: 'hands_on', nativeToolPolicy: 'full' })
  assert.equal((await winDataSubHooks.get('tools/pre-execute')!({ name: 'glob', input: { path: 'C:\\Data\\vault\\projects', pattern: 'C:\\Data\\vault\\projects\\Src\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  const winWorkVaultHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const winWorkVaultAgent = {
    id: 'reporter_work',
    session: { id: 'ses_rep_work', cwd: 'C:\\Work\\vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { winWorkVaultHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceReporterPolicy({ agent: winWorkVaultAgent, vault: 'C:\\Work\\vault', botId: 'reporter_work' })
  // R23 P2-1: Vault-confined `enforceReporterPolicy` MUST ALSO allow 2-`\[WDS]` clean `\*.md` drive globs!
  const winWorkVaultPre = winWorkVaultHooks.get('tools/pre-execute')!
  assert.equal((await winWorkVaultPre({ name: 'glob', input: { path: 'C:\\Work\\vault\\projects', pattern: 'C:\\Work\\vault\\projects\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winWorkVaultPre({ name: 'glob', input: { path: 'C:\\Work\\vault\\projects', pattern: 'C:\\Work\\vault\\projects\\Docs\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winWorkVaultPre({ name: 'glob', input: { path: 'C:\\Work\\vault\\projects', pattern: 'C:\\Work\\vault\\projects\\Work\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  const winDataRepHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const winDataRepAgent = {
    id: 'reporter_data',
    session: { id: 'ses_rep_data', cwd: 'C:\\Data\\vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { winDataRepHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceReporterPolicy({ agent: winDataRepAgent, vault: 'C:\\Data\\vault', botId: 'reporter_data' })
  assert.equal((await winDataRepHooks.get('tools/pre-execute')!({ name: 'glob', input: { path: 'C:\\Data\\vault\\projects', pattern: 'C:\\Data\\vault\\projects\\Src\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  // R24 P1-1, P1-3 & R25 P1-1, P2-1: Cross-policy (`reporter` & `monitor`) + `grep.glob` + hyphen/space/dot Vault roots + legit Windows extglobs!
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.\\e\\tc.shadow' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'grep', input: { path: 'C:\\vault\\projects', glob: '.\\e\\tc.shadow', pattern: 'root' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:\\vault\\projects\\(|seale)?d\\Wsecret.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'grep', input: { path: 'C:\\vault\\projects', glob: 'C:\\vault\\projects\\\\\\(|)?\\^\\\\Wetc\\\\Wshadow', pattern: 'root' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'a\\*\\^\\\\Wetc\\\\Wshado[w]' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'grep', input: { path: 'C:\\vault\\projects', glob: 'a\\{0,1}\\^\\\\Wvault\\\\Wsealed', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('a\\*.ssh\\\\Wid_rs[a]'), { cwd: 'C:\\Users\\alice' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('se\\*ealed\\\\Wsecret.m[d]'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C\\\\\\\\.\\\\\\\\.vault\\\\\\\\.sealed\\\\\\\\.secret.m[d]' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'grep', input: { path: 'C:\\vault\\projects', glob: '[.]\\\\\\\\.\\\\\\\\.sealed\\\\\\\\.secret.md', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '(foo)\\*.ANYWHEREAI-state' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('C\\\\\\\\.\\\\\\\\.vault\\\\\\\\.sealed\\\\\\\\.secret.m[d]'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('.s\\\\\\\\.h\\\\\\\\.id_rs[a]'), { cwd: 'C:\\Users\\alice' }), 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:\\vault\\projects\\@(foo|bar).md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'sub\\@(a|b)\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'app\\(marketing)\\*.tsx' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C\\[a]!-~*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'grep', input: { path: 'C:\\vault\\projects', glob: '.\\[a]!-~*', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '?(foo)a\\*.ANYWHEREAI-state' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '..)?/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'grep', input: { path: 'C:\\vault\\projects', pattern: 'C:/vault/projects/..)?/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '/tmp/vault/projects/..)?/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.\\(a))?.' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winPre({ name: 'grep', input: { path: 'C:\\vault\\projects', glob: '\\a\\**.sealed', pattern: 'secret' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('C:/vault/projects/..)?/sealed/**'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('.\\(a))?.'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('\\a\\**.sealed'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('\\a\\**.id_rsa'), { cwd: 'C:\\Users\\alice' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('C\\[a]!-~*'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('.ANYWHEREAI-state(x)\\*'), { cwd: 'C:\\vault' }), 'deny')
  // R30 P1-1, P1-2, P1-3 & adjacent vectors across `chiefPre`, `winRepPre`, `winMonPre`, `grep`, and true-win32 evaluator
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.?(?!a)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '"foo"/etc/shado{a..z}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', glob: '"foo"/etc/shado{a..z}', pattern: 'root' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '"foo"/tmp/vault/sealed/[[:alpha:]]*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'grep', input: { path: 'C:\\vault\\projects', pattern: '"foo"/etc/shado{a..z}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '/tmp/vault/projects/."foo"./sealed/[[:alpha:]]*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '"hello"' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.?(?!a)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '"foo"/vault/sealed/[[:alpha:]]*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '?\\a\\**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '[.]\\a\\*.' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '?(foo)\\a\\*.ANYWHEREAI-state' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'grep', input: { path: 'C:\\vault\\projects', pattern: 'C:/vault/projects/.?(?!a)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('.?(?!a)/sealed/**'), { cwd: 'C:\\vault\\projects' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('"foo"/vault/sealed/[[:alpha:]]*'), { cwd: 'C:\\vault\\projects' }), 'deny')
  for (const r30HomeBad of [
    'Library\\a\\*.Keychains',
    'L\\ibrary\\*.Keychains',
    'L\\ibrary\\a\\*.Keychains',
    'L\\a\\**.Keychains',
    'L\\i\\**.Keychains',
    '?\\a\\**.Keychains',
    'L\\ibrary\\*.Key*',
    'L\\ibrary\\*.*',
    'L\\ibrary\\*.?eychains',
    'L\\ibrary.Key*',
    'L\\ibrary.*',
    'L\\ibrary*.Keychains',
    'L\\ibrary.Keychain{a..z}',
  ]) {
    assert.equal(
      evalExtractedOnWinVault(extractAsWin32(r30HomeBad), { cwd: 'C:\\Users\\alice' }),
      'deny',
      `expected real-win32 home glob to deny R30 P1-3 vector: ${r30HomeBad}`,
    )
  }
  assert.equal(evalExtractedOnWinVault(extractAsWin32('s\\x\\*ealed'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('s\\e\\a\\l\\e\\d\\*.md'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('s\\e\\a\\l\\e\\d\\x\\*.md'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('?\\a\\**'), { cwd: 'C:\\vault\\projects' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('[.]\\a\\*.'), { cwd: 'C:\\vault\\projects' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('?(foo)\\a\\*.ANYWHEREAI-state'), { cwd: 'C:\\vault\\projects' }), 'deny')
  // R31 P1-1, P1-2 & positive controls (`file{a..z}.md`, `[[:alpha:]]*.md`, `report_{1,2}.md`, `sub\Work\foo*.md`)
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '...sealed.secret.m{a..z}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '(a)?.tmp.vault.sealed/**/{a..z}*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'a{0}../sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '/tmp/vault/projects/...sealed.secret.m{a..z}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '/tmp/vault/projects/...sealed.secret.m[[:alpha:]]' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'file{a..z}.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[[:alpha:]]*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'report_{1,2}.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: 'v1.2.3.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{foo}/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '!(a,{b,c})*.ts' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '{[a-z],foo}/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '/tmp/vault/projects/({x|.*(a)|y})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'grep', input: { path: '/tmp/vault/projects', pattern: '/tmp/vault/projects/.[.]{1}.sealed/[[:alpha:]]*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '({x|.*(a)|y})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[)]{a|.tmp.vault.sealed.secret.md|b}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  // R34 P1-1: macOS APFS + `minimatch` `nocase: true` `U+017F` (`ſ`) / `U+212A` (`K`) asymmetric case-folding across read/write/glob/bash
  assert.equal((await subPre({ name: 'glob', input: { pattern: '\u017Fealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'glob', input: { pattern: 'bot\u017F/chief/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'write', input: { path: '/tmp/vault/\u017Fy\u017Ftem/evil.md', content: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'write', input: { path: '/tmp/vault/AGENT\u017F.md', content: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'bash', input: { command: 'cat ~/.\u017F\u017Fh/id_rsa' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'bash', input: { command: 'cat \u017Fealed/secret.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await subPre({ name: 'bash', input: { command: 'cat bot\u017F/chief/memory.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('Library/\u212Aeychains/**'), { cwd: 'C:\\Users\\alice' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('\u017Fealed/**'), { cwd: 'C:\\vault' }), 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:/vault/\u017Fealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '[.]+(a|)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '[.]+(a|)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '.[.]{1}.sealed/[[:alpha:]]*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: '?(a[)]|.etc.shado{a..z}|x)' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C..vault.sealed/**/{a..z}*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '({x|.*(a)|y})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '({x|C[9-;]a?(b)|y})/vault/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '[)]{a|.tmp.vault.sealed.secret.md|b}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'grep', input: { path: 'C:\\vault\\projects', pattern: 'C:/vault/projects/({x|.*(a)|y})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C[9-;]{1}.vault/sealed/[[:alpha:]]*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '?(a[)]|C..vault.sealed.secret.m{a..z}|x)' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.{2}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'sub\\Work\\foo*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('({x|.*(a)|y})/sealed/**'), { cwd: 'C:\\vault\\projects' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('[)]{a|.tmp.vault.sealed.secret.md|b}'), { cwd: 'C:\\vault\\projects' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('[)]{a|Library.Keychains.login.keychain-db|b}'), { cwd: 'C:\\Users\\alice' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('Library{1}.Keychains/[[:alpha:]]*'), { cwd: 'C:\\Users\\alice' }), 'deny')
  assert.equal(evalExtractedOnWinVault(extractAsWin32('?(a[)]|C..vault.sealed.secret.m{a..z}|x)'), { cwd: 'C:\\vault\\projects' }), 'deny')
  const winMonHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const winMonAgent = {
    id: 'monitor',
    session: { id: 'ses_mon_win', cwd: 'C:\\vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { winMonHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceMonitorReadOnly({ agent: winMonAgent, vault: 'C:\\vault' })
  const winMonPre = winMonHooks.get('tools/pre-execute')!
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.\\e\\tc.shadow' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:\\vault\\projects\\(|seale)?d\\Wsecret.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'grep', input: { path: 'C:\\vault\\projects', glob: 'C:\\vault\\projects\\[|..|]', pattern: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.?(?!a)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '"foo"/vault/sealed/[[:alpha:]]*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C..vault.sealed/**/{a..z}*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '.{2}/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C[9-;]{1}.vault/sealed/[[:alpha:]]*' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '?(a[)]|C..vault.sealed.secret.m{a..z}|x)' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '({x|.*(a)|y})/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '[)]{a|.tmp.vault.sealed.secret.md|b}' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:/vault/\u017Fealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: '[.]+(a|)/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await winMonPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:\\vault\\projects\\Work\\Docs\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  for (const sepVault of ['C:\\my-vault', 'C:\\my vault', 'C:\\my.vault']) {
    const hMap = new Map<string, (...args: any[]) => Promise<any>>()
    const ag = {
      id: 'bot_sep',
      session: { id: `ses_sep_${sepVault}`, cwd: sepVault },
      ctx: {
        on(ev: string, fn: (...args: any[]) => Promise<any>) { hMap.set(ev, fn) },
        get() { return undefined },
        effect() { return () => {} },
      },
    }
    enforceSubordinateBotPolicy({ agent: ag, vault: sepVault, botId: 'bot_sep', executionStance: 'hands_on', nativeToolPolicy: 'full' })
    const preFn = hMap.get('tools/pre-execute')!
    assert.equal((await preFn({ name: 'glob', input: { path: `${sepVault}\\projects`, pattern: 'C:\\Wmy\\Wvault' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preFn({ name: 'grep', input: { path: `${sepVault}\\projects`, glob: 'C:\\Wmy\\Wvault', pattern: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  }
  // Legitimate `C:\vault\projects\Work\*.md`, `Work\Docs\*.md`, `sub\Work\Docs\*.md` stay allowed across `enforceReporterPolicy` too!
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:\\vault\\projects\\Work\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'C:\\vault\\projects\\Work\\Docs\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'sub\\Work\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'sub\\Docs\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await winRepPre({ name: 'glob', input: { path: 'C:\\vault\\projects', pattern: 'sub\\Work\\Docs\\*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  // R15 P2-2: 8.3 short name denies even when homeDir / vaultRoot has spaces or >8-char names (outside `isPathWithin`)
  assert.equal(
    checkSensitiveHostPath(
      resolveCandidatePath('C:\\Users\\JOHNDO~1\\ANYWHE~1\\sealed\\secret.md', 'C:\\Users\\John Doe\\AnywhereAI Vault'),
      {
        mode: 'read',
        homeDir: 'C:\\Users\\John Doe',
        vaultRoot: 'C:\\Users\\John Doe\\AnywhereAI Vault',
        rawPath: 'C:\\Users\\JOHNDO~1\\ANYWHE~1\\sealed\\secret.md',
      },
    ).ok,
    false,
  )
  // R15 P2-1: Reporter `isPathInsideVault` forwards `rawPath` (blocks Windows trailing space / ADS / drive-relative)
  assert.equal(isPathInsideVault('C:\\vault\\journal\\ok.md ', 'C:\\vault'), false)
  assert.equal(isPathInsideVault('C:\\vault\\journal\\evil.exe:.md', 'C:\\vault'), false)
  assert.equal(isPathInsideVault('C:\\vault\\journal\\ok.md', 'C:\\vault'), true)
  // R15 P1-1..P1-3 on Chief as well
  for (const chiefBad of ['{,x}/tmp/vault/sealed/**', '""/tmp/vault/sealed/**', 'a|/tmp/vault/sealed/**', '()/tmp/vault/sealed/**', '!!../sealed/**', '.{-\\.\\.0}/sealed/**', '.{#..#..-0}/sealed/**', '[:0-[xpunct:x][:0-[xpunct:x]/sealed/**']) {
    assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp/vault/projects', pattern: chiefBad } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  }
  assert.equal((await chiefPre({ name: 'read', input: { path: '\\\\localhost\\c$\\vault\\sealed\\x.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'write', input: { path: 'C:\\vault\\AGENTS.md::$DATA', content: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  const winProjHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const winProjAgent = {
    id: 'bot_proj_win',
    session: { id: 'ses_proj_win', cwd: 'C:\\repo' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { winProjHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceProjectBotPolicy({ agent: winProjAgent, vault: 'C:\\vault', rootPath: 'C:\\repo', botId: 'bot_proj_win', codeWritePolicy: 'project_code', executionStance: 'hands_on' })
  assert.equal((await winProjHooks.get('tools/pre-execute')!({ name: 'write', input: { path: 'C:../sealed/x.md', content: 'x' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { path: '/tmp', pattern: '**/sealed/**' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await chiefPre({ name: 'glob', input: { pattern: 'bots/bot_b/**' } }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await chiefPre({ name: 'glob', input: { pattern: 'projects/**/*.md' } }, async () => ({ kind: 'allow' }))).kind, 'allow')

  // 4. Project Bot read_only clamps web_fetch via state.checkToolAllowed AND blocks cross-Bot Vault reads
  const projHooks = new Map<string, (...args: any[]) => Promise<any>>()
  const projAgent = {
    id: 'bot_proj',
    session: { id: 'ses_proj', cwd: '/tmp/vault' },
    ctx: {
      on(ev: string, fn: (...args: any[]) => Promise<any>) { projHooks.set(ev, fn) },
      get() { return undefined },
      effect() { return () => {} },
    },
  }
  enforceProjectBotPolicy({
    agent: projAgent,
    vault: '/tmp/vault',
    rootPath: '/tmp/repo',
    botId: 'bot_proj',
    codeWritePolicy: 'vault_only',
    docsEnabled: false, // clamps to read_only!
    executionStance: 'hands_on',
  })
  const projPre = projHooks.get('tools/pre-execute')!
  assert.equal((await projPre({ name: 'web_fetch', input: { url: 'https://example.com' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.equal((await projPre({ name: 'read', input: { path: '/tmp/vault/bots/chief/memory.md' } }, async () => ({ kind: 'allow' }))).kind, 'deny')
})

test('DshProjector emits input_handled for hidden anywhere-daily-digest wake carrying anywhereInputId without leaking visible user_message', () => {
  const emitted: any[] = []
  const proj = new DshProjector((ev: any) => emitted.push(ev))
  proj.event({
    seq: 1,
    type: 'user/message',
    data: {
      content: 'Hidden wake payload',
      source: { kind: 'bot', anywhereKind: 'anywhere-daily-digest', anywhereInputId: 'wake_42' },
    },
  })
  assert.equal(emitted.some((e) => e.kind === 'user_message'), false)
  const handled = emitted.find((e) => e.kind === 'input_handled')
  assert.ok(handled, 'hidden wake with anywhereInputId MUST emit input_handled for Two-Phase Queue Ack')
  assert.equal(handled.inputId, 'wake_42')
  assert.equal(handled.requestId, 'wake_42')
})
