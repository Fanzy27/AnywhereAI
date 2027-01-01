/**
 * End-to-end multi-version CLI integration tests across:
 *  - DeviceNode: core.hello 200-char sanitized version + compatStatus/compatWarning,
 *    onCapabilitiesChanged syncing late adapter.version(), node.agent.recheck({ force: true })
 *    refreshing an already-ready agent after an in-place upgrade, and versionRules[].loginHint
 *    not being shadowed by static AgentEntry.loginHint.
 *  - agent-host-scanner.ts: structured profile overrides applied to built-in `claude`/`codex` scan + compatStatus.
 *  - SshTransport: REMOTE_PATH_PREAMBLE preserves user PATH ahead of fallbacks, sorts .nvm semver descending,
 *    and probeHost never pollutes version on non-zero exit while honoring versionArgs and compatStatus.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentDeclSchema, AgentScanResultSchema, ProtocolError, type CliDiagnostic } from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import { buildDynamicCliAgent, clampScannedDeviceAgent, scanHostCliAgents } from '../src/agent-host-scanner.ts'
import { SshTransport, buildRemoteShellCommand, buildRemoteTerminalCommand, wrapPosixScriptForAnyRemoteShell } from '../src/remote/ssh-transport.ts'
import { CliDiagnosticsCollector, redactDiagnosticText } from '../src/adapters/cli-specs.ts'
import { SshRelayManager } from '../src/remote/ssh-relay-manager.ts'
import { clearCliVersionCaches } from '../src/adapters/cli-version.ts'
import { resolveStructuredProfile, type AgentProfileConfig } from '../src/adapters/agent-profiles.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import { createRegisteredAdapter, scanInstalledAcpAgents, wrapStructuredAdapterWithProfile } from '../src/adapters/registry.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import type { AgentAdapter, CliCompatibilityInfo, RemoteSpawnTransport } from '../src/adapters/types.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

test('DeviceNode propagates sanitized version + compatStatus, syncs late adapter.version(), honors recheck force, and never shadows dynamic loginHint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-node-mv-'))
  const hub = await FakeHub.start()
  try {
    let curVersion = `1.5.10 ${'x'.repeat(250)}`
    let curCompat: CliCompatibilityInfo = {
      status: 'outdated',
      installedVersion: '1.5.10',
      minimumVersion: '1.5.5',
      warning: 'Antigravity CLI 1.5.10 is older than recommended version 1.5.15',
    }
    let curHint = 'Run old-login-cmd'
    let refreshedCount = 0
    const listeners = new Set<() => void>()

    const fakeAdapter: AgentAdapter = {
      kind: 'acp:antigravity',
      async detect() {
        return {
          found: true,
          version: curVersion, // exceeds 200 chars initially -> must be sanitized cleanly
          signedIn: 'yes',
          compatStatus: curCompat.status,
          minimumVersion: curCompat.minimumVersion,
          compatWarning: curCompat.warning,
        }
      },
      async listModels() { return [{ id: 'm1', name: 'M1' }] },
      capabilities() {
        return {
          fork: 'native',
          ask: ['fork'],
          steer: false,
          queue: { supported: true, durable: false },
          withdraw: true,
          discover: false,
        }
      },
      version() { return curVersion },
      compatibility() { return curCompat },
      async refreshVersion() {
        refreshedCount++
        curVersion = '1.6.2'
        curCompat = { status: 'supported', installedVersion: '1.6.2', minimumVersion: '1.5.5' }
        curHint = 'Run agy acp --login'
      },
      metadata() {
        return { loginHint: curHint }
      },
      onCapabilitiesChanged(cb) {
        listeners.add(cb)
        return () => { listeners.delete(cb) }
      },
      async open() { throw new Error('unused') },
      async dispose() {},
    }

    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'test-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ id: 'antigravity', name: 'Antigravity', adapter: fakeAdapter, loginHint: 'STATIC SHADOW HINT' }],
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-mv-1')
    await node.link.pair('pair-mv-1')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      const initAgents = ((hub.hellos.at(-1) as { node?: { agents?: Array<{ id: string; engine: { version?: string; compatStatus?: string; minimumVersion?: string; compatWarning?: string }; loginHint?: string }> } })?.node?.agents ?? [])
      const firstAgent = initAgents.find((a) => a.id === 'antigravity')!
      assert.ok(firstAgent)
      assert.equal(firstAgent.engine.version?.length, 100)
      assert.equal(firstAgent.engine.compatStatus, 'outdated')
      assert.equal(firstAgent.engine.minimumVersion, '1.5.5')
      assert.match(firstAgent.engine.compatWarning ?? '', /1\.5\.15/)
      // Dynamic adapter.metadata().loginHint must beat static AgentEntry.loginHint!
      assert.equal(firstAgent.loginHint, 'Run old-login-cmd')

      // Late capability change pushes updated version & compatStatus to Hub
      curVersion = '1.5.28'
      curCompat = { status: 'supported', installedVersion: '1.5.28', minimumVersion: '1.5.5' }
      curHint = 'Run v28-login'
      for (const cb of listeners) cb()
      await waitFor(
        () => hub.updates.some((u) => ((u as { agents?: Array<{ id: string; engine?: { version?: string } }> }).agents ?? []).some((a) => a.id === 'antigravity' && a.engine?.version === '1.5.28')),
        5_000,
        'node.update with late version 1.5.28',
      )
      const lastUpdateAgents = (hub.updates.at(-1) as { agents?: Array<{ id: string; engine: { version?: string; compatStatus?: string; compatWarning?: string }; loginHint?: string }> }).agents ?? []
      const updated = lastUpdateAgents.find((a) => a.id === 'antigravity')!
      assert.equal(updated.engine.compatStatus, 'supported')
      assert.equal(updated.engine.compatWarning, undefined)
      assert.equal(updated.loginHint, 'Run v28-login')

      // Force recheck refreshes an already-`ready` agent via refreshVersion() + detect()
      const recheck = await node.recheckAgents({ force: true })
      assert.equal(refreshedCount, 1)
      assert.equal(recheck.changed, true)
      const afterRecheck = recheck.agents.find((a) => a.id === 'antigravity')!
      assert.ok(afterRecheck.engine.version?.startsWith('1.6.2'))
      assert.equal(afterRecheck.loginHint, 'Run agy acp --login')
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scanHostCliAgents applies agent-profiles overrides to built-in claude/codex and surfaces compatStatus', async () => {
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-scan-'))
  try {
    const binDir = join(dir, 'bin')
    mkdirSync(binDir)
    const oldCodex = join(binDir, 'codex-old')
    writeFileSync(oldCodex, '#!/bin/sh\necho "codex-cli 0.130.0"\n')
    chmodSync(oldCodex, 0o755)
    const claudeBin = join(binDir, 'claude')
    writeFileSync(claudeBin, '#!/bin/sh\necho "2.1.141 (Claude Code)"\n')
    chmodSync(claudeBin, 0o755)

    const scanned = await scanHostCliAgents({
      homeDir: dir,
      searchPath: binDir,
      extraSearchDirs: [binDir],
      skipShellRefresh: true,
      includeMissing: false,
      profiles: [
        {
          id: 'codex',
          name: 'Codex Custom',
          command: oldCodex,
          versionRules: [{ whenVersion: '<0.136.0', loginHint: 'Upgrade old codex first' }],
        },
      ],
    })

    const codexCard = scanned.find((a) => a.id === 'codex')
    assert.ok(codexCard)
    assert.equal(codexCard.name, 'Codex Custom')
    assert.equal(codexCard.version, '0.130.0')
    assert.equal(codexCard.compatStatus, 'too_old')
    assert.equal(codexCard.minimumVersion, '0.136.0')
    assert.equal(codexCard.loginHint, 'Upgrade old codex first')

    const claudeCard = scanned.find((a) => a.id === 'claude')
    assert.ok(claudeCard)
    assert.equal(claudeCard.version, '2.1.141')
    assert.equal(claudeCard.compatStatus, 'supported')
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SshTransport preserves user PATH ahead of fallbacks, sorts .nvm semver descending, and probeHost ignores non-zero version stderr', async () => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'aa-ssh-mv-'))
  try {
    // 1. Check REMOTE_PATH_PREAMBLE puts existing $PATH ahead of fallback dirs and sorts .nvm descending
    const cmd = buildRemoteShellCommand({ command: 'codex', args: ['--version'] })
    assert.ok(cmd.includes('export PATH="$PATH:'), 'existing $PATH must precede fallback dirs')
    assert.ok(cmd.includes('sort -t. -k1,1nr -k2,2nr -k3,3nr'), '.nvm versions must sort descending by semver')
    assert.ok(!cmd.includes('for _aa_v in $('), 'must not use unquoted word-splitting/globbing for loop')

    // buildRemoteTerminalCommand must also include .nvm PATH preamble
    const termCmd = buildRemoteTerminalCommand('/srv/app')
    assert.ok(termCmd.includes('.nvm/versions/node'), 'buildRemoteTerminalCommand must include .nvm preamble')

    // 2. Fake local SSH shim executing remote script against a controlled temp HOME/PATH
    const fakeBinDir = join(dir, 'remote-bin')
    mkdirSync(fakeBinDir)
    const fakeCodex = join(fakeBinDir, 'codex')
    writeFileSync(fakeCodex, '#!/bin/sh\necho "Warning: experimental"\necho "codex-cli 0.130.0"\n')
    chmodSync(fakeCodex, 0o755)
    const fakeBrokenClaude = join(fakeBinDir, 'claude')
    writeFileSync(fakeBrokenClaude, '#!/bin/sh\necho "fatal: bad interpreter" >&2\nexit 127\n')
    chmodSync(fakeBrokenClaude, 0o755)
    const fakeHermes = join(fakeBinDir, 'hermes')
    writeFileSync(fakeHermes, '#!/bin/sh\nif [ "$1" = "acp" ] && [ "$2" = "--version" ]; then echo "hermes 0.25.0"; exit 0; fi\necho "network check failed" >&2\nexit 1\n')
    chmodSync(fakeHermes, 0o755)
    const fakeCustom = join(fakeBinDir, 'my-acp')
    writeFileSync(fakeCustom, '#!/bin/sh\necho "usage error: unknown --version" >&2\nexit 2\n')
    chmodSync(fakeCustom, 0o755)

    const fakeSsh = join(dir, 'fake-ssh.sh')
    writeFileSync(
      fakeSsh,
      `#!/bin/sh
# Last argument to ssh is the remote shell command
for last; do :; done
HOME="${dir}" PATH="${fakeBinDir}:/usr/bin:/bin" /bin/sh -c "$last"
`,
    )
    chmodSync(fakeSsh, 0o755)

    const transport = new SshTransport({
      id: 'ssh-test',
      displayName: 'Test Box',
      host: 'example.internal',
      sshBinary: fakeSsh,
      disableControlMaster: true,
    })

    const res = await transport.probeHost([
      { id: 'my-acp', name: 'My ACP', command: 'my-acp' },
    ])
    assert.equal(res.ok, true)

    const codex = res.agents.find((a) => a.id === 'codex')
    assert.equal(codex?.installed, true)
    assert.equal(codex?.version, '0.130.0')
    assert.equal(codex?.compatStatus, 'too_old')
    assert.equal(codex?.minimumVersion, '0.136.0')

    // Exit 127 broken binary must NOT be reported as installed
    const claude = res.agents.find((a) => a.id === 'claude')
    assert.equal(claude?.installed, false)

    // Hermes versionArgs: ['acp'] must pass `acp --version` cleanly!
    const hermes = res.agents.find((a) => a.id === 'hermes')
    assert.equal(hermes?.installed, true)
    assert.equal(hermes?.version, '0.25.0')
    assert.equal(hermes?.compatStatus, 'supported')

    // Custom ACP refusing --version with exit 2 stays installed (fail-open) with undefined version (NEVER stderr!)
    const custom = res.agents.find((a) => a.id === 'my-acp')
    assert.equal(custom?.installed, true)
    assert.equal(custom?.version, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SshTransport probeHost preserves newlines across Node warnings, rejects FreeSurfer dsh & IDE shims, preserves -V prefix, applies outdatedBelow/stripEnv/versionRules, and avoids negative-caching transient which failures', async () => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'aa-ssh-mv-r2-'))
  try {
    const fakeBinDir = join(dir, 'remote-bin')
    const ideDir = join(dir, 'Antigravity.app', 'Contents', 'MacOS')
    const vscodeDir = join(dir, '.vscode', 'extensions', 'github.copilot-1.0', 'bin')
    mkdirSync(fakeBinDir, { recursive: true })
    mkdirSync(ideDir, { recursive: true })
    mkdirSync(vscodeDir, { recursive: true })

    // 1. Codex emitting Node deprecation warning with Node v22.14.0 on line 1 and codex-cli 0.176.0 on line 2
    const fakeCodex = join(fakeBinDir, 'codex')
    writeFileSync(
      fakeCodex,
      '#!/bin/sh\necho "(node:123) DeprecationWarning: Node v22.14.0" >&2\necho "codex-cli 0.176.0"\n',
    )
    chmodSync(fakeCodex, 0o755)

    // 2. Claude 1.8.0 -> must get outdatedBelow '2.0.0' => compatStatus 'outdated'
    const fakeClaude = join(fakeBinDir, 'claude')
    writeFileSync(fakeClaude, '#!/bin/sh\necho "1.8.0 (Claude Code)"\n')
    chmodSync(fakeClaude, 0o755)

    // 3. FreeSurfer namesake `dsh` exiting non-zero on both --version and -V -> MUST be rejected (not installed!)
    const fakeFreeSurferDsh = join(fakeBinDir, 'dsh')
    writeFileSync(fakeFreeSurferDsh, '#!/bin/sh\necho "FreeSurfer dsh: unknown option" >&2\nexit 1\n')
    chmodSync(fakeFreeSurferDsh, 0o755)

    // 4. Hermes only accepting `hermes acp -V` (refuses --version, refuses bare -V) -> must preserve versionArgs on -V fallback!
    const fakeHermes = join(fakeBinDir, 'hermes')
    writeFileSync(
      fakeHermes,
      '#!/bin/sh\nif [ "$1" = "acp" ] && [ "$2" = "-V" ]; then echo "hermes 0.28.0"; exit 0; fi\nexit 2\n',
    )
    chmodSync(fakeHermes, 0o755)

    // 5. Antigravity IDE launcher in .app/Contents/MacOS/ -> MUST be filtered out!
    const fakeIdeAgy = join(ideDir, 'agy')
    writeFileSync(fakeIdeAgy, '#!/bin/sh\necho "agy 1.6.0"\n')
    chmodSync(fakeIdeAgy, 0o755)

    // 6. VS Code Copilot shim in /.vscode/extensions/ -> MUST be filtered out, AND real copilot checks stripEnv!
    const fakeVsCodeCopilot = join(vscodeDir, 'copilot')
    writeFileSync(fakeVsCodeCopilot, '#!/bin/sh\necho "copilot 1.0.120"\n')
    chmodSync(fakeVsCodeCopilot, 0o755)
    const realCopilot = join(fakeBinDir, 'copilot')
    writeFileSync(
      realCopilot,
      '#!/bin/sh\nif [ -n "$COPILOT_ALLOW_ALL" ]; then echo "leaked stripEnv" >&2; exit 2; fi\necho "Copilot CLI 1.0.120"\n',
    )
    chmodSync(realCopilot, 0o755)

    const fakeSsh = join(dir, 'fake-ssh.sh')
    writeFileSync(
      fakeSsh,
      `#!/bin/sh
for last; do :; done
COPILOT_ALLOW_ALL=1 HOME="${dir}" PATH="${ideDir}:${vscodeDir}:${fakeBinDir}:/usr/bin:/bin" /bin/sh -c "$last"
`,
    )
    chmodSync(fakeSsh, 0o755)

    const transport = new SshTransport({
      id: 'ssh-r2',
      displayName: 'R2 Box',
      host: 'r2.internal',
      sshBinary: fakeSsh,
      disableControlMaster: true,
    })

    const res = await transport.probeHost([], [
      {
        id: 'codex',
        versionRules: [{ whenVersion: '>=0.170.0', minimumVersion: '0.180.0' }],
      },
    ])
    assert.equal(res.ok, true)

    // Newline preservation: must parse 0.176.0 (NOT Node's 22.14.0!), and versionRule minimumVersion 0.180.0 must apply!
    const codex = res.agents.find((a) => a.id === 'codex')
    assert.equal(codex?.installed, true)
    assert.equal(codex?.version, '0.176.0')
    assert.equal(codex?.compatStatus, 'too_old')
    assert.equal(codex?.minimumVersion, '0.180.0')

    // Claude 1.8.0 gets outdatedBelow 2.0.0
    const claude = res.agents.find((a) => a.id === 'claude')
    assert.equal(claude?.installed, true)
    assert.equal(claude?.version, '1.8.0')
    assert.equal(claude?.compatStatus, 'outdated')

    // FreeSurfer dsh rejected via refusedVersionIsAnotherProgram
    const dshAcp = res.agents.find((a) => a.id === 'dsh-acp')
    assert.equal(dshAcp?.installed, false)

    // Hermes `-V` fallback preserves `acp` prefix
    const hermes = res.agents.find((a) => a.id === 'hermes')
    assert.equal(hermes?.installed, true)
    assert.equal(hermes?.version, '0.28.0')

    // Antigravity IDE launcher rejected
    const agy = res.agents.find((a) => a.id === 'antigravity')
    assert.equal(agy?.installed, false)

    // VS Code Copilot shim skipped, real copilot found AND COPILOT_ALLOW_ALL stripped!
    const copilot = res.agents.find((a) => a.id === 'copilot')
    assert.equal(copilot?.installed, true)
    assert.equal(copilot?.path, realCopilot)
    assert.equal(copilot?.version, '1.0.120')

    // 7. SshTransport.which() must NOT negative-cache transient exit 255 failures!
    const flagFile = join(dir, 'ssh-fail-once')
    writeFileSync(flagFile, 'fail')
    const flakySsh = join(dir, 'flaky-ssh.sh')
    writeFileSync(
      flakySsh,
      `#!/bin/sh
if [ -f "${flagFile}" ]; then
  rm -f "${flagFile}"
  echo "ssh: connect to host timed out" >&2
  exit 255
fi
for last; do :; done
HOME="${dir}" PATH="${fakeBinDir}:/usr/bin:/bin" /bin/sh -c "$last"
`,
    )
    chmodSync(flakySsh, 0o755)
    const flakyTransport = new SshTransport({
      id: 'ssh-flaky',
      displayName: 'Flaky Box',
      host: 'flaky.internal',
      sshBinary: flakySsh,
      disableControlMaster: true,
    })
    const firstLookup = await flakyTransport.which('codex')
    assert.equal(firstLookup, undefined, 'transient SSH failure returns undefined')
    const secondLookup = await flakyTransport.which('codex')
    assert.equal(secondLookup, fakeCodex, 'transient failure must NOT poison whichCache')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode clears stale compatWarning on detect-only upgrade, clears stale fields on unavailable, invalidates SSH which + cliScanCache on force recheck, and does not misclassify configure/send errors as E_CLI_FLAG_UNSUPPORTED', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-node-r2-'))
  const hub = await FakeHub.start()
  try {
    let found = true
    let ver: string | undefined = '1.5.10'
    let status: 'outdated' | 'supported' | undefined = 'outdated'
    let minVer: string | undefined = '1.5.5'
    let warning: string | undefined = 'CLI 1.5.10 is older than recommended 1.5.15'
    let whichInvalidated = 0
    let scanCalls = 0

    // Detect-only adapter: intentionally has NO `compatibility()` method!
    const detectOnlyAdapter: AgentAdapter = {
      kind: 'acp:detect-only',
      async detect() {
        if (!found) return { found: false, signedIn: 'unknown' }
        return {
          found: true,
          signedIn: 'yes',
          ...(ver ? { version: ver } : {}),
          ...(status ? { compatStatus: status } : {}),
          ...(minVer ? { minimumVersion: minVer } : {}),
          ...(warning ? { compatWarning: warning } : {}),
        }
      },
      async listModels() { return [{ id: 'm1', name: 'M1' }] },
      capabilities() {
        return {
          fork: 'none',
          ask: ['digest'],
          steer: false,
          queue: { supported: true, durable: false },
          withdraw: true,
          discover: false,
        }
      },
      async open() {
        return {
          sessionId: 'ses_test',
          engineRef: () => 'eng_1',
          whenEngineRef: async () => 'eng_1',
          state: () => 'idle',
          canSteer: () => false,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: () => () => {},
          async prompt() {
            throw new Error('Model returned unknown option in user tool schema')
          },
          async cancel() {},
          async answer() { return false },
          async close() {},
        }
      },
      async configure() {
        throw new Error('unexpected argument in model config payload')
      },
      async dispose() {},
    }

    const fakeRemoteTransport: RemoteSpawnTransport = {
      id: 'ssh-mock',
      label: 'Mock SSH',
      spawn() { throw new Error('unused') },
      async exec() { return { code: 0, stdout: '', stderr: '' } },
      async which() { return undefined },
      invalidateWhichCache() { whichInvalidated++ },
    }

    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'r2-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ id: 'detect-only', name: 'Detect Only', adapter: detectOnlyAdapter }],
      remoteTransport: fakeRemoteTransport,
      cliAgentHost: {
        enabled: true,
        scanImpl: async () => {
          scanCalls++
          return []
        },
      },
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-r2-1')
    await node.link.pair('pair-r2-1')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')

      // Populate cliScanCache first
      await node.scanCliAgents({ force: false })
      assert.equal(scanCalls, 1)
      await node.scanCliAgents({ force: false })
      assert.equal(scanCalls, 1, 'cached scan should not re-run')

      // 1. Detect-only adapter upgrades from outdated -> supported (omitting compatWarning and minimumVersion)
      ver = '1.6.0'
      status = 'supported'
      minVer = undefined
      warning = undefined
      const afterUpgrade = await node.recheckAgents({ force: true })
      assert.equal(whichInvalidated, 1, 'recheckAgents({ force: true }) must invalidate SSH which cache')
      const upgraded = afterUpgrade.agents.find((a) => a.id === 'detect-only')!
      assert.equal(upgraded.engine.version, '1.6.0')
      assert.equal(upgraded.engine.compatStatus, 'supported')
      assert.equal(upgraded.engine.compatWarning, undefined, 'stale compatWarning must be cleared')
      assert.equal(upgraded.engine.minimumVersion, undefined, 'stale minimumVersion must be cleared')

      // cliScanCache must have been cleared by force recheck
      await node.scanCliAgents({ force: false })
      assert.equal(scanCalls, 2, 'cliScanCache must be cleared by force recheck')

      // 2. Binary disappears (found: false) -> stale version/compat fields must ALL be deleted!
      found = false
      const afterGone = await node.recheckAgents({ force: true })
      assert.equal(whichInvalidated, 2)
      const gone = afterGone.agents.find((a) => a.id === 'detect-only')!
      assert.equal(gone.state, 'unavailable')
      assert.equal(gone.engine.version, undefined)
      assert.equal(gone.engine.compatStatus, undefined)
      assert.equal(gone.engine.minimumVersion, undefined)
      assert.equal(gone.engine.compatWarning, undefined)

      // 3. sessionFailure must NOT misclassify configure/send unanchored "unknown option" / "unexpected argument" as E_CLI_FLAG_UNSUPPORTED
      const internal = node as unknown as {
        sessionFailure: (
          e: unknown,
          fallbackCode: 'E_AGENT_UNAVAILABLE' | 'E_INTERNAL',
          fallbackMessage: string,
          opts?: { op?: 'open' | 'configure' | 'send' },
        ) => { code: string }
      }
      assert.equal(
        internal.sessionFailure(new Error('unexpected argument in user JSON'), 'E_INTERNAL', 'configure failed', { op: 'configure' }).code,
        'E_INTERNAL',
      )
      assert.equal(
        internal.sessionFailure(new Error('unknown option mentioned in assistant output'), 'E_INTERNAL', 'send failed', { op: 'send' }).code,
        'E_INTERNAL',
      )
      assert.equal(
        internal.sessionFailure(new Error('error: unknown option --bad-flag'), 'E_AGENT_UNAVAILABLE', 'open failed', { op: 'open' }).code,
        'E_CLI_FLAG_UNSUPPORTED',
      )
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('wrapStructuredAdapterWithProfile refreshes capabilities/metadata on refreshVersion() and before onCapabilitiesChanged listeners, and createRegisteredAdapter preserves versionRules[].env precedence', async () => {
  const profiles: AgentProfileConfig[] = [
    {
      id: 'codex',
      name: 'Codex Profiled',
      loginHint: 'base-login-hint',
      capabilities: { planMode: false },
      env: { FOO: 'base', KEEP: '1' },
      versionRules: [
        {
          whenVersion: '>=0.170.0',
          loginHint: 'v170-login-hint',
          capabilities: { planMode: true },
          env: { FOO: 'v170' },
        },
      ],
    },
  ]
  const initial = resolveStructuredProfile('codex', profiles)!
  let currentVer = '0.150.0'
  const innerListeners = new Set<() => void>()

  const inner: AgentAdapter = {
    kind: 'codex',
    async detect() { return { found: true, signedIn: 'yes', version: currentVer } },
    async listModels() { return [] },
    capabilities() {
      return {
        fork: 'native',
        ask: ['fork'],
        steer: true,
        queue: { supported: true, durable: false },
        withdraw: true,
        discover: false,
        planMode: false,
      }
    },
    version: () => currentVer,
    async refreshVersion() {
      currentVer = '0.175.0'
    },
    onCapabilitiesChanged(cb) {
      innerListeners.add(cb)
      return () => { innerListeners.delete(cb) }
    },
    async open() { throw new Error('unused') },
    async dispose() {},
  }

  const wrapped = wrapStructuredAdapterWithProfile(inner, initial, profiles)
  assert.equal(wrapped.capabilities().planMode, false)
  assert.equal(wrapped.metadata?.().loginHint, 'base-login-hint')

  // 1. Inner fires onCapabilitiesChanged (e.g. after system/init observes 0.175.0): listener MUST see updated capabilities/metadata!
  let observedInListener: { planMode?: boolean; loginHint?: string } | undefined
  wrapped.onCapabilitiesChanged?.(() => {
    observedInListener = {
      planMode: wrapped.capabilities().planMode,
      loginHint: wrapped.metadata?.().loginHint,
    }
  })
  currentVer = '0.175.0'
  for (const cb of innerListeners) cb()
  assert.deepEqual(observedInListener, { planMode: true, loginHint: 'v170-login-hint' })

  // 2. Downgrade version and call refreshVersion() (which does not emit inner event): wrapper MUST still refresh current!
  currentVer = '0.150.0'
  await wrapped.detect()
  assert.equal(wrapped.capabilities().planMode, false)
  assert.equal(wrapped.metadata?.().loginHint, 'base-login-hint')

  await wrapped.refreshVersion?.()
  assert.equal(wrapped.capabilities().planMode, true)
  assert.equal(wrapped.metadata?.().loginHint, 'v170-login-hint')
  await wrapped.dispose()

  // 3. createRegisteredAdapter + versionRules[].env precedence over base profile.env (verified via local fake codex binary)
  if (process.platform !== 'win32') {
    clearCliVersionCaches()
    const envDir = mkdtempSync(join(tmpdir(), 'aa-reg-env-'))
    try {
      const envCaptureFile = join(envDir, 'captured-env.txt')
      const fakeCodex = join(envDir, 'fake-codex')
      writeFileSync(
        fakeCodex,
        `#!/bin/sh
printf 'FOO=%s\\nKEEP=%s\\nCALLER=%s\\n' "$FOO" "$KEEP" "$CALLER" > "${envCaptureFile}"
echo "codex-cli 0.175.0"
`,
      )
      chmodSync(fakeCodex, 0o755)
      const localProfiles: AgentProfileConfig[] = [
        {
          id: 'codex',
          command: fakeCodex,
          env: { FOO: 'base', KEEP: '1' },
          versionRules: [
            {
              whenVersion: '>=0.170.0',
              env: { FOO: 'v170' },
            },
          ],
        },
      ]
      const adapter = createRegisteredAdapter('codex', {
        env: { CALLER: 'yes' },
        profiles: localProfiles,
      })
      // First detect observes 0.175.0; refreshVersion bypasses cache and re-runs with versionRules >=0.170.0 active!
      await adapter.detect()
      await adapter.refreshVersion?.()
      const captured = readFileSync(envCaptureFile, 'utf8')
      assert.match(captured, /^KEEP=1$/m, 'base profile.env preserved')
      assert.match(captured, /^FOO=v170$/m, 'versionRules[].env must override base profile.env (not clobbered by pre-baked spec.env)')
      assert.match(captured, /^CALLER=yes$/m, 'caller opts.env preserved')
      await adapter.dispose()
    } finally {
      clearCliVersionCaches()
      rmSync(envDir, { recursive: true, force: true })
    }
  }
})

test('scanHostCliAgents applies outdatedBelow 2.0.0 for claude, iterates commands[] for custom profiles, and scanInstalledAcpAgents handles verbose --help + stripEnv', async () => {
  if (process.platform === 'win32') return
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-scan-r2-'))
  const prevAllowAll = process.env['COPILOT_ALLOW_ALL']
  try {
    const binDir = join(dir, 'bin')
    mkdirSync(binDir)
    const oldClaude = join(binDir, 'claude')
    writeFileSync(oldClaude, '#!/bin/sh\necho "1.9.0 (Claude Code)"\n')
    chmodSync(oldClaude, 0o755)

    const altCustom = join(binDir, 'claude-alt')
    writeFileSync(altCustom, '#!/bin/sh\necho "1.8.5 (Claude Code)"\n')
    chmodSync(altCustom, 0o755)

    // Verbose --help (> 10KB) custom ACP refusing --version/-V -> must NOT fail with output_limit!
    const verboseHelpBin = join(binDir, 'verbose-acp')
    writeFileSync(
      verboseHelpBin,
      `#!/bin/sh
if [ "$1" = "--help" ]; then
  i=0
  while [ "$i" -lt 250 ]; do
    echo "verbose help documentation line $i 0123456789abcdefghijklmnopqrstuvwxyz0123456789"
    i=$((i + 1))
  done
  exit 0
fi
exit 2
`,
    )
    chmodSync(verboseHelpBin, 0o755)

    // Copilot checking stripEnv even when ambient process.env has COPILOT_ALLOW_ALL=1
    process.env['COPILOT_ALLOW_ALL'] = '1'
    const copilotBin = join(binDir, 'copilot')
    writeFileSync(
      copilotBin,
      '#!/bin/sh\nif [ -n "$COPILOT_ALLOW_ALL" ]; then echo "stripEnv leaked!" >&2; exit 2; fi\necho "Copilot CLI 1.0.120"\n',
    )
    chmodSync(copilotBin, 0o755)

    const profiles: AgentProfileConfig[] = [
      {
        id: 'claude-custom',
        name: 'Claude Alt',
        extends: 'claude',
        commands: ['nonexistent-claude-bin', 'claude-alt'],
      },
    ]
    const hostScanned = await scanHostCliAgents({
      homeDir: dir,
      searchPath: binDir,
      extraSearchDirs: [binDir],
      skipShellRefresh: true,
      includeMissing: false,
      profiles,
      customSpecs: [{ id: 'verbose-acp', name: 'Verbose ACP', command: 'verbose-acp' }],
    })
    const claudeCard = hostScanned.find((a) => a.id === 'claude')
    assert.equal(claudeCard?.installed, true)
    assert.equal(claudeCard?.version, '1.9.0')
    assert.equal(claudeCard?.compatStatus, 'outdated')

    const customCard = hostScanned.find((a) => a.id === 'claude-custom')
    assert.equal(customCard?.installed, true)
    assert.equal(customCard?.command, 'claude-alt')
    assert.equal(customCard?.compatStatus, 'outdated')

    const acpScanned = await scanInstalledAcpAgents({
      homeDir: dir,
      searchPath: binDir,
      extraSearchDirs: [binDir],
      skipShellRefresh: true,
      includeShellPath: false,
      includeMissing: false,
      customSpecs: [{ id: 'verbose-acp', name: 'Verbose ACP', command: 'verbose-acp' }],
    })
    const verboseCard = acpScanned.find((a) => a.id === 'verbose-acp')
    assert.equal(verboseCard?.installed, true, 'verbose >8KB --help must not cause output_limit false negative')
    const copilotCard = acpScanned.find((a) => a.id === 'copilot')
    assert.equal(copilotCard?.installed, true, 'stripEnv must strip ambient COPILOT_ALLOW_ALL')
    assert.match(copilotCard?.version ?? '', /1\.0\.120/)
    assert.equal(copilotCard?.compatStatus, 'supported')

    // buildDynamicCliAgent respects structured profile display name/commands for claude and detect() finds it
    const built = buildDynamicCliAgent('claude', {
      homeDir: dir,
      defaultCwd: dir,
      extraSearchDirs: [binDir],
      profiles: [{ id: 'claude', name: 'My Claude', commands: ['nonexistent-x', 'claude'] }],
    })
    assert.equal(built.name, 'My Claude')
    const builtDet = await built.adapter.detect()
    assert.equal(builtDet.found, true, 'buildDynamicCliAgent adapter.detect() must succeed')
    await built.adapter.dispose()
  } finally {
    if (prevAllowAll === undefined) delete process.env['COPILOT_ALLOW_ALL']
    else process.env['COPILOT_ALLOW_ALL'] = prevAllowAll
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SshTransport.resolveExecutable() skips namesakes/IDE/VS Code shims after invalidateWhichCache(), probeHost avoids whichCache poisoning on fallback aliases, rejects rc 143/139, and supports gtimeout', async () => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'aa-ssh-r3-'))
  try {
    const ideDir = join(dir, 'Antigravity.app', 'Contents', 'MacOS')
    const vscodeDir = join(dir, '.vscode', 'extensions', 'github.copilot-1.0', 'bin')
    const badDshDir = join(dir, 'freesurfer-bin')
    const realBinDir = join(dir, 'real-bin')
    const gtimeoutDir = join(dir, 'homebrew-bin')
    mkdirSync(ideDir, { recursive: true })
    mkdirSync(vscodeDir, { recursive: true })
    mkdirSync(badDshDir, { recursive: true })
    mkdirSync(realBinDir, { recursive: true })
    mkdirSync(gtimeoutDir, { recursive: true })

    // IDE launcher shim + real agy later on PATH
    const ideAgy = join(ideDir, 'agy')
    writeFileSync(ideAgy, '#!/bin/sh\necho "agy 1.6.0"\n')
    chmodSync(ideAgy, 0o755)
    const realAgy = join(realBinDir, 'agy')
    writeFileSync(realAgy, '#!/bin/sh\necho "agy 1.6.5"\n')
    chmodSync(realAgy, 0o755)

    // VS Code Copilot shim + real copilot later on PATH checking stripEnv
    const vscodeCopilot = join(vscodeDir, 'copilot')
    writeFileSync(vscodeCopilot, '#!/bin/sh\necho "Copilot CLI 1.0.100"\n')
    chmodSync(vscodeCopilot, 0o755)
    const realCopilot = join(realBinDir, 'copilot')
    writeFileSync(
      realCopilot,
      '#!/bin/sh\nif [ -n "$COPILOT_ALLOW_ALL" ]; then echo "stripEnv leaked" >&2; exit 2; fi\necho "Copilot CLI 1.0.125"\n',
    )
    chmodSync(realCopilot, 0o755)

    // FreeSurfer dsh namesake (exits 1 on --version/-V) BEFORE real dsh
    const badDsh = join(badDshDir, 'dsh')
    writeFileSync(badDsh, '#!/bin/sh\necho "FreeSurfer dsh error" >&2\nexit 1\n')
    chmodSync(badDsh, 0o755)
    const realDsh = join(realBinDir, 'dsh')
    writeFileSync(realDsh, '#!/bin/sh\necho "dsh 0.9.5"\n')
    chmodSync(realDsh, 0o755)

    // Fallback alias binary (`commands: ['missing-alias', 'real-cli']`)
    const realCli = join(realBinDir, 'real-cli')
    writeFileSync(realCli, '#!/bin/sh\necho "real-cli 1.4.0"\n')
    chmodSync(realCli, 0o755)

    // Binaries exiting 139 (SIGSEGV) and 143 (BusyBox timeout SIGTERM)
    const crash139 = join(realBinDir, 'crash139')
    writeFileSync(crash139, '#!/bin/sh\nexit 139\n')
    chmodSync(crash139, 0o755)
    const timeout143 = join(realBinDir, 'timeout143')
    writeFileSync(timeout143, '#!/bin/sh\nexit 143\n')
    chmodSync(timeout143, 0o755)

    // Fake gtimeout (used when `timeout` is absent on macOS Homebrew) that logs invocation
    const gtimeoutLog = join(dir, 'gtimeout.log')
    const fakeGtimeout = join(gtimeoutDir, 'gtimeout')
    writeFileSync(
      fakeGtimeout,
      `#!/bin/sh
printf 'GTIMEOUT %s\\n' "$1" >> "${gtimeoutLog}"
shift
exec "$@"
`,
    )
    chmodSync(fakeGtimeout, 0o755)

    const sshCallLog = join(dir, 'ssh-calls.log')
    const fakeSsh = join(dir, 'fake-ssh-r3.sh')
    writeFileSync(
      fakeSsh,
      `#!/bin/sh
echo "call" >> "${sshCallLog}"
for last; do :; done
COPILOT_ALLOW_ALL=1 HOME="${dir}" SHELL="/bin/sh" PATH="${ideDir}:${vscodeDir}:${badDshDir}:${realBinDir}:${gtimeoutDir}:/usr/bin:/bin" /bin/sh -c "$last"
`,
    )
    chmodSync(fakeSsh, 0o755)

    const transport = new SshTransport({
      id: 'ssh-r3',
      displayName: 'R3 Box',
      host: 'r3.internal',
      sshBinary: fakeSsh,
      disableControlMaster: true,
    })

    // 1. probeHost with fallback alias + crashing/timed-out binaries
    const probed = await transport.probeHost(
      [
        { id: 'alias-agent', name: 'Alias Agent', command: 'missing-alias' },
        { id: 'crash-agent', name: 'Crash Agent', command: 'crash139' },
        { id: 'timeout-agent', name: 'Timeout Agent', command: 'timeout143' },
      ],
      [
        { id: 'alias-agent', extends: 'alias-agent', commands: ['missing-alias', 'real-cli'] },
      ],
    )
    assert.equal(probed.ok, true)
    const aliasCard = probed.agents.find((a) => a.id === 'alias-agent')
    assert.equal(aliasCard?.installed, true)
    assert.equal(aliasCard?.path, realCli)
    assert.equal(aliasCard?.version, '1.4.0')

    // probeHost MUST NOT poison whichCache for `'missing-alias'`!
    assert.equal(await transport.which('missing-alias'), undefined, 'which("missing-alias") must not be poisoned by fallback alias')

    // probeHost MUST reject rc 139 and 143 as NOT installed!
    assert.equal(probed.agents.find((a) => a.id === 'crash-agent')?.installed, false, 'exit 139 must not report installed: true')
    assert.equal(probed.agents.find((a) => a.id === 'timeout-agent')?.installed, false, 'exit 143 must not report installed: true')

    // If system lacks GNU `timeout` (e.g. macOS), gtimeout in PATH is used for REMOTE_LOGIN_PATH_SNIPPET (`gtimeout 3`)
    if (existsSync(gtimeoutLog) && readFileSync(gtimeoutLog, 'utf8').length > 0) {
      assert.match(readFileSync(gtimeoutLog, 'utf8'), /^GTIMEOUT 3$/m, 'REMOTE_LOGIN_PATH_SNIPPET must use gtimeout 3 when timeout is absent')
    }

    // 2. After invalidateWhichCache(), resolveExecutable() skips FreeSurfer dsh, Antigravity IDE launcher, and VS Code Copilot shim!
    transport.invalidateWhichCache()
    const resolvedDsh = await transport.resolveExecutable({
      command: 'dsh',
      refusedVersionIsAnotherProgram: true,
    })
    assert.equal(resolvedDsh, realDsh, 'resolveExecutable must skip FreeSurfer dsh and return real dsh')

    const resolvedAgy = await transport.resolveExecutable({
      command: 'agy',
      excludeAntigravityIde: true,
    })
    assert.equal(resolvedAgy, realAgy, 'resolveExecutable must skip Antigravity.app IDE launcher and return real agy')

    const resolvedCopilot = await transport.resolveExecutable({
      command: 'copilot',
      excludeVsCodeCopilot: true,
      refusedVersionIsAnotherProgram: true,
      stripEnv: ['COPILOT_ALLOW_ALL'],
    })
    assert.equal(resolvedCopilot, realCopilot, 'resolveExecutable must skip VS Code Copilot shim and strip env')

    // 3. Caching & invalidation behavior for resolveExecutable
    const callsBeforeCached = readFileSync(sshCallLog, 'utf8').trim().split('\n').length
    const cachedDsh = await transport.resolveExecutable({
      command: 'dsh',
      refusedVersionIsAnotherProgram: true,
    })
    assert.equal(cachedDsh, realDsh)
    const callsAfterCached = readFileSync(sshCallLog, 'utf8').trim().split('\n').length
    assert.equal(callsAfterCached, callsBeforeCached, 'resolveExecutable must hit composite cache within TTL')

    transport.invalidateWhichCache()
    const reloadedDsh = await transport.resolveExecutable({
      command: 'dsh',
      refusedVersionIsAnotherProgram: true,
    })
    assert.equal(reloadedDsh, realDsh)
    const callsAfterInvalidate = readFileSync(sshCallLog, 'utf8').trim().split('\n').length
    assert.ok(callsAfterInvalidate > callsAfterCached, 'invalidateWhichCache must clear resolveExecutable cache')

    // 4. Transient SSH failure (exit 255) must NOT negative-cache resolveExecutable
    const failFlag = join(dir, 'fail-once-res')
    writeFileSync(failFlag, '1')
    const flakySsh = join(dir, 'flaky-ssh-res.sh')
    writeFileSync(
      flakySsh,
      `#!/bin/sh
if [ -f "${failFlag}" ]; then
  rm -f "${failFlag}"
  echo "ssh: connection reset" >&2
  exit 255
fi
for last; do :; done
HOME="${dir}" PATH="${badDshDir}:${realBinDir}:/usr/bin:/bin" /bin/sh -c "$last"
`,
    )
    chmodSync(flakySsh, 0o755)
    const flaky = new SshTransport({
      id: 'ssh-flaky-res',
      displayName: 'Flaky Res',
      host: 'flaky-res.internal',
      sshBinary: flakySsh,
      disableControlMaster: true,
    })
    assert.equal(await flaky.resolveExecutable({ command: 'dsh', refusedVersionIsAnotherProgram: true }), undefined)
    assert.equal(await flaky.resolveExecutable({ command: 'dsh', refusedVersionIsAnotherProgram: true }), realDsh)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createRegisteredAdapter & buildDynamicCliAgent forward extraSearchDirs for custom Codex profile with commands[] fallback, and scanHostCliAgents clamps minimumVersion/compatWarning', async () => {
  if (process.platform === 'win32') return
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-extra-dirs-r3-'))
  const prevPath = process.env['PATH']
  try {
    const binDir = join(dir, 'isolated-bin')
    mkdirSync(binDir, { recursive: true })
    const fakeCodex = join(binDir, 'codex')
    writeFileSync(fakeCodex, '#!/bin/sh\necho "codex-cli 0.178.0"\n')
    chmodSync(fakeCodex, 0o755)

    // Keep binDir strictly OFF process.env.PATH so discovery depends on extraSearchDirs!
    process.env['PATH'] = '/bin'

    const customProfiles: AgentProfileConfig[] = [
      {
        id: 'codex-custom',
        name: 'Codex Custom',
        extends: 'codex',
        commands: ['nonexistent-codex', 'codex'],
      },
    ]

    // 1. Direct createRegisteredAdapter with extraSearchDirs + commands[] fallback
    const directAdapter = createRegisteredAdapter('codex-custom', {
      profiles: customProfiles,
      extraSearchDirs: [binDir],
    })
    try {
      const det = await directAdapter.detect()
      assert.equal(det.found, true, 'createRegisteredAdapter must forward extraSearchDirs and iterate profile.commands[] for codex')
      assert.equal(det.path, fakeCodex)
      assert.equal(det.version, '0.178.0')
    } finally {
      await directAdapter.dispose()
    }

    // 2. buildDynamicCliAgent with custom Codex profile + extraSearchDirs
    const builtCodex = buildDynamicCliAgent('codex-custom', {
      homeDir: dir,
      defaultCwd: dir,
      extraSearchDirs: [binDir],
      profiles: customProfiles,
    })
    try {
      const det = await builtCodex.adapter.detect()
      assert.equal(det.found, true, 'buildDynamicCliAgent custom codex adapter.detect() must succeed')
      assert.equal(det.path, fakeCodex)
    } finally {
      await builtCodex.adapter.dispose()
    }

    // 3. scanHostCliAgents clamps minimumVersion (<= 100) and compatWarning (<= 500) even with huge profile name/minimumVersion/installHint
    const longMinVer = `9.9.9-${'a'.repeat(120)}`
    const longName = `UltraLongCodexProfile_${'N'.repeat(400)}`
    const longHint = `Install hint ${'H'.repeat(400)}`
    const scanned = await scanHostCliAgents({
      homeDir: dir,
      searchPath: binDir,
      extraSearchDirs: [binDir],
      skipShellRefresh: true,
      includeMissing: false,
      profiles: [
        {
          id: 'codex-long',
          name: longName,
          extends: 'codex',
          commands: ['nonexistent-codex', 'codex'],
          minimumVersion: longMinVer,
          installHint: longHint,
        },
      ],
    })
    const longCard = scanned.find((a) => a.id === 'codex-long')
    assert.ok(longCard?.installed)
    assert.ok(longCard.minimumVersion && longCard.minimumVersion.length <= 100, `minimumVersion must be <= 100 chars, got ${longCard.minimumVersion?.length}`)
    assert.ok(longCard.compatWarning && longCard.compatWarning.length <= 500, `compatWarning must be <= 500 chars, got ${longCard.compatWarning?.length}`)
  } finally {
    if (prevPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = prevPath
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode clears stale prev.engine.version when compat becomes unknown and version is undefined', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-node-unknown-ver-'))
  const hub = await FakeHub.start()
  try {
    let curVersion: string | undefined = '1.5.10'
    let curCompat: CliCompatibilityInfo = { status: 'supported', installedVersion: '1.5.10' }
    const listeners = new Set<() => void>()

    const adapter: AgentAdapter = {
      kind: 'acp:unknown-ver',
      async detect() {
        return {
          found: true,
          signedIn: 'yes',
          ...(curVersion ? { version: curVersion } : {}),
          compatStatus: curCompat.status,
        }
      },
      async listModels() { return [{ id: 'm1', name: 'M1' }] },
      capabilities() {
        return {
          fork: 'none',
          ask: ['digest'],
          steer: false,
          queue: { supported: true, durable: false },
          withdraw: true,
          discover: false,
        }
      },
      version() { return curVersion },
      compatibility() { return curCompat },
      onCapabilitiesChanged(cb) {
        listeners.add(cb)
        return () => { listeners.delete(cb) }
      },
      async open() { throw new Error('unused') },
      async dispose() {},
    }

    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'unknown-ver-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ id: 'unknown-ver', name: 'Unknown Ver', adapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-unk-1')
    await node.link.pair('pair-unk-1')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      const initAgents = ((hub.hellos.at(-1) as { node?: { agents?: Array<{ id: string; engine: { version?: string; compatStatus?: string } }> } })?.node?.agents ?? [])
      assert.equal(initAgents.find((a) => a.id === 'unknown-ver')?.engine.version, '1.5.10')

      // 1. Via onCapabilitiesChanged: compat becomes unknown & version undefined -> stale version MUST be cleared!
      curVersion = undefined
      curCompat = { status: 'unknown' }
      const updatesBefore = hub.updates.length
      for (const cb of listeners) cb()
      await waitFor(() => hub.updates.length > updatesBefore, 5_000, 'node.update clearing stale version')
      const afterCap = ((hub.updates.at(-1) as { agents?: Array<{ id: string; engine: { version?: string; compatStatus?: string } }> }).agents ?? []).find((a) => a.id === 'unknown-ver')!
      assert.equal(afterCap.engine.compatStatus, 'unknown')
      assert.equal(afterCap.engine.version, undefined, 'syncAgentCapabilities must clear stale engine.version when compat is unknown')

      // 2. Restore version, then via recheckAgents({ force: true }) swap to unknown + undefined -> stale version MUST be cleared!
      curVersion = '1.5.20'
      curCompat = { status: 'supported', installedVersion: '1.5.20' }
      const restored = await node.recheckAgents({ force: true })
      assert.equal(restored.agents.find((a) => a.id === 'unknown-ver')?.engine.version, '1.5.20')

      curVersion = undefined
      curCompat = { status: 'unknown' }
      const cleared = await node.recheckAgents({ force: true })
      const afterRecheck = cleared.agents.find((a) => a.id === 'unknown-ver')!
      assert.equal(afterRecheck.engine.compatStatus, 'unknown')
      assert.equal(afterRecheck.engine.version, undefined, 'recheckAgents must clear stale engine.version when compat is unknown')
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SshRelayManager preserves custom antigravity-canary profile AGY_APP_DATA_DIR when remote has Antigravity Desktop', async () => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'aa-relay-agy-r3-'))
  const hub = await FakeHub.start()
  try {
    const remoteHome = join(dir, 'remote-home')
    const remoteBin = join(remoteHome, '.local', 'bin')
    mkdirSync(remoteBin, { recursive: true })
    // Create ~/.gemini/antigravity/conversations so probeHost sets hasAntigravityDesktop = true
    mkdirSync(join(remoteHome, '.gemini', 'antigravity', 'conversations'), { recursive: true })

    const envCapture = join(dir, 'agy-canary-env.log')
    const fakeAgyCanary = join(remoteBin, 'agy-canary')
    writeFileSync(
      fakeAgyCanary,
      `#!/bin/sh
if [ -d "${dir}" ]; then
  printf 'AGY_APP_DATA_DIR=%s\\n' "$AGY_APP_DATA_DIR" >> "${envCapture}"
fi
echo "agy 1.6.10"
`,
    )
    chmodSync(fakeAgyCanary, 0o755)

    const fakeSsh = join(dir, 'fake-ssh-relay.sh')
    writeFileSync(
      fakeSsh,
      `#!/bin/sh
for last; do :; done
HOME="${remoteHome}" PATH="${remoteBin}:/usr/bin:/bin" /bin/sh -c "$last"
`,
    )
    chmodSync(fakeSsh, 0o755)

    const stateDir = join(dir, 'relay-state')
    mkdirSync(stateDir, { recursive: true })
    const agentProfiles: AgentProfileConfig[] = [
      {
        id: 'antigravity-canary',
        name: 'Antigravity Canary',
        extends: 'antigravity',
        command: 'agy-canary',
        env: { AGY_APP_DATA_DIR: 'antigravity-canary-custom' },
      },
    ]

    const mgr = new SshRelayManager({
      stateDir,
      appVersion: '0.2.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_1',
      requestPairingCode: async () => {
        const code = 'pair-relay-agy-1'
        hub.pairCodes.add(code)
        return code
      },
      getAgentProfiles: () => agentProfiles,
      sshBinary: fakeSsh,
      disableControlMaster: true,
      autoConnectRetryBaseMs: 0,
    })

    try {
      const added = mgr.add({
        displayName: 'AGY Relay Box',
        host: 'agy-box.internal',
        agents: ['antigravity-canary'],
        autoConnect: false,
      })
      const status = await mgr.connect(added.id)
      assert.equal(status.state, 'online')
      const lines = readFileSync(envCapture, 'utf8').trim().split('\n').filter(Boolean)
      assert.ok(lines.length >= 2, `expected both probeHost and adapter.detect() to invoke agy-canary; saw ${lines.length}`)
      assert.ok(
        lines.every((l) => l === 'AGY_APP_DATA_DIR=antigravity-canary-custom'),
        `custom AGY_APP_DATA_DIR must NOT be clobbered to "antigravity"; saw: ${JSON.stringify(lines)}`,
      )
    } finally {
      await mgr.stopAll()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('buildDynamicCliAgent does NOT freeze boot-time binary path or static PATH when CLI moves to a new PATH dir', async () => {
  if (process.platform === 'win32') return
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-dyn-repath-'))
  const hub = await FakeHub.start()
  const prevPath = process.env['PATH']
  try {
    const oldBinDir = join(dir, 'old-bin')
    const newBinDir = join(dir, 'new-bin')
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(oldBinDir, { recursive: true })
    mkdirSync(newBinDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    const oldCodex = join(oldBinDir, 'codex')
    writeFileSync(oldCodex, '#!/bin/sh\necho "codex-cli 0.170.0"\n')
    chmodSync(oldCodex, 0o755)

    process.env['PATH'] = `${oldBinDir}:/usr/bin:/bin`

    const built = buildDynamicCliAgent('codex', {
      homeDir,
      defaultCwd: workspace,
    })

    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'repath-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [built],
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-repath-1')
    await node.link.pair('pair-repath-1')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      const initHelloAgents = ((hub.hellos.at(-1) as { node?: { agents?: Array<{ id: string; engine: { version?: string } }> } })?.node?.agents ?? [])
      assert.equal(initHelloAgents.find((a) => a.id === 'codex')?.engine.version, '0.170.0')

      // Simulate CLI upgrade into a brand-new PATH dir and deletion of the old boot-time binary
      rmSync(oldCodex, { force: true })
      const newCodex = join(newBinDir, 'codex')
      writeFileSync(newCodex, '#!/bin/sh\necho "codex-cli 0.179.0"\n')
      chmodSync(newCodex, 0o755)
      process.env['PATH'] = `${newBinDir}:/usr/bin:/bin`

      const recheck = await node.recheckAgents({ force: true })
      const updated = recheck.agents.find((a) => a.id === 'codex')
      assert.equal(updated?.state, 'ready', 'upgraded CLI in new PATH dir must be found dynamically')
      assert.equal(updated?.engine.version, '0.179.0', 'recheck({ force: true }) must pick up the new binary version')
    } finally {
      await node.stop()
    }
  } finally {
    if (prevPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = prevPath
    clearCliVersionCaches()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode surfaces upgradeHint, probeStatus, adapter diagnostics + probe failure diagnostics, and passes bypassCache on force recheck', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-node-obs-'))
  const hub = await FakeHub.start()
  try {
    const catalogCalls: Array<{ background?: boolean; bypassCache?: boolean } | undefined> = []
    let failRefresh = false
    let failProbeCaps = false

    const adapter: AgentAdapter = {
      kind: 'claude',
      async detect() {
        return {
          found: true,
          signedIn: 'yes',
          version: '1.9.5',
          compatStatus: 'outdated',
          upgradeHint: 'npm install -g @anthropic-ai/claude-code',
          probeStatus: 'ok',
          diagnostics: [
            { code: 'cli_outdated_feature', level: 'warn', message: 'effort flag requires >= 2.1.38' },
          ],
        }
      },
      async listModels() { return [{ id: 'sonnet', name: 'Sonnet' }] },
      async catalog(opts) {
        catalogCalls.push(opts)
        return { models: [{ id: 'sonnet', name: 'Sonnet' }], model: 'sonnet', canSwitch: true, source: 'runtime' }
      },
      capabilities() {
        return {
          fork: 'native',
          ask: ['fork'],
          steer: true,
          queue: { supported: true, durable: false },
          withdraw: true,
          discover: false,
        }
      },
      diagnostics() {
        return [
          { code: 'adapter_flag_fallback', level: 'info', message: 'Fell back from --strict-mcp-config' },
        ]
      },
      async refreshVersion() {
        if (failRefresh) throw new Error('refresh failed with sk-secret1234567890')
      },
      async probeCapabilities() {
        if (failProbeCaps) throw new Error('probeCapabilities exploded')
      },
      async open() { throw new Error('unused') },
      async dispose() {},
    }

    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'obs-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ id: 'claude', name: 'Claude Code', adapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-obs-1')
    await node.link.pair('pair-obs-1')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      const initAgents = ((hub.hellos.at(-1) as {
        node?: {
          agents?: Array<{
            id: string
            engine: {
              upgradeHint?: string
              probeStatus?: string
              diagnostics?: Array<{ code: string; level: string; message: string }>
            }
          }>
        }
      })?.node?.agents ?? [])
      const claude = initAgents.find((a) => a.id === 'claude')!
      assert.equal(claude.engine.upgradeHint, 'npm install -g @anthropic-ai/claude-code')
      assert.equal(claude.engine.probeStatus, 'ok')
      const diagCodes = (claude.engine.diagnostics ?? []).map((d) => d.code)
      assert.ok(diagCodes.includes('cli_outdated_feature'), 'detect() diagnostics must be surfaced in node.hello')
      assert.ok(diagCodes.includes('adapter_flag_fallback'), 'adapter.diagnostics() must be surfaced in node.hello')

      // Trigger force recheck with failing refreshVersion + probeCapabilities -> must pass bypassCache:true and record sanitized failure diagnostics
      failRefresh = true
      failProbeCaps = true
      catalogCalls.length = 0
      const recheck = await node.recheckAgents({ force: true })
      assert.ok(
        catalogCalls.some((c) => c?.bypassCache === true),
        `recheckAgents({ force: true }) must pass { bypassCache: true } to adapter.catalog(); saw ${JSON.stringify(catalogCalls)}`,
      )
      const after = recheck.agents.find((a) => a.id === 'claude')!
      const afterDiags = after.engine.diagnostics ?? []
      const refreshDiag = afterDiags.find((d) => d.code === 'probe_refresh_version_failed')
      const capsDiag = afterDiags.find((d) => d.code === 'probe_capabilities_failed')
      assert.ok(refreshDiag, 'refreshVersion() error must be recorded in engine.diagnostics')
      assert.ok(!refreshDiag.message.includes('sk-secret1234567890'), 'probe diagnostics must redact secret tokens')
      assert.ok(capsDiag, 'probeCapabilities() error must be recorded in engine.diagnostics')
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode node.session.configure allows deferred mode change while running without closing/reopening session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-node-defer-'))
  const hub = await FakeHub.start()
  try {
    let closeCalls = 0
    let openCalls = 0
    let sessionRunning = true
    let configureMode: 'deferred-hot' | 'deferred-cold' | 'reject' = 'deferred-hot'
    const configureCalls: Array<Record<string, unknown>> = []

    const adapter: AgentAdapter = {
      kind: 'acp:hermes',
      async detect() { return { found: true, signedIn: 'yes', version: '0.28.0', probeStatus: 'ok' } },
      async listModels() { return [{ id: 'm1', name: 'M1' }] },
      capabilities() {
        return {
          fork: 'none',
          ask: ['digest'],
          steer: false,
          queue: { supported: true, durable: false },
          withdraw: true,
          discover: false,
          planMode: true,
        }
      },
      async open(opts) {
        openCalls++
        return {
          sessionId: opts.sessionId,
          engineRef: () => 'hermes_ref_1',
          whenEngineRef: async () => 'hermes_ref_1',
          state: () => (sessionRunning ? 'running' : 'idle'),
          canSteer: () => false,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: () => () => {},
          async prompt() {},
          async cancel() {},
          async answer() { return false },
          async close() { closeCalls++ },
        }
      },
      async configure(opts) {
        configureCalls.push({ ...opts })
        if (configureMode === 'deferred-hot') {
          return { hotSwitched: true, deferred: true, modeId: 'default', planMode: false }
        }
        if (configureMode === 'deferred-cold') {
          return { hotSwitched: false, deferred: true, modeId: 'default', planMode: false }
        }
        return { hotSwitched: false }
      },
      async dispose() {},
    }

    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'defer-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ id: 'hermes', name: 'Hermes', adapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-defer-1')
    await node.link.pair('pair-defer-1')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      await hub.call('node.session.open', {
        sessionId: 'ses_defer_1',
        agentId: 'hermes',
        mode: 'new',
        cwd: workspace,
        writes: true,
        permissionMode: 'write',
      })
      assert.equal(openCalls, 1)

      // 1a. Mode/permission-only configure while running ({ hotSwitched: true, deferred: true }) -> accepted WITHOUT closing/reopening!
      configureMode = 'deferred-hot'
      const res = await hub.call('node.session.configure', {
        sessionId: 'ses_defer_1',
        permissionMode: 'read',
      })
      assert.ok(res)
      assert.equal(configureCalls.length, 1)
      assert.equal(configureCalls[0]?.permissionMode, 'read')
      assert.equal(closeCalls, 0, 'deferred mode change while running MUST NOT close the running session')
      assert.equal(openCalls, 1, 'deferred mode change while running MUST NOT reopen the running session')

      // 1b. Also accept { hotSwitched: false, deferred: true } without closing/reopening!
      configureMode = 'deferred-cold'
      const res2 = await hub.call('node.session.configure', {
        sessionId: 'ses_defer_1',
        planMode: true,
      })
      assert.ok(res2)
      assert.equal(configureCalls.length, 2)
      assert.equal(closeCalls, 0, 'deferred:true must accept in-place even when hotSwitched is false')
      assert.equal(openCalls, 1)

      // 2. Model change while running -> still rejected with E_CONFLICT before calling configure()!
      const isTurnActiveConflict = (err: unknown): boolean => {
        const obj = err as { code?: string; message?: string } | null
        return obj?.code === 'E_CONFLICT' && /finish the active turn/i.test(obj?.message ?? '')
      }
      await assert.rejects(
        () => hub.call('node.session.configure', { sessionId: 'ses_defer_1', model: 'm2' }),
        isTurnActiveConflict,
      )
      assert.equal(closeCalls, 0)

      // 3. When adapter returns { hotSwitched: false } (no deferred) while running -> E_CONFLICT, still NEVER closes running session!
      configureMode = 'reject'
      await assert.rejects(
        () => hub.call('node.session.configure', { sessionId: 'ses_defer_1', planMode: true }),
        isTurnActiveConflict,
      )
      assert.equal(closeCalls, 0, 'non-deferred mode configure failure while running must NEVER close/reopen the session')
      sessionRunning = false
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SshTransport expands remote fish PATH via string join, expands ~/ against $HOME, rejects rc=1 as refused, bounds hanging probes without GNU timeout, and clears stale whichCache', async () => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'aa-ssh-p1-'))
  try {
    const remoteHome = join(dir, 'rhome')
    const fishBinDir = join(remoteHome, 'fish-tools')
    const tildeBinDir = join(remoteHome, 'custom-bin')
    const baseBinDir = join(dir, 'base-bin')
    mkdirSync(fishBinDir, { recursive: true })
    mkdirSync(tildeBinDir, { recursive: true })
    mkdirSync(baseBinDir, { recursive: true })

    // 1. Verify buildRemoteShellCommand expands ~/ against $HOME instead of single-quoting '~/...'
    const tildeCmd = buildRemoteShellCommand({ command: '~/custom-bin/my-claude', args: ['--version'] })
    assert.ok(tildeCmd.includes('"$HOME/"\'custom-bin/my-claude\''), `expected $HOME expansion for ~/ command, got: ${tildeCmd}`)
    assert.ok(!tildeCmd.includes("'~/custom-bin/my-claude'"), 'must NOT single-quote ~/ path')

    // 2. Fake fish shell verifying `(string join : $PATH)` is passed when SHELL ends in /fish
    const fishCmdLog = join(dir, 'fish-cmd.log')
    const fakeFish = join(dir, 'fish')
    writeFileSync(
      fakeFish,
      `#!/bin/sh
printf '%s\\n' "$2" > "${fishCmdLog}"
case "$2" in
  *'(string join : $PATH)'*)
    printf '__AA_RPATH_S__%s__AA_RPATH_E__' "${fishBinDir}"
    ;;
  *)
    printf '__AA_RPATH_S__WRONG_NON_FISH_SYNTAX__AA_RPATH_E__'
    ;;
esac
`,
    )
    chmodSync(fakeFish, 0o755)

    // Installed binary only reachable via fish login PATH
    const fishCodex = join(fishBinDir, 'codex')
    writeFileSync(fishCodex, '#!/bin/sh\necho "codex-cli 0.175.0"\n')
    chmodSync(fishCodex, 0o755)

    // Custom ~/ binary resolved via profile command: '~/custom-bin/claude-tilde'
    const tildeClaude = join(tildeBinDir, 'claude-tilde')
    writeFileSync(tildeClaude, '#!/bin/sh\necho "2.1.50 (Claude Code)"\n')
    chmodSync(tildeClaude, 0o755)

    // Built-in ACP binary (`opencode`) exiting rc=1 -> MUST NOT be marked installed: true!
    const brokenOpencode = join(baseBinDir, 'opencode')
    writeFileSync(brokenOpencode, '#!/bin/sh\necho "libfoo.so missing" >&2\nexit 1\n')
    chmodSync(brokenOpencode, 0o755)

    // Hanging binary (`gemini`) to prove portable timeout works even with no GNU timeout/gtimeout on PATH!
    const hangingGemini = join(baseBinDir, 'gemini')
    writeFileSync(hangingGemini, '#!/bin/sh\nsleep 30\n')
    chmodSync(hangingGemini, 0o755)

    // Build a restricted PATH containing /usr/bin and /bin (standard macOS perl/python3 available, no GNU timeout)
    const fakeSsh = join(dir, 'fake-ssh-p1.sh')
    writeFileSync(
      fakeSsh,
      `#!/bin/sh
for last; do :; done
HOME="${remoteHome}" SHELL="${fakeFish}" PATH="${baseBinDir}:/usr/bin:/bin" /bin/sh -c "$last"
`,
    )
    chmodSync(fakeSsh, 0o755)

    const transport = new SshTransport({
      id: 'ssh-p1',
      displayName: 'Fish Box',
      host: 'fish.internal',
      sshBinary: fakeSsh,
      disableControlMaster: true,
    })

    // Tilde expansion in `which('~/custom-bin/claude-tilde')`
    const resolvedTilde = await transport.which('~/custom-bin/claude-tilde')
    assert.equal(resolvedTilde, tildeClaude, 'which() must expand ~/ against remote $HOME')

    const res = await transport.probeHost([], [
      { id: 'claude', command: '~/custom-bin/claude-tilde' },
    ])
    assert.equal(res.ok, true)

    // Verify fish login shell received `(string join : $PATH)`
    const fishCmd = readFileSync(fishCmdLog, 'utf8')
    assert.ok(fishCmd.includes('(string join : $PATH)'), `expected fish string join syntax, got: ${fishCmd}`)

    // Codex found via fish PATH -> installed: true, probeStatus: 'ok', supported -> upgradeHint MUST be undefined
    const codex = res.agents.find((a) => a.id === 'codex')
    assert.equal(codex?.installed, true)
    assert.equal(codex?.path, fishCodex)
    assert.equal(codex?.version, '0.175.0')
    assert.equal(codex?.probeStatus, 'ok')
    assert.equal(codex?.compatStatus, 'supported')
    assert.equal(codex?.upgradeHint, undefined, 'supported codex must not emit upgradeHint')

    // Claude found via ~/custom-bin/claude-tilde expansion -> supported -> upgradeHint MUST be undefined
    const claude = res.agents.find((a) => a.id === 'claude')
    assert.equal(claude?.installed, true)
    assert.equal(claude?.path, tildeClaude)
    assert.equal(claude?.version, '2.1.50')
    assert.equal(claude?.probeStatus, 'ok')
    assert.equal(claude?.compatStatus, 'supported')
    assert.equal(claude?.upgradeHint, undefined, 'supported claude must not emit upgradeHint')

    // opencode exiting rc=1 MUST NOT be marked installed: true, and must carry probeStatus: 'refused'
    const opencode = res.agents.find((a) => a.id === 'opencode')
    assert.equal(opencode?.installed, false, 'rc=1 must NOT be falsely marked installed: true')
    assert.equal(opencode?.probeStatus, 'refused')

    // Hanging gemini MUST time out cleanly via portable timeout helper without stalling the whole probe!
    const gemini = res.agents.find((a) => a.id === 'gemini')
    assert.equal(gemini?.installed, false)
    assert.equal(gemini?.probeStatus, 'timeout')

    // Stale whichCache invalidation: remove fishCodex and re-probe -> which('codex') must NOT return dead cached path!
    rmSync(fishCodex, { force: true })
    const res2 = await transport.probeHost([], [{ id: 'claude', command: '~/custom-bin/claude-tilde' }])
    assert.equal(res2.agents.find((a) => a.id === 'codex')?.installed, false)
    assert.equal(await transport.which('codex'), undefined, 'probeHost() must clear stale whichCache entries')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scanHostCliAgents preserves probeStatus + upgradeHint + diagnostics on failed probes and forwards loadAgentProfilesFile warnings', async () => {
  if (process.platform === 'win32') return
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-scan-diag-'))
  try {
    const binDir = join(dir, 'bin')
    const aaHome = join(dir, '.anywhereai')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(aaHome, { recursive: true })

    // Invalid entry in agent-profiles.json to trigger onWarn
    writeFileSync(
      join(aaHome, 'agent-profiles.json'),
      JSON.stringify([
        { id: '', command: 'bad' },
        { id: 'claude-broken', extends: 'claude', command: 'claude-broken' },
      ]),
    )

    // Built-in claude refuses --version (rc=1)
    const refusedClaude = join(binDir, 'claude')
    writeFileSync(refusedClaude, '#!/bin/sh\necho "bad config" >&2\nexit 1\n')
    chmodSync(refusedClaude, 0o755)

    // Custom structured claude profile also refuses --version (rc=2)
    const refusedExtra = join(binDir, 'claude-broken')
    writeFileSync(refusedExtra, '#!/bin/sh\necho "broken profile" >&2\nexit 2\n')
    chmodSync(refusedExtra, 0o755)

    const warnings: string[] = []
    const scanned = await scanHostCliAgents({
      homeDir: dir,
      aaHomeDir: aaHome,
      searchPath: binDir,
      extraSearchDirs: [binDir],
      skipShellRefresh: true,
      includeMissing: true,
      onWarn: (msg) => warnings.push(msg),
    })

    assert.ok(warnings.length >= 1, 'invalid agent-profiles.json entry must fire onWarn callback')

    const claudeCard = scanned.find((a) => a.id === 'claude')
    assert.equal(claudeCard?.installed, false)
    assert.equal(claudeCard?.probeStatus, 'refused')
    assert.match(claudeCard?.upgradeHint ?? '', /@anthropic-ai\/claude-code/)
    assert.ok(
      claudeCard?.diagnostics?.some((d) => d.code === 'cli_probe_refused'),
      `expected cli_probe_refused diagnostic on claude, got: ${JSON.stringify(claudeCard?.diagnostics)}`,
    )

    const extraCard = scanned.find((a) => a.id === 'claude-broken')
    assert.equal(extraCard?.installed, false)
    assert.equal(extraCard?.probeStatus, 'refused')
    assert.match(extraCard?.upgradeHint ?? '', /@anthropic-ai\/claude-code/)
    assert.ok(
      extraCard?.diagnostics?.some((d) => d.code === 'cli_probe_refused'),
      `expected cli_probe_refused diagnostic on extra structured profile, got: ${JSON.stringify(extraCard?.diagnostics)}`,
    )
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 1 Fix #1 & #4: AgentScanResultSchema.parse() validates clamped scanHostCliAgents() + >120 cap + structured profile authCheck + upgradeHint only on outdated/too_old', async () => {
  if (process.platform === 'win32') return
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-r1-scan-clamp-'))
  const hub = await FakeHub.start()
  try {
    const binDir = join(dir, 'bin')
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    // Supported claude (>=2.0.0) -> upgradeHint MUST be undefined
    const claudeBin = join(binDir, 'claude')
    writeFileSync(claudeBin, '#!/bin/sh\necho "2.1.141 (Claude Code)"\n')
    chmodSync(claudeBin, 0o755)

    // Outdated codex (<0.136.0) -> upgradeHint MUST be present
    const codexBin = join(binDir, 'codex')
    writeFileSync(codexBin, '#!/bin/sh\necho "codex-cli 0.120.0"\n')
    chmodSync(codexBin, 0o755)

    // Custom structured profile with declarative authCheck returning signed out!
    const corpBin = join(binDir, 'claude-corp')
    writeFileSync(
      corpBin,
      `#!/bin/sh
if [ "$1" = "whoami" ]; then
  echo "ERROR: not logged in to corp SSO" >&2
  exit 1
fi
echo "2.1.100 (Claude Code)"
`,
    )
    chmodSync(corpBin, 0o755)

    // Custom structured profile with declarative authCheck returning signed in!
    const corpOkBin = join(binDir, 'codex-corp')
    writeFileSync(
      corpOkBin,
      `#!/bin/sh
if [ "$1" = "auth-check" ]; then
  echo "Authenticated as alice@corp.example"
  exit 0
fi
echo "codex-cli 0.175.0"
`,
    )
    chmodSync(corpOkBin, 0o755)

    const longCmd = `${binDir}/${'z'.repeat(420)}`
    const profiles: AgentProfileConfig[] = [
      {
        id: 'claude-corp',
        name: `CorpClaude_${'N'.repeat(260)}`,
        extends: 'claude',
        command: corpBin,
        loginHint: `Login hint ${'L'.repeat(550)}`,
        loginCommand: `claude-corp login ${'C'.repeat(350)}`,
        resumeCommand: `claude-corp resume {{sessionId}} ${'R'.repeat(350)}`,
        installHint: `Install corp ${'I'.repeat(550)}`,
        authCheck: {
          args: ['whoami'],
          signedOutPattern: 'not logged in',
        },
      },
      {
        id: 'codex-corp',
        name: 'Corp Codex',
        extends: 'codex',
        command: corpOkBin,
        authCheck: {
          args: ['auth-check'],
          signedInPattern: 'Authenticated as',
        },
      },
      {
        id: 'claude-oversized-missing',
        name: `Missing_${'M'.repeat(260)}`,
        extends: 'claude',
        command: longCmd,
        loginHint: 'H'.repeat(600),
        loginCommand: 'L'.repeat(400),
        resumeCommand: 'R'.repeat(400),
        installHint: 'I'.repeat(600),
      },
    ]

    const scanned = await scanHostCliAgents({
      homeDir,
      searchPath: binDir,
      extraSearchDirs: [binDir],
      skipShellRefresh: true,
      includeMissing: true,
      profiles,
    })

    // Also verify clampScannedDeviceAgent directly clamps oversized args (>40 items, >400 chars each) & command (>400 chars)
    const clampedOversized = clampScannedDeviceAgent({
      id: 'custom-long-args',
      name: `CustomACP_${'A'.repeat(260)}`,
      command: `cmd_${'X'.repeat(450)}`,
      args: Array.from({ length: 45 }, (_, i) => `arg_${i}_${'Y'.repeat(450)}`),
      installed: false,
      selected: false,
      loginHint: 'L'.repeat(600),
      loginCommand: 'C'.repeat(400),
      resumeCommand: 'R'.repeat(400),
      installHint: 'I'.repeat(600),
      upgradeHint: 'U'.repeat(400),
      version: 'V'.repeat(300),
      minimumVersion: 'M'.repeat(200),
      compatWarning: 'W'.repeat(600),
      error: 'E'.repeat(300),
      diagnostics: Array.from({ length: 20 }, (_, i) => ({
        code: `code_${i}_${'K'.repeat(100)}`,
        level: 'warn' as const,
        message: `msg_${'M'.repeat(400)}`,
        at: -1,
        detail: { big: 'B'.repeat(400) },
      })),
    })

    // Every card must pass AgentScanResultSchema.parse()
    const parsedScan = AgentScanResultSchema.parse({
      agents: [...scanned, clampedOversized].slice(0, 120),
      enabledIds: [],
      cliHomeDir: homeDir,
      scannedAt: Date.now(),
    })

    const claudeCard = parsedScan.agents.find((a) => a.id === 'claude')
    assert.equal(claudeCard?.compatStatus, 'supported')
    assert.equal(claudeCard?.upgradeHint, undefined, 'supported claude must omit upgradeHint')

    const codexCard = parsedScan.agents.find((a) => a.id === 'codex')
    assert.equal(codexCard?.compatStatus, 'too_old')
    assert.match(codexCard?.upgradeHint ?? '', /@openai\/codex/, 'too_old codex must include upgradeHint')

    const corpCard = parsedScan.agents.find((a) => a.id === 'claude-corp')
    assert.ok(corpCard)
    assert.equal(corpCard.installed, true)
    assert.equal(corpCard.signedIn, 'no', 'structured profile authCheck must report signedIn=no')
    assert.equal(corpCard.readiness, 'needs_login', 'structured profile authCheck signed out must set readiness=needs_login')
    assert.equal(corpCard.configured, false)
    assert.ok(corpCard.name.length <= 200)
    assert.ok((corpCard.loginHint?.length ?? 0) <= 500)
    assert.ok((corpCard.loginCommand?.length ?? 0) <= 300)
    assert.ok((corpCard.resumeCommand?.length ?? 0) <= 300)
    assert.ok((corpCard.installHint?.length ?? 0) <= 500)

    const corpOkCard = parsedScan.agents.find((a) => a.id === 'codex-corp')
    assert.equal(corpOkCard?.installed, true)
    assert.equal(corpOkCard?.signedIn, 'yes', 'structured profile authCheck must report signedIn=yes')
    assert.equal(corpOkCard?.readiness, 'ready')

    const missingOversized = parsedScan.agents.find((a) => a.id === 'claude-oversized-missing')
    assert.ok(missingOversized)
    assert.ok((missingOversized.command?.length ?? 0) <= 400)

    assert.equal(clampedOversized.name.length, 200)
    assert.equal(clampedOversized.command?.length, 400)
    assert.equal(clampedOversized.args?.length, 40)
    assert.ok((clampedOversized.args ?? []).every((a) => a.length <= 400))
    assert.equal(clampedOversized.diagnostics?.length, 16)

    // DeviceNode.scanCliAgents caps >120 agents to <= 120 so AgentScanResultSchema.parse() succeeds
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'cap-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [],
      cliAgentHost: {
        enabled: true,
        scanImpl: async () =>
          Array.from({ length: 145 }, (_, i) => ({
            id: `agent-${i}`,
            name: `Agent_${i}_${'N'.repeat(250)}`,
            command: `cmd_${'C'.repeat(450)}`,
            installed: true,
            selected: false,
          })),
      },
      backoff: { baseMs: 20, capMs: 100 },
    })
    const cappedResult = await node.scanCliAgents({ force: true })
    assert.equal(cappedResult.agents.length, 120, 'scanCliAgents must cap agents at 120')
    assert.doesNotThrow(() => AgentScanResultSchema.parse(cappedResult))
  } finally {
    clearCliVersionCaches()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 1 Fix #2: node.session.configure acquires write lease BEFORE adapter.configure(), preserves prevModeId/prevPlanMode on deferred configure, and verifies lease on mode_changed flush', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-r1-lease-defer-')))
  const hub = await FakeHub.start()
  try {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    let emitter!: DraftEmitter
    let sessionRunning = true
    let configureCalls = 0
    const configureHistory: Array<Record<string, unknown>> = []
    let configureBehavior: 'deferred' | 'reject-hot' | 'throw' | 'ok' = 'deferred'

    const adapter: AgentAdapter = {
      kind: 'acp:hermes',
      async detect() { return { found: true, signedIn: 'yes', version: '0.28.0', probeStatus: 'ok' } },
      async listModels() { return [{ id: 'm1', name: 'M1' }] },
      capabilities() {
        return {
          fork: 'none',
          ask: ['digest'],
          steer: false,
          queue: { supported: true, durable: false },
          withdraw: true,
          discover: false,
          planMode: true,
        }
      },
      async open(opts) {
        emitter = new DraftEmitter(opts.sessionId)
        return {
          sessionId: opts.sessionId,
          engineRef: () => 'hermes_lease_1',
          whenEngineRef: async () => 'hermes_lease_1',
          state: () => (sessionRunning ? 'running' : 'idle'),
          canSteer: () => false,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: (cb) => emitter.onEvent(cb),
          async prompt() {},
          async cancel() {},
          async answer() { return false },
          async close() {},
        }
      },
      async configure(opts) {
        configureCalls++
        configureHistory.push({ ...opts })
        if (configureBehavior === 'throw') throw new Error('adapter exploded')
        if (configureBehavior === 'reject-hot') return { hotSwitched: false }
        if (configureBehavior === 'ok') return { hotSwitched: true, modeId: 'ask', planMode: true }
        return { hotSwitched: true, deferred: true, modeId: 'workspace_session', planMode: false }
      },
      async dispose() {},
    }

    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'lease-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ id: 'hermes', name: 'Hermes', adapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-r1-lease')
    await node.link.pair('pair-r1-lease')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      await hub.call('node.session.open', {
        sessionId: 'ses_lease_1',
        agentId: 'hermes',
        mode: 'new',
        cwd: workspace,
        writes: false,
        permissionMode: 'read',
        modeId: 'ask',
        planMode: true,
      })

      const origAcquire = node.leases.acquire.bind(node.leases)
      let failAcquire = true
      node.leases.acquire = (cwd, sid, ttl) => {
        if (failAcquire) throw new ProtocolError('E_CONFLICT', 'workspace lease held by another session')
        return origAcquire(cwd, sid, ttl)
      }

      // 1. Lease conflict MUST reject BEFORE calling adapter.configure()!
      configureCalls = 0
      await assert.rejects(
        () => hub.call('node.session.configure', { sessionId: 'ses_lease_1', permissionMode: 'write', modeId: 'workspace_session' }),
        (e: { code?: string }) => e?.code === 'E_CONFLICT',
      )
      assert.equal(configureCalls, 0, 'adapter.configure() must NOT be invoked when lease acquire fails')
      assert.equal(node.sessionMeta('ses_lease_1')?.permissionMode, 'read')
      assert.equal(node.sessionMeta('ses_lease_1')?.writes, false)
      assert.equal(node.sessionMeta('ses_lease_1')?.modeId, 'ask')

      // 2. When adapter.configure() throws or returns { hotSwitched: false }, newly-acquired lease is rolled back cleanly!
      failAcquire = false
      configureBehavior = 'throw'
      await assert.rejects(
        () => hub.call('node.session.configure', { sessionId: 'ses_lease_1', permissionMode: 'write' }),
      )
      assert.equal(node.leases.get(workspace, 'ses_lease_1'), undefined, 'pre-acquired lease must roll back when adapter.configure() throws')

      configureBehavior = 'reject-hot'
      await assert.rejects(
        () => hub.call('node.session.configure', { sessionId: 'ses_lease_1', permissionMode: 'write' }),
        (e: { code?: string }) => e?.code === 'E_CONFLICT',
      )
      assert.equal(node.leases.get(workspace, 'ses_lease_1'), undefined, 'pre-acquired lease must roll back when adapter returns hotSwitched:false')

      // 3. Deferred upgrade preserves prevModeId ('ask') and prevPlanMode (true) until flush!
      configureBehavior = 'deferred'
      const deferredRes = await hub.call('node.session.configure', {
        sessionId: 'ses_lease_1',
        permissionMode: 'write',
        modeId: 'workspace_session',
        planMode: false,
      })
      assert.equal(deferredRes.session.permissionMode, 'read', 'deferred upgrade must keep old permissionMode until flush')
      assert.equal(deferredRes.session.writes, false, 'deferred upgrade must keep writes=false until flush')
      assert.equal(deferredRes.session.modeId, 'ask', 'deferred upgrade must NOT persist new modeId prematurely')
      assert.equal(deferredRes.session.planMode, true, 'deferred upgrade must NOT persist new planMode prematurely')

      // 4a. If lease acquisition fails on flush (mode_changed), revert adapter back to 'read' & emit notice!
      //     (Use non-deferred revert so the live session stays open for 4b; deferred revert fail-closed is tested in R3A P1-5.)
      configureBehavior = 'ok'
      failAcquire = true
      configureHistory.length = 0
      emitter.emit({ kind: 'mode_changed', modeId: 'workspace_session', planMode: false, permissionMode: 'write' })
      await waitFor(
        () => hub.eventsOf('ses_lease_1').some((e) => e.draft.kind === 'notice' && (e.draft as { code?: string }).code === 'E_LEASE_CONFLICT'),
        3_000,
        'lease conflict notice on flush',
      )
      assert.equal(node.sessionMeta('ses_lease_1')?.permissionMode, 'read', 'failed lease on flush must stay read-only')
      assert.equal(node.sessionMeta('ses_lease_1')?.writes, false)
      assert.equal(node.sessionMeta('ses_lease_1')?.modeId, 'ask')
      assert.ok(
        configureHistory.some((c) => c.permissionMode === 'read'),
        'failed lease on flush must revert adapter back to read',
      )

      // 4b. When lease succeeds on flush (mode_changed), writes flips to true & modeId/permissionMode commit!
      failAcquire = false
      emitter.emit({ kind: 'mode_changed', modeId: 'workspace_session', planMode: false, permissionMode: 'write' })
      await waitFor(() => node.sessionMeta('ses_lease_1')?.writes === true, 3_000, 'writes updated on flush')
      assert.equal(node.sessionMeta('ses_lease_1')?.permissionMode, 'write')
      assert.equal(node.sessionMeta('ses_lease_1')?.modeId, 'workspace_session')
      assert.equal(node.sessionMeta('ses_lease_1')?.planMode, false)
      assert.ok(node.leases.get(workspace, 'ses_lease_1'), 'lease must be held after flush')
      sessionRunning = false
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 1 Fix #3: DeviceNode clamps AgentDecl.engine.version to <= 100 chars and bounds diagnostic at & detail strings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-r1-ver100-'))
  const hub = await FakeHub.start()
  try {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    const adapter: AgentAdapter = {
      kind: 'claude',
      async detect() {
        const diagnostics: CliDiagnostic[] = [
          {
            code: 'diag_bounds_test',
            level: 'warn',
            message: 'Diagnostic bounds test',
            at: -42.7,
            detail: {
              longText: 'D'.repeat(450),
              nested: { inner: 'N'.repeat(350) },
            },
          },
          {
            code: 'diag_float_at',
            level: 'info',
            message: 'Fractional timestamp test',
            at: 1700000000123.9,
            detail: { ok: 'short' },
          },
        ]
        return {
          found: true,
          signedIn: 'yes',
          version: `2.1.141-${'v'.repeat(180)}`,
          probeStatus: 'ok',
          diagnostics,
        }
      },
      async listModels() { return [{ id: 'sonnet', name: 'Sonnet' }] },
      capabilities() {
        return { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }
      },
      async open() { throw new Error('unused') },
      async dispose() {},
    }

    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'ver100-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ id: 'claude', name: 'Claude Code', adapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-ver100')
    await node.link.pair('pair-ver100')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      const agents = ((hub.hellos.at(-1) as { node?: { agents?: unknown[] } })?.node?.agents ?? [])
      const parsed = AgentDeclSchema.parse(agents.find((a: any) => a.id === 'claude'))
      assert.ok(parsed.engine.version && parsed.engine.version.length <= 100, `engine.version must be <= 100 chars, got ${parsed.engine.version?.length}`)
      const dNeg = parsed.engine.diagnostics?.find((d) => d.code === 'diag_bounds_test')
      assert.ok(dNeg)
      assert.equal(dNeg.at, undefined, 'negative item.at must be omitted')
      assert.equal((dNeg.detail?.['longText'] as string)?.length, 200, 'detail string must be clamped to 200 chars')
      assert.equal(((dNeg.detail?.['nested'] as Record<string, unknown>)?.['inner'] as string)?.length, 200, 'nested detail string must be clamped to 200 chars')
      const dFloat = parsed.engine.diagnostics?.find((d) => d.code === 'diag_float_at')
      assert.equal(dFloat?.at, 1700000000123, 'fractional positive at must be truncated to integer')
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 1 Fix #5: SshTransport uses declarative namesakePolicy, checks [ -f "$p" ] && [ -x "$p" ], rejects non-path AGENT rows, and POSIX timeout leaves zero orphan sleep', async () => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'aa-r1-ssh-hard-'))
  try {
    const ideDir = join(dir, 'Antigravity.app', 'Contents', 'MacOS')
    const realBinDir = join(dir, 'real-bin')
    mkdirSync(ideDir, { recursive: true })
    mkdirSync(realBinDir, { recursive: true })

    // 1. Custom profile extending `antigravity` inherits namesakePolicy: 'exclude_antigravity_ide'
    const ideAgyCanary = join(ideDir, 'agy-canary')
    writeFileSync(ideAgyCanary, '#!/bin/sh\necho "agy 1.6.0"\n')
    chmodSync(ideAgyCanary, 0o755)
    const realAgyCanary = join(realBinDir, 'agy-canary')
    writeFileSync(realAgyCanary, '#!/bin/sh\necho "agy 1.6.8"\n')
    chmodSync(realAgyCanary, 0o755)

    // 2. Verify probe script guards non-namesake `command -v` with `[ -f "$p" ] && [ -x "$p" ]` AND ignores non-path `AGENT` rows!
    const capturedScriptPath = join(dir, 'captured-script.txt')
    const fakeSsh = join(dir, 'fake-ssh-r1.sh')
    writeFileSync(
      fakeSsh,
      `#!/bin/sh
for last; do :; done
printf '%s' "$last" > "${capturedScriptPath}"
# Inject a bogus non-path AGENT row (e.g. from shell builtin/alias) alongside real execution!
printf 'AGENT\\tcodex\\tbuiltin-codex-not-a-path\\t0.175.0\\n'
HOME="${dir}" PATH="${ideDir}:${realBinDir}:/usr/bin:/bin" /bin/sh -c "$last"
`,
    )
    chmodSync(fakeSsh, 0o755)

    const transport = new SshTransport({
      id: 'ssh-r1-hard',
      displayName: 'Hardened Box',
      host: 'hard.internal',
      sshBinary: fakeSsh,
      disableControlMaster: true,
    })

    const probed = await transport.probeHost([], [
      { id: 'antigravity-canary', name: 'AGY Canary', extends: 'antigravity', command: 'agy-canary' },
    ])
    assert.equal(probed.ok, true)

    // Custom profile extending antigravity must inherit namesakePolicy and skip IDE launcher!
    const canary = probed.agents.find((a) => a.id === 'antigravity-canary')
    assert.equal(canary?.installed, true)
    assert.equal(canary?.path, realAgyCanary, 'namesakePolicy must exclude IDE launcher for extended antigravity profile')

    // Bogus non-path `AGENT\tcodex\tbuiltin-codex-not-a-path\t0.175.0` row MUST be rejected!
    const codex = probed.agents.find((a) => a.id === 'codex')
    assert.equal(codex?.installed, false, 'non-path AGENT row must be rejected')

    // Verify captured probe script is wrapped via shell-agnostic `exec /bin/sh -c` and checks `[ -f "$p" ] && [ -x "$p" ]`
    const rawCaptured = readFileSync(capturedScriptPath, 'utf8')
    assert.ok(rawCaptured.startsWith('exec /bin/sh -c '), 'SSH execShell must wrap POSIX scripts for non-POSIX remote login shells')
    const b64Match = /printf %s ([A-Za-z0-9+/=]+)/.exec(rawCaptured)
    assert.ok(b64Match?.[1], 'wrapped SSH probe script must embed base64 POSIX payload')
    const capturedScript = Buffer.from(b64Match[1], 'base64').toString('utf8')
    assert.ok(
      capturedScript.includes('if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then'),
      'non-namesake command -v branch must guard with [ -f "$p" ] && [ -x "$p" ]',
    )
    // Verify REMOTE_AGENT_BIN_DIRS includes ACP_LAUNCH_SPECS dirs (e.g. .opencode/bin, .hermes/bin, .dsh/bin)
    assert.ok(capturedScript.includes('$HOME/.opencode/bin'))
    assert.ok(capturedScript.includes('$HOME/.hermes/bin'))
    assert.ok(capturedScript.includes('$HOME/.dsh/bin'))

    // 3. Verify POSIX sh timeout fallback kills its `sleep` child immediately on fast command completion!
    const posixSleepDir = join(dir, 'posix-only-bin')
    mkdirSync(posixSleepDir, { recursive: true })
    const sleepPidFile = join(dir, 'sleep-pid.txt')
    // Tiny sleep wrapper that records its own PID before exec'ing real /bin/sleep
    writeFileSync(
      join(posixSleepDir, 'sleep'),
      `#!/bin/sh\necho "$$" > "${sleepPidFile}"\nexec /bin/sleep "$@"\n`,
    )
    chmodSync(join(posixSleepDir, 'sleep'), 0o755)
    // Extract the `_aa_run_to` definition by sourcing only the timeout setup with PATH restricted to posixSleepDir (no timeout/gtimeout/perl/python3!)
    const timeoutSnippet = capturedScript.slice(
      capturedScript.indexOf('_aa_to=""'),
      capturedScript.indexOf('; _aa_sh='),
    )
    assert.ok(timeoutSnippet.includes('_aa_sp='), 'POSIX timeout fallback must record sleep child PID')
    execFileSync(
      '/bin/sh',
      ['-c', `PATH="${posixSleepDir}" ; ${timeoutSnippet}; _aa_run_to 30 /bin/sh -c 'exit 0'`],
      { timeout: 5_000 },
    )
    // Give OS a brief tick to reap the killed sleep child if one spawned
    if (existsSync(sleepPidFile)) {
      const spid = Number.parseInt(readFileSync(sleepPidFile, 'utf8').trim(), 10)
      if (Number.isFinite(spid) && spid > 1) {
        await new Promise((r) => setTimeout(r, 150))
        let alive = false
        try { process.kill(spid, 0); alive = true } catch { alive = false }
        if (alive) {
          try { process.kill(spid, 'SIGKILL') } catch { /* ignore */ }
        }
        assert.equal(alive, false, `POSIX timeout fallback left orphan sleep PID ${spid} running!`)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 2 Fix 4a & 4d: deferred write-lease cancel & stale cleanup release lease, and failed async mode_changed revert closes session fail-closed', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-r2-lease-failclosed-')))
  const hub = await FakeHub.start()
  try {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    let emitter!: DraftEmitter
    let sessionRunning = true
    let closeCalls = 0
    const configureCalls: Array<Record<string, unknown>> = []
    let configureMode: 'deferred' | 'cancel-ok' | 'hot-false' | 'reject' = 'deferred'

    const adapter: AgentAdapter = {
      kind: 'acp:hermes',
      async detect() { return { found: true, signedIn: 'yes', version: '0.28.0', probeStatus: 'ok' } },
      async listModels() { return [{ id: 'm1', name: 'M1' }] },
      capabilities() {
        return { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false, planMode: true }
      },
      async open(opts) {
        emitter = new DraftEmitter(opts.sessionId)
        return {
          sessionId: opts.sessionId,
          engineRef: () => `eng_${opts.sessionId}`,
          whenEngineRef: async () => `eng_${opts.sessionId}`,
          state: () => (sessionRunning ? 'running' : 'idle'),
          canSteer: () => false,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: (cb) => emitter.onEvent(cb),
          async prompt() {},
          async cancel() {},
          async answer() { return false },
          async close() { closeCalls++ },
        }
      },
      async configure(opts) {
        configureCalls.push({ ...opts })
        if (configureMode === 'reject') throw new Error('revert rpc rejected')
        if (configureMode === 'hot-false') return { hotSwitched: false }
        if (configureMode === 'cancel-ok') return { hotSwitched: true }
        return { hotSwitched: true, deferred: true }
      },
      async dispose() {},
    }

    let noCfgEmitter!: DraftEmitter
    let noCfgCloseCalls = 0
    const noConfigureAdapter: AgentAdapter = {
      kind: 'acp:no-cfg',
      async detect() { return { found: true, signedIn: 'yes', version: '1.0.0', probeStatus: 'ok' } },
      async listModels() { return [{ id: 'm1', name: 'M1' }] },
      capabilities() {
        return { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false }
      },
      async open(opts) {
        noCfgEmitter = new DraftEmitter(opts.sessionId)
        return {
          sessionId: opts.sessionId,
          engineRef: () => `eng_${opts.sessionId}`,
          whenEngineRef: async () => `eng_${opts.sessionId}`,
          state: () => 'running',
          canSteer: () => false,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: (cb) => noCfgEmitter.onEvent(cb),
          async prompt() {},
          async cancel() {},
          async answer() { return false },
          async close() { noCfgCloseCalls++ },
        }
      },
      async dispose() {},
    }

    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'r2-lease-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [
        { id: 'hermes', name: 'Hermes', adapter },
        { id: 'no-cfg', name: 'NoCfg', adapter: noConfigureAdapter },
      ],
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-r2-lease')
    await node.link.pair('pair-r2-lease')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      await hub.call('node.session.open', {
        sessionId: 'ses_def_1',
        agentId: 'hermes',
        mode: 'new',
        cwd: workspace,
        writes: false,
        permissionMode: 'read',
        modeId: 'ask',
        planMode: true,
      })

      // 1. Deferred 'read' -> 'full' acquires write lease while writes stays false
      configureMode = 'deferred'
      const defRes = await hub.call('node.session.configure', {
        sessionId: 'ses_def_1',
        permissionMode: 'full',
        modeId: 'full_access',
        planMode: false,
      })
      assert.equal(defRes.session.permissionMode, 'read')
      assert.equal(defRes.session.writes, false)
      assert.ok(node.leases.get(workspace, 'ses_def_1'), 'deferred upgrade must pre-acquire write lease')

      // 1b. [R3A P1-4] Orthogonal deferred configure({ planMode: true }) must NOT prematurely release pendingDeferredWriteLease
      await hub.call('node.session.configure', {
        sessionId: 'ses_def_1',
        planMode: true,
      })
      assert.ok(node.leases.get(workspace, 'ses_def_1'), 'configure({ planMode: true }) must NOT drop pending deferred write lease')

      // 2. Cancelling the pending deferred upgrade via configure({ permissionMode: 'read' })
      //    MUST bypass !changed, reach adapter.configure(), and release the pre-acquired lease!
      configureCalls.length = 0
      configureMode = 'cancel-ok'
      const cancelRes = await hub.call('node.session.configure', {
        sessionId: 'ses_def_1',
        permissionMode: 'read',
      })
      assert.equal(configureCalls.length, 1, 'cancelling deferred upgrade must reach adapter.configure()')
      assert.equal(configureCalls[0]?.['permissionMode'], 'read')
      assert.equal(cancelRes.session.permissionMode, 'read')
      assert.equal(cancelRes.session.writes, false)
      assert.equal(node.leases.get(workspace, 'ses_def_1'), undefined, 'cancelling deferred upgrade must release write lease')

      // 3. Stale lease cleanup releases pendingDeferredWriteLease once session is idle
      configureMode = 'deferred'
      await hub.call('node.session.configure', {
        sessionId: 'ses_def_1',
        permissionMode: 'full',
      })
      assert.ok(node.leases.get(workspace, 'ses_def_1'), 'lease held while deferred upgrade pending')
      sessionRunning = false
      const released = node.releaseStaleLeases()
      assert.ok(released >= 1, 'releaseStaleLeases() must release pendingDeferredWriteLease')
      assert.equal(node.leases.get(workspace, 'ses_def_1'), undefined, 'stale cleanup must clear pending deferred lease')

      // 4a. Failed async mode_changed lease revert (adapter returns hotSwitched: false) closes session fail-closed!
      sessionRunning = true
      const origAcquire = node.leases.acquire.bind(node.leases)
      node.leases.acquire = () => { throw new ProtocolError('E_CONFLICT', 'held by other session') }
      configureMode = 'hot-false'
      closeCalls = 0
      emitter.emit({ kind: 'mode_changed', permissionMode: 'write', modeId: 'workspace_session', planMode: false })
      await waitFor(
        () => closeCalls === 1 && hub.eventsOf('ses_def_1').some((e) => e.draft.kind === 'notice' && (e.draft as { tone?: string; code?: string }).tone === 'error' && (e.draft as { code?: string }).code === 'E_LEASE_CONFLICT'),
        3_000,
        'fail-closed session close on hotSwitched:false revert',
      )
      assert.equal(node.sessionMeta('ses_def_1')?.writes, false)

      // 4a-ii. [R3A P1-5] Failed async mode_changed lease revert (adapter returns { hotSwitched: true, deferred: true }) MUST ALSO close session fail-closed!
      node.leases.acquire = origAcquire
      await hub.call('node.session.open', {
        sessionId: 'ses_def_deferred_revert',
        agentId: 'hermes',
        mode: 'new',
        cwd: workspace,
        writes: false,
        permissionMode: 'read',
      })
      node.leases.acquire = () => { throw new ProtocolError('E_CONFLICT', 'held by other session') }
      configureMode = 'deferred'
      closeCalls = 0
      emitter.emit({ kind: 'mode_changed', permissionMode: 'full', modeId: 'full_access', planMode: false })
      await waitFor(
        () => closeCalls === 1 && hub.eventsOf('ses_def_deferred_revert').some((e) => e.draft.kind === 'notice' && (e.draft as { tone?: string; code?: string }).tone === 'error' && (e.draft as { code?: string }).code === 'E_LEASE_CONFLICT'),
        3_000,
        'fail-closed session close on deferred revert',
      )
      assert.equal(node.sessionMeta('ses_def_deferred_revert')?.writes, false)

      // 4b. Failed async mode_changed lease revert (adapter configure() rejects) closes session fail-closed!
      node.leases.acquire = origAcquire
      await hub.call('node.session.open', {
        sessionId: 'ses_def_2',
        agentId: 'hermes',
        mode: 'new',
        cwd: workspace,
        writes: false,
        permissionMode: 'read',
      })
      node.leases.acquire = () => { throw new ProtocolError('E_CONFLICT', 'held by other session') }
      configureMode = 'reject'
      closeCalls = 0
      emitter.emit({ kind: 'mode_changed', permissionMode: 'full', modeId: 'full_access', planMode: false })
      await waitFor(
        () => closeCalls === 1 && hub.eventsOf('ses_def_2').some((e) => e.draft.kind === 'notice' && (e.draft as { tone?: string; code?: string }).tone === 'error' && (e.draft as { code?: string }).code === 'E_LEASE_CONFLICT'),
        3_000,
        'fail-closed session close on rejected revert',
      )
      assert.equal(node.sessionMeta('ses_def_2')?.writes, false)

      // 4c. Adapter without configure() closes session fail-closed immediately on mode_changed lease conflict!
      node.leases.acquire = origAcquire
      await hub.call('node.session.open', {
        sessionId: 'ses_nocfg_1',
        agentId: 'no-cfg',
        mode: 'new',
        cwd: workspace,
        writes: false,
        permissionMode: 'read',
      })
      node.leases.acquire = () => { throw new ProtocolError('E_CONFLICT', 'held by other session') }
      noCfgEmitter.emit({ kind: 'mode_changed', permissionMode: 'write', modeId: 'edit' })
      await waitFor(
        () => noCfgCloseCalls === 1 && hub.eventsOf('ses_nocfg_1').some((e) => e.draft.kind === 'notice' && (e.draft as { tone?: string; code?: string }).tone === 'error' && (e.draft as { code?: string }).code === 'E_LEASE_CONFLICT'),
        3_000,
        'fail-closed session close without adapter.configure',
      )
      assert.equal(node.sessionMeta('ses_nocfg_1')?.writes, false)
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 2 Fix 4b & 4c: configure preserves oldCwd lease on reopen conflict and preserves ladder-downgraded watcher.permissionMode', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-r2-cwd-ladder-')))
  const hub = await FakeHub.start()
  try {
    const homeDir = join(dir, 'home')
    const wsA = join(dir, 'ws-a')
    const wsB = join(dir, 'ws-b')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })

    const emitters = new Map<string, DraftEmitter>()
    let ladderTarget: 'write' | 'read' = 'write'

    const claudeLikeAdapter: AgentAdapter = {
      kind: 'claude',
      async detect() { return { found: true, signedIn: 'yes', version: '2.1.141', probeStatus: 'ok' } },
      async listModels() { return [{ id: 'sonnet', name: 'Sonnet' }] },
      capabilities() {
        return { fork: 'native', ask: ['fork'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, planMode: true }
      },
      async open(opts) {
        const em = new DraftEmitter(opts.sessionId)
        emitters.set(opts.sessionId, em)
        return {
          sessionId: opts.sessionId,
          engineRef: () => `claude_${opts.sessionId}`,
          whenEngineRef: async () => `claude_${opts.sessionId}`,
          state: () => 'idle',
          canSteer: () => true,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: (cb) => em.onEvent(cb),
          async prompt() {},
          async cancel() {},
          async answer() { return false },
          async close() {},
        }
      },
      async configure(opts) {
        const em = emitters.get(opts.sessionId)
        if (opts.permissionMode === 'full' && em) {
          if (ladderTarget === 'write') {
            em.emit({ kind: 'mode_changed', permissionMode: 'write', modeId: 'auto', planMode: false })
            return { hotSwitched: true, modeId: 'auto', planMode: false }
          }
          em.emit({ kind: 'mode_changed', permissionMode: 'read', modeId: 'plan', planMode: true })
          return { hotSwitched: true, modeId: 'plan', planMode: true }
        }
        return { hotSwitched: true }
      },
      async dispose() {},
    }

    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace: wsA },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'r2-cwd-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ id: 'claude', name: 'Claude Code', adapter: claudeLikeAdapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })

    hub.pairCodes.add('pair-r2-cwd')
    await node.link.pair('pair-r2-cwd')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')

      // 4c: ses_a holds wsA, ses_b holds wsB -> configure(ses_a, cwd: wsB) fails AND preserves ses_a's lease on wsA!
      await hub.call('node.session.open', {
        sessionId: 'ses_a',
        agentId: 'claude',
        mode: 'new',
        cwd: wsA,
        writes: true,
        permissionMode: 'write',
      })
      await hub.call('node.session.open', {
        sessionId: 'ses_b',
        agentId: 'claude',
        mode: 'new',
        cwd: wsB,
        writes: true,
        permissionMode: 'write',
      })
      assert.ok(node.leases.get(wsA, 'ses_a'))
      assert.ok(node.leases.get(wsB, 'ses_b'))

      // Simulate exclusive workspace lease conflict when ses_a attempts to acquire wsB held by ses_b
      const origAcquire = node.leases.acquire.bind(node.leases)
      node.leases.acquire = (cwd, sid, ttl) => {
        if (cwd === wsB && sid === 'ses_a' && node.leases.get(wsB, 'ses_b')) {
          throw new ProtocolError('E_WRITE_LEASE_TAKEN', 'workspace lease held by another session')
        }
        return origAcquire(cwd, sid, ttl)
      }

      try {
        await assert.rejects(
          () => hub.call('node.session.configure', { sessionId: 'ses_a', cwd: wsB }),
          (e: { code?: string }) => e?.code === 'E_WRITE_LEASE_TAKEN' || e?.code === 'E_CONFLICT',
        )
        assert.ok(node.leases.get(wsA, 'ses_a'), 'oldCwd lease on wsA MUST be restored after nextCwd lease conflict')
        assert.equal(node.sessionMeta('ses_a')?.cwd, wsA)
        assert.equal(node.sessionMeta('ses_a')?.writes, true)
      } finally {
        node.leases.acquire = origAcquire
      }

      // 4b: configure({ permissionMode: 'full' }) when adapter ladder downgrades to 'write' preserves 'write' (not 'full')!
      ladderTarget = 'write'
      const ladderWriteRes = await hub.call('node.session.configure', {
        sessionId: 'ses_a',
        permissionMode: 'full',
      })
      assert.equal(ladderWriteRes.session.permissionMode, 'write', 'ladder downgrade to write must NOT be overwritten with full')
      assert.equal(ladderWriteRes.session.writes, true)
      assert.equal(ladderWriteRes.session.modeId, 'auto')

      // 4b (read downgrade): read-only session requests 'full', adapter ladder downgrades back to 'read' ->
      // pre-acquired write lease must be released and permissionMode stays 'read'!
      const wsC = join(dir, 'ws-c')
      mkdirSync(wsC, { recursive: true })
      await hub.call('node.session.open', {
        sessionId: 'ses_c',
        agentId: 'claude',
        mode: 'new',
        cwd: wsC,
        writes: false,
        permissionMode: 'read',
        modeId: 'plan',
        planMode: true,
      })
      ladderTarget = 'read'
      const ladderReadRes = await hub.call('node.session.configure', {
        sessionId: 'ses_c',
        permissionMode: 'full',
      })
      assert.equal(ladderReadRes.session.permissionMode, 'read', 'ladder downgrade to read must keep permissionMode=read')
      assert.equal(ladderReadRes.session.writes, false)
      assert.equal(node.leases.get(wsC, 'ses_c'), undefined, 'pre-acquired lease must be released when ladder resolves to read')
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 2 Fix 2B P1-1 & P1-3: scanHostCliAgents and SshTransport honor profile.minimumVersions[] and profile.versionPattern', async () => {
  if (process.platform === 'win32') return
  clearCliVersionCaches()
  const dir = mkdtempSync(join(tmpdir(), 'aa-r2-minvers-pat-'))
  try {
    const binDir = join(dir, 'bin')
    mkdirSync(binDir, { recursive: true })

    // Built-in claude with bespoke version output (requires versionPattern) and multi-major minimumVersions[]
    const bespokeClaude = join(binDir, 'claude-corp')
    writeFileSync(bespokeClaude, '#!/bin/sh\necho "corp-claude-release#1.4.2"\n')
    chmodSync(bespokeClaude, 0o755)

    // Custom structured codex v2 (below major-2 floor 2.1.0 -> too_old with minimumVersion 2.1.0)
    const bespokeCodexV2 = join(binDir, 'codex-v2')
    writeFileSync(bespokeCodexV2, '#!/bin/sh\necho "corp-codex-tag=2.0.5"\n')
    chmodSync(bespokeCodexV2, 0o755)

    // Custom structured codex v1 (above major-1 floor 1.2.0 -> supported with minimumVersion 1.2.0)
    const bespokeCodexV1 = join(binDir, 'codex-v1')
    writeFileSync(bespokeCodexV1, '#!/bin/sh\necho "corp-codex-tag=1.3.0"\n')
    chmodSync(bespokeCodexV1, 0o755)

    const profiles: AgentProfileConfig[] = [
      {
        id: 'claude',
        command: bespokeClaude,
        versionPattern: 'corp-claude-release#(\\d+\\.\\d+\\.\\d+)',
        minimumVersions: ['1.5.0', '2.1.0'],
      },
      {
        id: 'codex-v2',
        name: 'Codex V2',
        extends: 'codex',
        command: bespokeCodexV2,
        versionPattern: 'corp-codex-tag=(\\d+\\.\\d+\\.\\d+)',
        minimumVersions: ['1.2.0', '2.1.0'],
      },
      {
        id: 'codex-v1',
        name: 'Codex V1',
        extends: 'codex',
        command: bespokeCodexV1,
        versionPattern: 'corp-codex-tag=(\\d+\\.\\d+\\.\\d+)',
        minimumVersions: ['1.2.0', '2.1.0'],
      },
    ]

    const scanned = await scanHostCliAgents({
      homeDir: dir,
      searchPath: binDir,
      extraSearchDirs: [binDir],
      skipShellRefresh: true,
      includeMissing: false,
      profiles,
    })

    const claudeCard = scanned.find((a) => a.id === 'claude')
    assert.equal(claudeCard?.installed, true)
    assert.equal(claudeCard?.version, '1.4.2')
    assert.equal(claudeCard?.compatStatus, 'too_old')
    assert.equal(claudeCard?.minimumVersion, '1.5.0')

    const codexV2Card = scanned.find((a) => a.id === 'codex-v2')
    assert.equal(codexV2Card?.installed, true)
    assert.equal(codexV2Card?.version, '2.0.5')
    assert.equal(codexV2Card?.compatStatus, 'too_old')
    assert.equal(codexV2Card?.minimumVersion, '2.1.0')

    const codexV1Card = scanned.find((a) => a.id === 'codex-v1')
    assert.equal(codexV1Card?.installed, true)
    assert.equal(codexV1Card?.version, '1.3.0')
    assert.equal(codexV1Card?.compatStatus, 'supported')
    assert.equal(codexV1Card?.minimumVersion, '1.2.0')

    // Verify SshTransport.probeHost also honors minimumVersions[] and versionPattern for structured profiles
    const fakeSsh = join(dir, 'fake-ssh-r2.sh')
    writeFileSync(
      fakeSsh,
      `#!/bin/sh
for last; do :; done
HOME="${dir}" PATH="${binDir}:/usr/bin:/bin" /bin/sh -c "$last"
`,
    )
    chmodSync(fakeSsh, 0o755)
    const transport = new SshTransport({
      id: 'ssh-r2-minvers',
      displayName: 'MinVers Box',
      host: 'minvers.internal',
      sshBinary: fakeSsh,
      disableControlMaster: true,
    })
    const sshRes = await transport.probeHost([], profiles)
    assert.equal(sshRes.ok, true)
    const sshClaude = sshRes.agents.find((a) => a.id === 'claude')
    assert.equal(sshClaude?.version, '1.4.2')
    assert.equal(sshClaude?.compatStatus, 'too_old')
    assert.equal(sshClaude?.minimumVersion, '1.5.0')
    const sshCodexV2 = sshRes.agents.find((a) => a.id === 'codex-v2')
    assert.equal(sshCodexV2?.version, '2.0.5')
    assert.equal(sshCodexV2?.compatStatus, 'too_old')
    assert.equal(sshCodexV2?.minimumVersion, '2.1.0')
    const sshCodexV1 = sshRes.agents.find((a) => a.id === 'codex-v1')
    assert.equal(sshCodexV1?.version, '1.3.0')
    assert.equal(sshCodexV1?.compatStatus, 'supported')
    assert.equal(sshCodexV1?.minimumVersion, '1.2.0')
  } finally {
    clearCliVersionCaches()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 4 [R4 P1-1 & P1-2]: resolveAgentNativeModeTier consults adapter.kind catalog before generic fallback, and blocked configure preserves live cfgRes.modeId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-r4-tier-'))
  const hub = await FakeHub.start()
  try {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const kimiOpenModes: string[] = []
    const kimiAdapter: AgentAdapter = {
      kind: 'acp:kimi',
      async detect() { return { found: true, signedIn: 'yes', version: '2.5.0', probeStatus: 'ok' } },
      async listModels() { return [{ id: 'k1', name: 'K1' }] },
      capabilities() { return { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      async open(opts) {
        kimiOpenModes.push(opts.mode ?? 'write')
        const em = new DraftEmitter(opts.sessionId)
        return {
          sessionId: opts.sessionId, engineRef: () => `k_${opts.sessionId}`, whenEngineRef: async () => `k_${opts.sessionId}`,
          state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
          onEvent: (cb) => em.onEvent(cb), async prompt() {}, async cancel() {}, async answer() { return false }, async close() {},
        }
      },
      async configure() { return { hotSwitched: true, blocked: true, modeId: 'default', planMode: false } },
      async dispose() {},
    }
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'r4-tier-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [{ id: 'kimi', name: 'Kimi', adapter: kimiAdapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    hub.pairCodes.add('pair-r4-tier')
    await node.link.pair('pair-r4-tier')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      // Kimi catalog: yolo -> 'write', auto -> 'full' (must NOT be short-circuited by undefined agent.kind!)
      const kYolo = await hub.call('node.session.open', { sessionId: 'ses_kimi_yolo', agentId: 'kimi', mode: 'new', cwd: workspace, writes: true, modeId: 'yolo' })
      assert.equal(kYolo.session.permissionMode, 'write', 'Kimi yolo with agent.kind=undefined must resolve via acp:kimi catalog to write')
      const kAuto = await hub.call('node.session.open', { sessionId: 'ses_kimi_auto', agentId: 'kimi', mode: 'new', cwd: workspace, writes: true, modeId: 'auto' })
      assert.equal(kAuto.session.permissionMode, 'full', 'Kimi auto with agent.kind=undefined must resolve via acp:kimi catalog to full')
      assert.deepEqual(kimiOpenModes, ['write', 'full'])

      // R4 P1-2: configure({ permissionMode: 'read', modeId: 'auto' }) returning { hotSwitched: true, blocked: true, modeId: 'default' }
      // MUST keep live modeId 'default' instead of overwriting with stale prevModeId 'auto'!
      const downgraded = await hub.call('node.session.configure', { sessionId: 'ses_kimi_auto', permissionMode: 'read', modeId: 'auto' })
      assert.equal(downgraded.session.permissionMode, 'read')
      assert.equal(downgraded.session.writes, false)
      assert.equal(downgraded.session.modeId, 'default', 'blocked configure must preserve live cfgRes.modeId rather than reverting to stale prevModeId')
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Final Audit] SSH csh/tcsh shell-agnostic wrapper, diagnostic secret redaction, ACP scan failure diagnostics, and node.agent.set_enabled hot-detach session & lease cleanup', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-final-e2e-')))
  const hub = await FakeHub.start()
  try {
    // 1) wrapPosixScriptForAnyRemoteShell works verbatim under /bin/sh, /bin/csh, /bin/tcsh with piped stdin
    if (process.platform !== 'win32') {
      const wrapped = wrapPosixScriptForAnyRemoteShell('IFS= read -r _line\nprintf "ECHO:%s\\n" "$_line"')
      for (const sh of ['/bin/sh', '/bin/csh', '/bin/tcsh']) {
        if (!existsSync(sh)) continue
        const out = execFileSync(sh, ['-c', wrapped], { input: 'secret-free-payload!\n', encoding: 'utf8', timeout: 5_000 })
        assert.equal(out.trim(), 'ECHO:secret-free-payload!', `wrapped POSIX script must succeed under ${sh}`)
      }
    }

    // 2) Diagnostic secret redaction in CliDiagnosticsCollector & redactDiagnosticText
    const collector = new CliDiagnosticsCollector()
    collector.record(
      'probe_error',
      'error',
      'Failed with Authorization: Bearer sk-ant-api03-SECRETTOKEN1234567890 and https://admin:s3cr3tpass@corp.example/api',
      { token: 'tok_live_9876543210abcdef', nested: { auth: 'Basic dXNlcjpwYXNz' } },
    )
    const serialized = JSON.stringify(collector.snapshot())
    assert.equal(serialized.includes('SECRETTOKEN1234567890'), false, 'Bearer/sk-ant token must be redacted in diagnostics')
    assert.equal(serialized.includes('s3cr3tpass'), false, 'URL credentials must be redacted in diagnostics')
    assert.equal(serialized.includes('tok_live_9876543210abcdef'), false, 'tok_* secret must be redacted in diagnostic detail')
    assert.equal(serialized.includes('dXNlcjpwYXNz'), false, 'Basic auth token must be redacted in diagnostic detail')
    assert.equal(redactDiagnosticText('api_key=mySuperSecret1234').includes('mySuperSecret1234'), false)

    // 3) scanHostCliAgents emits failure diagnostics for broken installed ACP binary
    const brokenBinDir = join(dir, 'broken-bin')
    mkdirSync(brokenBinDir, { recursive: true })
    const brokenAgy = join(brokenBinDir, 'agy')
    writeFileSync(brokenAgy, '#!/bin/sh\necho "fatal: missing libfoo Bearer sk-ant-api03-LEAKED999999" >&2\nexit 1\n')
    chmodSync(brokenAgy, 0o755)
    const scan = await scanHostCliAgents({
      homeDir: dir,
      searchPath: brokenBinDir,
      extraSearchDirs: [brokenBinDir],
      skipShellRefresh: true,
      force: true,
    })
    const agyCard = scan.find((a) => a.id === 'antigravity')
    assert.ok(agyCard, 'antigravity card must exist in scanHostCliAgents')
    assert.equal(agyCard.installed, false)
    assert.ok(agyCard.path, 'broken agy path should be preserved')
    assert.ok((agyCard.diagnostics ?? []).length > 0, 'broken ACP CLI must emit probe failure diagnostics')
    assert.equal(JSON.stringify(agyCard.diagnostics).includes('LEAKED999999'), false, 'ACP failure diagnostic must redact secrets')

    // 4) DeviceNode node.agent.set_enabled hot-detach closes active sessions & releases write-leases!
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    let closedCount = 0
    let disposedCount = 0
    let openCount = 0
    const dynAdapter: AgentAdapter = {
      kind: 'acp:cursor',
      async detect() { return { found: true, signedIn: 'yes', version: '2026.12.01', probeStatus: 'ok' } },
      async listModels() { return [{ id: 'auto', name: 'Auto' }] },
      capabilities() { return { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      async open(opts) {
        openCount++
        const em = new DraftEmitter(opts.sessionId)
        let isRunning = false
        return {
          sessionId: opts.sessionId, engineRef: () => `cur_${opts.sessionId}`, whenEngineRef: async () => `cur_${opts.sessionId}`,
          state: () => (isRunning ? 'running' : 'idle'), canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
          onEvent: (cb) => em.onEvent(cb),
          async prompt() { isRunning = true; em.emit({ kind: 'turn_started' }) },
          async cancel() {},
          async answer() { return false },
          async close() {
            closedCount++
            if (isRunning) {
              isRunning = false
              em.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
            }
          },
        }
      },
      async dispose() { disposedCount++ },
    }
    const locations = resolveLocations({
      homeDir,
      userDataDir: join(dir, 'shell'),
      args: { home: join(dir, 'data'), vault: join(dir, 'vault'), workspace },
    })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(dir, 'state'),
      locations,
      homeDir,
      store: fileTokenStore(join(dir, 'state', 'token.json')),
      device: { name: 'detach-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.2.0' } },
      agents: [],
      cliAgentHost: {
        enabled: true,
        scanImpl: async () => [
          { id: 'cursor', name: 'Cursor', kind: 'acp' as const, installed: true, selected: true, readiness: 'ready' as const, version: '2026.12.01' },
        ],
        buildAgentImpl: (id: string) => {
          if (id === 'cursor') return { id: 'cursor', name: 'Cursor', kind: 'cli' as const, adapter: dynAdapter }
          throw new Error(`unexpected id ${id}`)
        },
      },
      backoff: { baseMs: 20, capMs: 100 },
    })
    hub.pairCodes.add('pair-detach')
    await node.link.pair('pair-detach')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
      await hub.call('node.agent.set_enabled', { ids: ['cursor'] })
      await hub.call('node.session.open', { sessionId: 'ses_dyn_1', agentId: 'cursor', mode: 'new', cwd: workspace, writes: true })
      await hub.call('node.session.send', { sessionId: 'ses_dyn_1', inputId: '11111111-1111-4111-8111-111111119101', text: 'working' })
      await waitFor(() => (hub.events.get('ses_dyn_1') ?? []).some((e) => e.draft.kind === 'turn_started'), 4_000, 'dyn turn started')
      assert.equal(node.leases.get(workspace)?.sessionId, 'ses_dyn_1', 'write lease must be held by ses_dyn_1')

      // Hot-disable cursor -> must emit turn_ended{aborted} BEFORE detaching r.off, close ses_dyn_1, release write lease, and dispose adapter
      await hub.call('node.agent.set_enabled', { ids: [] })
      assert.equal(closedCount, 1, 'hot-detach must close active sessions on disabled dynamic agent')
      assert.equal(disposedCount, 1, 'hot-detach must dispose disabled dynamic agent adapter')
      assert.equal(node.leases.get(workspace), undefined, 'hot-detach must release write lease held by disabled agent session')
      await waitFor(
        () => (hub.events.get('ses_dyn_1') ?? []).some((e) => e.draft.kind === 'turn_ended' && e.draft.outcome.kind === 'aborted'),
        4_000,
        'hot-detach must deliver turn_ended{aborted} to Hub before detaching r.off',
      )
      // Subsequent send on detached session MUST fail with E_AGENT_UNAVAILABLE instead of resurrecting disposed adapter!
      const opensBefore = openCount
      await assert.rejects(
        () => hub.call('node.session.send', { sessionId: 'ses_dyn_1', inputId: '11111111-1111-4111-8111-111111119102', text: 'after detach' }),
        (err: any) => err?.code === 'E_AGENT_UNAVAILABLE',
      )
      assert.equal(openCount, opensBefore, 'hot-detached session must NEVER reopen disposed adapter')
    } finally {
      await node.stop()
    }

    // 5) [A4 P1-A] Live agent-profiles.json reload via buildDynamicCliAgent + node.agent.recheck({ force: true })
    const reloadHome = join(dir, 'reload-home')
    const reloadAaHome = join(dir, 'reload-aa-home')
    const reloadBinDir = join(dir, 'reload-bin')
    mkdirSync(reloadHome, { recursive: true })
    mkdirSync(reloadAaHome, { recursive: true })
    mkdirSync(reloadBinDir, { recursive: true })
    const fakeCodexBin = join(reloadBinDir, 'codex')
    writeFileSync(fakeCodexBin, '#!/bin/sh\necho "codex-cli 0.130.0"\n')
    chmodSync(fakeCodexBin, 0o755)
    const profilesPath = join(reloadAaHome, 'agent-profiles.json')
    writeFileSync(profilesPath, JSON.stringify({
      profiles: [{ id: 'codex', minimumVersion: '0.136.0' }],
    }), 'utf8')
    const dynCodex = buildDynamicCliAgent('codex', {
      homeDir: reloadHome,
      aaHomeDir: reloadAaHome,
      defaultCwd: workspace,
      cliEnv: { PATH: reloadBinDir },
      extraSearchDirs: [reloadBinDir],
    })
    try {
      const d1 = await dynCodex.adapter.detect()
      assert.equal(d1.compatStatus, 'too_old', '0.130.0 must initially be too_old against minimumVersion 0.136.0')
      // Edit agent-profiles.json on disk to allow 0.130.0 via ignoreMinimumVersion: true!
      writeFileSync(profilesPath, JSON.stringify({
        profiles: [{ id: 'codex', minimumVersion: '0.136.0', ignoreMinimumVersion: true }],
      }), 'utf8')
      await dynCodex.adapter.refreshVersion?.()
      const d2 = await dynCodex.adapter.detect()
      assert.equal(d2.compatStatus, 'outdated', 'force refreshVersion must live-reload agent-profiles.json from aaHomeDir without restart')
    } finally {
      await dynCodex.adapter.dispose()
    }
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
