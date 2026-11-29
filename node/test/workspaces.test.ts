/** Workspace default/permission persistence over real WS. Own work, tmp-only. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,mkdirSync,rmSync,symlinkSync,realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter,OpenOptions } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub,waitFor } from './helpers/fake-hub.ts'
test('projects, canonical leases and full permission retain native session identity',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'aa-workspace-'))),homeDir=join(root,'home'),cwd=join(root,'workspace');mkdirSync(homeDir);mkdirSync(cwd)
 const hub=await FakeHub.start(),opens:OpenOptions[]=[]
 const adapter:AgentAdapter={kind:'test',detect:async()=>({found:true,signedIn:'yes'}),listModels:async()=>[],capabilities:()=>({fork:'none',ask:['digest'],steer:false,queue:{supported:true,durable:false},withdraw:false,discover:false}),dispose:async()=>{},async open(o){opens.push(o);const emitter=new DraftEmitter(o.sessionId);return{sessionId:o.sessionId,engineRef:()=>o.engineRef??'native-root',whenEngineRef:async()=>o.engineRef??'native-root',state:()=> 'idle',canSteer:()=>false,activeTasks:()=>0,pendingRequests:()=>0,onEvent:cb=>emitter.onEvent(cb),prompt:async()=>{},cancel:async()=>{},answer:async()=>false,close:async()=>{}}}}
 const locations=resolveLocations({homeDir,userDataDir:join(root,'shell'),args:{home:join(root,'data'),vault:join(root,'vault'),workspace:cwd}})
 const options={hubUrl:hub.url,homeDir,stateDir:join(root,'state'),locations,store:fileTokenStore(join(root,'state','token')),device:{name:'test',platform:'linux' as const,os:{name:'test'},app:{name:'test',version:'0'}},agents:[{id:'test',adapter}]}
 const node=new DeviceNode(options)
 try{
  hub.pairCodes.add('workspace-test-code');await node.link.pair('workspace-test-code');await node.start();await waitFor(()=>hub.hellos.length>0)
  const project=await hub.call('node.workspace.create',{name:'new-project'});assert.equal(project.cwd,join(cwd,'projects','new-project'))
  await assert.rejects(hub.call('node.workspace.create',{name:'..'}))
  const session=await hub.call('node.session.open',{sessionId:'workspace-session',agentId:'test',mode:'new',writes:true,permissionMode:'full'});assert.equal(session.session.cwd,cwd);assert.equal(opens[0]!.mode,'full')
  symlinkSync(cwd,join(root,'alias'));assert.equal((await hub.call('node.lease.acquire',{cwd:join(root,'alias'),sessionId:'other'})).lease.cwd,cwd)
  await hub.call('node.session.configure',{sessionId:'workspace-session',permissionMode:'read'});assert.equal(node.leases.get(cwd,'workspace-session'),undefined);assert.ok(node.leases.get(cwd,'other'));assert.equal(opens.at(-1)!.mode,'read');assert.equal(opens.at(-1)!.engineRef,'native-root')
  await hub.call('node.session.configure',{sessionId:'workspace-session',permissionMode:'full'});assert.equal(opens.at(-1)!.mode,'full')
  const defaults=await hub.call('node.workspace.list',{});assert.equal(defaults.permissionMode,'full');assert.ok(defaults.recentProjects.includes(project.cwd))
  const restored=new DeviceNode(options);assert.equal(restored.buildHello().workspaceDefaults?.permissionMode,'full');assert.equal(restored.sessionMeta('workspace-session')?.permissionMode,'full')
  // hello carries a per-process bootId: the hub uses it to finalize turns that died with the previous process.
  const bootOf=(n: DeviceNode)=>String((n.buildHello().meta as Record<string,unknown>)['bootId'])
  assert.equal(typeof bootOf(node),'string');assert.ok(bootOf(node).length>10);assert.notEqual(bootOf(restored),bootOf(node),'a new process has a new bootId')
 }finally{await node.stop();await hub.close();rmSync(root,{recursive:true,force:true})}
})
