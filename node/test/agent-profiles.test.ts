/**
 * Comprehensive tests for:
 *  1. Declarative multi-version Agent Profile system (`agent-profiles.ts` + `acp-dialects.ts` + `registry.ts`)
 *  2. Antigravity (`agy`) auth detection (`parseAntigravityAuthStatus` + `authCheckArgs`)
 *  3. ACP `session_capabilities` snake_case + `session/fork` `cwd` + `versionRules` live launch args/capabilities
 *  4. `DeviceNode` dynamic capability sync (`onCapabilitiesChanged` -> `core.node.update`), runtime auth demotion
 *     (`Authentication required` -> `needs_login` -> auto-recovery), and manual `recheckAgents({ agentId })` re-probe.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KNOWN_PROFILE_BASE_IDS,
  buildDeclarativeAuthParser,
  clearAgentProfilesCache,
  compareCliVersions,
  createAcpAdapter,
  createDialectAcpAdapter,
  createRegisteredAdapter,
  getAcpAgentSpec,
  isKnownAgentId,
  isValidVersionRange,
  listCustomStructuredProfiles,
  loadAgentProfilesFile,
  matchesVersionRange,
  mergeAgentCapabilities,
  parseAntigravityAuthStatus,
  parseCliVersion,
  resolveAllAcpSpecs,
  resolveStructuredProfile,
  resolveVersionedAcpSpec,
  specFromCustomAcp,
  validateAgentProfile,
  validateCustomAcpAgent,
  type AgentProfileConfig,
} from '../src/adapters/index.ts'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, CatalogInfo } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

test('parseCliVersion, compareCliVersions, and matchesVersionRange handle semver, date versions, prereleases, and compound ranges', () => {
  const v1 = parseCliVersion('agy 1.5.25 (commit abcdef)')
  assert.deepEqual(v1, { major: 1, minor: 5, patch: 25, prerelease: [], raw: 'agy 1.5.25 (commit abcdef)' })

  const vDate = parseCliVersion('cursor-agent 2026.12.01-beta.2')
  assert.deepEqual(vDate, { major: 2026, minor: 12, patch: 1, prerelease: ['beta', 2], raw: 'cursor-agent 2026.12.01-beta.2' })

  const vTwo = parseCliVersion('v2.18')
  assert.deepEqual(vTwo, { major: 2, minor: 18, patch: 0, prerelease: [], raw: 'v2.18' })
  assert.equal(parseCliVersion('no-version-here'), undefined)

  assert.ok(compareCliVersions(parseCliVersion('1.5.25-beta.1')!, parseCliVersion('1.5.25')!) < 0)
  assert.ok(compareCliVersions(parseCliVersion('1.5.25-beta.2')!, parseCliVersion('1.5.25-beta.10')!) < 0)
  assert.equal(compareCliVersions(parseCliVersion('1.5.25')!, parseCliVersion('v1.5.25')!), 0)

  // Range operators
  assert.equal(matchesVersionRange('agy 1.5.25', '>=1.5.25'), true)
  assert.equal(matchesVersionRange('agy 1.5.24', '>=1.5.25'), false)
  assert.equal(matchesVersionRange('agy 1.5.25', '>=1.5.20 <1.6.0'), true)
  assert.equal(matchesVersionRange('agy 1.6.0', '>=1.5.20 <1.6.0'), false)
  assert.equal(matchesVersionRange('agy 1.4.0', '<1.5.0 || >=1.5.25'), true)
  assert.equal(matchesVersionRange('agy 1.5.10', '<1.5.0 || >=1.5.25'), false)
  assert.equal(matchesVersionRange('agy 1.5.25', '^1.5.0'), true)
  assert.equal(matchesVersionRange('agy 2.0.0', '^1.5.0'), false)
  assert.equal(matchesVersionRange('agy 1.5.99', '~1.5.20'), true)
  assert.equal(matchesVersionRange('agy 1.6.0', '~1.5.20'), false)
  assert.equal(matchesVersionRange('agy 1.5.25', '=1.5'), true)
  assert.equal(matchesVersionRange('agy 1.6.0', '=1.5'), false)
  assert.equal(matchesVersionRange('agy 1.9.9', '=1'), true)
  assert.equal(matchesVersionRange('agy 2.0.0', '=1'), false)
  assert.equal(matchesVersionRange(undefined, '*'), true)
  assert.equal(matchesVersionRange(undefined, '>=1.5.0'), false)

  assert.equal(isValidVersionRange('>=1.5.25 <2.0.0'), true)
  assert.equal(isValidVersionRange('>>>bad'), false)
  assert.equal(isValidVersionRange(''), false)
})

test('validateAgentProfile enforces safety rules while allowing built-in overrides and extends profiles', () => {
  // Built-in override without repeating command/name (including all 7 native* capability overrides)
  const override = validateAgentProfile(
    {
      id: 'antigravity',
      extraArgs: ['--sandbox'],
      capabilities: {
        nativeFs: true,
        nativeExec: true,
        nativeWeb: true,
        nativeBrowser: true,
        nativeSchedule: true,
        nativeReminder: false,
        nativeMonitor: true,
      },
      versionRules: [
        { whenVersion: '>=1.6.0', capabilities: { fork: 'native', imagePrompts: true, nativeBrowser: true } },
      ],
    },
    KNOWN_PROFILE_BASE_IDS,
  )
  assert.equal(override.id, 'antigravity')
  assert.deepEqual(override.extraArgs, ['--sandbox'])
  assert.equal(override.versionRules?.length, 1)
  assert.equal(override.capabilities?.nativeFs, true)
  assert.equal(override.capabilities?.nativeExec, true)
  assert.equal(override.capabilities?.nativeWeb, true)
  assert.equal(override.capabilities?.nativeBrowser, true)
  assert.equal(override.capabilities?.nativeSchedule, true)
  assert.equal(override.capabilities?.nativeReminder, false)
  assert.equal(override.capabilities?.nativeMonitor, true)

  // Non-boolean native* capability override must be rejected
  assert.throws(
    () => validateAgentProfile({ id: 'antigravity', capabilities: { nativeSchedule: 'yes' as unknown as boolean } }, KNOWN_PROFILE_BASE_IDS),
    (err: unknown) => (err as { code?: string })?.code === 'E_VALIDATION',
  )

  // Coexisting version extending antigravity
  const canary = validateAgentProfile(
    {
      id: 'antigravity-canary',
      name: 'Antigravity Canary',
      extends: 'antigravity',
      command: '/opt/agy-canary/agy',
      env: { AGY_APP_DATA_DIR: 'antigravity-canary' },
      loginCommand: '/opt/agy-canary/agy acp --login',
      resumeCommand: '/opt/agy-canary/agy --conversation {{sessionId}}',
    },
    KNOWN_PROFILE_BASE_IDS,
  )
  assert.equal(canary.extends, 'antigravity')
  assert.equal(canary.loginCommand, '/opt/agy-canary/agy acp --login')

  // Reject reserved ids, unknown extends, invalid regex, invalid whenVersion, bundled dsh runtime
  for (const bad of [
    { id: 'dsh', command: 'foo' },
    { id: 'ds-bot', command: 'foo' },
    { id: 'chief', command: 'foo' },
    { id: 'bad-ext', extends: 'nonexistent', command: 'foo' },
    { id: 'standalone-no-cmd', name: 'No Cmd' },
    { id: 'bad-flag', name: 'Flag', command: '--evil' },
    { id: 'bad-regex', extends: 'antigravity', authCheck: { args: ['status'], signedOutPattern: '[unclosed' } },
    { id: 'bad-ver', extends: 'antigravity', versionRules: [{ whenVersion: 'not-a-range' }] },
    { id: 'bad-dsh', name: 'Spoof', command: '/opt/anywhereai/current/dsh' },
  ]) {
    assert.throws(() => validateAgentProfile(bad, KNOWN_PROFILE_BASE_IDS), (err: unknown) => {
      return (err as { code?: string })?.code === 'E_VALIDATION'
    })
  }
})

test('loadAgentProfilesFile loads valid entries, skips disabled/invalid entries, and hot-reloads on mtime change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-profiles-file-'))
  try {
    const file = join(dir, 'agent-profiles.json')
    clearAgentProfilesCache()
    assert.deepEqual(loadAgentProfilesFile({ filePath: file }), [])

    const warnings: string[] = []
    writeFileSync(file, '{ broken json', 'utf8')
    assert.deepEqual(loadAgentProfilesFile({ filePath: file, onWarn: (m) => warnings.push(m) }), [])
    assert.ok(warnings.some((w) => w.includes('Invalid JSON')))

    warnings.length = 0
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        profiles: [
          { id: 'antigravity', extraArgs: ['--flag-a'] },
          { id: 'antigravity-disabled', extends: 'antigravity', enabled: false },
          { id: 'dsh', command: 'nope' }, // invalid reserved id -> skipped with warning
          { id: 'claude-canary', name: 'Claude Canary', extends: 'claude', command: '/opt/claude-canary' },
        ],
      }),
      'utf8',
    )
    const first = loadAgentProfilesFile({ filePath: file, knownBaseIds: KNOWN_PROFILE_BASE_IDS, onWarn: (m) => warnings.push(m) })
    assert.deepEqual(first.map((p) => p.id), ['antigravity', 'claude-canary'])
    assert.equal(warnings.length, 1)

    // Update file content + advance mtime to verify hot reload invalidates cache
    writeFileSync(
      file,
      JSON.stringify([
        { id: 'antigravity', extraArgs: ['--flag-b'] },
        { id: 'antigravity-canary', name: 'Antigravity Canary', extends: 'antigravity', command: '/opt/agy-beta' },
      ]),
      'utf8',
    )
    const future = new Date(Date.now() + 5_000)
    utimesSync(file, future, future)

    const second = loadAgentProfilesFile({ filePath: file, knownBaseIds: KNOWN_PROFILE_BASE_IDS })
    assert.deepEqual(second.map((p) => p.id), ['antigravity', 'antigravity-canary'])
    assert.deepEqual(second[0]!.extraArgs, ['--flag-b'])
  } finally {
    clearAgentProfilesCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('extends and versionRules inherit Antigravity dialect hooks and layer flags, authCheck, modes, and capabilities', () => {
  const profiles: AgentProfileConfig[] = [
    {
      id: 'antigravity',
      versionRules: [
        {
          whenVersion: '<1.5.20',
          capabilities: { fork: 'none' },
        },
        {
          whenVersion: '>=1.5.25',
          extraArgs: ['--v25-opt'],
          capabilities: { fork: 'native', imagePrompts: true },
        },
      ],
    },
    {
      id: 'antigravity-canary',
      name: 'Antigravity Canary',
      extends: 'antigravity',
      command: '/opt/agy-canary/agy',
      env: { AGY_APP_DATA_DIR: 'antigravity-canary' },
      loginCommand: '/opt/agy-canary/agy acp --login',
      resumeCommand: '/opt/agy-canary/agy --conversation {{sessionId}}',
    },
    {
      id: 'claude-canary',
      name: 'Claude Canary',
      extends: 'claude',
      command: '/opt/claude-canary/claude',
      env: { CLAUDE_CODE_USE_BEDROCK: '1' },
      versionRules: [
        { whenVersion: '>=2.5.0', capabilities: { steer: true } },
      ],
    },
  ]

  // Coexisting antigravity-canary inherits ANTIGRAVITY_DIALECT hooks, authCheck, discardProbeSession, etc.
  const canarySpec = getAcpAgentSpec('antigravity-canary', undefined, profiles)
  assert.ok(canarySpec)
  assert.equal(canarySpec.command, '/opt/agy-canary/agy')
  assert.equal(canarySpec.extendsId, 'antigravity')
  assert.equal(canarySpec.dialect?.fullAccessMode?.id, 'turbo')
  assert.equal(canarySpec.dialect?.fullAccessMode?.wireModeId, 'accept-edits')
  assert.deepEqual(canarySpec.dialect?.fullAccessMode?.fallbackWireModeIds, ['default'])
  assert.equal(typeof canarySpec.dialect?.transformModels, 'function')
  assert.equal(typeof canarySpec.discardProbeSession, 'function')
  assert.deepEqual(canarySpec.authCheckArgs, ['models'])
  assert.equal(canarySpec.loginCommand, '/opt/agy-canary/agy acp --login')
  assert.equal(canarySpec.resumeCommand, '/opt/agy-canary/agy --conversation {{sessionId}}')
  assert.deepEqual(canarySpec.args({ mode: 'full', remote: true }), ['acp', '--dangerously-skip-permissions'])

  // Built-in override versionRules resolve dynamically based on detected version
  const agyBase = getAcpAgentSpec('antigravity', undefined, profiles)!
  const agyOld = resolveVersionedAcpSpec(agyBase, '1.5.18')
  assert.equal(agyOld.capabilityOverrides?.fork, 'none')
  assert.deepEqual(agyOld.args({ remote: true }), ['acp'])

  const agyNew = resolveVersionedAcpSpec(agyBase, '1.5.25')
  assert.equal(agyNew.capabilityOverrides?.fork, 'native')
  assert.equal(agyNew.capabilityOverrides?.imagePrompts, true)
  assert.deepEqual(agyNew.args({ remote: true }), ['acp', '--v25-opt'])

  // resolveAllAcpSpecs exposes built-ins + new ACP profiles without leaking structured profiles
  const allAcp = resolveAllAcpSpecs(undefined, profiles)
  assert.ok(allAcp.some((s) => s.id === 'antigravity-canary'))
  assert.ok(!allAcp.some((s) => s.id === 'claude-canary'))

  // Structured profile resolution & versionRules
  assert.equal(isKnownAgentId('claude-canary', undefined, profiles), true)
  assert.equal(isKnownAgentId('antigravity-canary', undefined, profiles), true)
  assert.deepEqual(listCustomStructuredProfiles(profiles).map((p) => p.id), ['claude-canary'])
  const claudeOld = resolveStructuredProfile('claude-canary', profiles, '2.1.0')
  assert.equal(claudeOld?.capabilityOverrides?.steer, undefined)
  const claudeNew = resolveStructuredProfile('claude-canary', profiles, '2.5.1')
  assert.equal(claudeNew?.capabilityOverrides?.steer, true)

  // CustomAcpAgentConfig also supports `extends`
  const validatedCustom = validateCustomAcpAgent({
    id: 'agy-exp',
    name: 'AGY Experimental',
    extends: 'antigravity',
    command: '/tmp/agy-exp',
    extraArgs: ['--sandbox'],
    fullAccessMode: {
      id: 'turbo',
      label: 'Turbo',
      wireModeId: 'accept-edits',
      fallbackWireModeIds: ['default', 'default'],
    },
  })
  const customSpec = specFromCustomAcp(validatedCustom)
  assert.equal(customSpec.extendsId, 'antigravity')
  assert.equal(customSpec.dialect?.fullAccessMode?.id, 'turbo')
  assert.equal(customSpec.dialect?.fullAccessMode?.wireModeId, 'accept-edits')
  assert.deepEqual(customSpec.dialect?.fullAccessMode?.fallbackWireModeIds, ['default'])
  assert.deepEqual(customSpec.args({ mode: 'full', remote: true }), ['acp', '--dangerously-skip-permissions', '--sandbox'])
  assert.throws(
    () => validateCustomAcpAgent({
      id: 'agy-bad-fb',
      name: 'AGY Bad Fallback',
      extends: 'antigravity',
      command: '/tmp/agy-bad',
      fullAccessMode: {
        id: 'turbo',
        label: 'Turbo',
        fallbackWireModeIds: [''],
      },
    }),
    /fallbackWireModeIds/,
  )
  // Partial fullAccessMode patch (same id, only updating label/description) inherits wireModeId & fallbackWireModeIds
  const patchedLabelSpec = specFromCustomAcp(validateCustomAcpAgent({
    id: 'agy-label-only',
    name: 'AGY Label Patch',
    extends: 'antigravity',
    command: '/tmp/agy-label',
    fullAccessMode: {
      id: 'turbo',
      label: 'Turbo Max',
    },
  }))
  assert.equal(patchedLabelSpec.dialect?.fullAccessMode?.label, 'Turbo Max')
  assert.equal(patchedLabelSpec.dialect?.fullAccessMode?.wireModeId, 'accept-edits')
  assert.deepEqual(patchedLabelSpec.dialect?.fullAccessMode?.fallbackWireModeIds, ['default'])

  // Declarative auth parser & capability merge helpers
  const parser = buildDeclarativeAuthParser({
    args: ['whoami'],
    envKeys: ['MY_AGENT_TOKEN'],
    signedOutPattern: 'not authenticated',
    signedInPattern: 'logged in as',
  })
  assert.equal(parser({ code: null, stdout: '', stderr: '', env: { MY_AGENT_TOKEN: 'abc' } }), 'yes')
  assert.equal(parser({ code: 1, stdout: '', stderr: 'Error: not authenticated' }), 'no')
  assert.equal(parser({ code: 0, stdout: 'logged in as alice', stderr: '' }), 'yes')
  assert.equal(parser({ code: 1, stdout: '', stderr: 'tls handshake timeout' }), 'unknown')

  const mergedCaps = mergeAgentCapabilities(
    { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false },
    { fork: 'native', imagePrompts: true },
  )
  assert.equal(mergedCaps.fork, 'native')
  assert.deepEqual(mergedCaps.ask, ['fork'])
  assert.equal(mergedCaps.imagePrompts, true)
  const disabledFork = mergeAgentCapabilities(mergedCaps, { fork: 'none' })
  assert.equal(disabledFork.fork, 'none')
  assert.deepEqual(disabledFork.ask, [])
})

test('parseAntigravityAuthStatus accurately distinguishes logged-in, logged-out, and transient network errors', () => {
  const agySpec = getAcpAgentSpec('antigravity')!
  assert.deepEqual(agySpec.authCheckArgs, ['models'])
  assert.ok((agySpec.authCheckTimeoutMs ?? 0) >= 10_000)
  assert.equal(agySpec.loginCommand, 'agy acp --login')
  assert.equal(agySpec.resumeCommand, 'agy --conversation {{sessionId}}')

  // Real `agy models` logged-in stdout (spinner + grouped model rows)
  const signedInStdout = [
    '\r⠋ Fetching available models...\r',
    'gemini-3.1-pro-high   Gemini 3.1 Pro (High)',
    'gemini-3.1-pro-low    Gemini 3.1 Pro (Low)',
    'claude-sonnet-4-6     Claude Sonnet 4.6',
  ].join('\n')
  assert.equal(parseAntigravityAuthStatus({ code: 0, stdout: signedInStdout, stderr: '' }), 'yes')

  // Real `agy models` logged-out stderr
  assert.equal(
    parseAntigravityAuthStatus({
      code: 1,
      stdout: '',
      stderr: 'Error: Please sign in to view available models. Launch the CLI without arguments to sign in.',
    }),
    'no',
  )

  // Transient network errors or empty exit must map to 'unknown' (anti-flicker)
  assert.equal(parseAntigravityAuthStatus({ code: 1, stdout: '', stderr: 'Post https://cloudcode: TLS handshake timeout' }), 'unknown')
  assert.equal(parseAntigravityAuthStatus({ code: null, stdout: '', stderr: '' }), 'unknown')
  assert.equal(parseAntigravityAuthStatus({ code: 0, stdout: 'No models found', stderr: '' }), 'unknown')
})

test('ACP live integration: snake_case session_capabilities, session/fork passes cwd, and versionRules inject extraArgs + capabilities', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-vrule-'))
  try {
    const argvLog = join(dir, 'argv.json')
    const fakeCli = join(dir, 'fake-agy.mjs')
    writeFileSync(
      fakeCli,
      `#!${process.execPath}
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('agy 1.6.2\\n')
  process.exit(0)
}
if (args[0] === 'models') {
  process.stdout.write('gemini-3.1-pro-high  Gemini 3.1 Pro (High)\\n')
  process.exit(0)
}
writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args))

const rl = createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
let seq = 0

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  const msg = JSON.parse(trimmed)
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'agy', version: '1.6.2' },
        agentCapabilities: {
          loadSession: true,
          // snake_case session_capabilities (like agy 1.5.25+)
          session_capabilities: { fork: {}, resume: {}, list: {} },
          promptCapabilities: { image: true },
        },
      },
    })
    return
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-' + (++seq) } })
    return
  }
  if (msg.method === 'session/fork') {
    // Require cwd to be forwarded cleanly
    if (!msg.params?.cwd || !msg.params?.sessionId) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'missing sessionId or cwd' } })
      return
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'forked-' + msg.params.sessionId + ':' + msg.params.cwd } })
    return
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
      'utf8',
    )
    chmodSync(fakeCli, 0o755)

    const profiles: AgentProfileConfig[] = [
      {
        id: 'antigravity-v16',
        name: 'Antigravity 1.6',
        extends: 'antigravity',
        command: fakeCli,
        args: ['acp'],
        versionRules: [
          {
            whenVersion: '>=1.6.0',
            extraArgs: ['--enable-v16-feature'],
            loginCommand: `${fakeCli} acp --login`,
            resumeCommand: `${fakeCli} --conversation {{sessionId}}`,
          },
        ],
      },
    ]

    const adapter = createDialectAcpAdapter('antigravity-v16', { profiles })
    let capChanges = 0
    const off = adapter.onCapabilitiesChanged!(() => { capChanges++ })
    try {
      const det = await adapter.detect()
      assert.equal(det.found, true)
      assert.equal(det.signedIn, 'yes')
      assert.equal(det.version, 'agy 1.6.2')
      assert.equal(adapter.metadata?.().loginCommand, `${fakeCli} acp --login`)
      assert.equal(adapter.metadata?.().resumeCommand, `${fakeCli} --conversation {{sessionId}}`)

      const session = await adapter.open({ sessionId: 'plat-s1', cwd: dir, mode: 'write' })
      assert.equal(adapter.capabilities().fork, 'native')
      assert.deepEqual(adapter.capabilities().ask, ['fork'])
      assert.equal(adapter.capabilities().imagePrompts, true)
      assert.ok(capChanges >= 1, 'expected onCapabilitiesChanged to fire after initialize')

      const spawnedArgs = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(argvLog, 'utf8'))) as string[]
      assert.ok(spawnedArgs.includes('--enable-v16-feature'), `expected versionRule extraArgs in ${JSON.stringify(spawnedArgs)}`)

      const forked = await session.fork!('last_turn_end')
      assert.equal(forked.forkRef, `forked-sess-1:${dir}`)
      await session.close()
    } finally {
      off()
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode: late capability discovery pushes core.node.update, runtime auth failure demotes to needs_login and recovers, manual recheck re-probes capabilities', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-caps-auth-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()

  let signedIn: 'yes' | 'no' = 'yes'
  let forkEnabled = false
  let failOpenWithAuth = false
  let probeCalls = 0
  const capListeners = new Set<() => void>()
  const emitCaps = () => { for (const cb of capListeners) cb() }

  const adapter: AgentAdapter = {
    kind: 'acp:antigravity',
    async detect() {
      return { found: true, signedIn, version: '1.5.25' }
    },
    listModels: async () => [{ id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' }],
    catalog: async (): Promise<CatalogInfo> => ({
      models: [{ id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' }],
      model: 'gemini-3.1-pro',
      canSwitch: true,
      source: 'runtime',
    }),
    async probeCapabilities() {
      probeCalls++
      // On 2nd probe (explicit manual recheck), simulate upgraded CLI advertising fork
      if (probeCalls >= 2 && !forkEnabled) {
        forkEnabled = true
        emitCaps()
      }
    },
    onCapabilitiesChanged(cb) {
      capListeners.add(cb)
      return () => { capListeners.delete(cb) }
    },
    metadata: () => ({
      loginHint: 'Run `agy acp --login` in terminal',
      loginCommand: 'agy acp --login',
      resumeCommand: 'agy --conversation {{sessionId}}',
    }),
    capabilities: () => ({
      fork: forkEnabled ? 'native' : 'none',
      ask: forkEnabled ? ['fork'] : [],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: false,
      transport: 'acp',
    }),
    dispose: async () => undefined,
    async open(o) {
      if (failOpenWithAuth) {
        throw Object.assign(new Error('Authentication required: Please sign in'), { code: -32000 })
      }
      const emitter = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId,
        engineRef: () => 'agy-ref-1',
        whenEngineRef: async () => 'agy-ref-1',
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async () => undefined,
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
      }
    },
  }

  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir: join(root, 'state'),
    locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'mac-dev', platform: 'macos', os: { name: 'macOS' }, app: { name: 'AnywhereAI', version: '0.1.1' } },
    agents: [{ id: 'antigravity', name: 'Antigravity', adapter }],
    authRecheckIntervalMs: 50,
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('caps-auth-1234')
    await node.link.pair('caps-auth-1234')
    await node.start()
    await waitFor(() => hub.hellos.length > 0, 5000, 'initial hello')

    // 1. Initial hello carries loginCommand/resumeCommand metadata and initial fork: 'none'
    const initAgents = ((hub.hellos.at(-1) as { node?: { agents?: any[] } })?.node?.agents ?? [])
    const agyInit = initAgents.find((a) => a.id === 'antigravity')
    assert.ok(agyInit)
    assert.equal(agyInit.state, 'ready')
    assert.equal(agyInit.capabilities.fork, 'none')
    assert.equal(agyInit.loginCommand, 'agy acp --login')
    assert.equal(agyInit.resumeCommand, 'agy --conversation {{sessionId}}')

    // 2. Explicit recheckAgents({ agentId: 'antigravity' }) on an ALREADY-ready agent re-probes capabilities and pushes fork: 'native'
    const recheckRes = await node.recheckAgents({ agentId: 'antigravity' })
    assert.equal(recheckRes.changed, true)
    await waitFor(
      () => hub.updates.some((u: any) => u.agents?.some((a: any) => a.id === 'antigravity' && a.capabilities?.fork === 'native')),
      5000,
      'node.update with fork: native',
    )

    // 3. Runtime auth failure on node.session.open demotes ready -> needs_login and starts auto-recovery polling
    signedIn = 'no'
    failOpenWithAuth = true
    await assert.rejects(
      () => hub.call('node.session.open', { sessionId: 'sess-auth-fail', agentId: 'antigravity', cwd: workspace, mode: 'new' }),
      (err: unknown) => /Authentication required/i.test((err as { message?: string } | undefined)?.message ?? ''),
    )
    await waitFor(
      () => hub.updates.some((u: any) => u.agents?.some((a: any) => a.id === 'antigravity' && a.state === 'needs_login')),
      5000,
      'demotion to needs_login',
    )

    // 4. Once user re-authenticates CLI, background auth-recheck timer automatically promotes needs_login -> ready
    signedIn = 'yes'
    failOpenWithAuth = false
    await waitFor(
      () => {
        const last = hub.updates.at(-1) as any
        return last?.agents?.some((a: any) => a.id === 'antigravity' && a.state === 'ready' && a.capabilities?.fork === 'native')
      },
      5000,
      'auto recovery back to ready with fork: native preserved',
    )
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('createRegisteredAdapter wraps structured claude/codex profiles with capability overrides and metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-struct-prof-'))
  try {
    const fakeClaude = join(dir, 'claude-canary')
    writeFileSync(fakeClaude, '#!/bin/sh\necho "2.6.0 (Claude Code)"\n', 'utf8')
    chmodSync(fakeClaude, 0o755)

    const profiles: AgentProfileConfig[] = [
      {
        id: 'claude-canary',
        name: 'Claude Canary',
        extends: 'claude',
        command: fakeClaude,
        loginCommand: `${fakeClaude} login`,
        resumeCommand: `${fakeClaude} --resume {{sessionId}}`,
        versionRules: [
          { whenVersion: '>=2.6.0', capabilities: { compact: true, steer: true } },
        ],
      },
    ]

    const adapter = createRegisteredAdapter('claude-canary', { profiles })
    let notified = 0
    const off = adapter.onCapabilitiesChanged!(() => { notified++ })
    try {
      const det = await adapter.detect()
      assert.equal(det.found, true)
      assert.equal(adapter.capabilities().steer, true)
      assert.equal(adapter.capabilities().compact, true)
      assert.equal(adapter.metadata?.().loginCommand, `${fakeClaude} login`)
      assert.equal(adapter.metadata?.().resumeCommand, `${fakeClaude} --resume {{sessionId}}`)
      assert.ok(notified >= 1)
    } finally {
      off()
      await adapter.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
