/** Real REST + WS regression for Chief singleton and device permission defaults. Own work. */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, stopShared } from './helpers.ts'
const env = await makeEnv()
after(async () => { await env.close(); await stopShared() })
test('Chief concurrent opens return the same permanent session; archive is refused', async () => {
  const pair = await env.pairDevice('single-chief'), device = new TestDevice(env,pair.token,'single-chief')
  const declaration=nodeHello().agents[0]!
  device.agents=[{...declaration,id:'chief',kind:'super'}]
  let opens=0,acquires=0
  device.handlers.set('node.lease.acquire', p => { acquires++;return {lease:{leaseId:'chief-lease',deviceId:pair.deviceId,cwd:p.cwd,sessionId:p.sessionId,acquiredAt:Date.now()}} })
  device.handlers.set('node.session.open', async p => {opens++;await new Promise(r=>setTimeout(r,30));return {session:{id:p.sessionId,agentId:'chief',title:'Chief',cwd:p.cwd,state:'idle',startedBy:'you',writes:p.writes,permissionMode:p.permissionMode}}})
  await device.connect()
  try {
    const input={deviceId:pair.deviceId,agentId:'chief',mode:'new'}
    const replies=await Promise.all(Array.from({length:6},()=>env.http('POST','/api/v1/sessions',{body:input})))
    assert.ok(replies.every(r=>r.status===201),JSON.stringify(replies))
    assert.equal(new Set(replies.map(r=>r.body.session.id)).size,1)
    assert.equal(opens,1);assert.equal(acquires,1)
    const archive=await env.http('POST',`/api/v1/sessions/${replies[0]!.body.session.id}/archive`,{body:{}})
    assert.equal(archive.status,403);assert.equal(archive.body.error.code,'E_FORBIDDEN')
  }finally{device.close()}
})
test('saved full mode and default cwd propagate to device and stored metadata',async()=>{
  const pair=await env.pairDevice('defaults'),device=new TestDevice(env,pair.token,'defaults')
  device.agents=[{...nodeHello().agents[0]!,defaultPermission:'full'}]
  const calls:string[]=[]
  device.handlers.set('node.lease.acquire',p=>{calls.push('lease');return{lease:{leaseId:'full-lease',deviceId:pair.deviceId,cwd:p.cwd,sessionId:p.sessionId,acquiredAt:1}}})
  device.handlers.set('node.session.open',p=>{calls.push('open');assert.equal(p.permissionMode,'full');assert.equal(p.cwd,'/tmp/w');return{session:{id:p.sessionId,agentId:'agent-1',title:'Full',cwd:p.cwd,state:'idle',startedBy:'you',writes:p.writes}}})
  await device.connect()
  try{
    const reply=await env.http('POST','/api/v1/sessions',{body:{deviceId:pair.deviceId,agentId:'agent-1',mode:'new'}})
    assert.equal(reply.status,201,JSON.stringify(reply.body));assert.equal(reply.body.session.permissionMode,'full');assert.equal(reply.body.session.writes,true)
    assert.equal((await env.store.getMeta(reply.body.session.id))?.permissionMode,'full');assert.deepEqual(calls,['lease','open'])
  }finally{device.close()}
})
