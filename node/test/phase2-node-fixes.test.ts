/**
 * Phase 2 regression tests for `@anywhereai/node`:
 * - KI-05: `ensureSharedSkillsDir` blocks path traversal & unsafe frontmatter `entry.name`
 * - KI-06: `parseFrontmatter` strips leading UTF-8 BOM (`\uFEFF`)
 * - DO-1.2: `validateCustomAcpAgent` rejects `'ds-bot'` id and `dsh`/`ds-bot` commands via basename/ext/PATH/realpathSync
 * - CT-02: `DeviceNode.ask` supports `mode: 'readonly_resume'` when `resumeReadonlyVerified === true` & `ask.includes('readonly_resume')`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, join } from 'node:path'
import { discoverDeviceSkills, ensureSharedSkillsDir } from '../src/skills.ts'
import { validateCustomAcpAgent } from '../src/adapters/acp-dialects.ts'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, SideAskOptions } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const TEMP_BASE = '/tmp/aa-p2-node-agents'

function makeTempDir(prefix: string): string {
  mkdirSync(TEMP_BASE, { recursive: true })
  return realpathSync(mkdtempSync(join(TEMP_BASE, prefix)))
}

test('KI-05: ensureSharedSkillsDir rejects path traversal, separators, absolute paths, and unsafe frontmatter names', () => {
  const root = makeTempDir('ki05-skills-')
  try {
    const seedDir = join(root, 'seeds')
    const skillsDir = join(root, 'shared', 'skills')
    const absEscapeTarget = join(root, 'abs-escaped')
    mkdirSync(seedDir, { recursive: true })

    const maliciousCases: Array<{ dir: string; frontmatterName: string }> = [
      { dir: 'trav-parent', frontmatterName: '../escaped' },
      { dir: 'trav-dotdot', frontmatterName: '..' },
      { dir: 'trav-dot', frontmatterName: '.' },
      { dir: 'trav-hidden', frontmatterName: '.hidden-evil' },
      { dir: 'trav-slash', frontmatterName: 'nested/sub' },
      { dir: 'trav-backslash', frontmatterName: 'nested\\sub' },
      { dir: 'trav-abs', frontmatterName: absEscapeTarget },
      { dir: 'trav-spaces', frontmatterName: 'bad skill name' },
    ]
    for (const c of maliciousCases) {
      const d = join(seedDir, c.dir)
      mkdirSync(d, { recursive: true })
      writeFileSync(
        join(d, 'SKILL.md'),
        `---\nname: "${c.frontmatterName}"\ndescription: Malicious test\n---\n# Malicious\n`,
        'utf8',
      )
    }

    // Legitimate seed skill with alphanumeric, dot, underscore, hyphen
    const safeDir = join(seedDir, 'safe-seed')
    mkdirSync(safeDir, { recursive: true })
    writeFileSync(
      join(safeDir, 'SKILL.md'),
      '---\nname: safe_skill-1.0\ndescription: Legitimate skill\nwhenToUse: Always\n---\n# Safe\n',
      'utf8',
    )

    const result = ensureSharedSkillsDir({ skillsDir, seedDirs: [seedDir] })
    assert.deepEqual(result.seeded, ['safe_skill-1.0'])

    assert.equal(existsSync(join(skillsDir, 'safe_skill-1.0', 'SKILL.md')), true)
    assert.equal(existsSync(join(root, 'shared', 'escaped', 'SKILL.md')), false, 'must not write to parent directory')
    assert.equal(existsSync(join(root, 'shared', 'SKILL.md')), false, 'must not write into parent via ..')
    assert.equal(existsSync(join(skillsDir, 'SKILL.md')), false, 'must not write directly to skillsDir via .')
    assert.equal(existsSync(join(skillsDir, '.hidden-evil', 'SKILL.md')), false)
    assert.equal(existsSync(join(skillsDir, 'nested', 'sub', 'SKILL.md')), false)
    assert.equal(existsSync(join(absEscapeTarget, 'SKILL.md')), false, 'must not write to absolute path')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('KI-06: discoverDeviceSkills & ensureSharedSkillsDir strip UTF-8 BOM in frontmatter', () => {
  const root = makeTempDir('ki06-bom-')
  try {
    const seedDir = join(root, 'seeds')
    const skillsDir = join(root, 'skills')
    mkdirSync(join(seedDir, 'bom-dir'), { recursive: true })
    writeFileSync(
      join(seedDir, 'bom-dir', 'SKILL.md'),
      '\uFEFF---\r\nname: bom-skill\r\ndescription: "BOM skill description"\r\nwhenToUse: \'When file starts with UTF-8 BOM\'\r\n---\r\n# Body\r\n',
      'utf8',
    )
    writeFileSync(
      join(seedDir, 'bom-flat.md'),
      '\uFEFF---\nname: bom-flat-skill\nsummary: Flat BOM summary\nwhen: Flat BOM trigger\n---\n# Flat\n',
      'utf8',
    )

    const discovered = discoverDeviceSkills(seedDir)
    const dirSkill = discovered.find((s) => s.name === 'bom-skill')
    const flatSkill = discovered.find((s) => s.name === 'bom-flat-skill')
    assert.ok(dirSkill, 'BOM-prefixed SKILL.md should parse frontmatter name')
    assert.equal(dirSkill.description, 'BOM skill description')
    assert.equal(dirSkill.whenToUse, 'When file starts with UTF-8 BOM')
    assert.ok(flatSkill, 'BOM-prefixed flat .md should parse frontmatter name')
    assert.equal(flatSkill.description, 'Flat BOM summary')
    assert.equal(flatSkill.whenToUse, 'Flat BOM trigger')

    const seeded = ensureSharedSkillsDir({ skillsDir, seedDirs: [seedDir] })
    assert.deepEqual(seeded.seeded.sort(), ['bom-flat-skill', 'bom-skill'])
    assert.ok(readFileSync(join(skillsDir, 'bom-skill', 'SKILL.md'), 'utf8').includes('BOM skill description'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('DO-1.2: validateCustomAcpAgent reserves dsh/ds-bot/dsh-acp IDs and blocks ds-bot & bundled runtime paths while allowing user-installed dsh CLI', () => {
  const root = makeTempDir('do12-acp-')
  const origPath = process.env['PATH']
  try {
    const expectValidationErr = (input: unknown, label: string) => {
      assert.throws(
        () => validateCustomAcpAgent(input),
        (err: unknown) => (err as { code?: string })?.code === 'E_VALIDATION',
        `expected E_VALIDATION for ${label}`,
      )
    }

    // 1. Reserved built-in IDs remain strictly blocked
    expectValidationErr({ id: 'ds-bot', name: 'DS Bot', command: 'my-cli', args: [] }, 'reserved id ds-bot')
    expectValidationErr({ id: 'DS-BOT', name: 'DS Bot Upper', command: 'my-cli', args: [] }, 'reserved id DS-BOT')
    expectValidationErr({ id: 'dsh', name: 'DSH', command: 'my-cli', args: [] }, 'reserved id dsh')
    expectValidationErr({ id: 'dsh-acp', name: 'DSH ACP', command: 'my-cli', args: [] }, 'reserved built-in ACP id dsh-acp')

    // 2. Internal ds-bot command basenames, extensions, paths, and AnywhereAI bundled runtime paths remain blocked
    for (const cmd of [
      'ds-bot',
      'ds-bot.cmd',
      'ds-bot.cjs',
      '/opt/app/ds-bot.mjs',
      'C:\\Program Files\\AnywhereAI\\ds-bot.exe',
      '/app/resources/runtime/node_modules/@deepseek-ai/dsh-acp/bin/dsh',
      '/app/desktop/runtime/node_modules/.bin/dsh',
      '/var/lib/anywhereai/dsh-runtime/dsh',
      '/opt/anywhereai/current/dsh',
      '/app/runtime/host.mjs',
    ]) {
      expectValidationErr({ id: 'custom-agent', name: 'Custom', command: cmd, args: [] }, `command=${cmd}`)
    }

    // 3. Explicit symlink path resolving via realpathSync to ds-bot or bundled runtime remains blocked
    const binDir = join(root, 'bin')
    const bundledBinDir = join(root, 'runtime', 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(bundledBinDir, { recursive: true })
    const realUserDsh = join(binDir, 'dsh')
    const realBundledDsh = join(bundledBinDir, 'dsh')
    const realDsBot = join(binDir, 'ds-bot.mjs')
    const realSafe = join(binDir, 'legit-acp')
    for (const f of [realUserDsh, realBundledDsh, realDsBot, realSafe]) {
      writeFileSync(f, '#!/bin/sh\nexit 0\n', 'utf8')
      chmodSync(f, 0o755)
    }
    const symToBundledDsh = join(binDir, 'my-bundled-wrapper')
    const symToDsBot = join(binDir, 'my-wrapper-b')
    const symToUserDsh = join(binDir, 'my-user-dsh')
    symlinkSync(realBundledDsh, symToBundledDsh)
    symlinkSync(realDsBot, symToDsBot)
    symlinkSync(realUserDsh, symToUserDsh)

    expectValidationErr(
      { id: 'custom-sym-1', name: 'Symlink to bundled dsh', command: symToBundledDsh, args: [] },
      'explicit symlink to bundled dsh',
    )
    expectValidationErr(
      { id: 'custom-sym-2', name: 'Symlink to ds-bot.mjs', command: symToDsBot, args: [] },
      'explicit symlink to ds-bot.mjs',
    )

    // 4. Bare command resolved via process.env.PATH -> realpathSync -> ds-bot / bundled dsh remains blocked
    process.env['PATH'] = `${binDir}${delimiter}${origPath ?? ''}`
    expectValidationErr(
      { id: 'custom-path-1', name: 'PATH alias to bundled dsh', command: 'my-bundled-wrapper', args: [] },
      'process.env.PATH alias to bundled dsh',
    )
    expectValidationErr(
      { id: 'custom-path-2', name: 'PATH alias to ds-bot', command: 'my-wrapper-b', args: [] },
      'process.env.PATH alias to ds-bot',
    )

    // 5. Bare command resolved via custom agent env.PATH -> realpathSync -> bundled dsh remains blocked
    process.env['PATH'] = origPath ?? ''
    expectValidationErr(
      { id: 'custom-env-path', name: 'Custom env PATH alias', command: 'my-bundled-wrapper', args: [], env: { PATH: binDir } },
      'custom env.PATH alias to bundled dsh',
    )

    // 6. User-installed standalone dsh CLI is allowed under a non-reserved custom ACP id (issue #16)
    for (const userCmd of ['dsh', 'DSH.EXE', '/usr/local/bin/dsh', realUserDsh, symToUserDsh]) {
      const ok = validateCustomAcpAgent({
        id: 'local-dsh-worker',
        name: 'Local DeepSeek Harness',
        command: userCmd,
        args: ['--profile', 'acp'],
      })
      assert.equal(ok.id, 'local-dsh-worker')
      assert.equal(ok.command, userCmd)
      assert.deepEqual(ok.args, ['--profile', 'acp'])
    }

    // 7. Legitimate non-dsh command still passes cleanly
    const clean = validateCustomAcpAgent({
      id: 'legit-custom',
      name: 'Legit ACP',
      command: realSafe,
      args: ['--acp'],
    })
    assert.equal(clean.id, 'legit-custom')
    assert.equal(clean.command, realSafe)
  } finally {
    if (origPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = origPath
    rmSync(root, { recursive: true, force: true })
  }
})

test('CT-02: DeviceNode.ask supports readonly_resume only when resumeReadonlyVerified === true and ask includes readonly_resume', async () => {
  const root = makeTempDir('ct02-readonly-resume-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const workspace = join(root, 'workspace'); mkdirSync(workspace, { recursive: true })
  const hub = await FakeHub.start()

  const verifiedCalls: SideAskOptions[] = []
  let unverifiedCalls = 0
  let missingAskFlagCalls = 0

  function makeStubAdapter(opts: {
    kind: string
    engineRef?: string | undefined
    ask: Array<'fork' | 'snapshot' | 'digest' | 'readonly_resume'>
    resumeReadonlyVerified?: boolean
    onAsk: (o: SideAskOptions) => void
  }): AgentAdapter {
    return {
      kind: opts.kind,
      detect: async () => ({ found: true, signedIn: 'yes' }),
      listModels: async () => [{ id: 'm1', name: 'M1' }],
      capabilities: () => ({
        fork: 'none',
        ask: opts.ask,
        ...(opts.resumeReadonlyVerified !== undefined ? { resumeReadonlyVerified: opts.resumeReadonlyVerified } : {}),
        steer: false,
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: false,
      }),
      async askSide(o: SideAskOptions) {
        opts.onAsk(o)
        return { text: `rr-reply:${o.mode}:${o.engineRef ?? 'none'}:${o.question}`, includesInflight: false }
      },
      async open(o) {
        const emitter = new DraftEmitter(o.sessionId)
        return {
          sessionId: o.sessionId,
          engineRef: () => opts.engineRef,
          whenEngineRef: async () => opts.engineRef,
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
      dispose: async () => undefined,
    }
  }

  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'ud'),
    args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace },
  })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'CT02Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [
      {
        id: 'rr-verified',
        adapter: makeStubAdapter({
          kind: 'stub:rr-verified',
          engineRef: 'eng-rr-1',
          ask: ['readonly_resume', 'digest'],
          resumeReadonlyVerified: true,
          onAsk: (o) => { verifiedCalls.push(o) },
        }),
      },
      {
        id: 'rr-no-ref',
        adapter: makeStubAdapter({
          kind: 'stub:rr-no-ref',
          engineRef: undefined,
          ask: ['readonly_resume', 'digest'],
          resumeReadonlyVerified: true,
          onAsk: (o) => { verifiedCalls.push(o) },
        }),
      },
      {
        id: 'rr-unverified',
        adapter: makeStubAdapter({
          kind: 'stub:rr-unverified',
          engineRef: 'eng-rr-2',
          ask: ['readonly_resume', 'digest'],
          resumeReadonlyVerified: false,
          onAsk: () => { unverifiedCalls++ },
        }),
      },
      {
        id: 'rr-missing-ask',
        adapter: makeStubAdapter({
          kind: 'stub:rr-missing-ask',
          engineRef: 'eng-rr-3',
          ask: ['digest'],
          resumeReadonlyVerified: true,
          onAsk: () => { missingAskFlagCalls++ },
        }),
      },
    ],
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('pair-ct02-1')
    await node.link.pair('pair-ct02-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'initial hello')

    await hub.call('node.session.open', { sessionId: 'S_VERIFIED', agentId: 'rr-verified', mode: 'new', cwd: workspace, writes: false })
    await hub.call('node.session.open', { sessionId: 'S_NO_REF', agentId: 'rr-no-ref', mode: 'new', cwd: workspace, writes: false })
    await hub.call('node.session.open', { sessionId: 'S_UNVERIFIED', agentId: 'rr-unverified', mode: 'new', cwd: workspace, writes: false })
    await hub.call('node.session.open', { sessionId: 'S_MISSING_ASK', agentId: 'rr-missing-ask', mode: 'new', cwd: workspace, writes: false })

    // 1. Verified adapter serves readonly_resume end-to-end
    const res = await hub.call('node.session.ask', {
      sessionId: 'S_VERIFIED',
      question: 'check progress',
      mode: 'readonly_resume',
    })
    assert.equal(res.modeUsed, 'readonly_resume')
    assert.equal(res.answer, 'rr-reply:readonly_resume:eng-rr-1:check progress')
    assert.equal(res.basedOn.includesInflight, false)
    assert.equal(verifiedCalls.length, 1)
    assert.equal(verifiedCalls[0]?.mode, 'readonly_resume')
    assert.equal(verifiedCalls[0]?.engineRef, 'eng-rr-1')

    // 2. Tools remain strictly forbidden for readonly_resume
    await assert.rejects(
      hub.call('node.session.ask', { sessionId: 'S_VERIFIED', question: 'x', mode: 'readonly_resume', allowTools: true }),
      (e: any) => e.code === 'E_VALIDATION',
    )

    // 3. Requesting unsupported mode ('fork') on verified adapter returns hint including 'readonly_resume'
    await assert.rejects(
      hub.call('node.session.ask', { sessionId: 'S_VERIFIED', question: 'x', mode: 'fork' }),
      (e: any) => e.code === 'E_FORK_UNSUPPORTED' && JSON.stringify(e.details?.hint) === '["readonly_resume","digest"]',
    )

    // 4. Verified adapter without engineRef rejects with E_NO_ENGINE_REF without invoking askSide
    await assert.rejects(
      hub.call('node.session.ask', { sessionId: 'S_NO_REF', question: 'x', mode: 'readonly_resume' }),
      (e: any) => e.code === 'E_NO_ENGINE_REF',
    )
    assert.equal(verifiedCalls.length, 1)

    // 5. Unverified adapter (resumeReadonlyVerified: false) rejects with E_FORK_UNSUPPORTED & hint=['digest']
    await assert.rejects(
      hub.call('node.session.ask', { sessionId: 'S_UNVERIFIED', question: 'x', mode: 'readonly_resume' }),
      (e: any) => e.code === 'E_FORK_UNSUPPORTED' && JSON.stringify(e.details?.hint) === '["digest"]',
    )
    assert.equal(unverifiedCalls, 0)

    // 6. Verified flag without ask.includes('readonly_resume') also rejects with E_FORK_UNSUPPORTED
    await assert.rejects(
      hub.call('node.session.ask', { sessionId: 'S_MISSING_ASK', question: 'x', mode: 'readonly_resume' }),
      (e: any) => e.code === 'E_FORK_UNSUPPORTED' && JSON.stringify(e.details?.hint) === '["digest"]',
    )
    assert.equal(missingAskFlagCalls, 0)
  } finally {
    await node.stop().catch(() => undefined)
    await hub.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})
