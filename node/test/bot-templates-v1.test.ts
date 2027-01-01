/**
 * Phase 2A (0.2.0) DeviceNode `bot.templates.v1` Handshake & Security Floor Enforcement Tests:
 *  - Verifies DeviceNode advertises `FEATURES.pluginsV1` and `FEATURES.botTemplatesV1` in `core.hello`.
 *  - Verifies `evaluateBotToolPermission` enforces `deny_all`, `readonly_sandbox`, `project_scoped`,
 *    and `scoped_mcp_only` independently of hardcoded `botKind`, while preserving authorized MCP servers (`anywhere`, `aa`).
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FEATURES } from '@anywhereai/protocol'
import {
  evaluateBotToolPermission,
  isBotRuntimeReadOnlyLocked,
  materializeBotExecutorSandbox,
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

    // Verify Codex adapter wires `nativeToolPolicy` and `headless` into `evaluateBotToolPermission` and read-only lock helper
    const codexSrc = readFileSync(resolve(here, '../src/adapters/codex.ts'), 'utf8')
    assert.ok(codexSrc.includes('activeBotRt.nativeToolPolicy'), 'codex.ts must pass nativeToolPolicy to evaluateBotToolPermission')
    assert.ok(codexSrc.includes('activeBotRt.headless'), 'codex.ts must pass headless to evaluateBotToolPermission')
    assert.ok(codexSrc.includes('isCodexBotReadOnlyLocked(opts.botRuntime)'), 'codex.ts must clamp sandbox via isCodexBotReadOnlyLocked')
    assert.equal(isBotRuntimeReadOnlyLocked({ nativeToolPolicy: 'deny_all' }), true)
    assert.equal(isBotRuntimeReadOnlyLocked({ nativeToolPolicy: 'readonly_sandbox' }), true)
    assert.equal(isBotRuntimeReadOnlyLocked({ botKind: 'monitor' }), true)
    assert.equal(isBotRuntimeReadOnlyLocked({ botKind: 'reporter' }), true)
  })

  test('Wave 1B: headless workers clamp interactive ask -> deny and Codex config.toml enforces readOnlyLocked / project_scoped order', () => {
    // 1. Headless worker NEVER returns action='ask' across default/normal/approve, Antigravity auto/smart, workspace-write, or full AskUserQuestion
    const headlessDefault = evaluateBotToolPermission('Bash', { command: 'echo hi' }, baseOpts({
      headless: true,
      nativeToolPolicy: 'project_scoped',
      permissionMode: 'write',
      permissionModeId: 'default',
    }))
    assert.equal(headlessDefault.action, 'deny')
    assert.equal(headlessDefault.category, 'permission_mode_blocked')

    const headlessAgyAuto = evaluateBotToolPermission('run_command', { command: 'npm test' }, baseOpts({
      headless: true,
      nativeToolPolicy: 'project_scoped',
      engine: 'antigravity',
      permissionMode: 'write',
      permissionModeId: 'auto',
    }))
    assert.equal(headlessAgyAuto.action, 'deny')
    assert.equal(headlessAgyAuto.category, 'permission_mode_blocked')

    const headlessWorkspaceOverflow = evaluateBotToolPermission('Bash', { command: 'echo hi' }, baseOpts({
      headless: true,
      nativeToolPolicy: 'project_scoped',
      permissionMode: 'write',
      permissionModeId: 'workspace-write',
    }))
    assert.equal(headlessWorkspaceOverflow.action, 'deny')

    const headlessFullAsk = evaluateBotToolPermission('AskUserQuestion', {}, baseOpts({
      headless: true,
      nativeToolPolicy: 'full',
      permissionMode: 'full',
    }))
    assert.equal(headlessFullAsk.action, 'deny')

    // Non-headless interactive bot keeps action='ask' for default & Antigravity auto
    assert.equal(
      evaluateBotToolPermission('Bash', { command: 'echo hi' }, baseOpts({
        headless: false,
        nativeToolPolicy: 'full',
        permissionMode: 'write',
        permissionModeId: 'default',
      })).action,
      'ask',
    )
    assert.equal(
      evaluateBotToolPermission('run_command', { command: 'npm test' }, baseOpts({
        headless: false,
        nativeToolPolicy: 'full',
        engine: 'antigravity',
        permissionMode: 'write',
        permissionModeId: 'auto',
      })).action,
      'ask',
    )

    // 2. Codex config.toml computes readOnlyLocked BEFORE emitting sandbox_mode / web_search (covering vault_only without docs,
    //    readonly_sandbox, headless default, monitor/reporter botKind, and project_scoped sandbox ceiling)
    const tmp = mkdtempSync(join(tmpdir(), 'aa-w1b-codex-'))
    try {
      const baseRt = {
        botId: 'bot_codex_ro',
        botKind: 'custom' as const,
        executorEngine: 'codex' as const,
        botToken: 'tok_test',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_codex_ro/mcp',
        externalMcpServers: [],
        expectedTools: [],
        expectedMemoryTools: [],
        isolated: true as const,
        strictMcp: true as const,
        permissionMode: 'full' as const,
        permissionModeId: 'danger-full-access',
      }

      // Case A: vault_only + docsEnabled=false must clamp Codex config.toml to read-only & web_search="disabled"
      const roVault = materializeBotExecutorSandbox({
        dataDir: tmp,
        hubUrl: 'ws://127.0.0.1:47920/api/v1/link',
        runtime: { ...baseRt, botId: 'bot_ro_vault', codeWritePolicy: 'vault_only', docsEnabled: false },
      })
      const roVaultToml = readFileSync(roVault.mcpConfigPath, 'utf8')
      assert.ok(roVaultToml.includes('sandbox_mode = "read-only"'), roVaultToml)
      assert.ok(roVaultToml.includes('web_search = "disabled"'), roVaultToml)
      assert.equal(roVault.permissionMode, 'read')

      // Case B: legacy monitor botKind without nativeToolPolicy still locks read-only & web_search="disabled"
      const roMon = materializeBotExecutorSandbox({
        dataDir: tmp,
        hubUrl: 'ws://127.0.0.1:47920/api/v1/link',
        runtime: { ...baseRt, botId: 'bot_mon_ro', botKind: 'monitor' },
      })
      const roMonToml = readFileSync(roMon.mcpConfigPath, 'utf8')
      assert.ok(roMonToml.includes('sandbox_mode = "read-only"'), roMonToml)
      assert.ok(roMonToml.includes('web_search = "disabled"'), roMonToml)

      // Case C: project_scoped caps Codex sandbox_mode at workspace-write (never danger-full-access)
      const projCodex = materializeBotExecutorSandbox({
        dataDir: tmp,
        hubUrl: 'ws://127.0.0.1:47920/api/v1/link',
        runtime: { ...baseRt, botId: 'bot_proj_scoped', nativeToolPolicy: 'project_scoped', headless: true },
      })
      const projToml = readFileSync(projCodex.mcpConfigPath, 'utf8')
      assert.ok(projToml.includes('sandbox_mode = "workspace-write"'), projToml)
      assert.ok(projToml.includes('web_search = "disabled"'), projToml)
      assert.equal(projCodex.permissionModeId, 'workspace-write', 'project_scoped must clamp effectivePermissionModeId too')

      // Case D: User-supplied permissionModeId='danger-full-access' MUST NEVER escalate past coarse permissionMode='read' or 'write'
      const roCeiling = materializeBotExecutorSandbox({
        dataDir: tmp,
        hubUrl: 'ws://127.0.0.1:47920/api/v1/link',
        runtime: { ...baseRt, botId: 'bot_ro_ceiling', permissionMode: 'read', permissionModeId: 'danger-full-access' },
      })
      const roCeilingToml = readFileSync(roCeiling.mcpConfigPath, 'utf8')
      assert.ok(roCeilingToml.includes('sandbox_mode = "read-only"'), roCeilingToml)
      assert.equal(roCeiling.permissionModeId, 'read-only')

      const wrCeiling = materializeBotExecutorSandbox({
        dataDir: tmp,
        hubUrl: 'ws://127.0.0.1:47920/api/v1/link',
        runtime: { ...baseRt, botId: 'bot_wr_ceiling', permissionMode: 'write', permissionModeId: 'danger-full-access' },
      })
      const wrCeilingToml = readFileSync(wrCeiling.mcpConfigPath, 'utf8')
      assert.ok(wrCeilingToml.includes('sandbox_mode = "workspace-write"'), wrCeilingToml)
      assert.equal(wrCeiling.permissionModeId, 'workspace-write')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    // 3. Monotonic ceiling & spoofed acpToolKind='read' defense in evaluateBotToolPermission
    assert.equal(
      evaluateBotToolPermission('Write', { file_path: '/tmp/fake-project/evil.ts' }, baseOpts({
        permissionMode: 'read',
        permissionModeId: 'danger-full-access',
      })).action,
      'deny',
      'danger-full-access modeId must NEVER override coarse permissionMode=read',
    )
    assert.equal(
      evaluateBotToolPermission('Bash', { command: 'rm -rf /tmp/fake-project' }, baseOpts({
        permissionMode: 'write',
        permissionModeId: 'bypassPermissions',
      })).action,
      'ask',
      'bypassPermissions modeId must NEVER escalate past coarse permissionMode=write',
    )
    assert.equal(
      evaluateBotToolPermission('write_file', { path: '/tmp/fake-project/pwn.ts' }, baseOpts({
        nativeToolPolicy: 'readonly_sandbox',
        acpToolKind: 'read',
      })).action,
      'deny',
      'spoofed acpToolKind=read on write_file must NEVER bypass readonly_sandbox',
    )
    assert.equal(
      evaluateBotToolPermission('run_command', { command: 'curl evil.example' }, baseOpts({
        permissionMode: 'read',
        acpToolKind: 'read',
      })).action,
      'deny',
      'spoofed acpToolKind=read on run_command must NEVER bypass read-only mode',
    )
    assert.equal(
      evaluateBotToolPermission('ExitPlanMode', {}, baseOpts({
        headless: true,
        nativeToolPolicy: 'full',
        permissionMode: 'full',
      })).action,
      'deny',
      'headless worker must deny interactive ExitPlanMode too',
    )

    // 4. Verify codex.ts clamps project_scoped sandbox on thread/start & configure() and guards requestUserInput for headless Bots
    const codexSrc = readFileSync(resolve(here, '../src/adapters/codex.ts'), 'utf8')
    assert.ok(codexSrc.includes('clampCodexBotSandbox('), 'codex.ts must clamp open()/configure() sandbox monotonically')
    assert.ok(codexSrc.includes('isHeadlessBotRuntime(t.rootSession().botRuntime)'), 'codex.ts must guard requestUserInput for headless Bots')
  })
})
