/**
 * Comprehensive M2 test suite:
 *  - DeviceNode `node.agent.commands`, `node.session.commands`, `node.session.command`, in-place `node.session.configure`,
 *    `super` `planMode`, write lease preservation, clamping/sanitization, and `SessionMeta` persistence.
 *  - Claude SDK (`settingSources`, `skills: 'all'`, `initializationResult`/`supportedCommands`, `system/init`,
 *    `setPermissionMode('plan')`, `applyFlagSettings`, `handleCanUseTool` plan guard, `.claude/{commands,skills}`).
 *  - Claude stream-json + `RemoteSpawnTransport` remote `.claude/{commands,skills}` discovery & control requests.
 *  - Codex (`skills/list`, `collaborationMode/list`, `skills/changed`, `thread/settings/update` & `updated`,
 *    `/plan`, `/compact`, `/review`, `{ type: 'skill', name, path }`, `-32601` fallback).
 *  - ACP (`modes` parsing, `available_commands_update` & `current_mode_update` live & during `suppressReplay`,
 *    cold `listCommands` probe + `keepsEverySession` skip, `session/set_mode` + `session/set_config_option`,
 *    strict `promptCapabilities.image` gating).
 *  - OAR explicit `commands: false, skills: false, planMode: false, compact: false` and graceful error on `node.session.command`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query as ClaudeSdkQuery, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  AgentCommandsResultSchema,
  LIMITS,
  NodeHelloSchema,
  SessionCommandResultSchema,
  SessionCommandsResultSchema,
  SessionEventDraftSchema,
  SessionListResultSchema,
  parseResult,
  utf8ByteLength,
  type SessionEventDraft,
} from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { discoverClaudeFilesystemCommands, parseClaudeCommandFrontmatter } from '../src/adapters/claude-commands.ts'
import { createCodexAdapter } from '../src/adapters/codex.ts'
import { createAcpAdapter, createDialectAcpAdapter } from '../src/adapters/acp.ts'
import { createOarAdapter } from '../src/adapters/oar.ts'
import { spawnSupervisedProcess } from '../src/runtime/supervisor.ts'
import type { AgentAdapter, CatalogInfo, OpenOptions, RemoteSpawnTransport } from '../src/adapters/types.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))

test('DeviceNode: node.agent.commands, node.session.commands, node.session.command, super planMode, lease preservation, and persistence', async () => {
  const root = tmp('aa-m2-node-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const hub = await FakeHub.start()

  let openCount = 0
  let listCalls = 0
  const configureCalls: Array<Record<string, unknown>> = []
  const executed: Array<Record<string, unknown>> = []
  let activeEmitter: DraftEmitter | undefined
  let currentPlanMode = false
  let currentModeId = 'default'

  const makeAdapter = (): AgentAdapter => ({
    kind: 'fake-cmd',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    catalog: async (): Promise<CatalogInfo> => ({ models: [{ id: 'm1', name: 'M1' }], model: 'm1', canSwitch: true, source: 'runtime' }),
    capabilities: () => ({
      fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false },
      withdraw: false, discover: false, commands: true, skills: true, planMode: true, compact: true,
    }),
    async listCommands() {
      listCalls++
      return {
        commands: [
          { name: '/plan', description: 'X'.repeat(2500), source: 'native', scope: 'builtin', modeAction: 'plan' },
          { name: 'compact', description: 'Compact context', source: 'native', scope: 'builtin', modeAction: 'compact' },
          { name: 'deploy', description: 'Deploy app', argumentHint: '<env>', source: 'skill', scope: 'project' },
          { name: 'deploy', description: 'Duplicate ignored', source: 'skill', scope: 'user' },
          { name: '', description: 'Empty name dropped', source: 'custom' },
        ],
        modes: [
          { id: 'default', label: 'Default' },
          { id: 'plan', label: 'Plan Mode' },
          { id: '', label: 'Invalid empty id' },
        ],
        source: 'runtime',
      }
    },
    async configure(o) {
      configureCalls.push({ ...o })
      if (o.planMode !== undefined) {
        currentPlanMode = o.planMode === true
        currentModeId = currentPlanMode ? 'plan' : 'default'
      }
      if (typeof o.modeId === 'string') {
        currentModeId = o.modeId
        currentPlanMode = o.modeId === 'plan'
      } else if (o.modeId === null) {
        currentModeId = 'default'
        currentPlanMode = false
      }
      return { hotSwitched: true, planMode: currentPlanMode, modeId: currentModeId }
    },
    async open(o: OpenOptions) {
      openCount++
      currentPlanMode = o.planMode === true || o.modeId === 'plan'
      currentModeId = o.modeId ?? (currentPlanMode ? 'plan' : 'default')
      const emitter = new DraftEmitter(o.sessionId)
      activeEmitter = emitter
      return {
        sessionId: o.sessionId,
        engineRef: () => `eng-${o.sessionId}`,
        whenEngineRef: async () => `eng-${o.sessionId}`,
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async () => undefined,
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
        listCommands: async () => ({
          commands: [
            { name: 'plan', description: 'Plan mode', source: 'native', scope: 'builtin', modeAction: 'plan' },
            { name: 'deploy', description: 'Deploy app', source: 'skill', scope: 'project' },
          ],
          modes: [{ id: 'default', label: 'Default' }, { id: 'plan', label: 'Plan Mode' }],
          planMode: currentPlanMode,
          modeId: currentModeId,
        }),
        executeCommand: async (opts) => {
          executed.push({ command: opts.command, args: opts.args, attachments: opts.attachments })
          if (opts.command === 'plan') {
            currentPlanMode = opts.args === 'off' ? false : opts.args === 'on' ? true : !currentPlanMode
            currentModeId = currentPlanMode ? 'plan' : 'default'
            return { ok: true, handled: true, planMode: currentPlanMode, modeId: currentModeId, output: currentPlanMode ? 'Plan on' : 'Plan off' }
          }
          if (opts.command === 'compact') {
            return { ok: true, handled: true, output: 'Compacted' }
          }
          return { ok: true, handled: true, output: `Ran /${opts.command}` }
        },
      }
    },
    dispose: async () => undefined,
  })

  const adapter = makeAdapter()
  const oar = createOarAdapter({ runtimeId: 'scripted' })
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const opts = {
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Test Mac', platform: 'macos' as const, os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [
      { id: 'cmd-1', name: 'Cmd', adapter },
      { id: 'su-1', name: 'Chief', kind: 'super', adapter },
      { id: 'oar-1', name: 'OAR', adapter: oar },
    ],
    backoff: { baseMs: 20, capMs: 100 },
  }
  const node = new DeviceNode(opts)

  try {
    hub.pairCodes.add('m2-node-pair')
    await node.link.pair('m2-node-pair')
    await node.start()
    await waitFor(() => hub.hellos.length >= 1, 5000, 'hello')
    assert.equal(NodeHelloSchema.safeParse(hub.hellos[0]!['node']).success, true)

    // 1. node.agent.commands sanitizes/clamps & caches 60s
    const agentCmds = await hub.call('node.agent.commands', { agentId: 'cmd-1', cwd: workspace })
    assert.equal(AgentCommandsResultSchema.safeParse(agentCmds).success, true)
    assert.equal(agentCmds.commands.length, 3)
    assert.equal(agentCmds.commands[0]!.name, 'plan', 'leading / stripped')
    assert.equal(agentCmds.commands[0]!.description.length, 2000, 'description clamped to 2000')
    assert.equal(agentCmds.modes?.length, 2)
    await hub.call('node.agent.commands', { agentId: 'cmd-1', cwd: workspace })
    assert.equal(listCalls, 1, '60s cache prevents duplicate adapter probe')
    await assert.rejects(hub.call('node.agent.commands', { agentId: 'missing' }), (e: { code?: string }) => e.code === 'E_NO_AGENT')

    // 2. Open write-enabled session & toggle planMode via configure + /plan command without losing write lease
    const opened = await hub.call('node.session.open', {
      sessionId: 'S-M2-1', agentId: 'cmd-1', mode: 'new', cwd: workspace, writes: true, permissionMode: 'write',
    })
    assert.equal(opened.session.writes, true)
    assert.ok(node.leases.get(workspace, 'S-M2-1'), 'write lease acquired')
    const opensBefore = openCount

    const sesCmds = await hub.call('node.session.commands', { sessionId: 'S-M2-1' })
    assert.equal(SessionCommandsResultSchema.safeParse(sesCmds).success, true)
    assert.deepEqual(sesCmds.commands.map((c: { name: string }) => c.name), ['plan', 'deploy'])

    // Hot-switch planMode=true in place
    const cfgOn = await hub.call('node.session.configure', { sessionId: 'S-M2-1', planMode: true })
    assert.equal(openCount, opensBefore, 'configure must switch planMode in-place without reopening')
    assert.equal(cfgOn.session.planMode, true)
    assert.equal(cfgOn.session.modeId, 'plan')
    assert.equal(cfgOn.session.writes, true)
    assert.ok(node.leases.get(workspace, 'S-M2-1'), 'write lease MUST remain held in planMode')

    // Hot-switch permissionMode in place
    const cfgPerm = await hub.call('node.session.configure', { sessionId: 'S-M2-1', permissionMode: 'full' })
    assert.equal(openCount, opensBefore, 'configure permissionMode hot-switches when adapter returns hotSwitched: true')
    assert.equal(cfgPerm.session.permissionMode, 'full')
    assert.equal(cfgPerm.session.writes, true)

    // Clear planMode/modeId with null -> syncs with adapter's resolved default mode & emitted mode_changed
    const cfgClear = await hub.call('node.session.configure', { sessionId: 'S-M2-1', planMode: null, modeId: null })
    assert.equal(cfgClear.session.planMode, false)
    assert.equal(cfgClear.session.modeId, 'default')

    // Execute /plan and /compact via node.session.command
    const planCmdRes = await hub.call('node.session.command', { sessionId: 'S-M2-1', command: '/plan', args: 'on' })
    assert.equal(SessionCommandResultSchema.safeParse(planCmdRes).success, true)
    assert.equal(planCmdRes.ok, true)
    assert.equal(planCmdRes.planMode, true)
    assert.equal(planCmdRes.modeId, 'plan')

    const compactRes = await hub.call('node.session.command', { sessionId: 'S-M2-1', command: 'compact' })
    assert.equal(compactRes.ok, true)
    assert.equal(compactRes.output, 'Compacted')

    await waitFor(() => hub.eventsOf('S-M2-1').some((e) => e.draft.kind === 'command_result' && (e.draft as { command?: string }).command === 'plan'), 4000, 'command_result event')
    for (const ev of hub.eventsOf('S-M2-1')) {
      assert.equal(SessionEventDraftSchema.safeParse(ev.draft).success, true, `invalid event: ${ev.draft.kind}`)
    }
    assert.ok(hub.eventsOf('S-M2-1').some((e) => e.draft.kind === 'mode_changed' && (e.draft as { planMode?: boolean }).planMode === true))

    // 3. Super agent allows planMode/modeId while rejecting permissionMode/cwd/noProject
    await hub.call('node.session.open', { sessionId: 'SU-M2', agentId: 'su-1', mode: 'new', cwd: workspace, writes: false })
    const suPlan = await hub.call('node.session.configure', { sessionId: 'SU-M2', planMode: true })
    assert.equal(suPlan.session.planMode, true)
    assert.equal(suPlan.session.modeId, 'plan')
    await assert.rejects(hub.call('node.session.configure', { sessionId: 'SU-M2', permissionMode: 'write' }), (e: { code?: string }) => e.code === 'E_FORBIDDEN')
    await assert.rejects(hub.call('node.session.configure', { sessionId: 'SU-M2', cwd: workspace }), (e: { code?: string }) => e.code === 'E_FORBIDDEN')

    // 4. OAR explicit false capabilities and graceful error on node.session.command
    assert.equal(oar.capabilities().commands, false)
    assert.equal(oar.capabilities().skills, false)
    assert.equal(oar.capabilities().planMode, false)
    assert.equal(oar.capabilities().compact, false)
    const oarCmds = await hub.call('node.agent.commands', { agentId: 'oar-1' })
    assert.deepEqual(oarCmds.commands, [])
    await hub.call('node.session.open', { sessionId: 'OAR-S1', agentId: 'oar-1', mode: 'new', cwd: workspace, writes: false })
    const oarExec = await hub.call('node.session.command', { sessionId: 'OAR-S1', command: 'plan' })
    assert.equal(oarExec.ok, false)
    assert.equal(oarExec.handled, false)
    assert.match(String(oarExec.error), /not supported/i)

    // 5. Persistence across DeviceNode restart preserves planMode & modeId
    await node.stop()
    const restored = new DeviceNode(opts)
    assert.equal(restored.sessionMeta('S-M2-1')?.planMode, true)
    assert.equal(restored.sessionMeta('S-M2-1')?.modeId, 'plan')
    void activeEmitter
    void configureCalls
    void executed
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude SDK: settingSources, skills:all, init/supportedCommands, filesystem commands, plan mode guard, and effort', async () => {
  const root = tmp('aa-m2-claude-sdk-')
  const cfgDir = join(root, 'claude-cfg')
  const projectDir = join(root, 'proj')
  mkdirSync(join(cfgDir, 'commands', 'ops'), { recursive: true })
  mkdirSync(join(cfgDir, 'skills', 'user-skill'), { recursive: true })
  mkdirSync(join(projectDir, '.claude', 'commands'), { recursive: true })
  mkdirSync(join(projectDir, '.claude', 'skills', 'proj-skill'), { recursive: true })

  writeFileSync(join(cfgDir, 'commands', 'ops', 'deploy.md'), '---\ndescription: Deploy user\nargument-hint: <env>\n---\nDeploy body')
  writeFileSync(join(cfgDir, 'commands', 'hidden.md'), '---\nuser-invocable: false\n---\nHidden')
  writeFileSync(join(cfgDir, 'skills', 'user-skill', 'SKILL.md'), '---\ndescription: User skill desc\n---\nBody')
  writeFileSync(join(projectDir, '.claude', 'commands', 'ship.md'), '# Heading\nShip to production')
  writeFileSync(join(projectDir, '.claude', 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\ndescription: Project skill desc\n---\nBody')

  let capturedOptions: Record<string, unknown> | undefined
  let capturedCanUseTool: ((toolName: string, input: Record<string, unknown>, ctx: any) => Promise<any>) | undefined
  const permCalls: string[] = []
  const flagCalls: Array<Record<string, unknown>> = []
  const promptsReceived: unknown[] = []
  let pushEvent!: (msg: Record<string, unknown>) => void
  let endStream!: () => void

  const fakeQueryImpl = (({ prompt, options }: any): ClaudeSdkQuery => {
    capturedOptions = options
    capturedCanUseTool = options.canUseTool
    void (async () => { for await (const m of prompt) promptsReceived.push(m) })()
    const queue: Record<string, unknown>[] = []
    let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
    let closed = false
    pushEvent = (msg) => {
      if (closed) return
      if (waiter) { const w = waiter; waiter = undefined; w({ value: msg as unknown as SDKMessage, done: false }) }
      else queue.push(msg)
    }
    endStream = () => {
      closed = true
      if (waiter) { const w = waiter; waiter = undefined; w({ value: undefined as unknown as SDKMessage, done: true }) }
    }
    return {
      async next() {
        if (queue.length > 0) return { value: queue.shift() as unknown as SDKMessage, done: false }
        if (closed) return { value: undefined as unknown as SDKMessage, done: true }
        return new Promise((resolve) => { waiter = resolve })
      },
      async return() { endStream(); return { value: undefined, done: true } },
      async throw(e: unknown) { endStream(); throw e },
      [Symbol.asyncIterator]() { return this },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async (m: string) => { permCalls.push(m) },
      applyFlagSettings: async (s: Record<string, unknown>) => { flagCalls.push(s) },
      initializationResult: async () => ({
        commands: [
          { name: 'compact', description: 'Compact from SDK', builtin: true },
          { name: 'plugin:helper', description: 'Plugin cmd' },
        ],
        current_permission_mode: 'bypassPermissions',
      }),
      supportedCommands: async () => [
        { name: 'compact', description: 'Compact from SDK', builtin: true },
        { name: 'plugin:helper', description: 'Plugin cmd' },
      ],
      supportedModels: async () => [{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' }],
      close: () => endStream(),
    } as unknown as ClaudeSdkQuery
  }) as any

  const adapter = createClaudeAdapter(
    { command: 'claude', env: { CLAUDE_CONFIG_DIR: cfgDir } },
    { transport: 'sdk', queryImpl: fakeQueryImpl, claudeRoot: cfgDir },
  )
  try {
    assert.equal(adapter.capabilities().commands, true)
    assert.equal(adapter.capabilities().skills, true)
    assert.equal(adapter.capabilities().planMode, true)
    assert.equal(adapter.capabilities().compact, true)

    // Pre-session agent.commands discovers filesystem commands & skills + built-ins
    const pre = await adapter.listCommands!({ cwd: projectDir })
    const preNames = pre.commands.map((c) => c.name)
    assert.ok(preNames.includes('plan'))
    assert.ok(preNames.includes('ops:deploy'))
    assert.ok(preNames.includes('ship'))
    assert.ok(preNames.includes('proj-skill'))
    assert.ok(preNames.includes('user-skill'))
    assert.ok(!preNames.includes('hidden'), 'user-invocable: false must be excluded')

    const s = await adapter.open({ sessionId: 'sdk-cmd-1', cwd: projectDir, mode: 'full' })
    const events: SessionEventDraft[] = []
    s.onEvent((e) => events.push(e))

    assert.deepEqual(capturedOptions?.['settingSources'], ['user', 'project', 'local'])
    assert.equal(capturedOptions?.['skills'], 'all')

    pushEvent({ type: 'system', subtype: 'init', session_id: 'eng-sdk', model: 'claude-sonnet-4-6', slash_commands: ['compact', 'init-cmd'], skills: ['proj-skill'], permissionMode: 'bypassPermissions' })
    await waitFor(() => events.some((e) => e.kind === 'commands_updated'), 3000, 'commands_updated')
    const listRes = await s.listCommands!()
    assert.ok(listRes.commands.some((c) => c.name === 'plugin:helper'))
    assert.ok(listRes.commands.some((c) => c.name === 'init-cmd'))
    assert.equal(listRes.commands.find((c) => c.name === 'plan')?.modeAction, 'plan')

    // Enable plan mode via executeCommand -> setPermissionMode('plan') + mode_changed + canUseTool blocks mutating tools even in full tier!
    const planOn = await s.executeCommand!({ command: 'plan', args: 'on' })
    assert.equal(planOn.ok, true)
    assert.equal(planOn.planMode, true)
    assert.equal(permCalls.at(-1), 'plan')
    assert.ok(events.some((e) => e.kind === 'mode_changed' && (e as { planMode?: boolean }).planMode === true))

    // In mode='full' + planMode=true: Read is allowed, Bash MUST NOT auto-allow!
    const readRes = await capturedCanUseTool!('Read', { file_path: '/tmp/a' }, { signal: new AbortController().signal, toolUseID: 'tu_r' })
    assert.equal(readRes.behavior, 'allow')
    const bashPromise = capturedCanUseTool!('Bash', { command: 'rm -rf /' }, { signal: new AbortController().signal, toolUseID: 'tu_b' })
    await waitFor(() => events.some((e) => e.kind === 'app_request' && (e as { callId?: string }).callId === 'tu_b'), 3000, 'Bash approval in plan mode')
    const req = events.find((e) => e.kind === 'app_request' && (e as { callId?: string }).callId === 'tu_b') as Extract<SessionEventDraft, { kind: 'app_request' }>
    await s.answer(req.requestId, { decision: 'deny' })
    assert.equal((await bashPromise).behavior, 'deny')

    // Effort switch via configure -> applyFlagSettings
    await adapter.configure!({ sessionId: 'sdk-cmd-1', effort: 'high', planMode: false })
    assert.deepEqual(flagCalls.at(-1), { effortLevel: 'high' })
    assert.equal(permCalls.at(-1), 'bypassPermissions')

    // Execute /compact -> dispatches prompt
    const compRes = await s.executeCommand!({ command: 'compact', args: 'focus on API' })
    assert.equal(compRes.ok, true)
    await waitFor(() => promptsReceived.length >= 1, 2000, 'compact prompt')
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude stream-json + RemoteSpawnTransport: remote .claude discovery and control_requests', async () => {
  const root = tmp('aa-m2-claude-remote-')
  const remoteRepo = join(root, 'remote-repo')
  mkdirSync(remoteRepo, { recursive: true })
  const remoteScript = join(root, 'fake-claude-remote.mjs')
  const logFile = join(root, 'stdin.jsonl')
  writeFileSync(
    remoteScript,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (l) => {
  appendFileSync(${JSON.stringify(logFile)}, l + '\\n')
  const m = JSON.parse(l)
  if (m.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: 'rc-1', model: 'sonnet', slash_commands: ['compact', 'remote-cmd'], skills: ['remote-skill'], permissionMode: 'acceptEdits' })
    send({ type: 'system', subtype: 'local_command_output', content: 'Context: 42%' })
    send({ type: 'result', subtype: 'success', is_error: false })
  }
})
`,
  )
  chmodSync(remoteScript, 0o755)

  const remote: RemoteSpawnTransport = {
    id: 'test-ssh',
    label: 'test-ssh',
    which: async () => remoteScript,
    spawn: ({ command, args, cwd, env }) =>
      spawnSupervisedProcess({
        command: process.execPath,
        args: [command, ...args],
        cwd: cwd ?? root,
        env: { ...process.env, ...env },
        lifetime: 'session',
        closeRequest: 'stdin-end-and-sigterm',
        direct: true,
      }),
    exec: async ({ args }) => {
      const script = args?.at(-1) ?? ''
      assert.ok(script.includes('.claude/commands') && script.includes('.claude/skills'))
      return {
        code: 0,
        stdout: [
          '__AA_FILE__\tcustom\tproject\trelease.md',
          '---\ndescription: Remote release cmd\n---\nRun release',
          '\n__AA_END__\n',
          '__AA_FILE__\tskill\tuser\tdiag/SKILL.md',
          '---\ndescription: Remote diag skill\n---\nDiagnose',
          '\n__AA_END__\n',
        ].join('\n'),
        stderr: '',
      }
    },
  }

  const adapter = createClaudeAdapter({ command: 'claude' }, { remote, transport: 'stream-json' })
  try {
    const listed = await adapter.listCommands!({ cwd: remoteRepo })
    assert.ok(listed.commands.some((c) => c.name === 'release' && c.scope === 'project'))
    assert.ok(listed.commands.some((c) => c.name === 'diag' && c.source === 'skill' && c.scope === 'user'))

    const s = await adapter.open({ sessionId: 'rc-ses', cwd: remoteRepo, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('11111111-1111-4111-8111-111111111111', '/context')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4000, 'turn ended')
    assert.ok(evs.some((e) => e.kind === 'commands_updated'))
    assert.ok(evs.some((e) => e.kind === 'text_delta' && e.text === 'Context: 42%'))

    await adapter.configure!({ sessionId: 'rc-ses', planMode: true, effort: 'max' })
    await waitFor(() => {
      try {
        const txt = readFileSync(logFile, 'utf8')
        return txt.includes('"set_permission_mode"') && txt.includes('"plan"')
          && txt.includes('"apply_flag_settings"') && txt.includes('"effortLevel":"max"')
      } catch {
        return false
      }
    }, 4000, 'configure control_requests flushed to stdin log')
    const stdinText = readFileSync(logFile, 'utf8')
    assert.ok(stdinText.includes('"set_permission_mode"') && stdinText.includes('"plan"'))
    assert.ok(stdinText.includes('"apply_flag_settings"') && stdinText.includes('"effortLevel":"max"'))
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex adapter: skills/list, collaborationMode/list, skills/changed, /plan, /compact, /review, skill inputs, and -32601 fallback', async () => {
  const root = tmp('aa-m2-codex-')
  const fakeCodex = join(root, 'fake-codex-cmds.mjs')
  const logFile = join(root, 'calls.jsonl')
  writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const log = (m, p) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ m, p }) + '\\n')
let skillsVersion = 1
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (!msg.id) return
  log(msg.method, msg.params)
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex/0.171' } })
  if (msg.method === 'model/list') return send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ model: 'gpt-5.3', displayName: 'GPT 5.3', isDefault: true }] } })
  if (msg.method === 'skills/list') {
    const skills = skillsVersion === 1
      ? [{ name: 'triage', description: 'Triage bugs', shortDescription: 'Triage', path: '/repo/.agents/skills/triage/SKILL.md', scope: 'repo', enabled: true, pluginId: null }]
      : [{ name: 'triage', description: 'Triage bugs', path: '/repo/.agents/skills/triage/SKILL.md', scope: 'repo', enabled: true, pluginId: null }, { name: 'audit', description: 'Audit code', path: '/home/.codex/skills/audit/SKILL.md', scope: 'user', enabled: true, pluginId: null }]
    return send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ cwd: msg.params?.cwds?.[0] ?? '/w', skills, errors: [] }] } })
  }
  if (msg.method === 'collaborationMode/list') {
    if (process.env.LEGACY_CODEX === '1') return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
    return send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ name: 'Default', mode: 'default', model: null, reasoning_effort: null }, { name: 'Plan', mode: 'plan', model: null, reasoning_effort: null }] } })
  }
  if (msg.method === 'thread/start') {
    const id = 'thr-1'
    send({ jsonrpc: '2.0', method: 'thread/started', params: { thread: { id, cwd: msg.params?.cwd } } })
    return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id }, model: 'gpt-5.3' } })
  }
  if (msg.method === 'thread/settings/update') {
    if (process.env.LEGACY_CODEX === '1') return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    send({ jsonrpc: '2.0', method: 'thread/settings/updated', params: { threadId: msg.params.threadId, threadSettings: { model: 'gpt-5.3', effort: msg.params.effort ?? null, collaborationMode: msg.params.collaborationMode } } })
    return
  }
  if (msg.method === 'thread/compact/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: msg.params.threadId, item: { type: 'contextCompaction', id: 'cmp-1' } } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: msg.params.threadId, item: { type: 'contextCompaction', id: 'cmp-1' } } })
    return
  }
  if (msg.method === 'review/start') {
    const turnId = 'rev-turn-1'
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] }, reviewThreadId: msg.params.threadId } })
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: turnId } } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (msg.method === 'turn/start') {
    const tid = msg.params.threadId
    const turnId = 't-' + Date.now()
    const hasTrigger = (msg.params.input ?? []).some((i) => i.type === 'text' && i.text.includes('TRIGGER_SKILLS_CHANGED'))
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } })
    if (hasTrigger) {
      skillsVersion = 2
      send({ jsonrpc: '2.0', method: 'skills/changed', params: {} })
    }
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, item: { type: 'agentMessage', id: 'am-1', text: 'ok' } } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } })
    return
  }
  if (msg.method === 'thread/name/set') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'mcpServerStatus/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ name: 'docs', authStatus: 'connected', tools: { search: {} } }], nextCursor: null } })
    return
  }
  if (msg.method === 'account/rateLimits/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { rateLimits: { primary: { usedPercent: 12 } } } })
    return
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
  )
  chmodSync(fakeCodex, 0o755)

  const adapter = createCodexAdapter({ command: process.execPath, args: [fakeCodex] })
  try {
    assert.equal(adapter.capabilities().commands, true)
    assert.equal(adapter.capabilities().skills, true)
    assert.equal(adapter.capabilities().planMode, true)
    assert.equal(adapter.capabilities().compact, true)

    const pre = await adapter.listCommands!({ cwd: '/repo' })
    assert.deepEqual(pre.commands.map((c) => c.name), ['plan', 'compact', 'review', 'model', 'effort', 'rename', 'mcp', 'status', 'triage'])
    assert.deepEqual(pre.modes?.map((m) => m.id), ['default', 'plan'])

    const s = await adapter.open({ sessionId: 'cx-1', cwd: '/repo', mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // /plan on -> thread/settings/update + mode_changed + turn/start includes collaborationMode
    const pOn = await s.executeCommand!({ command: 'plan', args: 'on' })
    assert.equal(pOn.ok, true)
    assert.equal(pOn.planMode, true)
    assert.equal(pOn.modeId, 'plan')
    await waitFor(() => evs.some((e) => e.kind === 'mode_changed' && (e as { planMode?: boolean }).planMode === true), 3000, 'codex mode_changed')

    // Skill execution via executeCommand -> { type: 'skill', name, path } + collaborationMode in turn/start
    const skRes = await s.executeCommand!({ command: 'triage', args: 'check logs' })
    assert.equal(skRes.ok, true)
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 3000, 'skill turn ended')

    // Slash-prefixed prompt() also triggers { type: 'skill' } and skills/changed emits commands_updated
    await s.prompt('11111111-1111-4111-8111-111111111111', '/triage TRIGGER_SKILLS_CHANGED')
    await waitFor(() => evs.some((e) => e.kind === 'commands_updated'), 3000, 'commands_updated from skills/changed')
    const updated = evs.find((e) => e.kind === 'commands_updated') as Extract<SessionEventDraft, { kind: 'commands_updated' }>
    assert.ok(updated.commands.some((c) => c.name === 'audit'))

    // /compact, /review, /model, /effort, /rename, /mcp, /status
    assert.equal((await s.executeCommand!({ command: 'compact' })).ok, true)
    await waitFor(() => evs.some((e) => e.kind === 'compaction_ended'), 3000, 'compaction_ended')
    assert.equal((await s.executeCommand!({ command: 'review', args: '--base main' })).ok, true)
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 3, 3000, 'review turn_ended')
    const mList = await s.executeCommand!({ command: 'model' })
    assert.equal(mList.ok, true)
    assert.match(mList.output ?? '', /gpt-5\.3/)
    const eSet = await s.executeCommand!({ command: 'effort', args: 'high' })
    assert.equal(eSet.ok, true)
    assert.match(eSet.output ?? '', /high/)
    const rSet = await s.executeCommand!({ command: 'rename', args: 'Fix auth' })
    assert.equal(rSet.ok, true)
    assert.match(rSet.output ?? '', /Fix auth/)
    const mcpRes = await s.executeCommand!({ command: 'mcp' })
    assert.equal(mcpRes.ok, true)
    assert.match(mcpRes.output ?? '', /docs/)
    const stRes = await s.executeCommand!({ command: 'status' })
    assert.equal(stRes.ok, true)
    assert.match(stRes.output ?? '', /primary=12%/)

    // Verify wire calls
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l: string) => JSON.parse(l)) as Array<{ m: string; p: any }>
    const turnWithSkill = calls.find((c) => c.m === 'turn/start' && Array.isArray(c.p.input) && c.p.input.some((i: any) => i.type === 'skill'))
    assert.ok(turnWithSkill, 'turn/start received { type: "skill" } input')
    assert.equal(turnWithSkill!.p.collaborationMode?.mode, 'plan')
    assert.equal(turnWithSkill!.p.collaborationMode?.settings?.model, 'gpt-5.3')
    const revCall = calls.find((c) => c.m === 'review/start')
    assert.deepEqual(revCall?.p?.target, { type: 'baseBranch', branch: 'main' })
  } finally {
    await adapter.dispose()
  }

  // Verify graceful -32601 fallback on older Codex CLIs lacking collaborationMode/list & thread/settings/update
  const legacyAdapter = createCodexAdapter({ command: process.execPath, args: [fakeCodex], env: { LEGACY_CODEX: '1' } })
  try {
    const legCmds = await legacyAdapter.listCommands!({ cwd: '/repo' })
    assert.deepEqual(legCmds.modes?.map((m) => m.id), ['default', 'plan'])
    const legSes = await legacyAdapter.open({ sessionId: 'cx-leg', cwd: '/repo', mode: 'write', planMode: true })
    const legRes = await legSes.executeCommand!({ command: 'plan', args: 'off' })
    assert.equal(legRes.ok, true)
    assert.equal(legRes.planMode, false)
  } finally {
    await legacyAdapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('ACP adapter: modes parsing, available_commands_update/current_mode_update (live & suppressReplay), cold probe, session/set_mode, and strict image gating', async () => {
  const root = tmp('aa-m2-acp-')
  const fakeAcp = join(root, 'fake-acp-m2.mjs')
  const logFile = join(root, 'acp-calls.jsonl')
  writeFileSync(
    fakeAcp,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const log = (m, p) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ m, p }) + '\\n')
let seq = 0
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (!msg.id) return
  log(msg.method, msg.params)
  if (msg.method === 'initialize') {
    return send({
      jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { embeddedContext: true }, // NO image: true -> must disable image blocks!
          sessionCapabilities: { delete: {} },
        },
      },
    })
  }
  if (msg.method === 'session/new') {
    const sid = 'acp-s-' + (++seq)
    send({
      jsonrpc: '2.0', id: msg.id, result: {
        sessionId: sid,
        modes: {
          currentModeId: 'code',
          availableModes: [{ id: 'code', name: 'Code' }, { id: 'plan', name: 'Plan' }],
        },
      },
    })
    setTimeout(() => {
      send({
        jsonrpc: '2.0', method: 'session/update', params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'acp-audit', description: 'Audit project', input: { hint: '[scope]' } }],
          },
        },
      })
    }, 10)
    return
  }
  if (msg.method === 'session/load') {
    const sid = msg.params.sessionId
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'acp-audit', description: 'Audit project' }] },
      },
    })
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
      },
    })
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, modes: { currentModeId: 'plan', availableModes: [{ id: 'code', name: 'Code' }, { id: 'plan', name: 'Plan' }] } } })
  }
  if (msg.method === 'session/set_mode') {
    const sid = msg.params.sessionId
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'current_mode_update', currentModeId: msg.params.modeId } } })
    return
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ran:' + JSON.stringify(msg.params.prompt) } } } })
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
  )
  chmodSync(fakeAcp, 0o755)

  const adapter = createDialectAcpAdapter('opencode', { command: fakeAcp })
  const keepsAdapter = createDialectAcpAdapter('cursor', { command: fakeAcp })
  try {
    // 1. Cold listCommands probes disposable session/new and cleans up via session/delete
    const cold = await adapter.listCommands!({ cwd: root })
    assert.ok(cold.commands.some((c) => c.name === 'acp-audit' && c.argumentHint === '[scope]'))
    assert.deepEqual(cold.modes?.map((m) => m.id), ['code', 'plan'])
    assert.equal(adapter.capabilities().commands, true)
    assert.equal(adapter.capabilities().planMode, true)
    assert.equal(adapter.capabilities().imagePrompts, false, 'promptCapabilities without image:true must yield imagePrompts: false')

    // keepsEverySession dialect (cursor) skips disposable session/new on cold listCommands
    const callsBeforeCursor = readFileSync(logFile, 'utf8').trim().split('\n').length
    await keepsAdapter.listCommands!({ cwd: root })
    const callsAfterCursor = readFileSync(logFile, 'utf8').trim().split('\n')
    assert.ok(!callsAfterCursor.slice(callsBeforeCursor).some((l: string) => JSON.parse(l).m === 'session/new'), 'keepsEverySession must not spawn disposable session/new')

    // 2. Open with session/load (suppressReplay=true): commands & current_mode_update are NOT swallowed!
    const loaded = await adapter.open({ sessionId: 'acp-m2-load', cwd: root, engineRef: 'acp-ext-1', mode: 'write' })
    const loadedCmds = await loaded.listCommands!()
    assert.ok(loadedCmds.commands.some((c) => c.name === 'acp-audit'))
    assert.equal(loadedCmds.modeId, 'plan')
    assert.equal(loadedCmds.planMode, true)

    // 3. Toggle plan off via configure() -> session/set_mode('code')
    const evs: SessionEventDraft[] = []
    loaded.onEvent((e) => evs.push(e))
    const cfg = await adapter.configure!({ sessionId: 'acp-m2-load', planMode: false }) as { hotSwitched?: boolean; planMode?: boolean; modeId?: string }
    assert.equal(cfg.hotSwitched, true)
    assert.equal(cfg.planMode, false)
    assert.equal(cfg.modeId, 'code')
    assert.ok(evs.some((e) => e.kind === 'mode_changed' && (e as { modeId?: string }).modeId === 'code'))

    // 4. Execute /acp-audit & unknown command
    const execOk = await loaded.executeCommand!({ command: 'acp-audit', args: 'src' })
    assert.equal(execOk.ok, true)
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 3000, 'acp-audit turn')
    const execBad = await loaded.executeCommand!({ command: 'nonexistent' })
    assert.equal(execBad.ok, false)

    // 5. Image prompt strictly gated when imagePrompts === false (no type:'image' block!)
    await loaded.prompt('11111111-1111-4111-8111-111111111111', 'look', { kind: 'user' }, [{
      id: 'att1', name: 'pic.png', kind: 'image', mediaType: 'image/png', localPath: '/tmp/pic.png', base64Image: 'AAAA',
    }])
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2, 3000, 'image gated turn')
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l: string) => JSON.parse(l)) as Array<{ m: string; p: any }>
    const imgPrompt = calls.filter((c) => c.m === 'session/prompt').at(-1)!
    assert.ok(!imgPrompt.p.prompt.some((b: any) => b.type === 'image'), 'must omit image block when promptCapabilities.image is not true')
    assert.ok(imgPrompt.p.prompt.some((b: any) => b.type === 'text' && b.text.includes('[Attached file: pic.png at /tmp/pic.png]')))
  } finally {
    await adapter.dispose()
    await keepsAdapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('ACP session/load preserves currentModeId=plan across permissionModes dialects and syncs early events through DeviceNode', async () => {
  const root = tmp('aa-m2-acp-load-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const fakeAcp = join(root, 'fake-acp-load.mjs')
  const logFile = join(root, 'acp-load-calls.jsonl')
  writeFileSync(
    fakeAcp,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const log = (m, p) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ m, p }) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (!msg.id) return
  log(msg.method, msg.params)
  if (msg.method === 'initialize') {
    // Omitted promptCapabilities -> imagePrompts MUST be false!
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  }
  if (msg.method === 'session/new') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-new-fallback' } })
  }
  if (msg.method === 'session/load') {
    const sid = msg.params.sessionId
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'loadcmd', description: 'Loaded command' }, { name: 'plan', description: 'Slash plan' }] },
      },
    })
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
      },
    })
    return send({
      jsonrpc: '2.0', id: msg.id, result: {
        sessionId: sid,
        modes: { currentModeId: 'plan', availableModes: [{ id: 'autoEdit', name: 'Auto Edit' }, { id: 'plan', name: 'Plan' }] },
      },
    })
  }
  if (msg.method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
  }
  if (msg.method === 'session/set_config_option') {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
  )
  chmodSync(fakeAcp, 0o755)

  const hub = await FakeHub.start()
  // 'gemini' dialect defines permissionModes: { read: 'plan', write: 'autoEdit', full: 'yolo' }
  const geminiAdapter = createDialectAcpAdapter('gemini', { command: fakeAcp })
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'gem-1', name: 'Gemini ACP', adapter: geminiAdapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('acp-load-pair')
    await node.link.pair('acp-load-pair')
    await node.start()
    await waitFor(() => hub.hellos.length >= 1, 5000, 'hello')

    // Resume via DeviceNode (writes: true -> permissionTier 'write', NO explicit planMode/modeId)
    const opened = await hub.call('node.session.open', {
      sessionId: 'ACP-LOAD-1', agentId: 'gem-1', mode: 'resume', engineRef: 'ext-acp-99', cwd: workspace, writes: true, permissionMode: 'write',
    })
    assert.equal(opened.session.planMode, true, 'session/load plan mode must NOT be clobbered by dialect permissionModes')
    assert.equal(opened.session.modeId, 'plan')
    assert.ok(opened.session.commands?.some((c: { name: string }) => c.name === 'loadcmd'))
    assert.deepEqual(opened.session.availableModes?.map((m: { id: string }) => m.id), ['autoEdit', 'plan'])

    await waitFor(() => hub.eventsOf('ACP-LOAD-1').some((e) => e.draft.kind === 'commands_updated'), 3000, 'commands_updated synced')
    const acpLoadCmdsEvt = hub.eventsOf('ACP-LOAD-1').find((e) => e.draft.kind === 'commands_updated')!.draft as Extract<SessionEventDraft, { kind: 'commands_updated' }>
    assert.deepEqual(acpLoadCmdsEvt.modes?.map((m) => m.id), ['autoEdit', 'plan'], 'session/load commands_updated must include parsed modes')
    await waitFor(() => hub.eventsOf('ACP-LOAD-1').some((e) => e.draft.kind === 'mode_changed' && (e.draft as { modeId?: string }).modeId === 'plan'), 3000, 'mode_changed synced')

    // Omitted promptCapabilities -> imagePrompts MUST be false and image blocks stripped
    assert.equal(geminiAdapter.capabilities().imagePrompts, false)

    // Direct session prompt with local attachment confirms omitted promptCapabilities omits image blocks
    const rawSession = await geminiAdapter.open({ sessionId: 'raw-img-check', cwd: workspace, engineRef: 'ext-acp-99', mode: 'write' })
    const rawEvs: SessionEventDraft[] = []
    rawSession.onEvent((e) => rawEvs.push(e))
    await rawSession.prompt('22222222-2222-4222-8222-222222222222', 'check omitted', { kind: 'user' }, [{
      id: 'att-omit', name: 'omit.png', kind: 'image', mediaType: 'image/png', localPath: '/tmp/omit.png', base64Image: 'AAAA',
    }])
    await waitFor(() => rawEvs.some((e) => e.kind === 'turn_ended'), 3000, 'raw prompt ended')
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l: string) => JSON.parse(l)) as Array<{ m: string; p: any }>
    const lastPrompt = calls.filter((c) => c.m === 'session/prompt').at(-1)!
    assert.equal(lastPrompt.p.prompt.some((b: any) => b.type === 'image'), false, 'omitted promptCapabilities must NOT emit image blocks')
    assert.ok(lastPrompt.p.prompt.some((b: any) => b.type === 'text' && b.text.includes('[Attached file: omit.png at /tmp/omit.png]')))

    // /plan fallback also checks host.cachedCommands when session/set_mode & set_config_option fail with -32601
    const raw2 = await geminiAdapter.open({ sessionId: 'raw-plan-cache', cwd: workspace, mode: 'write' })
    const planFallback = await raw2.executeCommand!({ command: 'plan', args: 'design auth' })
    assert.equal(planFallback.ok, true)
    assert.equal(planFallback.planMode, true)
  } finally {
    await node.stop()
    await hub.close()
    await geminiAdapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('ACP promptCapabilities: { image: true } enables imagePrompts and sends image blocks', async () => {
  const root = tmp('aa-m2-acp-img-')
  const fakeAcp = join(root, 'fake-acp-img.mjs')
  const logFile = join(root, 'acp-img.jsonl')
  writeFileSync(
    fakeAcp,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const log = (m, p) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ m, p }) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (!msg.id) return
  log(msg.method, msg.params)
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } })
  }
  if (msg.method === 'session/new') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-img-1' } })
  }
  if (msg.method === 'session/prompt') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
  )
  chmodSync(fakeAcp, 0o755)
  const adapter = createAcpAdapter({ command: fakeAcp })
  try {
    const s = await adapter.open({ sessionId: 'img-s1', cwd: root })
    assert.equal(adapter.capabilities().imagePrompts, true)
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('11111111-1111-4111-8111-111111111111', 'look', { kind: 'user' }, [{
      id: 'att1', name: 'pic.png', kind: 'image', mediaType: 'image/png', localPath: '/tmp/pic.png', base64Image: 'AAAA',
    }])
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 3000, 'img turn ended')
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l: string) => JSON.parse(l)) as Array<{ m: string; p: any }>
    const sentPrompt = calls.find((c) => c.m === 'session/prompt')!
    assert.ok(sentPrompt.p.prompt.some((b: any) => b.type === 'image' && b.data === 'AAAA'))
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex /compact and /review return graceful { ok: false, handled: false, error } on -32601 instead of throwing', async () => {
  const root = tmp('aa-m2-codex-32601-')
  const fakeCodex = join(root, 'fake-codex-32601.mjs')
  writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (!msg.id) return
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex/0.1' } })
  if (msg.method === 'thread/start') return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1' } } })
  if (msg.method === 'thread/compact/start' || msg.method === 'review/start') {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } })
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
  )
  chmodSync(fakeCodex, 0o755)
  const adapter = createCodexAdapter({ command: process.execPath, args: [fakeCodex] })
  try {
    const s = await adapter.open({ sessionId: 'cx-32601', cwd: root, mode: 'write' })
    const cmp = await s.executeCommand!({ command: 'compact' })
    assert.equal(cmp.ok, false)
    assert.equal(cmp.handled, false)
    assert.match(String(cmp.error), /method not found/i)

    const rev = await s.executeCommand!({ command: 'review' })
    assert.equal(rev.ok, false)
    assert.equal(rev.handled, false)
    assert.match(String(rev.error), /method not found/i)
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode: configure busy guard, void/event null-clear sync, single attachment prep on fallback, draft sanitization, and <1 MiB commands budget', async () => {
  const root = tmp('aa-m2-node-hardening-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const hub = await FakeHub.start()

  let emitter!: DraftEmitter
  let sessionState: 'idle' | 'running' | 'closed' = 'idle'
  let configureMode: 'void' | 'emit_default' = 'emit_default'
  const prompted: Array<{ text: string; atts?: unknown }> = []

  const hugeCommands = Array.from({ length: 500 }, (_, i) => ({
    name: `cmd_${String(i).padStart(3, '0')}_${'x'.repeat(100)}`,
    description: 'D'.repeat(2_000),
    argumentHint: 'H'.repeat(500),
    source: 'custom' as const,
    aliases: Array.from({ length: 20 }, (__, j) => `alias_${i}_${j}_${'a'.repeat(100)}`),
  }))

  const adapter: AgentAdapter = {
    kind: 'hardening',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    capabilities: () => ({
      fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false },
      withdraw: false, discover: false, commands: true, skills: true, planMode: true,
    }),
    listCommands: async () => ({ commands: hugeCommands, modes: [{ id: 'default', label: 'Default' }, { id: 'plan', label: 'Plan' }], source: 'runtime' }),
    configure: async (o) => {
      if (configureMode === 'void') return undefined
      if (o.planMode === null || o.modeId === null) {
        emitter.emit({ kind: 'mode_changed', planMode: false, modeId: 'acceptEdits' })
      } else if (o.planMode === true) {
        emitter.emit({ kind: 'mode_changed', planMode: true, modeId: 'plan' })
      }
      return { hotSwitched: true }
    },
    open: async (o) => {
      emitter = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId,
        engineRef: () => `eng-${o.sessionId}`,
        whenEngineRef: async () => `eng-${o.sessionId}`,
        state: () => sessionState,
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async (_id, text, _origin, atts) => { prompted.push({ text, atts }) },
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
        listCommands: async () => ({ commands: hugeCommands, source: 'runtime' }),
      }
    },
    dispose: async () => undefined,
  }

  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'hard-1', name: 'Hardening', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  let prepCount = 0
  const origPrepare = node.attachments.prepare.bind(node.attachments)
  node.attachments.prepare = async (sid, atts) => {
    prepCount++
    if (atts && atts.every((a) => !a.ref)) {
      return atts.map((a) => ({ ...a, localPath: `/tmp/${a.name}` }))
    }
    return origPrepare(sid, atts)
  }

  try {
    hub.pairCodes.add('hard-pair')
    await node.link.pair('hard-pair')
    await node.start()
    await waitFor(() => hub.hellos.length >= 1, 5000, 'hello')

    // 1. 500 max-sized commands (~2.5 MiB raw) must be budgeted cleanly under LIMITS.maxFrameBytes (1 MiB)
    const bigAgentCmds = await hub.call('node.agent.commands', { agentId: 'hard-1', cwd: workspace })
    assert.equal(AgentCommandsResultSchema.safeParse(bigAgentCmds).success, true)
    assert.ok(utf8ByteLength(JSON.stringify(bigAgentCmds)) <= 800 * 1024)
    assert.ok(utf8ByteLength(JSON.stringify(bigAgentCmds)) < LIMITS.maxFrameBytes)

    await hub.call('node.session.open', { sessionId: 'H-1', agentId: 'hard-1', mode: 'new', cwd: workspace, writes: true })
    const bigSesCmds = await hub.call('node.session.commands', { sessionId: 'H-1' })
    assert.equal(SessionCommandsResultSchema.safeParse(bigSesCmds).success, true)
    assert.ok(utf8ByteLength(JSON.stringify(bigSesCmds)) < LIMITS.maxFrameBytes)

    // 2. configure busy guard catches session.state() === 'running' even when meta.state === 'idle'
    sessionState = 'running'
    await assert.rejects(
      hub.call('node.session.configure', { sessionId: 'H-1', planMode: true }),
      (e: { code?: string }) => e.code === 'E_CONFLICT',
    )
    sessionState = 'idle'

    // 3. null-clear syncs SessionMeta with emitted mode_changed ('acceptEdits', planMode: false)
    await hub.call('node.session.configure', { sessionId: 'H-1', planMode: true })
    const clearedWithEvt = await hub.call('node.session.configure', { sessionId: 'H-1', planMode: null })
    assert.equal(clearedWithEvt.session.planMode, false)
    assert.equal(clearedWithEvt.session.modeId, 'acceptEdits')

    // And void configure null-clear removes keys cleanly
    configureMode = 'void'
    const clearedVoid = await hub.call('node.session.configure', { sessionId: 'H-1', planMode: null, modeId: null })
    assert.equal('planMode' in clearedVoid.session, false)
    assert.equal('modeId' in clearedVoid.session, false)

    // 4. Fallback node.session.command (no executeCommand) prepares attachments ONCE
    prepCount = 0
    const cmdFallback = await hub.call('node.session.command', {
      sessionId: 'H-1',
      command: 'customcmd',
      args: 'hello',
      attachments: [{ id: 'att1', name: 'note.txt', kind: 'file' }],
    })
    assert.equal(cmdFallback.ok, true)
    assert.equal(prepCount, 1, 'fallback queue.deliver must prepare attachments only once')
    assert.equal(prompted.length, 1)

    // 5. Unsanitized mode_changed & command_result drafts from adapter are sanitized before Hub append
    emitter.emit({ kind: 'mode_changed', modeId: '   ', reason: 'R'.repeat(3_000) })
    emitter.emit({ kind: 'mode_changed', modeId: 'M'.repeat(200), reason: 'ok' })
    emitter.emit({ kind: 'command_result', command: ' ', ok: true, output: 'O'.repeat(80_000), error: 'E'.repeat(3_000), modeId: '' })
    emitter.emit({ kind: 'commands_updated', commands: hugeCommands })
    await waitFor(() => hub.eventsOf('H-1').some((e) => e.draft.kind === 'commands_updated'), 4000, 'sanitized events arrived')
    for (const ev of hub.eventsOf('H-1')) {
      assert.equal(SessionEventDraftSchema.safeParse(ev.draft).success, true, `invalid sanitized event: ${ev.draft.kind}`)
    }
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude SDK & stream-json: /plan <task> steers mid-turn, local_command_output clamps to 2000, claudeRoot forwarded to session', async () => {
  const root = tmp('aa-m2-claude-fixes-')
  const customRoot = join(root, 'custom-claude-root')
  const projectDir = join(root, 'proj')
  mkdirSync(join(customRoot, 'commands'), { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(customRoot, 'commands', 'customrootcmd.md'), '---\ndescription: From claudeRoot\n---\nBody')

  const permCalls: string[] = []
  const inboxPushes: Array<{ msg: unknown; opts: unknown }> = []
  let pushEvent!: (msg: Record<string, unknown>) => void
  let endStream!: () => void

  const fakeQueryImpl = (({ prompt }: any): ClaudeSdkQuery => {
    void (async () => { for await (const m of prompt) inboxPushes.push({ msg: m, opts: undefined }) })()
    const queue: Record<string, unknown>[] = []
    let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
    let closed = false
    pushEvent = (msg) => {
      if (closed) return
      if (waiter) { const w = waiter; waiter = undefined; w({ value: msg as unknown as SDKMessage, done: false }) }
      else queue.push(msg)
    }
    endStream = () => {
      closed = true
      if (waiter) { const w = waiter; waiter = undefined; w({ value: undefined as unknown as SDKMessage, done: true }) }
    }
    return {
      async next() {
        if (queue.length > 0) return { value: queue.shift() as unknown as SDKMessage, done: false }
        if (closed) return { value: undefined as unknown as SDKMessage, done: true }
        return new Promise((resolve) => { waiter = resolve })
      },
      async return() { endStream(); return { value: undefined, done: true } },
      async throw(e: unknown) { endStream(); throw e },
      [Symbol.asyncIterator]() { return this },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async (m: string) => { permCalls.push(m) },
      applyFlagSettings: async () => undefined,
      initializationResult: async () => ({ commands: [] }),
      supportedCommands: async () => [],
      supportedModels: async () => [],
      close: () => endStream(),
    } as unknown as ClaudeSdkQuery
  }) as any

  // Note: NO CLAUDE_CONFIG_DIR in spec.env — only options.claudeRoot!
  const sdkAdapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQueryImpl, claudeRoot: customRoot })
  try {
    const s = await sdkAdapter.open({ sessionId: 'sdk-fix-1', cwd: projectDir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // claudeRoot forwarded into session.listCommands()
    const sesCmds = await s.listCommands!()
    assert.ok(sesCmds.commands.some((c) => c.name === 'customrootcmd'), 'session.listCommands must use options.claudeRoot')

    // Idle local_command_output > 2000 chars clamped to <= 2000
    pushEvent({ type: 'system', subtype: 'local_command_output', content: 'Z'.repeat(3_500) })
    await waitFor(() => evs.some((e) => e.kind === 'notice'), 3000, 'idle local_command_output notice')
    const notice = evs.find((e) => e.kind === 'notice') as Extract<SessionEventDraft, { kind: 'notice' }>
    assert.equal(notice.text?.length, 2_000)
    assert.equal(SessionEventDraftSchema.safeParse(notice).success, true)

    // Mid-turn /plan <task> must call steer() (only 1 turn_started!)
    await s.prompt('11111111-1111-4111-8111-111111111111', 'start long task')
    assert.equal(s.state(), 'running')
    const turnsBefore = evs.filter((e) => e.kind === 'turn_started').length
    const planSteer = await s.executeCommand!({ command: 'plan', args: 'analyze auth' })
    assert.equal(planSteer.ok, true)
    assert.equal(planSteer.planMode, true)
    assert.equal(evs.filter((e) => e.kind === 'turn_started').length, turnsBefore, 'mid-turn /plan <task> must steer, not start a new turn')
    assert.equal(evs.filter((e) => e.kind === 'user_message' && e.input === 'analyze auth').length, 1)
  } finally {
    await sdkAdapter.dispose()
  }

  // Also test stream-json ClaudeSession claudeRoot forwarding & mid-turn /plan <task> steer
  const fakeScript = join(root, 'fake-cc-steer.mjs')
  const stdinLog = join(root, 'cc-stdin.jsonl')
  writeFileSync(
    fakeScript,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (l) => {
  appendFileSync(${JSON.stringify(stdinLog)}, l + '\\n')
  const m = JSON.parse(l)
  if (m.type === 'user' && JSON.stringify(m).includes('SLOW')) {
    send({ type: 'system', subtype: 'local_command_output', content: 'Q'.repeat(3_500) })
  }
})
`,
  )
  chmodSync(fakeScript, 0o755)
  const cliAdapter = createClaudeAdapter({ command: fakeScript }, { transport: 'stream-json', claudeRoot: customRoot })
  try {
    const cs = await cliAdapter.open({ sessionId: 'cli-fix-1', cwd: projectDir, mode: 'write' })
    const cevs: SessionEventDraft[] = []
    cs.onEvent((e) => cevs.push(e))
    const cliCmds = await cs.listCommands!()
    assert.ok(cliCmds.commands.some((c) => c.name === 'customrootcmd'), 'ClaudeSession.listCommands must use options.claudeRoot')
    await cs.prompt('22222222-2222-4222-8222-222222222222', 'SLOW')
    const turnsBefore = cevs.filter((e) => e.kind === 'turn_started').length
    const pSteer = await cs.executeCommand!({ command: 'plan', args: 'check routes' })
    assert.equal(pSteer.ok, true)
    assert.equal(cevs.filter((e) => e.kind === 'turn_started').length, turnsBefore, 'ClaudeSession mid-turn /plan <task> must steer')
  } finally {
    await cliAdapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('claude-commands: >=200 commands never starve skills and empty ---\\n--- frontmatter parses cleanly', async () => {
  const root = tmp('aa-m2-cc-cmds-')
  const cfgDir = join(root, 'cfg')
  mkdirSync(join(cfgDir, 'commands'), { recursive: true })
  mkdirSync(join(cfgDir, 'skills', 'important-skill'), { recursive: true })
  for (let i = 0; i < 210; i++) {
    writeFileSync(join(cfgDir, 'commands', `cmd-${String(i).padStart(3, '0')}.md`), `---\ndescription: Cmd ${i}\n---\nBody`)
  }
  writeFileSync(join(cfgDir, 'skills', 'important-skill', 'SKILL.md'), '---\ndescription: Must not be starved\n---\nSkill body')

  try {
    const decls = await discoverClaudeFilesystemCommands({ claudeConfigDir: cfgDir })
    assert.ok(decls.some((d) => d.name === 'important-skill' && d.source === 'skill'), 'skills must not be starved by >=200 commands')

    const emptyOnly = parseClaudeCommandFrontmatter('---\n---\n', 'emptyfm')
    assert.deepEqual(emptyOnly, { name: 'emptyfm', description: '' })

    const emptyWithBody = parseClaudeCommandFrontmatter('---\n---\nReal body line', 'emptyfm2')
    assert.deepEqual(emptyWithBody, { name: 'emptyfm2', description: 'Real body line' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Iteration 3 regression: node.session.list and offline Outbox stay safely under LIMITS.maxFrameBytes', async () => {
  const root = tmp('aa-m2-iter3-frame-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const hub = await FakeHub.start()

  const largeCommands = Array.from({ length: 500 }, (_, i) => ({
    name: `cmd-${String(i).padStart(3, '0')}`,
    description: 'D'.repeat(1_000),
    source: 'native' as const,
    argumentHint: 'H'.repeat(80),
  }))
  const emitters = new Map<string, DraftEmitter>()
  const adapter: AgentAdapter = {
    kind: 'codex',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    capabilities: () => ({ fork: 'none', ask: [], forkProbe: 'unsupported', steer: false, queue: { supported: false, durable: false }, withdraw: false, discover: false, commands: true, skills: true, planMode: true }),
    catalog: async (): Promise<CatalogInfo> => ({ models: [{ id: 'm1', name: 'M1' }], model: 'm1', canSwitch: true, source: 'runtime' }),
    listCommands: async () => ({ commands: largeCommands, modes: [{ id: 'code', label: 'Code' }, { id: 'plan', label: 'Plan' }], source: 'runtime' }),
    open: async (o) => {
      const em = new DraftEmitter(o.sessionId)
      emitters.set(o.sessionId, em)
      return {
        sessionId: o.sessionId,
        engineRef: () => `eng-${o.sessionId}`,
        whenEngineRef: async () => `eng-${o.sessionId}`,
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => em.onEvent(cb),
        listCommands: async () => ({ commands: largeCommands, modes: [{ id: 'code', label: 'Code' }, { id: 'plan', label: 'Plan' }], source: 'runtime' }),
        prompt: async () => undefined,
        steer: async () => false,
        answer: async () => false,
        cancel: async () => undefined,
        close: async () => undefined,
      }
    },
    dispose: async () => undefined,
  }

  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } }),
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'big-1', name: 'Big Agent', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('iter3-frame-pair')
    await node.link.pair('iter3-frame-pair')
    await node.start()
    await waitFor(() => hub.hellos.length >= 1, 5000, 'hello')

    // 1. Small single session under budget preserves commands & availableModes in node.session.list
    await hub.call('node.session.open', { sessionId: 'LIST-SMALL', agentId: 'big-1', mode: 'new', cwd: workspace, writes: true })
    emitters.get('LIST-SMALL')!.emit({
      kind: 'commands_updated',
      commands: [{ name: 'small', description: 'Small cmd', source: 'native' }],
      modes: [{ id: 'code', label: 'Code' }],
    })
    await waitFor(() => hub.eventsOf('LIST-SMALL').some((e) => e.draft.kind === 'commands_updated'), 3000, 'small commands')
    const smallList = await hub.call('node.session.list', { agentId: 'big-1', limit: 200 })
    assert.equal(parseResult('node.session.list', smallList).ok, true)
    assert.equal(smallList.sessions[0].commands?.length, 1)
    assert.equal(smallList.sessions[0].availableModes?.length, 1)

    // 2. >= 2 sessions carrying ~575 KiB commands each (> 1 MiB combined) must NOT overflow LIMITS.maxFrameBytes
    await hub.call('node.session.open', { sessionId: 'LIST-BIG-1', agentId: 'big-1', mode: 'new', cwd: workspace, writes: true })
    await hub.call('node.session.open', { sessionId: 'LIST-BIG-2', agentId: 'big-1', mode: 'new', cwd: workspace, writes: true })
    await hub.call('node.session.commands', { sessionId: 'LIST-BIG-1' })
    await hub.call('node.session.commands', { sessionId: 'LIST-BIG-2' })

    const bigList = await hub.call('node.session.list', { agentId: 'big-1', limit: 200 })
    assert.equal(SessionListResultSchema.safeParse(bigList).success, true)
    assert.equal(parseResult('node.session.list', bigList).ok, true)
    assert.equal(bigList.sessions.length, 3)
    assert.ok(utf8ByteLength(JSON.stringify(bigList)) < LIMITS.maxFrameBytes)
    // Device-side SessionMeta retains commands for node.session.commands
    const singleCmds = await hub.call('node.session.commands', { sessionId: 'LIST-BIG-1' })
    assert.equal(singleCmds.commands.length, 500)

    // 3. Offline Outbox with ~730 KiB commands_updated + two ~164 KiB command_result + trailing notice drains completely
    node.link.forceDisconnect()
    await waitFor(() => node.link.state() !== 'online', 3000, 'disconnected')

    const em = emitters.get('LIST-BIG-1')!
    const huge730kCmds = Array.from({ length: 500 }, (_, i) => ({
      name: `huge-${String(i).padStart(3, '0')}`,
      description: 'X'.repeat(1_380),
      source: 'native' as const,
    }))
    em.emit({ kind: 'commands_updated', commands: huge730kCmds, modes: [{ id: 'code', label: 'Code' }] })
    em.emit({ kind: 'command_result', command: 'run1', args: 'A'.repeat(100_000), ok: true, output: 'O'.repeat(64_000) })
    em.emit({ kind: 'command_result', command: 'run2', args: 'B'.repeat(100_000), ok: true, output: 'P'.repeat(64_000) })
    em.emit({ kind: 'notice', tone: 'info', text: 'trailing notice after huge events' })

    assert.ok(node.link.outbox.size() >= 4, 'all offline events queued in outbox')
    await waitFor(() => node.link.state() === 'online', 5000, 'reconnected')
    await waitFor(() => node.link.outbox.size() === 0, 6000, 'offline outbox drained')
    const evs = hub.eventsOf('LIST-BIG-1')
    assert.ok(evs.some((e) => e.draft.kind === 'commands_updated'))
    assert.equal(evs.filter((e) => e.draft.kind === 'command_result').length, 2)
    assert.ok(evs.some((e) => e.draft.kind === 'notice' && (e.draft as { text?: string }).text === 'trailing notice after huge events'))

    // 4. Individual unsendable > LIMITS.maxFrameBytes event in outbox does not permanently wedge subsequent events
    node.link.forceDisconnect()
    await waitFor(() => node.link.state() !== 'online', 3000, 'disconnected 2')
    node.link.emit({
      kind: 'notice',
      tone: 'info',
      text: 'Z'.repeat(LIMITS.maxFrameBytes + 10_000),
      sessionId: 'LIST-BIG-1',
      agentPath: [],
      receivedAt: Date.now(),
      source: { streamId: 'manual-oversize', seq: 999_001, index: 0 },
    })
    node.link.emit({
      kind: 'notice',
      tone: 'info',
      text: 'after-oversized-notice',
      sessionId: 'LIST-BIG-1',
      agentPath: [],
      receivedAt: Date.now(),
      source: { streamId: 'manual-oversize', seq: 999_002, index: 0 },
    })
    await waitFor(() => node.link.state() === 'online', 5000, 'reconnected 2')
    await waitFor(() => node.link.outbox.size() === 0, 6000, 'outbox unblocked after oversized singleton')
    assert.ok(hub.eventsOf('LIST-BIG-1').some((e) => e.draft.kind === 'notice' && (e.draft as { text?: string }).text === 'after-oversized-notice'))
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Iteration 3 regression: reopen configure(planMode: null|false) and restored open(resume, planMode: false) clear stale modeId: plan', async () => {
  const root = tmp('aa-m2-iter3-plan-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const hub = await FakeHub.start()

  const openCalls: OpenOptions[] = []
  const makeAdapter = (): AgentAdapter => ({
    kind: 'codex',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    capabilities: () => ({ fork: 'none', ask: [], forkProbe: 'unsupported', steer: false, queue: { supported: false, durable: false }, withdraw: false, discover: false, commands: true, skills: false, planMode: true }),
    catalog: async (): Promise<CatalogInfo> => ({ models: [{ id: 'm1', name: 'M1' }], model: 'm1', canSwitch: true, source: 'runtime' }),
    // Intentionally omit configure() so DeviceNode takes the reopen fallback path
    open: async (o) => {
      openCalls.push({ ...o })
      const em = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId,
        engineRef: () => `eng-${o.sessionId}`,
        whenEngineRef: async () => `eng-${o.sessionId}`,
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => em.onEvent(cb),
        prompt: async () => undefined,
        steer: async () => false,
        answer: async () => false,
        cancel: async () => undefined,
        close: async () => undefined,
      }
    },
    dispose: async () => undefined,
  })

  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const node1 = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations,
    store,
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'reopen-1', name: 'Reopen Agent', adapter: makeAdapter() }],
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('iter3-plan-pair')
    await node1.link.pair('iter3-plan-pair')
    await node1.start()
    await waitFor(() => hub.hellos.length >= 1, 5000, 'hello 1')

    // 1. Open with planMode: true, modeId: 'plan', then configure({ planMode: null }) on reopen path
    const opened = await hub.call('node.session.open', {
      sessionId: 'REOPEN-1', agentId: 'reopen-1', mode: 'new', cwd: workspace, writes: true, planMode: true, modeId: 'plan',
    })
    assert.equal(opened.session.planMode, true)
    assert.equal(opened.session.modeId, 'plan')

    const cfgNull = await hub.call('node.session.configure', { sessionId: 'REOPEN-1', planMode: null })
    assert.equal('planMode' in cfgNull.session, false)
    assert.equal('modeId' in cfgNull.session, false)
    const afterNullOpen = openCalls.at(-1)!
    assert.equal(afterNullOpen.planMode, undefined)
    assert.equal(afterNullOpen.modeId, undefined, 'reopen configure(planMode: null) must NOT pass modeId: plan to adapter.open')

    // 2. Same check for configure({ planMode: false }) when modeId is 'PLAN'
    await hub.call('node.session.configure', { sessionId: 'REOPEN-1', planMode: true, modeId: 'PLAN' })
    const cfgFalse = await hub.call('node.session.configure', { sessionId: 'REOPEN-1', planMode: false })
    assert.equal(cfgFalse.session.planMode, false)
    assert.equal('modeId' in cfgFalse.session, false)
    const afterFalseOpen = openCalls.at(-1)!
    assert.equal(afterFalseOpen.planMode, false)
    assert.equal(afterFalseOpen.modeId, undefined, 'reopen configure(planMode: false) must NOT pass modeId: PLAN to adapter.open')

    // 3. Persist { planMode: true, modeId: 'plan' }, restart DeviceNode, then call node.session.open({ mode: 'resume', planMode: false })
    await hub.call('node.session.configure', { sessionId: 'REOPEN-1', planMode: true, modeId: 'plan' })
    await node1.stop()

    const node2 = new DeviceNode({
      hubUrl: hub.url,
      homeDir,
      stateDir,
      locations,
      store,
      device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
      agents: [{ id: 'reopen-1', name: 'Reopen Agent', adapter: makeAdapter() }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    try {
      await node2.start()
      await waitFor(() => hub.hellos.length >= 2, 5000, 'hello 2')
      openCalls.length = 0
      const resumed = await hub.call('node.session.open', {
        sessionId: 'REOPEN-1', agentId: 'reopen-1', mode: 'resume', cwd: workspace, writes: true, planMode: false,
      })
      assert.equal(resumed.session.planMode, false)
      assert.equal('modeId' in resumed.session, false, 'resumed session with planMode: false must clear stale modeId: plan')
      assert.equal(openCalls.length, 1)
      assert.equal(openCalls[0]!.planMode, false)
      assert.equal(openCalls[0]!.modeId, undefined, 'open({ mode: resume, planMode: false }) must NOT pass modeId: plan to adapter.open')
    } finally {
      await node2.stop()
    }
  } finally {
    await node1.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Iteration 4 regression: failed ACP session/load does not leak available_commands_update, current_mode_update, or config_option_update into fallback session/new', async () => {
  const root = tmp('aa-m2-iter4-acp-fail-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const hub = await FakeHub.start()
  const fakeAcp = join(root, 'fake-acp-load-fail.mjs')
  writeFileSync(
    fakeAcp,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let newSeq = 0
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (!msg.id) return
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  }
  if (msg.method === 'session/load') {
    const sid = msg.params.sessionId
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'stale-from-failed-load', description: 'Must NOT leak' }],
        },
      },
    })
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
      },
    })
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [{ id: 'mode', category: 'mode', currentValue: 'plan', options: [{ value: 'code' }, { value: 'plan' }] }],
        },
      },
    })
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'session not found' } })
  }
  if (msg.method === 'session/new') {
    const sid = 'new_sess_' + (++newSeq)
    return send({
      jsonrpc: '2.0', id: msg.id, result: {
        sessionId: sid,
        modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }, { id: 'plan', name: 'Plan' }] },
      },
    })
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
  )
  chmodSync(fakeAcp, 0o755)

  const geminiAdapter = createDialectAcpAdapter('gemini', { command: fakeAcp })
  const plainAdapter = createAcpAdapter({ command: fakeAcp })
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [
      { id: 'gem-fail', name: 'Gemini Fail', adapter: geminiAdapter },
      { id: 'plain-fail', name: 'Plain ACP Fail', adapter: plainAdapter },
    ],
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('iter4-acp-fail-pair')
    await node.link.pair('iter4-acp-fail-pair')
    await node.start()
    await waitFor(() => hub.hellos.length >= 1, 5000, 'hello')

    // 1. Dialect ACP (gemini): failed session/load falls back to session/new
    const gemOpened = await hub.call('node.session.open', {
      sessionId: 'ACP-FAIL-GEMINI', agentId: 'gem-fail', mode: 'resume', engineRef: 'stale-ref-1', cwd: workspace, writes: true, permissionMode: 'write',
    })
    assert.equal(gemOpened.session.planMode, false, 'gemini fallback session must have planMode: false')
    assert.ok(gemOpened.session.modeId === 'code' || gemOpened.session.modeId === 'autoEdit', `unexpected gemini modeId: ${String(gemOpened.session.modeId)}`)
    assert.equal(
      (gemOpened.session.commands ?? []).some((c: { name: string }) => c.name === 'stale-from-failed-load'),
      false,
      'opened.session.commands must not contain stale-from-failed-load',
    )

    const gemCmds = await hub.call('node.session.commands', { sessionId: 'ACP-FAIL-GEMINI' })
    assert.equal(
      gemCmds.commands.some((c: { name: string }) => c.name === 'stale-from-failed-load'),
      false,
      'node.session.commands must not leak stale-from-failed-load',
    )

    // 2. Plain ACP (createAcpAdapter): failed session/load falls back to session/new
    const plainOpened = await hub.call('node.session.open', {
      sessionId: 'ACP-FAIL-PLAIN', agentId: 'plain-fail', mode: 'resume', engineRef: 'stale-ref-2', cwd: workspace, writes: true, permissionMode: 'write',
    })
    assert.equal(plainOpened.session.planMode, false, 'plain ACP fallback session must have planMode: false')
    assert.equal(plainOpened.session.modeId, 'code', 'plain ACP fallback session must use session/new currentModeId: code')
    assert.equal(
      (plainOpened.session.commands ?? []).some((c: { name: string }) => c.name === 'stale-from-failed-load'),
      false,
      'plain opened.session.commands must not contain stale-from-failed-load',
    )

    const plainCmds = await hub.call('node.session.commands', { sessionId: 'ACP-FAIL-PLAIN' })
    assert.equal(
      plainCmds.commands.some((c: { name: string }) => c.name === 'stale-from-failed-load'),
      false,
      'plain node.session.commands must not leak stale-from-failed-load',
    )

    // Allow any buffered/async events to flush before asserting absence of leaked events
    await new Promise((r) => setTimeout(r, 80))

    for (const sid of ['ACP-FAIL-GEMINI', 'ACP-FAIL-PLAIN']) {
      const evs = hub.eventsOf(sid)
      assert.equal(
        evs.some((e) => e.draft.kind === 'commands_updated' && e.draft.commands.some((c) => c.name === 'stale-from-failed-load')),
        false,
        `${sid}: Hub must NOT receive commands_updated with stale-from-failed-load`,
      )
      assert.equal(
        evs.some((e) => e.draft.kind === 'mode_changed' && ((e.draft as { modeId?: string }).modeId === 'plan' || (e.draft as { planMode?: boolean }).planMode === true)),
        false,
        `${sid}: Hub must NOT receive mode_changed { modeId: 'plan', planMode: true }`,
      )
    }
  } finally {
    await node.stop()
    await hub.close()
    await geminiAdapter.dispose()
    await plainAdapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex adapter integrates native permissionProfile/list with plan mode and restores prior profile on /plan off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-perm-prof-'))
  const logFile = join(dir, 'rpc.jsonl')
  const fakeCodex = join(dir, 'fake-codex-perm.mjs')
  writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const log = (m, p) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ m, p }) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (!msg.id) return
  log(msg.method, msg.params)
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex/0.171' } })
  if (msg.method === 'model/list') return send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ model: 'gpt-5.3', displayName: 'GPT 5.3', isDefault: true }] } })
  if (msg.method === 'skills/list') return send({ jsonrpc: '2.0', id: msg.id, result: { data: [] } })
  if (msg.method === 'permissionProfile/list') {
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [
          { id: ':read-only', allowed: true },
          { id: ':workspace', allowed: true },
          { id: ':danger-full-access', allowed: true },
        ],
      },
    })
  }
  if (msg.method === 'collaborationMode/list') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ name: 'Default', mode: 'default' }, { name: 'Plan', mode: 'plan' }] } })
  }
  if (msg.method === 'thread/start') {
    const id = 'thr-perm-1'
    send({ jsonrpc: '2.0', method: 'thread/started', params: { thread: { id, cwd: msg.params?.cwd } } })
    return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id }, model: 'gpt-5.3' } })
  }
  if (msg.method === 'thread/settings/update') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    send({
      jsonrpc: '2.0',
      method: 'thread/settings/updated',
      params: {
        threadId: msg.params.threadId,
        threadSettings: {
          ...(msg.params.sandbox ? { sandbox: msg.params.sandbox } : {}),
          collaborationMode: msg.params.collaborationMode,
        },
      },
    })
    return
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
  )
  chmodSync(fakeCodex, 0o755)
  const adapter = createCodexAdapter({ command: process.execPath, args: [fakeCodex] })
  try {
    const listed = await adapter.listCommands!({ cwd: dir })
    assert.deepEqual(listed.modes?.map((m) => m.id), ['read-only', 'workspace-write', 'danger-full-access', 'plan'])

    const s = await adapter.open({ sessionId: 'cx-perm-1', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    const sListed = await s.listCommands!()
    assert.equal(sListed.modeId, 'workspace-write')
    assert.equal(sListed.planMode, false)

    // Switch to danger-full-access via native modeId
    const fullCfg = (await adapter.configure!({ sessionId: 'cx-perm-1', modeId: 'danger-full-access' })) as { planMode?: boolean; modeId?: string }
    assert.equal(fullCfg.planMode, false)
    assert.equal(fullCfg.modeId, 'danger-full-access')

    // Switch to plan, then toggle off -> restores danger-full-access
    await adapter.configure!({ sessionId: 'cx-perm-1', modeId: 'plan' })
    const offRes = await s.executeCommand!({ command: 'plan', args: 'off' })
    assert.equal(offRes.ok, true)
    assert.equal(offRes.planMode, false)
    assert.equal(offRes.modeId, 'danger-full-access')

    const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { m: string; p: Record<string, unknown> })
    const fullUpdate = entries.find((e) => e.m === 'thread/settings/update' && e.p.sandbox === 'danger-full-access')
    assert.ok(fullUpdate, 'expected thread/settings/update with sandbox: danger-full-access')
    assert.equal(fullUpdate.p.approvalPolicy, 'never')
    assert.ok(evs.some((e) => e.kind === 'mode_changed' && (e as { modeId?: string }).modeId === 'danger-full-access'))
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode: in-place configure({ modeId, planMode: false }) persists permissionMode emitted by adapter', async () => {
  const root = tmp('aa-m2-node-mode-perm-')
  const homeDir = join(root, 'home')
  const stateDir = join(root, 'state')
  const workspace = join(root, 'ws')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const hub = await FakeHub.start()

  let permMode: string = 'acceptEdits'
  let emitter: DraftEmitter | undefined
  const fakeAdapter: AgentAdapter = {
    kind: 'claude',
    capabilities: () => ({
      fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false },
      withdraw: false, discover: false, commands: true, skills: false, planMode: true, compact: false,
    }),
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    async configure(opts) {
      if (opts.modeId === 'bypassPermissions') {
        permMode = 'bypassPermissions'
        emitter?.emit({ kind: 'mode_changed', planMode: false, modeId: 'bypassPermissions', permissionMode: 'full' })
        return { hotSwitched: true, planMode: false, modeId: 'bypassPermissions' }
      }
      return { hotSwitched: true, planMode: false, modeId: permMode }
    },
    async open(opts) {
      emitter = new DraftEmitter(opts.sessionId)
      return {
        sessionId: opts.sessionId,
        engineRef: () => 'eng-sync-1',
        whenEngineRef: async () => 'eng-sync-1',
        state: () => 'idle',
        canSteer: () => false,
        pendingRequests: () => 0,
        activeTasks: () => 0,
        onEvent: (fn) => emitter!.onEvent(fn),
        prompt: async () => undefined,
        cancel: async () => undefined,
        answer: async () => true,
        close: async () => undefined,
      }
    },
    dispose: async () => undefined,
  }

  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'h'), vault: join(root, 'v'), workspace } }),
    device: { name: 'ModePermTest', platform: 'linux', os: {}, app: { name: 'n', version: '1' } },
    agents: [{ id: 'claude', name: 'Claude', kind: 'claude', adapter: fakeAdapter }],
    backoff: { baseMs: 20, capMs: 80 },
  })
  try {
    hub.pairCodes.add('code-mode-perm')
    await node.link.pair('code-mode-perm')
    await node.start()
    await waitFor(() => hub.hellos.length === 1)

    const opened = await hub.call('node.session.open', {
      sessionId: 'S-PERM-SYNC',
      agentId: 'claude',
      mode: 'new',
      cwd: workspace,
      writes: true,
      permissionMode: 'write',
    })
    assert.equal(opened.session.permissionMode, 'write')

    // Frontend ModePicker sends { modeId: 'bypassPermissions', planMode: false } without permissionMode
    const switched = await hub.call('node.session.configure', {
      sessionId: 'S-PERM-SYNC',
      modeId: 'bypassPermissions',
      planMode: false,
    })
    assert.equal(switched.session.modeId, 'bypassPermissions')
    assert.equal(switched.session.planMode, false)
    assert.equal(switched.session.permissionMode, 'full', 'adapter-emitted permissionMode must not be clobbered back to write')
    assert.equal(switched.session.writes, true)
    assert.equal(node.sessionMeta('S-PERM-SYNC')?.permissionMode, 'full')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('node.session.command skips command_result transcript event when adapter returns handled: false', async () => {
  const root = tmp('aa-cmd-unhandled-')
  const stateDir = join(root, 'state')
  const homeDir = join(root, 'home')
  const workspace = join(root, 'ws')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const hub = await FakeHub.start()

  let emitter: DraftEmitter | undefined
  const fakeAdapter: AgentAdapter = {
    kind: 'super',
    capabilities: () => ({
      fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false },
      withdraw: false, discover: false, commands: true, skills: false, planMode: true, compact: false,
    }),
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    async open(opts) {
      emitter = new DraftEmitter(opts.sessionId)
      return {
        sessionId: opts.sessionId,
        engineRef: () => 'eng-unhandled-1',
        whenEngineRef: async () => 'eng-unhandled-1',
        state: () => 'idle',
        canSteer: () => false,
        pendingRequests: () => 0,
        activeTasks: () => 0,
        onEvent: (fn) => emitter!.onEvent(fn),
        prompt: async () => undefined,
        executeCommand: async ({ command }) => {
          if (command === 'known_fail') return { ok: false, handled: true, error: 'Invalid argument' }
          return { ok: false, handled: false, error: `Unknown command: /${command}` }
        },
        cancel: async () => undefined,
        answer: async () => true,
        close: async () => undefined,
      }
    },
    dispose: async () => undefined,
  }

  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'h'), vault: join(root, 'v'), workspace } }),
    device: { name: 'CmdUnhandledTest', platform: 'linux', os: {}, app: { name: 'n', version: '1' } },
    agents: [{ id: 'chief', name: 'Anywhere', kind: 'super', adapter: fakeAdapter }],
    backoff: { baseMs: 20, capMs: 80 },
  })
  try {
    hub.pairCodes.add('code-cmd-unhandled')
    await node.link.pair('code-cmd-unhandled')
    await node.start()
    await waitFor(() => hub.hellos.length === 1)

    await hub.call('node.session.open', {
      sessionId: 'S-CMD-UNHANDLED',
      agentId: 'chief',
      mode: 'new',
      cwd: workspace,
      writes: true,
    })

    // Unhandled command returns { ok: false, handled: false } so web can fall back to send(),
    // and MUST NOT emit a red `command_result` card into the session transcript.
    const unhandled = await hub.call('node.session.command', {
      sessionId: 'S-CMD-UNHANDLED',
      command: 'data_train/train/path',
    })
    assert.equal(unhandled.ok, false)
    assert.equal(unhandled.handled, false)
    assert.match(unhandled.error ?? '', /Unknown command/)
    await new Promise((r) => setTimeout(r, 40))
    const eventsAfterUnhandled = hub.eventsOf('S-CMD-UNHANDLED').filter((e) => e.draft.kind === 'command_result')
    assert.equal(eventsAfterUnhandled.length, 0, 'handled:false must not pollute transcript with command_result')

    // Genuine handled failure still emits a command_result event.
    const handledFail = await hub.call('node.session.command', {
      sessionId: 'S-CMD-UNHANDLED',
      command: 'known_fail',
    })
    assert.equal(handledFail.ok, false)
    assert.equal(handledFail.handled, true)
    await waitFor(() => hub.eventsOf('S-CMD-UNHANDLED').some((e) => e.draft.kind === 'command_result'))
    const cmdEv = hub.eventsOf('S-CMD-UNHANDLED').find((e) => e.draft.kind === 'command_result')!
    assert.equal((cmdEv.draft as { ok?: boolean }).ok, false)
    assert.equal((cmdEv.draft as { error?: string }).error, 'Invalid argument')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
