import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  AgentCommandsResultSchema,
  SessionCommandResultSchema,
  SessionCommandsResultSchema,
  SlashCommandDeclSchema,
} from '@anywhereai/protocol'
// @ts-expect-error production runtime is plain ESM
import { applyDshMode, DEFAULT_DSH_MODES, executeDshCommand, listDshCommands, listDshSkills, mapDshCommandToDecl, parseSlashInput, readDshModes, readDshModeState, readPlanState, resolveConfigureTargetSessionId, sanitizeAgentModes, sanitizeSlashCommands, setPlanState } from '../runtime/host-commands.mjs'

function makeFakeDshHarness({ cwd, dshHome, agentsHome }: { cwd: string; dshHome: string; agentsHome: string }) {
  const scopeKey = { preset: 'standard' }
  let leaseDisposed = 0
  let activePlan = false
  let pendingPlan: boolean | undefined
  let openTurn = false
  const executedLines: Array<{ line: string; attachments: unknown[] }> = []
  const promptDispatches: Array<{ line: string; attachments: unknown }> = []

  const planModeSvc = {
    get() {
      return pendingPlan === undefined ? { active: activePlan } : { active: activePlan, pending: pendingPlan }
    },
    set(_agent: unknown, active: boolean) {
      const effective = pendingPlan ?? activePlan
      if (effective === active) return 'noop'
      if (openTurn) {
        pendingPlan = active
        return activePlan === active ? 'cancelled' : 'queued'
      }
      activePlan = active
      pendingPlan = undefined
      return 'committed'
    },
  }

  const builtinCommands = [
    { definitionId: '@deepseek-ai/dsh-plan-mode', name: 'plan', description: 'Enter or leave plan mode', input: { hint: '[off|message]', attachments: true } },
    { definitionId: '@deepseek-ai/dsh-command-compact', name: 'compact', description: 'Compact conversation history' },
    { definitionId: '@deepseek-ai/dsh-command-goal', name: 'goal', description: 'Manage session goal', input: { hint: '[<objective>|clear]', attachments: true } },
    { definitionId: '@deepseek-ai/dsh-command-feedback', name: 'feedback', description: 'Send feedback', input: { hint: '<text>' } },
    { definitionId: '@deepseek-ai/dsh-permission-presets', name: 'permission', description: 'Switch permission preset', input: { hint: '<preset>' } },
    { definitionId: '@deepseek-ai/dsh-session-log-export', name: 'export', description: 'Export session log' },
  ]

  const commandsSvc = {
    list(scopeOrAgent: unknown) {
      // Only visible when either a live agent or the standard preset scopeKey is passed.
      if (scopeOrAgent === undefined) return []
      return builtinCommands
    },
    find(_agent: unknown, name: string) {
      return builtinCommands.find((c) => c.name === name)
    },
    async execute(agent: unknown, line: string, submittedAttachments: unknown[], _signal: AbortSignal) {
      // Mirror real DSH CommandRuntime.execute line 353: submittedAttachments.length throws if undefined!
      if (!Array.isArray(submittedAttachments)) {
        throw new TypeError("Cannot read properties of undefined (reading 'length')")
      }
      executedLines.push({ line, attachments: submittedAttachments })
      const parsed = parseSlashInput(line)
      if (!parsed) return undefined
      if (parsed.name === 'plan') {
        const arg = parsed.rawInput.trim()
        if (arg === 'off') {
          if (submittedAttachments.length > 0) return { commandId: 'cmd-plan-err', result: { kind: 'error', text: 'Attachments cannot accompany /plan off.' } }
          const status = planModeSvc.set(agent, false)
          return { commandId: 'cmd-plan-off', result: { kind: 'success', text: status === 'queued' ? 'Leaving plan mode (applies from the next step).' : 'Plan mode off.' } }
        }
        const status = planModeSvc.set(agent, true)
        return { commandId: 'cmd-plan-on', result: { kind: 'success', text: status === 'queued' ? 'Entering plan mode (applies from the next step).' : 'Plan mode on.' } }
      }
      if (parsed.name === 'compact') {
        return { commandId: 'cmd-compact', result: { kind: 'success', text: 'Compacted 12 messages.' } }
      }
      if (parsed.name === 'goal') {
        return { commandId: 'cmd-goal', result: { kind: 'success', text: `Goal set: ${parsed.rawInput.trim()}` } }
      }
      return { commandId: `cmd-${parsed.name}`, result: { kind: 'success', text: `Executed /${parsed.name}` } }
    },
  }

  function scanSkillsFromDisk(dir: string, source: string) {
    if (!existsSync(dir)) return []
    const out: Array<Record<string, unknown>> = []
    for (const entry of ['deploy-check', 'hidden-helper', 'repo-audit', 'home-skill', 'agents-home-skill']) {
      const skillFile = join(dir, entry, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      const raw = readFileSync(skillFile, 'utf8')
      const desc = /description:\s*(.+)/.exec(raw)?.[1]?.trim() ?? `Skill ${entry}`
      const userInvocable = !/user-invocable:\s*false/i.test(raw)
      out.push({
        name: entry,
        description: desc,
        source,
        path: skillFile,
        invocation: { modelInvocable: true, userInvocable },
      })
    }
    return out
  }

  const skillsSvc = {
    async list(opts: { cwd?: string; scope?: unknown }) {
      if (opts?.scope === undefined) return []
      const root = opts.cwd || cwd
      return [
        ...scanSkillsFromDisk(join(root, '.dsh', 'skills'), 'project-dsh'),
        ...scanSkillsFromDisk(join(root, '.agents', 'skills'), 'project-agents'),
        ...scanSkillsFromDisk(join(dshHome, 'skills'), 'user-dsh'),
        ...scanSkillsFromDisk(join(agentsHome, 'skills'), 'user-agents'),
      ]
    },
  }

  const liveAgent = { id: 'agent-1', cwd, session: { id: 'native-s1', header: { cwd } } }
  const agentPresetsSvc = {
    serviceFor(agent: unknown, name: string) {
      if (agent !== liveAgent) return undefined
      if (name === 'planMode') return planModeSvc
      if (name === 'skills') return skillsSvc
      return undefined
    },
    async acquireScope() {
      return {
        key: scopeKey,
        async [Symbol.asyncDispose]() {
          leaseDisposed += 1
        },
      }
    },
  }

  let uploadSeq = 0
  const fileUploadsSvc = {
    async uploadStream(req: { sessionId: string; data: AsyncIterable<Uint8Array>; name?: string }) {
      const chunks: Buffer[] = []
      for await (const c of req.data) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      return { receiptId: `rcpt-${++uploadSeq}`, file: { name: req.name, bytes: Buffer.concat(chunks).byteLength } }
    },
  }

  const ctx = {
    get(name: string) {
      if (name === 'commands') return commandsSvc
      if (name === 'skills') return skillsSvc
      if (name === 'agentPresets') return agentPresetsSvc
      if (name === 'agents') return { get: (id: string) => (id === 'native-s1' ? liveAgent : undefined) }
      if (name === 'fileUploads') return fileUploadsSvc
      // Notice: planMode is deliberately NOT on root ctx (preset-isolated in standard.patch.yml!)
      return undefined
    },
  }

  return {
    ctx,
    liveAgent,
    executedLines,
    promptDispatches,
    setOpenTurn(v: boolean) { openTurn = v },
    getLeaseDisposed() { return leaseDisposed },
    dispatchPrompt: async (line: string, attachments: unknown) => {
      promptDispatches.push({ line, attachments })
    },
  }
}

test('host.mjs disables ds-bot commandShield and wires persistent browserPlugin in anywhere-chief.patch.yml', () => {
  const hostSource = readFileSync(new URL('../runtime/host.mjs', import.meta.url), 'utf8')
  assert.match(hostSource, /id:\s*'bot'\s*,\s*name:\s*'ds-bot'\s*,\s*config:\s*\{[^}]*commandShield:\s*false[^}]*browserPlugin:/)
})

