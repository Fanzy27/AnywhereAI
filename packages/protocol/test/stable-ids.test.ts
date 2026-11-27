import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toAgentEvents } from '../src/web-bridge.ts'
import { sealEvent, type SessionEventDraft } from '../src/events.ts'

const turnEvents = (i: number): SessionEventDraft[] => {
  const mk = (e: object): SessionEventDraft => ({ sessionId: 's', agentPath: [], receivedAt: i * 100, ...e } as unknown as SessionEventDraft)
  return [mk({ kind: 'user_message', input: `q${i}`, inputId: `in${i}`, evidence: 'acknowledged' }), mk({ kind: 'turn_started' }),
    mk({ kind: 'reasoning', content: { kind: 'text', text: 'hm' } }), mk({ kind: 'text_delta', text: `a${i}` }), mk({ kind: 'turn_ended', outcome: { kind: 'completed' } })]
}
const seal = (turns: number[]) => { const out = []; for (const i of turns) { let seq = 0; for (const d of turnEvents(i)) out.push(sealEvent(d, i * 10 + seq++)) }; return out }

test('ids of a turn do not change when OLDER turns are prepended', () => {
  const ids = (list: ReturnType<typeof seal>) => toAgentEvents(list).flatMap((e) => (e.t === 'text.delta' || e.t === 'thought.delta' || e.t === 'user') ? [`${e.t}:${e.id}:${e.t === 'user' ? e.text : e.t === 'text.delta' ? e.text : ''}`] : [])
  const late = ids(seal([5, 6]))
  const all = ids(seal([3, 4, 5, 6]))
  for (const id of late) assert.ok(all.includes(id), `${id} changed after prepending older history`)
})
