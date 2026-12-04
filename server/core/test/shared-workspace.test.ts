/** Real Core/WS + DeviceNode + fake CLI; simultaneous native sessions in one cwd. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,mkdirSync,rmSync,realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { DeviceNode } from '../../../node/src/node.ts'
import { createClaudeAdapter } from '../../../node/src/adapters/claude.ts'
import { fileTokenStore } from '../../../node/src/link/token-store.ts'
import { resolveLocations } from '../../../node/src/locations/resolve.ts'
import { makeEnv,waitFor,stopShared } from './helpers.ts'
test('one directory supports two agents and multiple writable sessions, isolated release and no-project defaults',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'aa-shared-workspace-'))),home=join(root,'home'),cwd=join(root,'workspace');mkdirSync(home);mkdirSync(cwd)
 const env=await makeEnv({AA_DATA_DIR:join(root,'data')}),cli=fileURLToPath(new URL('../../../node/test/fake/fake-claude.mjs',import.meta.url))
 const adapter=()=>createClaudeAdapter({command:process.execPath,args:[cli],env:{HOME:home,CLAUDE_CONFIG_DIR:join(root,'cli')}})
 const locations=resolveLocations({homeDir:home,userDataDir:join(root,'shell'),args:{home:join(root,'state'),vault:join(root,'vault'),workspace:cwd}})
 const node=new DeviceNode({hubUrl:env.wsUrl,stateDir:join(root,'node'),locations,homeDir:home,store:fileTokenStore(join(root,'token')),device:{name:'shared',platform:'linux',os:{name:'test'},app:{name:'test',version:'1'}},agents:[{id:'alpha',adapter:adapter()},{id:'beta',adapter:adapter()}]})
 try{
  const code=await env.auth.createPairingCode({kind:'admin'},{role:'device',scope:'write'}),paired=await node.link.pair(code.pairingCode);await node.start();await waitFor(()=>env.hub.isOnline(paired.deviceId))
  const open=async(agentId:string,extra:Record<string,unknown>={})=>{const r=await env.http('POST','/api/v1/sessions',{body:{deviceId:paired.deviceId,agentId,mode:'new',...extra}});assert.equal(r.status,201,JSON.stringify(r.body));return r.body.session}
  const [a,b]=await Promise.all([open('alpha'),open('beta')]);assert.equal(a.cwd,cwd);assert.equal(b.cwd,cwd);assert.equal(a.writes,true);assert.equal(b.writes,true);assert.notEqual(a.id,b.id)
  // The scripted CLI has a fixed engine name; sessions/processes and platform
  // streams must remain independent even when different engines use same name.
  const sends=await Promise.all([a,b].map((s,i)=>env.http('POST',`/api/v1/sessions/${s.id}/messages`,{body:{text:'SLOW shared-'+i,clientMessageId:randomUUID()}})));assert.ok(sends.every(r=>r.status===202))
  await waitFor(()=>node.sessionMeta(a.id)?.state==='running'&&node.sessionMeta(b.id)?.state==='running', 10_000)
  await waitFor(async()=>[a,b].every(s=>node.digest.forSession(s.id).length===1), 10_000)
  await waitFor(async()=>{
    const timelines=await Promise.all([a,b].map(s=>env.store.eventsAfter(s.id,0,200)))
    return timelines.every((t,i)=>t.events.some(e=>e.kind==='text_delta'&&e.text.includes('shared-'+i))&&t.events.some(e=>e.kind==='turn_ended'))
  }, 10_000)
  for(const [i,s]of [a,b].entries()){const timeline=await env.store.eventsAfter(s.id,0,200);assert.ok(timeline.events.some(e=>e.kind==='text_delta'&&e.text.includes('shared-'+i)));assert.deepEqual(timeline.events.map(e=>e.seq),timeline.events.map((_,i)=>i+1))}
  const c=await open('alpha');assert.equal(c.writes,true)
  assert.equal((await env.db.query('SELECT 1 FROM leases WHERE device_id=$1 AND released_at IS NULL',[paired.deviceId])).rowCount,3)
  assert.equal((await env.http('POST',`/api/v1/sessions/${a.id}/archive`,{body:{}})).status,200)
  assert.equal(node.leases.get(cwd,a.id),undefined);assert.ok(node.leases.get(cwd,b.id));assert.equal((await env.store.getMeta(b.id))?.writes,true)
  const noProject=await open('beta',{noProject:true,cwd:'/ignored',permissionMode:'full'});assert.equal(noProject.cwd,cwd);assert.equal(noProject.writes,true);assert.equal(noProject.noProject,true);assert.equal((await env.store.getMeta(noProject.id))?.noProject,true)
 }finally{await node.stop();await env.close();await stopShared();rmSync(root,{recursive:true,force:true})}
})