test('listDshCommands & listDshSkills merge preset-scoped DSH commands and all 4 skill roots, filter userInvocable:false and Bot /goal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-dsh-cmds-'))
  try {
    const cwd = join(root, 'workspace')
    const dshHome = join(root, 'dsh-home')
    const agentsHome = join(root, 'agents-home')
    for (const [base, name, desc, hidden] of [
      [join(cwd, '.dsh', 'skills'), 'deploy-check', 'Verify deployment readiness', false],
      [join(cwd, '.agents', 'skills'), 'repo-audit', 'Audit repo invariants', false],
      [join(cwd, '.agents', 'skills'), 'hidden-helper', 'Internal helper only', true],
      [join(dshHome, 'skills'), 'home-skill', 'User DSH skill', false],
      [join(agentsHome, 'skills'), 'agents-home-skill', 'User Agents skill', false],
    ] as const) {
      const dir = join(base, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${desc}\n${hidden ? 'user-invocable: false\n' : ''}---\nBody\n`,
      )
    }

    const h = makeFakeDshHarness({ cwd, dshHome, agentsHome })

    // 1. Cold listing on Bot chat (before any session is opened): uses acquireScope + disposes lease, filters /goal
    const coldBot = await listDshCommands({ ctx: h.ctx, cwd, isBotChat: true })
    assert.equal(h.getLeaseDisposed(), 1, 'acquireScope lease must be disposed')
    assert.equal(AgentCommandsResultSchema.safeParse({ ...coldBot, source: 'runtime' }).success, true)
    assert.equal(coldBot.commands.some((c: any) => c.name === 'goal'), false, '/goal must be filtered on Bot chats')
    for (const name of ['plan', 'compact', 'feedback', 'permission', 'export', 'deploy-check', 'repo-audit', 'home-skill', 'agents-home-skill']) {
      assert.ok(coldBot.commands.some((c: any) => c.name === name), `missing ${name}`)
    }
    assert.equal(coldBot.commands.some((c: any) => c.name === 'hidden-helper'), false, 'userInvocable:false must be filtered')
    assert.deepEqual(coldBot.modes, DEFAULT_DSH_MODES)

    // Verify exact scopes on skills
    const deployCmd = coldBot.commands.find((c: any) => c.name === 'deploy-check')
    const homeCmd = coldBot.commands.find((c: any) => c.name === 'home-skill')
    assert.equal(deployCmd.source, 'skill')
    assert.equal(deployCmd.scope, 'project')
    assert.equal(homeCmd.scope, 'user')
    assert.equal(coldBot.commands.find((c: any) => c.name === 'plan')?.modeAction, 'plan')
    assert.equal(coldBot.commands.find((c: any) => c.name === 'compact')?.modeAction, 'compact')

    for (const cmd of coldBot.commands) {
      assert.equal(SlashCommandDeclSchema.safeParse(cmd).success, true, JSON.stringify(cmd))
    }

    // 2. Live listing on Ordinary DSH session: keeps /goal and reports live planMode/modeId
    const liveOrd = await listDshCommands({ ctx: h.ctx, sessionId: 'native-s1', cwd, isBotChat: false })
    assert.equal(SessionCommandsResultSchema.safeParse(liveOrd).success, true)
    assert.equal(liveOrd.commands.some((c: any) => c.name === 'goal'), true, '/goal enabled on ordinary DSH')
    assert.equal(liveOrd.planMode, false)
    assert.equal(liveOrd.modeId, 'default')

    // 3. skills.list returns the 4 user-invocable skills
    const skillsRes = await listDshSkills({ ctx: h.ctx, cwd })
    assert.equal(skillsRes.skills.length, 4)
    assert.equal(h.getLeaseDisposed(), 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('executeDshCommand handles /plan, queued mid-turn /plan, /compact, attachments, Bot /goal block, skill routing, and unknown commands', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-dsh-exec-'))
  try {
    const cwd = join(root, 'workspace')
    const dshHome = join(root, 'dsh-home')
    const agentsHome = join(root, 'agents-home')
    mkdirSync(join(cwd, '.agents', 'skills', 'deploy-check'), { recursive: true })
    writeFileSync(join(cwd, '.agents', 'skills', 'deploy-check', 'SKILL.md'), '---\nname: deploy-check\ndescription: Deploy check\n---\nRun checks\n')
    const specFile = join(root, 'plan-input.txt')
    writeFileSync(specFile, 'focus on tests')

    const h = makeFakeDshHarness({ cwd, dshHome, agentsHome })

    // 1. /plan between turns (with empty attachments -> passes [] to commands.execute, never undefined)
    const planOn = await executeDshCommand({ ctx: h.ctx, agent: h.liveAgent, sessionId: 'native-s1', command: '/plan', isBotChat: true })
    assert.equal(SessionCommandResultSchema.safeParse(planOn).success, true)
    assert.equal(planOn.ok, true)
    assert.equal(planOn.planMode, true)
    assert.equal(planOn.modeId, 'plan')
    assert.deepEqual(h.executedLines.at(-1)!.attachments, [])

    // 2. /plan off
    const planOff = await executeDshCommand({ ctx: h.ctx, agent: h.liveAgent, sessionId: 'native-s1', command: 'plan', args: 'off', isBotChat: true })
    assert.equal(planOff.ok, true)
    assert.equal(planOff.planMode, false)
    assert.equal(planOff.modeId, 'default')

    // 3. Queued mid-turn /plan with attachment
    h.setOpenTurn(true)
    const queuedPlan = await executeDshCommand({
      ctx: h.ctx,
      agent: h.liveAgent,
      sessionId: 'native-s1',
      command: 'plan',
      args: 'check this spec',
      attachments: [{ id: 'f1', name: 'plan-input.txt', kind: 'file', mediaType: 'text/plain', localPath: specFile }],
      isBotChat: true,
    })
    assert.equal(queuedPlan.ok, true)
    assert.equal(queuedPlan.planMode, true, 'effective planMode reads pending ?? active')
    assert.equal(queuedPlan.modeId, 'plan')
    assert.deepEqual(h.executedLines.at(-1)!.attachments, [{ type: 'file', receiptId: 'rcpt-1' }])
    assert.deepEqual(readPlanState(h.ctx, h.liveAgent), { active: true, loggedActive: false, pending: true, modeId: 'plan' })

    // 4. Direct setPlanState
    h.setOpenTurn(false)
    const setOff = setPlanState(h.ctx, h.liveAgent, false)
    assert.equal(setOff.active, false)
    assert.equal(setOff.modeId, 'default')

    // 5. /compact
    const compactRes = await executeDshCommand({ ctx: h.ctx, agent: h.liveAgent, sessionId: 'native-s1', command: 'compact', isBotChat: true })
    assert.equal(compactRes.ok, true)
    assert.equal(compactRes.output, 'Compacted 12 messages.')

    // 6. /goal blocked on Bot chat, allowed on Ordinary DSH
    const botGoal = await executeDshCommand({ ctx: h.ctx, agent: h.liveAgent, sessionId: 'native-s1', command: 'goal', args: 'ship', isBotChat: true })
    assert.equal(botGoal.ok, false)
    assert.equal(botGoal.handled, true)
    assert.match(botGoal.error!, /not available in Bot chats/)

    const ordGoal = await executeDshCommand({ ctx: h.ctx, agent: h.liveAgent, sessionId: 'native-s1', command: 'goal', args: 'ship', isBotChat: false })
    assert.equal(ordGoal.ok, true)
    assert.equal(ordGoal.output, 'Goal set: ship')

    // 7. User-invocable skill routes via dispatchPrompt so dsh-tool-skill injects <skill_content>
    const skillRes = await executeDshCommand({
      ctx: h.ctx,
      agent: h.liveAgent,
      sessionId: 'native-s1',
      command: 'deploy-check',
      args: 'prod',
      isBotChat: true,
      dispatchPrompt: h.dispatchPrompt,
    })
    assert.equal(skillRes.ok, true)
    assert.equal(skillRes.routedAsPrompt, true)
    assert.equal(h.promptDispatches.at(-1)!.line, '/deploy-check prod')

    // 8. Unknown command returns { ok: false, handled: false }
    const unknownRes = await executeDshCommand({
      ctx: h.ctx,
      agent: h.liveAgent,
      sessionId: 'native-s1',
      command: 'does-not-exist',
      isBotChat: true,
      dispatchPrompt: h.dispatchPrompt,
    })
    assert.equal(unknownRes.ok, false)
    assert.equal(unknownRes.handled, false)
    assert.match(unknownRes.error!, /Unknown command/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Real DSH 0.2.2-rc.1 plugin verification when desktop/runtime/node_modules is present.
const desktopNm = new URL('../../desktop/runtime/node_modules', import.meta.url).pathname
const hasRealDsh = existsSync(join(desktopNm, '@deepseek-ai', 'dsh-commands', 'lib', 'index.js'))
  && existsSync(join(desktopNm, 'ds-bot', 'src', 'host', 'agent-commands.js'))

if (hasRealDsh) {
  test('real DSH 0.2.2-rc.1 CommandRuntime + ds-bot commandShield:false allows DSH commands on Bot chats', async () => {
    const [{ Context }, { CommandRuntime }, { createScope }, { install: installShield }] = await Promise.all([
      import(pathToFileURL(join(desktopNm, '@deepseek-ai', 'cordis', 'lib', 'index.js')).href),
      import(pathToFileURL(join(desktopNm, '@deepseek-ai', 'dsh-commands', 'lib', 'index.js')).href),
      import(pathToFileURL(join(desktopNm, '@deepseek-ai', 'dsh-scope', 'lib', 'index.js')).href),
      import(pathToFileURL(join(desktopNm, 'ds-bot', 'src', 'host', 'agent-commands.js')).href),
    ])

    const runWithShield = async (commandShield: boolean) => {
      const ctx = new Context()
      await ctx.plugin(CommandRuntime).await()
      const events: Array<{ type: string; data: unknown }> = []
      const fakeAgent: { ctx: unknown; session: { id: string; append(type: string, data: unknown): void } } = {
        ctx: undefined,
        session: {
          id: 'bot-chat-1',
          append(type: string, data: unknown) {
            events.push({ type, data })
          },
        },
      }
      const agentScope = createScope(ctx, fakeAgent)
      fakeAgent.ctx = agentScope.ctx
      ctx.commands.register({
        definitionId: '@deepseek-ai/dsh-command-compact',
        name: 'compact',
        description: 'Compact conversation',
        handler: () => ({ kind: 'success', text: 'Compacted real session.' }),
      })
      installShield({
        ctx,
        config: { commandShield },
        state: { bots: { b1: { id: 'b1' } } },
        chatOf: (id: string) => (id === 'b1' ? 'bot-chat-1' : undefined),
        chatOwners: new Set(['bot-chat-1']),
      })
      await ctx.emit('agent/created', { agent: fakeAgent })
      const res = await ctx.commands.execute(fakeAgent, '/compact', [], new AbortController().signal)
      await ctx.fiber.dispose()
      return { res, events }
    }

    const shielded = await runWithShield(true)
    assert.equal(shielded.res.result.kind, 'error')
    assert.match(shielded.res.result.text, /does not run in a Bot's chat/)

    const unshielded = await runWithShield(false)
    assert.equal(unshielded.res.result.kind, 'success')
    assert.equal(unshielded.res.result.text, 'Compacted real session.')
    assert.deepEqual(unshielded.events.map((e) => e.type), ['command/run', 'command/done'])
  })
}

test('host-commands enforces @anywhereai/protocol bounds on >2000-char SKILL.md descriptions, >500 commands, >50 modes, and oversized command output/error', async () => {
  const { AgentModeDeclSchema } = await import('@anywhereai/protocol')
  const root = mkdtempSync(join(tmpdir(), 'aa-dsh-bounds-'))
  try {
    const cwd = join(root, 'workspace')
    const dshHome = join(root, 'dsh-home')
    const agentsHome = join(root, 'agents-home')
    const skillDir = join(cwd, '.agents', 'skills', 'deploy-check')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: deploy-check\ndescription: ${'D'.repeat(2_500)}\n---\nBody\n`,
    )

    const h = makeFakeDshHarness({ cwd, dshHome, agentsHome })
    // Inject >500 commands + oversized fields into a custom ctx wrapper
    const manyCmds = Array.from({ length: 520 }, (_, i) => ({
      name: i === 0 ? 'c'.repeat(160) : `custom-${i}`,
      description: 'X'.repeat(2_500),
      input: { hint: 'H'.repeat(700) },
      aliases: Array.from({ length: 25 }, (__, j) => `al-${j}-` + 'z'.repeat(130)),
    }))
    const origGet = h.ctx.get.bind(h.ctx)
    const boundedCtx = {
      get(name: string) {
        if (name === 'commands') {
          return {
            list: () => manyCmds,
            find: (_agent: unknown, cmd: string) => (cmd === 'bigerr' ? { name: 'bigerr' } : undefined),
            execute: async () => ({ commandId: 'c-err', result: { kind: 'error', text: 'E'.repeat(2_500) } }),
          }
        }
        return origGet(name)
      },
    }

    const listed = await listDshCommands({ ctx: boundedCtx, cwd, isBotChat: false })
    assert.equal(AgentCommandsResultSchema.safeParse({ ...listed, source: 'runtime' }).success, true)
    assert.equal(listed.commands.length, 500)
    assert.equal(listed.commands[0]!.name.length, 120)
    assert.equal(listed.commands[0]!.description.length, 2_000)
    assert.equal(listed.commands[0]!.argumentHint!.length, 500)
    assert.equal(listed.commands[0]!.aliases!.length, 20)

    // Verify oversized SKILL.md description alone also passes
    const skillList = await listDshSkills({ ctx: h.ctx, cwd })
    assert.equal(skillList.skills.length, 1)
    assert.equal(skillList.skills[0]!.description.length, 2_000)
    assert.equal(SlashCommandDeclSchema.safeParse(skillList.skills[0]).success, true)

    // Verify sanitizeAgentModes caps at 50 and bounds id/label/description
    const modes = sanitizeAgentModes(Array.from({ length: 65 }, (_, i) => ({
      id: `m-${i}-` + 'x'.repeat(140),
      label: 'L'.repeat(250),
      description: 'D'.repeat(2_500),
    })))
    assert.equal(modes.length, 50)
    assert.equal(modes[0]!.id.length, 120)
    assert.equal(modes[0]!.label.length, 200)
    assert.equal(modes[0]!.description!.length, 2_000)
    for (const m of modes) assert.equal(AgentModeDeclSchema.safeParse(m).success, true)

    // Verify mapDshCommandToDecl and sanitizeSlashCommands bounds
    const decl = mapDshCommandToDecl({ name: 'a'.repeat(150), description: 'b'.repeat(2_500), input: { hint: 'h'.repeat(600) } })
    assert.equal(SlashCommandDeclSchema.safeParse(decl).success, true)
    assert.equal(sanitizeSlashCommands(manyCmds).length, 500)

    const execErr = await executeDshCommand({ ctx: boundedCtx, agent: h.liveAgent, sessionId: 'native-s1', command: 'bigerr', isBotChat: false })
    assert.equal(SessionCommandResultSchema.safeParse(execErr).success, true)
    assert.equal(execErr.error!.length, 2_000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('host.mjs configure resolves targetSessionId from selectedBot when unbound, and ordinary-host.mjs sets hotSwitched:true on permissionMode', () => {
  const bindings = new Map<string, { sessionId: string; botId: string; pinned?: boolean }>([
    ['bound-worker', { sessionId: 'worker-native-1', botId: 'bot-monitor', pinned: true }],
    ['bound-bot', { sessionId: 'bot-native-2', botId: 'bot-2' }],
  ])

  // 1. Unbound platformSessionId + explicit selectedBot resolves selectedBot.sessionId (not chiefId)
  assert.equal(
    resolveConfigureTargetSessionId({
      bindings,
      platformSessionId: 'unbound-session',
      selectedBot: { id: 'bot-2', sessionId: 'bot-native-2' },
      chiefId: 'chief-native',
    }),
    'bot-native-2',
  )

  // 2. Absent platformSessionId + selectedBot resolves selectedBot.sessionId
  assert.equal(
    resolveConfigureTargetSessionId({
      bindings,
      platformSessionId: undefined,
      selectedBot: { id: 'bot-3', sessionId: 'bot-native-3' },
      chiefId: 'chief-native',
    }),
    'bot-native-3',
  )

  // 3. Pinned worker binding keeps its isolated worker sessionId
  assert.equal(
    resolveConfigureTargetSessionId({
      bindings,
      platformSessionId: 'bound-worker',
      selectedBot: { id: 'bot-monitor', sessionId: 'monitor-perm-session' },
      chiefId: 'chief-native',
    }),
    'worker-native-1',
  )

  // 4. Unbound with no selectedBot falls back to chiefId
  assert.equal(
    resolveConfigureTargetSessionId({
      bindings,
      platformSessionId: 'unbound-session',
      selectedBot: undefined,
      chiefId: 'chief-native',
    }),
    'chief-native',
  )

  const hostSrc = readFileSync(new URL('../runtime/host.mjs', import.meta.url), 'utf8')
  assert.match(hostSrc, /resolveConfigureTargetSessionId\(\{bindings,platformSessionId:p\.platformSessionId,selectedBot,chiefId\}\)/)

  const ordSrc = readFileSync(new URL('../runtime/ordinary-host.mjs', import.meta.url), 'utf8')
  assert.match(ordSrc, /setSandboxMode\(agent\.session,sbMode\)\s*out=\{\.\.\.out,permissionMode:p\.permissionMode,hotSwitched:true\}/)
})

test('DSH permissionPresets exposes native read-only / workspace-write / danger-full-access + plan and enforces lockPermissions', async () => {
  let activePlan = false
  let currentPreset = 'workspace-write'
  const appliedCalls: Array<{ name: string; policy: string }> = []
  const approvalCalls: string[] = []
  const policyByPreset: Record<string, string> = {
    'read-only': 'ask',
    'workspace-write': 'ask',
    'danger-full-access': 'never',
  }
  const permissionPresetsSvc = {
    names: ['read-only', 'workspace-write', 'danger-full-access'],
    catalog() {
      return {
        options: [
          { value: 'read-only', name: 'read-only' },
          { value: 'workspace-write', name: 'workspace-write', description: 'Write inside workspace' },
          { value: 'danger-full-access', name: 'danger-full-access', description: 'Full access' },
        ],
        defaultPreset: 'workspace-write',
      }
    },
    current() {
      return currentPreset
    },
    apply(_session: unknown, name: string, setApproval: (policy: string) => void) {
      currentPreset = name
      const policy = policyByPreset[name] ?? 'ask'
      setApproval(policy)
      appliedCalls.push({ name, policy })
    },
  }
  const planModeSvc = {
    get: () => ({ active: activePlan }),
    set: (_agent: unknown, active: boolean) => {
      activePlan = active
      return 'committed'
    },
  }
  const approvalSvc = {
    setPolicy: (_agent: unknown, policy: string) => {
      approvalCalls.push(policy)
    },
  }
  const liveAgent = { id: 'chief-1', cwd: '/tmp', session: { id: 'chief-s1', header: { cwd: '/tmp' } } }
  const ctx = {
    get(name: string) {
      if (name === 'permissionPresets') return permissionPresetsSvc
      if (name === 'planMode') return planModeSvc
      if (name === 'approval') return approvalSvc
      if (name === 'agents') return { get: (id: string) => (id === 'chief-s1' ? liveAgent : undefined) }
      if (name === 'commands') return { list: () => [{ definitionId: '@deepseek-ai/dsh-permission-presets', name: 'permission', description: 'Switch preset' }], find: () => undefined }
      return undefined
    },
  }

  // 1. Unlocked Chief / Ordinary DSH exposes all native permissionPresets + plan
  const modes = readDshModes(ctx, liveAgent)
  assert.deepEqual(modes.map((m: any) => m.id), ['read-only', 'workspace-write', 'danger-full-access', 'plan'])
  assert.equal(readDshModeState(ctx, liveAgent)?.modeId, 'workspace-write')

  // 2. Switching to danger-full-access updates preset & approval policy natively
  const fullRes = applyDshMode(ctx, liveAgent, { modeId: 'danger-full-access' })
  assert.equal(fullRes?.planMode, false)
  assert.equal(fullRes?.modeId, 'danger-full-access')
  assert.equal(fullRes?.hotSwitched, true)
  assert.deepEqual(appliedCalls.at(-1), { name: 'danger-full-access', policy: 'never' })
  assert.equal(approvalCalls.at(-1), 'never')

  // 3. Entering plan mode overrides active modeId to 'plan', exiting restores 'danger-full-access'
  const planOn = applyDshMode(ctx, liveAgent, { modeId: 'plan' })
  assert.equal(planOn?.planMode, true)
  assert.equal(planOn?.modeId, 'plan')
  const planOff = applyDshMode(ctx, liveAgent, { planMode: false })
  assert.equal(planOff?.planMode, false)
  assert.equal(planOff?.modeId, 'danger-full-access')

  // 4. Policy-locked bot (Monitor / Reporter / Project Bot) hides presets, filters /permission, and rejects preset switch
  const lockedList = await listDshCommands({ ctx, sessionId: 'chief-s1', isBotChat: true, lockPermissions: true })
  assert.deepEqual(lockedList.modes.map((m: any) => m.id), ['default', 'plan'])
  assert.equal(lockedList.commands.some((c: any) => c.name === 'permission'), false)
  assert.throws(() => applyDshMode(ctx, liveAgent, { modeId: 'danger-full-access' }, { lockPermissions: true }), (e: any) => e.code === 'E_FORBIDDEN')
  assert.throws(() => applyDshMode(ctx, liveAgent, { permissionMode: 'full' }, { lockPermissions: true }), (e: any) => e.code === 'E_FORBIDDEN')

  // 5. Tier-level permissionMode ('read' / 'write' / 'full') maps directly to DSH presets and updates approval policy
  const readTier = applyDshMode(ctx, liveAgent, { permissionMode: 'read' })
  assert.equal(readTier?.modeId, 'read-only')
  assert.equal(readTier?.permissionMode, 'read')
  assert.equal(readTier?.planMode, false)
  assert.equal(approvalCalls.at(-1), 'ask')

  const writeTier = applyDshMode(ctx, liveAgent, { permissionMode: 'write' })
  assert.equal(writeTier?.modeId, 'workspace-write')
  assert.equal(writeTier?.permissionMode, 'write')
  assert.equal(approvalCalls.at(-1), 'ask')

  const fullTier = applyDshMode(ctx, liveAgent, { permissionMode: 'full' })
  assert.equal(fullTier?.modeId, 'danger-full-access')
  assert.equal(fullTier?.permissionMode, 'full')
  assert.equal(approvalCalls.at(-1), 'never')

  // 6. host.mjs defaults DSH sandbox-policy to danger-full-access paired with approval policy 'never', and syncs Bot Registry permissionMode
  const hostSrc = readFileSync(new URL('../runtime/host.mjs', import.meta.url), 'utf8')
  assert.match(hostSrc, /const defaultDshSandboxMode\s*=\s*process\.env\.DSH_PERMISSION_MODE\s*\|\|\s*'danger-full-access'/)
  assert.match(hostSrc, /const defaultDshApprovalPolicy\s*=\s*defaultDshSandboxMode\s*===\s*'danger-full-access'\s*\?\s*'never'\s*:\s*'ask'/)
  assert.match(hostSrc, /id:\s*'approval',\s*name:\s*'@deepseek-ai\/dsh-user-approval',\s*config:\s*\{\s*policy:\s*defaultDshApprovalPolicy\s*\}/)
  assert.match(hostSrc, /const syncBotRegistryPermission\s*=/)
  assert.match(hostSrc, /setApprovalPolicy:setBotApprovalPolicy/)

  // 7. Project / Monitor / Reporter built-in DSH policies set approval policy to 'never' so legacy sessions never hang on prompts
  // @ts-expect-error production runtime is plain ESM
  const { enforceProjectBotPolicy } = await import('../runtime/project-bot-policy.mjs')
  // @ts-expect-error production runtime is plain ESM
  const { enforceMonitorReadOnly } = await import('../runtime/monitor-policy.mjs')
  // @ts-expect-error production runtime is plain ESM
  const { enforceReporterPolicy } = await import('../runtime/reporter-policy.mjs')
  const makeStubAgent = (id: string) => ({ id, session: { id }, ctx: { on: () => {}, effect: () => () => {} } })
  const seenApprovals: Array<[string, string]> = []
  const seenSandboxes: Array<[string, string]> = []
  const setSb = (s: any, m: string) => seenSandboxes.push([s.id, m])
  const setAp = (a: any, p: string) => seenApprovals.push([a.id, p])
  enforceProjectBotPolicy({ agent: makeStubAgent('p1'), setSandboxMode: setSb, setApprovalPolicy: setAp })
  enforceMonitorReadOnly({ agent: makeStubAgent('m1'), setSandboxMode: setSb, setApprovalPolicy: setAp })
  enforceReporterPolicy({ agent: makeStubAgent('r1'), setSandboxMode: setSb, setApprovalPolicy: setAp, vault: '/tmp/v' })
  assert.deepEqual(seenSandboxes, [['p1', 'danger-full-access'], ['m1', 'read-only'], ['r1', 'workspace-write']])
  assert.deepEqual(seenApprovals, [['p1', 'never'], ['m1', 'never'], ['r1', 'never']])
})
