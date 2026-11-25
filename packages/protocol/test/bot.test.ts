/**
 * Multi-Bot round (2026-11-22 bot-feature contract §2): `node.bot.create` is the ONE new wire method; a Bot is an
 * ordinary AgentDecl with `kind:'server-bot'`, so the rest of the catalogue needs no Bot-specific variant.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { METHODS, BotCreateParamsSchema, BotCreateResultSchema } from '../src/methods.ts'
import { AgentDeclSchema } from '../src/node-hello.ts'
import { nodeHello } from './samples.ts'

const botDecl = (): Record<string, unknown> => ({
  ...(nodeHello().agents[0] as Record<string, unknown>), id: 'bot-1', kind: 'server-bot', name: 'Release Bot',
  engine: { runtime: 'dsh', model: 'claude-opus-4' },
})

describe('bot protocol (2026-11-22)', () => {
  test('BotCreateParams: name required 1..80; optional role/instructions/model/effort/color are bounded', () => {
    const min = BotCreateParamsSchema.parse({ name: 'Release Bot' })
    assert.equal(min.name, 'Release Bot')
    assert.equal(BotCreateParamsSchema.safeParse({}).success, false, 'name is required')
    assert.equal(BotCreateParamsSchema.safeParse({ name: '' }).success, false)
    assert.equal(BotCreateParamsSchema.safeParse({ name: 'x'.repeat(81) }).success, false)
    assert.ok(BotCreateParamsSchema.safeParse({ name: 'x'.repeat(80) }).success)
    const full = BotCreateParamsSchema.parse({
      name: 'Release Bot', role: 'ship releases', instructions: 'Always write a changelog.', model: 'claude-opus-4',
      effort: 'high', color: '#3b82f6', futureField: 1,
    })
    assert.equal(full.role, 'ship releases'); assert.equal(full.effort, 'high'); assert.equal(full.color, '#3b82f6')
    assert.equal((full as Record<string, unknown>)['futureField'], 1, 'loose object keeps unknown fields')
    assert.equal(BotCreateParamsSchema.safeParse({ name: 'b', role: '' }).success, false)
    assert.equal(BotCreateParamsSchema.safeParse({ name: 'b', role: 'x'.repeat(201) }).success, false)
    assert.equal(BotCreateParamsSchema.safeParse({ name: 'b', model: 'x'.repeat(201) }).success, false)
    assert.equal(BotCreateParamsSchema.safeParse({ name: 'b', effort: 'x'.repeat(101) }).success, false)
    assert.equal(BotCreateParamsSchema.safeParse({ name: 'b', color: 'x'.repeat(41) }).success, false)
  })

  test('BotCreateResult wraps the AgentDecl from the next node.hello (kind server-bot is a declaration fact)', () => {
    const r = BotCreateResultSchema.parse({ agent: botDecl() })
    assert.equal(r.agent.id, 'bot-1'); assert.equal(r.agent.kind, 'server-bot')
    assert.equal(r.agent.engine.runtime, 'dsh'); assert.equal(r.agent.engine.model, 'claude-opus-4')
    assert.equal(BotCreateResultSchema.safeParse({}).success, false)
    assert.equal(BotCreateResultSchema.safeParse({ agent: { id: 'bot-1' } }).success, false, 'the full declaration is required')
    assert.ok(AgentDeclSchema.safeParse(botDecl()).success, 'a Bot declaration is a normal AgentDecl')
  })

  test('METHODS[node.bot.create]: hub→device, device-auth, side-effecting, params/result wired', () => {
    const m = METHODS['node.bot.create']
    assert.equal(m.direction, 'hub_to_device')
    assert.equal(m.auth, 'device')
    assert.equal(m.sideEffects, true, 'creating a runtime object is never auto-retried')
    assert.deepEqual(m.params.parse({ name: 'Bot A', model: 'm1' }), { name: 'Bot A', model: 'm1' })
    assert.equal(m.params.safeParse({}).success, false)
    assert.ok(m.result.safeParse({ agent: botDecl() }).success)
  })
})

