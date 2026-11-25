import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { AgentCatalogSchema, ModelDeclSchema } from '../src/agent-model.ts'
import { METHODS, SessionOpenParamsSchema, SessionConfigureParamsSchema } from '../src/methods.ts'
import { SessionMetaSchema } from '../src/session.ts'

describe('agent model catalogue (2026-11-22)', () => {
  test('catalog accepts models with per-model efforts and keeps unknown fields', () => {
    const c = AgentCatalogSchema.parse({
      agentId: 'ag1', models: [{ id: 'claude-opus-4', efforts: [{ id: 'high' }, { id: 'max', name: 'Max' }], defaultEffort: 'high' }],
      model: 'claude-opus-4', effort: 'high', canSwitch: true, source: 'runtime', future: 1,
    })
    assert.equal(c.models.length, 1)
    assert.deepEqual(c.models[0]!.efforts?.map((e) => e.id), ['high', 'max'])
  })
  test('catalog rejects a model without an id and requires canSwitch', () => {
    assert.equal(ModelDeclSchema.safeParse({ name: 'x' }).success, false)
    assert.equal(AgentCatalogSchema.safeParse({ agentId: 'a', models: [] }).success, false)
    assert.ok(AgentCatalogSchema.safeParse({ agentId: 'a', models: [], canSwitch: false }).success)
  })
  test('node.agent.catalog is a hub→device read method', () => {
    const m = METHODS['node.agent.catalog']
    assert.equal(m.direction, 'hub_to_device')
    assert.equal(m.sideEffects, false)
    assert.deepEqual(m.params.parse({ agentId: 'ag1' }), { agentId: 'ag1' })
  })
  test('session open/configure carry model, effort, cwd and noProject', () => {
    assert.ok(SessionOpenParamsSchema.safeParse({ agentId: 'a', mode: 'new', model: 'm', effort: 'high' }).success)
    const c = SessionConfigureParamsSchema.parse({ sessionId: 's1', model: null, effort: 'low', cwd: '/p', noProject: false })
    assert.equal(c.model, null)
    assert.equal(c.effort, 'low')
    assert.equal(c.cwd, '/p')
  })
  test('SessionMeta reports model/effort/titleSource/pendingCount', () => {
    const meta = SessionMetaSchema.parse({ id: 's', agentId: 'a', title: '', state: 'idle', startedBy: 'you', writes: false, model: 'm', effort: 'high', titleSource: 'auto', pendingCount: 2 })
    assert.equal(meta.titleSource, 'auto')
    assert.equal(meta.pendingCount, 2)
    assert.equal(meta.title, '')
  })
})
