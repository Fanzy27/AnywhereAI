/** Core-driven daily digest wake delivery (0.2.0 Phase 1): bridge no longer polls /api/v1/daily-digest/run on a 30s timer. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AnywhereBridge, type AgentLike, type BridgeHost } from '../src/bridge.ts'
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

test('bridge no longer starts a hardcoded 30s /api/v1/daily-digest/run poll; Core drives daily digests via wake queue', async () => {
  const { host, followups } = hostWithChief()
  let dailyPollCalls = 0
  const fetch = async (url: string) => {
    if (url.endsWith('/api/v1/daily-digest/run')) {
      dailyPollCalls += 1
      return new Response(JSON.stringify({ ok: true, prompt: 'SHOULD_NOT_POLL' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/api/v1/chief/wakes/next')) {
      return new Response(JSON.stringify({
        wake: { id: 77, kind: 'daily_digest', text: '[Anywhere daily digest]\nCORE_WAKE', hidden: true, payload: {} },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const config = resolveConfig({ hubUrl: 'http://hub.test', token: 't', wakeOnEvents: false, wakeTransport: 'queue' }, {})!
  const bridge = new AnywhereBridge({ config, host, locator: new StaticChiefLocator(['chief']), fetch })
  assert.equal((bridge as unknown as { dailyTick?: unknown }).dailyTick, undefined, 'legacy dailyTick poll must be abolished')

  await (bridge as unknown as { wakeTick(): Promise<void> }).wakeTick()
  assert.equal(dailyPollCalls, 0, 'bridge must never poll /api/v1/daily-digest/run')
  assert.equal(followups.length, 1)
  assert.match((followups[0] as { text: string }).text, /CORE_WAKE/)
})
