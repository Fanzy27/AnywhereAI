/** Bridge daily poll: Core returns a due hidden prompt; it is handed to the Chief as a non-visible source-kind message. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AnywhereBridge, DAILY_DIGEST_SOURCE_KIND, type AgentLike, type BridgeHost } from '../src/bridge.ts'
import { resolveConfig } from '../src/config.ts'
import { StaticChiefLocator } from '../src/locator.ts'

function hostWithChief() {
  const followups: unknown[] = []
  const chief: AgentLike = { id: 'chief', followup: (m) => followups.push(m) }
  const host: BridgeHost = {
    makeMessage: (text, kind) => ({ text, kind }),
    async mountMcp() {},
    async agentOf(id) { return id === 'chief' ? chief : undefined },
  }
  return { host, followups }
}

test('daily poll delivers the hidden prompt with its source kind and no user-visible input', async () => {
  const { host, followups } = hostWithChief()
  const fetch = async (url: string) => url.endsWith('/api/v1/daily-digest/run')
    ? new Response(JSON.stringify({ ok: true, date: '2026-11-24', prompt: '[Anywhere daily digest]\nDATA' }), { status: 200, headers: { 'content-type': 'application/json' } })
    : new Response('{}', { status: 200 })
  const config = resolveConfig({ hubUrl: 'http://hub.test', token: 't', wakeOnEvents: false }, {})!
  const bridge = new AnywhereBridge({ config, host, locator: new StaticChiefLocator(['chief']), fetch })
  await (bridge as unknown as { dailyTick(): Promise<void> }).dailyTick()
  assert.equal(followups.length, 1)
  assert.deepEqual(followups[0], { text: '[Anywhere daily digest]\nDATA', kind: DAILY_DIGEST_SOURCE_KIND })
  assert.equal(bridge.stats.dailyDelivered, 1)
})

test('daily poll is a no-op when Core has no due run', async () => {
  const { host, followups } = hostWithChief()
  const fetch = async () => new Response(JSON.stringify({ ok: false }), { status: 200, headers: { 'content-type': 'application/json' } })
  const config = resolveConfig({ hubUrl: 'http://hub.test', token: 't', wakeOnEvents: false }, {})!
  const bridge = new AnywhereBridge({ config, host, locator: new StaticChiefLocator(['chief']), fetch })
  await (bridge as unknown as { dailyTick(): Promise<void> }).dailyTick()
  assert.equal(followups.length, 0)
  assert.equal(bridge.stats.dailyDelivered, 0)
})
