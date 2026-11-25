import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import type { AgentAdapter } from '../src/adapters/types.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

test('explicit eager runtime restores observer after restart and digest preserves incremental text exactly', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-eager-')))
  const homeDir = join(root, 'home'), stateDir = join(root, 'state');mkdirSync(homeDir);mkdirSync(stateDir)
  const hub = await FakeHub.start();let opened = 0;let emitter: DraftEmitter | undefined
  const adapter: AgentAdapter = {
    kind:'dsh',detect:async()=>({found:true,signedIn:'yes'}),listModels:async()=>[],
    capabilities:()=>({fork:'none',ask:['digest'],steer:false,queue:{supported:true,durable:false},withdraw:false,discover:false}),
    async open(o){opened++;emitter=new DraftEmitter(o.sessionId);return{sessionId:o.sessionId,engineRef:()=> 'engine-1',whenEngineRef:async()=> 'engine-1',state:()=> 'idle',canSteer:()=>false,activeTasks:()=>0,pendingRequests:()=>0,onEvent:cb=>emitter!.onEvent(cb),prompt:async()=>{},cancel:async()=>{},answer:async()=>false,close:async()=>{}}},dispose:async()=>{},
  }
  const locations=resolveLocations({homeDir,userDataDir:join(root,'shell'),args:{home:join(root,'data'),vault:join(root,'vault'),workspace:join(root,'work')}})
  writeFileSync(join(stateDir,'sessions.json'),JSON.stringify({sessions:[{id:'ses_restore',agentId:'chief',title:'Chief',writes:false,state:'idle',startedBy:'you',engineRef:'engine-1'}]}))
  const node=new DeviceNode({hubUrl:hub.url,homeDir,stateDir,locations,store:fileTokenStore(join(stateDir,'token.json')),device:{name:'test',platform:'linux',os:{name:'linux'},app:{name:'test',version:'0'}},agents:[{id:'chief',adapter,kind:'super',model:'test-model',eagerResume:true}]})
  try{
    hub.pairCodes.add('eager-pair-code');await node.link.pair('eager-pair-code');await node.start();await waitFor(()=>hub.hellos.length>0)
    assert.equal(opened,1,'restored before incoming user message')
    emitter!.emit({kind:'user_message',input:'automatic wake',evidence:'conversation'});emitter!.emit({kind:'turn_started'});emitter!.emit({kind:'text_delta',text:'你',messageId:'m'});emitter!.emit({kind:'text_delta',text:'好',messageId:'m'});emitter!.emit({kind:'turn_ended',outcome:{kind:'completed'}})
    await waitFor(()=>hub.events.get('ses_restore')?.some(e=>e.draft.kind==='turn_ended')===true)
    const entries=node.digest.forSession('ses_restore');assert.equal(entries.length,1);assert.equal(entries[0]?.replyText,'你好')
    const hello=hub.hellos[0] as {node:{agents:Array<{kind:string;engine:{model:string}}>}};assert.equal(hello.node.agents[0]?.kind,'super');assert.equal(hello.node.agents[0]?.engine.model,'test-model')
  }finally{await node.stop();await hub.close();rmSync(root,{recursive:true,force:true})}
})
