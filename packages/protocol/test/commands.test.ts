import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  CommandSourceSchema,
  CommandScopeSchema,
  SlashCommandDeclSchema,
  AgentModeDeclSchema,
  AgentCommandsParamsSchema,
  AgentCommandsResultSchema,
  SessionCommandsParamsSchema,
  SessionCommandsResultSchema,
  SessionCommandResultSchema,
  AgentCapabilitiesSchema,
  SessionMetaSchema,
  SessionOpenParamsSchema,
  SessionConfigureParamsSchema,
  SessionCommandParamsSchema,
  METHODS,
  decodeSessionEvent,
  SessionEventDraftSchema,
  SessionEventSchema,
  AgentEventSchema,
  sealEvent,
} from '../src/index.ts'
import { decodeFrame, parseRequest, parseResult } from '../src/codec.ts'
import { toAgentEvents, fromAgentEvent } from '../src/web-bridge.ts'
import type { SlashCommandDecl, AgentModeDecl, AgentEvent } from '../src/web-bridge.ts'

describe('commands & modes schemas', () => {
  test('CommandSourceSchema and CommandScopeSchema validate expected vocabularies', () => {
    for (const s of ['native', 'skill', 'custom', 'platform'] as const) {
      assert.equal(CommandSourceSchema.parse(s), s)
    }
    assert.equal(CommandSourceSchema.safeParse('unknown').success, false)

    for (const sc of ['builtin', 'user', 'project', 'plugin'] as const) {
      assert.equal(CommandScopeSchema.parse(sc), sc)
    }
    assert.equal(CommandScopeSchema.safeParse('global').success, false)
  })

  test('SlashCommandDeclSchema and AgentModeDeclSchema parse valid items and preserve unknown fields', () => {
    const cmd: SlashCommandDecl = SlashCommandDeclSchema.parse({
      name: 'plan',
      description: 'Enter plan mode',
      argumentHint: '[on|off]',
      source: 'native',
      scope: 'builtin',
      aliases: ['p'],
      acceptsAttachments: true,
      modeAction: 'plan',
      futureField: { nested: 42 },
    })
    assert.equal(cmd.name, 'plan')
    assert.deepEqual((cmd as Record<string, unknown>).futureField, { nested: 42 })

    const mode: AgentModeDecl = AgentModeDeclSchema.parse({
      id: 'architect',
      label: 'Architect',
      description: 'Design before coding',
      extraBadge: 'beta',
    })
    assert.equal(mode.id, 'architect')
    assert.equal((mode as Record<string, unknown>).extraBadge, 'beta')

    assert.equal(SlashCommandDeclSchema.safeParse({ name: '', description: 'x', source: 'native' }).success, false)
    assert.equal(AgentModeDeclSchema.safeParse({ id: '', label: 'X' }).success, false)
  })

  test('AgentCommands and SessionCommands schemas validate and allow loose forward fields', () => {
    const agentParams = AgentCommandsParamsSchema.parse({ agentId: 'claude', cwd: '/repo', extra: true })
    assert.equal(agentParams.agentId, 'claude')
    assert.equal((agentParams as Record<string, unknown>).extra, true)

    const agentRes = AgentCommandsResultSchema.parse({
      agentId: 'claude',
      commands: [{ name: 'compact', description: 'Compact context', source: 'native', modeAction: 'compact' }],
      modes: [{ id: 'plan', label: 'Plan' }],
      source: 'runtime',
      futureMeta: 123,
    })
    assert.equal(agentRes.commands.length, 1)
    assert.equal((agentRes as Record<string, unknown>).futureMeta, 123)

    const sessParams = SessionCommandsParamsSchema.parse({ sessionId: 'sess-1' })
    assert.equal(sessParams.sessionId, 'sess-1')

    const sessRes = SessionCommandsResultSchema.parse({
      sessionId: 'sess-1',
      commands: [{ name: 'review', description: 'Review diff', source: 'skill', scope: 'project' }],
      modes: [{ id: 'code', label: 'Code' }],
      planMode: false,
      modeId: 'code',
    })
    assert.equal(sessRes.planMode, false)
    assert.equal(sessRes.modeId, 'code')

    const cmdRes = SessionCommandResultSchema.parse({
      ok: true,
      handled: true,
      output: 'Switched to plan mode',
      planMode: true,
      modeId: 'plan',
      stateDelta: { step: 1 },
    })
    assert.equal(cmdRes.ok, true)
    assert.equal(cmdRes.planMode, true)
  })
})

