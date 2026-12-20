/**
 * Phase 2A (0.2.0) DeviceNode `bot.templates.v1` Handshake & Security Floor Enforcement Tests:
 *  - Verifies DeviceNode advertises `FEATURES.pluginsV1` and `FEATURES.botTemplatesV1` in `core.hello`.
 *  - Verifies `evaluateBotToolPermission` enforces `deny_all`, `readonly_sandbox`, `project_scoped`,
 *    and `scoped_mcp_only` independently of hardcoded `botKind`, while preserving authorized MCP servers (`anywhere`, `aa`).
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FEATURES } from '@anywhereai/protocol'
import {
  evaluateBotToolPermission,
  resolveBotWorkingDir,
  type BotToolPolicyOptions,
} from '../src/bot-executor-isolation.ts'

const here = dirname(fileURLToPath(import.meta.url))

function baseOpts(overrides: Partial<BotToolPolicyOptions> = {}): BotToolPolicyOptions {
  return {
    cwd: '/tmp/fake-project',
    botWorkspaceDir: '/tmp/fake-project',
    hostHomeDir: '/tmp/fake-home',
    executionStance: 'hands_on',
    botKind: 'custom',
    allowedMcpServerNames: ['anywhere', 'aa'],
    permissionMode: 'full',
    ...overrides,
  }
}

describe('Phase 2A DeviceNode bot.templates.v1 Capability & Native Tool Policy', () => {
  test('link/client.ts advertises plugins.v1 and bot.templates.v1 in core.hello features', () => {
    const clientSrc = readFileSync(resolve(here, '../src/link/client.ts'), 'utf8')
    assert.ok(clientSrc.includes('FEATURES.pluginsV1'), 'core.hello must advertise FEATURES.pluginsV1')
    assert.ok(clientSrc.includes('FEATURES.botTemplatesV1'), 'core.hello must advertise FEATURES.botTemplatesV1')
    assert.equal(FEATURES.botTemplatesV1, 'bot.templates.v1')
    assert.equal(FEATURES.pluginsV1, 'plugins.v1')
  })

  test('evaluateBotToolPermission enforces deny_all and scoped_mcp_only independently of botKind', () => {
    // Even if botKind is 'custom' and executionStance is 'hands_on', explicit nativeToolPolicy='deny_all' blocks all native tools!
    const denyOpts = baseOpts({ nativeToolPolicy: 'deny_all', executionStance: 'hands_on' })
    assert.equal(evaluateBotToolPermission('Bash', { command: 'ls' }, denyOpts).allowed, false)
    assert.equal(evaluateBotToolPermission('Read', { file_path: '/tmp/fake-project/a.txt' }, denyOpts).allowed, false)
    assert.equal(evaluateBotToolPermission('Edit', { file_path: '/tmp/fake-project/a.txt' }, denyOpts).allowed, false)
    assert.equal(evaluateBotToolPermission('mcp__anywhere__doc_read', {}, denyOpts).allowed, true)
    assert.equal(evaluateBotToolPermission('mcp__aa__aa_plugin_tools', {}, denyOpts).allowed, true)
    assert.equal(evaluateBotToolPermission('mcp__rogue__evil', {}, denyOpts).allowed, false)

    // `executionStance: 'scoped_mcp_only'` blocks all native tools while permitting authorized MCP tools
    const scopedMcpOpts = baseOpts({ executionStance: 'scoped_mcp_only' })
    assert.equal(evaluateBotToolPermission('Bash', { command: 'echo hi' }, scopedMcpOpts).allowed, false)
    assert.equal(evaluateBotToolPermission('Write', { file_path: '/tmp/fake-project/x.txt' }, scopedMcpOpts).allowed, false)
    assert.equal(evaluateBotToolPermission('mcp__aa__sources_list', {}, scopedMcpOpts).allowed, true)
  })

  test('evaluateBotToolPermission enforces readonly_sandbox and project_scoped boundaries', () => {
    // `readonly_sandbox` denies write/shell tools while permitting read-only native tools & authorized MCP
    const roOpts = baseOpts({ nativeToolPolicy: 'readonly_sandbox' })
    assert.equal(evaluateBotToolPermission('Bash', { command: 'rm -rf /tmp/x' }, roOpts).allowed, false)
    assert.equal(evaluateBotToolPermission('Write', { file_path: '/tmp/fake-project/a.txt' }, roOpts).allowed, false)
    assert.equal(evaluateBotToolPermission('Edit', { file_path: '/tmp/fake-project/a.txt' }, roOpts).allowed, false)
    assert.equal(evaluateBotToolPermission('Read', { file_path: '/tmp/fake-project/a.txt' }, roOpts).allowed, true)
    assert.equal(evaluateBotToolPermission('mcp__aa__aa_plugin_tools', {}, roOpts).allowed, true)

    // `project_scoped` allows edits inside `workspaceDir` but blocks writes outside `workspaceDir`
    const projOpts = baseOpts({ nativeToolPolicy: 'project_scoped' })
    assert.equal(evaluateBotToolPermission('Write', { file_path: '/tmp/fake-project/src/index.ts' }, projOpts).allowed, true)
    assert.equal(evaluateBotToolPermission('Write', { file_path: '/tmp/outside-dir/escape.txt' }, projOpts).allowed, false)

    // Regression: `project_scoped` MUST NOT bypass `permissionMode: 'read'`, `delegate_only`, or `scoped_mcp_only`!
    const projReadOnly = baseOpts({ nativeToolPolicy: 'project_scoped', permissionMode: 'read' })
    assert.equal(evaluateBotToolPermission('Write', { file_path: '/tmp/fake-project/src/index.ts' }, projReadOnly).allowed, false)
    assert.equal(evaluateBotToolPermission('Bash', { command: 'rm -rf src' }, projReadOnly).allowed, false)
    assert.equal(evaluateBotToolPermission('Read', { file_path: '/tmp/fake-project/src/index.ts' }, projReadOnly).allowed, true)

    const projDelegateOnly = baseOpts({ nativeToolPolicy: 'project_scoped', executionStance: 'delegate_only' })
    assert.equal(evaluateBotToolPermission('Write', { file_path: '/tmp/fake-project/src/index.ts' }, projDelegateOnly).allowed, false)
    assert.equal(evaluateBotToolPermission('Bash', { command: 'ls' }, projDelegateOnly).allowed, false)

    const projScopedMcp = baseOpts({ nativeToolPolicy: 'project_scoped', executionStance: 'scoped_mcp_only' })
    assert.equal(evaluateBotToolPermission('Write', { file_path: '/tmp/fake-project/src/index.ts' }, projScopedMcp).allowed, false)
    assert.equal(evaluateBotToolPermission('mcp__aa__git_status', {}, projScopedMcp).allowed, true)

    // Regression: headless `project_scoped` worker blocks interactive ask & web tools
    const headlessProj = baseOpts({ nativeToolPolicy: 'project_scoped', headless: true })
    assert.equal(evaluateBotToolPermission('AskUserQuestion', {}, headlessProj).allowed, false)
    assert.equal(evaluateBotToolPermission('WebFetch', { url: 'https://example.com' }, headlessProj).allowed, false)
  })

  test('resolveBotWorkingDir pins deny_all/readonly_sandbox and codex adapter enforces nativeToolPolicy & headless', () => {
    const pinnedDeny = resolveBotWorkingDir(
      { workspaceDir: '/tmp/bot-ws', hostHomeDir: '/tmp/fake-home', nativeToolPolicy: 'deny_all' },
      '/tmp',
    )
    assert.equal(pinnedDeny, '/tmp/bot-ws')

    const pinnedRo = resolveBotWorkingDir(
      { workspaceDir: '/tmp/bot-ws', hostHomeDir: '/tmp/fake-home', nativeToolPolicy: 'readonly_sandbox' },
      '/tmp',
    )
    assert.equal(pinnedRo, '/tmp/bot-ws')

    // Verify Codex adapter wires `nativeToolPolicy` and `headless` into `evaluateBotToolPermission` and `botSandbox`
    const codexSrc = readFileSync(resolve(here, '../src/adapters/codex.ts'), 'utf8')
    assert.ok(codexSrc.includes('activeBotRt.nativeToolPolicy'), 'codex.ts must pass nativeToolPolicy to evaluateBotToolPermission')
    assert.ok(codexSrc.includes('activeBotRt.headless'), 'codex.ts must pass headless to evaluateBotToolPermission')
    assert.ok(codexSrc.includes("opts.botRuntime?.nativeToolPolicy === 'deny_all'"), 'codex.ts must clamp sandbox to read-only for deny_all/readonly_sandbox')
  })
})
