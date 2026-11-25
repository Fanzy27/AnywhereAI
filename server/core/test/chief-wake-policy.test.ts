/** Real Core/PG/REST/device WS/SSE verifies passive digest vs dispatched delivery. Own work. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, waitFor, stopShared, ADMIN } from './helpers.ts'
import { AnywhereBridge } from '../../../agents/src/bridge.ts'
import { resolveConfig } from '../../../agents/src/config.ts'
import { StaticChiefLocator } from '../../../agents/src/locator.ts'
import { recoverDispatches } from '../src/chief/receipts.ts'

test('ordinary turns maintain queryable digest without waking Chief; explicit completion delivers once', async () => {
  const env = await makeEnv()
  const paired = await env.pairDevice('wake-policy-device')
  const device = new TestDevice(env, paired.token, 'wake-policy-device')
  const worker = 'wake-policy-worker', requester = 'wake-policy-chief'
  const messages: unknown[] = []
  let inputId: string | undefined, sourceSeq = 0
  const bridge = new AnywhereBridge({
    config: resolveConfig({ hubUrl: env.base, token: ADMIN, ownSessionIds: [requester], wakeBatchMs: 10 }, {})!,
    locator: new StaticChiefLocator(['native-chief']),
    host: { makeMessage: (text, kind) => ({ text, kind }), mountMcp: async () => {}, agentOf: async () => ({ id: 'native-chief', followup: message => messages.push(message) }) },
  })
  const run = async (text: string, id?: string) => {
    await device.append(worker, [
      ev(worker, 'user_message', ++sourceSeq, { input: 'Synthetic work', ...(id ? { inputId: id } : {}), evidence: 'acknowledged' }),
      ev(worker, 'turn_started', ++sourceSeq), ev(worker, 'text_delta', ++sourceSeq, { text, messageId: 'reply-' + sourceSeq }),
      ev(worker, 'turn_ended', ++sourceSeq, { outcome: { kind: 'completed' } }),
    ])
    await env.core.chief.idle()
  }
  const mcp = async (name: string, arguments_: Record<string, unknown>) => {
    const response = await env.http('POST', '/api/v1/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: arguments_ } } })
    assert.equal(response.status, 200)
    assert.equal(response.body.result?.structuredContent?.ok, true, JSON.stringify(response.body))
    return response.body.result.structuredContent
  }
  try {
    await device.connect()
    await device.upsertSession(requester)
    await device.upsertSession(worker)
    device.handlers.set('node.session.send', params => { inputId = params.inputId; return { sessionId: params.sessionId, inputId: params.inputId, landed: 'prompt', queued: false } })
    bridge.start()
    await waitFor(() => bridge.streamState === 'open')
    await run('Unsolicited user conversation reply')
    await waitFor(() => bridge.stats.eventsSeen > 0)
    await new Promise(resolve => setTimeout(resolve, 30)); await bridge.drain()
    assert.equal(messages.length, 0, 'ordinary turn/device events must never enter model inbox')
    const passive = await mcp('agent_digest', { session: worker, detail: 'entries' })
    assert.match(JSON.stringify(passive), /Unsolicited user conversation reply/, 'Chief can still query the maintained digest')
    const ordinary = (await env.http('GET', '/api/v1/chief/events?wait=false')).body.events
    assert.ok(ordinary.some((entry: { kind: string; details?: { receipt?: boolean } }) => entry.kind === 'turn_done' && entry.details?.receipt !== true), 'passive observability is retained')

    await mcp('agent_send', { session: worker, message: 'Assigned synthetic task', from_session: requester, reply_to: 'chief', request_id: 'wake-policy-dispatch' })
    assert.ok(inputId)
    await run('Explicit task delivery', inputId)
    await waitFor(() => messages.length === 1)
    assert.match(JSON.stringify(messages), /Explicit task delivery/)
    assert.doesNotMatch(JSON.stringify(messages), /Unsolicited user conversation reply/)
    const receiptCount = await env.db.query('SELECT 1 FROM session_events WHERE session_id=$1 AND source_stream=$2', [requester, 'dispatch-receipts'])
    assert.equal(receiptCount.rowCount, 1)

    await env.db.query('UPDATE agent_dispatch_receipts SET delivered_at=NULL WHERE request_id=$1', ['wake-policy-dispatch'])
    const before = bridge.stats.eventsSeen
    await recoverDispatches(env.hub, env.core.chief.events, env.core.chief.ledger)
    await waitFor(() => bridge.stats.eventsSeen > before)
    await new Promise(resolve => setTimeout(resolve, 30)); await bridge.drain()
    assert.equal(messages.length, 1, 'a replay with a new feed id must not reawaken the Chief')
    const digest = await mcp('agent_digest', { session: worker, detail: 'entries' })
    assert.match(JSON.stringify(digest), /Unsolicited user conversation reply/)
    assert.match(JSON.stringify(digest), /Explicit task delivery/)
  } finally { await bridge.stop(); device.close(); await env.close(); await stopShared() }
})
