import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scriptedRuntime } from '@botiverse/oar/testing'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createOarAdapter } from '../src/adapters/oar.ts'

const waitFor = async (pred: () => boolean, ms = 4000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)) } }

test('oar adapter (scripted runtime): detect, open, deliver -> OAR events mapped by fromOar into valid protocol drafts', async () => {
  const runtime = scriptedRuntime({ turn: async (t) => { t.think('hmm'); t.say(`echo:${t.input}`); await t.tool('Bash', '{"command":"ls"}', () => 'out') } })
  const a = createOarAdapter({ runtime })
  assert.deepEqual(await a.detect(), { found: true, signedIn: 'unknown' })
  const s = await a.open({ sessionId: 'S', cwd: process.cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('00000000-0000-4000-8000-0000000000aa', 'hi')
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema ${e.kind}`)
  const kinds = new Set(evs.map((e) => e.kind))
  const want = ['turn_started', 'text_delta', 'tool_call_started', 'tool_call_ended', 'turn_ended'] as const
  for (const k of want) assert.ok(kinds.has(k), `has ${k}`)
  assert.ok(evs.every((e) => e.source !== undefined), 'every draft carries a source for replay dedupe')
  assert.equal(await s.answer('x', { decision: 'allow_once' }), false, 'OAR path cannot answer approvals (by design)')
  await s.close()
})
