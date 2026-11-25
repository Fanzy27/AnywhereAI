import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AnywhereBridge } from '../src/bridge.ts'
import { resolveConfig } from '../src/config.ts'
import { StaticChiefLocator } from '../src/locator.ts'
import { startFakeHub } from './support/fake-hub.ts'
test('ordinary turns and device events do not wake Chief; explicit dispatch receipt wakes once', async () => {
  const hub = await startFakeHub()
  const ownIds = ['core-chief']
  const followups: unknown[] = []
  const agent = { id: 'engine-chief', followup(m: unknown) { followups.push(m) } }
  const bridge = new AnywhereBridge({ config: resolveConfig({ hubUrl: hub.url, token: hub.token, ownSessionIds: ownIds, wakeBatchMs: 10, wakeTransport: 'sse' }, {})!, locator: new StaticChiefLocator(['engine-chief']), host: { async mountMcp() {}, async agentOf() { return agent }, makeMessage(text, kind) { return {text, kind} } } })
  try {
    bridge.start()
    for(let i=0; i<50 && hub.seen.eventConnects.length === 0;i++) await new Promise(r=>setTimeout(r,10))
    hub.push({ id:'self', data:{kind:'turn_done',sessionId:'core-chief',summary:'done'} })
    hub.push({ id:'foreign', data:{kind:'turn_done',sessionId:'worker',summary:'worker done'} })
    hub.push({ id:'device', data:{kind:'device_online',deviceId:'device'} })
    await new Promise(r=>setTimeout(r,50));await bridge.drain();assert.equal(followups.length,0)
    const receipt={kind:'turn_done',sessionId:'worker',summary:'dispatched work done',details:{receipt:true,replyTo:'chief',recipientSessionId:'core-chief',requestId:'work-1'}}
    hub.push({id:'receipt',data:receipt});hub.push({id:'receipt',data:receipt})
    hub.push({id:'user-receipt',data:{...receipt,details:{receipt:true,replyTo:'user',recipientSessionId:'user'}}})
    hub.push({id:'unknown-event',data:{...receipt,kind:'unknown-kind'}})
    hub.push({id:'ambiguous-receipt',data:{...receipt,details:{receipt:true,replyTo:'chief',requestId:'work-ambiguous'}}})
    hub.push({id:'other-chief',data:{...receipt,details:{...receipt.details,recipientSessionId:'other-chief'}}})
    hub.push({id:'self-receipt',data:{...receipt,sessionId:'core-chief'}})
    await new Promise(r=>setTimeout(r,50))
    await bridge.drain()
    assert.equal(followups.length,1)
    assert.match(JSON.stringify(followups), /dispatched work done/)
    assert.doesNotMatch(JSON.stringify(followups), /core-chief/)
    hub.push({id:'new-feed-id-after-recovery',data:receipt})
    await new Promise(r=>setTimeout(r,50));await bridge.drain()
    assert.equal(followups.length,1,'replayed logical receipt uses request identity, not event id')
  } finally { await bridge.stop(); await hub.close() }
})