describe('AgentCapabilities, SessionMeta, and SessionOpen/Configure extensions', () => {
  test('AgentCapabilitiesSchema supports commands, skills, planMode, compact', () => {
    const caps = AgentCapabilitiesSchema.parse({
      fork: 'native',
      ask: ['fork'],
      steer: true,
      queue: { supported: true, durable: false },
      withdraw: true,
      discover: true,
      compact: true,
      commands: true,
      skills: true,
      planMode: true,
    })
    assert.equal(caps.commands, true)
    assert.equal(caps.skills, true)
    assert.equal(caps.planMode, true)
    assert.equal(caps.compact, true)
  })

  test('SessionMetaSchema accepts optional planMode, modeId, availableModes, commands', () => {
    const meta = SessionMetaSchema.parse({
      id: 's1',
      agentId: 'a1',
      title: 'Session',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      planMode: true,
      modeId: 'plan',
      availableModes: [{ id: 'plan', label: 'Plan' }],
      commands: [{ name: 'plan', description: 'Plan mode', source: 'native', modeAction: 'plan' }],
    })
    assert.equal(meta.planMode, true)
    assert.equal(meta.modeId, 'plan')
    assert.equal(meta.availableModes?.length, 1)
    assert.equal(meta.commands?.length, 1)
  })

  test('SessionOpenParamsSchema and SessionConfigureParamsSchema support planMode and modeId (nullable reset)', () => {
    const open = SessionOpenParamsSchema.parse({
      agentId: 'codex',
      mode: 'new',
      planMode: true,
      modeId: 'plan',
    })
    assert.equal(open.planMode, true)
    assert.equal(open.modeId, 'plan')

    const cfgSet = SessionConfigureParamsSchema.parse({
      sessionId: 's1',
      planMode: false,
      modeId: 'code',
    })
    assert.equal(cfgSet.planMode, false)
    assert.equal(cfgSet.modeId, 'code')

    const cfgClear = SessionConfigureParamsSchema.parse({
      sessionId: 's1',
      planMode: null,
      modeId: null,
    })
    assert.equal(cfgClear.planMode, null)
    assert.equal(cfgClear.modeId, null)
  })
})

describe('METHODS for commands', () => {
  test('node.agent.commands, node.session.commands, node.session.command direction & sideEffects', () => {
    assert.equal(METHODS['node.agent.commands'].direction, 'hub_to_device')
    assert.equal(METHODS['node.agent.commands'].sideEffects, false)
    assert.equal(METHODS['node.session.commands'].direction, 'hub_to_device')
    assert.equal(METHODS['node.session.commands'].sideEffects, false)
    assert.equal(METHODS['node.session.command'].direction, 'hub_to_device')
    assert.equal(METHODS['node.session.command'].sideEffects, true)

    for (const name of ['node.agent.commands', 'node.session.commands', 'node.session.command'] as const) {
      assert.ok(decodeFrame(JSON.stringify({ type: 'request', id: '1', method: name })).ok, name)
    }
  })

  test('parseRequest and parseResult validate command RPCs including attachments', () => {
    const req1 = parseRequest({
      type: 'request',
      id: 'r1',
      method: 'node.agent.commands',
      params: { agentId: 'claude', cwd: '/tmp/proj' },
    }, 'hub_to_device')
    assert.ok(req1.ok)

    const req2 = parseRequest({
      type: 'request',
      id: 'r2',
      method: 'node.session.commands',
      params: { sessionId: 'sess-1' },
    }, 'hub_to_device')
    assert.ok(req2.ok)

    const rawCmdParams = {
      sessionId: 'sess-1',
      command: 'review',
      args: '--staged',
      attachments: [{ id: 'att-1', name: 'notes.md', kind: 'file' as const, mediaType: 'text/markdown', size: 120, ref: 'att-1' }],
    }
    const cmdParams = SessionCommandParamsSchema.parse(rawCmdParams)
    assert.equal(cmdParams.attachments?.length, 1)

    const req3 = parseRequest({
      type: 'request',
      id: 'r3',
      method: 'node.session.command',
      params: rawCmdParams,
    }, 'hub_to_device')
    assert.ok(req3.ok)

    assert.ok(parseResult('node.agent.commands', { commands: [] }).ok)
    assert.ok(parseResult('node.session.commands', { commands: [], planMode: false }).ok)
    assert.ok(parseResult('node.session.command', { ok: true, output: 'done' }).ok)
    assert.equal(parseResult('node.session.command', { output: 'missing ok' }).ok, false)
  })
})

describe('command & mode events + web-bridge round-trip', () => {
  test('decodeSessionEvent and web-bridge handle commands_updated, mode_changed, command_result', () => {
    const env = { sessionId: 'sess-1', agentPath: [] as string[], seq: 10, receivedAt: 1_700_000_000_000 }
    const rawEvents = [
      { ...env, seq: 10, kind: 'commands_updated', commands: [{ name: 'plan', description: 'Plan mode', source: 'native', modeAction: 'plan' }], modes: [{ id: 'plan', label: 'Plan' }], futureTag: 'v2' },
      { ...env, seq: 11, kind: 'mode_changed', planMode: true, modeId: 'plan', permissionMode: 'read', reason: 'user toggled' },
      { ...env, seq: 12, kind: 'command_result', command: 'plan', args: 'on', ok: true, output: 'Enabled', planMode: true, modeId: 'plan' },
    ]

    const decoded = rawEvents.map((raw) => {
      const d = decodeSessionEvent(raw)
      assert.ok(d.ok && d.known, raw.kind)
      return d.event
    })
    assert.equal((decoded[0] as Record<string, unknown>).futureTag, 'v2')

    const projected: AgentEvent[] = toAgentEvents(decoded)
    assert.equal(projected.length, 3)
    assert.equal(projected[0]?.t, 'commands.updated')
    assert.equal(projected[1]?.t, 'mode.changed')
    assert.equal(projected[2]?.t, 'command.result')

    for (const ev of projected) {
      const drafts = fromAgentEvent(ev, { sessionId: 'sess-1' })
      assert.equal(drafts.length, 1)
      const draft = drafts[0]!
      assert.ok(SessionEventDraftSchema.safeParse(draft).success)
      const sealed = sealEvent(draft, 1)
      const back = toAgentEvents([sealed])
      assert.equal(back[0]?.t, ev.t)
    }
  })

  test('rejects empty modeId: "" consistently across all command, mode, session, and event schemas', () => {
    assert.equal(SessionMetaSchema.safeParse({
      id: 's1', agentId: 'a1', title: 'Session', state: 'idle', startedBy: 'you', writes: true, modeId: '',
    }).success, false)
    assert.equal(SessionCommandsResultSchema.safeParse({ commands: [], modeId: '' }).success, false)
    assert.equal(SessionCommandResultSchema.safeParse({ ok: true, modeId: '' }).success, false)
    assert.equal(SessionOpenParamsSchema.safeParse({ agentId: 'a1', mode: 'new', modeId: '' }).success, false)
    assert.equal(SessionConfigureParamsSchema.safeParse({ sessionId: 's1', modeId: '' }).success, false)

    const env = { sessionId: 'sess-1', agentPath: [] as string[], seq: 1, receivedAt: 1_700_000_000_000 }
    assert.equal(SessionEventSchema.safeParse({ ...env, kind: 'mode_changed', modeId: '' }).success, false)
    assert.equal(SessionEventSchema.safeParse({ ...env, kind: 'command_result', command: 'plan', ok: true, modeId: '' }).success, false)
    assert.equal(decodeSessionEvent({ ...env, kind: 'mode_changed', modeId: '' }).ok, false)
    assert.equal(decodeSessionEvent({ ...env, kind: 'command_result', command: 'plan', ok: true, modeId: '' }).ok, false)

    assert.equal(AgentEventSchema.safeParse({ t: 'mode.changed', at: 1_700_000_000_000, modeId: '' }).success, false)
    assert.equal(AgentEventSchema.safeParse({ t: 'command.result', at: 1_700_000_000_000, command: 'plan', ok: true, modeId: '' }).success, false)
  })

  test('long args (5000 chars) round-trips cleanly across SessionCommandParamsSchema, SessionEventSchema, and web-bridge', () => {
    const longArgs = 'a'.repeat(5_000)
    const params = SessionCommandParamsSchema.parse({ sessionId: 'sess-1', command: 'review', args: longArgs })
    assert.equal(params.args?.length, 5_000)

    const rawEvent = {
      sessionId: 'sess-1',
      agentPath: [] as string[],
      seq: 20,
      receivedAt: 1_700_000_000_000,
      kind: 'command_result' as const,
      command: 'review',
      args: longArgs,
      ok: true,
    }
    const parsedEvent = SessionEventSchema.parse(rawEvent)
    assert.equal(parsedEvent.kind, 'command_result')
    if (parsedEvent.kind === 'command_result') {
      assert.equal(parsedEvent.args, longArgs)
    }

    const projected = toAgentEvents([parsedEvent])
    assert.equal(projected.length, 1)
    assert.equal(projected[0]?.t, 'command.result')
    assert.ok(AgentEventSchema.safeParse(projected[0]).success)
    if (projected[0]?.t === 'command.result') {
      assert.equal(projected[0].args, longArgs)
    }

    const backDrafts = fromAgentEvent(projected[0]!, { sessionId: 'sess-1' })
    assert.equal(backDrafts.length, 1)
    const sealed = sealEvent(SessionEventDraftSchema.parse(backDrafts[0]), 21)
    const roundTripped = SessionEventSchema.parse(sealed)
    if (roundTripped.kind === 'command_result') {
      assert.equal(roundTripped.args, longArgs)
    }
  })

  test('permissionCatalogFor normalizes acp:<dialect> runtimes and covers Cursor, CodeBuddy, and generic ACP fallback', async () => {
    const pm = await import('../src/permission-modes.ts')
    assert.equal(pm.normalizePermissionEngine('acp:cursor'), 'cursor')
    assert.equal(pm.normalizePermissionEngine('acp:antigravity'), 'antigravity')
    assert.equal(pm.normalizePermissionEngine('claude-code'), 'claude')

    const cursorCat = pm.permissionCatalogFor('acp:cursor')
    assert.equal(cursorCat?.engine, 'cursor')
    assert.equal(pm.nativeModeForTier('acp:cursor', 'read'), 'plan')
    assert.equal(pm.nativeModeForTier('acp:cursor', 'write'), 'agent')
    assert.equal(pm.nativeModeForTier('acp:cursor', 'full'), 'yolo')
    assert.equal(pm.tierForNativeMode('acp:cursor', 'ask'), 'read')
    assert.equal(pm.tierForNativeMode('acp:cursor', 'agent'), 'write')
    assert.equal(pm.tierForNativeMode('acp:cursor', 'yolo'), 'full')

    assert.equal(pm.permissionCatalogFor('acp:antigravity')?.engine, 'antigravity')
    assert.equal(pm.nativeModeForTier('acp:codebuddy', 'full'), 'bypassPermissions')
    assert.equal(pm.nativeModeForTier('acp:kimi', 'full'), 'auto')
    assert.equal(pm.permissionCatalogFor('acp:opencode')?.engine, 'acp')
    assert.equal(pm.permissionCatalogFor('acp:custom-bot')?.engine, 'acp')
  })
})
